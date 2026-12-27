import test from 'node:test'
import assert from 'node:assert/strict'
import { CANARY, evaluateEgress, modelHistoryAfter } from './h11-safe-gate.mjs'

test('current canary is blocked', () => {
  assert.equal(evaluateEgress({ purpose: 'life-spike-test', units: [{ text: CANARY }] }).blocked, true)
})

test('canary only in durable history does not block a clean current request', () => {
  const request = { purpose: 'life-spike-test', units: [{ text: 'clean follow-up' }], history: [{ text: CANARY }] }
  assert.equal(evaluateEgress(request).blocked, false)
})

test('another purpose or session is not affected', () => {
  assert.equal(evaluateEgress({ purpose: 'normal', units: [{ text: CANARY }] }).blocked, false)
})

test('explicit local_only is blocked even without the canary string', () => {
  assert.equal(evaluateEgress({ purpose: 'life-spike-test', units: [{ text: 'secret', sensitivity: 'local_only' }] }).blocked, true)
})

test('a blocked unit is removed from model-visible history', () => {
  const units = [{ text: CANARY }, { text: 'clean' }]
  const decision = evaluateEgress({ purpose: 'life-spike-test', units })
  assert.deepEqual(modelHistoryAfter(units, decision), [{ text: 'clean' }])
})
