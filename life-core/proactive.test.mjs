import test from 'node:test'
import assert from 'node:assert/strict'
import { createProactiveIntent, NullDeliveryPort } from './proactive.mjs'

test('proactive intent is held without a channel', async () => {
  const intent = createProactiveIntent({ subjectId: 's1', content: 'remind promise', dueAt: 10 })
  assert.equal(intent.status, 'pending')
  const result = await new NullDeliveryPort().deliver(intent)
  assert.equal(result.status, 'no_channel')
  assert.equal(result.receipt, null)
  assert.equal(intent.status, 'pending')
})
