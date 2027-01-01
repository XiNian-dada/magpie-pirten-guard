/** Local transport companion for the Magpie history-folding middleware.
 * Adapted from the pseudo-session relay design in dsh-passthrough-compact (MIT).
 * No prompts, responses, credentials or original session identifiers are stored.
 */
import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { open as openAsync, rename as renameAsync, unlink as unlinkAsync } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  buildWrapUpMessage,
  createArchiveHandoff,
  extractInlineHandoffFence,
  isInputTailSafe,
  nonMediaTextBytes,
  prefixFingerprint,
} from './archive.mjs'

export const SESSION_HEADERS = Object.freeze([
  'session_id', 'session-id', 'x-session-id', 'x-session-affinity',
  'thread_id', 'thread-id', 'x-thread-id',
  'conversation_id', 'conversation-id', 'x-conversation-id',
  'x-deepseek-harness-session-id', 'x-opencode-session', 'x-client-request-id',
])
const PRIMARY_SESSION_HEADERS = SESSION_HEADERS.slice(0, -1)
const WINDOW_ID_HEADERS = Object.freeze(['x-codex-window-id'])
const METADATA_ID_KEYS = Object.freeze(['session_id', 'thread_id', 'conversation_id'])
const METADATA_WINDOW_KEYS = Object.freeze(['window_id', 'context_window_id', 'x-codex-window-id'])
const METADATA_TURN_KEYS = Object.freeze(['turn_id', 'root_turn_id', 'parent_thread_id', 'parent_session_id'])
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length'])
const MAX_SESSIONS = 1024
const MAX_INFLIGHT = 64
const DEFAULT_STATE_FLUSH_MS = 1500
export const LIMIT_100_RE = /(?:本会话累计调用已达\s*100\s*次上限|当前会话已达\s*100\s*轮上限)/
export const LIMIT_250K_RE = /当前会话上下文已接近\s*250\s*[kK]\s*上限/
export const INVALID_HISTORY_REF_RE = /历史上下文引用无效/
export const SENSITIVE_BLOCKED_RE = /疑似真实密钥或敏感违规内容/
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const fail = (status, message) => Object.assign(new Error(message), { status })

function safeForwardErrorDetail(error) {
  const parts = []
  const token = (value) => {
    if (typeof value !== 'string' && typeof value !== 'number') return ''
    return String(value).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 48)
  }
  const name = token(error?.name)
  const code = token(error?.code)
  const causeCode = token(error?.cause?.code)
  const syscall = token(error?.syscall || error?.cause?.syscall)
  if (name && name !== 'Error') parts.push(name)
  if (code) parts.push(code)
  if (causeCode && causeCode !== code) parts.push(`cause=${causeCode}`)
  if (syscall) parts.push(`syscall=${syscall}`)
  if (parts.length === 0 && typeof error?.message === 'string') {
    const msg = error.message
      .replace(/https?:\/\/\S+/gi, '<url>')
      .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
      .replace(/\b(sk-[A-Za-z0-9._-]{6,})\b/g, '<redacted>')
      .replace(/([?&]?(?:api[_-]?key|token|secret|auth|password)=)[^&\s]+/gi, '$1<redacted>')
      .replace(/[^A-Za-z0-9._:<> -]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    if (msg) parts.push(msg)
  }
  return parts.join(' ').slice(0, 100)
}
const nonempty = value => typeof value === 'string' && value.trim().length > 0

function defaultDataDir() {
  const base = join(homedir(), '.config', 'magpie')
  const guardDir = join(base, 'pirten-guard')
  const legacyDir = join(base, 'pirten-continuation')
  return existsSync(guardDir) ? guardDir : existsSync(legacyDir) ? legacyDir : guardDir
}

