/** Local conversation archive + deterministic handoff builder for pirten-relay.
 * Opt-in only (handoffMode === 'archive'). Stores redacted outbound prefixes as
 * content-addressed 0600 JSONL files inside a 0700 directory so a fresh session
 * can inspect exact historical lines via local file tools without carrying the
 * entire transcript on every request.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const MODEL_ITEMS = new Set([
  'reasoning', 'function_call', 'custom_tool_call', 'local_shell_call',
  'web_search_call', 'file_search_call', 'mcp_call', 'image_generation_call',
  'code_interpreter_call',
])
const CALL_OUTPUTS = Object.freeze({
  function_call_output: 'function_call',
  custom_tool_call_output: 'custom_tool_call',
  local_shell_call_output: 'local_shell_call',
})
const PAIR_CALLS = new Set(['function_call', 'custom_tool_call', 'local_shell_call'])
const MEDIA_TYPES = new Set(['input_image', 'input_audio', 'input_video', 'input_file'])
const TEXT_KEYS = Object.freeze({ input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal' })
const ARCHIVE_FILE_RE = /^[a-f0-9]{64}\.jsonl$/
const STALE_TMP_RE = /^\.[a-f0-9]{64}\.jsonl\.\d+\.[a-f0-9-]{36}\.tmp$/
const STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000
const DEFAULT_MAX_FILES = 32
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024
const MAX_HANDOFF_DOC_READ_BYTES = 256 * 1024
const MAX_HANDOFF_DOC_CHARS = 12000
const MAX_PRESERVED_PROTECTED_ITEM_BYTES = 32 * 1024
const MAX_PRESERVED_PROTECTED_TOTAL_BYTES = 64 * 1024
const HANDOFF_FENCE_RE = /```handoff\s*\r?\n([\s\S]*?)```/gi

const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const isMessage = item => isObject(item) && (item.type === 'message' || (!Object.hasOwn(item, 'type') && typeof item.role === 'string'))
const isModelItem = item => isMessage(item) ? item.role === 'assistant' : isObject(item) && MODEL_ITEMS.has(item.type)
const isProtected = item => isMessage(item) && (item.role === 'system' || item.role === 'developer')

function callIdOf(item) {
  if (typeof item.call_id === 'string' && item.call_id) return item.call_id
  if (typeof item.id === 'string' && item.id) return item.id
  return null
}

function ensurePrivateDir(dir) {
  const abs = resolve(dir)
  mkdirSync(abs, { recursive: true, mode: 0o700 })
  const info = lstatSync(abs)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`archive directory must be a real directory: ${abs}`)
  }
  if (typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(abs, 0o700)
  }
  return abs
}

function stripInlineMediaForArchive(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(stripInlineMediaForArchive)
  if (!isObject(value)) return value
  if (typeof value.type === 'string' && MEDIA_TYPES.has(value.type)) {
    const out = { type: value.type }
    if (typeof value.filename === 'string' && value.filename) out.filename = value.filename
    let omittedBytes = 0
    for (const key of ['image_url', 'file_data', 'file_url', 'video_url', 'audio_url', 'data']) {
      if (typeof value[key] === 'string' && value[key].length > 256) omittedBytes += value[key].length
      else if (typeof value[key] === 'string') out[key] = value[key]
    }
    if (isObject(value.input_audio) && typeof value.input_audio.data === 'string' && value.input_audio.data.length > 256) {
      omittedBytes += value.input_audio.data.length
    }
    if (isObject(value.input_video) && typeof value.input_video.data === 'string' && value.input_video.data.length > 256) {
      omittedBytes += value.input_video.data.length
    }
    if (isObject(value.source) && typeof value.source.data === 'string' && value.source.data.length > 256) {
      omittedBytes += value.source.data.length
    }
    if (omittedBytes > 0) out.omitted_inline_chars = omittedBytes
    return out
  }
  const copy = {}
  for (const [k, v] of Object.entries(value)) {
    if (k === 'encrypted_content' && typeof v === 'string' && v.length > 256) {
      copy[k] = `[omitted:${v.length} chars]`
    } else {
      copy[k] = stripInlineMediaForArchive(v)
    }
  }
  return copy
}

export function nonMediaTextBytes(input) {
  if (!Array.isArray(input)) return typeof input === 'string' ? Buffer.byteLength(input, 'utf8') : 0
  const json = JSON.stringify(input, function (key, val) {
    if (typeof val === 'string' && val.length > 256
      && (key === 'image_url' || key === 'file_data' || key === 'file_url' || key === 'video_url' || key === 'audio_url' || key === 'data')) {
      return ''
    }
    return val
  })
  return Buffer.byteLength(json, 'utf8')
}

export function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!isObject(block)) continue
    const key = TEXT_KEYS[block.type]
    if (key && typeof block[key] === 'string' && block[key].trim()) parts.push(block[key].trim())
  }
  return parts.join('\n')
}

function truncateText(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars)}…`
}

export function handoffDocPathFor(archiveDir, sessionKey, generation = 1) {
  const safeKey = String(sessionKey || '').replace(/[^a-f0-9]/gi, '').slice(0, 12) || 'session'
  const gen = Number.isSafeInteger(generation) && generation > 0 ? generation : 1
  const dir = ensurePrivateDir(join(resolve(archiveDir), 'handoffs'))
  return join(dir, `${safeKey}-g${gen}.md`)
}

export function readHandoffDoc(filePath, maxChars = MAX_HANDOFF_DOC_CHARS) {
  if (typeof filePath !== 'string' || !filePath.trim()) return ''
  try {
    const info = lstatSync(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_HANDOFF_DOC_READ_BYTES) return ''
    const raw = readFileSync(filePath, 'utf8').trim()
    if (!raw) return ''
    return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}\n…（已截断，完整内容见 ${filePath}）`
  } catch {
    return ''
  }
}

export function extractInlineHandoffFence(items, maxChars = MAX_HANDOFF_DOC_CHARS) {
  if (!Array.isArray(items)) return ''
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!isMessage(item) || item.role !== 'assistant') continue
    const text = extractTextFromContent(item.content)
    if (!text) continue
    let last = ''
    let match
    HANDOFF_FENCE_RE.lastIndex = 0
    while ((match = HANDOFF_FENCE_RE.exec(text)) !== null) {
      if (match[1] && match[1].trim()) last = match[1].trim()
    }
    if (last) return last.length <= maxChars ? last : `${last.slice(0, maxChars)}\n…（已截断）`
  }
  return ''
}

export function isInputTailSafe(input) {
  if (!Array.isArray(input) || input.length === 0) return false
  const pending = new Map()
  for (const item of input) {
    if (!isObject(item)) return false
    if (PAIR_CALLS.has(item.type)) {
      const id = callIdOf(item)
      if (!id) return false
      pending.set(id, item.type)
    } else if (Object.hasOwn(CALL_OUTPUTS, item.type)) {
      const id = callIdOf(item)
      if (!id || pending.get(id) !== CALL_OUTPUTS[item.type]) return false
      pending.delete(id)
    }
  }
  return pending.size === 0
}

export function buildWrapUpMessage(currentCount, hardLimit) {
  return {
    type: 'message',
    role: 'user',
    content: [{
      type: 'input_text',
      text: [
        `[自动交接提醒：当前会话已使用约 ${currentCount} 轮（将在 ${hardLimit} 轮前切换至全新会话）。]`,
        '请先停止继续展开新任务，不要尝试写入外部目录文件，直接在本次回复中用一个 ```handoff 代码块输出精炼交接文档：',
        '1) 原始目标与当前约束；2) 已完成事项与关键结论；3) 已修改文件与实测命令/结果；4) 未完成事项与阻塞点；5) 新会话恢复后应立即执行的第一步操作。',
        '严禁把任何明文密钥、Token、密码或凭据写入交接内容。输出完 ```handoff 代码块后请立即结束本轮回复，下一轮将自动切换到全新会话携带该文档继续。',
      ].join('\n'),
    }],
  }
}

function collectPreservedProtected(items) {
  const candidates = []
  const seen = new Set()
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!isProtected(item)) continue
    const serialized = JSON.stringify(item)
    const bytes = Buffer.byteLength(serialized, 'utf8')
    if (bytes > MAX_PRESERVED_PROTECTED_ITEM_BYTES) continue
    if (seen.has(serialized)) continue
    seen.add(serialized)
    candidates.push({ item, bytes })
  }
  const kept = []
  let total = 0
  for (const entry of candidates) {
    if (total + entry.bytes > MAX_PRESERVED_PROTECTED_TOTAL_BYTES) continue
    kept.push(entry.item)
    total += entry.bytes
  }
  kept.reverse()
  return kept
}

/** Find the leading protected prefix end and a tool-pair-safe cut index retaining keepTurns model segments.
 * Mid-conversation system/developer messages do NOT trap earlier turns before start; they are returned
 * separately in preservedProtected so callers can carry constraints forward without locking history.
 */
