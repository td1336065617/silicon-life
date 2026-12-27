import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import {
  WakeScheduler,
  evaluateProspectiveTrigger,
  toEpochMs,
} from './wake-scheduler.mjs'

function setup(options = {}) {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  const core = new LifeCore(store, DeterministicModel)
  const scheduler = new WakeScheduler(store, core, options)
  return { store, core, scheduler }
}

const ids = (result) => result.candidates.map((candidate) => candidate.id)

test('time trigger stays pending, becomes due at its time, surfaces once, and expires', async () => {
  const { store, scheduler } = setup()
  const t = 2_000_000
  store.addProspective({
    id: 'p-time', subjectId: 's1', content: '晚上提醒',
    trigger: { type: 'time', args: { at: t } }, dueAt: t, createdAt: t - 1000,
  })

  let run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-before', now: t - 1 })
  assert.equal(ids(run).length, 0)
  let state = scheduler.getItemState('s1', 'p-time')
  assert.equal(state.triggerStatus, 'pending')
  assert.equal(state.nextCheckAt, t)
  assert.equal(store.listProspective('s1', 'due').length, 0)

  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-at', now: t })
  assert.deepEqual(ids(run), ['p-time'])
  assert.equal(run.status, 'completed')
  assert.equal(store.listProspective('s1', 'due').length, 1)
  state = scheduler.getItemState('s1', 'p-time')
  assert.equal(state.triggerStatus, 'true')
  assert.equal(state.injectionStatus, 'considered')

  // Surfacing is confirmed separately: due !== injected.
  const confirmed = scheduler.confirmSurfaced({ subjectId: 's1', wakeId: 'w-at', itemIds: ['p-time'], at: t })
  assert.equal(confirmed.applied.length, 1)
  assert.equal(confirmed.applied[0].surfaceCount, 1)
  assert.equal(store.listProspective('s1', 'surfaced').length, 1)
  state = scheduler.getItemState('s1', 'p-time')
  assert.equal(state.injectionStatus, 'injected')
  assert.equal(state.lastSurfacedAt, t)
  assert.equal(state.surfaceCount, 1)

  // Already surfaced: nothing left to confirm or evaluate.
  const again = scheduler.confirmSurfaced({ subjectId: 's1', wakeId: 'w-at', itemIds: ['p-time'], at: t })
  assert.equal(again.applied.length, 0)
  assert.equal(again.skipped[0].reason, 'not_due')
  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-after', now: t + 1 })
  assert.equal(ids(run).length, 0)

  // A second item whose validity window already elapsed is expired, never completed.
  store.addProspective({
    id: 'p-exp', subjectId: 's1', content: '过期提醒',
    trigger: { type: 'time', args: { at: t, expires_at: t + 10 } }, dueAt: t, createdAt: t - 1000,
  })
  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-exp', now: t + 20 })
  assert.deepEqual(run.expired, ['p-exp'])
  assert.equal(ids(run).length, 0)
  assert.equal(store.listProspective('s1', 'expired').length, 1)
  assert.equal(scheduler.getItemState('s1', 'p-exp').triggerStatus, 'false')
})

test('interval trigger re-arms after surfacing and a replayed wake_id never evaluates twice', async () => {
  const { store, scheduler } = setup()
  const hour = 3_600_000
  const t0 = 10_000_000
  store.addProspective({
    id: 'p-int', subjectId: 's1', content: '每小时看看',
    trigger: { type: 'interval', args: { every: 1, unit: 'hour' } }, dueAt: t0, createdAt: t0 - 1,
  })

  let run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-1', now: t0 })
  assert.deepEqual(ids(run), ['p-int'])
  const confirmed = scheduler.confirmSurfaced({ subjectId: 's1', wakeId: 'w-1', itemIds: ['p-int'], at: t0 })
  assert.equal(confirmed.applied[0].nextDueAt, t0 + hour)
  assert.equal(store.listProspective('s1', 'active')[0].due_at, t0 + hour)
  assert.equal(scheduler.getItemState('s1', 'p-int').injectionStatus, 'injected')

  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-2', now: t0 + hour - 1 })
  assert.equal(ids(run).length, 0)
  assert.equal(scheduler.getItemState('s1', 'p-int').triggerStatus, 'pending')
  assert.equal(scheduler.getItemState('s1', 'p-int').nextCheckAt, t0 + hour)

  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-3', now: t0 + hour })
  assert.deepEqual(ids(run), ['p-int'])
  assert.equal(scheduler.getItemState('s1', 'p-int').nextCheckAt, null)

  // Same wake_id at a later time: duplicate, no re-evaluation, no new candidates.
  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-3', now: t0 + hour + 5 })
  assert.equal(run.duplicate, true)
  assert.equal(run.candidates.length, 0)
  assert.equal(run.duplicateOf.status, 'completed')
  assert.equal(scheduler.listRuns('s1').filter((r) => r.wakeId === 'w-3').length, 1)
  const evals = scheduler.db.prepare('SELECT COUNT(*) AS n FROM wake_scheduler_item_evals WHERE wake_id = ?').get('w-3').n
  assert.equal(evals, 1)
})

