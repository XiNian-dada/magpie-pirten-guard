import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import http from 'node:http'
import { createRelay } from '../lib/relay.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../bin/pirten-relay.mjs', import.meta.url))

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return server.address().port
}

async function close(server) {
  if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
}

async function fixture(handler, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-relay-'))
  const upstream = http.createServer(handler)
  const upstreamPort = await listen(upstream)
  const relay = createRelay({ upstreamBase: 'http://127.0.0.1:' + upstreamPort + '/v1', stateFile: join(dir, 'state.json'), port: 0, ...options })
  const address = await relay.start()
  return { dir, relay, upstream, base: 'http://127.0.0.1:' + address.port, async dispose() { await relay.close(); await close(upstream); await rm(dir, { recursive: true, force: true }) } }
}

function response(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

test('binds only loopback and serves a redacted health snapshot', async () => {
  const f = await fixture((_req, res) => response(res, 200, { ok: true }))
  try {
    assert.equal(f.relay.server.address().address, '127.0.0.1')
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.ready, true)
    assert.equal(health.port, f.relay.status.port)
    assert.equal(JSON.stringify(health).includes('sessions.json'), false)
    assert.equal((await fetch(f.base + '/v1/other').then(r => r.status)), 404)
  } finally { await f.dispose() }
})

test('rejects browser origins, missing authorization and incomplete chained history before upstream', async () => {
  let calls = 0
  const f = await fixture((_req, res) => { calls++; response(res, 200, { ok: true }) })
  const body = JSON.stringify({ model: 'pirten/gpt-6.3-astra', input: [{ role: 'user', content: 'hi' }] })
  try {
    assert.equal((await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', origin: 'https://page.invalid' }, body })).status, 403)
    assert.equal((await fetch(f.base + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'sid' }, body })).status, 401)
    const chain = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' }, body: JSON.stringify({ ...JSON.parse(body), previous_response_id: 'resp_1' }) })
    assert.equal(chain.status, 409)
    assert.match((await chain.json()).error.message, /complete input history/)
    assert.equal(calls, 0)
  } finally { await f.dispose() }
})

test('proxies streamed response, authorization and non-hop headers with a rewritten alias', async () => {
  let seen
  const f = await fixture((req, res) => {
    seen = { auth: req.headers.authorization, custom: req.headers['x-org-id'], session: req.headers['x-session-id'], body: '' }
    req.setEncoding('utf8'); req.on('data', c => { seen.body += c }); req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'ok', connection: 'close' })
      res.write('data: {"part":1}\n\n'); res.end('data: [DONE]\n\n')
    })
  })
  try {
    const original = { model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'hello' }], prompt_cache_key: 'private-session' }
    const r = await fetch(f.base + '/v1/responses?stream=true', { method: 'POST', headers: { authorization: 'Bearer secret', 'x-org-id': 'team-a', 'x-client-request-id': 'request-1', 'content-type': 'application/json' }, body: JSON.stringify(original) })
    const reply = await r.text()
    assert.equal(r.status, 200)
    assert.match(reply, /\[DONE\]/)
    assert.equal(r.headers.get('x-upstream'), 'ok')
    assert.equal(seen.auth, 'Bearer secret')
    assert.equal(seen.custom, 'team-a')
    const forwarded = JSON.parse(seen.body)
    assert.equal(forwarded.prompt_cache_key, seen.session)
    assert.notEqual(forwarded.prompt_cache_key, original.prompt_cache_key)
  } finally { await f.dispose() }
})

test('reserves counts and rotates before request rotateEvery+1', async () => {
  const seen = []
  const f = await fixture((req, res) => { seen.push(req.headers['x-session-id']); response(res, 200, { ok: true }) }, { rotateEvery: 2 })
  try {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'same-conversation', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: [] }) })
      assert.equal(r.status, 200)
    }
    assert.equal(seen.length, 3)
    assert.equal(seen[0], seen[1])
    assert.notEqual(seen[1], seen[2])
    const raw = await readFile(f.relay.stateFile, 'utf8')
    assert.equal(raw.includes('same-conversation'), false)
    const state = JSON.parse(raw)
    assert.deepEqual(Object.keys(Object.values(state.sessions)[0]).sort(), ['alias', 'count'])
    assert.equal(Object.values(state.sessions)[0].count, 1)
    assert.equal((await stat(f.relay.stateFile)).mode & 0o777, 0o600)
    assert.equal(f.relay.status.rotations, 1)
  } finally { await f.dispose() }
})

test('retries only Pirten accumulated 100-call rejection with a fresh alias', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    seen.push(req.headers['x-session-id'])
    if (seen.length === 1) response(res, 400, { error: { message: 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）' } })
    else response(res, 200, { ok: true })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'old-upstream-session', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'full history' }] }) })
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { ok: true })
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0], seen[1])
    assert.equal(f.relay.status.retries, 1)
  } finally { await f.dispose() }
})

