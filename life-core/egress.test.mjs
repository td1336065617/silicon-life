import test from 'node:test'
import assert from 'node:assert/strict'
import { EgressGate } from './egress.mjs'

test('EgressGate allows no_record cloud call but denies unsupported local_only', () => {
  const gate = new EgressGate({ now: () => 123 })
  assert.deepEqual(gate.decide({ mode: 'record' }), { allowed: true, record: true, reason: 'RECORD_ALLOWED', sessionId: null, target: 'qianwen/deepseek-v4.1-flash-1214', at: 123 })
  assert.equal(gate.decide({ mode: 'no_record' }).record, false)
  assert.equal(gate.decide({ mode: 'local_only' }).allowed, false)
})
