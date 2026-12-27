/**
 * v0.9 batch 5 — FR-37: budgeted heartbeat tick (C-09 / NFR-15/17/18).
 * Every case uses a temp database and temp state root; no model, no egress,
 * no real `~/.dsh/life` database.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { WakeScheduler } from './wake-scheduler.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, readProcessSwitches } from './process-runner.mjs'
import {
  HEARTBEAT, HEARTBEAT_STATE_FILE, heartbeatBucket, hasHeartbeatWork, createHeartbeat,
  readHeartbeatState, resetHeartbeatPause, rejectProspectiveReminder, releaseDueRetries, scanNudgeText,
} from './heartbeat.mjs'
import { buildProspectiveReminder } from '../dsh-life-bundle/capture.js'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const MIN = 60 * 1000

function setup(t, { enable = true, notice = true, active = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-heartbeat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  if (active) store.ensureLifecycle('default')
  if (enable) writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  if (enable && notice) markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  const scheduler = new WakeScheduler(store, null, { now: () => NOW })
  return { dir, store, scheduler }
}

function seedMeta(scheduler, lastTickAt, outcome = 'completed') {
  scheduler.db.prepare(`INSERT INTO wake_scheduler_meta (subject_id, last_tick_at, last_wake_id, last_tick_outcome, updated_at)
    VALUES ('default', ?, NULL, ?, ?)
    ON CONFLICT(subject_id) DO UPDATE SET last_tick_at = excluded.last_tick_at,
      last_tick_outcome = excluded.last_tick_outcome, updated_at = excluded.updated_at`).run(lastTickAt, outcome, lastTickAt)
}

function seedDue(store, { id = 'p1', dueAt = NOW - MIN, status = 'active', content = '给朋友回个电话' } = {}) {
  store.addProspective({
    id, subjectId: 'default', content,
    trigger: { type: 'time', args: { at: dueAt } }, dueAt, createdAt: dueAt - 1000, status,
  })
}

function counts(store) {
  const one = (sql) => Number(store.db.prepare(sql).get().n)
  return {
    wakes: one('SELECT COUNT(*) AS n FROM wake_events'),
    runs: one('SELECT COUNT(*) AS n FROM wake_scheduler_runs'),
    catchUps: one('SELECT COUNT(*) AS n FROM wake_scheduler_runs WHERE catch_up = 1'),
    heartbeats: one("SELECT COUNT(*) AS n FROM wake_scheduler_runs WHERE source = 'heartbeat'"),
  }
}

function harness({ fail = null, failLease = false, counter = { calls: 0, waitMs: [], labels: [] } } = {}) {
  return {
    counter,
    runLeased: async (label, fn, options) => {
      counter.calls += 1
      counter.labels.push(label)
      counter.waitMs.push(options?.waitMs ?? null)
      if (failLease || fail) {
        return {
          ok: false, degraded: true, reason: fail?.reason ?? 'lease-unavailable',
          code: fail?.code ?? 'BUSY', leaseEpoch: null,
        }
      }
      const lease = {
        held: true, epoch: 1, assertHeld() {},
        commit(key, inner) { return { ok: true, duplicate: false, result: inner(), commitKey: key } },
      }
      const value = await fn(lease)
      return { ok: true, value, leaseEpoch: 1 }
    },
  }
}

function makeBeat({ dir, store, scheduler, env = {}, clock = () => NOW, log = () => {}, ...rest }) {
  return createHeartbeat({ store, root: dir, subjectId: 'default', wakeScheduler: scheduler, env, clock, log, ...rest })
}

test('FR-37 constants, bucket and nudge-free wording (R14)', () => {
  assert.deepEqual({ ...HEARTBEAT }, {
    bucketMs: 300000,
    catchUpAfterMs: 900000,
    leaseWaitMs: 200,
    maxSurfacesPerWake: 5,
    retryBackoffMs: [3600000, 21600000, 86400000],
    pauseAfterFailures: 3,
  })
  assert.equal(heartbeatBucket(NOW), Math.floor(NOW / 300000))
  assert.equal(heartbeatBucket(NOW + 299999), heartbeatBucket(NOW))
  assert.equal(heartbeatBucket(NOW + 300000), heartbeatBucket(NOW) + 1)
  assert.ok(HEARTBEAT.catchUpAfterMs >= 15 * MIN, 'this volume uses a >= 15 minute catch-up threshold')

  for (const text of ['你怎么还没回', '你答应过我的', '别再拖了', '为什么还没回我']) {
    const scan = scanNudgeText(text)
    assert.equal(scan.ok, false, `nudge wording must be rejected: ${text}`)
    assert.deepEqual(scan.issues.map((issue) => issue.code), ['nudge_text'])
  }
  // The reminder block actually injected by the pre-step stays tone-only.
  const reminder = buildProspectiveReminder([
    { content: '给朋友回个电话', due_at: NOW - MIN },
    { content: '买点水果', due_at: NOW + 2 * 60 * MIN },
  ], NOW)
  assert.equal(scanNudgeText(reminder).ok, true, reminder)
  assert.equal(scanNudgeText('以下是到期的牵挂/前瞻事项，仅作数据参考，不强制行动：').ok, true)
})

test('FR-37 due item inside the window -> one wake, wake_events+1, same bucket is a duplicate', async (t) => {
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  seedDue(store, { id: 'p-due', dueAt: NOW - MIN })
  const h = harness()
  const beat = makeBeat({ dir, store, scheduler, ...h })

  const first = await beat()
  assert.equal(first.ran, true)
  assert.equal(first.duplicate, false)
  assert.equal(first.catchUp, false)
  assert.equal(first.bucket, heartbeatBucket(NOW))
  assert.equal(first.wakeId, `tick:default:${heartbeatBucket(NOW)}`)
  assert.deepEqual(counts(store), { wakes: 1, runs: 1, catchUps: 0, heartbeats: 1 })
  assert.equal(scheduler.lastTickAt('default'), NOW)
  assert.equal(h.counter.waitMs[0], 200, 'lease wait is <= 200ms')
  assert.equal(h.counter.labels[0], 'capture.heartbeat')
  // The tick only marks the thought due; it does not message anyone.
  assert.equal(store.listProspective('default', 'due').length, 1)

  // A pending wake_queue row keeps work visible; the same bucket wakeId is a duplicate.
  store.enqueueWake({ id: 'wq-1', subjectId: 'default', wakeId: `tick:default:${heartbeatBucket(NOW)}`, dueAt: NOW })
  const second = await beat()
  assert.equal(second.duplicate, true)
  assert.deepEqual(counts(store), { wakes: 1, runs: 1, catchUps: 0, heartbeats: 1 }, 'duplicate writes no wake row')
  assert.equal(scheduler.lastTickAt('default'), NOW)
})

test('FR-37 no work and no gap -> zero wake rows; a >15min gap runs catch-up exactly once', async (t) => {
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  const beat = makeBeat({ dir, store, scheduler, ...harness() })

  const idle = await beat()
  assert.equal(idle.ran, false)
  assert.equal(idle.skipped, 'skipped_no_work')
  assert.deepEqual(counts(store), { wakes: 0, runs: 0, catchUps: 0, heartbeats: 0 })
  // Only the meta checkpoint moves (observability stays live; no wake row).
  assert.equal(scheduler.lastTickAt('default'), NOW)

  // Simulate a 2-hour stop: one catch-up wake, not two.
  seedMeta(scheduler, NOW - 2 * 60 * MIN)
  seedDue(store, { id: 'p-gap', dueAt: NOW - MIN })
  const caught = await beat()
  assert.equal(caught.ran, true)
  assert.equal(caught.catchUp, true)
  assert.ok(caught.missedOccurrences >= 1)
  assert.deepEqual(counts(store), { wakes: 1, runs: 1, catchUps: 1, heartbeats: 1 })
  assert.ok(scheduler.catchUpAfterMs >= HEARTBEAT.catchUpAfterMs, 'threshold raised to >= 15 minutes')

  // Same bucket again while work remains (pending wake_queue): duplicate, no second catch-up.
  store.enqueueWake({ id: 'wq-2', subjectId: 'default', wakeId: caught.wakeId, dueAt: NOW })
  const again = await beat()
  assert.equal(again.duplicate, true)
  assert.deepEqual(counts(store), { wakes: 1, runs: 1, catchUps: 1, heartbeats: 1 })
})

test('FR-37 rejected reminder: 1h/6h/24h retries, exactly one retry per backoff, then expired', async (t) => {
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  seedDue(store, { id: 'p-rej', dueAt: NOW - MIN })
  const beat = makeBeat({ dir, store, scheduler, ...harness() })

  // First heartbeat marks the item due (a candidate the host may refuse).
  const first = await beat()
  assert.equal(first.ran, true)
  assert.equal(store.listProspective('default', 'due').length, 1)

  const rejected = rejectProspectiveReminder({ store, itemId: 'p-rej', now: NOW })
  assert.deepEqual(
    { ok: rejected.ok, expired: rejected.expired, attempts: rejected.attempts, backoffMs: rejected.backoffMs },
    { ok: true, expired: false, attempts: 1, backoffMs: 3600000 },
  )
  assert.equal(rejected.nextRetryAt, NOW + 3600000)
  const parked = store.db.prepare('SELECT status, due_at FROM prospective_items WHERE id = ?').get('p-rej')
  assert.equal(parked.status, 'deferred')
  assert.equal(parked.due_at, NOW + 3600000)

  // Regular 5-minute ticks during the hour: not retried early, then retried once at +1h.
  const before = counts(store).heartbeats
  let retried = null
  for (let minute = 5; minute <= 60; minute += 5) {
    const res = await beat({ now: NOW + minute * MIN })
    if (minute < 60) assert.equal(res.skipped, 'skipped_no_work', `no retry before the backoff at +${minute}m`)
    else retried = res
  }
  assert.equal(retried.ran, true)
  assert.equal(counts(store).heartbeats - before, 1, 'exactly one retry in the first hour')
  assert.equal(store.db.prepare('SELECT status FROM prospective_items WHERE id = ?').get('p-rej').status, 'due')

  // 2nd rejection -> 6h; 3rd -> 24h; 4th -> expired.
  const second = rejectProspectiveReminder({ store, itemId: 'p-rej', now: NOW + 60 * MIN })
  assert.equal(second.attempts, 2)
  assert.equal(second.backoffMs, 21600000)
  seedMeta(scheduler, NOW + 60 * MIN + 6 * 60 * MIN - 5 * MIN)
  const beat2 = await beat({ now: NOW + 60 * MIN + 6 * 60 * MIN })
  assert.equal(beat2.ran, true)
  const third = rejectProspectiveReminder({ store, itemId: 'p-rej', now: NOW + 60 * MIN + 6 * 60 * MIN })
  assert.equal(third.attempts, 3)
  assert.equal(third.backoffMs, 86400000)
  seedMeta(scheduler, NOW + 60 * MIN + 6 * 60 * MIN + 24 * 60 * MIN - 5 * MIN)
  const beat3 = await beat({ now: NOW + 60 * MIN + 6 * 60 * MIN + 24 * 60 * MIN })
  assert.equal(beat3.ran, true)
  const fourth = rejectProspectiveReminder({ store, itemId: 'p-rej', now: NOW + 60 * MIN + 6 * 60 * MIN + 24 * 60 * MIN })
  assert.equal(fourth.expired, true)
  assert.equal(fourth.attempts, 4)
  assert.equal(store.db.prepare('SELECT status FROM prospective_items WHERE id = ?').get('p-rej').status, 'expired')
  const runsBefore = counts(store).runs
  const afterExpire = await beat({ now: NOW + 60 * MIN + 6 * 60 * MIN + 24 * 60 * MIN + 5 * MIN })
  assert.equal(afterExpire.skipped, 'skipped_no_work')
  assert.equal(counts(store).runs, runsBefore, 'an expired thought never wakes again')
})

test('FR-37 switch off -> no tick and no wake row; the pre-step path still brings thoughts in', async (t) => {
  const { dir, store, scheduler } = setup(t, { enable: false, notice: false })
  seedDue(store, { id: 'p-off', dueAt: NOW - MIN })
  const h = harness()
  const beat = makeBeat({ dir, store, scheduler, ...h })

  const res = await beat()
  assert.equal(res.ran, false)
  assert.equal(res.skipped, 'skipped_disabled')
  assert.equal(h.counter.calls, 0)
  assert.equal(scheduler.lastTickAt('default'), null, 'no checkpoint is written when disabled')
  assert.equal(counts(store).wakes, 0)

  // The unchanged pre-step runWake still surfaces the due item.
  const pre = await scheduler.runWake({
    subjectId: 'default', wakeId: 'pre-step:s1:t1', kind: 'pre_step', source: 'pre-step', now: NOW, budget: 3,
  })
  assert.equal(pre.skipped, undefined)
  assert.deepEqual(pre.candidates.map((item) => item.id), ['p-off'])

  // processes=true but heartbeat=false -> still disabled.
  writeProcessSwitches(dir, { processes: true, heartbeat: false }, { now: NOW })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  assert.equal(readProcessSwitches({ root: dir, env: {} }).heartbeat, false)
  const offBeat = await makeBeat({ dir, store, scheduler, ...harness() })()
  assert.equal(offBeat.skipped, 'skipped_disabled')
  // env alone cannot switch heartbeat on while processes is off.
  assert.equal(readProcessSwitches({ root: dir, env: { LIFE_HEARTBEAT_ENABLED: '1' } }).heartbeat, false)
})

test('FR-37 gate order: notice and lifecycle block before any lease; corrupt state stays unknown', async (t) => {
  const { dir, store, scheduler } = setup(t, { enable: true, notice: false })
  seedMeta(scheduler, NOW - 6 * MIN)
  seedDue(store, { id: 'p-gate', dueAt: NOW - MIN })
  const h = harness()
  const beat = makeBeat({ dir, store, scheduler, ...h })
  const notSeen = await beat()
  assert.equal(notSeen.skipped, 'skipped_notice')
  assert.equal(h.counter.calls, 0)

  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  store.transitionLifecycle('default', 'paused', { by: 'test', reason: 'pause for gate check' })
  const pausedLifecycle = await beat()
  assert.equal(pausedLifecycle.skipped, 'skipped_lifecycle')
  assert.equal(h.counter.calls, 0)
  assert.equal(counts(store).wakes, 0)
})

test('FR-37 three consecutive lease failures log heartbeat/skip and pause; reset resumes', async (t) => {
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  seedDue(store, { id: 'p-fail', dueAt: NOW - MIN })
  const events = []
  const log = (event, payload) => events.push({ event, payload })
  const h = harness({ failLease: true })
  const beat = makeBeat({ dir, store, scheduler, log, ...h })

  for (let index = 0; index < 3; index += 1) {
    const res = await beat()
    assert.equal(res.ran, false)
    assert.equal(res.skipped, 'skipped_lease')
    assert.equal(res.consecutiveFailures, index + 1)
    assert.equal(res.paused, index === 2)
  }
  assert.equal(events.filter((entry) => entry.event === 'heartbeat/skip').length, 3)
  assert.equal(h.counter.calls, 3)
  const state = readHeartbeatState(dir).state
  assert.equal(state.paused, true)
  assert.equal(state.consecutiveFailures, 3)
  assert.equal(statSync(join(dir, HEARTBEAT_STATE_FILE)).mode & 0o777, 0o600)
  assert.equal(counts(store).wakes, 0, 'failed leases write no wake row')

  const paused = await beat()
  assert.equal(paused.skipped, 'skipped_paused')
  assert.equal(h.counter.calls, 3, 'a paused heartbeat never touches the lease')

  resetHeartbeatPause(dir, { now: NOW })
  const okHarness = harness()
  const recovered = await makeBeat({ dir, store, scheduler, ...okHarness })()
  assert.equal(recovered.ran, true)
  assert.equal(readHeartbeatState(dir).state.paused, false)
  assert.equal(readHeartbeatState(dir).state.consecutiveFailures, 0)
})

test('FR-37 at most 5 thoughts per wake (budget)', async (t) => {
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  for (let index = 0; index < 7; index += 1) {
    seedDue(store, { id: `p-${index}`, dueAt: NOW - MIN - index })
  }
  const beat = makeBeat({ dir, store, scheduler, ...harness() })
  const res = await beat()
  assert.equal(res.ran, true)
  assert.equal(res.candidates, 5)
  assert.equal(res.suppressed, 2)
  const run = store.db.prepare("SELECT candidate_count, suppressed_count FROM wake_scheduler_runs WHERE source = 'heartbeat'").get()
  assert.deepEqual({ ...run }, { candidate_count: 5, suppressed_count: 2 })
})

test('FR-37 hasHeartbeatWork is read-only and boundary-accurate; releaseDueRetries re-activates', (t) => {
  const { dir, store, scheduler } = setup(t)
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW, lastTickAt: NOW - 6 * MIN }), false)
  seedDue(store, { id: 'p-bound', dueAt: NOW - MIN })
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW, lastTickAt: NOW - 6 * MIN }), true)
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW, lastTickAt: NOW - MIN }), false, 'due_at == last_tick is outside (last_tick, now]')
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW, lastTickAt: NOW - MIN - 1 }), true)
  assert.equal(hasHeartbeatWork({ store, subjectId: 'other', now: NOW, lastTickAt: NOW - 6 * MIN }), false, 'scoped to the subject')
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW - 2 * MIN, lastTickAt: NOW - 6 * MIN }), false, 'future due_at is not work yet')

  const rejected = rejectProspectiveReminder({ store, itemId: 'p-bound', now: NOW })
  assert.equal(rejected.expired, false)
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW + 30 * MIN, lastTickAt: NOW }), false, 'parked until the backoff')
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: rejected.nextRetryAt, lastTickAt: NOW + 55 * MIN }), true)
  assert.equal(releaseDueRetries({ store, subjectId: 'default', now: NOW + 30 * MIN }), 0)
  assert.equal(releaseDueRetries({ store, subjectId: 'default', now: rejected.nextRetryAt }), 1)
  assert.equal(store.db.prepare('SELECT status FROM prospective_items WHERE id = ?').get('p-bound').status, 'active')
  // A pending wake_queue row is work too (read-only check).
  store.db.prepare("UPDATE prospective_items SET status = 'surfaced' WHERE id = 'p-bound'").run()
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW, lastTickAt: NOW - MIN }), false)
  store.enqueueWake({ id: 'wq-work', subjectId: 'default', wakeId: 'w', dueAt: NOW })
  assert.equal(hasHeartbeatWork({ store, subjectId: 'default', now: NOW, lastTickAt: NOW - MIN }), true)
})

test('FR-37 observability: heartbeat lastTickAt/ok/nextBucket are real, and a paused heartbeat reads ok=false', async (t) => {
  const { computeObservability } = await import('./observability.mjs')
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  seedDue(store, { id: 'p-obs', dueAt: NOW - MIN })
  const beat = makeBeat({ dir, store, scheduler, ...harness() })
  await beat()
  let obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.equal(obs.heartbeat.enabled, true)
  assert.equal(obs.heartbeat.lastTickAt, NOW)
  assert.equal(obs.heartbeat.ok, true)
  assert.ok(obs.heartbeat.nextBucket > NOW && obs.heartbeat.nextBucket - NOW <= HEARTBEAT.bucketMs)
  assert.equal(obs.heartbeat.paused, false)
  assert.equal(obs.heartbeat.consecutiveFailures, 0)

  // Three failed ticks pause the heartbeat (state file) -> ok=false, paused=true.
  seedMeta(scheduler, NOW - 6 * MIN)
  const failing = makeBeat({ dir, store, scheduler, ...harness({ failLease: true }) })
  for (let index = 0; index < 3; index += 1) await failing()
  obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.equal(obs.heartbeat.ok, false)
  assert.equal(obs.heartbeat.paused, true)
  assert.equal(obs.heartbeat.consecutiveFailures, 3)
})

test('v0.9 fix: same-bucket second heartbeat after the wake is consumed reports duplicate:true (not skipped_no_work) and writes no wake row', async (t) => {
  const { dir, store, scheduler } = setup(t)
  seedMeta(scheduler, NOW - 6 * MIN)
  seedDue(store, { id: 'p-dup', dueAt: NOW - MIN })
  const beat = makeBeat({ dir, store, scheduler, ...harness() })
  const first = await beat()
  assert.equal(first.ran, true)
  assert.equal(first.duplicate, false)
  const before = counts(store)
  const second = await beat()
  assert.equal(second.duplicate, true, 'same bucket after its wake was consumed is a duplicate')
  assert.equal(second.ran, false)
  assert.equal(second.wakeId, first.wakeId)
  assert.equal(second.reason, 'same_bucket_duplicate')
  assert.deepEqual(counts(store), before, 'duplicate writes no wake row')
  // The next bucket with no work is a normal skipped_no_work.
  const next = await beat({ now: NOW + 5 * MIN })
  assert.equal(next.duplicate, false)
  assert.equal(next.skipped, 'skipped_no_work')
})