test('does not retry unrelated errors, including 429', async () => {
  for (const status of [400, 403, 429]) {
    let calls = 0
    const f = await fixture((_req, res) => { calls++; response(res, status, { error: { message: 'other upstream rejection' } }) })
    try {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' }, body: JSON.stringify({ input: [{ role: 'user', content: 'x' }] }) })
      assert.equal(r.status, status)
      assert.equal(calls, 1)
    } finally { await f.dispose() }
  }
})

test('corrupt persistent state fails closed without replacing the original', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-state-'))
  const stateFile = join(dir, 'state.json')
  const original = '{broken-json'
  await writeFile(stateFile, original, { mode: 0o600 })
  const upstream = http.createServer((_req, res) => response(res, 200, { ok: true }))
  const port = await listen(upstream)
  const relay = createRelay({ upstreamBase: 'http://127.0.0.1:' + port + '/v1', stateFile, port: 0 })
  try {
    await assert.rejects(relay.start(), /JSON|property|parse/i)
    assert.equal(await readFile(stateFile, 'utf8'), original)
  } finally { await relay.close(); await close(upstream); await rm(dir, { recursive: true, force: true }) }
})

test('mediaConverter runs once before retry, preserves alias rewrite, and reports redacted counts', async () => {
  let convertCalls = 0
  let upstreamCalls = 0
  const seenBodies = []
  const seenSessions = []
  const mediaConverter = {
    async convertBody(body) {
      convertCalls++
      return {
        body: { ...body, input: [{ role: 'user', content: [{ type: 'input_text', text: 'cached path' }] }] },
        changed: true,
        converted: 1,
        cacheHits: 0,
        failed: 0,
        skipped: 1,
      }
    },
  }
  const f = await fixture((req, res) => {
    upstreamCalls++
    seenSessions.push(req.headers['x-session-id'])
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seenBodies.push(JSON.parse(raw))
      if (upstreamCalls === 1) response(res, 400, { error: { message: 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续' } })
      else response(res, 200, { ok: true })
    })
  }, { mediaConverter })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', prompt_cache_key: 'orig', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }] }),
    })
    assert.equal(r.status, 200)
    assert.equal(convertCalls, 1)
    assert.equal(upstreamCalls, 2)
    assert.notEqual(seenSessions[0], seenSessions[1])
    assert.equal(seenBodies[0].prompt_cache_key, seenSessions[0])
    assert.equal(seenBodies[1].prompt_cache_key, seenSessions[1])
    assert.equal(seenBodies[0].input[0].content[0].text, 'cached path')
    const health = await fetch(f.base + '/health').then(res => res.json())
    assert.equal(health.imagesConverted, 1)
    assert.equal(health.imagesSkipped, 1)
    assert.equal(JSON.stringify(health).includes('cached path'), false)
  } finally { await f.dispose() }
})

test('does not overwrite null or empty prompt_cache_key and rejects 409 before mediaConverter', async () => {
  let convertCalls = 0
  const seen = []
  const mediaConverter = {
    async convertBody(body) {
      convertCalls++
      return { body, changed: false, converted: 0, cacheHits: 0, failed: 0, skipped: 0 }
    },
  }
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => { seen.push(JSON.parse(raw)); response(res, 200, { ok: true }) })
  }, { mediaConverter })
  try {
    const chain = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', previous_response_id: 'prev', input: [] }),
    })
    assert.equal(chain.status, 409)
    assert.equal(convertCalls, 0)

    for (const val of [null, '']) {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', prompt_cache_key: val, input: [] }),
      })
      assert.equal(r.status, 200)
    }
    assert.equal(seen[0].prompt_cache_key, null)
    assert.equal(seen[1].prompt_cache_key, '')
  } finally { await f.dispose() }
})

test('CLI supports --help and rejects unknown flags', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, '--help'])
  assert.match(stdout, /pirten-relay start/)
  assert.match(stdout, /--vision/)
  await assert.rejects(execFileAsync(process.execPath, [CLI_PATH, 'start', '--bogus']), /unknown argument/)
})

test('does not retry non-limit 400 echoing the limit string and preserves x-client-request-id when x-session-id is set', async () => {
  let calls = 0
  let seenClientReqId
  const f = await fixture((req, res) => {
    calls++
    seenClientReqId = req.headers['x-client-request-id']
    response(res, 400, { error: { message: 'invalid field' }, echoed_prompt: '本会话累计调用已达 100 次上限' })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test',
        'x-session-id': 'real-session',
        'x-client-request-id': 'req-unique-1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: '本会话累计调用已达 100 次上限' }] }),
    })
    assert.equal(r.status, 400)
    assert.equal(calls, 1)
    assert.equal(seenClientReqId, 'req-unique-1')
  } finally { await f.dispose() }
})

