import test from 'node:test'
import assert from 'node:assert/strict'
import { EpochGuard } from './h14-epoch-guard.mjs'

test('old epoch write is rejected', () => {
  const guard = new EpochGuard({ currentEpoch: 2, subject: 's1' })
  assert.deepEqual(guard.accept({ subject: 's1', epoch: 1 }), { ok: false, reason: 'OLD_EPOCH' })
})

test('cross-subject write is rejected', () => {
  const guard = new EpochGuard({ currentEpoch: 2, subject: 's1' })
  assert.deepEqual(guard.accept({ subject: 's2', epoch: 2 }), { ok: false, reason: 'CROSS_SUBJECT' })
})

test('current epoch for the same subject is accepted', () => {
  const guard = new EpochGuard({ currentEpoch: 2, subject: 's1' })
  assert.deepEqual(guard.accept({ subject: 's1', epoch: 2 }), { ok: true })
})
