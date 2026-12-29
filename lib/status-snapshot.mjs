/** Builds a redacted monitoring snapshot for the Magpie plugin page.
 * Contains only counters, status codes, truncated hashes, and timings —
 * never prompts, responses, credentials, aliases, or raw session IDs.
 */
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { classifySessionLimitMessage, SENSITIVE_BLOCKED_RE } from './relay.mjs'

const USAGE_TAIL_BYTES = 2 * 1024 * 1024
const CACHED_MEDIA_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif|bmp|tiff|mp3|wav|ogg|opus|flac|aac|m4a|webm|mp4|mov|mkv|avi|mpeg|pdf|txt|md|csv|json|xml|zip|docx|xlsx|pptx)$/
const MAX_USAGE_EVENTS = 15
const HARD_TURN_LIMIT = 100
const DEFAULT_WARN_TURNS = 80
const MAX_CACHE_ENTRIES = 8

const sessionsCache = new Map()
const mediaCache = new Map()
const usageCache = new Map()
const providersCache = new Map()

function statSig(filePath) {
  try {
    const st = statSync(filePath)
    return `${st.ino}:${st.size}:${st.mtimeMs}`
  } catch {
    return null
  }
}

function readCached(cache, key, sig, compute) {
  const hit = cache.get(key)
  if (hit && hit.sig === sig) {
    cache.delete(key)
    cache.set(key, hit)
    return hit.value
  }
  const value = compute()
  cache.delete(key)
  cache.set(key, { sig, value })
  while (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value)
  }
  return value
}

function defaultDataDir() {
  const base = join(homedir(), '.config', 'magpie')
  const guardDir = join(base, 'pirten-guard')
  const legacyDir = join(base, 'pirten-continuation')
  return existsSync(guardDir) ? guardDir : existsSync(legacyDir) ? legacyDir : guardDir
}

function classifyError(status, err) {
  const msg = String(err || '')
  if (status >= 200 && status < 300) return 'ok'
  if (status === 499) return 'cancelled'
  if (status === 403) return 'no_subscription'
  const limitKind = classifySessionLimitMessage(msg)
  if (limitKind) return limitKind
  if (SENSITIVE_BLOCKED_RE.test(msg)) return 'sensitive_blocked'
  if (/本站只收文本/.test(msg)) return 'image_blocked'
  if (status >= 400) return 'other_err'
  return 'unknown'
}

