import test from 'node:test'
import assert from 'node:assert/strict'
import { DshModelAdapter } from './model.mjs'

test('adapter accumulates text-delta and parses candidates', async () => {
  const calls = []
  const adapter = new DshModelAdapter({
    provider: 'qianwen', model: 'deepseek-v4.1-flash-1214',
    stream: async function* (options) {
      calls.push(options)
      yield { type: 'text-delta', text: '[{"kind":"promise",' }
      yield { type: 'text-delta', text: '"content":"orchid promise","confidence":0.9}]' }
    },
  })
  const candidates = await adapter.extractCandidates({ content: 'remember orchid promise' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'qianwen')
  assert.equal(candidates[0].kind, 'promise')
  assert.equal(candidates[0].content, 'orchid promise')
})

test('invalid model JSON degrades to empty candidates', async () => {
  const adapter = new DshModelAdapter({
    provider: 'qianwen', model: 'x',
    stream: async function* () { yield { type: 'text-delta', text: 'not json' } },
  })
  assert.deepEqual(await adapter.extractCandidates({ content: 'x' }), [])
})

test('model call aborts on timeout', async () => {
  const adapter = new DshModelAdapter({
    provider: 'qianwen', model: 'x', timeoutMs: 20,
    stream: async function* (options) {
      await new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    },
  })
  await assert.rejects(() => adapter.complete('slow'), /LIFE_MODEL_TIMEOUT/)
})

test('model stream failure rejects to the caller', async () => {
  const adapter = new DshModelAdapter({
    provider: 'qianwen', model: 'x',
    stream: async function* () { throw new Error('provider failure') },
  })
  await assert.rejects(() => adapter.complete('x'), /provider failure/)
})

test('model retries a non-timeout failure up to maxRetries', async () => {
  let calls = 0
  const adapter = new DshModelAdapter({
    provider: 'qianwen', model: 'x', maxRetries: 1,
    stream: async function* () {
      calls += 1
      if (calls === 1) throw new Error('temporary')
      yield { type: 'text-delta', text: 'ok' }
    },
  })
  assert.equal(await adapter.complete('x'), 'ok')
  assert.equal(calls, 2)
})

test('adapter forwards maxTokens budget', async () => {
  let seen = null
  const adapter = new DshModelAdapter({ provider: 'qianwen', model: 'x', maxTokens: 321, stream: async function* (options) { seen = options; yield { type: 'text-delta', text: 'ok' } } })
  await adapter.complete('x')
  assert.equal(seen.maxTokens, 321)
})

test('adapter records stream usage for budgeting', async () => {
  const adapter = new DshModelAdapter({ provider: 'qianwen', model: 'x', stream: async function* () {
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    yield { type: 'text-delta', text: 'ok' }
  } })
  await adapter.complete('x')
  assert.equal(adapter.lastUsage.totalTokens, 5)
})

test('adapter estimates cost from usage and optional pricing', async () => {
  const adapter = new DshModelAdapter({ provider: 'qianwen', model: 'x', pricing: { inputPerMillion: 1, outputPerMillion: 2 }, stream: async function* () {
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    yield { type: 'text-delta', text: 'ok' }
  } })
  await adapter.complete('x')
  assert.equal(adapter.lastUsage.totalTokens, 5)
  assert.equal(adapter.lastCostUsd, 7e-6)
})

test('adapter consults EgressGate before calling stream', async () => {
  const { EgressGate } = await import('./egress.mjs')
  let called = 0
  const adapter = new DshModelAdapter({ provider: 'qianwen', model: 'x', egress: new EgressGate(), egressMode: 'no_record', stream: async function* () { called += 1; yield { type: 'text-delta', text: 'ok' } } })
  assert.equal(await adapter.complete('x'), 'ok')
  assert.equal(called, 1)
  assert.equal(adapter.lastEgress.record, false)
  const denied = new DshModelAdapter({ provider: 'qianwen', model: 'x', egress: new EgressGate(), egressMode: 'local_only', stream: async function* () { called += 1; yield { type: 'text-delta', text: 'no' } } })
  await assert.rejects(() => denied.complete('x'), /egress denied/)
})

test('adapter can use full EgressCoverageGate with a named surface', async () => {
  const { EgressCoverageGate } = await import('./egress-coverage.mjs')
  let called = 0
  const gate = new EgressCoverageGate()
  const adapter = new DshModelAdapter({ provider: 'qianwen', model: 'x', egressCoverage: gate, stream: async function* () { called += 1; yield { type: 'text-delta', text: 'ok' } } })
  assert.equal(await adapter.complete('hello', '', 'background_encoding'), 'ok')
  assert.equal(called, 1)
  assert.equal(adapter.lastEgress.allowed, true)
  assert.equal(await adapter.complete('', '', 'background_encoding').catch((e) => /denied/.test(String(e))), true)
})
