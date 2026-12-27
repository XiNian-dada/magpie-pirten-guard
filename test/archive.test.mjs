import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeSafeHandoffCut, createArchiveHandoff, extractInlineHandoffFence, nonMediaTextBytes } from '../lib/archive.mjs'

function msg(role, text) {
  return { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] }
}

test('computeSafeHandoffCut preserves system/developer prefix and never splits open tool pairs', () => {
  const input = [
    msg('system', 'sys-base'),
    msg('developer', 'dev-rules'),
    msg('user', 'initial-goal'),
    { type: 'custom_tool_call', call_id: 'c1', name: 'read', input: 'file-a' },
    { type: 'custom_tool_call_output', call_id: 'c1', output: 'content-a' },
    msg('assistant', 'done-1'),
    msg('user', 'next-step'),
    { type: 'custom_tool_call', call_id: 'c2', name: 'edit', input: 'file-b' },
    { type: 'custom_tool_call_output', call_id: 'c2', output: 'ok-b' },
    msg('assistant', 'done-2'),
    msg('user', 'final-ask'),
  ]
  const cut = computeSafeHandoffCut(input, 1)
  assert.ok(cut)
  assert.equal(cut.start, 2)
  assert.equal(cut.retainedTurns, 2, 'must step back before open tool call c2 instead of splitting the pair')
  assert.ok(cut.cut >= 6 && cut.cut <= 7)

  const zeroKeep = computeSafeHandoffCut(input, 0)
  assert.ok(zeroKeep)
  assert.equal(input[zeroKeep.cut].role, 'user')
  assert.equal(input[zeroKeep.cut].content[0].text, 'final-ask')
})

test('createArchiveHandoff writes 0600 JSONL, strips huge inline media/encrypted blobs, and builds concise digest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-archive-'))
  try {
    const bigBase64 = 'A'.repeat(2048)
    const input = [
      msg('system', 'keep-system'),
      msg('user', 'initial task alpha'),
      { type: 'reasoning', id: 'rs_1', encrypted_content: bigBase64, summary: [{ type: 'summary_text', text: 'thinking' }] },
      { type: 'function_call', call_id: 'call_1', name: 'scan_files', arguments: '{"dir":"src"}' },
      { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'found rail.js' }, { type: 'input_image', image_url: `data:image/png;base64,${bigBase64}` }] },
      msg('assistant', 'Finished scanning src/rail.js with 0 failures'),
      msg('user', 'second step beta'),
      msg('assistant', 'latest progress summary'),
      msg('user', 'third ask'),
    ]
    assert.ok(nonMediaTextBytes(input) < 4000, 'inline image base64 must be excluded from nonMediaTextBytes')
    const handoff = createArchiveHandoff(input, { archiveDir: dir, keepTurns: 0, generation: 1 })
    assert.ok(handoff)
    assert.equal(handoff.input[0].role, 'system')
    assert.equal(handoff.input[1].role, 'user')
    assert.equal(handoff.input[2].content[0].text, 'third ask')
    const note = handoff.handoffMessage.content[0].text
    assert.match(note, /归档路径：/)
    assert.match(note, /initial task alpha/)
    assert.match(note, /latest progress summary/)
    assert.match(note, /scan_files/)
    assert.equal(note.includes(bigBase64), false)

    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.equal((await stat(handoff.archive.filePath)).mode & 0o777, 0o600)
    const raw = await readFile(handoff.archive.filePath, 'utf8')
    assert.equal(raw.includes(bigBase64), false, 'large inline media and encrypted blobs must be omitted from text archive')
    assert.match(raw, /omitted_inline_chars/)
    assert.match(raw, /found rail\.js/)
    assert.equal((await readdir(dir)).length, 1)

    // Identical prefix reuses existing file (cache hit).
    const second = createArchiveHandoff(input, { archiveDir: dir, keepTurns: 0, generation: 1 })
    assert.equal(second.archive.cacheHit, true)
    assert.equal(second.archive.filePath, handoff.archive.filePath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('extractInlineHandoffFence reads the latest fenced handoff block and keepTurns=0 cuts after tool output', () => {
  const input = [
    msg('system', 'sys'),
    msg('user', 'task'),
    { type: 'custom_tool_call', call_id: 'c1', name: 'write', input: 'doc' },
    { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' },
    msg('assistant', 'Here:\n```handoff\n# Handoff\nNext: run tests\n```\nDone.'),
  ]
  assert.equal(extractInlineHandoffFence(input), '# Handoff\nNext: run tests')
  const toolTail = input.slice(0, 4)
  const cut = computeSafeHandoffCut(toolTail, 0)
  assert.ok(cut)
  assert.equal(cut.cut, toolTail.length)
})

test('mid-conversation developer messages do not trap earlier turns and oversized ones are skipped from preservedProtected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-archive-dev-'))
  try {
    const hugeDev = 'D'.repeat(40 * 1024)
    const input = [
      msg('system', 'sys-leading'),
      msg('user', 'old-user-1 ' + 'X'.repeat(5000)),
      msg('assistant', 'old-reply-1 ' + 'Y'.repeat(5000)),
      msg('developer', 'mid-constraint-keep'),
      msg('developer', hugeDev),
      msg('user', 'old-user-2'),
      msg('assistant', 'old-reply-2'),
      msg('user', 'fresh-ask'),
    ]
    const cut = computeSafeHandoffCut(input, 0)
    assert.ok(cut)
    assert.equal(cut.start, 1, 'only leading contiguous system/developer items belong to start')
    assert.equal(cut.cut, 7)
    assert.equal(cut.preservedProtected.length, 1)
    assert.equal(cut.preservedProtected[0].content[0].text, 'mid-constraint-keep')

    const handoff = createArchiveHandoff(input, { archiveDir: dir, keepTurns: 0, generation: 1 })
    assert.ok(handoff)
    assert.equal(handoff.input[0].content[0].text, 'sys-leading')
    assert.equal(handoff.input[1].content[0].text, 'mid-constraint-keep')
    assert.match(handoff.input[2].content[0].text, /自动本地存档交接 #1/)
    assert.equal(handoff.input[3].content[0].text, 'fresh-ask')
    assert.equal(JSON.stringify(handoff.input).includes('X'.repeat(1000)), false, 'long archived user turn must not stay raw in input')
    assert.equal(JSON.stringify(handoff.input).includes('old-reply-1'), false, 'earlier assistant turn must be archived out')
    assert.equal(JSON.stringify(handoff.input).includes(hugeDev), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createArchiveHandoff skips disk write when minSavingsRatio is not met', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-archive-skip-'))
  try {
    const bigTail = 'Z'.repeat(50000)
    const input = [
      msg('system', 'sys'),
      msg('user', 'tiny-old'),
      msg('assistant', 'tiny-reply'),
      msg('user', bigTail),
    ]
    const skipped = createArchiveHandoff(input, {
      archiveDir: dir,
      keepTurns: 2,
      minSavingsRatio: 0.1,
    })
    assert.equal(skipped, null)
    assert.equal((await readdir(dir)).length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