export function computeSafeHandoffCut(input, keepTurns = 2) {
  if (!Array.isArray(input) || input.length === 0) return null
  const clampedKeep = Number.isSafeInteger(keepTurns) && keepTurns >= 0 ? keepTurns : 2
  let start = 0
  while (start < input.length && isProtected(input[start])) start++
  if (start >= input.length) return null

  const pending = new Map()
  const safe = new Array(input.length + 1).fill(false)
  const flags = new Array(input.length).fill(false)
  for (let i = start; i < input.length; i++) {
    const item = input[i]
    if (!isObject(item)) return null
    safe[i] = pending.size === 0
    flags[i] = isModelItem(item)
    if (PAIR_CALLS.has(item.type)) {
      const id = callIdOf(item)
      if (!id) return null
      pending.set(id, item.type)
    } else if (Object.hasOwn(CALL_OUTPUTS, item.type)) {
      const id = callIdOf(item)
      if (!id || pending.get(id) !== CALL_OUTPUTS[item.type]) return null
      pending.delete(id)
    }
  }
  safe[input.length] = pending.size === 0

  const suffixTurns = new Array(input.length + 1).fill(0)
  for (let i = input.length - 1; i >= start; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && !flags[i + 1] ? 1 : 0)
  }
  let cut = start
  if (clampedKeep === 0) {
    // When the latest item is a fresh user prompt, preserve it after the handoff message;
    // otherwise (e.g. right after a tool call), start cleanly at the end.
    const lastIdx = input.length - 1
    if (isMessage(input[lastIdx]) && input[lastIdx].role === 'user' && safe[lastIdx]) {
      cut = lastIdx
    } else {
      cut = input.length
    }
    while (cut > start && (!safe[cut] || (cut < input.length && flags[cut - 1] && flags[cut]))) cut--
  } else {
    while (cut < input.length && suffixTurns[cut] > clampedKeep) cut++
    while (cut > start && (!safe[cut] || (cut < input.length && flags[cut - 1] && flags[cut]))) cut--
  }
  if (cut <= start) return null
  return {
    start,
    cut,
    retainedTurns: suffixTurns[cut],
    preservedProtected: collectPreservedProtected(input.slice(start, cut)),
  }
}