test('event and user_message triggers match only literal rules', async () => {
  const { store, scheduler } = setup()
  const t = 5_000_000
  store.addProspective({
    id: 'p-event', subjectId: 's1', content: '回合结束时检查',
    trigger: { type: 'event', args: { event_type: 'turn_end', match: { channel: 'web' } } }, createdAt: t - 1,
  })
  store.addProspective({
    id: 'p-contains', subjectId: 's1', content: '听到晚上好',
    trigger: { type: 'user_message', args: { contains: '晚上好' } }, createdAt: t - 1,
  })
  store.addProspective({
    id: 'p-exact', subjectId: 's1', content: '整句晚上好',
    trigger: { type: 'user_message', args: { exact: '晚上好' } }, createdAt: t - 1,
  })

  // Event type matches but its match payload does not.
  let run = await scheduler.notifyEvent({ subjectId: 's1', eventType: 'turn_end', eventId: 'evt-1', payload: { channel: 'cli' }, now: t })
  assert.equal(run.candidates.length, 0)
  assert.equal(scheduler.getItemState('s1', 'p-event').triggerStatus, 'false')
  // user_message items have no cue in an event wake -> false, not unavailable.
  assert.equal(scheduler.getItemState('s1', 'p-contains').triggerStatus, 'false')

  run = await scheduler.notifyEvent({ subjectId: 's1', eventType: 'turn_end', eventId: 'evt-2', payload: { channel: 'web' }, now: t })
  assert.deepEqual(ids(run), ['p-event'])
  const dup = await scheduler.notifyEvent({ subjectId: 's1', eventType: 'turn_end', eventId: 'evt-2', payload: { channel: 'web' }, now: t })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.candidates.length, 0)
  // evt-1 and evt-2 each opened one event wake; the duplicate did not open a third.
  assert.equal(scheduler.listRuns('s1').filter((r) => r.kind === 'event').length, 2)

  // p-event is already due; a wake without the event keeps it due until it is surfaced.
  run = await scheduler.notifyUserMessage({ subjectId: 's1', text: '今晚晚上好呀', messageId: 'm-1', now: t + 1 })
  assert.deepEqual(ids(run).sort(), ['p-contains', 'p-event'])
  assert.equal(scheduler.getItemState('s1', 'p-exact').triggerStatus, 'false')

  run = await scheduler.notifyUserMessage({ subjectId: 's1', text: '晚上好', messageId: 'm-2', now: t + 2 })
  assert.ok(ids(run).includes('p-exact'))
  assert.deepEqual(run.candidates.filter((c) => c.id === 'p-exact').map((c) => c.triggerType), ['user_message'])
})

