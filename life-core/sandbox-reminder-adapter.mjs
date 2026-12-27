/**
 * Core-facing adapter for sandbox reminders (FR-08 / design §3.5).
 *
 * Sandbox items live in the LifeStore `sandbox_items` table. A reminder is an
 * item with `kind = 'reminder'` and a `due_at` in Unix milliseconds. The life
 * core schedules everything through `prospective_items` and the wake scheduler,
 * so this module is the bridge:
 *
 *   listDueReminders(store, subjectId, ...)          pure due query
 *   syncSandboxRemindersToCore({ core, ... })        copy due reminders into
 *                                                    core prospective_items
 *                                                    (deterministic ids, idempotent)
 *   reconcileSurfacedSandboxReminders(store, ...)    close sandbox rows after
 *                                                    the core surfaced them
 *   createSandboxReminderAdapter({ core, ... })      tick/listDue/sync/reconcile
 *
 * The module never imports the DSH bundle: the tool shell imports this file,
 * not the other way around. It never contacts network, filesystem, shell or
 * an external API; it only calls LifeStore methods and the LifeCore methods
 * `addProspective` / `checkProspective`.
 */
export class SandboxReminderError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'SandboxReminderError'
    this.code = code
    this.epoch = extra.epoch ?? null
  }
}

export const DUE_REMINDER_LIMITS = Object.freeze({ default: 20, max: 100 })
export const REMINDER_PROSPECTIVE_PREFIX = 'sandbox-reminder:'

const MAX_DUE_AT = 8640000000000000


function parseItemEpoch(id) {
  const match = /^sandbox:(\d+):/.exec(String(id ?? ''))
  return match ? Number(match[1]) : null
}

function normalizeLimit(value, fallback, max) {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || value < 1) {
    throw new SandboxReminderError('INVALID_ARGUMENT', `limit must be an integer between 1 and ${max}`)
  }
  return Math.min(value, max)
}

function normalizeNow(value) {
  const now = value === undefined || value === null ? Date.now() : value
  if (!Number.isSafeInteger(now) || now < 0 || now > MAX_DUE_AT) {
    throw new SandboxReminderError('INVALID_ARGUMENT', 'now must be a Unix millisecond timestamp')
  }
  return now
}

function readContext(store, subjectId) {
  const genesis = store.getGenesis(subjectId)
  if (!genesis) {
    throw new SandboxReminderError('GENESIS_REQUIRED', `no genesis record for subject ${subjectId}`)
  }
  const permissions = genesis.initial_permissions ?? {}
  if (permissions.local === false || permissions.sandbox === false) {
    throw new SandboxReminderError('SANDBOX_DISABLED', 'sandbox permission is not enabled for this subject')
  }
  const lifecycle = store.getLifecycle(subjectId)
  if (!lifecycle) {
    throw new SandboxReminderError('LIFECYCLE_MISSING', `no lifecycle state for subject ${subjectId}`)
  }
  return { epoch: lifecycle.epoch, state: lifecycle.state }
}