export function prefixFingerprint(input, start, cut) {
  return createHash('sha256').update(JSON.stringify(input.slice(start, cut))).digest('hex')
}

export function buildArchiveDigest(items) {
  const userMessages = []
  let lastAssistant = ''
  const recentTools = []
  for (const item of items) {
    if (isMessage(item) && item.role === 'user') {
      const text = extractTextFromContent(item.content)
      if (text) userMessages.push(text)
    } else if (isMessage(item) && item.role === 'assistant') {
      const text = extractTextFromContent(item.content)
      if (text) lastAssistant = text
    } else if (isObject(item) && PAIR_CALLS.has(item.type)) {
      const name = typeof item.name === 'string' && item.name ? item.name : item.type
      const preview = typeof item.arguments === 'string'
        ? truncateText(item.arguments, 80)
        : typeof item.input === 'string'
          ? truncateText(item.input, 80)
          : ''
      recentTools.push(preview ? `${name}: ${preview}` : name)
    }
  }
  const firstUser = userMessages.length > 0 ? truncateText(userMessages[0], 500) : ''
  const tailUsers = userMessages.slice(-3)
    .filter((msg, idx, arr) => !(userMessages.length <= 3 && idx === 0 && msg === userMessages[0]) && arr.indexOf(msg) === idx)
    .map(msg => truncateText(msg, 300))
  return {
    firstUser,
    recentUsers: tailUsers,
    lastAssistant: lastAssistant ? truncateText(lastAssistant, 1000) : '',
    recentTools: recentTools.slice(-8),
  }
}