function normalizedOptions(raw) {
  let upstream
  try { upstream = new URL(raw.upstreamBase) } catch { throw new Error('upstreamBase must be an absolute http(s) URL') }
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('upstreamBase must use http(s) without credentials, query or fragment')
  }
  const integer = (name, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
    const n = raw[name] === undefined ? fallback : Number(raw[name])
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} is outside its supported range`)
    return n
  }
  let basePath = upstream.pathname.replace(/\/+$/, '')
  if (basePath.endsWith('/responses')) basePath = basePath.slice(0, -'/responses'.length)
  const apiBasePath = basePath || '/v1'
  const responsesUrl = new URL(upstream.href)
  responsesUrl.pathname = `${apiBasePath}/responses`
  const modelsUrl = new URL(upstream.href)
  modelsUrl.pathname = `${apiBasePath}/models`
  const rawStateFile = raw.stateFile === undefined
    ? join(defaultDataDir(), 'sessions.json')
    : raw.stateFile
  if (typeof rawStateFile !== 'string' || !rawStateFile.trim()) {
    throw new Error('stateFile must be a non-empty path')
  }
  const stateFile = resolve(rawStateFile)
  const rawRuntimeFile = raw.runtimeFile === undefined
    ? join(dirname(stateFile), 'runtime.json')
    : raw.runtimeFile
  if (typeof rawRuntimeFile !== 'string' || !rawRuntimeFile.trim()) {
    throw new Error('runtimeFile must be a non-empty path')
  }
  const rawArchiveDir = raw.archiveDir === undefined
    ? join(dirname(stateFile), 'archives')
    : raw.archiveDir
  if (typeof rawArchiveDir !== 'string' || !rawArchiveDir.trim()) {
    throw new Error('archiveDir must be a non-empty path')
  }
  const handoffMode = raw.handoffMode === undefined ? 'off' : String(raw.handoffMode)
  if (handoffMode !== 'off' && handoffMode !== 'archive' && handoffMode !== 'wrapup') {
    throw new Error('handoffMode must be off, archive, or wrapup')
  }
  const handoffEvery = integer('handoffEvery', 90, 2, 99)
  const handoffWrapUpAt = Math.min(integer('handoffWrapUpAt', 82, 1, 98), handoffEvery - 1)
  return {
    target: responsesUrl.href,
    modelsTarget: modelsUrl.href,
    modelsBasePath: `${apiBasePath}/models`,
    port: integer('port', 18886, 0, 65535),
    rotateEvery: integer('rotateEvery', 0, 0, 99),
    timeoutMs: integer('timeoutMs', 300000, 1),
    drainTimeoutMs: integer('drainTimeoutMs', 15000, 0, 300000),
    maxBodyBytes: integer('maxBodyBytes', 64 * 1024 * 1024, 1),
    maxInflight: integer('maxInflight', MAX_INFLIGHT, 1, 1024),
    stateFlushMs: integer('stateFlushMs', DEFAULT_STATE_FLUSH_MS, 0, 60000),
    stateFile,
    runtimeFile: resolve(rawRuntimeFile),
    archiveDir: resolve(rawArchiveDir),
    handoffMode,
    handoffWrapUpAt,
    handoffEvery,
    handoffKeepTurns: integer('handoffKeepTurns', 2, 0, 20),
    handoffMaxBytes: integer('handoffMaxBytes', 1200000, 1024, 64 * 1024 * 1024),
  }
}

function validateState(state) {
  if (!object(state) || state.version !== 1 || !object(state.sessions)) throw new Error('invalid relay state')
  for (const [key, row] of Object.entries(state.sessions)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !object(row) || !/^[a-f0-9-]{36}$/.test(row.alias)
      || !Number.isSafeInteger(row.count) || row.count < 0 || Object.keys(row).some(k => !['alias', 'count'].includes(k))) {
      throw new Error('invalid relay session state')
    }
  }
  return state
}

function atomicSaveSync(file, state) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(state), 'utf8')
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { if (existsSync(temp)) unlinkSync(temp) } catch { /* preserve original failure */ }
  }
}

async function atomicSaveAsync(file, payload) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let handle
  try {
    handle = await openAsync(temp, 'wx', 0o600)
    await handle.writeFile(payload, 'utf8')
    await handle.close()
    handle = undefined
    await renameAsync(temp, file)
  } finally {
    if (handle) await handle.close().catch(() => {})
    await unlinkAsync(temp).catch(() => {})
  }
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('relay state directory must be a real directory')
  if (typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700)
  }
}

function lockState(file) {
  ensurePrivateDir(dirname(file))
  const lock = `${file}.lock`
  const token = randomUUID()
  let fd
  try { fd = openSync(lock, 'wx', 0o600) } catch (error) {
    if (error.code !== 'EEXIST') throw error
    // Serialize stale-lock reclamation via an exclusive guard file to avoid TOCTOU races.
    const reclaim = `${lock}.reclaim`
    let reclaimFd
    try {
      reclaimFd = openSync(reclaim, 'wx', 0o600)
    } catch {
      throw new Error('relay state lock is already held or being reclaimed')
    }
    try {
      const before = lstatSync(lock)
      if (!before.isFile() || before.isSymbolicLink()) throw new Error('relay state lock must be a regular file')
      let record
      try { record = JSON.parse(readFileSync(lock, 'utf8')) } catch { throw new Error('relay state lock is unreadable; inspect it before removing it') }
      if (!Number.isSafeInteger(record.pid) || record.pid < 1) throw new Error('relay state lock has an invalid owner')
      try { process.kill(record.pid, 0); throw new Error('relay state is already in use') } catch (owned) {
        if (owned.code !== 'ESRCH') throw owned
      }
      const after = lstatSync(lock)
      if (!after.isFile() || after.isSymbolicLink() || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) {
        throw new Error('relay state lock changed; retry starting the relay')
      }
      unlinkSync(lock)
      fd = openSync(lock, 'wx', 0o600)
    } finally {
      closeSync(reclaimFd)
      try { unlinkSync(reclaim) } catch {}
    }
  }
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, token })); fsyncSync(fd) }
  catch (error) { try { unlinkSync(lock) } catch {} throw error }
  finally { closeSync(fd) }
  return () => {
    try {
      const info = lstatSync(lock)
      if (info.isFile() && !info.isSymbolicLink() && JSON.parse(readFileSync(lock, 'utf8')).token === token) unlinkSync(lock)
    } catch { /* a missing lock requires no cleanup */ }
  }
}

function requestHeaders(input) {
  const connection = String(input.connection ?? '').split(',').map(s => s.trim().toLowerCase())
  const result = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || HOP_HEADERS.has(key) || connection.includes(key)) continue
    result[key] = Array.isArray(value) ? value.join(', ') : value
  }
  result['accept-encoding'] = 'identity'
  return result
}

function responseHeaders(headers) {
  const connection = String(headers.get('connection') ?? '').split(',').map(s => s.trim().toLowerCase())
  const result = {}
  headers.forEach((value, key) => {
    // fetch returns a decoded stream even when the vendor left an encoding header.
    if (key === 'set-cookie') return
    if (!HOP_HEADERS.has(key) && key !== 'content-encoding' && !connection.includes(key)) result[key] = value
  })
  const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  if (cookies.length) result['set-cookie'] = cookies
  else if (headers.get('set-cookie')) result['set-cookie'] = headers.get('set-cookie')
  return result
}

async function readBody(req, maxBytes) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > maxBytes) throw fail(413, 'request body exceeds relay limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseJsonObject(raw) {
  if (object(raw)) return { value: raw, asString: false }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return object(parsed) ? { value: parsed, asString: true } : null
  } catch {
    return null
  }
}

function windowBaseId(value) {
  if (!nonempty(value)) return ''
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

function rewriteWindowId(value, alias) {
  if (!nonempty(value)) return value
  const colon = value.indexOf(':')
  return colon === -1 ? alias : `${alias}${value.slice(colon)}`
}

function derivedUuid(alias, field, original) {
  const bytes = createHash('sha256').update(`${alias}\0${field}\0${original}`).digest().subarray(0, 16)
  const copy = Buffer.from(bytes)
  copy[6] = (copy[6] & 0x0f) | 0x40
  copy[8] = (copy[8] & 0x3f) | 0x80
  const hex = copy.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function addMetadataOriginalIds(meta, target) {
  if (!object(meta)) return
  for (const key of METADATA_ID_KEYS) {
    if (nonempty(meta[key])) target.add(meta[key])
  }
  for (const key of METADATA_WINDOW_KEYS) {
    const base = windowBaseId(meta[key])
    if (nonempty(base)) target.add(base)
  }
  if (typeof meta['x-codex-turn-metadata'] === 'string') {
    const nested = parseJsonObject(meta['x-codex-turn-metadata'])
    if (nested) addMetadataOriginalIds(nested.value, target)
  }
}

function collectOriginalIds(headers, body) {
  const ids = new Set()
  for (const key of PRIMARY_SESSION_HEADERS) {
    if (nonempty(headers[key])) ids.add(headers[key])
  }
  if (nonempty(body.prompt_cache_key)) ids.add(body.prompt_cache_key)
  for (const key of WINDOW_ID_HEADERS) {
    const base = windowBaseId(headers[key])
    if (nonempty(base)) ids.add(base)
  }
  const headerTurnMeta = parseJsonObject(headers['x-codex-turn-metadata'])
  if (headerTurnMeta) addMetadataOriginalIds(headerTurnMeta.value, ids)
  const bodyClientMeta = parseJsonObject(body.client_metadata)
  if (bodyClientMeta) addMetadataOriginalIds(bodyClientMeta.value, ids)
  return ids
}

function rewriteMetadataObject(meta, alias, originalIds) {
  let changed = false
  const copy = { ...meta }
  for (const key of METADATA_ID_KEYS) {
    if (nonempty(copy[key]) && copy[key] !== alias) {
      copy[key] = alias
      changed = true
    }
  }
  for (const key of METADATA_WINDOW_KEYS) {
    if (nonempty(copy[key])) {
      const next = rewriteWindowId(copy[key], alias)
      if (next !== copy[key]) {
        copy[key] = next
        changed = true
      }
    }
  }
  for (const key of METADATA_TURN_KEYS) {
    if (nonempty(copy[key])) {
      const next = originalIds.has(copy[key]) ? alias : derivedUuid(alias, key, copy[key])
      if (next !== copy[key]) {
        copy[key] = next
        changed = true
      }
    }
  }
  if (typeof copy['x-codex-turn-metadata'] === 'string') {
    const nextTurnMeta = rewriteMetadataJson(copy['x-codex-turn-metadata'], alias, originalIds)
    if (nextTurnMeta !== copy['x-codex-turn-metadata']) {
      copy['x-codex-turn-metadata'] = nextTurnMeta
      changed = true
    }
  }
  return { value: changed ? copy : meta, changed }
}

function rewriteMetadataJson(raw, alias, originalIds) {
  const parsed = parseJsonObject(raw)
  if (!parsed) return raw
  const rewritten = rewriteMetadataObject(parsed.value, alias, originalIds)
  if (!rewritten.changed) return raw
  return parsed.asString ? JSON.stringify(rewritten.value) : rewritten.value
}

function rewriteBodyMetadata(body, alias, originalIds) {
  let changed = false
  let next = body
  const ensureCopy = () => {
    if (!changed) {
      next = { ...body }
      changed = true
    }
  }
  if (nonempty(body.prompt_cache_key) && body.prompt_cache_key !== alias) {
    ensureCopy()
    next.prompt_cache_key = alias
  }
  if (Object.hasOwn(body, 'client_metadata')) {
    const nextClientMeta = rewriteMetadataJson(body.client_metadata, alias, originalIds)
    if (nextClientMeta !== body.client_metadata) {
      ensureCopy()
      next.client_metadata = nextClientMeta
    }
  }
  if (object(body.metadata)) {
    let metaChanged = false
    const metaCopy = { ...body.metadata }
    for (const key of METADATA_ID_KEYS) {
      if (nonempty(metaCopy[key]) && originalIds.has(metaCopy[key]) && metaCopy[key] !== alias) {
        metaCopy[key] = alias
        metaChanged = true
      }
    }
    if (metaChanged) {
      ensureCopy()
      next.metadata = metaCopy
    }
  }
  return { body: next, changed }
}

function identity(headers, body) {
  // x-client-request-id can be unique to a request; prefer actual session fields.
  for (const key of PRIMARY_SESSION_HEADERS) if (nonempty(headers[key])) return { value: headers[key], usedClientRequestId: false }
  if (nonempty(body.prompt_cache_key)) return { value: body.prompt_cache_key, usedClientRequestId: false }
  const clientMeta = parseJsonObject(body.client_metadata)
  if (clientMeta) {
    for (const key of METADATA_ID_KEYS) if (nonempty(clientMeta.value[key])) return { value: clientMeta.value[key], usedClientRequestId: false }
  }
  const turnMeta = parseJsonObject(headers['x-codex-turn-metadata'])
  if (turnMeta) {
    for (const key of METADATA_ID_KEYS) if (nonempty(turnMeta.value[key])) return { value: turnMeta.value[key], usedClientRequestId: false }
  }
  if (nonempty(headers['x-client-request-id'])) return { value: headers['x-client-request-id'], usedClientRequestId: true }
  return { value: '', usedClientRequestId: false }
}

export function classifySessionLimitMessage(message) {
  if (typeof message !== 'string' || !message) return null
  if (LIMIT_100_RE.test(message)) return 'session_100'
  if (LIMIT_250K_RE.test(message)) return 'context_250k'
  return null
}

function extractErrorMessage(buffer) {
  const text = buffer.toString('utf8')
  try {
    const parsed = JSON.parse(text)
    if (object(parsed)) {
      return object(parsed.error) && typeof parsed.error.message === 'string'
        ? parsed.error.message
        : typeof parsed.message === 'string'
          ? parsed.message
          : ''
    }
  } catch {
    return text
  }
  return ''
}

function classifyLimitError(buffer) {
  return classifySessionLimitMessage(extractErrorMessage(buffer))
}

function classifyDiagError(buffer) {
  const msg = extractErrorMessage(buffer)
  const limit = classifySessionLimitMessage(msg)
  if (limit) return limit
  if (INVALID_HISTORY_REF_RE.test(msg)) return 'invalid_history_ref'
  return null
}

async function probeErrorBody(response) {
  const reader = response.body?.getReader()
  const chunks = []
  let size = 0
  if (!reader) return { buffer: Buffer.alloc(0), complete: true, reader: null }
  while (true) {
    const next = await reader.read()
    if (next.done) return { buffer: Buffer.concat(chunks), complete: true, reader }
    const buf = Buffer.from(next.value)
    chunks.push(buf)
    size += buf.length
    if (size > 65536) return { buffer: Buffer.concat(chunks), complete: false, reader }
  }
}

async function* probedStream(probe) {
  if (probe.buffer.length) yield probe.buffer
  if (!probe.complete) while (true) {
    const next = await probe.reader.read()
    if (next.done) break
    yield next.value
  }
}

function appendDiagRow(diagFile, row) {
  const target = resolve(diagFile)
  ensurePrivateDir(dirname(target))
  if (existsSync(target)) {
    const info = lstatSync(target)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('diag file must be a regular file')
  }
  const fd = openSync(target, 'a', 0o600)
  try {
    writeSync(fd, `${JSON.stringify(row)}\n`, undefined, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function buildShapeDiagRow({
  attempt, rotated, response, limitKind, diagErrorKind, inBytes, outgoing,
  headers, outgoingHeaders, body, outBody, originalIds, alias, rewriteClientRequestId,
  activeHandoff, origInputLen,
}) {
  const needles = [...originalIds].filter(s => typeof s === 'string' && s.length >= 8)
  const containsNeedle = (val) => typeof val === 'string' && needles.some(n => val.includes(n))
  const outHeaderLeakNames = Object.entries(outgoingHeaders)
    .filter(([k, v]) => k !== 'authorization' && containsNeedle(v))
    .map(([k]) => k).sort()
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
  const outHeaderOtherUuidNames = Object.entries(outgoingHeaders)
    .filter(([k, v]) => k !== 'authorization' && typeof v === 'string' && uuidRe.test(v) && !v.includes(alias))
    .map(([k]) => k).sort()
  const bodyLeakPaths = []
  const scanMeta = (obj, prefix, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 3) return
    for (const [k, v] of Object.entries(obj)) {
      const p = `${prefix}.${k}`
      if (typeof v === 'string') {
        if (containsNeedle(v)) bodyLeakPaths.push(p)
        else if (v.trim().startsWith('{')) {
          try { scanMeta(JSON.parse(v), p, depth + 1) } catch { /* ignore non-JSON strings */ }
        }
      } else if (object(v)) {
        scanMeta(v, p, depth + 1)
      }
    }
  }
  for (const [k, v] of Object.entries(outBody)) {
    if (k === 'input') continue
    if (typeof v === 'string' && containsNeedle(v)) bodyLeakPaths.push(k)
    else if (k === 'client_metadata' || k === 'metadata') {
      const parsed = parseJsonObject(v)
      if (parsed) scanMeta(parsed.value, k, 1)
    } else if (object(v)) {
      scanMeta(v, k, 1)
    }
  }
  const inputArr = Array.isArray(outBody.input) ? outBody.input : []
  const inputItemTypes = {}
  const messageNonTextBlockShapes = []
  const inputItemIdPrefixes = {}
  const seenItemIds = new Set()
  const openCalls = new Map()
  let itemIdDuplicateCount = 0
  let callIdMismatchCount = 0
  let inputHasCheckpoint = false
  let inputHasHandoffMsg = false
  let inputHasHandoffDoc = false
  let inputHasWrapUpReminder = false
  let inputHasItemId = false
  let inputHasCallId = false
  let inputHasEncrypted = false
  let origIdInInputText = false
  for (const item of inputArr) {
    if (!object(item)) continue
    const t = typeof item.type === 'string' ? item.type : (typeof item.role === 'string' ? `role:${item.role}` : 'unknown')
    inputItemTypes[t] = (inputItemTypes[t] || 0) + 1
    if (typeof item.id === 'string' && item.id) {
      inputHasItemId = true
      const pfx = item.id.slice(0, 4)
      inputItemIdPrefixes[pfx] = (inputItemIdPrefixes[pfx] || 0) + 1
      if (seenItemIds.has(item.id)) itemIdDuplicateCount++
      else seenItemIds.add(item.id)
    }
    if (typeof item.call_id === 'string' && item.call_id) {
      inputHasCallId = true
      if (t === 'function_call' || t === 'custom_tool_call' || t === 'local_shell_call') {
        openCalls.set(item.call_id, t)
      } else if (t === 'function_call_output' || t === 'custom_tool_call_output' || t === 'local_shell_call_output') {
        const expected = t.slice(0, -'_output'.length)
        if (openCalls.get(item.call_id) !== expected) callIdMismatchCount++
        else openCalls.delete(item.call_id)
      }
    }
    if (typeof item.encrypted_content === 'string' && item.encrypted_content) inputHasEncrypted = true
    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (!object(block)) continue
        if (typeof block.text === 'string') {
          if (block.text.includes('<pirten-continuation-checkpoint>')) inputHasCheckpoint = true
          if (block.text.includes('自动本地存档交接 #')) inputHasHandoffMsg = true
          if (block.text.includes('<pirten-handoff-doc>')) inputHasHandoffDoc = true
          if (block.text.includes('自动交接提醒：')) inputHasWrapUpReminder = true
          if (!origIdInInputText && containsNeedle(block.text)) origIdInInputText = true
        } else if (!['input_text', 'output_text', 'text', 'refusal'].includes(block.type) && messageNonTextBlockShapes.length < 16) {
          messageNonTextBlockShapes.push({
            type: typeof block.type === 'string' ? block.type : 'unknown',
            keys: Object.keys(block).sort(),
          })
        }
      }
    }
  }
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  const respHasSetCookie = setCookies.length > 0 || Boolean(response.headers.get('set-cookie'))
  const cm = parseJsonObject(body.client_metadata)?.value
  const tm = parseJsonObject(headers['x-codex-turn-metadata'])?.value
  return {
    t: new Date().toISOString(),
    attempt,
    rotated,
    respStatus: response.status,
    limitKind,
    diagErrorKind,
    inBytes,
    outBytes: outgoing.length,
    reqHeaderNames: Object.keys(headers).sort(),
    reqHasCookie: Boolean(headers.cookie),
    respHeaderNames: Array.from(response.headers.keys()).sort(),
    respHasSetCookie,
    respSetCookieCount: setCookies.length || (respHasSetCookie ? 1 : 0),
    outHeaderLeakNames,
    outHeaderOtherUuidNames,
    bodyKeys: Object.keys(outBody).sort(),
    metadataKeys: object(body.metadata) ? Object.keys(body.metadata).sort() : [],
    clientMetadataKeys: cm ? Object.keys(cm).sort() : [],
    turnMetadataKeys: tm ? Object.keys(tm).sort() : [],
    bodyLeakPaths: bodyLeakPaths.sort(),
    originalIdCount: needles.length,
    rewriteClientRequestId,
    handoffActive: Boolean(activeHandoff),
    handoffGeneration: activeHandoff?.generation || 0,
    handoffStart: activeHandoff?.start ?? 0,
    handoffCut: activeHandoff?.cut ?? 0,
    handoffPreservedCount: activeHandoff?.preservedProtected?.length || 0,
    handoffOrigInputLen: origInputLen,
    inputItemCount: inputArr.length,
    inputItemTypes,
    inputItemIdPrefixes,
    itemIdDuplicateCount,
    callIdMismatchCount: callIdMismatchCount + openCalls.size,
    inputHasCheckpoint,
    inputHasHandoffMsg,
    inputHasHandoffDoc,
    inputHasWrapUpReminder,
    inputHasItemId,
    inputHasCallId,
    inputHasEncrypted,
    origIdInInputText,
    messageNonTextBlockShapes,
  }
}

export function createRelay(rawOptions = {}) {
  const options = normalizedOptions(rawOptions)
  const mediaConverter = rawOptions.mediaConverter ?? null
  if (mediaConverter !== null && (!object(mediaConverter) || typeof mediaConverter.convertBody !== 'function')) {
    throw new TypeError('mediaConverter must expose a convertBody(body, options) function')
  }
  const onEvent = typeof rawOptions.onEvent === 'function' ? rawOptions.onEvent : null
  const recentEvents = []
  const status = {
    service: 'magpie-pirten-guard',
    ready: false,
    port: options.port,
    requests: 0,
    attempts: 0,
    rotations: 0,
    retries: 0,
    active: 0,
    cancelled: 0,
    failed: 0,
    sessions: 0,
    imagesConverted: 0,
    imagesCacheHits: 0,
    imagesFailed: 0,
    imagesSkipped: 0,
    runtimeActive: false,
    runtimeError: null,
    diagCount: 0,
    diagLastError: null,
    handoffs: 0,
    handoffWrapUps: 0,
    handoffBytesArchived: 0,
    handoffErrors: 0,
    handoffLastError: null,
  }
  const handoffStates = new Map()
  const wrapUpStates = new Map()
  const rememberBounded = (map, sessionKey, record) => {
    map.delete(sessionKey)
    map.set(sessionKey, record)
    while (map.size > MAX_SESSIONS) {
      const oldest = map.keys().next().value
      map.delete(oldest)
    }
  }
  const rememberHandoff = (sessionKey, record) => rememberBounded(handoffStates, sessionKey, record)
  const rememberWrapUp = (sessionKey, record) => rememberBounded(wrapUpStates, sessionKey, record)
  const defaultRuntime = () => ({
    rotateEvery: options.rotateEvery,
    retryOn100: true,
    retryOn250k: true,
    handoffMode: options.handoffMode,
    handoffWrapUpAt: options.handoffWrapUpAt,
    handoffEvery: options.handoffEvery,
    handoffKeepTurns: options.handoffKeepTurns,
    handoffMaxBytes: options.handoffMaxBytes,
    diagEnabled: false,
    diagFile: join(dirname(options.runtimeFile), 'diag-shapes.jsonl'),
    diagMaxEntries: 20,
    diagOnlyLimitErrors: false,
  })
  let runtimeCache = defaultRuntime()
  let lastRuntimeCheckAt = 0
  let lastRuntimeSig = ''
  let lastDiagKey = ''
  function getRuntimeConfig(force = false) {
    const now = Date.now()
    if (!force && now - lastRuntimeCheckAt < 1000) return runtimeCache
    lastRuntimeCheckAt = now
    let info
    try {
      info = lstatSync(options.runtimeFile)
    } catch (err) {
      if (err?.code === 'ENOENT') {
        lastRuntimeSig = ''
        runtimeCache = defaultRuntime()
        status.runtimeActive = false
        status.runtimeError = null
        lastDiagKey = ''
      } else {
        status.runtimeError = String(err?.code || err?.message || 'stat_error').slice(0, 80)
      }
      return runtimeCache
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      status.runtimeError = 'runtime_not_regular_file'
      return runtimeCache
    }
    const sig = `${info.ino}:${info.size}:${info.mtimeMs}`
    if (!force && sig === lastRuntimeSig) return runtimeCache
    try {
      const parsed = JSON.parse(readFileSync(options.runtimeFile, 'utf8'))
      if (!object(parsed)) throw new Error('runtime_must_be_object')
      const base = defaultRuntime()
      const bounded = (val, fallback, min, max) => (Number.isSafeInteger(val) && val >= min && val <= max ? val : fallback)
      const handoffEvery = bounded(parsed.handoffEvery, base.handoffEvery, 2, 99)
      const handoffWrapUpAt = Math.min(bounded(parsed.handoffWrapUpAt, base.handoffWrapUpAt, 1, 98), handoffEvery - 1)
      const next = {
        rotateEvery: bounded(parsed.rotateEvery, base.rotateEvery, 0, 99),
        retryOn100: parsed.retryOn100 !== false,
        retryOn250k: parsed.retryOn250k !== false,
        handoffMode: parsed.handoffMode === 'archive' || parsed.handoffMode === 'wrapup' || parsed.handoffMode === 'off' ? parsed.handoffMode : base.handoffMode,
        handoffWrapUpAt,
        handoffEvery,
        handoffKeepTurns: bounded(parsed.handoffKeepTurns, base.handoffKeepTurns, 0, 20),
        handoffMaxBytes: bounded(parsed.handoffMaxBytes, base.handoffMaxBytes, 1024, 64 * 1024 * 1024),
        diagEnabled: parsed.diagEnabled === true,
        diagFile: typeof parsed.diagFile === 'string' && parsed.diagFile.trim() ? resolve(parsed.diagFile.trim()) : base.diagFile,
        diagMaxEntries: bounded(parsed.diagMaxEntries, base.diagMaxEntries, 1, 200),
        diagOnlyLimitErrors: parsed.diagOnlyLimitErrors === true,
      }
      const diagKey = next.diagEnabled ? `${next.diagFile}:${next.diagMaxEntries}:${next.diagOnlyLimitErrors}` : ''
      if (diagKey !== lastDiagKey) {
        status.diagCount = 0
        status.diagLastError = null
        lastDiagKey = diagKey
      }
      runtimeCache = next
      lastRuntimeSig = sig
      status.runtimeActive = true
      status.runtimeError = null
    } catch (err) {
      status.runtimeError = String(err?.message || 'invalid_runtime_json').slice(0, 80)
    }
    return runtimeCache
  }
  const recordEvent = (entry) => {
    recentEvents.unshift(entry)
    if (recentEvents.length > 30) recentEvents.length = 30
    if (onEvent) {
      try { onEvent(entry) } catch { /* observer must not break proxying */ }
    }
  }
  const inflight = new Set()
  const activeTasks = new Set()
  let state, unlock, started = false, closing = false
  let stateSeq = 0
  let savedSeq = 0
  let stateFlushTimer = null
  let stateSaveInflight = null

  function flushStateAsync() {
    if (stateSaveInflight || stateSeq === savedSeq || !state) return stateSaveInflight
    stateSaveInflight = (async () => {
      try {
        while (stateSeq > savedSeq && state) {
          const targetSeq = stateSeq
          const payload = JSON.stringify(state)
          await atomicSaveAsync(options.stateFile, payload)
          if (targetSeq > savedSeq) savedSeq = targetSeq
        }
      } catch {
        // Retry on next mutation or close() without breaking live proxying.
      } finally {
        stateSaveInflight = null
      }
    })()
    return stateSaveInflight
  }

  function scheduleStateFlush() {
    if (stateSeq === savedSeq) return
    if (options.stateFlushMs === 0) {
      if (!stateSaveInflight) {
        atomicSaveSync(options.stateFile, state)
        savedSeq = stateSeq
      } else {
        flushStateAsync()
      }
      return
    }
    if (stateFlushTimer || stateSaveInflight) return
    stateFlushTimer = setTimeout(() => {
      stateFlushTimer = null
      flushStateAsync()
    }, options.stateFlushMs)
    stateFlushTimer.unref?.()
  }

  function reserve(key, forceRotation, previousAlias = null, rotateEvery = options.rotateEvery) {
    const old = state.sessions[key]
    // If another concurrent request already rotated past previousAlias, reuse the newer alias.
    const alreadyRotated = Boolean(forceRotation && previousAlias && old && old.alias !== previousAlias)
    const rotated = !alreadyRotated && Boolean(old && (forceRotation || (rotateEvery > 0 && old.count >= rotateEvery)))
    const row = !old || rotated ? { alias: randomUUID(), count: 1 } : { alias: old.alias, count: old.count + 1 }
    delete state.sessions[key]
    state.sessions[key] = row
    const keys = Object.keys(state.sessions)
    if (keys.length > MAX_SESSIONS) {
      for (let i = 0; i < keys.length - MAX_SESSIONS; i++) delete state.sessions[keys[i]]
    }
    stateSeq++
    status.sessions = Object.keys(state.sessions).length
    if (rotated) status.rotations++
    // Persist immediately when creating or rotating an alias (unless an async flush is already mid-flight);
    // coalesce steady-state count increments off the request hot path.
    if ((!old || rotated) && !stateSaveInflight) {
      if (stateFlushTimer) { clearTimeout(stateFlushTimer); stateFlushTimer = null }
      atomicSaveSync(options.stateFile, state)
      savedSeq = stateSeq
    } else if (!old || rotated) {
      if (stateFlushTimer) { clearTimeout(stateFlushTimer); stateFlushTimer = null }
      flushStateAsync()
    } else {
      scheduleStateFlush()
    }
    return { alias: row.alias, rotated }
  }

  const server = http.createServer((req, res) => {
    const task = (async () => {
    let controller, timeout
    let clientAborted = false
    let timedOut = false
    const startedAt = Date.now()
    let eventRecorded = false
    let reqRotated = false
    let reqRetried = false
    let reqImagesConverted = 0
    let reqImagesFailed = 0
    const json = (code, value) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    try {
      if (req.headers.origin) throw fail(403, 'browser-origin requests are not accepted')
      let url
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { throw fail(400, 'invalid request URL') }
      if (req.method === 'GET' && url.pathname === '/health') { json(200, { ...status, recentEvents: recentEvents.slice(0, 15) }); return }
      const isModelsList = req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/v1/models/')
      const isModelItem = req.method === 'GET' && url.pathname.startsWith('/v1/models/') && url.pathname.length > '/v1/models/'.length
      if (isModelsList || isModelItem) {
        if (!status.ready || closing) throw fail(503, 'relay is not ready')
        if (!nonempty(req.headers.authorization)) throw fail(401, 'Authorization header required')
        if (inflight.size >= options.maxInflight) throw fail(503, 'relay concurrency limit reached')
        const target = new URL(options.modelsTarget)
        if (isModelItem) {
          const rawSeg = url.pathname.slice('/v1/models/'.length)
          if (!rawSeg || rawSeg.includes('/') || rawSeg === '.' || rawSeg === '..' || /%2f|%5c|\\/i.test(rawSeg)) {
            throw fail(400, 'invalid model id')
          }
          let decoded
          try { decoded = decodeURIComponent(rawSeg) } catch { throw fail(400, 'invalid model id') }
          if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
            throw fail(400, 'invalid model id')
          }
          target.pathname = `${options.modelsBasePath}/${rawSeg}`
        }
        target.search = url.search
        controller = new AbortController()
        timeout = setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs)
        inflight.add(controller)
        status.active++
        req.once('aborted', () => { clientAborted = true; controller.abort() })
        res.once('close', () => { if (!res.writableFinished) { clientAborted = true; controller.abort() } })
        const headers = requestHeaders(req.headers)
        const response = await fetch(target, { method: 'GET', headers, redirect: 'manual', signal: controller.signal })
        res.writeHead(response.status, responseHeaders(response.headers))
        res.flushHeaders()
        if (response.body) await pipeline(Readable.fromWeb(response.body), res, { signal: controller.signal })
        else res.end()
        return
      }
      if (req.method !== 'POST' || url.pathname !== '/v1/responses') throw fail(404, 'endpoint not found')
      if (!status.ready || closing) throw fail(503, 'relay is not ready')
      if (!nonempty(req.headers.authorization)) throw fail(401, 'Authorization header required')
      if (inflight.size >= options.maxInflight) throw fail(503, 'relay concurrency limit reached')
      controller = new AbortController()
      timeout = setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs)
      inflight.add(controller)
      status.active++
      req.once('aborted', () => { clientAborted = true; controller.abort() })
      res.once('close', () => { if (!res.writableFinished) { clientAborted = true; controller.abort() } })
      let bytes = await readBody(req, options.maxBodyBytes)
      let body
      try { body = JSON.parse(bytes.toString('utf8')) } catch { throw fail(400, 'request body must be valid JSON') }
      if (!object(body)) throw fail(400, 'request body must be a JSON object')
      if (body.previous_response_id || body.conversation) throw fail(409, 'relay requires complete input history without previous_response_id or conversation')
      if (!Array.isArray(body.input) && typeof body.input !== 'string') throw fail(400, 'complete input history is required')
      const headers = requestHeaders(req.headers)
      const idInfo = identity(headers, body)
      if (!idInfo.value) throw fail(409, 'a stable session header or prompt_cache_key is required')
      const key = createHash('sha256').update(idInfo.value).digest('hex')
      let effectiveBody = body
      let baseBytes = bytes
      let mediaChanged = false
      if (mediaConverter) {
        const mediaResult = await mediaConverter.convertBody(body, { signal: controller.signal })
        status.imagesConverted += Number(mediaResult?.converted) || 0
        status.imagesCacheHits += Number(mediaResult?.cacheHits) || 0
        status.imagesFailed += Number(mediaResult?.failed) || 0
        status.imagesSkipped += Number(mediaResult?.skipped) || 0
        reqImagesConverted = Number(mediaResult?.converted) || 0
        reqImagesFailed = Number(mediaResult?.failed) || 0
        if (mediaResult?.changed) {
          effectiveBody = mediaResult.body
          mediaChanged = true
          baseBytes = Buffer.from(JSON.stringify(effectiveBody))
        }
      }
      const runtime = getRuntimeConfig()
      const originalIds = collectOriginalIds(headers, body)
      const rewriteClientRequestId = idInfo.usedClientRequestId
        || (nonempty(headers['x-client-request-id']) && originalIds.has(headers['x-client-request-id']))
      let activeHandoff = null
      let attemptBody = effectiveBody
      let attemptBodyChanged = mediaChanged
      let forceHandoffRotate = false
      const runArchiveHandoff = (keepTurns, { docPath = '', docText = '', minSavingsRatio = 0 } = {}) => {
        if (!Array.isArray(effectiveBody.input)) return null
        try {
          const created = createArchiveHandoff(effectiveBody.input, {
            archiveDir: options.archiveDir,
            keepTurns,
            generation: (activeHandoff?.generation || 0) + 1,
            previousArchivePath: activeHandoff?.archivePath || '',
            handoffDocPath: docPath,
            handoffDocText: docText,
            minSavingsRatio,
            compareBytes: nonMediaTextBytes(attemptBody.input),
          })
          if (!created) return null
          if (activeHandoff && created.cut <= activeHandoff.cut) return null
          const record = {
            start: created.start,
            cut: created.cut,
            preservedProtected: created.preservedProtected || [],
            fingerprint: created.fingerprint,
            generation: created.generation,
            handoffMessage: created.handoffMessage,
            archivePath: created.archive.filePath,
            postBytes: created.postBytes,
          }
          rememberHandoff(key, record)
          wrapUpStates.delete(key)
          activeHandoff = record
          attemptBody = { ...effectiveBody, input: created.input }
          attemptBodyChanged = true
          status.handoffs++
          status.handoffBytesArchived += created.archive.byteLength
          status.handoffLastError = null
          return record
        } catch (err) {
          status.handoffErrors++
          status.handoffLastError = String(err?.code || err?.message || 'handoff_error').slice(0, 80)
          return null
        }
      }
      if ((runtime.handoffMode === 'archive' || runtime.handoffMode === 'wrapup') && Array.isArray(effectiveBody.input)) {
        const stored = handoffStates.get(key)
        if (stored && effectiveBody.input.length >= stored.cut
          && prefixFingerprint(effectiveBody.input, stored.start, stored.cut) === stored.fingerprint) {
          activeHandoff = stored
          const leading = effectiveBody.input.slice(0, stored.start).concat(stored.preservedProtected || [])
          attemptBody = {
            ...effectiveBody,
            input: leading.concat([stored.handoffMessage], effectiveBody.input.slice(stored.cut)),
          }
          attemptBodyChanged = true
        } else if (stored) {
          handoffStates.delete(key)
        }
        const existingRow = state.sessions[key]
        const currentCount = existingRow ? existingRow.count : 0
        const postBytes = nonMediaTextBytes(attemptBody.input)
        const nearTurnCap = currentCount >= runtime.handoffEvery
        const byteCapCooldownOk = !activeHandoff
          || currentCount >= 6
          || postBytes > Math.max(runtime.handoffMaxBytes, activeHandoff.postBytes || 0) + 262144
        const nearByteCap = postBytes > runtime.handoffMaxBytes && byteCapCooldownOk
        const byteCapSavings = nearTurnCap ? 0 : 0.1
        if (runtime.handoffMode === 'wrapup') {
          const pendingWrap = wrapUpStates.get(key)
          const fencedText = pendingWrap
            ? extractInlineHandoffFence(effectiveBody.input.slice(pendingWrap.baseLen))
            : ''
          if (pendingWrap && fencedText) {
            if (runArchiveHandoff(0, { docText: fencedText })) {
              forceHandoffRotate = true
            }
          } else if (nearTurnCap || nearByteCap) {
            if (runArchiveHandoff(runtime.handoffKeepTurns, { minSavingsRatio: byteCapSavings })) {
              forceHandoffRotate = true
            }
          } else if (!pendingWrap && currentCount >= runtime.handoffWrapUpAt && isInputTailSafe(attemptBody.input)) {
            try {
              const nextGen = (activeHandoff?.generation || 0) + 1
              const wrapMsg = buildWrapUpMessage(currentCount, runtime.handoffEvery)
              attemptBody = { ...attemptBody, input: attemptBody.input.concat([wrapMsg]) }
              attemptBodyChanged = true
              rememberWrapUp(key, { generation: nextGen, baseLen: effectiveBody.input.length })
              status.handoffWrapUps++
            } catch (err) {
              status.handoffErrors++
              status.handoffLastError = String(err?.code || err?.message || 'wrapup_error').slice(0, 80)
            }
          }
        } else if (nearTurnCap || nearByteCap) {
          if (runArchiveHandoff(runtime.handoffKeepTurns, { minSavingsRatio: byteCapSavings })) {
            forceHandoffRotate = true
          }
        }
      }
      status.requests++
      let lastAlias = null
      for (let attempt = 0; attempt < 2; attempt++) {
        controller.signal.throwIfAborted()
        const reservation = reserve(key, attempt > 0 || forceHandoffRotate, lastAlias, runtime.rotateEvery)
        forceHandoffRotate = false
        const alias = reservation.alias
        lastAlias = alias
        if (reservation.rotated) reqRotated = true
        const outgoingHeaders = { ...headers, session_id: alias, 'x-session-id': alias }
        for (const name of SESSION_HEADERS) {
          if (name === 'x-client-request-id' && !rewriteClientRequestId) continue
          if (Object.hasOwn(headers, name)) outgoingHeaders[name] = alias
        }
        for (const name of WINDOW_ID_HEADERS) {
          if (nonempty(headers[name])) outgoingHeaders[name] = rewriteWindowId(headers[name], alias)
        }
        if (typeof headers['x-codex-turn-metadata'] === 'string') {
          outgoingHeaders['x-codex-turn-metadata'] = rewriteMetadataJson(headers['x-codex-turn-metadata'], alias, originalIds)
        }
        let rewritten = rewriteBodyMetadata(attemptBody, alias, originalIds)
        let outgoing = rewritten.changed
          ? Buffer.from(JSON.stringify(rewritten.body))
          : (attemptBodyChanged ? Buffer.from(JSON.stringify(attemptBody)) : bytes)
        status.attempts++
        const target = new URL(options.target)
        target.search = url.search
        const response = await fetch(target, { method: 'POST', headers: outgoingHeaders, body: outgoing, redirect: 'manual', signal: controller.signal })
        let probe
        let limitKind = null
        let diagErrorKind = null
        if (response.status === 400) {
          probe = await probeErrorBody(response)
          limitKind = probe.complete ? classifyLimitError(probe.buffer) : null
          diagErrorKind = probe.complete ? classifyDiagError(probe.buffer) : null
        }
        const shouldDiag = runtime.diagEnabled
          && status.diagCount < runtime.diagMaxEntries
          && (!runtime.diagOnlyLimitErrors || limitKind !== null || diagErrorKind === 'invalid_history_ref')
        if (shouldDiag) {
          try {
            const diagRow = buildShapeDiagRow({
              attempt,
              rotated: reqRotated,
              response,
              limitKind,
              diagErrorKind,
              inBytes: baseBytes.length,
              outgoing,
              headers,
              outgoingHeaders,
              body,
              outBody: rewritten.body,
              originalIds,
              alias,
              rewriteClientRequestId,
              activeHandoff,
              origInputLen: Array.isArray(effectiveBody.input) ? effectiveBody.input.length : 0,
            })
            appendDiagRow(runtime.diagFile, diagRow)
            status.diagCount++
            status.diagLastError = null
          } catch (diagErr) {
            status.diagLastError = String(diagErr?.code || diagErr?.message || 'diag_write_error').slice(0, 80)
          }
        }
        const allowRetry = (limitKind === 'session_100' && runtime.retryOn100)
          || (limitKind === 'context_250k' && runtime.retryOn250k)
        if (response.status === 400 && attempt === 0 && allowRetry) {
          await probe.reader?.cancel().catch(() => {})
          if (runtime.handoffMode === 'archive' || runtime.handoffMode === 'wrapup') {
            const pendingWrap = wrapUpStates.get(key)
            const fencedText = pendingWrap && Array.isArray(effectiveBody.input)
              ? extractInlineHandoffFence(effectiveBody.input.slice(pendingWrap.baseLen))
              : ''
            const keepOnRetry = (limitKind === 'session_100' || fencedText) ? 0 : Math.min(runtime.handoffKeepTurns, 2)
            runArchiveHandoff(keepOnRetry, { docText: fencedText })
          }
          status.retries++
          reqRetried = true
          continue
        }
        const errorText = probe ? probe.buffer.toString('utf8') : ''
        const category = response.status >= 200 && response.status < 300
          ? 'ok'
          : response.status === 403
            ? 'no_subscription'
            : limitKind === 'session_100'
              ? 'session_100'
              : limitKind === 'context_250k'
                ? 'context_250k'
                : diagErrorKind === 'invalid_history_ref'
                  ? 'invalid_history_ref'
                  : (probe && SENSITIVE_BLOCKED_RE.test(errorText))
                    ? 'sensitive_blocked'
                    : (probe && /本站只收文本/.test(errorText))
                      ? 'image_blocked'
                      : 'other_err'
        res.writeHead(response.status, responseHeaders(response.headers))
        res.flushHeaders()
        // Release potentially multi-megabyte request payloads before streaming long SSE replies.
        bytes = null
        baseBytes = null
        body = null
        effectiveBody = null
        attemptBody = null
        rewritten = null
        outgoing = null
        if (probe) await pipeline(Readable.from(probedStream(probe)), res, { signal: controller.signal })
        else if (response.body) await pipeline(Readable.fromWeb(response.body), res, { signal: controller.signal })
        else res.end()
        recordEvent({
          time: new Date().toISOString(),
          status: response.status,
          category,
          rotated: reqRotated,
          retried: reqRetried,
          imagesConverted: reqImagesConverted,
          imagesFailed: reqImagesFailed,
          ms: Date.now() - startedAt,
        })
        eventRecorded = true
        return
      }
    } catch (error) {
      const isClientCancel = Boolean(clientAborted && !timedOut && !error.status)
      if (isClientCancel) status.cancelled++
      else status.failed++
      const code = isClientCancel ? 499 : (error.status ?? (controller?.signal.aborted ? 504 : 502))
      if (!eventRecorded && req.method === 'POST' && (req.url ?? '').startsWith('/v1/responses')) {
        recordEvent({
          time: new Date().toISOString(),
          status: code,
          category: (isClientCancel || code === 504) ? 'cancelled' : 'other_err',
          rotated: reqRotated,
          retried: reqRetried,
          imagesConverted: reqImagesConverted,
          imagesFailed: reqImagesFailed,
          ms: Date.now() - startedAt,
        })
      }
      if (!res.headersSent && !res.destroyed) {
        let message
        if (error.status) message = error.message
        else if (isClientCancel) message = 'request cancelled by client'
        else if (code === 504) message = 'relay request timed out or was cancelled'
        else {
          const detail = safeForwardErrorDetail(error)
          message = detail ? `relay could not forward request (${detail})` : 'relay could not forward request'
        }
        json(code, { error: { message } })
      } else if (!res.destroyed) res.destroy()
    } finally {
      clearTimeout(timeout)
      if (controller) { inflight.delete(controller); status.active-- }
    }
    })()
    activeTasks.add(task)
    task.finally(() => activeTasks.delete(task))
  })
  server.keepAliveTimeout = Math.min(65000, Math.max(0, options.timeoutMs - 1000))
  server.headersTimeout = Math.min(70000, Math.max(server.keepAliveTimeout + 1000, 30000))
  if (options.timeoutMs > 0 && server.headersTimeout > options.timeoutMs) {
    server.headersTimeout = options.timeoutMs
    server.keepAliveTimeout = Math.max(0, options.timeoutMs - 100)
  }
  server.requestTimeout = options.timeoutMs

  return {
    status, stateFile: options.stateFile, server,
    async start() {
      if (started) throw new Error('relay has already been started')
      if (closing) throw new Error('relay is closing')
      started = true
      try {
        unlock = lockState(options.stateFile)
        state = existsSync(options.stateFile) ? validateState(JSON.parse(readFileSync(options.stateFile, 'utf8'))) : { version: 1, sessions: {} }
        status.sessions = Object.keys(state.sessions).length
        const address = await new Promise((resolveListen, rejectListen) => {
          const error = value => { server.off('listening', listening); rejectListen(value) }
          const listening = () => { server.off('error', error); resolveListen(server.address()) }
          server.once('error', error); server.once('listening', listening); server.listen(options.port, '127.0.0.1')
        })
        if (closing) {
          await new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections?.() })
          throw new Error('relay closed during startup')
        }
        status.ready = true
        status.port = address.port
        return address
      } catch (error) { unlock?.(); unlock = undefined; throw error }
    },
    async close() {
      closing = true
      status.ready = false
      const closePromise = server.listening
        ? new Promise(resolveClose => { server.close(resolveClose); server.closeIdleConnections?.() })
        : Promise.resolve()
      if (activeTasks.size > 0 && options.drainTimeoutMs > 0) {
        let drainTimer
        await Promise.race([
          Promise.allSettled(Array.from(activeTasks)),
          new Promise(r => { drainTimer = setTimeout(r, options.drainTimeoutMs) }),
        ])
        clearTimeout(drainTimer)
      }
      if (activeTasks.size > 0) {
        for (const controller of inflight) controller.abort()
        server.closeAllConnections?.()
        let grace
        await Promise.race([
          Promise.allSettled(Array.from(activeTasks)),
          new Promise(r => { grace = setTimeout(r, 1000) }),
        ])
        clearTimeout(grace)
      } else {
        server.closeAllConnections?.()
      }
      await closePromise
      if (stateFlushTimer) { clearTimeout(stateFlushTimer); stateFlushTimer = null }
      if (stateSaveInflight) await stateSaveInflight.catch(() => {})
      if (state && stateSeq > savedSeq) {
        try {
          atomicSaveSync(options.stateFile, state)
          savedSeq = stateSeq
        } catch { /* best-effort final flush */ }
      }
      unlock?.(); unlock = undefined
    },
  }
}