test('invalid and unsupported triggers are unavailable with a failure record, never a silent false', async () => {
  const { store, scheduler } = setup()
  const t = 3_000_000
  store.db.prepare(`INSERT INTO prospective_items (id, subject_id, content, trigger_json, due_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`).run('p-bad-json', 's1', '坏 JSON', '{not-json', null, t, t)
  store.db.prepare(`INSERT INTO prospective_items (id, subject_id, content, trigger_json, due_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`).run('p-predicate', 's1', '谓词', JSON.stringify({ type: 'predicate', args: { key: 'x', op: 'eq', value: 1 } }), null, t, t)

  const run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-invalid', now: t })
  assert.equal(run.candidates.length, 0)
  assert.equal(run.status, 'completed')
  assert.deepEqual(run.failed.map((f) => f.itemId).sort(), ['p-bad-json', 'p-predicate'])
  assert.equal(scheduler.getItemState('s1', 'p-bad-json').triggerStatus, 'unavailable')
  assert.equal(scheduler.getItemState('s1', 'p-predicate').triggerStatus, 'unavailable')
  // Unavailable leaves the item waiting; it is not marked false, true, expired or done.
  assert.equal(store.listProspective('s1', 'active').length, 2)

  const failures = scheduler.listFailures({ subjectId: 's1', wakeId: 'w-invalid' })
  assert.equal(failures.length, 2)
  assert.ok(failures.every((f) => f.stage === 'evaluate_item'))
  assert.deepEqual(failures.map((f) => f.errorCode).sort(), ['invalid_trigger_json', 'unsupported_trigger_type'])
})

test('wake_id is idempotent across runs and also honours ids already recorded in wake_events', async () => {
  const { store, scheduler } = setup()
  const t = 7_000_000
  store.addProspective({ id: 'p-idem', subjectId: 's1', content: '幂等检查', dueAt: t, createdAt: t - 1 })

  const first = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-idem', now: t })
  assert.equal(first.duplicate, false)
  assert.deepEqual(ids(first), ['p-idem'])

  const second = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-idem', now: t })
  const third = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-idem', now: t + 5000 })
  assert.equal(second.duplicate, true)
  assert.equal(third.duplicate, true)
  assert.equal(second.candidates.length + third.candidates.length, 0)
  assert.equal(scheduler.listRuns('s1').filter((r) => r.wakeId === 'w-idem').length, 1)
  assert.equal(store.listWakes('s1').filter((w) => w.id === 'w-idem').length, 1)
  assert.equal(scheduler.db.prepare('SELECT COUNT(*) AS n FROM wake_scheduler_item_evals WHERE wake_id = ?').get('w-idem').n, 1)
  assert.equal(scheduler.listFailures({ subjectId: 's1', wakeId: 'w-idem' }).length, 0)

  // A wake id previously written through LifeStore.recordWake is already an accepted wake.
  store.recordWake({ id: 'w-logged', subjectId: 's1', source: 'legacy', createdAt: t })
  const legacy = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-logged', now: t })
  assert.equal(legacy.duplicate, true)
  assert.equal(legacy.reason, 'wake_id_already_recorded')
  assert.equal(legacy.candidates.length, 0)
  assert.equal(scheduler.getRun('w-logged'), null)
})

test('budget overflow suppresses with deferred_budget and the item is picked up by a later wake', async () => {
  const { store, scheduler } = setup()
  const t = 6_000_000
  store.addProspective({ id: 'p-low', subjectId: 's1', content: '低优先级', trigger: { type: 'time', args: { at: t, priority: 1 } }, dueAt: t, createdAt: t - 1 })
  store.addProspective({ id: 'p-high', subjectId: 's1', content: '高优先级', trigger: { type: 'time', args: { at: t, priority: 9 } }, dueAt: t, createdAt: t - 1 })
  store.addProspective({ id: 'p-mid', subjectId: 's1', content: '中优先级', trigger: { type: 'time', args: { at: t } }, dueAt: t, createdAt: t - 1 })

  let run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-b1', now: t, budget: 1 })
  assert.deepEqual(ids(run), ['p-high'])
  assert.deepEqual(run.suppressed.map((s) => s.itemId).sort(), ['p-low', 'p-mid'])
  let low = scheduler.getItemState('s1', 'p-low')
  assert.equal(low.injectionStatus, 'suppressed')
  assert.equal(low.suppressionReason, 'deferred_budget')
  assert.equal(low.nextCheckAt, t)
  // Suppressed items go back to active (not lost, not silent), only the selected one stays due.
  assert.equal(store.listProspective('s1', 'active').length, 2)
  assert.equal(store.listProspective('s1', 'due').length, 1)

  run = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-b2', now: t + 1, budget: 2 })
  assert.deepEqual(ids(run), ['p-high', 'p-low'])
  assert.deepEqual(run.suppressed.map((s) => s.itemId), ['p-mid'])
  low = scheduler.getItemState('s1', 'p-low')
  assert.equal(low.injectionStatus, 'considered')
  assert.equal(low.suppressionReason, null)
})

