/**
 * Batch 5 FR-26 quick wins: candidate list has total + status filter + a
 * `sort=confidence` order; long-term entries list is filterable and paged;
 * recall traces page is newest-first with a stable total.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { listEntries } from './memory-entries.mjs'
import { createRecallTraceStore } from './recall-trace.mjs'

test('listCandidatesPage: total, status filter, confidence sort, offset/limit', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  const rows = [
    ['c1', 'candidate', 0.2, 100],
    ['c2', 'candidate', 0.9, 200],
    ['c3', 'candidate', 0.5, 300],
    ['c4', 'promoted', 0.95, 400],
  ]
  for (const [id, status, confidence, createdAt] of rows) {
    store.addCandidate({ id, subjectId: 's1', kind: 'fact', content: 'candidate ' + id, status, confidence, createdAt })
  }
  const candidates = store.listCandidatesPage('s1', { status: 'candidate', limit: 2, offset: 0 })
  assert.equal(candidates.total, 3)
  assert.equal(candidates.items.length, 2)
  assert.deepEqual(candidates.items.map((x) => x.id), ['c3', 'c2'], 'newest first by default')
  const page2 = store.listCandidatesPage('s1', { status: 'candidate', limit: 2, offset: 2 })
  assert.equal(page2.total, 3)
  assert.deepEqual(page2.items.map((x) => x.id), ['c1'])
  const byConfidence = store.listCandidatesPage('s1', { status: 'candidate', limit: 10, offset: 0, sort: 'confidence' })
  assert.deepEqual(byConfidence.items.map((x) => x.id), ['c2', 'c3', 'c1'])
  assert.deepEqual(byConfidence.items.map((x) => Number(x.confidence)), [0.9, 0.5, 0.2])
  assert.equal(store.listCandidatesPage('s1', { status: 'promoted', limit: 10 }).total, 1)
  assert.equal(store.listCandidatesPage('s1', { status: null, limit: 10 }).total, 4)
})

test('listEntries: kind/tier/status/q filters, total and pagination', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '苹果派的做法', createdAt: 1000 })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: '苹果的历史来源', createdAt: 1150 })
  store.insertMemoryEntry({ id: 'm1', subject_id: 's1', kind: 'preference', content: '喜欢苹果派', status: 'active', tier: 'core', derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1, evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' }]), created_at: 1100, updated_at: 1100 })
  store.insertMemoryEntry({ id: 'm2', subject_id: 's1', kind: 'fact', content: '苹果的历史', status: 'active', tier: 'standard', derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1, evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e2' }, { type: 'candidate', id: 'c2' }]), created_at: 1200, updated_at: 1200 })
  store.insertMemoryEntry({ id: 'm3', subject_id: 's1', kind: 'fact', content: '已删除的苹果', status: 'tombstoned', derivation: 'direct', injectable: 0, confidence: 0.5, importance: 0.5, strength: 0.5, evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e2' }, { type: 'candidate', id: 'c3' }]), created_at: 1300, updated_at: 1300 })
  const all = listEntries(store, 's1', { status: 'active', limit: 1, offset: 0 })
  assert.equal(all.total, 2)
  assert.equal(all.items.length, 1)
  const core = listEntries(store, 's1', { status: 'active', tier: 'core' })
  assert.deepEqual(core.items.map((x) => x.id), ['m1'])
  assert.equal(core.total, 1)
  const facts = listEntries(store, 's1', { status: 'active', kind: 'fact' })
  assert.deepEqual(facts.items.map((x) => x.id), ['m2'])
  const search = listEntries(store, 's1', { q: '苹果', status: 'active' })
  assert.equal(search.total, 2)
  const tombstones = listEntries(store, 's1', { status: 'tombstoned' })
  assert.deepEqual(tombstones.items.map((x) => x.id), ['m3'])
})

test('listRecallTracesPage: newest first, total is stable, turnId filter works', () => {
  const store = new LifeStore(':memory:')
  const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
  for (const [turn, at] of [['1', 1000], ['2', 2000], ['3', 3000]]) {
    traces.save({ id: `recall:s1:${turn}`, sessionId: 's1', turnId: turn, turnKey: `s1:${turn}`, cue: '', selected: [], injected: [], checked: [], createdAt: at })
  }
  const page = store.listRecallTracesPage({ limit: 2, offset: 0 })
  assert.equal(page.total, 3)
  assert.equal(page.items.length, 2)
  assert.equal(page.items[0].id, 'recall:s1:3', 'newest first')
  assert.equal(page.items[1].id, 'recall:s1:2')
  const onlyTurn2 = store.listRecallTracesPage({ limit: 10, offset: 0, turnId: '2' })
  assert.equal(onlyTurn2.total, 1)
  assert.equal(onlyTurn2.items[0].id, 'recall:s1:2')
})
