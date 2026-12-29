/**
 * v2.39.0 时间感知召回（recall-time）: 有效窗口过滤、时间意图、到期置 expired.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import {
  detectTimeIntent, filterHitsByTimeWindow, expireDueEntries, entryValidAt,
} from './recall-time.mjs'
import { createRecallTrace, validateTrace } from './recall-trace.mjs'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function entry(id, extra = {}) {
  return {
    id, subjectId: 'default', kind: 'fact', content: `内容 ${id}`,
    derivation: 'direct', injectable: 1, status: 'active',
    confidence: 0.9, importance: 0.5, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'c1' }]),
    source_envelope_id: null, version: 1,
    created_at: NOW - 100 * DAY, updated_at: NOW - 100 * DAY,
    ...extra,
  }
}

test('v2.39 time: detectTimeIntent — 以前/上次 → past；现在/默认 → current', () => {
  assert.equal(detectTimeIntent('用户现在住在哪里').intent, 'current')
  assert.deepEqual(detectTimeIntent('用户现在住在哪里').matched, ['现在'])
  assert.equal(detectTimeIntent('用户以前住在哪里').intent, 'past')
  assert.ok(detectTimeIntent('用户以前住在哪里').matched.includes('以前'))
  assert.equal(detectTimeIntent('上周的项目进展').intent, 'past')
  assert.equal(detectTimeIntent('用户喜欢什么颜色').intent, 'current')
  assert.deepEqual(detectTimeIntent('').matched, [])
})

test('v2.39 time: filterHitsByTimeWindow — 默认只放现在有效的条目；past 放宽；episode 不受影响', () => {
  const hits = [
    { id: 'now', source_kind: 'memory_entry', valid_from: NOW - 10 * DAY, valid_to: null },
    { id: 'old', source_kind: 'memory_entry', valid_from: NOW - 100 * DAY, valid_to: NOW - DAY },
    { id: 'future', source_kind: 'memory_entry', valid_from: NOW + 5 * DAY, valid_to: null },
    { id: 'ep', source_kind: 'episode' },
  ]
  assert.equal(entryValidAt(hits[0], NOW), true)
  assert.equal(entryValidAt(hits[1], NOW), false)
  assert.equal(entryValidAt(hits[2], NOW), false)

  const current = filterHitsByTimeWindow(hits, { query: '用户现在住在哪里', now: NOW })
  assert.deepEqual(current.kept.map((h) => h.id), ['now', 'ep'])
  assert.deepEqual(current.suppressed.map((s) => [s.id, s.reason]), [['old', 'expired'], ['future', 'not_yet_valid']])

  const past = filterHitsByTimeWindow(hits, { query: '用户以前住在哪里', now: NOW })
  // v2.44.0 审计 P2-2：past 只放宽 valid_to；valid_from > now（尚未生效）仍不放行。
  assert.deepEqual(past.kept.map((h) => h.id), ['now', 'old', 'ep'])
  assert.deepEqual(past.suppressed.map((s) => [s.id, s.reason]), [['future', 'not_yet_valid']])
})

test('v2.39 time: expireDueEntries — valid_to 到期的 active 临时事实置 expired（不删原文、幂等）', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.appendEpisode({ id: 'ep-1', subjectId: 'default', content: '一段经历', createdAt: NOW - 200 * DAY, role: 'user' })
    store.insertMemoryEntry(entry('e-due', { valid_from: NOW - 30 * DAY, valid_to: NOW - DAY }))
    store.insertMemoryEntry(entry('e-live', { valid_from: NOW - 30 * DAY, valid_to: NOW + DAY }))
    store.insertMemoryEntry(entry('e-open', { valid_from: NOW - 30 * DAY, valid_to: null }))

    const first = expireDueEntries(store.db, { subjectId: 'default', now: NOW })
    assert.deepEqual(first.ids, ['e-due'])
    assert.equal(first.expired, 1)
    const row = store.db.prepare('SELECT status, content FROM memory_entries WHERE id = ?').get('e-due')
    assert.equal(row.status, 'expired')
    assert.equal(row.content, '内容 e-due', '原文还在（不删）')
    assert.equal(store.db.prepare('SELECT status FROM memory_entries WHERE id = ?').get('e-live').status, 'active')
    assert.equal(store.db.prepare('SELECT status FROM memory_entries WHERE id = ?').get('e-open').status, 'active')

    const second = expireDueEntries(store.db, { subjectId: 'default', now: NOW })
    assert.equal(second.expired, 0, '第二次 0 条（幂等）')
  } finally { store.close() }
})

test('v2.39 time: recall trace 接受 timeIntent / entityHits 并且能读回', () => {
  const trace = createRecallTrace({
    id: 'recall:s1:1', subjectId: 'default', sessionId: 's1', turnId: '1',
    cue: '用户现在住在哪里', createdAt: NOW,
    timeIntent: { intent: 'current', matched: ['现在'] },
    entityHits: ['小林', '青禾'],
  }, { enforcePolicy: false, enforceBudget: false })
  assert.deepEqual(trace.timeIntent, { intent: 'current', matched: ['现在'] })
  assert.deepEqual(trace.entityHits, ['小林', '青禾'])
  assert.equal(validateTrace(trace).ok, true)

  const bad = createRecallTrace({
    id: 'recall:s1:2', subjectId: 'default', sessionId: 's1', turnId: '2',
    cue: 'x', createdAt: NOW, entityHits: 'not-an-array',
  }, { enforcePolicy: false, enforceBudget: false })
  assert.deepEqual(bad.entityHits, [])
})