test('restart catch-up runs exactly once for a missed window and advances a deterministic checkpoint', async () => {
  const { store, scheduler } = setup()
  const t0 = 1_000_000
  const first = await scheduler.tick({ subjectId: 's1', now: t0 })
  assert.equal(first.catchUp, false)
  assert.equal(first.status, 'completed')

  store.addProspective({
    id: 'p-late', subjectId: 's1', content: '迟到提醒',
    trigger: { type: 'time', args: { at: t0 + 10_000 } }, dueAt: t0 + 10_000, createdAt: t0,
  })
  // 3 hours later: every hour of interval would have fired, but only one catch-up wake is produced.
  store.addProspective({
    id: 'p-hourly', subjectId: 's1', content: '每小时',
    trigger: { type: 'interval', args: { every: 1, unit: 'hour' } }, dueAt: t0 + 1_000, createdAt: t0,
  })
  const t1 = t0 + 3 * 3_600_000
  const catchUp = await scheduler.tick({ subjectId: 's1', now: t1 })
  assert.equal(catchUp.catchUp, true)
  assert.equal(catchUp.kind, 'catch_up')
  assert.equal(catchUp.wakeId, `wake:s1:catchup:${t0}`)
  assert.deepEqual(ids(catchUp).sort(), ['p-hourly', 'p-late'])
  assert.equal(catchUp.missedOccurrences, 4) // 1 time item + 3 hourly occurrences
  assert.equal(scheduler.listRuns('s1').filter((r) => r.kind === 'catch_up').length, 1)
  assert.equal(scheduler.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get('s1').last_tick_at, t1)

  // Next tick is a regular tick, not another catch-up.
  const next = await scheduler.tick({ subjectId: 's1', now: t1 + 1000 })
  assert.equal(next.catchUp, false)
  assert.equal(next.kind, 'tick')
  assert.equal(scheduler.listRuns('s1').filter((r) => r.kind === 'catch_up').length, 1)

  // Same-window explicit catchUp() is a no-op after the checkpoint was advanced.
  const nothing = await scheduler.catchUp({ subjectId: 's1', now: t1 + 1000 })
  assert.equal(nothing.skipped, true)
  assert.equal(nothing.reason, 'no_elapsed_window')
})

test('catch-up crash before checkpoint update replays as a duplicate and never executes twice', async () => {
  const { store, scheduler } = setup()
  const t0 = 2_000_000
  const t1 = t0 + 3_600_000
  await scheduler.tick({ subjectId: 's1', now: t0 })
  store.addProspective({
    id: 'p-crash', subjectId: 's1', content: '补跑一次',
    trigger: { type: 'time', args: { at: t0 + 10_000 } }, dueAt: t0 + 10_000, createdAt: t0,
  })

  // Simulate a process that completed the catch-up wake and died before advancing the checkpoint.
  const wakeId = `wake:s1:catchup:${t0}`
  const crashed = await scheduler.runWake({
    subjectId: 's1', wakeId, kind: 'catch_up', now: t1, catchUp: true, catchUpFrom: t0, missedOccurrences: 1,
  })
  assert.equal(crashed.status, 'completed')
  assert.equal(scheduler.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get('s1').last_tick_at, t0)

  const replay = await scheduler.tick({ subjectId: 's1', now: t1 })
  assert.equal(replay.catchUp, true)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.wakeId, wakeId)
  assert.equal(replay.candidates.length, 0)
  assert.equal(scheduler.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get('s1').last_tick_at, t1)
  const after = await scheduler.tick({ subjectId: 's1', now: t1 + 1 })
  assert.equal(after.catchUp, false)
  assert.equal(after.kind, 'tick')
  assert.equal(scheduler.listRuns('s1').filter((r) => r.kind === 'catch_up').length, 1)
  assert.equal(store.listWakes('s1').filter((w) => w.id === wakeId).length, 1)
})

