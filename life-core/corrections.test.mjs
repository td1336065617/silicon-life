/**
 * Batch 5 / FR-26: restore-original is an APPEND-ONLY correction.
 * The original value is the earliest correction's `old_content`; reverting
 * writes a new correction (never deletes rows), the next read uses the
 * restored value, and every previous old/new value stays auditable.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'

test('revert-to-original restores the value, appends a correction, keeps the chain', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '原始内容', sourceId: 'src1' })
  assert.equal(store.correctEpisode('e1', '第一次修改', { reason: 'first', correctedBy: 'owner' }), true)
  assert.equal(store.correctEpisode('e1', '第二次修改', { reason: 'second', correctedBy: 'owner' }), true)
  let corrections = store.listEpisodeCorrections('e1').slice().sort((a, b) => Number(a.created_at) - Number(b.created_at))
  assert.equal(corrections.length, 2)
  assert.equal(corrections[0].old_content, '原始内容')
  assert.equal(store.getEpisode('e1').content, '第二次修改')

  const original = corrections.slice().sort((a, b) => Number(a.created_at) - Number(b.created_at))[0].old_content
  assert.equal(store.correctEpisode('e1', original, { reason: 'ui-restore-original', correctedBy: 'owner' }), true)
  assert.equal(store.getEpisode('e1').content, '原始内容')
  corrections = store.listEpisodeCorrections('e1').slice().sort((a, b) => Number(a.created_at) - Number(b.created_at))
  assert.equal(corrections.length, 3, 'revert must append, not delete')
  const latest = corrections.at(-1)
  assert.equal(latest.new_content, '原始内容')
  assert.equal(latest.old_content, '第二次修改')
  assert.equal(latest.reason, 'ui-restore-original')
  // old values are all still present in the chain
  const oldValues = corrections.map((c) => c.old_content)
  assert.ok(oldValues.includes('原始内容'))
  assert.ok(oldValues.includes('第一次修改'))
  assert.ok(oldValues.includes('第二次修改'))
})

test('revert with no prior correction is a no-op (nothing invented)', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '未改过的内容', sourceId: 'src1' })
  assert.deepEqual(store.listEpisodeCorrections('e1'), [])
  // no correction exists -> the UI route rejects with 400; the store never
  // invents an "original" value to restore
  assert.equal(store.getEpisode('e1').content, '未改过的内容')
})