test('client abort increments cancelled (499) without counting as failed', async () => {
  let upstreamStarted
  const startedPromise = new Promise(resolve => { upstreamStarted = resolve })
  const f = await fixture((_req, res) => {
    upstreamStarted()
    const timer = setTimeout(() => response(res, 200, { ok: true }), 5000)
    res.on('close', () => clearTimeout(timer))
  })
  try {
    const controller = new AbortController()
    const reqPromise = fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'cancel-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [] }),
      signal: controller.signal,
    }).catch(() => null)
    await startedPromise
    controller.abort()
    await reqPromise
    await new Promise(resolve => setTimeout(resolve, 60))
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.cancelled, 1)
    assert.equal(health.failed, 0)
    assert.equal(health.recentEvents[0].status, 499)
    assert.equal(health.recentEvents[0].category, 'cancelled')
  } finally { await f.dispose() }
})

test('rotates Codex thread, matching client-request-id, window-id, turn-metadata, and client_metadata while preserving installation_id', async () => {
  const seen = []
  const orig = '01a2b104-64ad-79f0-9f27-90d5a5fb1ec4'
  const origTurn = '01a2b104-1111-7000-8000-000000000001'
  const origRootTurn = '01a2b104-2222-7000-8000-000000000002'
  const installId = '90c12379-d93f-4173-8000-111111111111'
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw) })
      response(res, 200, { ok: true })
    })
  }, { rotateEvery: 1 })
  try {
    const turnMeta = JSON.stringify({
      installation_id: installId,
      session_id: orig,
      thread_id: orig,
      window_id: `${orig}:0`,
      context_window_id: `${orig}:0`,
      turn_id: origTurn,
      root_turn_id: origRootTurn,
      model: 'gpt-6.3-astra',
    })
    const payload = {
      model: 'gpt-6.3-astra',
      input: [{ role: 'user', content: 'hello' }],
      prompt_cache_key: orig,
      metadata: { session_id: orig, keep_tag: 'alpha' },
      client_metadata: {
        originator: 'codex_exec',
        session_id: orig,
        thread_id: orig,
        turn_id: origTurn,
        root_turn_id: origRootTurn,
        'x-codex-installation-id': installId,
        'x-codex-window-id': `${orig}:0`,
        'x-codex-turn-metadata': turnMeta,
      },
    }
    const headers = {
      authorization: 'Bearer test',
      'content-type': 'application/json',
      'session-id': orig,
      'thread-id': orig,
      'x-client-request-id': orig,
      'x-codex-window-id': `${orig}:0`,
      'x-codex-turn-metadata': turnMeta,
    }
    for (let i = 0; i < 2; i++) {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers, body: JSON.stringify(payload) })
      assert.equal(r.status, 200)
    }
    assert.equal(seen.length, 2)
    const [first, second] = seen
    const a1 = first.headers['x-session-id']
    const a2 = second.headers['x-session-id']
    assert.notEqual(a1, orig)
    assert.notEqual(a2, orig)
    assert.notEqual(a1, a2)
    for (const [reqSeen, alias] of [[first, a1], [second, a2]]) {
      assert.equal(reqSeen.headers['session-id'], alias)
      assert.equal(reqSeen.headers['thread-id'], alias)
      assert.equal(reqSeen.headers['x-client-request-id'], alias)
      assert.equal(reqSeen.headers['x-codex-window-id'], `${alias}:0`)
      assert.equal(reqSeen.body.prompt_cache_key, alias)
      assert.equal(reqSeen.body.metadata.session_id, alias)
      assert.equal(reqSeen.body.metadata.keep_tag, 'alpha')
      const hMeta = JSON.parse(reqSeen.headers['x-codex-turn-metadata'])
      assert.equal(hMeta.session_id, alias)
      assert.equal(hMeta.thread_id, alias)
      assert.equal(hMeta.window_id, `${alias}:0`)
      assert.equal(hMeta.context_window_id, `${alias}:0`)
      assert.equal(hMeta.installation_id, installId)
      assert.notEqual(hMeta.turn_id, origTurn)
      assert.notEqual(hMeta.root_turn_id, origRootTurn)
      const cMeta = reqSeen.body.client_metadata
      assert.equal(cMeta.originator, 'codex_exec')
      assert.equal(cMeta.session_id, alias)
      assert.equal(cMeta.thread_id, alias)
      assert.equal(cMeta['x-codex-installation-id'], installId)
      assert.equal(cMeta['x-codex-window-id'], `${alias}:0`)
      assert.equal(cMeta.turn_id, hMeta.turn_id)
      assert.equal(cMeta.root_turn_id, hMeta.root_turn_id)
      assert.deepEqual(JSON.parse(cMeta['x-codex-turn-metadata']), hMeta)
      assert.equal(JSON.stringify(reqSeen).includes(orig), false)
    }
    const h1 = JSON.parse(first.headers['x-codex-turn-metadata'])
    const h2 = JSON.parse(second.headers['x-codex-turn-metadata'])
    assert.notEqual(h1.turn_id, h2.turn_id)
    assert.notEqual(h1.root_turn_id, h2.root_turn_id)
  } finally { await f.dispose() }
})