test('a failed catch-up is recorded once and later regular wakes still pick the unpublished item up', async () => {
  const { store, scheduler } = setup()
  const t0 = 9_000_000
  await scheduler.tick({ subjectId: 's1', now: t0 })
  store.addProspective({
    id: 'p-after-fail', subjectId: 's1', content: '补跑失败后仍补回',
    trigger: { type: 'time', args: { at: t0 + 10_000 } }, dueAt: t0 + 10_000, createdAt: t0,
  })
  const t1 = t0 + 3_600_000
  const original = store.listProspective.bind(store)
  store.listProspective = () => { throw new Error('boom') }
  const failed = await scheduler.tick({ subjectId: 's1', now: t1 })
  assert.equal(failed.catchUp, true)
  assert.equal(failed.status, 'failed')
  assert.equal(scheduler.listRuns('s1').filter((r) => r.kind === 'catch_up').length, 1)
  assert.ok(scheduler.listFailures({ subjectId: 's1', wakeId: failed.wakeId }).some((f) => f.errorCode === 'wake_run_failed'))
  assert.equal(scheduler.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get('s1').last_tick_at, t1)
  store.listProspective = original

  // The failed catch-up is not replayed under the same wake_id.
  const replay = await scheduler.catchUp({ subjectId: 's1', now: t1 })
  assert.equal(replay.skipped, true)
  assert.equal(replay.reason, 'no_elapsed_window')
  assert.equal(scheduler.listRuns('s1').filter((r) => r.kind === 'catch_up').length, 1)

  // The item was never marked due, so the next regular wake evaluates it and recovers the reminder.
  const recovered = await scheduler.tick({ subjectId: 's1', now: t1 + 1000 })
  assert.equal(recovered.catchUp, false)
  assert.deepEqual(ids(recovered), ['p-after-fail'])
})

test('a run left in running state is abandoned after the lease, recorded as failed, and not replayed', async () => {
  const { scheduler } = setup({ leaseMs: 60_000 })
  const t = 4_000_000
  const staleAt = t - 120_000
  scheduler.db.prepare(`INSERT INTO wake_scheduler_runs (wake_id, subject_id, source, kind, catch_up, missed_occurrences, status, started_at, result_json)
    VALUES ('w-stale', 's1', 'manual', 'manual', 0, 0, 'running', ?, '{}')`).run(staleAt)
  const stale = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-stale', now: t })
  assert.equal(stale.duplicate, true)
  assert.equal(stale.recovered, true)
  assert.equal(stale.status, 'failed')
  assert.equal(stale.errorCode, 'stale_run_abandoned')
  assert.equal(scheduler.getRun('w-stale').status, 'failed')
  assert.equal(scheduler.listFailures({ subjectId: 's1', wakeId: 'w-stale' })[0].errorCode, 'stale_run_abandoned')

  // A fresh running run is an in-flight duplicate, not a failure.
  scheduler.db.prepare(`INSERT INTO wake_scheduler_runs (wake_id, subject_id, source, kind, catch_up, missed_occurrences, status, started_at, result_json)
    VALUES ('w-live', 's1', 'manual', 'manual', 0, 0, 'running', ?, '{}')`).run(t - 1000)
  const live = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-live', now: t })
  assert.equal(live.duplicate, true)
  assert.equal(live.status, 'running')
  assert.equal(scheduler.listFailures({ subjectId: 's1', wakeId: 'w-live' }).length, 0)
})

test('a whole-run failure is recorded, the wake ends failed, and a new wake_id can run afterwards', async () => {
  const { store, scheduler } = setup()
  const t = 5_000_000
  const original = store.listProspective.bind(store)
  store.listProspective = () => { throw new Error('storage unavailable') }
  const failed = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-fail', now: t })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.errorCode, 'wake_run_failed')
  assert.match(failed.errorMessage, /storage unavailable/)
  assert.equal(scheduler.getRun('w-fail').status, 'failed')
  const failures = scheduler.listFailures({ subjectId: 's1', wakeId: 'w-fail' })
  assert.equal(failures.length, 1)
  assert.equal(failures[0].stage, 'run_wake')
  assert.equal(failures[0].errorCode, 'wake_run_failed')

  // A duplicate of the failed wake is not retried implicitly.
  const duplicate = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-fail', now: t + 1 })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.status, 'failed')
  assert.equal(scheduler.listRuns('s1').length, 1)

  store.listProspective = original
  const retry = await scheduler.runWake({ subjectId: 's1', wakeId: 'w-fail-2', now: t + 2 })
  assert.equal(retry.status, 'completed')
  const auditEvents = store.listAudit('s1', 100).map((row) => row.event)
  assert.ok(auditEvents.includes('wake_run_failed'))
  assert.ok(auditEvents.includes('wake_run_completed'))
})

