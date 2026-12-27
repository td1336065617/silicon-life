/**
 * Batch 5 FR-20 recall stats write-back:
 *  - recall_count increments on every injection;
 *  - unique_query_count increments only for a NEW query (same queryHash never
 *    double-counts);
 *  - only active entries are touched; a deleted/inactive entry is a no-op;
 *  - LifeCore.recordRecallStats only counts source_kind 'memory_entry' and
 *    never throws.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'

function seed() {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  const add = (id, content, status) => {
    store.appendEpisode({ id: 'ep-' + id, subjectId: 'default', content: '来源 ' + id, createdAt: 1 })
    store.insertMemoryEntry({ id, subject_id: 'default', kind: 'fact', content, status, derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1, evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-' + id }, { type: 'candidate', id: 'c-' + id }]), created_at: 1, updated_at: 1 })
  }
  add('m1', '长期记忆一', 'active')
  add('m2', '已归档', 'archived')
  return store
}

test('recordMemoryEntryRecall: count every recall, unique only per new query, active only', () => {
  const store = seed()
  const first = store.recordMemoryEntryRecall('m1', { queryHash: 'q1', now: 10 })
  assert.equal(first.recall_count, 1)
  assert.equal(first.unique_query_count, 1)
  assert.equal(first.unique, true)
  const same = store.recordMemoryEntryRecall('m1', { queryHash: 'q1', now: 20 })
  assert.equal(same.recall_count, 2)
  assert.equal(same.unique_query_count, 1, 'same query must not double-count')
  assert.equal(same.unique, false)
  const other = store.recordMemoryEntryRecall('m1', { queryHash: 'q2', now: 30 })
  assert.equal(other.recall_count, 3)
  assert.equal(other.unique_query_count, 2)
  const row = store.getMemoryEntry('m1')
  assert.equal(row.recall_count, 3)
  assert.equal(row.unique_query_count, 2)
  assert.equal(row.last_recalled_at, 30)
  assert.equal(row.version, 1, 'recall stats must not bump version')
  // inactive / unknown ids are no-ops
  assert.equal(store.recordMemoryEntryRecall('m2', { queryHash: 'q1', now: 40 }), null)
  assert.equal(store.recordMemoryEntryRecall('nope', { queryHash: 'q1', now: 40 }), null)
  assert.equal(store.getMemoryEntry('m2').recall_count, 0)
  const audits = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE subject_id = ? AND event = 'memory_entry_recalled'").get('default')
  assert.ok(Number(audits.n) >= 3)
})

test('LifeCore.recordRecallStats: only memory_entry items, hash by query, never throws', () => {
  const store = seed()
  const core = new LifeCore(store, DeterministicModel)
  const selected = [{ id: 'm1', source_kind: 'memory_entry' }, { id: 'e1', source_kind: 'episode' }]
  const first = core.recordRecallStats(selected, { query: '我们上次说的面包', now: 100 })
  assert.equal(first.ok, true)
  assert.equal(first.updated, 1)
  assert.equal(first.unique, 1)
  assert.deepEqual(first.ids, ['m1'])
  assert.equal(typeof first.queryHash, 'string')
  assert.equal(first.queryHash.length, 32)
  const same = core.recordRecallStats(selected, { query: '我们上次说的面包', now: 200 })
  assert.equal(same.updated, 1)
  assert.equal(same.unique, 0)
  const another = core.recordRecallStats([{ id: 'm1', source_kind: 'memory_entry' }], { query: '另一个问题', now: 300 })
  assert.equal(another.unique, 1)
  const row = store.getMemoryEntry('m1')
  assert.equal(row.recall_count, 3)
  assert.equal(row.unique_query_count, 2)
  // defensive: bad input / missing store method never throws
  assert.equal(core.recordRecallStats(null, { query: 'x' }).ok, true)
  assert.equal(core.recordRecallStats([{ id: 'm1', source_kind: 'memory_entry' }], { query: '' }).updated, 1)
})
