import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { WakeScheduler } from './wake-scheduler.mjs'
import {
  REMINDER_PROSPECTIVE_PREFIX,
  SandboxReminderError,
  createSandboxReminderAdapter,
  listDueReminders,
  reconcileSurfacedSandboxReminders,
  reminderIdFromProspectiveId,
  reminderProspectiveId,
  syncSandboxRemindersToCore,
} from './sandbox-reminder-adapter.mjs'

function makeStore(subjectId = 's1') {
  const store = new LifeStore(':memory:')
  store.addSubject(subjectId, 'test subject')
  store.ensureGenesis({
    subjectId,
    createdBy: 'owner',
    host: 'dsh',
    initialPermissions: { local: true, externalTools: false },
  })
  store.ensureLifecycle(subjectId)
  return store
}

function addReminder(store, subjectId, content, dueAt) {
  const id = `sandbox:1:${content}`
  store.addSandboxItem({ id, subjectId, kind: 'reminder', content, dueAt })
  return id
}

test('listDueReminders orders by dueAt, clamps limit, and validates arguments', () => {
  const store = makeStore()
  const late = addReminder(store, 's1', 'late', 3000)
  const early = addReminder(store, 's1', 'early', 1000)
  addReminder(store, 's1', 'future', 9000)
  store.addSandboxItem({ id: 'sandbox:1:note', subjectId: 's1', kind: 'note', content: 'not a reminder' })

  const due = listDueReminders(store, 's1', { now: 5000 })
  assert.equal(due.ok, true)
  assert.equal(due.action, 'due')
  assert.deepEqual(due.items.map((item) => item.id), [early, late])
  assert.equal(due.total, 2)
  assert.equal(due.truncated, false)

  const page = listDueReminders(store, 's1', { now: 5000, limit: 1 })
  assert.equal(page.items.length, 1)
  assert.equal(page.total, 2)
  assert.equal(page.truncated, true)

  assert.throws(() => listDueReminders(store, 's1', { now: 5000, limit: 0 }), (error) => error.code === 'INVALID_ARGUMENT')
  assert.throws(() => listDueReminders(store, 's1', { now: 'soon' }), (error) => error.code === 'INVALID_ARGUMENT')
  assert.throws(() => listDueReminders(store, 'missing', { now: 5000 }), (error) => error.code === 'GENESIS_REQUIRED')
  store.close()
})

test('syncSandboxRemindersToCore is idempotent and core.checkProspective sees the reminder', () => {
  const store = makeStore()
  const core = new LifeCore(store, DeterministicModel, { now: () => 5000 })
  const due = addReminder(store, 's1', 'stand up', 1000)
  addReminder(store, 's1', 'future', 9000)

  const first = syncSandboxRemindersToCore({ core, store, subjectId: 's1', now: 5000 })
  assert.equal(first.ok, true)
  assert.equal(first.action, 'sync')
  assert.deepEqual(first.due.map((item) => item.id), [due])
  assert.deepEqual(first.prospectiveIds, [reminderProspectiveId(due)])
  assert.deepEqual(first.ready.map((item) => item.reminderId), [due])

  const second = syncSandboxRemindersToCore({ core, store, subjectId: 's1', now: 5000 })
  assert.deepEqual(second.prospectiveIds, first.prospectiveIds)
  const scheduled = store.listProspective('s1').filter((item) => String(item.id).startsWith(REMINDER_PROSPECTIVE_PREFIX))
  assert.equal(scheduled.length, 1, 'a repeated tick must not duplicate the prospective item')
  assert.equal(scheduled[0].due_at, 1000)
  assert.equal(scheduled[0].content, 'stand up')
  assert.equal(reminderIdFromProspectiveId(scheduled[0].id), due)

  assert.throws(
    () => syncSandboxRemindersToCore({ core: {}, store, subjectId: 's1', now: 5000 }),
    (error) => error instanceof SandboxReminderError && error.code === 'INVALID_CORE',
  )
  store.close()
})