function readJsonTail(filePath, maxBytes = USAGE_TAIL_BYTES) {
  let size = 0
  try { size = statSync(filePath).size } catch { return [] }
  if (size <= 0) return []
  const start = Math.max(0, size - maxBytes)
  const buf = Buffer.alloc(size - start)
  let fd
  try {
    fd = openSync(filePath, 'r')
    const bytesRead = requireReadSync(fd, buf, start)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const lines = text.split('\n')
    if (start > 0) lines.shift()
    return lines
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function requireReadSync(fd, buf, position) {
  let offset = 0
  while (offset < buf.length) {
    const n = readSync(fd, buf, offset, buf.length - offset, position + offset)
    if (n <= 0) break
    offset += n
  }
  return offset
}

function readSessionsSummary(stateFile, rotateEvery, warnTurns = DEFAULT_WARN_TURNS) {
  const empty = { total: 0, maxCount: 0, warnCount: 0, limitCount: 0, items: [] }
  const sig = statSig(stateFile)
  if (!sig) return empty
  const safeWarn = Number.isSafeInteger(warnTurns) && warnTurns >= 1 && warnTurns < HARD_TURN_LIMIT
    ? warnTurns
    : DEFAULT_WARN_TURNS
  const key = `${stateFile}\0${rotateEvery}\0${safeWarn}`
  return readCached(sessionsCache, key, sig, () => {
    try {
      const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (!raw || raw.version !== 1 || !raw.sessions || typeof raw.sessions !== 'object') {
        return empty
      }
      const items = []
      let maxCount = 0
      let warnCount = 0
      let limitCount = 0
      for (const [sessionKey, row] of Object.entries(raw.sessions)) {
        if (!/^[a-f0-9]{64}$/.test(sessionKey) || !row || !Number.isSafeInteger(row.count) || row.count < 0) continue
        if (row.count > maxCount) maxCount = row.count
        if (row.count >= HARD_TURN_LIMIT) limitCount++
        else if (row.count >= safeWarn) warnCount++
        const useRotate = rotateEvery > 0
        const limit = useRotate ? rotateEvery : HARD_TURN_LIMIT
        const ratio = useRotate
          ? Math.min(1.5, row.count / rotateEvery)
          : Math.min(1, row.count / HARD_TURN_LIMIT)
        const state = useRotate
          ? (row.count >= rotateEvery ? 'rotate' : row.count >= Math.floor(rotateEvery * 0.8) ? 'near' : 'ok')
          : (row.count >= HARD_TURN_LIMIT ? 'limit' : row.count >= safeWarn ? 'warn' : 'ok')
        items.push({
          idShort: sessionKey.slice(0, 8),
          count: row.count,
          rotateEvery,
          limit,
          warnAt: safeWarn,
          remaining: Math.max(0, limit - row.count),
          ratio: Number(ratio.toFixed(3)),
          state,
        })
      }
      items.sort((a, b) => b.count - a.count)
      return { total: items.length, maxCount, warnCount, limitCount, items: items.slice(0, 20) }
    } catch {
      return empty
    }
  })
}

function readMediaCacheSummary(mediaDir) {
  const sig = statSig(mediaDir)
  if (!sig) return { count: 0, totalKB: 0 }
  return readCached(mediaCache, mediaDir, sig, () => {
    try {
      let count = 0
      let totalBytes = 0
      for (const name of readdirSync(mediaDir)) {
        if (!CACHED_MEDIA_RE.test(name)) continue
        const info = lstatSync(join(mediaDir, name))
        if (!info.isFile() || info.isSymbolicLink()) continue
        count++
        totalBytes += info.size
      }
      return { count, totalKB: Math.round(totalBytes / 1024) }
    } catch {
      return { count: 0, totalKB: 0 }
    }
  })
}

function readUsageSummary(usageFile, providerIds = ['pirten', 'pirten-2']) {
  const list = Array.isArray(providerIds) && providerIds.length > 0 ? providerIds : ['pirten', 'pirten-2']
  const emptyCounts = { total: 0, ok: 0, session100: 0, context250k: 0, sensitiveBlocked: 0, imageBlocked: 0, noSub403: 0, cancelled: 0, otherErr: 0 }
  const sig = statSig(usageFile)
  if (!sig) return { counts: emptyCounts, recent: [] }
  const cacheKey = `${usageFile}\0${list.join(',')}`
  return readCached(usageCache, cacheKey, sig, () => {
    const providerSet = new Set(list)
    const counts = { ...emptyCounts }
    const recent = []
    const lines = readJsonTail(usageFile)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      let d
      try { d = JSON.parse(line) } catch { continue }
      if (!providerSet.has(d.provider)) continue
      counts.total++
      const status = Number(d.status) || 0
      const category = classifyError(status, d.err || d.error)
      if (category === 'ok') counts.ok++
      else if (category === 'session_100') counts.session100++
      else if (category === 'context_250k') counts.context250k++
      else if (category === 'sensitive_blocked') counts.sensitiveBlocked++
      else if (category === 'image_blocked') counts.imageBlocked++
      else if (category === 'no_subscription') counts.noSub403++
      else if (category === 'cancelled') counts.cancelled++
      else counts.otherErr++
      if (recent.length < MAX_USAGE_EVENTS) {
        recent.push({
          time: typeof d.t === 'string' ? d.t : '',
          status,
          category,
          ms: typeof d.ms === 'number' && Number.isFinite(d.ms) ? Math.round(d.ms) : null,
          imageBytes: Number(d.up_parts?.images) || 0,
          upBytes: Number(d.up_bytes) || 0,
          sessionShort: typeof d.session === 'string' ? d.session.slice(0, 8) : '',
        })
      }
    }
    return { counts, recent }
  })
}

function readProviderRoutingStatus(providersFile, relayPort) {
  const sig = statSig(providersFile)
  if (!sig) return { routedToRelay: null, endpointLabel: '' }
  return readCached(providersCache, `${providersFile}\0${relayPort}`, sig, () => {
    try {
      const parsed = JSON.parse(readFileSync(providersFile, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : Object.values(parsed || {})
      const pirten = list.find(item => item && item.id === 'pirten')
      if (!pirten) return { routedToRelay: false, endpointLabel: '未找到 pirten 供应商' }
      const rawUrl = String(pirten.responses || pirten.baseURL || pirten.url || '')
      let origin = ''
      try { const u = new URL(rawUrl); origin = `${u.origin}${u.pathname}` } catch { origin = '' }
      const expected = `http://127.0.0.1:${relayPort}`
      return { routedToRelay: origin.startsWith(expected), endpointLabel: origin }
    } catch {
      return { routedToRelay: null, endpointLabel: '' }
    }
  })
}

export function buildSnapshot({
  relayStatus,
  recentEvents = [],
  config,
  stateFile = join(defaultDataDir(), 'sessions.json'),
  mediaCacheDir = join(defaultDataDir(), 'media'),
  usageFile = join(homedir(), '.config', 'magpie', 'usage.jsonl'),
  providersFile = join(homedir(), '.config', 'magpie', 'providers.json'),
  relayReused = false,
}) {
  const rotateEvery = config.rotateEvery ?? 0
  const warnTurns = config.warnTurns ?? DEFAULT_WARN_TURNS
  const routing = readProviderRoutingStatus(providersFile, relayStatus?.port ?? config.port ?? 18886)
  return {
    service: 'magpie-pirten-guard',
    generatedAt: new Date().toISOString(),
    relayReused,
    config: {
      enabled: config.enabled !== false,
      foldEnabled: config.foldEnabled === true,
      redactSecrets: config.redactSecrets !== false,
      providerIds: Array.isArray(config.providerIds) && config.providerIds.length > 0 ? config.providerIds : ['pirten', 'pirten-2'],
      warnTurns,
      triggerTurns: config.triggerTurns ?? 90,
      maxRetainedTurns: config.maxRetainedTurns ?? 14,
      rotateEvery,
      port: relayStatus?.port ?? config.port ?? 18886,
      visionMode: config.visionMode ?? 'cache',
      stripContinuationFields: config.stripContinuationFields === true,
      rotatePromptCacheKey: config.rotatePromptCacheKey === true,
      upstreamLabel: config.upstreamLabel ?? 'https://free.pirten.com/v1',
    },
    routing,
    relay: {
      ready: Boolean(relayStatus?.ready),
      port: relayStatus?.port ?? config.port ?? 18886,
      requests: Number(relayStatus?.requests) || 0,
      attempts: Number(relayStatus?.attempts) || 0,
      rotations: Number(relayStatus?.rotations) || 0,
      retries: Number(relayStatus?.retries) || 0,
      active: Number(relayStatus?.active) || 0,
      cancelled: Number(relayStatus?.cancelled) || 0,
      failed: Number(relayStatus?.failed) || 0,
      sessions: Number(relayStatus?.sessions) || 0,
      imagesConverted: Number(relayStatus?.imagesConverted) || 0,
      imagesCacheHits: Number(relayStatus?.imagesCacheHits) || 0,
      imagesFailed: Number(relayStatus?.imagesFailed) || 0,
      imagesSkipped: Number(relayStatus?.imagesSkipped) || 0,
    },
    sessions: readSessionsSummary(stateFile, rotateEvery, warnTurns),
    mediaCache: readMediaCacheSummary(mediaCacheDir),
    recentRelayEvents: recentEvents.slice(0, 15),
    usage: readUsageSummary(usageFile, config.providerIds),
  }
}

export function writeDataScriptAtomic(filePath, snapshot) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o755 })
  const safeJson = JSON.stringify(snapshot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const payload = `globalThis.__PIRTEN_GUARD_DATA__ = ${safeJson};\nglobalThis.__PIRTEN_CONT_DATA__ = globalThis.__PIRTEN_GUARD_DATA__;\n`
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(tmpPath, 'wx', 0o644)
    writeFileSync(fd, payload, 'utf8')
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, filePath)
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch {}
  }
}