test('action_idempotency_key allows at most one claim and one side effect', async () => {
  const { scheduler } = setup()
  const t = 3_000_000

  const claim = scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:1', wakeId: 'w-1', itemId: 'p-1', action: 'send_message', at: t })
  assert.deepEqual(claim, { allowed: true, first: true, actionIdempotencyKey: 'act:1', status: 'started' })

  const duplicate = scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:1', wakeId: 'w-2', itemId: 'p-1', action: 'send_message', at: t + 1 })
  assert.equal(duplicate.allowed, false)
  assert.equal(duplicate.reason, 'duplicate_action_idempotency_key')
  assert.equal(duplicate.existing.status, 'started')
  assert.equal(duplicate.existing.wakeId, 'w-1')

  const completed = scheduler.completeAction('act:1', { resultRef: 'message:1', at: t + 2 })
  assert.equal(completed.ok, true)
  assert.equal(completed.status, 'completed')
  assert.equal(scheduler.getAction('act:1').resultRef, 'message:1')
  assert.equal(scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:1', at: t + 3 }).allowed, false)

  // Even a failed action keeps its claim: a retry needs a new key after checking for partial effects.
  assert.equal(scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:2', action: 'write_file', at: t }).allowed, true)
  const failed = scheduler.failAction('act:2', { errorCode: 'network_error', errorMessage: 'timeout', at: t + 1 })
  assert.equal(failed.status, 'failed')
  assert.equal(scheduler.getAction('act:2').status, 'failed')
  const retrySame = scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:2', at: t + 2 })
  assert.equal(retrySame.allowed, false)
  assert.equal(retrySame.existing.status, 'failed')
  assert.equal(scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:3', at: t + 3 }).allowed, true)
  assert.equal(scheduler.listFailures({ subjectId: 's1' }).filter((f) => f.stage === 'action').length, 1)

  // Missing key and missing C-08 authorization are refused and recorded.
  const missing = scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: '   ', at: t })
  assert.equal(missing.allowed, false)
  assert.equal(missing.reason, 'missing_action_idempotency_key')
  const noAuth = scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:4', action: 'delete', requireAuthorization: true, at: t })
  assert.equal(noAuth.allowed, false)
  assert.equal(noAuth.reason, 'authorization_required')
  const withAuth = scheduler.claimAction({ subjectId: 's1', actionIdempotencyKey: 'act:4', action: 'delete', authorizationRef: 'auth:1', requireAuthorization: true, at: t })
  assert.equal(withAuth.allowed, true)
  assert.equal(scheduler.getAction('act:4').authorizationRef, 'auth:1')
  const actionFailures = scheduler.listFailures({ subjectId: 's1' }).filter((f) => f.stage === 'action').map((f) => f.errorCode)
  assert.ok(actionFailures.includes('missing_action_idempotency_key'))
  assert.ok(actionFailures.includes('authorization_required'))
})

test('paused lifecycle skips wakes without advancing the checkpoint', async () => {
  const { store, scheduler } = setup()
  const t = 8_000_000
  store.transitionLifecycle('s1', 'active', { by: 'system:seed' })
  store.transitionLifecycle('s1', 'paused', { by: 'owner' })

  const skipped = await scheduler.tick({ subjectId: 's1', now: t })
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'lifecycle_paused')
  assert.equal(scheduler.listRuns('s1').length, 0)
  assert.equal(scheduler.db.prepare('SELECT * FROM wake_scheduler_meta WHERE subject_id = ?').get('s1'), undefined)

  // Resume (the FR-14 owner-authorization path owns this transition; the scheduler only observes it).
  store.db.prepare("UPDATE lifecycle_states SET state = 'active' WHERE subject_id = 's1'").run()
  const resumed = await scheduler.tick({ subjectId: 's1', now: t })
  assert.equal(resumed.skipped, undefined)
  assert.equal(resumed.status, 'completed')
  assert.equal(scheduler.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get('s1').last_tick_at, t)
})

