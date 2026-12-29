// Magpie Bun plugin host entrypoint — export ONLY the plugin factory function.
import http from 'node:http'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRelay } from './lib/relay.mjs'
import { createMediaConverter } from './lib/media.mjs'
import { buildSnapshot, writeDataScriptAtomic } from './lib/status-snapshot.mjs'

const SERVICE_NAME = 'magpie-pirten-guard'
const KNOWN_SERVICE_NAMES = new Set(['magpie-pirten-guard', 'magpie-pirten-continuation'])
const HERE = dirname(fileURLToPath(import.meta.url))
const DATA_JS_PATH = join(HERE, 'page', 'data.js')
const DEFAULT_UPSTREAM = 'https://free.pirten.com/v1'
const DEFAULT_PORT = 18886
const DEFAULT_ROTATE_EVERY = 0
const DEFAULT_WARN_TURNS = 80
const DEFAULT_VISION_MODE = 'cache'
const DEFAULT_MAX_INFLIGHT = 64
const PROBE_TIMEOUT_MS = 2000
const SNAPSHOT_MIN_INTERVAL_MS = 2500

function defaultDataDir() {
  const base = join(homedir(), '.config', 'magpie')
  const guardDir = join(base, 'pirten-guard')
  const legacyDir = join(base, 'pirten-continuation')
  return existsSync(guardDir) ? guardDir : existsSync(legacyDir) ? legacyDir : guardDir
}

function normalizeServiceOptions(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const num = (val, fallback, min, max) => {
    const n = val === undefined ? fallback : Number(val)
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback
  }
  const visionMode = ['off', 'cache', 'ocr', 'magpie', 'auto'].includes(source.visionMode) ? source.visionMode : DEFAULT_VISION_MODE
  const upstreamBase = typeof source.upstreamBase === 'string' && source.upstreamBase.trim() ? source.upstreamBase.trim() : DEFAULT_UPSTREAM
  let upstreamLabel = DEFAULT_UPSTREAM
  try {
    const u = new URL(upstreamBase)
    let p = u.pathname.replace(/\/+$/, '')
    if (p.endsWith('/responses')) p = p.slice(0, -'/responses'.length)
    upstreamLabel = `${u.origin}${p || '/v1'}`
  } catch { /* relay will validate */ }
  const providerIds = Array.isArray(source.providerIds)
    ? source.providerIds.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()).slice(0, 16)
    : []
  const dataDir = defaultDataDir()
  return {
    enabled: source.enabled !== false,
    foldEnabled: source.foldEnabled === true,
    redactSecrets: source.redactSecrets !== false,
    providerIds: providerIds.length > 0 ? providerIds : ['pirten', 'pirten-2'],
    warnTurns: num(source.warnTurns, DEFAULT_WARN_TURNS, 1, 99),
    triggerTurns: num(source.triggerTurns, 90, 2, 99),
    maxRetainedTurns: num(source.maxRetainedTurns, 14, 1, 98),
    rotateEvery: num(source.rotateEvery, DEFAULT_ROTATE_EVERY, 0, 99),
    port: num(source.port, DEFAULT_PORT, 1, 65535),
    maxInflight: num(source.maxInflight, DEFAULT_MAX_INFLIGHT, 1, 1024),
    visionMode,
    upstreamBase,
    upstreamLabel,
    stripContinuationFields: source.stripContinuationFields === true,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    stateFile: typeof source.stateFile === 'string' && source.stateFile.trim()
      ? source.stateFile.trim()
      : join(dataDir, 'sessions.json'),
    mediaCacheDir: typeof source.mediaCacheDir === 'string' && source.mediaCacheDir.trim()
      ? source.mediaCacheDir.trim()
      : join(dataDir, 'media'),
  }
}

function probeHealth(port) {
  return new Promise(resolveProbe => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: PROBE_TIMEOUT_MS }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { if (body.length < 4096) body += chunk })
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body)
          if (res.statusCode === 200 && parsed && KNOWN_SERVICE_NAMES.has(parsed.service) && parsed.ready === true) {
            resolveProbe(parsed)
            return
          }
        } catch { /* not our service */ }
        resolveProbe(null)
      })
    })
    req.on('timeout', () => { req.destroy(); resolveProbe(null) })
    req.on('error', () => resolveProbe(null))
  })
}

let activeController = null