function view(row) {
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    status: row.status,
    dueAt: row.due_at ?? null,
    epoch: parseItemEpoch(row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function checkable(status) {
  return status === 'active' || status === 'waiting' || status === 'due'
}

/**
 * Active reminders whose `dueAt` has arrived, oldest due first. Read-only.
 *
 * @param {object} store LifeStore-compatible store
 * @param {string} subjectId subject scope
 * @param {{ now?: number, limit?: number }} options
 */
export function listDueReminders(store, subjectId, { now, limit } = {}) {
  const at = normalizeNow(now)
  const max = normalizeLimit(limit, DUE_REMINDER_LIMITS.default, DUE_REMINDER_LIMITS.max)
  const context = readContext(store, subjectId)
  const rows = store.listSandboxItems(subjectId, 'active')
    .filter((row) => row.kind === 'reminder' && row.due_at !== null && row.due_at <= at)
    .sort((a, b) => (Number(a.due_at) - Number(b.due_at))
      || (Number(a.created_at) - Number(b.created_at))
      || String(a.id).localeCompare(String(b.id)))
  const shown = rows.slice(0, max)
  return {
    ok: true,
    action: 'due',
    subjectId,
    epoch: context.epoch,
    items: shown.map(view),
    total: rows.length,
    truncated: rows.length > shown.length,
  }
}

/** Deterministic prospective_items id for one sandbox reminder. */
export function reminderProspectiveId(reminderId) {
  return `${REMINDER_PROSPECTIVE_PREFIX}${reminderId}`
}

/** Extract the sandbox reminder id from a prospective_items id, or null. */
export function reminderIdFromProspectiveId(prospectiveId) {
  const id = String(prospectiveId ?? '')
  return id.startsWith(REMINDER_PROSPECTIVE_PREFIX) ? id.slice(REMINDER_PROSPECTIVE_PREFIX.length) : null
}

function assertCore(core) {
  if (!core || typeof core.addProspective !== 'function' || typeof core.checkProspective !== 'function') {
    throw new SandboxReminderError(
      'INVALID_CORE',
      'sandbox reminder adapter requires a LifeCore exposing addProspective and checkProspective',
    )
  }
}

function audit(store, subjectId, event, payload) {
  if (typeof store.recordAudit === 'function') store.recordAudit(subjectId, event, payload)
}

/**
 * Copy due sandbox reminders into core `prospective_items` so the existing
 * wake scheduler evaluates and surfaces them. Idempotent: the prospective id
 * is derived from the reminder id and LifeStore.addProspective uses
 * INSERT OR IGNORE, so repeated ticks never duplicate a scheduled reminder.
 */
export function syncSandboxRemindersToCore({ core, store, subjectId, now, limit } = {}) {
  assertCore(core)
  const at = normalizeNow(now)
  const due = listDueReminders(store, subjectId, { now: at, limit })
  const prospectiveIds = []
  for (const item of due.items) {
    const id = reminderProspectiveId(item.id)
    core.addProspective({
      id,
      subjectId,
      content: item.content,
      trigger: { type: 'time', source: 'sandbox_reminder', reminderId: item.id, args: { at: item.dueAt } },
      dueAt: item.dueAt,
      status: 'active',
    })
    prospectiveIds.push(id)
  }
  const ready = core.checkProspective(subjectId, at)
    .filter((item) => reminderIdFromProspectiveId(item.id) !== null)
    .map((item) => ({ prospectiveId: item.id, reminderId: reminderIdFromProspectiveId(item.id), content: item.content, dueAt: item.due_at ?? null }))
  return {
    ok: true,
    action: 'sync',
    subjectId,
    epoch: due.epoch,
    due: due.items,
    prospectiveIds,
    ready,
    total: due.total,
    truncated: due.truncated,
  }
}

/**
 * Reconcile sandbox rows with what the core did with their scheduled copies.
 *
 *  - prospective `surfaced` + sandbox `active` -> sandbox row becomes `done`
 *    and an audit event `sandbox_reminder_surfaced` is written;
 *  - prospective `expired` / `cancelled` + sandbox `active` -> row becomes `done`
 *    (scheduling ended without a surface);
 *  - sandbox `revoked` / `done` + prospective still active/waiting/due ->
 *    prospective copy becomes `expired` so it never wakes again.
 */
export function reconcileSurfacedSandboxReminders(store, subjectId, { now } = {}) {
  const at = normalizeNow(now)
  const context = readContext(store, subjectId)
  const rows = new Map(store.listSandboxItems(subjectId).map((row) => [row.id, row]))
  const prospective = store.listProspective(subjectId)
  const completed = []
  const cancelled = []
  for (const item of prospective) {
    const reminderId = reminderIdFromProspectiveId(item.id)
    if (reminderId === null) continue
    const row = rows.get(reminderId)
    if (row === undefined) continue
    if (row.status === 'active') {
      if (item.status === 'surfaced') {
        if (store.updateSandboxItem(reminderId, { status: 'done' })) {
          audit(store, subjectId, 'sandbox_reminder_surfaced', {
            reminderId,
            prospectiveId: item.id,
            epoch: context.epoch,
            itemEpoch: parseItemEpoch(reminderId),
            source: 'core_wake',
            at,
          })
          completed.push({ reminderId, prospectiveId: item.id, reason: 'surfaced' })
        }
      } else if (item.status === 'expired' || item.status === 'cancelled') {
        if (store.updateSandboxItem(reminderId, { status: 'done' })) {
          audit(store, subjectId, 'sandbox_reminder_expired', {
            reminderId,
            prospectiveId: item.id,
            epoch: context.epoch,
            itemEpoch: parseItemEpoch(reminderId),
            prospectiveStatus: item.status,
            at,
          })
          completed.push({ reminderId, prospectiveId: item.id, reason: item.status })
        }
      }
    } else if ((row.status === 'revoked' || row.status === 'done') && checkable(item.status)) {
      if (store.setProspectiveStatus(item.id, 'expired')) {
        cancelled.push({ reminderId, prospectiveId: item.id, reason: `sandbox_${row.status}` })
      }
    }
  }
  return { ok: true, action: 'reconcile', subjectId, epoch: context.epoch, completed, cancelled }
}

/**
 * Adapter object a caller (capture or a scheduler) can drive once per wake.
 * `tick()` reconciles finished reminders first, then schedules due ones.
 */
export function createSandboxReminderAdapter({ core, store, subjectId, now = () => Date.now(), limit } = {}) {
  if (!store) throw new SandboxReminderError('INVALID_ARGUMENT', 'sandbox reminder adapter requires a store')
  if (typeof subjectId !== 'string' || subjectId.length === 0) {
    throw new SandboxReminderError('INVALID_ARGUMENT', 'sandbox reminder adapter requires a subjectId')
  }
  assertCore(core)
  const at = (options) => (options?.now === undefined ? now() : options.now)
  return {
    subjectId,
    limit,
    listDue(options = {}) {
      return listDueReminders(store, subjectId, { now: at(options), limit: options.limit ?? limit })
    },
    sync(options = {}) {
      return syncSandboxRemindersToCore({ core, store, subjectId, now: at(options), limit: options.limit ?? limit })
    },
    reconcile(options = {}) {
      return reconcileSurfacedSandboxReminders(store, subjectId, { now: at(options) })
    },
    tick(options = {}) {
      const time = at(options)
      const reconciled = reconcileSurfacedSandboxReminders(store, subjectId, { now: time })
      const synced = syncSandboxRemindersToCore({ core, store, subjectId, now: time, limit: options.limit ?? limit })
      return {
        ok: true,
        action: 'tick',
        subjectId,
        epoch: synced.epoch,
        due: synced.due,
        scheduled: synced.prospectiveIds,
        ready: synced.ready,
        completed: reconciled.completed,
        cancelled: reconciled.cancelled,
        total: synced.total,
        truncated: synced.truncated,
      }
    },
  }
}
