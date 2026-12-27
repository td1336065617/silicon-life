import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore, normalizeConfidence } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'

function dayOf(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

test('A3 pipeline: encode, diary, reflect, prospective, consolidate, recall', async () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel)
  const now = Date.now()
  const day = dayOf(now)
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid promise', createdAt: now })
  const encoded = await core.encodeEpisode('e1')
  assert.equal(encoded.candidateIds.length, 1)
  assert.equal(store.listCandidates('s1').length, 1)

  const diary = await core.writeDiary('s1', day)
  assert.match(diary.text, /记录了 1 段经历/)
  const reflected = await core.reflect('s1', day)
  assert.equal(reflected.selfStateVersion, 1)
  assert.equal(store.count('reflections'), 1)
  assert.equal(store.count('self_state_versions'), 1)

  core.addProspective({ id: 'p1', subjectId: 's1', content: 'remind', trigger: { kind: 'time' }, dueAt: now - 1 })
  assert.equal(core.checkProspective('s1', now).length, 1)
  const consolidated = await core.consolidate('s1')
  assert.equal(consolidated.promote.length, 1)
  assert.equal(store.listCandidates('s1', 'candidate').length, 0)

  const hits = core.recall('orchid', { sessionId: 'sess1', turnId: 't1' })
  assert.equal(hits.length, 1)
  assert.equal(store.count('recall_traces'), 1)
  store.close()
})

test('decayCandidates lowers confidence and marks old candidates decayed', async () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel)
  store.addCandidate({ id: 'old', subjectId: 's1', kind: 'fact', content: 'old', confidence: 1, createdAt: 0 })
  const decayed = core.decayCandidates('s1', { now: 60 * 24 * 3600 * 1000, halfLifeMs: 14 * 24 * 3600 * 1000 })
  assert.deepEqual(decayed, ['old'])
  assert.equal(store.listCandidates('s1', 'decayed').length, 1)
  store.close()
})

test('encodeEpisode replay is idempotent', async () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel)
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid' })
  const a = await core.encodeEpisode('e1')
  const b = await core.encodeEpisode('e1')
  assert.equal(a.candidateIds.length, 1)
  assert.equal(b.candidateIds.length, 1)
  assert.equal(store.listCandidates('s1').length, 1)
  store.close()
})

test('prospective item is surfaced once and becomes non-active', () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  store.addSubject('s1', 'test')
  store.addProspective({ id: 'p1', subjectId: 's1', content: '到期提醒', dueAt: 1000 })
  const due = core.checkProspective('s1', 1000)
  assert.equal(due.length, 1)
  assert.equal(core.markProspectiveSurfaced(due), 1)
  assert.equal(core.checkProspective('s1', 1000).length, 0)
  store.close()
})

test('prospective user_message trigger matches cue and rejects unknown trigger', () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  store.addSubject('s1', 'test')
  store.addProspective({ id: 'p1', subjectId: 's1', content: '提醒', trigger: { type: 'user_message', args: { contains: '晚上好' } } })
  assert.equal(core.checkProspective('s1', 1000, { cue: '晚上好呀' }).length, 1)
  assert.equal(core.checkProspective('s1', 1000, { cue: '早上好' }).length, 0)
  assert.throws(() => store.addProspective({ id: 'p2', subjectId: 's1', content: 'x', trigger: { type: 'llm_judgement' } }), /unsupported/)
  store.close()
})

test('interval prospective reschedules and event prospective matches by type', () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  store.addSubject('s1', 'test')
  store.addProspective({ id: 'p1', subjectId: 's1', content: 'interval', dueAt: 1000, trigger: { type: 'interval', args: { every: 2, unit: 'minute' } } })
  store.addProspective({ id: 'p2', subjectId: 's1', content: 'event', trigger: { type: 'event', args: { event_type: 'turn_end' } } })
  const due = core.checkProspective('s1', 1000)
  assert.equal(due.length, 1)
  core.markProspectiveSurfaced(due)
  assert.equal(store.listProspective('s1', 'active')[0].due_at, 121000)
  assert.equal(core.matchingEventProspectives('s1', 'turn_end').length, 1)
  assert.equal(core.matchingEventProspectives('s1', 'other').length, 0)
  store.close()
})

test('event prospective becomes due when event type triggers', () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel, { now: () => 2000 })
  store.addSubject('s1', 'test')
  store.addProspective({ id: 'p1', subjectId: 's1', content: 'event', trigger: { type: 'event', args: { event_type: 'turn_end' } } })
  assert.equal(core.triggerEventProspectives('s1', 'turn_end').length, 1)
  assert.equal(core.checkProspective('s1', 2000).length, 1)
  assert.equal(core.triggerEventProspectives('s1', 'other').length, 0)
  store.close()
})