async function startMonitorService(rawOptions = {}) {
  if (activeController) return activeController
  const config = normalizeServiceOptions(rawOptions)
  let recentEvents = []
  let relay = null
  let relayReused = false
  let timer = null
  let flushTimer = null
  let lastFlushAt = 0
  let pendingOverride = null
  let lastRemoteStatus = null
  let writePending = false
  let closed = false

  const flushSnapshot = (statusOverride = null) => {
    if (writePending) return
    writePending = true
    try {
      const snapshot = buildSnapshot({
        relayStatus: statusOverride ?? relay?.status ?? lastRemoteStatus,
        recentEvents,
        config,
        stateFile: config.stateFile,
        mediaCacheDir: config.mediaCacheDir,
        relayReused,
      })
      writeDataScriptAtomic(DATA_JS_PATH, snapshot)
      lastFlushAt = Date.now()
    } catch {
      // Snapshot failure must never break request proxying.
    } finally {
      writePending = false
    }
  }

  const scheduleFlushSnapshot = (statusOverride = null) => {
    if (closed) return
    if (statusOverride !== null) pendingOverride = statusOverride
    if (flushTimer) return
    const wait = Math.max(0, SNAPSHOT_MIN_INTERVAL_MS - (Date.now() - lastFlushAt))
    flushTimer = setTimeout(() => {
      flushTimer = null
      if (closed) return
      const override = pendingOverride
      pendingOverride = null
      flushSnapshot(override)
    }, wait)
    flushTimer.unref?.()
  }

  const isTransientHandoffError = (err) => {
    const code = err?.code
    const msg = String(err?.message || '')
    return code === 'EADDRINUSE'
      || /relay state is already in use|relay state lock is already held or being reclaimed|relay state lock changed/.test(msg)
  }

  const attachOrStart = async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const existing = await probeHealth(config.port)
      if (existing) {
        relayReused = true
        lastRemoteStatus = existing
        recentEvents = Array.isArray(existing.recentEvents) ? existing.recentEvents : []
        flushSnapshot(existing)
        return
      }
      if (!config.enabled) {
        relayReused = false
        flushSnapshot({ ready: false, port: config.port })
        return
      }
      const mediaConverter = createMediaConverter({
        mode: config.visionMode,
        mediaCacheDir: config.mediaCacheDir,
      })
      const candidate = createRelay({
        upstreamBase: config.upstreamBase,
        port: config.port,
        rotateEvery: config.rotateEvery,
        maxInflight: config.maxInflight,
        stateFile: config.stateFile,
        mediaConverter,
        onEvent(event) {
          recentEvents.unshift(event)
          if (recentEvents.length > 30) recentEvents.length = 30
          scheduleFlushSnapshot()
        },
      })
      try {
        await candidate.start()
        relay = candidate
        relayReused = false
        flushSnapshot()
        return
      } catch (err) {
        if (!isTransientHandoffError(err) || attempt === 7) throw err
        await new Promise(resolveWait => setTimeout(resolveWait, 600))
      }
    }
  }

  let takeoverPending = false
  const tryAttachOrStart = async () => {
    if (closed || relay || takeoverPending) return
    takeoverPending = true
    try {
      await attachOrStart()
    } catch (err) {
      flushSnapshot({ ready: false, port: config.port })
      console.warn(`[${SERVICE_NAME}] relay warning: ${err?.message || err}`)
    } finally {
      takeoverPending = false
    }
  }

  try {
    await attachOrStart()
  } catch (err) {
    flushSnapshot({ ready: false, port: config.port })
    console.warn(`[${SERVICE_NAME}] relay warning: ${err?.message || err}`)
  }

  timer = setInterval(async () => {
    if (closed) return
    if (relay) {
      scheduleFlushSnapshot()
      return
    }
    if (!config.enabled) {
      scheduleFlushSnapshot({ ready: false, port: config.port })
      return
    }
    const health = await probeHealth(config.port)
    if (health) {
      relayReused = true
      lastRemoteStatus = health
      if (Array.isArray(health.recentEvents)) recentEvents = health.recentEvents
      scheduleFlushSnapshot(health)
      return
    }
    flushSnapshot({ ready: false, port: config.port })
    await tryAttachOrStart()
  }, 3000)
  timer.unref?.()

  activeController = {
    port: relay?.status?.port ?? config.port,
    reused: relayReused,
    async close() {
      closed = true
      if (timer) { clearInterval(timer); timer = null }
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      if (relay) await relay.close()
      activeController = null
    },
  }
  return activeController
}

export const PirtenGuard = async (_input, options) => {
  try {
    await startMonitorService(options)
  } catch (err) {
    console.warn(`[${SERVICE_NAME}] relay warning: ${err?.message || err}`)
  }
  return {}
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const svc = await startMonitorService({})
  console.log(`${SERVICE_NAME} relay ${svc.reused ? 'reused' : 'listening'} on http://127.0.0.1:${svc.port}`)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => {
      try { await svc.close() } finally { process.exit(0) }
    })
  }
}
