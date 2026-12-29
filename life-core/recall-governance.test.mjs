/**
 * v2.19.0 注入治理：同 id 冷却窗口 helper + 纠正后降权（core recall 集成）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { backfillEmbeddings } from './embeddings.mjs'
import {
  RECALL_COOLDOWN, RECALL_CORRECTION, normalizeRecallCooldownHours, resolveRecallCooldownHours,
  injectedWithinWindow, correctedEpisodeIds, downweightCorrected,
} from './recall-governance.mjs'

function mappingEmbedder() {
  const vec = () => Float32Array.from([0.5, 0.5, 0.5, 0.5])
  return {
    model: 'fake', dim: 4, timeoutMs: 50,
    async embed(texts) { return texts.map(() => vec()) },
    async embedOne() { return vec() },
  }
}

test('v2.19 cooldown hours: normalize (default 24, 0=off, clamp 168) + env override', () => {
  assert.equal(normalizeRecallCooldownHours(undefined), RECALL_COOLDOWN.defaultHours)
  assert.equal(normalizeRecallCooldownHours(''), 24)
  assert.equal(normalizeRecallCooldownHours('nope'), 24)
  assert.equal(normalizeRecallCooldownHours(-5), 24)
  assert.equal(normalizeRecallCooldownHours(0), 0)
  assert.equal(normalizeRecallCooldownHours('6'), 6)
  assert.equal(normalizeRecallCooldownHours(9999), RECALL_COOLDOWN.maxHours)
  assert.equal(resolveRecallCooldownHours({ hours: 6 }, {}), 6)
  assert.equal(resolveRecallCooldownHours({ hours: 6 }, { [RECALL_COOLDOWN.envKey]: '0' }), 0)
  assert.equal(resolveRecallCooldownHours({ hours: 6 }, { [RECALL_COOLDOWN.envKey]: 'x' }), 6)
  assert.equal(resolveRecallCooldownHours(null, {}), 24)
  assert.equal(resolveRecallCooldownHours({ hours: 0 }, {}), 0)
})

test('v2.19 injectedWithinWindow: injected ids in the window, malformed rows skipped', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE recall_traces (id TEXT PRIMARY KEY, subject_id TEXT, created_at INTEGER, trace_json TEXT)')
    const ins = db.prepare('INSERT INTO recall_traces (id, subject_id, created_at, trace_json) VALUES (?, ?, ?, ?)')
    ins.run('a', 'default', 1000, JSON.stringify({ injected: [{ id: 'e1' }, { id: 'e2' }] }))
    ins.run('b', 'default', 2000, JSON.stringify({ injected: [{ id: 'e3' }] }))
    ins.run('c', 'default', 2000, 'not json')
    ins.run('d', 'other', 2000, JSON.stringify({ injected: [{ id: 'e4' }] }))
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sinceMs: 1500 })].sort(), ['e3'])
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sinceMs: 500 })].sort(), ['e1', 'e2', 'e3'])
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sinceMs: 500, excludeTraceId: 'b' })].sort(), ['e1', 'e2'])
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sinceMs: 5000 })], [])
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default' })], [], 'no sinceMs -> empty')
    assert.deepEqual([...injectedWithinWindow(null, { sinceMs: 0 })], [])
  } finally { db.close() }
})

test('v2.36 injectedWithinWindow: sessionId scopes the window to one chat; omitted keeps old subject-wide behaviour', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE recall_traces (id TEXT PRIMARY KEY, subject_id TEXT, session_id TEXT, created_at INTEGER, trace_json TEXT)')
    const ins = db.prepare('INSERT INTO recall_traces (id, subject_id, session_id, created_at, trace_json) VALUES (?, ?, ?, ?, ?)')
    ins.run('a', 'default', 'sess-a', 1000, JSON.stringify({ injected: [{ id: 'e1' }] }))
    ins.run('b', 'default', 'sess-b', 2000, JSON.stringify({ injected: [{ id: 'e2' }] }))
    // Same chat → the id is still cooled.
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sessionId: 'sess-a', sinceMs: 500 })], ['e1'])
    // A different chat is NOT cooled by another chat's trace.
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sessionId: 'sess-b', sinceMs: 500 })], ['e2'])
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sessionId: 'sess-c', sinceMs: 500 })], [],
      'a new chat starts with no cooled ids')
    // Backward compatible: no sessionId → the old subject-wide scan across chats.
    assert.deepEqual([...injectedWithinWindow(db, { subjectId: 'default', sinceMs: 500 })].sort(), ['e1', 'e2'])
  } finally { db.close() }
})

test('v2.19 correctedEpisodeIds + downweightCorrected: episodes only, score x0.5, tag corrected', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE episodes (id TEXT PRIMARY KEY, subject_id TEXT)')
    db.exec('CREATE TABLE episode_corrections (episode_id TEXT)')
    db.prepare('INSERT INTO episodes (id, subject_id) VALUES (?, ?)').run('e1', 'default')
    db.prepare('INSERT INTO episodes (id, subject_id) VALUES (?, ?)').run('e2', 'default')
    db.prepare('INSERT INTO episodes (id, subject_id) VALUES (?, ?)').run('e3', 'other')
    db.prepare('INSERT INTO episode_corrections (episode_id) VALUES (?)').run('e1')
    db.prepare('INSERT INTO episode_corrections (episode_id) VALUES (?)').run('e3')
    assert.deepEqual([...correctedEpisodeIds(db, 'default')], ['e1'])
    assert.deepEqual([...correctedEpisodeIds(db)].sort(), ['e1', 'e3'])

    const ranked = [
      { key: 'episode:e1', owner_type: 'episode', owner_id: 'e1', hybridScore: 0.8 },
      { key: 'episode:e2', owner_type: 'episode', owner_id: 'e2', hybridScore: 0.8 },
      { key: 'entry:entry-1', owner_type: 'memory_entry', owner_id: 'entry-1', hybridScore: 0.8 },
    ]
    assert.equal(downweightCorrected(ranked, new Set(['e1'])), 1)
    assert.ok(Math.abs(ranked[0].hybridScore - 0.8 * RECALL_CORRECTION.downweight) < 1e-9)
    assert.equal(ranked[0].corrected, true)
    assert.equal(ranked[1].hybridScore, 0.8, 'uncorrected untouched')
    assert.equal(ranked[2].hybridScore, 0.8, 'memory_entry untouched')
    assert.equal(downweightCorrected(ranked, new Set()), 0)
    assert.equal(downweightCorrected(null, new Set(['e1'])), 0)
  } finally { db.close() }
})

test('v2.19 core.recall: a corrected episode is down-weighted x0.5 and tagged corrected', async () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '周末去西湖看荷花', createdAt: 1000 })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '周末在家看纪录片', createdAt: 1000 })
    const embedder = mappingEmbedder()
    await backfillEmbeddings(store, { client: embedder, now: () => 1000 })
    const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 1000 })
    const query = '西湖 荷花'
    const before = await core.recall(query, { budget: 5, now: 5000, deadlineMs: 1000 })
    const beforeE1 = before.find((h) => h.id === 'e1')
    assert.ok(beforeE1, 'e1 recalled before correction')
    assert.equal(beforeE1.corrected, undefined)
    const beforeE2 = before.find((h) => h.id === 'e2')

    // Same content (FTS score unchanged) — only the correction row is new.
    store.correctEpisode('e1', '周末去西湖看荷花', { reason: 'test' })
    const after = await core.recall(query, { budget: 5, now: 5000, deadlineMs: 1000 })
    const afterE1 = after.find((h) => h.id === 'e1')
    assert.ok(afterE1, 'corrected episode is still recallable')
    assert.equal(afterE1.corrected, true)
    assert.ok(Math.abs(afterE1.score - beforeE1.score * RECALL_CORRECTION.downweight) < 1e-9,
      `score ${afterE1.score} should be half of ${beforeE1.score}`)
    if (beforeE2) assert.notEqual(after.find((h) => h.id === 'e2')?.corrected, true, 'uncorrected e2 stays clean')
  } finally { store.close() }
})