export function formatHandoffMessage({ archivePath, recordCount, byteLength, digestShort, generation, digest, previousArchivePath = '', handoffDocPath = '', handoffDocText = '' }) {
  const lines = [
    `[自动本地存档交接 #${generation}：上一阶段对话已接近 Pirten 会话或上下文上限，已按原样（移除超长内联媒体 base64）归档至本地文件。]`,
    `归档路径：${archivePath}`,
    `归档统计：${recordCount} 条记录，${byteLength} 字节，SHA-256 前缀 ${digestShort}`,
  ]
  if (previousArchivePath) lines.push(`上一份归档：${previousArchivePath}`)
  if (handoffDocText) {
    if (handoffDocPath) lines.push(`交接文档路径：${handoffDocPath}`)
    lines.push(
      '',
      '以下为上一阶段模型收尾编写的交接文档，请直接据此继续推进任务（不要重复已完成工作）；如需核对历史细节，请按需读取/检索上述 JSONL 归档文件：',
      '<pirten-handoff-doc>',
      handoffDocText,
      '</pirten-handoff-doc>',
    )
    return {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: lines.join('\n') }],
    }
  }
  lines.push('请勿猜测未在当前上下文中出现的历史细节；如需核对具体代码、路径、报错或结论，请直接用本地工具按需读取/检索上述 JSONL 文件（每行一条 JSON 记录，含 index、type、role、item），然后无缝继续当前任务。')
  if (digest?.firstUser) {
    lines.push('', `初始任务摘要（完整内容见第 1 条 user 记录）：${digest.firstUser}`)
  }
  if (Array.isArray(digest?.recentUsers) && digest.recentUsers.length > 0) {
    lines.push('', '近期用户指令摘录：')
    for (const u of digest.recentUsers) lines.push(`- ${u}`)
  }
  if (digest?.lastAssistant) {
    lines.push('', `交接前最后一条助手结论：${digest.lastAssistant}`)
  }
  if (Array.isArray(digest?.recentTools) && digest.recentTools.length > 0) {
    lines.push('', `近期工具调用（最近 ${digest.recentTools.length} 次）：`)
    for (const t of digest.recentTools) lines.push(`- ${t}`)
  }
  return {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: lines.join('\n') }],
  }
}

function pruneArchives(dir, keepNames, maxFiles, maxBytes) {
  const entries = []
  let totalBytes = 0
  const now = Date.now()
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name)
    let info
    try { info = lstatSync(fullPath) } catch { continue }
    if (!info.isFile() || info.isSymbolicLink()) continue
    if (STALE_TMP_RE.test(name)) {
      if (now - info.mtimeMs > STALE_TMP_MAX_AGE_MS) {
        try { unlinkSync(fullPath) } catch { /* best-effort */ }
      }
      continue
    }
    if (!ARCHIVE_FILE_RE.test(name)) continue
    totalBytes += info.size
    entries.push({ name, fullPath, size: info.size, mtimeMs: info.mtimeMs })
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let remaining = entries.length
  for (const entry of entries) {
    if (remaining <= maxFiles && totalBytes <= maxBytes) break
    if (keepNames.has(entry.name)) continue
    try {
      unlinkSync(entry.fullPath)
      totalBytes -= entry.size
      remaining -= 1
    } catch { /* best-effort */ }
  }
}

