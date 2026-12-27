import test from 'node:test'
import assert from 'node:assert/strict'
import { CANARY } from './h11-safe-gate.mjs'
import { QuarantineStore } from './h11-quarantine.mjs'

test('blocked canary never enters model history', () => {
  const store = new QuarantineStore()
  const result = store.admit({ messageId: 'm1', units: [{ text: CANARY }] })
  assert.equal(result.admitted, false)
  assert.equal(result.quarantined, true)
  assert.deepEqual(store.modelHistory(), [])
  assert.equal(store.quarantine.length, 1)
})

test('clean message after a blocked message is admitted', () => {
  const store = new QuarantineStore()
  store.admit({ messageId: 'm1', units: [{ text: CANARY }] })
  const result = store.admit({ messageId: 'm2', units: [{ text: 'clean follow-up' }] })
  assert.equal(result.admitted, true)
  assert.equal(store.modelHistory().length, 1)
  assert.equal(store.modelHistory()[0].messageId, 'm2')
})

test('quarantine does not rescan prior history', () => {
  const store = new QuarantineStore()
  store.history.push({ messageId: 'old', units: [{ text: CANARY }] })
  const result = store.admit({ messageId: 'new', units: [{ text: 'clean' }] })
  assert.equal(result.admitted, true)
})

test('local_only is quarantined even without the canary string', () => {
  const store = new QuarantineStore()
  const result = store.admit({ messageId: 'm1', units: [{ text: 'secret', sensitivity: 'local_only' }] })
  assert.equal(result.admitted, false)
  assert.equal(result.reason, 'LOCAL_ONLY_OR_CANARY')
})