test('retries new 100-turn and 250K context-limit rejections once with rotated session carriers', async () => {
  const cases = [
    { msg: 'Pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）', category: 'session_100', succeedOnRetry: true },
    { msg: 'Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）', category: 'context_250k', succeedOnRetry: true },
    { msg: 'Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）', category: 'context_250k', succeedOnRetry: false },
  ]
  for (const tc of cases) {
    const seen = []
    const orig = '01a2ad62-64ad-79f0-9f27-90d5a5fb1ec4'
    const f = await fixture((req, res) => {
      seen.push({ session: req.headers['x-session-id'], thread: req.headers['thread-id'], clientReq: req.headers['x-client-request-id'] })
      if (seen.length === 1 || !tc.succeedOnRetry) response(res, 400, { error: { message: tc.msg, type: 'invalid_request_error' } })
      else response(res, 200, { ok: true })
    })
    try {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test',
          'content-type': 'application/json',
          'session-id': orig,
          'thread-id': orig,
          'x-client-request-id': orig,
        },
        body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'full history' }] }),
      })
      assert.equal(seen.length, 2)
      assert.notEqual(seen[0].session, seen[1].session)
      assert.equal(seen[1].thread, seen[1].session)
      assert.equal(seen[1].clientReq, seen[1].session)
      assert.equal(f.relay.status.retries, 1)
      if (tc.succeedOnRetry) {
        assert.equal(r.status, 200)
      } else {
        assert.equal(r.status, 400)
        const health = await fetch(f.base + '/health').then(res => res.json())
        assert.equal(health.recentEvents[0].category, tc.category)
      }
    } finally { await f.dispose() }
  }
})

test('does not retry sensitive-content 400 and records category as sensitive_blocked', async () => {
  let calls = 0
  const f = await fixture((_req, res) => {
    calls++
    response(res, 400, { error: { message: 'Pirten: 本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止' } })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 400)
    assert.equal(calls, 1)
    const health = await fetch(f.base + '/health').then(res => res.json())
    assert.equal(health.retries, 0)
    assert.equal(health.recentEvents[0].category, 'sensitive_blocked')
  } finally { await f.dispose() }
})