test('wake scheduler surfaces a reminder and the next tick closes the sandbox row once', async () => {
  const store = makeStore()
  const core = new LifeCore(store, DeterministicModel, { now: () => 5000 })
  const scheduler = new WakeScheduler(store, core, { now: () => 5000 })
  const reminderId = addReminder(store, 's1', 'drink water', 1000)
  const adapter = createSandboxReminderAdapter({ core, store, subjectId: 's1', now: () => 5000 })

  const firstTick = adapter.tick({ now: 5000 })
  assert.deepEqual(firstTick.scheduled, [reminderProspectiveId(reminderId)])
  assert.deepEqual(firstTick.completed, [])

  const wake = await scheduler.runWake({ subjectId: 's1', kind: 'tick', now: 5000 })
  assert.equal(wake.status, 'completed')
  const candidateIds = wake.candidates.map((candidate) => candidate.id)
  assert.ok(candidateIds.includes(reminderProspectiveId(reminderId)))

  const confirmed = scheduler.confirmSurfaced({ subjectId: 's1', wakeId: wake.wakeId, itemIds: candidateIds, at: 5000 })
  assert.ok(confirmed.applied.some((entry) => entry.itemId === reminderProspectiveId(reminderId)))

  const secondTick = adapter.tick({ now: 5001 })
  assert.deepEqual(secondTick.completed, [{ reminderId, prospectiveId: reminderProspectiveId(reminderId), reason: 'surfaced' }])
  assert.deepEqual(secondTick.due, [], 'a completed reminder must not be due again')
  const row = store.listSandboxItems('s1').find((item) => item.id === reminderId)
  assert.equal(row.status, 'done')

  const audits = store.exportAudit('s1', 100).filter((entry) => entry.event === 'sandbox_reminder_surfaced')
  assert.equal(audits.length, 1)
  assert.equal(audits[0].payload.reminderId, reminderId)
  assert.equal(audits[0].payload.source, 'core_wake')
  assert.equal(audits[0].payload.epoch, 1)

  adapter.tick({ now: 5002 })
  assert.equal(
    store.exportAudit('s1', 100).filter((entry) => entry.event === 'sandbox_reminder_surfaced').length,
    1,
    'closing a reminder is idempotent',
  )
  store.close()
})

test('a revoked reminder cancels its pending prospective copy and does not wake', async () => {
  const store = makeStore()
  const core = new LifeCore(store, DeterministicModel, { now: () => 5000 })
  const scheduler = new WakeScheduler(store, core, { now: () => 5000 })
  const reminderId = addReminder(store, 's1', 'old plan', 1000)
  const adapter = createSandboxReminderAdapter({ core, store, subjectId: 's1', now: () => 5000 })
  adapter.tick({ now: 5000 })

  store.updateSandboxItem(reminderId, { status: 'revoked' })
  const reconciled = reconcileSurfacedSandboxReminders(store, 's1', { now: 5001 })
  assert.deepEqual(reconciled.cancelled, [{
    reminderId,
    prospectiveId: reminderProspectiveId(reminderId),
    reason: 'sandbox_revoked',
  }])
  assert.equal(store.listProspective('s1')[0].status, 'expired')
  assert.equal(store.listSandboxItems('s1')[0].status, 'revoked', 'the revoked marker is preserved')

  const wake = await scheduler.runWake({ subjectId: 's1', kind: 'tick', now: 5001 })
  assert.deepEqual(wake.candidates, [])
  store.close()
})

test('adapter tick reconciles before scheduling and ignores non-reminder prospectives', () => {
  const store = makeStore()
  const core = new LifeCore(store, DeterministicModel, { now: () => 5000 })
  core.addProspective({ id: 'prospective:other', subjectId: 's1', content: 'other', trigger: { type: 'time', args: { at: 1000 } }, dueAt: 1000 })
  const reminderId = addReminder(store, 's1', 'call back', 1000)
  const adapter = createSandboxReminderAdapter({ core, store, subjectId: 's1', now: () => 5000 })

  const tick = adapter.tick()
  assert.equal(tick.ok, true)
  assert.equal(tick.action, 'tick')
  assert.deepEqual(tick.scheduled, [reminderProspectiveId(reminderId)])
  assert.deepEqual(tick.ready.map((item) => item.reminderId), [reminderId], 'only sandbox reminders are reported as ready')
  assert.equal(tick.completed.length, 0)

  const list = adapter.listDue()
  assert.deepEqual(list.items.map((item) => item.id), [reminderId])

  assert.throws(
    () => createSandboxReminderAdapter({ core, store, subjectId: '' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  store.close()
})
