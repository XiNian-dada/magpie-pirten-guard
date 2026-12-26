import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function loadFormHelper() {
  const source = readFileSync(new URL('../page/options-form.js', import.meta.url), 'utf8')
  const context = { globalThis: {} }
  vm.createContext(context)
  vm.runInContext(source, context, { filename: 'page/options-form.js' })
  return context.globalThis.PirtenOptionsForm
}

test('formatFormValues populates defaults and preserves valid options', () => {
  const Form = loadFormHelper()
  const defaults = Form.formatFormValues({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.redactSecrets, true)
  assert.equal(defaults.providerIdsText, 'pirten, pirten-2')
  assert.equal(defaults.triggerTurns, '90')
  assert.equal(defaults.maxRetainedTurns, '14')
  assert.equal(defaults.rotateEvery, '90')
  assert.equal(defaults.visionMode, 'cache')
  assert.equal(defaults.redactPatternsText, '[]')

  const populated = Form.formatFormValues({
    enabled: false,
    providerIds: ['pirten', 'pirten-3'],
    redactTerms: ['git.example.com', 'internal-tool'],
    redactPatterns: [{ pattern: '\\bcli\\b', flags: 'gi', replacement: '[TERM]' }],
  })
  assert.equal(populated.enabled, false)
  assert.equal(populated.providerIdsText, 'pirten, pirten-3')
  assert.equal(populated.redactTermsText, 'git.example.com\ninternal-tool')
  assert.match(populated.redactPatternsText, /\\\\bcli\\\\b/)
})

test('parseAndValidateForm validates inputs and mergeOptions preserves unknown fields', () => {
  const Form = loadFormHelper()
  const ok = Form.parseAndValidateForm({
    enabled: true,
    redactSecrets: true,
    stripContinuationFields: true,
    rotatePromptCacheKey: false,
    providerIdsText: 'pirten, pirten-2, pirten',
    triggerTurns: '90',
    maxRetainedTurns: '14',
    rotateEvery: '85',
    visionMode: 'cache',
    redactTermsText: 'git.example.com\n\n  git.example.com \ninternal.invalid',
    redactPatternsText: '[{"pattern":"\\\\bfoo\\\\b","flags":"ix","replacement":"[X]"},"bar"]',
  })
  assert.equal(ok.ok, true)
  const plain = (value) => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(ok.patch.providerIds), ['pirten', 'pirten-2'])
  assert.deepEqual(plain(ok.patch.redactTerms), ['git.example.com', 'internal.invalid'])
  assert.deepEqual(plain(ok.patch.redactPatterns), [
    { pattern: '\\bfoo\\b', flags: 'gi', replacement: '[X]' },
    'bar',
  ])

  const merged = Form.mergeOptions({ port: 18886, upstreamBase: 'https://free.pirten.com/v1', customKeep: 42 }, ok.patch)
  assert.equal(merged.port, 18886)
  assert.equal(merged.upstreamBase, 'https://free.pirten.com/v1')
  assert.equal(merged.customKeep, 42)
  assert.equal(merged.rotateEvery, 85)

  assert.equal(Form.parseAndValidateForm({ ...Form.formatFormValues({}), providerIdsText: '  ' }).ok, false)
  assert.equal(Form.parseAndValidateForm({ ...Form.formatFormValues({}), triggerTurns: '10', maxRetainedTurns: '10' }).ok, false)
  assert.equal(Form.parseAndValidateForm({ ...Form.formatFormValues({}), redactPatternsText: '{broken' }).ok, false)
  assert.equal(Form.parseAndValidateForm({ ...Form.formatFormValues({}), redactPatternsText: '["[unclosed"]' }).ok, false)
  assert.equal(Form.parseAndValidateForm({ ...Form.formatFormValues({}), visionMode: 'bogus' }).ok, false)
})