test('runtime.json dynamically toggles redacted key-name diagnostics and retryOn100 without restart', async () => {
  let calls = 0
  const secretAuth = 'Bearer TOP_SECRET_TOKEN_123'
  const origSid = '01a2b32e-64ad-79f0-9f27-90d5a5fb1ec4'
  const cookieVal = 'session_cookie=SECRET_COOKIE_VAL'
  const f = await fixture((_req, res) => {
    calls++
    res.writeHead(400, { 'content-type': 'application/json', 'set-cookie': cookieVal })
    res.end(JSON.stringify({ error: { message: 'Pirten: 当前会话已达 100 轮上限，请新开会话继续' } }))
  })
  try {
    const runtimeFile = join(f.dir, 'runtime.json')
    const diagFile = join(f.dir, 'sub', 'diag-shapes.jsonl')
    await writeFile(runtimeFile, JSON.stringify({
      rotateEvery: 2,
      retryOn100: false,
      diagEnabled: true,
      diagFile,
      diagMaxEntries: 5,
      diagOnlyLimitErrors: true,
    }))
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: {
        authorization: secretAuth,
        cookie: 'client_ck=CLIENT_SECRET_CK',
        'content-type': 'application/json',
        'x-session-id': origSid,
        'x-custom-leak': origSid,
      },
      body: JSON.stringify({
        model: 'm',
        extra_meta: { hidden: origSid },
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt-secret ${origSid}` }] }],
      }),
    })
    assert.equal(r.status, 400)
    assert.equal(calls, 1, 'retryOn100: false must suppress retry without restart')
    const health = await fetch(f.base + '/health').then(res => res.json())
    assert.equal(health.runtimeActive, true)
    assert.equal(health.runtimeError, null)
    assert.equal(health.diagCount, 1)
    assert.equal(health.diagLastError, null)
    const raw = await readFile(diagFile, 'utf8')
    assert.equal(raw.includes('TOP_SECRET_TOKEN_123'), false)
    assert.equal(raw.includes('SECRET_COOKIE_VAL'), false)
    assert.equal(raw.includes('CLIENT_SECRET_CK'), false)
    assert.equal(raw.includes('prompt-secret'), false)
    assert.equal(raw.includes(origSid), false)
    const row = JSON.parse(raw.trim())
    assert.equal(row.reqHasCookie, true)
    assert.equal(row.respHasSetCookie, true)
    assert.equal(row.respSetCookieCount, 1)
    assert.deepEqual(row.outHeaderLeakNames, ['x-custom-leak'])
    assert.deepEqual(row.bodyLeakPaths, ['extra_meta.hidden'])
    assert.equal(row.origIdInInputText, true)
    assert.deepEqual(row.messageNonTextBlockShapes, [])
    assert.equal(row.limitKind, 'session_100')
    assert.equal((await stat(diagFile)).mode & 0o777, 0o600)
  } finally { await f.dispose() }
})

test('close() drains in-flight requests gracefully before releasing the server', async () => {
  let upstreamStarted
  const startedPromise = new Promise(resolve => { upstreamStarted = resolve })
  const f = await fixture((_req, res) => {
    upstreamStarted()
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, drained: true }))
    }, 150)
  }, { drainTimeoutMs: 2000 })
  try {
    const inflightPromise = fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'drain-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [] }),
    })
    await startedPromise
    const closePromise = f.relay.close()
    const res = await inflightPromise
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, drained: true })
    await closePromise
    assert.equal(f.relay.status.cancelled, 0)
    assert.equal(f.relay.status.failed, 0)
  } finally { await f.dispose() }
})

test('opt-in archive handoff rolls over proactively, caches identical prefix, and stays off by default', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seen.push({ sid: req.headers['x-session-id'], body: JSON.parse(raw) })
      response(res, 200, { ok: true })
    })
  }, { handoffMode: 'archive', handoffEvery: 2, handoffKeepTurns: 1 })
  try {
    const mk = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    const h = [
      mk('system', 'sys-keep'),
      mk('user', 'initial-goal-marker'),
      mk('assistant', 'step-1-done'),
      mk('user', 'step-2-ask'),
      mk('assistant', 'step-2-done'),
      mk('user', 'step-3-ask'),
    ]
    const post = (input) => fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'orig-handoff-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    assert.equal((await post(h.slice(0, 4))).status, 200)
    assert.equal((await post(h.slice(0, 5))).status, 200)
    assert.equal((await post(h)).status, 200)
    const h4 = [...h, mk('assistant', 'step-3-done'), mk('user', 'step-4-ask')]
    assert.equal((await post(h4)).status, 200)

    assert.equal(seen[0].sid, seen[1].sid)
    assert.notEqual(seen[1].sid, seen[2].sid, 'proactive handoff must rotate to a fresh session alias')
    assert.equal(seen[2].sid, seen[3].sid, 'follow-up turn must keep the same alias and handoff prefix for caching')
    assert.equal(seen[2].body.input[0].role, 'system')
    assert.match(seen[2].body.input[1].content[0].text, /自动本地存档交接 #1/)
    assert.deepEqual(seen[2].body.input[1], seen[3].body.input[1], 'handoff prefix must remain byte-identical across subsequent turns')
    const match = seen[2].body.input[1].content[0].text.match(/归档路径：(\/[^\n]+)/)
    assert.ok(match)
    assert.match(await readFile(match[1], 'utf8'), /initial-goal-marker/)
    assert.equal(f.relay.status.handoffs, 1)
  } finally { await f.dispose() }
})

test('reactive archive handoff recovers from 400 session_100 by dropping archived turns', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push({ sid: req.headers['x-session-id'], body })
      if (body.input.some(it => it.role === 'assistant' && JSON.stringify(it).includes('old-reply-0'))) {
        response(res, 400, { error: { message: 'Pirten: 当前会话已达 100 轮上限，请新开会话继续' } })
      } else {
        response(res, 200, { ok: true })
      }
    })
  }, { handoffMode: 'archive', handoffEvery: 90, handoffKeepTurns: 2 })
  try {
    const mk = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    const input = [
      mk('system', 'sys'),
      mk('user', 'old-turn-0-full-raw'),
      mk('assistant', 'old-reply-0'),
      mk('user', 'live-user-ask'),
    ]
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'reactive-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    assert.equal(r.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].sid, seen[1].sid)
    assert.equal(seen[1].body.input.at(-1).content[0].text, 'live-user-ask')
    assert.equal(f.relay.status.handoffs, 1)
    assert.equal(f.relay.status.retries, 1)
  } finally { await f.dispose() }
})

test('wrapup mode injects inline ```handoff prompt and rolls into a clean session with preserved mid-conversation developer constraint', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seen.push({ sid: req.headers['x-session-id'], body: JSON.parse(raw) })
      response(res, 200, { ok: true })
    })
  }, { handoffMode: 'wrapup', handoffWrapUpAt: 1, handoffEvery: 5, handoffKeepTurns: 2 })
  try {
    const mk = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    const post = (input) => fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'wrapup-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    const h1 = [mk('system', 'sys'), mk('user', 'scan 147 sites'), mk('developer', 'keep-this-mid-constraint')]
    assert.equal((await post(h1)).status, 200)
    // Turn 2: count is 1 (>= handoffWrapUpAt), so relay injects inline wrap-up instruction while keeping same alias.
    const h2 = [...h1, mk('assistant', 'scanned 120 sites'), mk('user', 'continue')]
    assert.equal((await post(h2)).status, 200)
    assert.equal(seen[0].sid, seen[1].sid)
    const injectedText = seen[1].body.input.at(-1).content[0].text
    assert.match(injectedText, /自动交接提醒/)
    assert.match(injectedText, /```handoff/)
    assert.equal(injectedText.includes('写入：/'), false, 'wrapup must not ask sandboxed Codex to write outside its workspace')
    const h3 = [
      ...h2,
      mk('assistant', '```handoff\n# 交接文档\n已完成 120/147 站，下一步扫描剩余 27 站。\n```'),
      mk('user', 'resume'),
    ]
    assert.equal((await post(h3)).status, 200)
    assert.notEqual(seen[2].sid, seen[1].sid, 'rollover must switch to a fresh alias once inline doc is ready')
    assert.equal(seen[2].body.input.length, 4, 'clean new session should contain system + mid developer + handoff doc + resume prompt')
    assert.equal(seen[2].body.input[1].content[0].text, 'keep-this-mid-constraint')
    assert.match(seen[2].body.input[2].content[0].text, /<pirten-handoff-doc>/)
    assert.match(seen[2].body.input[2].content[0].text, /已完成 120\/147 站/)
    assert.equal(seen[2].body.input[3].content[0].text, 'resume')
    assert.equal(f.relay.status.handoffWrapUps, 1)
    assert.equal(f.relay.status.handoffs, 1)
    // Turn 4: follow-up turn keeps exact same preserved prefix, handoff doc, and new alias.
    const h4 = [...h3, mk('assistant', 'finished 27 remaining sites')]
    assert.equal((await post(h4)).status, 200)
    assert.equal(seen[3].sid, seen[2].sid)
    assert.deepEqual(seen[3].body.input[1], seen[2].body.input[1])
    assert.deepEqual(seen[3].body.input[2], seen[2].body.input[2])
  } finally { await f.dispose() }
})