export function writeArchiveFile(archiveDir, items, { maxFiles = DEFAULT_MAX_FILES, maxBytes = DEFAULT_MAX_BYTES, keepNames = new Set() } = {}) {
  const absDir = ensurePrivateDir(archiveDir)
  const lines = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const record = {
      index: i,
      type: isObject(item) && typeof item.type === 'string' ? item.type : (isMessage(item) ? 'message' : 'unknown'),
      role: isMessage(item) ? item.role : undefined,
      item: stripInlineMediaForArchive(item),
    }
    lines.push(JSON.stringify(record))
  }
  const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8')
  const digest = createHash('sha256').update(payload).digest('hex')
  const fileName = `${digest}.jsonl`
  const destPath = join(absDir, fileName)
  let cacheHit = false
  let needsWrite = true
  try {
    const info = lstatSync(destPath)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`archive path is not a regular file: ${destPath}`)
    }
    if (info.size === payload.length) {
      cacheHit = true
      needsWrite = false
      const now = new Date()
      try { utimesSync(destPath, now, now) } catch { /* best-effort */ }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (needsWrite) {
    const tmpPath = join(absDir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`)
    let fd
    try {
      fd = openSync(tmpPath, 'wx', 0o600)
      writeFileSync(fd, payload)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmpPath, destPath)
      let dirFd
      try { dirFd = openSync(dirname(destPath), 'r'); fsyncSync(dirFd) } catch { /* best-effort */ }
      finally { if (dirFd !== undefined) closeSync(dirFd) }
    } finally {
      if (fd !== undefined) closeSync(fd)
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch { /* preserve error */ }
    }
  }
  const keep = new Set(keepNames)
  keep.add(fileName)
  pruneArchives(absDir, keep, maxFiles, maxBytes)
  return {
    filePath: destPath,
    fileName,
    digest,
    digestShort: digest.slice(0, 8),
    recordCount: items.length,
    byteLength: payload.length,
    cacheHit,
  }
}

export function createArchiveHandoff(input, {
  archiveDir,
  keepTurns = 2,
  generation = 1,
  previousArchivePath = '',
  handoffDocPath = '',
  handoffDocText = '',
  maxFiles = DEFAULT_MAX_FILES,
  maxBytes = DEFAULT_MAX_BYTES,
  keepNames = new Set(),
  minSavingsRatio = 0,
  compareBytes = 0,
}) {
  const cutInfo = computeSafeHandoffCut(input, keepTurns)
  if (!cutInfo) return null
  const archivedItems = input.slice(cutInfo.start, cutInfo.cut)
  const fingerprint = prefixFingerprint(input, cutInfo.start, cutInfo.cut)
  const preservedProtected = cutInfo.preservedProtected || []
  const resolvedDocText = handoffDocText || extractInlineHandoffFence(archivedItems)
  const digest = resolvedDocText ? null : buildArchiveDigest(archivedItems)
  const previewMessage = formatHandoffMessage({
    archivePath: join(resolve(archiveDir), `${'0'.repeat(64)}.jsonl`),
    recordCount: archivedItems.length,
    byteLength: 0,
    digestShort: '00000000',
    generation,
    digest,
    previousArchivePath,
    handoffDocPath,
    handoffDocText: resolvedDocText,
  })
  const leading = input.slice(0, cutInfo.start).concat(preservedProtected)
  const tail = input.slice(cutInfo.cut)
  const previewInput = leading.concat([previewMessage], tail)
  const projectedBytes = nonMediaTextBytes(previewInput)
  const baselineBytes = compareBytes > 0 ? compareBytes : nonMediaTextBytes(input)
  if (minSavingsRatio > 0 && baselineBytes > 0 && projectedBytes > baselineBytes * (1 - minSavingsRatio)) {
    return null
  }
  const saved = writeArchiveFile(archiveDir, archivedItems, { maxFiles, maxBytes, keepNames })
  const handoffMessage = formatHandoffMessage({
    archivePath: saved.filePath,
    recordCount: saved.recordCount,
    byteLength: saved.byteLength,
    digestShort: saved.digestShort,
    generation,
    digest,
    previousArchivePath,
    handoffDocPath,
    handoffDocText: resolvedDocText,
  })
  const finalInput = leading.concat([handoffMessage], tail)
  return {
    start: cutInfo.start,
    cut: cutInfo.cut,
    retainedTurns: cutInfo.retainedTurns,
    preservedProtected,
    fingerprint,
    generation,
    handoffMessage,
    archive: saved,
    postBytes: nonMediaTextBytes(finalInput),
    input: finalInput,
  }
}