test('open decision typed condition becomes review_due only when true', () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel, { now: () => 5000 })
  store.addSubject('s1', 'test')
  store.addOpenDecision({ id: 'd1', subjectId: 's1', question: 'wait', waitCondition: { type: 'user_message', args: { contains: '明天' } } })
  assert.equal(core.evaluateOpenDecisions('s1', { cue: '今天' })[0].conditionStatus, 'false')
  assert.equal(store.listOpenDecisions('s1')[0].status, 'open')
  assert.equal(core.evaluateOpenDecisions('s1', { cue: '明天再说' })[0].conditionStatus, 'true')
  assert.equal(store.listOpenDecisions('s1')[0].status, 'review_due')
  store.close()
})

test('consolidation filters candidates whose source episode is tombstoned', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'x', role: 'user', kind: 'user/message' })
  store.addCandidate({ id: 'c1', subjectId: 's1', kind: 'fact', content: 'x', sourceRef: 'e1' })
  store.addCandidate({ id: 'c2', subjectId: 's1', kind: 'fact', content: 'y', sourceRef: null })
  let seen = null
  const model = { async consolidate({ candidates }) { seen = candidates.map((c) => c.id); return { promote: seen, reject: [] } } }
  const core = new LifeCore(store, model)
  store.deleteEpisode('e1')
  const result = await core.consolidate('s1')
  assert.deepEqual(seen, ['c2'])
  assert.deepEqual(result.promote, ['c2'])
  store.close()
})

test('normalizeConfidence maps model words, numeric strings and clamps out-of-range values', () => {
  assert.equal(normalizeConfidence(0.42), 0.42)
  assert.equal(normalizeConfidence('high'), 0.9)
  assert.equal(normalizeConfidence(' Medium '), 0.6)
  assert.equal(normalizeConfidence('LOW'), 0.3)
  assert.equal(normalizeConfidence('0.75'), 0.75)
  assert.equal(normalizeConfidence(7), 1)
  assert.equal(normalizeConfidence(-2), 0)
  assert.equal(normalizeConfidence('9'), 1)
  assert.equal(normalizeConfidence('garbage'), 0)
  assert.equal(normalizeConfidence(''), 0)
  assert.equal(normalizeConfidence('   '), 0)
  assert.equal(normalizeConfidence(null), 0)
  assert.equal(normalizeConfidence(undefined), 0)
  assert.equal(normalizeConfidence(Number.NaN), 0)
  assert.equal(normalizeConfidence(Infinity), 0)
  assert.equal(normalizeConfidence({ level: 'high' }), 0)
  assert.equal(normalizeConfidence(true), 0)
})

test('addCandidate and updateCandidate normalize confidence before binding', () => {
  const store = new LifeStore(':memory:')
  store.addCandidate({ id: 'a', subjectId: 's1', kind: 'fact', content: 'a', confidence: 'high' })
  store.addCandidate({ id: 'b', subjectId: 's1', kind: 'fact', content: 'b', confidence: 'nonsense' })
  store.addCandidate({ id: 'c', subjectId: 's1', kind: 'fact', content: 'c', confidence: 7 })
  store.addCandidate({ id: 'd', subjectId: 's1', kind: 'fact', content: 'd' })
  const read = (id) => store.db.prepare('SELECT id, status, confidence, typeof(confidence) AS t FROM encoding_candidates WHERE id = ?').get(id)
  assert.equal(read('a').confidence, 0.9)
  assert.equal(read('a').t, 'real')
  assert.equal(read('b').confidence, 0)
  assert.equal(read('c').confidence, 1)
  assert.equal(read('d').confidence, 0)

  store.updateCandidate('a', { status: 'candidate', confidence: 'low' })
  assert.equal(read('a').confidence, 0.3)
  store.updateCandidate('a', { status: 'candidate', confidence: 'still-not-a-number' })
  assert.equal(read('a').confidence, 0)
  store.updateCandidate('a', { status: 'promoted' })
  const preserved = read('a')
  assert.equal(preserved.status, 'promoted')
  assert.equal(preserved.confidence, 0)
  assert.equal(preserved.t, 'real')
  store.close()
})