test('invalid_history_ref 400 is recorded in diag without retrying and captures redacted handoff state', async () => {
  const { writeFile } = await import('node:fs/promises')
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw)
      if (body.input.some(it => JSON.stringify(it).includes('trigger-invalid-ref'))) {
        response(res, 400, { error: { message: 'Pirten: 历史上下文引用无效' } })
      } else {
        response(res, 200, { ok: true })
      }
    })
  }, { handoffMode: 'archive', handoffEvery: 2, handoffKeepTurns: 0 })
  try {
    const diagFile = join(f.dir, 'diag-invalid.jsonl')
    const runtimeFile = join(f.dir, 'runtime.json')
    await writeFile(runtimeFile, JSON.stringify({
      handoffMode: 'archive',
      handoffEvery: 2,
      handoffKeepTurns: 0,
      diagEnabled: true,
      diagFile,
      diagOnlyLimitErrors: true,
      diagMaxEntries: 5,
    }))
    const mk = (role, text, extra = {}) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...extra })
    const post = (input) => fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'invalid-ref-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    assert.equal((await post([mk('system', 's'), mk('user', 'u1'), mk('assistant', 'a1')])).status, 200)
    assert.equal((await post([mk('system', 's'), mk('user', 'u1'), mk('assistant', 'a1'), mk('user', 'u2')])).status, 200)
    // h3 triggers handoff at count=2 -> rotates cleanly (200 OK).
    const h3 = [mk('system', 's'), mk('user', 'u1'), mk('assistant', 'a1'), mk('user', 'u2'), mk('assistant', 'a2'), mk('user', 'u3')]
    assert.equal((await post(h3)).status, 200)
    // h4 is the post-handoff turn carrying a reasoning id and hitting 400 历史上下文引用无效.
    const h4 = [
      ...h3,
      { type: 'reasoning', id: 'rs_secret123456', encrypted_content: 'enc', summary: [] },
      mk('user', 'trigger-invalid-ref'),
    ]
    const r4 = await post(h4)
    assert.equal(r4.status, 400)
    assert.equal(f.relay.status.retries, 0, 'invalid_history_ref must not auto-retry')
    assert.equal(f.relay.status.diagCount, 1)
    const diagRaw = await readFile(diagFile, 'utf8')
    assert.equal(diagRaw.includes('rs_secret123456'), false, 'diag must never record full item IDs')
    assert.equal(diagRaw.includes('trigger-invalid-ref'), false, 'diag must never record prompt text')
    const diagRow = JSON.parse(diagRaw.trim())
    assert.equal(diagRow.diagErrorKind, 'invalid_history_ref')
    assert.equal(diagRow.handoffActive, true)
    assert.equal(diagRow.inputHasHandoffMsg, true)
    assert.equal(diagRow.inputItemIdPrefixes.rs_s, 1)
    const health = await (await fetch(f.base + '/health')).json()
    assert.equal(health.recentEvents[0].category, 'invalid_history_ref')
  } finally { await f.dispose() }
})