test('wake_queue integration drains due wakes once and completes the queue row', async () => {
  const { store, scheduler } = setup()
  const t = 4_000_000
  store.addProspective({ id: 'p-queue', subjectId: 's1', content: '队列唤醒', dueAt: t, createdAt: t - 1 })

  scheduler.scheduleWake({ subjectId: 's1', wakeId: 'w-q1', dueAt: t })
  const drained = await scheduler.drainDueWakes({ now: t, limit: 5 })
  assert.equal(drained.length, 1)
  assert.equal(drained[0].wakeId, 'w-q1')
  assert.equal(drained[0].status, 'completed')
  assert.equal(drained[0].queueStatus, 'done')
  const row = store.db.prepare('SELECT status, attempts FROM wake_queue WHERE id = ?').get('w-q1')
  assert.equal(row.status, 'done')
  assert.equal(row.attempts, 1)
  assert.equal(scheduler.listRuns('s1').filter((r) => r.wakeId === 'w-q1').length, 1)

  const again = await scheduler.drainDueWakes({ now: t + 1, limit: 5 })
  assert.equal(again.length, 0)
})

test('evaluateProspectiveTrigger is a pure literal evaluator with explicit gates and errors', () => {
  assert.equal(toEpochMs('2026-12-24T00:00:00Z'), Date.parse('2026-12-24T00:00:00Z'))
  assert.equal(toEpochMs('not-a-date'), null)
  assert.equal(toEpochMs(1234), 1234)
  assert.equal(toEpochMs(null), null)

  const both = (trigger, context) => evaluateProspectiveTrigger({ trigger_json: JSON.stringify(trigger), created_at: 0 }, context)
  assert.equal(both({ type: 'user_message', args: { contains: '晚上好', exact: '晚上好' } }, { now: 10, cue: '晚上好' }).triggerStatus, 'true')
  assert.equal(both({ type: 'user_message', args: { contains: '晚上好', exact: '晚上好' } }, { now: 10, cue: '今晚晚上好' }).triggerStatus, 'false')
  assert.equal(both({ type: 'user_message', args: { exact: '晚上好' } }, { now: 10 }).triggerStatus, 'false')

  const gated = both({ type: 'time', args: { at: 100, review_at: 50 } }, { now: 40 })
  assert.equal(gated.triggerStatus, 'pending')
  assert.equal(gated.nextCheckAt, 50)
  const notBefore = both({ type: 'time', args: { at: 100, not_before: 120 } }, { now: 110 })
  assert.equal(notBefore.triggerStatus, 'pending')
  assert.equal(notBefore.nextCheckAt, 120)

  const expired = both({ type: 'time', args: { at: 10, expires_at: 20 } }, { now: 30 })
  assert.equal(expired.expired, true)
  assert.equal(expired.due, false)
  assert.equal(expired.triggerStatus, 'false')

  assert.equal(both({ type: 'interval', args: { every: 0, unit: 'hour' } }, { now: 1 }).reason, 'invalid_interval')
  assert.equal(both({ type: 'interval', args: { every: 1, unit: 'fortnight' } }, { now: 1 }).reason, 'invalid_interval')
  assert.equal(both({ type: 'event', args: {} }, { now: 1, event: { type: 'x' } }).reason, 'invalid_event_trigger')
  assert.equal(both({ type: 'predicate' }, { now: 1 }).reason, 'unsupported_trigger_type')
  assert.equal(evaluateProspectiveTrigger({ trigger_json: '{bad', created_at: 0 }, { now: 1 }).triggerStatus, 'unavailable')
  assert.equal(both({ type: 'time', args: { at: 'garbage' } }, { now: 1 }).reason, 'invalid_time_trigger')

  // interval uses created_at + period when due_at is absent.
  const interval = both({ type: 'interval', args: { every: 2, unit: 'minute' } }, { now: 119_999 })
  assert.equal(interval.triggerStatus, 'pending')
  assert.equal(interval.nextCheckAt, 120_000)
  assert.equal(both({ type: 'interval', args: { every: 2, unit: 'minute' } }, { now: 120_000 }).due, true)
})
