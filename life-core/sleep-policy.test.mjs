/**
 * v0.8 batch 4 — FR-21 scheduling policy: defaults, local day/minute-of-day
 * (1410, never 30), idle/notice/budget gates, unique run_key, state cache and
 * the core hard gates.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  DEFAULT_SLEEP_POLICY, CORE_SCORE_WEIGHTS, localDay, localMinuteOfDay, minuteOfDay, runKeyFor,
  resolveSleepPolicy, readSleepState, writeSleepState, sleepStatePath,
  readSleepNoticeSeen, markSleepNoticeSeen, shouldRunSleep,
  coreScore, passesCoreGate,
} from './sleep.mjs'
import { ModelBudget } from './budget.mjs'

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-sleep-policy-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

const at = (y, m, d, h, min) => new Date(y, m - 1, d, h, min, 0).getTime()
const activeLifecycle = { state: 'active', epoch: 3 }
const NIGHT = at(2026, 12, 25, 23, 30)
const EARLY = at(2026, 12, 26, 0, 30)

test('DEFAULT_SLEEP_POLICY matches FR-21 (1410, 15min, 120/40/2/6, 0.2, 0.35, 2/2, 0.92)', () => {
  assert.equal(DEFAULT_SLEEP_POLICY.enabled, true)
  assert.equal(DEFAULT_SLEEP_POLICY.quietMinuteOfDay, 1410)
  assert.equal(DEFAULT_SLEEP_POLICY.idleMinMs, 15 * 60 * 1000)
  assert.equal(DEFAULT_SLEEP_POLICY.maxRunsPerDay, 1)
  assert.equal(DEFAULT_SLEEP_POLICY.maxCandidatesPerRun, 120)
  assert.equal(DEFAULT_SLEEP_POLICY.maxEntriesPerRun, 40)
  assert.equal(DEFAULT_SLEEP_POLICY.maxModelCallsPerRun, 2)
  assert.equal(DEFAULT_SLEEP_POLICY.maxSleepCallsPerDay, 6)
  assert.equal(DEFAULT_SLEEP_POLICY.maxPriorEntryLossFraction, 0.2)
  assert.equal(DEFAULT_SLEEP_POLICY.minScore, 0.35)
  assert.equal(DEFAULT_SLEEP_POLICY.minRecallCount, 2)
  assert.equal(DEFAULT_SLEEP_POLICY.minUniqueQueryCount, 2)
  assert.equal(DEFAULT_SLEEP_POLICY.mergeCosineThreshold, 0.92)
  assert.equal(DEFAULT_SLEEP_POLICY.requireNotice, true)
  assert.equal(DEFAULT_SLEEP_POLICY.preimageTtlDays, 30)
})

test('localDay / localMinuteOfDay: 23:30 is 1410, 00:30 is 30 (never the other way around)', () => {
  assert.equal(localMinuteOfDay(NIGHT), 1410)
  assert.equal(localMinuteOfDay(EARLY), 30)
  assert.equal(minuteOfDay(NIGHT), 1410)
  assert.equal(localDay(NIGHT), '2026-12-25')
  assert.equal(localDay(EARLY), '2026-12-26')
  assert.equal(runKeyFor('default', NIGHT), 'default:2026-12-25:nightly')
})

test('shouldRunSleep: 00:30 does not trigger; 23:30 with idle/active/notice triggers', () => {
  const base = {
    state: { lastSuccessDay: '2026-12-24' }, policy: DEFAULT_SLEEP_POLICY,
    lifecycle: activeLifecycle, noticeSeen: true, idleMs: 20 * 60 * 1000, trigger: 'timer', subjectId: 'default',
  }
  const early = shouldRunSleep({ ...base, now: EARLY })
  assert.equal(early.run, false)
  assert.equal(early.reason, 'before_window')
  const night = shouldRunSleep({ ...base, now: NIGHT })
  assert.equal(night.run, true)
  assert.equal(night.runKey, 'default:2026-12-25:nightly')
  assert.equal(night.catchUp, true)
})

test('shouldRunSleep reasons: disabled / not_active / already_ran / not_idle / notice_required / budget_skip', () => {
  const base = {
    now: NIGHT, state: { lastSuccessDay: '2026-12-24' }, policy: DEFAULT_SLEEP_POLICY,
    lifecycle: activeLifecycle, noticeSeen: true, idleMs: 20 * 60 * 1000, subjectId: 'default',
  }
  assert.deepEqual(shouldRunSleep({ ...base, policy: { ...DEFAULT_SLEEP_POLICY, enabled: false } }), { run: false, reason: 'disabled' })
  assert.equal(shouldRunSleep({ ...base, policy: { ...DEFAULT_SLEEP_POLICY, maxRunsPerDay: 0 } }).reason, 'disabled')
  assert.equal(shouldRunSleep({ ...base, lifecycle: { state: 'paused', epoch: 1 } }).reason, 'not_active')
  assert.equal(shouldRunSleep({ ...base, lifecycle: null }).reason, 'not_active')
  assert.equal(shouldRunSleep({ ...base, state: { lastSuccessDay: '2026-12-25' } }).reason, 'already_ran')
  assert.equal(shouldRunSleep({ ...base, state: { corrupt: true } }).reason, 'already_ran')
  assert.equal(shouldRunSleep({ ...base, idleMs: 60 * 1000 }).reason, 'not_idle')
  assert.equal(shouldRunSleep({ ...base, noticeSeen: false }).reason, 'notice_required')
  const budget = new ModelBudget({ root: null, limits: { maxSleepCallsPerDay: 0 } })
  const skipped = shouldRunSleep({ ...base, budget })
  assert.equal(skipped.run, false)
  assert.equal(skipped.reason, 'budget_skip')
})

test('manual trigger=owner bypasses idle but not notice / disabled / lifecycle / daily run key', () => {
  const base = {
    now: NIGHT, state: { lastSuccessDay: '2026-12-24' }, policy: DEFAULT_SLEEP_POLICY,
    lifecycle: activeLifecycle, noticeSeen: true, idleMs: 0, trigger: 'owner', subjectId: 'default',
  }
  assert.equal(shouldRunSleep(base).run, true)
  assert.equal(shouldRunSleep({ ...base, noticeSeen: false }).reason, 'notice_required')
  assert.equal(shouldRunSleep({ ...base, state: { lastSuccessDay: '2026-12-25' } }).reason, 'already_ran')
})

test('resolveSleepPolicy: options > env > defaults; capture can default off', () => {
  const env = {
    LIFE_SLEEP_ENABLED: '0', LIFE_SLEEP_QUIET_MINUTE_OF_DAY: '1380', LIFE_SLEEP_IDLE_MS: '60000',
    LIFE_SLEEP_MAX_PRIOR_LOSS: '0.1', LIFE_SLEEP_REQUIRE_NOTICE: '0',
  }
  const fromEnv = resolveSleepPolicy({}, env)
  assert.equal(fromEnv.enabled, false)
  assert.equal(fromEnv.quietMinuteOfDay, 1380)
  assert.equal(fromEnv.idleMinMs, 60000)
  assert.equal(fromEnv.maxPriorEntryLossFraction, 0.1)
  assert.equal(fromEnv.requireNotice, false)
  assert.equal(fromEnv.maxCandidatesPerRun, 120)
  assert.equal(fromEnv.maxSleepCallsPerDay, 6)
  const fromOptions = resolveSleepPolicy({ enabled: true, quietMinuteOfDay: 1200 }, env)
  assert.equal(fromOptions.enabled, true)
  assert.equal(fromOptions.quietMinuteOfDay, 1200)
  // defaultEnabled=false keeps batch-4 capture off when neither option nor env names it
  assert.equal(resolveSleepPolicy({ defaultEnabled: false }, {}).enabled, false)
  assert.equal(resolveSleepPolicy({}, {}).enabled, true)
})

test('state cache: atomic 0600 write, corrupt state counts as already ran, notice cached', () => withDir((dir) => {
  const state = writeSleepState(dir, { lastSuccessDay: '2026-12-25', lastRunId: 'sleep:1', cursor: { candidates: { created_at: 5, id: 'c5' } } }, { now: 1000 })
  assert.equal(state.version, 1)
  const mode = statSync(sleepStatePath(dir)).mode & 0o777
  assert.equal(mode, 0o600)
  const read = readSleepState(dir)
  assert.equal(read.corrupt, false)
  assert.equal(read.state.lastSuccessDay, '2026-12-25')
  assert.deepEqual(read.state.cursor, { candidates: { created_at: 5, id: 'c5' } })
  // corrupt file -> corrupt flag and scheduling says already_ran
  writeFileSync(sleepStatePath(dir), '{not json', 'utf8')
  const corrupt = readSleepState(dir)
  assert.equal(corrupt.corrupt, true)
  assert.equal(shouldRunSleep({
    now: NIGHT, state: corrupt, policy: DEFAULT_SLEEP_POLICY,
    lifecycle: activeLifecycle, noticeSeen: true, idleMs: Infinity,
  }).reason, 'already_ran')
}))

test('notice gate: unread notice -> skipped_notice; audit event is authoritative; state mirrors it', () => withDir((dir) => {
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    assert.equal(readSleepNoticeSeen(store, 'default', { root: dir }).seen, false)
    const decision = shouldRunSleep({
      now: NIGHT, state: null, policy: DEFAULT_SLEEP_POLICY, lifecycle: store.getLifecycle('default'),
      noticeSeen: readSleepNoticeSeen(store, 'default', { root: dir }).seen, idleMs: Infinity,
    })
    assert.equal(decision.reason, 'notice_required')
    const marked = markSleepNoticeSeen(store, 'default', { now: 5000, root: dir })
    assert.equal(marked.seen, true)
    assert.equal(marked.recorded, true)
    assert.equal(readSleepNoticeSeen(store, 'default').seen, true)
    assert.equal(readSleepState(dir).state.noticeSeenAt, 5000)
    // a second acknowledgement is a no-op (one audit row)
    const again = markSleepNoticeSeen(store, 'default', { now: 9000, root: dir })
    assert.equal(again.recorded, false)
    assert.equal(again.noticeSeenAt, 5000)
    const rows = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'quiet_organize_notice_seen'").get().n
    assert.equal(rows, 1)
  } finally { store.close() }
}))

test('run_key is UNIQUE: a second insert for the same day is refused (concurrency mutex)', () => {
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const base = {
      subject_id: 'default', epoch: 1, run_key: 'default:2026-12-25:nightly', status: 'running',
      started_at: 1000, window_start: 0, window_end: 1000,
    }
    const first = store.insertSleepRunIfAbsent({ ...base, run_id: 'sleep:a' })
    assert.equal(first.inserted, true)
    const second = store.insertSleepRunIfAbsent({ ...base, run_id: 'sleep:b' })
    assert.equal(second.inserted, false)
    assert.equal(second.row.run_id, 'sleep:a')
    assert.equal(store.count('sleep_runs'), 1)
  } finally { store.close() }
})

test('core score weights sum to 1 and single hard-gate failure never upgrades', () => {
  const weights = Object.values(CORE_SCORE_WEIGHTS)
  assert.equal(Math.round(weights.reduce((sum, value) => sum + value, 0) * 1000) / 1000, 1)
  assert.deepEqual(CORE_SCORE_WEIGHTS, {
    relevance: 0.30, frequency: 0.24, queryDiversity: 0.15, recency: 0.15, consolidation: 0.10, richness: 0.06,
  })
  const now = NIGHT
  const entry = {
    id: 'm1', content: '一条很长的内容'.repeat(8), confidence: 0.95, recall_count: 1, unique_query_count: 1,
    created_at: now - 1000, evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }]),
  }
  const score = coreScore(entry, { now })
  assert.ok(score.score > 0.5)
  const recallFail = passesCoreGate(entry, { policy: DEFAULT_SLEEP_POLICY, now })
  assert.equal(recallFail.gates.score, true)
  assert.equal(recallFail.gates.recallCount, false)
  assert.equal(recallFail.pass, false)
  const uniqueFail = passesCoreGate({ ...entry, recall_count: 2, unique_query_count: 1 }, { policy: DEFAULT_SLEEP_POLICY, now })
  assert.equal(uniqueFail.pass, false)
  const pass = passesCoreGate({ ...entry, recall_count: 2, unique_query_count: 2 }, { policy: DEFAULT_SLEEP_POLICY, now })
  assert.equal(pass.pass, true)
  // score gate is separate: low confidence/richness fails score even with counts
  const lowScore = passesCoreGate({
    ...entry, confidence: 0, content: 'x', created_at: now - 400 * 24 * 3600 * 1000,
    evidence_refs_json: '[]', recall_count: 2, unique_query_count: 2,
  }, { policy: DEFAULT_SLEEP_POLICY, now })
  assert.equal(lowScore.gates.score, false)
  assert.equal(lowScore.pass, false)
})

test('state cache never overrides the DB: lastSuccessDay is only a cache skip', () => withDir((dir) => {
  // state says today ran -> skip even though no run row exists
  writeSleepState(dir, { lastSuccessDay: '2026-12-25' })
  assert.equal(shouldRunSleep({
    now: NIGHT, state: readSleepState(dir).state, policy: DEFAULT_SLEEP_POLICY,
    lifecycle: activeLifecycle, noticeSeen: true, idleMs: Infinity,
  }).reason, 'already_ran')
  // state says yesterday -> the DB run_key still guards duplicates inside a sweep
  writeSleepState(dir, { lastSuccessDay: '2026-12-24' })
  assert.equal(shouldRunSleep({
    now: NIGHT, state: readSleepState(dir).state, policy: DEFAULT_SLEEP_POLICY,
    lifecycle: activeLifecycle, noticeSeen: true, idleMs: Infinity,
  }).run, true)
  assert.ok(readFileSync(sleepStatePath(dir), 'utf8').includes('2026-12-24'))
}))