test('nearByteCap cooldown skips redundant re-archives when handoff cannot shrink below threshold', async () => {
  const f = await fixture((req, res) => {
    req.resume()
    req.on('end', () => response(res, 200, { ok: true }))
  }, { handoffMode: 'archive', handoffEvery: 90, handoffKeepTurns: 2, handoffMaxBytes: 4000 })
  try {
    const mk = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    const post = (input) => fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'bytecap-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    const bigTail = 'T'.repeat(6000)
    const h1 = [
      mk('system', 'sys'),
      mk('user', 'old-1 ' + 'A'.repeat(3000)),
      mk('assistant', 'rep-1 ' + 'B'.repeat(3000)),
      mk('user', 'recent-1'),
      mk('assistant', 'recent-rep-1'),
      mk('user', 'recent-2 ' + bigTail),
      mk('assistant', 'recent-rep-2'),
    ]
    assert.equal((await post(h1)).status, 200)
    assert.equal(f.relay.status.handoffs, 1)
    // Follow-up turns with small growth still exceed 4000 B due to kept tail; cooldown must block rewriting every turn.
    const h2 = [...h1, mk('user', 'tiny-follow-up-2'), mk('assistant', 'tiny-rep-2')]
    const h3 = [...h2, mk('user', 'tiny-follow-up-3'), mk('assistant', 'tiny-rep-3')]
    assert.equal((await post(h2)).status, 200)
    assert.equal((await post(h3)).status, 200)
    assert.equal(f.relay.status.handoffs, 1, 'byteCap cooldown must prevent rewriting archives on every turn')
  } finally { await f.dispose() }
})

test('reactive 400 session_100 retry extracts inline ```handoff fence when present', async () => {
  const seen = []
  let failOnce = true
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push({ sid: req.headers['x-session-id'], body })
      if (seen.length === 3 && failOnce) {
        failOnce = false
        response(res, 400, { error: { message: 'Pirten: 当前会话已达 100 轮上限，请新开会话继续' } })
      } else {
        response(res, 200, { ok: true })
      }
    })
  }, { handoffMode: 'wrapup', handoffWrapUpAt: 1, handoffEvery: 10 })
  try {
    const mk = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    const post = (input) => fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'wrapup-reactive-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    const h1 = [mk('system', 'sys'), mk('user', 'start')]
    assert.equal((await post(h1)).status, 200)
    const h2 = [...h1, mk('assistant', 'working'), mk('user', 'next')]
    assert.equal((await post(h2)).status, 200)
    assert.equal(seen[1].sid, seen[0].sid)
    const h3 = [
      ...h2,
      mk('assistant', '```handoff\n# Reactive Doc\nResume step 4\n```'),
      mk('user', 'continue'),
    ]
    assert.equal((await post(h3)).status, 200)
    assert.equal(f.relay.status.retries, 1)
    assert.match(seen[3].body.input[1].content[0].text, /<pirten-handoff-doc>/)
    assert.match(seen[3].body.input[1].content[0].text, /Resume step 4/)
    assert.equal(seen[3].body.input[2].content[0].text, 'continue')
  } finally { await f.dispose() }
})

test('rotateEvery: 0 disables automatic alias rotation while keeping request counts', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    seen.push(req.headers['x-session-id'])
    req.resume()
    req.on('end', () => response(res, 200, { ok: true }))
  }, { rotateEvery: 0 })
  try {
    for (let i = 0; i < 4; i++) {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'x-session-id': 'no-rotate-sid', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', input: [] }),
      })
      assert.equal(r.status, 200)
    }
    assert.equal(new Set(seen).size, 1, 'rotateEvery: 0 must keep the same alias across turns')
    assert.equal(f.relay.status.rotations, 0)
  } finally { await f.dispose() }
})