test('opening a legacy database backfills text and out-of-range confidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-confidence-'))
  const path = join(dir, 'life.db')
  try {
    let store = new LifeStore(path)
    store.addSubject('s1', 'test')
    const insert = store.db.prepare(`INSERT INTO encoding_candidates
      (id, subject_id, kind, content, source_ref, status, confidence, created_at, updated_at, payload_json)
      VALUES (?, 's1', 'fact', ?, NULL, 'candidate', ?, 0, 0, '{}')`)
    insert.run('legacy-high', 'x', 'high')
    insert.run('legacy-seven', 'y', 7)
    insert.run('legacy-negative', 'z', -3)
    insert.run('legacy-text-num', 'w', '0.75')
    store.close()

    store = new LifeStore(path)
    const rows = Object.fromEntries(store.db.prepare(
      'SELECT id, confidence, typeof(confidence) AS t FROM encoding_candidates').all().map((row) => [row.id, row]))
    assert.equal(rows['legacy-high'].confidence, 0.9)
    assert.equal(rows['legacy-seven'].confidence, 1)
    assert.equal(rows['legacy-negative'].confidence, 0)
    assert.equal(rows['legacy-text-num'].confidence, 0.75)
    for (const row of Object.values(rows)) assert.equal(row.t, 'real')
    const normalized = store.listAudit('s1', 100).filter((entry) => entry.event === 'candidate_confidence_normalized')
    assert.equal(normalized.length, 1)
    // '0.75' is already converted to REAL by SQLite affinity; the text word,
    // the out-of-range 7 and the negative -3 are the three rows that need fixing.
    assert.equal(JSON.parse(normalized[0].payload_json).updated, 3)
    assert.ok(store.db.prepare('SELECT 1 AS found FROM schema_migrations WHERE version = 3').get())

    store.close()
    store = new LifeStore(path)
    assert.equal(store.listAudit('s1', 100).filter((entry) => entry.event === 'candidate_confidence_normalized').length, 1)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decayCandidates handles legacy text confidence and converges on repeated passes', () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel, { now: () => 0 })
  store.addSubject('s1', 'test')
  // A row written by an older process after this store opened still carries raw text.
  store.db.prepare(`INSERT INTO encoding_candidates
    (id, subject_id, kind, content, source_ref, status, confidence, created_at, updated_at, payload_json)
    VALUES ('legacy', 's1', 'fact', 'legacy row', NULL, 'candidate', 'high', 0, 0, '{}')`).run()
  store.addCandidate({ id: 'normal', subjectId: 's1', kind: 'fact', content: 'normal', confidence: 0.9, createdAt: 0 })

  // 60 capture passes: previously each one threw NOT NULL and aborted the rest of the pass.
  for (let day = 1; day <= 60; day += 1) {
    assert.doesNotThrow(() => core.decayCandidates('s1', {
      now: day * 86_400_000, halfLifeMs: 14 * 86_400_000, threshold: 0.2,
    }))
  }
  const rows = store.db.prepare('SELECT id, status, confidence, typeof(confidence) AS t FROM encoding_candidates').all()
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.t, 'real', `${row.id} confidence must be a number`)
    assert.ok(row.confidence >= 0 && row.confidence <= 1, `${row.id} confidence must stay in [0, 1]`)
    assert.equal(row.status, 'decayed', `${row.id} must converge`)
  }
  assert.equal(store.listCandidates('s1', 'candidate').length, 0)
  assert.equal(store.listAudit('s1', 100).filter((entry) => entry.event === 'candidate_decay_failed').length, 0)
  store.close()
})

test('consolidate failure is recorded as a durable retry and does not block decay', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.addCandidate({ id: 'c1', subjectId: 's1', kind: 'fact', content: 'one', confidence: 'high', createdAt: 0 })
  store.addCandidate({ id: 'c2', subjectId: 's1', kind: 'fact', content: 'two', confidence: 0.9, createdAt: 0 })
  let failing = true
  const model = {
    async consolidate({ candidates }) {
      if (failing) throw new Error('model unavailable')
      return { promote: [...candidates.map((candidate) => candidate.id), 'ghost-id'], reject: ['ghost-reject'] }
    },
  }
  const core = new LifeCore(store, model, { now: () => 0 })

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await core.consolidate('s1')
    assert.equal(result.error, 'model unavailable')
    assert.equal(result.retryPending, true)
    assert.equal(result.attempts, attempt)
    assert.deepEqual(result.promote, [])
  }
  const pending = store.listConsolidationRetries('s1', 'pending')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].attempts, 3)
  assert.match(pending[0].last_error, /model unavailable/)
  assert.equal(store.listAudit('s1', 100).filter((entry) => entry.event === 'consolidate_failed').length, 3)

  // Decay still runs in the same capture pass even though consolidation failed.
  const decayed = core.decayCandidates('s1', { now: 60 * 24 * 3600 * 1000 })
  assert.deepEqual(decayed.sort(), ['c1', 'c2'])
  assert.equal(store.listCandidates('s1', 'candidate').length, 0)

  // A later retry promotes newly accumulated candidates, ignores unknown ids, and resolves the todo.
  store.addCandidate({ id: 'c3', subjectId: 's1', kind: 'fact', content: 'three', confidence: 0.8, createdAt: 0 })
  failing = false
  const retried = await core.consolidate('s1')
  assert.equal(retried.error, null)
  assert.equal(retried.retryPending, false)
  assert.deepEqual(retried.promote, ['c3'])
  assert.deepEqual(retried.reject, [])
  assert.equal(store.listConsolidationRetries('s1', 'pending').length, 0)
  assert.equal(store.listConsolidationRetries('s1', 'resolved').length, 1)
  assert.ok(store.listAudit('s1', 100).some((entry) => entry.event === 'consolidate_retry_resolved'))
  store.close()
})
