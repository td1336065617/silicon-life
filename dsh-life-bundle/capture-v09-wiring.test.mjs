/**
 * v0.9 batch 6 — capture wiring + NFR-17 bounded growth.
 *   - 8-row switch matrix (owner file > env > 0; heartbeat derived);
 *   - notice gate: unread notice -> skipped_notice, 0 rows; after notice+enable
 *     the five processes each write a receipt; stop-write freezes existing
 *     rows; switches are re-read on every gate (hot, no restart);
 *   - pruneRetention really prunes the v0.9 tables (TTL + caps, oldest first,
 *     at most maxDeletePerRun, newest row never deleted, canonical untouched).
 * Temp databases only; nothing touches ~/.dsh/life.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import {
  PROCESS_NAMES, createProcessTick, markProcessesNoticeSeen, readProcessSwitches, writeProcessSwitches,
} from '../life-core/process-runner.mjs'
import {
  DEFAULT_RETENTION_LIMITS, pruneRetention, resolveRetentionLimits,
} from './capture.js'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const HOUR = 3_600_000
const DAY = 24 * HOUR

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-v09-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function fakeLease() {
  return {
    held: true,
    epoch: 1,
    assertHeld() {},
    commit(key, fn) { return { ok: true, duplicate: false, result: fn(), commitKey: key } },
  }
}

function tickHandlers() {
  const handlers = {}
  for (const name of PROCESS_NAMES) {
    handlers[name] = {
      name,
      ops: ['noop'],
      plan(input) {
        const items = input.items ?? []
        return {
          ops: items.map((item) => ({ op: 'noop', item_key: item.item_key, evidence_refs: ['episode:e1'] })),
          cursorAfter: input.cursor,
          receipt: { processed: items.length },
          inputCount: items.length,
        }
      },
      apply() {},
    }
  }
  return handlers
}

test('switch matrix (8 groups): owner file > env > 0, heartbeat = processes ∧ (file ?? env ?? false), writeback independent', (t) => {
  const envOn = { LIFE_PROCESSES_ENABLED: '1', LIFE_HEARTBEAT_ENABLED: '1', LIFE_USED_WRITEBACK_ENABLED: '1' }
  const rows = [
    // [file patch, env, expected {processes,heartbeat,usedWriteback}]
    [null, {}, { processes: false, heartbeat: false, usedWriteback: false }],
    [null, envOn, { processes: true, heartbeat: true, usedWriteback: true }],
    // v0.9 audit fix: all three switches default to 0; env processes=1 alone
    // no longer turns heartbeat on (only an owner enable writes heartbeat=true).
    [null, { LIFE_PROCESSES_ENABLED: '1' }, { processes: true, heartbeat: false, usedWriteback: false }],
    [null, { LIFE_PROCESSES_ENABLED: '1', LIFE_HEARTBEAT_ENABLED: '0' }, { processes: true, heartbeat: false, usedWriteback: false }],
    [{ processes: false }, envOn, { processes: false, heartbeat: false, usedWriteback: true }],
    [{ processes: true }, {}, { processes: true, heartbeat: true, usedWriteback: false }],
    [{ processes: true, heartbeat: false }, {}, { processes: true, heartbeat: false, usedWriteback: false }],
    [{ processes: true, usedWriteback: true }, { LIFE_PROCESSES_ENABLED: '0', LIFE_USED_WRITEBACK_ENABLED: '0' }, { processes: true, heartbeat: true, usedWriteback: true }],
  ]
  assert.equal(rows.length, 8)
  for (let index = 0; index < rows.length; index += 1) {
    const dir = mkdtempSync(join(tmpdir(), `life-matrix-${index}-`))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const [patch, env, expected] = rows[index]
    if (patch) writeProcessSwitches(dir, patch, { now: NOW })
    const resolved = readProcessSwitches({ root: dir, env })
    assert.equal(resolved.processes, expected.processes, `row ${index} processes`)
    assert.equal(resolved.heartbeat, expected.heartbeat, `row ${index} heartbeat`)
    assert.equal(resolved.usedWriteback, expected.usedWriteback, `row ${index} usedWriteback`)
    assert.equal(resolved.corrupt, false)
  }
  // Defaults are frozen at 0 (release default) and the v0.9 limits are part of
  // the same single source used by pruneRetention.
  assert.equal(DEFAULT_RETENTION_LIMITS.affect_markers, 2000)
  assert.equal(DEFAULT_RETENTION_LIMITS.process_runs, 2000)
  assert.equal(DEFAULT_RETENTION_LIMITS.process_queue, 500)
  assert.equal(DEFAULT_RETENTION_LIMITS.relationship_evidence, 200)
  assert.equal(DEFAULT_RETENTION_LIMITS.habit_patterns, 200)
  assert.equal(DEFAULT_RETENTION_LIMITS.affect_markers_days, 30)
  assert.equal(DEFAULT_RETENTION_LIMITS.process_runs_days, 90)
  const envLimits = resolveRetentionLimits({}, { LIFE_RETENTION_AFFECT_MARKERS: '123', LIFE_RETENTION_PROCESS_QUEUE: '45' })
  assert.equal(envLimits.affect_markers, 123)
  assert.equal(envLimits.process_queue, 45)
  assert.equal(envLimits.affect_markers_days, 30)
})

test('v0.9 fix: NFR-17 TTL never deletes the newest row — 3 rows all older than 30 days with a cap of 10 deletes 2 and keeps the newest', (t) => {
  const { store } = setup(t)
  for (let i = 0; i < 3; i += 1) {
    store.addAffectMarker({
      id: `expired:${i}`, subjectId: 'default', kind: 'warmth', intensity: 0.4,
      causeSummary: '测试', evidenceRefs: ['e1'],
      createdAt: NOW - 40 * DAY + i, expiresAt: NOW + DAY,
    })
  }
  const result = pruneRetention(store, {
    limits: { affect_markers: 10, affect_markers_days: 30 },
    maxDeletePerRun: 100,
    now: NOW,
  })
  assert.equal(result.deleted.affect_markers, 2, 'all 3 are expired but the newest survives')
  assert.deepEqual(
    store.db.prepare('SELECT id FROM affect_markers ORDER BY created_at').all().map((row) => row.id),
    ['expired:2'],
    'the newest row is protected even when every row is past the TTL',
  )
})

test('notice gate: unread notice -> skipped_notice with 0 rows; after notice+enable all five processes write one receipt; stop-write leaves rows frozen; hot re-read', async (t) => {
  const { dir, store } = setup(t)
  const seedQueue = (round = 'a') => {
    for (const name of PROCESS_NAMES) {
      store.enqueueProcessItem({
        process: name, subjectId: 'default', itemKey: `k:${round}:${name}`, payload: {}, dueAt: NOW - 1000, now: NOW - 1000,
      })
    }
  }
  const tick = createProcessTick({
    store, root: dir, env: {}, clock: () => clockNow, subjectId: 'default', handlers: tickHandlers(),
    log: () => {},
    runLeased: async (label, fn) => ({ ok: true, value: fn(fakeLease()) }),
  })
  let clockNow = NOW
  const runCounts = () => ({
    runs: store.count('process_runs'),
    queue: store.count('process_queue'),
    pending: store.db.prepare("SELECT COUNT(*) AS n FROM process_queue WHERE status = 'pending'").get().n,
    state: store.count('process_state'),
  })

  // Switches on (file), notice never acknowledged: all five skip, 0 runs.
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  seedQueue()
  const beforeNotice = await tick({ trigger: 'timer' })
  assert.equal(beforeNotice.ran, false)
  assert.deepEqual(beforeNotice.results.map((item) => item.skipped), PROCESS_NAMES.map(() => 'skipped_notice'))
  assert.deepEqual(runCounts(), { runs: 0, queue: 5, pending: 5, state: 0 })

  // Acknowledge the notice: the same tick (hot read, no restart) runs all five
  // and each writes exactly one receipt.
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  const first = await tick({ trigger: 'timer' })
  assert.equal(first.ran, true)
  assert.equal(first.results.length, 5)
  for (const name of PROCESS_NAMES) {
    const row = store.db.prepare('SELECT * FROM process_runs WHERE process = ?').get(name)
    assert.ok(row, `${name} wrote a receipt`)
    assert.equal(row.status, 'succeeded')
    assert.equal(JSON.parse(row.output_json ?? '{}').processed ?? 1, 1)
  }
  assert.deepEqual(runCounts(), { runs: 5, queue: 5, pending: 0, state: 5 })
  assert.ok(store.db.prepare("SELECT * FROM audit_log WHERE event = 'processes_notice_seen'").get(), 'notice written to audit')

  // Stop writing: the owner file flips off; the next tick writes 0 new rows and
  // the existing five receipts stay untouched.
  const frozen = store.db.prepare('SELECT id, status, output_count FROM process_runs ORDER BY id').all()
  writeProcessSwitches(dir, { processes: false }, { now: NOW })
  seedQueue('b')
  const stopped = await tick({ trigger: 'timer' })
  assert.equal(stopped.ran, false)
  assert.deepEqual(stopped.results.map((item) => item.skipped), PROCESS_NAMES.map(() => 'skipped_disabled'))
  assert.deepEqual(store.db.prepare('SELECT id, status, output_count FROM process_runs ORDER BY id').all(), frozen)
  assert.equal(store.count('process_runs'), 5)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM process_queue WHERE status = 'pending'").get().n, 5)

  // Re-enabling is equally immediate.
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  clockNow = NOW + 5 * 60 * 1000
  const resumed = await tick({ trigger: 'timer' })
  assert.equal(resumed.ran, true)
  assert.equal(store.count('process_runs'), 10)
})

test('NFR-17 pruneRetention prunes v0.9 tables: TTL (30d/90d) and caps, oldest first, newest kept, per-pass bound, canonical untouched', (t) => {
  const { store } = setup(t)
  // Canonical rows that automatic retention must never touch.
  store.appendEpisode({ id: 'e1', subjectId: 'default', content: '一段经历', createdAt: NOW - 200 * DAY })
  store.addDiary({ id: 'd1', subjectId: 'default', day: '2026-01-01', text: '日记', sourceRefs: ['e1'], createdAt: NOW - 200 * DAY })
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at)
    VALUES ('rel:1', 'default', 'alice', '旧印象', '[]', ?)`).run(NOW - 200 * DAY)

  // affect_markers: 3 older than 30 days + 2 fresh -> TTL removes the old 3.
  for (let i = 0; i < 5; i += 1) {
    store.addAffectMarker({
      id: `aff:${i}`, subjectId: 'default', kind: 'warmth', intensity: 0.4,
      causeSummary: '测试', evidenceRefs: ['e1'], createdAt: i < 3 ? NOW - 31 * DAY + i : NOW - HOUR + i,
      expiresAt: NOW + DAY,
    })
  }
  // process_runs: 3 older than 90 days + 2 fresh -> TTL removes the old 3.
  for (let i = 0; i < 5; i += 1) {
    store.db.prepare(`INSERT INTO process_runs (id, run_key, process, subject_id, trigger, status, started_at, input_count, output_count)
      VALUES (?, ?, 'sentiment', 'default', 'timer', 'succeeded', ?, 0, 0)`)
      .run(`pr:${i}`, `rk:${i}`, i < 3 ? NOW - 91 * DAY + i : NOW - HOUR + i)
  }
  // relationship_evidence: 6 for rel:1, 3 for rel:2; per-relationship cap 4.
  for (let i = 0; i < 6; i += 1) {
    store.addRelationshipEvidence({
      id: `re1:${i}`, subjectId: 'default', relationshipId: 'rel:1', evidenceKind: 'episode_mention',
      evidenceRef: `episode:e${i}#h`, sourceKey: `episode:e${i}`, polarity: 'support',
      observedAt: NOW - 1000 + i, createdAt: NOW - 1000 + i,
    })
  }
  for (let i = 0; i < 3; i += 1) {
    store.addRelationshipEvidence({
      id: `re2:${i}`, subjectId: 'default', relationshipId: 'rel:2', evidenceKind: 'episode_mention',
      evidenceRef: `episode:f${i}#h`, sourceKey: `episode:f${i}`, polarity: 'support',
      observedAt: NOW - 1000 + i, createdAt: NOW - 1000 + i,
    })
  }
  // habit_patterns: 6 for s1 + 2 for s2; per-subject cap 3.
  store.addSubject('s2', 'test')
  for (let i = 0; i < 6; i += 1) {
    store.addHabitPattern({ id: `h1:${i}`, subjectId: 'default', cue: `c${i}`, action: 'a', createdAt: NOW - 1000 + i })
  }
  for (let i = 0; i < 2; i += 1) {
    store.addHabitPattern({ id: `h2:${i}`, subjectId: 's2', cue: `c${i}`, action: 'a', createdAt: NOW - 1000 + i })
  }
  // process_queue / wake_events: cap 3 each.
  for (let i = 0; i < 5; i += 1) {
    store.enqueueProcessItem({
      process: 'sentiment', subjectId: 'default', itemKey: `q:${i}`, payload: {}, dueAt: NOW - 1000 + i, now: NOW - 1000 + i,
    })
    store.db.prepare('INSERT INTO wake_events (id, subject_id, source, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`we:${i}`, 'default', 'test', '{}', NOW - 1000 + i)
  }

  const result = pruneRetention(store, {
    limits: {
      affect_markers: 10, affect_markers_days: 30,
      process_runs: 10, process_runs_days: 90,
      relationship_evidence: 4, habit_patterns: 3,
      process_queue: 3, wake_events: 3, wake_scheduler_runs: 3,
      encoding_candidates: 1000, recall_traces: 1000, state_versions: 1000,
    },
    maxDeletePerRun: 100,
    now: NOW,
  })
  assert.equal(result.deleted.affect_markers, 3, 'affect markers older than 30 days are deleted')
  assert.deepEqual(store.db.prepare('SELECT id FROM affect_markers ORDER BY created_at').all().map((row) => row.id).sort(), ['aff:3', 'aff:4'])
  assert.equal(result.deleted.process_runs, 3, 'process runs older than 90 days are deleted')
  assert.deepEqual(store.db.prepare('SELECT id FROM process_runs ORDER BY started_at').all().map((row) => row.id).sort(), ['pr:3', 'pr:4'])
  assert.equal(result.deleted.relationship_evidence, 2, 'per-relationship cap keeps the newest 4')
  assert.deepEqual(store.db.prepare("SELECT id FROM relationship_evidence WHERE relationship_id = 'rel:1' ORDER BY created_at").all().map((row) => row.id), ['re1:2', 're1:3', 're1:4', 're1:5'])
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM relationship_evidence WHERE relationship_id = 'rel:2'").get().n, 3, 'under-cap groups untouched')
  assert.equal(result.deleted.habit_patterns, 3, 'per-subject cap keeps the newest 3')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM habit_patterns WHERE subject_id = 'default'").get().n, 3)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM habit_patterns WHERE subject_id = 's2'").get().n, 2)
  assert.equal(result.deleted.process_queue, 2)
  assert.equal(result.deleted.wake_events, 2)
  assert.deepEqual(store.db.prepare('SELECT item_key FROM process_queue ORDER BY created_at').all().map((row) => row.item_key), ['q:2', 'q:3', 'q:4'])
  assert.deepEqual(store.db.prepare('SELECT id FROM wake_events ORDER BY created_at').all().map((row) => row.id), ['we:2', 'we:3', 'we:4'])

  // Canonical data is never auto-cleaned.
  assert.equal(store.count('episodes'), 1)
  assert.equal(store.count('diary_entries'), 1)
  assert.equal(store.count('relationships'), 1)
  // Receipt is returned.
  assert.equal(result.receipt.schema, 'life.retention.receipt.v1')
  assert.equal(result.receipt.totalDeleted, result.totalDeleted)

  // Cap + per-pass bound + "newest row is never deleted": 4 fresh markers,
  // limit 1, maxDeletePerRun 1 -> one row per pass, newest survives.
  const { store: store2 } = setup(t)
  for (let i = 0; i < 4; i += 1) {
    store2.addAffectMarker({
      id: `cap:${i}`, subjectId: 'default', kind: 'warmth', intensity: 0.4,
      causeSummary: '测试', evidenceRefs: ['e1'], createdAt: NOW - 100 + i, expiresAt: NOW + DAY,
    })
  }
  const pass1 = pruneRetention(store2, { limits: { affect_markers: 1, affect_markers_days: 30 }, maxDeletePerRun: 1, now: NOW })
  assert.equal(pass1.deleted.affect_markers, 1)
  assert.equal(store2.count('affect_markers'), 3)
  assert.deepEqual(store2.db.prepare('SELECT id FROM affect_markers ORDER BY created_at').all().map((row) => row.id), ['cap:1', 'cap:2', 'cap:3'])
  const pass2 = pruneRetention(store2, { limits: { affect_markers: 1, affect_markers_days: 30 }, maxDeletePerRun: 100, now: NOW })
  assert.equal(pass2.deleted.affect_markers, 2)
  assert.deepEqual(store2.db.prepare('SELECT id FROM affect_markers ORDER BY created_at').all().map((row) => row.id), ['cap:3'], 'the newest row is never deleted')
})