test('wrapup mode also accepts a fenced ```handoff reply from read-only sessions', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seen.push({ sid: req.headers['x-session-id'], body: JSON.parse(raw) })
      response(res, 200, { ok: true })
    })
  }, { handoffMode: 'wrapup', handoffWrapUpAt: 1, handoffEvery: 5 })
  try {
    const mk = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    const post = (input) => fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'wrapup-ro-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input }),
    })
    const h1 = [mk('system', 'sys'), mk('user', 'review auth.js')]
    assert.equal((await post(h1)).status, 200)
    const h2 = [...h1, mk('assistant', 'checking'), mk('user', 'go on')]
    assert.equal((await post(h2)).status, 200)
    const h3 = [
      ...h2,
      mk('assistant', '```handoff\n# RO Handoff\nFound 2 issues in auth.js\n```'),
      mk('user', 'continue'),
    ]
    assert.equal((await post(h3)).status, 200)
    assert.notEqual(seen[2].sid, seen[1].sid)
    assert.match(seen[2].body.input[1].content[0].text, /Found 2 issues in auth\.js/)
    assert.equal(seen[2].body.input[2].content[0].text, 'continue')
  } finally { await f.dispose() }
})

test('passes through GET /v1/models and GET /v1/models/:id without counting sessions or rotating', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization })
    if (req.url === '/v1/models?limit=10') {
      response(res, 200, { object: 'list', data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.2-sol' }] })
      return
    }
    if (req.url === '/v1/models/gpt-6.3-astra') {
      response(res, 200, { id: 'gpt-6.3-astra', object: 'model' })
      return
    }
    response(res, 404, { error: { message: 'not found' } })
  })
  try {
    const noAuth = await fetch(f.base + '/v1/models')
    assert.equal(noAuth.status, 401)

    const withOrigin = await fetch(f.base + '/v1/models', {
      headers: { authorization: 'Bearer test', origin: 'https://evil.example' },
    })
    assert.equal(withOrigin.status, 403)

    const listRes = await fetch(f.base + '/v1/models?limit=10', {
      headers: { authorization: 'Bearer test' },
    })
    assert.equal(listRes.status, 200)
    const listJson = await listRes.json()
    assert.equal(listJson.data.length, 2)
    assert.equal(listJson.data[0].id, 'gpt-6.3-astra')

    const itemRes = await fetch(f.base + '/v1/models/gpt-6.3-astra', {
      headers: { authorization: 'Bearer test' },
    })
    assert.equal(itemRes.status, 200)
    const itemJson = await itemRes.json()
    assert.equal(itemJson.id, 'gpt-6.3-astra')

    const badTraversal = await fetch(f.base + '/v1/models/%2e%2e', {
      headers: { authorization: 'Bearer test' },
    })
    assert.ok(badTraversal.status === 400 || badTraversal.status === 404)

    const badSlash = await fetch(f.base + '/v1/models/foo%2fbar', {
      headers: { authorization: 'Bearer test' },
    })
    assert.equal(badSlash.status, 400)

    const badBackslash = await fetch(f.base + '/v1/models/foo%5cbar', {
      headers: { authorization: 'Bearer test' },
    })
    assert.equal(badBackslash.status, 400)

    const postModels = await fetch(f.base + '/v1/models', {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
    })
    assert.equal(postModels.status, 404)

    assert.equal(seen.length, 2)
    assert.equal(seen[0].url, '/v1/models?limit=10')
    assert.equal(seen[1].url, '/v1/models/gpt-6.3-astra')
    assert.equal(f.relay.status.requests, 0)
    assert.equal(f.relay.status.sessions, 0)
    assert.equal(f.relay.status.rotations, 0)
  } finally { await f.dispose() }
})

test('coalesces steady-state count saves and flushes final counts cleanly on close()', async () => {
  const f = await fixture((req, res) => {
    req.resume()
    req.on('end', () => response(res, 200, { ok: true }))
  }, { rotateEvery: 0, stateFlushMs: 60000 })
  try {
    for (let i = 0; i < 4; i++) {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'x-session-id': 'coalesce-sid', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', input: [] }),
      })
      assert.equal(r.status, 200)
    }
    const beforeClose = JSON.parse(await readFile(f.relay.stateFile, 'utf8'))
    assert.equal(Object.values(beforeClose.sessions)[0].count, 1)
    await f.relay.close()
    const afterClose = JSON.parse(await readFile(f.relay.stateFile, 'utf8'))
    assert.equal(Object.values(afterClose.sessions)[0].count, 4)
  } finally { await f.dispose() }
})

test('surfaces safe redacted error detail when upstream fetch fails', async () => {
  const f = await fixture((req, res) => {
    req.resume()
    req.on('end', () => res.socket?.destroy())
  })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret-token', 'x-session-id': 'err-detail-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [] }),
    })
    assert.equal(r.status, 502)
    const body = await r.json()
    assert.match(body.error.message, /^relay could not forward request \(.+\)$/)
    assert.equal(body.error.message.includes('test-secret-token'), false)
    assert.equal(body.error.message.includes('http://'), false)
  } finally { await f.dispose() }
})
