/**
 * FR-06 wake scheduler / catch-up runner (C-09 ProspectiveMemoryItem, C-05 OpenDecision).
 *
 * Scope of this module:
 *  - due / trigger evaluation for the four MVP trigger types: time, interval, event, user_message;
 *  - wake_id idempotency (one execution per wake id, across restarts);
 *  - restart catch-up that runs at most once for a missed window;
 *  - failure records (item-level trigger failures and run-level failures);
 *  - action-level idempotency via `action_idempotency_key` (at-most-once claim).
 *
 * Boundaries:
 *  - Due !== speaking. The scheduler only marks items `due` and returns candidates.
 *    It never messages the user and never performs a side effect; a caller injects a
 *    candidate and then calls `confirmSurfaced`, and claims an action before acting.
 *  - This module never edits existing tables owned by LifeStore (prospective_items,
 *    wake_events, wake_queue, open_decisions...). It lazily creates its own additive
 *    `wake_scheduler_*` tables through `store.db` and reuses LifeStore methods where
 *    they exist (listProspective / setProspectiveStatus / setProspectiveDue /
 *    recordWake / enqueueWake / drainWakes / completeWake / recordAudit).
 *  - C-09 fields that prospective_items has no column for (expires_at, not_before,
 *    review_at, priority) are read from the trigger JSON (`trigger.args` first, then
 *    trigger top level, then the row) until the schema adds real columns.
 *  - `predicate` / `periodic_review` are not in this task's scope; an item carrying
 *    them evaluates to trigger_status=unavailable and records a failure instead of
 *    being treated as false/true.
 */
import { randomUUID } from 'node:crypto'

export const EVALUATOR_VERSION = 1
export const TRIGGER_TYPES = Object.freeze(['time', 'interval', 'event', 'user_message'])

const UNIT_MS = Object.freeze({
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
})

const CHECKABLE_STATUSES = new Set(['active', 'waiting', 'due'])
const RESTORABLE_STATUSES = new Set(['active', 'waiting'])

const SCHEDULER_SCHEMA = `
CREATE TABLE IF NOT EXISTS wake_scheduler_meta (
  subject_id TEXT PRIMARY KEY,
  last_tick_at INTEGER,
  last_wake_id TEXT,
  last_tick_outcome TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_scheduler_runs (
  wake_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'unknown',
  kind TEXT NOT NULL DEFAULT 'manual',
  scheduled_for INTEGER,
  catch_up INTEGER NOT NULL DEFAULT 0,
  missed_occurrences INTEGER NOT NULL DEFAULT 0,
  catch_up_from INTEGER,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  suppressed_count INTEGER NOT NULL DEFAULT 0,
  expired_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  result_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS wake_scheduler_item_state (
  prospective_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  trigger_status TEXT NOT NULL DEFAULT 'pending',
  injection_status TEXT NOT NULL DEFAULT 'not_considered',
  suppression_reason TEXT,
  last_evaluated_at INTEGER,
  last_evaluated_wake_id TEXT,
  last_injected_at INTEGER,
  last_injected_wake_id TEXT,
  last_surfaced_at INTEGER,
  surface_count INTEGER NOT NULL DEFAULT 0,
  next_check_at INTEGER,
  status_before_due TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_scheduler_item_evals (
  wake_id TEXT NOT NULL,
  prospective_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  trigger_status TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  evaluated_at INTEGER NOT NULL,
  PRIMARY KEY (wake_id, prospective_id)
);
CREATE TABLE IF NOT EXISTS wake_scheduler_actions (
  action_key TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  wake_id TEXT,
  item_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  authorization_ref TEXT,
  result_ref TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_scheduler_failures (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  wake_id TEXT,
  stage TEXT NOT NULL,
  item_id TEXT,
  action_key TEXT,
  error_code TEXT NOT NULL,
  error_message TEXT,
  at INTEGER NOT NULL
);
`

function parseJson(text, fallback) {
  if (text === null || text === undefined) return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

/** Epoch milliseconds from a number, numeric string, ISO string or Date; null when unusable. */
export function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeTrigger(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'invalid_trigger_json' }
  const type = raw.type ?? raw.kind
  if (!type || typeof type !== 'string') return { error: 'missing_trigger_type' }
  if (!TRIGGER_TYPES.includes(type)) return { error: 'unsupported_trigger_type', type }
  const args = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? raw.args : {}
  return { trigger: raw, type, args }
}

function parseTrigger(item) {
  const raw = parseJson(item.trigger_json, null)
  if (raw === null) return { error: 'invalid_trigger_json' }
  return normalizeTrigger(raw)
}

function readTriggerMeta(item, trigger, args) {
  const pick = (...values) => {
    for (const value of values) {
      const ms = toEpochMs(value)
      if (ms !== null) return ms
    }
    return null
  }
  const rawPriority = args.priority ?? trigger.priority ?? item.priority ?? 0
  const priority = Number.isFinite(Number(rawPriority)) ? Number(rawPriority) : 0
  return {
    expiresAt: pick(args.expires_at, args.expiresAt, trigger.expires_at, trigger.expiresAt, item.expires_at, item.expiresAt),
    notBefore: pick(args.not_before, args.notBefore, trigger.not_before, trigger.notBefore, item.not_before),
    reviewAt: pick(args.review_at, args.reviewAt, trigger.review_at, trigger.reviewAt, item.review_at),
    priority,
  }
}

function intervalOf(trigger, args) {
  const every = Number(args.every ?? trigger.every)
  const unit = args.unit ?? trigger.unit ?? 'day'
  const unitMs = UNIT_MS[unit]
  if (!Number.isFinite(every) || every <= 0 || unitMs === undefined) return null
  return { every, unit, unitMs, periodMs: every * unitMs }
}

/**
 * Pure evaluation of one C-09 item at a point in time. Never throws for bad data.
 * Returns { triggerStatus: 'true'|'false'|'pending'|'unavailable', due, reason, nextCheckAt, type? }.
 */
export function evaluateProspectiveTrigger(item, { now = Date.now(), cue = null, event = null } = {}) {
  const parsed = parseTrigger(item)
  if (parsed.error) return { triggerStatus: 'unavailable', due: false, reason: parsed.error, nextCheckAt: null }
  const { trigger, type, args } = parsed
  const meta = readTriggerMeta(item, trigger, args)

  if (meta.expiresAt !== null && meta.expiresAt <= now) {
    return { triggerStatus: 'false', due: false, expired: true, reason: 'expired', nextCheckAt: null, type }
  }
  const gates = [meta.notBefore, meta.reviewAt].filter((value) => value !== null && value > now)
  if (gates.length > 0) {
    return { triggerStatus: 'pending', due: false, reason: 'not_yet', nextCheckAt: Math.max(...gates), type }
  }

  if (type === 'time') {
    const at = toEpochMs(args.at ?? trigger.at ?? item.due_at)
    if (at === null) return { triggerStatus: 'unavailable', due: false, reason: 'invalid_time_trigger', nextCheckAt: null, type }
    if (at <= now) return { triggerStatus: 'true', due: true, reason: 'time_reached', nextCheckAt: null, type }
    return { triggerStatus: 'pending', due: false, reason: 'before_time', nextCheckAt: at, type }
  }

  if (type === 'interval') {
    const interval = intervalOf(trigger, args)
    if (!interval) return { triggerStatus: 'unavailable', due: false, reason: 'invalid_interval', nextCheckAt: null, type }
    const created = toEpochMs(item.created_at) ?? now
    const nextDue = toEpochMs(item.due_at) ?? (created + interval.periodMs)
    if (nextDue <= now) {
      return { triggerStatus: 'true', due: true, reason: 'interval_reached', nextCheckAt: null, type, periodMs: interval.periodMs }
    }
    return { triggerStatus: 'pending', due: false, reason: 'before_interval', nextCheckAt: nextDue, type, periodMs: interval.periodMs }
  }

  if (type === 'event') {
    const eventType = args.event_type ?? args.eventType ?? trigger.event_type ?? trigger.eventType
    if (typeof eventType !== 'string' || eventType.length === 0) {
      return { triggerStatus: 'unavailable', due: false, reason: 'invalid_event_trigger', nextCheckAt: null, type }
    }
    if (!event || typeof event !== 'object') {
      return { triggerStatus: 'false', due: false, reason: 'no_event', nextCheckAt: null, type }
    }
    const actualType = event.type ?? event.event_type ?? event.eventType
    if (actualType !== eventType) {
      return { triggerStatus: 'false', due: false, reason: 'event_type_mismatch', nextCheckAt: null, type }
    }
    const match = args.match ?? trigger.match
    if (match && typeof match === 'object' && !Array.isArray(match)) {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : event
      for (const [key, expected] of Object.entries(match)) {
        if (payload[key] !== expected) {
          return { triggerStatus: 'false', due: false, reason: 'event_match_failed', nextCheckAt: null, type }
        }
      }
    }
    return { triggerStatus: 'true', due: true, reason: 'event_matched', nextCheckAt: null, type }
  }

  if (type === 'user_message') {
    const exact = args.exact ?? trigger.exact
    const contains = args.contains ?? trigger.contains
    if ((exact === undefined || exact === null) && (contains === undefined || contains === null)) {
      return { triggerStatus: 'unavailable', due: false, reason: 'invalid_user_message_trigger', nextCheckAt: null, type }
    }
    if (cue === null || cue === undefined || String(cue).length === 0) {
      return { triggerStatus: 'false', due: false, reason: 'no_message', nextCheckAt: null, type }
    }
    const text = String(cue)
    if (exact !== undefined && exact !== null && text !== String(exact)) {
      return { triggerStatus: 'false', due: false, reason: 'exact_mismatch', nextCheckAt: null, type }
    }
    if (contains !== undefined && contains !== null) {
      const needle = String(contains)
      if (needle.length === 0 || !text.includes(needle)) {
        return { triggerStatus: 'false', due: false, reason: 'contains_mismatch', nextCheckAt: null, type }
      }
    }
    return { triggerStatus: 'true', due: true, reason: 'user_message_matched', nextCheckAt: null, type }
  }

  return { triggerStatus: 'unavailable', due: false, reason: 'unsupported_trigger_type', nextCheckAt: null, type }
}

function runRowToObject(row) {
  if (!row) return null
  return {
    wakeId: row.wake_id,
    subjectId: row.subject_id,
    source: row.source,
    kind: row.kind,
    scheduledFor: row.scheduled_for,
    catchUp: Boolean(row.catch_up),
    missedOccurrences: row.missed_occurrences,
    catchUpFrom: row.catch_up_from,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    candidateCount: row.candidate_count,
    suppressedCount: row.suppressed_count,
    expiredCount: row.expired_count,
    failedCount: row.failed_count,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    result: parseJson(row.result_json, {}),
  }
}

function itemStateRowToObject(row) {
  if (!row) return null
  return {
    prospectiveId: row.prospective_id,
    subjectId: row.subject_id,
    triggerStatus: row.trigger_status,
    injectionStatus: row.injection_status,
    suppressionReason: row.suppression_reason,
    lastEvaluatedAt: row.last_evaluated_at,
    lastEvaluatedWakeId: row.last_evaluated_wake_id,
    lastInjectedAt: row.last_injected_at,
    lastInjectedWakeId: row.last_injected_wake_id,
    lastSurfacedAt: row.last_surfaced_at,
    surfaceCount: row.surface_count,
    nextCheckAt: row.next_check_at,
    statusBeforeDue: row.status_before_due,
    updatedAt: row.updated_at,
  }
}

const EMPTY_RESULT = Object.freeze({ candidates: [], suppressed: [], expired: [], failed: [] })

export class WakeScheduler {
  /**
   * @param store LifeStore-compatible store (needs `.db` from node:sqlite).
   * @param core  optional LifeCore; only used as a fallback clock source.
   * @param options.now, options.leaseMs, options.catchUpAfterMs, options.defaultBudget
   */
  constructor(store, core = null, options = {}) {
    if (!store || typeof store.listProspective !== 'function' || !store.db || typeof store.db.prepare !== 'function') {
      throw new Error('WakeScheduler requires a LifeStore-compatible store exposing listProspective and .db')
    }
    this.store = store
    this.core = core
    this.db = store.db
    this.now = options.now ?? (typeof core?.now === 'function' ? core.now : () => Date.now())
    this.leaseMs = Number.isFinite(options.leaseMs) ? options.leaseMs : 60_000
    this.catchUpAfterMs = Number.isFinite(options.catchUpAfterMs) ? options.catchUpAfterMs : 5 * 60_000
    this.defaultBudget = Number.isFinite(options.defaultBudget) ? options.defaultBudget : Infinity
    this.db.exec(SCHEDULER_SCHEMA)
  }

  // ---------------------------------------------------------------- internal helpers

  _audit(subjectId, event, payload = {}) {
    if (typeof this.store.recordAudit === 'function') this.store.recordAudit(subjectId, event, payload)
  }

  _lifecycleBlock(subjectId) {
    if (typeof this.store.getLifecycle !== 'function') return null
    const state = this.store.getLifecycle(subjectId)
    if (!state) return null
    return state.state === 'active' ? null : state.state
  }

  _meta(subjectId) {
    return this.db.prepare('SELECT * FROM wake_scheduler_meta WHERE subject_id = ?').get(subjectId) ?? null
  }

  _advanceMeta(subjectId, { lastTickAt, lastWakeId, outcome }, now) {
    this.db.prepare(`INSERT INTO wake_scheduler_meta (subject_id, last_tick_at, last_wake_id, last_tick_outcome, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(subject_id) DO UPDATE SET last_tick_at = excluded.last_tick_at, last_wake_id = excluded.last_wake_id,
        last_tick_outcome = excluded.last_tick_outcome, updated_at = excluded.updated_at`)
      .run(subjectId, lastTickAt ?? null, lastWakeId ?? null, outcome ?? null, now)
    return this._meta(subjectId)
  }

  /**
   * FR-37 (v0.9 batch 5): read the persisted per-subject tick checkpoint.
   * Returns epoch ms or null when no tick was ever recorded.
   */
  lastTickAt(subjectId) {
    const at = Number(this._meta(subjectId)?.last_tick_at)
    return Number.isFinite(at) && at > 0 ? at : null
  }

  /**
   * FR-37 (v0.9 batch 5): advance the heartbeat checkpoint without writing a
   * wake row (no `wake_events` / `wake_scheduler_runs`). Used by the budgeted
   * heartbeat when there is no work and no restart gap, so an idle loop stays
   * observable without a wake per tick. Existing tick/catchUp semantics are
   * untouched; `lastWakeId` is preserved.
   */
  noteTick({ subjectId, now = this.now(), outcome = 'no_work' } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.noteTick requires subjectId')
    const meta = this._meta(subjectId)
    return this._advanceMeta(subjectId, {
      lastTickAt: now,
      lastWakeId: meta?.last_wake_id ?? null,
      outcome,
    }, now)
  }

  _itemState(prospectiveId) {
    return itemStateRowToObject(this.db.prepare('SELECT * FROM wake_scheduler_item_state WHERE prospective_id = ?').get(prospectiveId))
  }

  _ensureItemState(item, now) {
    const existing = this._itemState(item.id)
    if (existing) return existing
    this.db.prepare(`INSERT OR IGNORE INTO wake_scheduler_item_state
      (prospective_id, subject_id, trigger_status, injection_status, surface_count, updated_at)
      VALUES (?, ?, 'pending', 'not_considered', 0, ?)`).run(item.id, item.subject_id ?? item.subjectId ?? 'unknown', now)
    return this._itemState(item.id)
  }

  _updateItemState(prospectiveId, fields, now) {
    const current = this._itemState(prospectiveId)
    if (!current) throw new Error(`wake scheduler item state missing: ${prospectiveId}`)
    const next = { ...current, ...fields, updatedAt: now }
    this.db.prepare(`UPDATE wake_scheduler_item_state SET subject_id = ?, trigger_status = ?, injection_status = ?, suppression_reason = ?,
      last_evaluated_at = ?, last_evaluated_wake_id = ?, last_injected_at = ?, last_injected_wake_id = ?,
      last_surfaced_at = ?, surface_count = ?, next_check_at = ?, status_before_due = ?, updated_at = ?
      WHERE prospective_id = ?`).run(
      next.subjectId ?? 'unknown', next.triggerStatus ?? 'pending', next.injectionStatus ?? 'not_considered', next.suppressionReason ?? null,
      next.lastEvaluatedAt ?? null, next.lastEvaluatedWakeId ?? null, next.lastInjectedAt ?? null, next.lastInjectedWakeId ?? null,
      next.lastSurfacedAt ?? null, next.surfaceCount ?? 0, next.nextCheckAt ?? null, next.statusBeforeDue ?? null, now, prospectiveId)
  }

  _restoreStatus(item, state) {
    const restore = RESTORABLE_STATUSES.has(state?.statusBeforeDue) ? state.statusBeforeDue : 'active'
    // `item` may be a snapshot taken before this wake marked it due; always write the restore.
    this.store.setProspectiveStatus(item.id, restore)
    return restore
  }

  recordFailure({ subjectId, wakeId = null, stage = 'unknown', itemId = null, actionKey = null, errorCode = 'unknown_error', errorMessage = null, at = this.now() } = {}) {
    const id = `wake-failure:${randomUUID()}`
    this.db.prepare(`INSERT INTO wake_scheduler_failures (id, subject_id, wake_id, stage, item_id, action_key, error_code, error_message, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, subjectId ?? 'unknown', wakeId, stage, itemId, actionKey, String(errorCode),
      errorMessage === null || errorMessage === undefined ? null : String(errorMessage).slice(0, 500), at)
    return id
  }

  listFailures({ subjectId = null, wakeId = null, limit = 50 } = {}) {
    let sql = 'SELECT * FROM wake_scheduler_failures WHERE 1 = 1'
    const params = []
    if (subjectId !== null) { sql += ' AND subject_id = ?'; params.push(subjectId) }
    if (wakeId !== null) { sql += ' AND wake_id = ?'; params.push(wakeId) }
    sql += ' ORDER BY at DESC, id DESC LIMIT ?'
    params.push(limit)
    return this.db.prepare(sql).all(...params).map((row) => ({
      id: row.id, subjectId: row.subject_id, wakeId: row.wake_id, stage: row.stage, itemId: row.item_id,
      actionKey: row.action_key, errorCode: row.error_code, errorMessage: row.error_message, at: row.at,
    }))
  }

  getRun(wakeId) {
    return runRowToObject(this.db.prepare('SELECT * FROM wake_scheduler_runs WHERE wake_id = ?').get(wakeId))
  }

  listRuns(subjectId = null, limit = 20) {
    const rows = subjectId === null
      ? this.db.prepare('SELECT * FROM wake_scheduler_runs ORDER BY started_at DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM wake_scheduler_runs WHERE subject_id = ? ORDER BY started_at DESC LIMIT ?').all(subjectId, limit)
    return rows.map(runRowToObject)
  }

  getItemState(subjectId, itemId) {
    const state = this._itemState(itemId)
    if (!state || state.subjectId !== subjectId) return null
    return state
  }

  _evaluateSubject(subjectId, { wakeId, now, cue, event, budget }) {
    const items = this.store.listProspective(subjectId) ?? []
    const dueEntries = []
    const results = []
    const expired = []
    const failed = []

    for (const item of items) {
      if (!CHECKABLE_STATUSES.has(item.status)) continue
      // Every wake evaluates a due item at most once, even if the eval is somehow replayed.
      if (this.db.prepare('SELECT 1 AS x FROM wake_scheduler_item_evals WHERE wake_id = ? AND prospective_id = ?').get(wakeId, item.id)) continue

      const state = this._ensureItemState(item, now)
      let evaluation
      try {
        evaluation = evaluateProspectiveTrigger(item, { now, cue, event })
      } catch (error) {
        evaluation = { triggerStatus: 'unavailable', due: false, reason: 'evaluation_error', nextCheckAt: null, errorMessage: String(error?.message ?? error) }
      }
      const reason = evaluation.reason ?? null
      let outcome = 'not_due'
      let injectionStatus = state.injectionStatus
      let suppressionReason = state.suppressionReason ?? null
      let nextCheckAt = evaluation.nextCheckAt ?? null
      let statusBeforeDue = state.statusBeforeDue ?? null
      const rawTrigger = parseJson(item.trigger_json, {})
      const priority = rawTrigger && typeof rawTrigger === 'object'
        ? readTriggerMeta(item, rawTrigger, rawTrigger.args && typeof rawTrigger.args === 'object' ? rawTrigger.args : {}).priority
        : 0

      if (evaluation.triggerStatus === 'unavailable') {
        outcome = 'unavailable'
        injectionStatus = state.injectionStatus
        this.recordFailure({ subjectId, wakeId, stage: 'evaluate_item', itemId: item.id, errorCode: reason ?? 'trigger_unavailable', errorMessage: evaluation.errorMessage ?? null, at: now })
        failed.push({ itemId: item.id, errorCode: reason ?? 'trigger_unavailable' })
      } else if (evaluation.expired) {
        outcome = 'expired'
        injectionStatus = 'not_considered'
        suppressionReason = null
        if (item.status !== 'expired') this.store.setProspectiveStatus(item.id, 'expired')
        expired.push(item.id)
      } else if (evaluation.triggerStatus === 'true' && evaluation.due) {
        outcome = 'due'
        injectionStatus = 'considered'
        suppressionReason = null
        if (item.status !== 'due') {
          statusBeforeDue = item.status
          this.store.setProspectiveStatus(item.id, 'due')
        }
        dueEntries.push({ item, evaluation, priority })
      } else if (item.status === 'due') {
        // A trigger that fired in an earlier wake stays due until it is surfaced or suppressed;
        // a later wake without the transient cue/event must not silently drop it.
        outcome = 'due'
        injectionStatus = 'considered'
        suppressionReason = null
        nextCheckAt = null
        dueEntries.push({ item, evaluation, priority })
      } else {
        // Not triggered (yet); the item stays in its active/waiting status.
        injectionStatus = 'not_considered'
        suppressionReason = null
      }

      this._updateItemState(item.id, {
        triggerStatus: evaluation.triggerStatus,
        injectionStatus,
        suppressionReason,
        lastEvaluatedAt: now,
        lastEvaluatedWakeId: wakeId,
        nextCheckAt,
        statusBeforeDue,
      }, now)
      results.push({ item, outcome, evaluation, reason })
    }

    // Budget: due but not injected this turn is suppressed with a reason, never silently dropped.
    const limit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : Infinity
    dueEntries.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority
      const aDue = a.evaluation.nextCheckAt ?? a.item.due_at ?? a.item.created_at ?? 0
      const bDue = b.evaluation.nextCheckAt ?? b.item.due_at ?? b.item.created_at ?? 0
      if (aDue !== bDue) return aDue - bDue
      return (a.item.created_at ?? 0) - (b.item.created_at ?? 0) || String(a.item.id).localeCompare(String(b.item.id))
    })
    const selected = dueEntries.slice(0, limit)
    const suppressedEntries = dueEntries.slice(limit)
    for (const entry of suppressedEntries) {
      const state = this._ensureItemState(entry.item, now)
      this._restoreStatus(entry.item, state)
      this._updateItemState(entry.item.id, {
        injectionStatus: 'suppressed',
        suppressionReason: 'deferred_budget',
        nextCheckAt: now,
        statusBeforeDue: null,
      }, now)
      const result = results.find((candidate) => candidate.item.id === entry.item.id)
      if (result) result.outcome = 'suppressed'
    }

    for (const result of results) {
      this.db.prepare(`INSERT OR IGNORE INTO wake_scheduler_item_evals
        (wake_id, prospective_id, subject_id, trigger_status, outcome, reason, evaluated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        wakeId, result.item.id, subjectId, result.evaluation.triggerStatus, result.outcome, result.reason, now)
    }

    const candidates = selected.map((entry) => ({
      id: entry.item.id,
      subjectId,
      content: entry.item.content,
      triggerType: entry.evaluation.type ?? null,
      dueAt: entry.item.due_at ?? null,
      priority: entry.priority,
      wakeId,
      status: 'due',
    }))

    return {
      candidates,
      suppressed: suppressedEntries.map((entry) => ({ itemId: entry.item.id, reason: 'deferred_budget', wakeId })),
      expired,
      failed,
      evaluated: results.length,
    }
  }

  // ------------------------------------------------------------------- wake runs

  _duplicateResult(run, extra = {}) {
    return {
      wakeId: run.wakeId,
      duplicate: true,
      status: run.status,
      kind: run.kind,
      catchUp: run.catchUp,
      missedOccurrences: run.missedOccurrences,
      errorCode: run.errorCode ?? null,
      errorMessage: run.errorMessage ?? null,
      candidates: [],
      suppressed: [],
      expired: [],
      failed: [],
      duplicateOf: {
        status: run.status,
        candidateIds: run.result?.candidateIds ?? [],
        suppressedIds: run.result?.suppressedIds ?? [],
        expiredIds: run.result?.expiredIds ?? [],
        failedIds: run.result?.failedIds ?? [],
        finishedAt: run.finishedAt ?? null,
      },
      ...extra,
    }
  }

  _finishRun(wakeId, { status, errorCode = null, errorMessage = null, at, candidates = [], suppressed = [], expired = [], failed = [], evaluated = 0, missedOccurrences = null } = {}) {
    const existing = this.getRun(wakeId)
    const startedAt = existing?.startedAt ?? at
    const result = {
      candidateIds: candidates.map((entry) => (typeof entry === 'string' ? entry : entry.id)),
      suppressedIds: suppressed.map((entry) => (typeof entry === 'string' ? entry : entry.itemId ?? entry.id)),
      expiredIds: expired,
      failedIds: failed.map((entry) => (typeof entry === 'string' ? entry : entry.itemId)),
      evaluated,
    }
    if (missedOccurrences !== null) {
      this.db.prepare(`UPDATE wake_scheduler_runs SET missed_occurrences = ? WHERE wake_id = ?`).run(missedOccurrences, wakeId)
    }
    this.db.prepare(`UPDATE wake_scheduler_runs SET status = ?, finished_at = ?, duration_ms = ?, candidate_count = ?, suppressed_count = ?,
      expired_count = ?, failed_count = ?, error_code = ?, error_message = ?, result_json = ? WHERE wake_id = ?`).run(
      status, at, Math.max(0, at - startedAt), candidates.length, suppressed.length, expired.length, failed.length,
      errorCode, errorMessage, JSON.stringify(result), wakeId)
  }

  /**
   * Execute one wake exactly once for a given wake_id.
   * Returns { wakeId, duplicate, status, candidates, suppressed, expired, failed, ... }.
   * A duplicate call never re-evaluates and never returns fresh candidates.
   */
  async runWake({ subjectId, wakeId = null, source = 'manual', kind = 'manual', now = this.now(), cue = null, event = null, budget = this.defaultBudget, catchUp = false, catchUpFrom = null, missedOccurrences = 0 } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.runWake requires subjectId')
    const at = now
    const id = wakeId ?? `wake:${subjectId}:${kind}:${at}`
    const lifecycleBlock = this._lifecycleBlock(subjectId)
    if (lifecycleBlock) {
      return { wakeId: id, skipped: true, reason: `lifecycle_${lifecycleBlock}`, duplicate: false, catchUp: Boolean(catchUp), candidates: [], suppressed: [], expired: [], failed: [] }
    }

    const existing = this.getRun(id)
    if (existing) {
      if (existing.status === 'running' && at - existing.startedAt > this.leaseMs) {
        // A previous process died mid-run. The wake is consumed once: mark it failed, never replay it.
        this._finishRun(id, { status: 'failed', errorCode: 'stale_run_abandoned', errorMessage: 'previous wake run did not finish within lease', at })
        this.recordFailure({ subjectId, wakeId: id, stage: 'run_wake', errorCode: 'stale_run_abandoned', at })
        this._audit(subjectId, 'wake_run_abandoned', { wakeId: id, errorCode: 'stale_run_abandoned' })
        return this._duplicateResult(this.getRun(id), { recovered: true })
      }
      return this._duplicateResult(existing)
    }
    // wake_id recorded through LifeStore.recordWake by another path is already an accepted wake.
    if (this.db.prepare('SELECT 1 AS x FROM wake_events WHERE id = ?').get(id)) {
      return { wakeId: id, duplicate: true, status: 'duplicate', reason: 'wake_id_already_recorded', candidates: [], suppressed: [], expired: [], failed: [] }
    }

    this.db.prepare(`INSERT INTO wake_scheduler_runs (wake_id, subject_id, source, kind, scheduled_for, catch_up, missed_occurrences, catch_up_from, status, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`).run(
      id, subjectId, source ?? kind, kind, at, catchUp ? 1 : 0, missedOccurrences, catchUpFrom, at)
    if (typeof this.store.recordWake === 'function') {
      this.store.recordWake({ id, subjectId, source: source ?? kind, payload: { kind, catchUp: Boolean(catchUp), missedOccurrences, catchUpFrom }, createdAt: at })
    }

    try {
      const evaluation = this._evaluateSubject(subjectId, { wakeId: id, now: at, cue, event, budget })
      this._finishRun(id, {
        status: 'completed',
        at,
        candidates: evaluation.candidates,
        suppressed: evaluation.suppressed,
        expired: evaluation.expired,
        failed: evaluation.failed,
        evaluated: evaluation.evaluated,
        missedOccurrences: catchUp ? missedOccurrences : null,
      })
      this._audit(subjectId, 'wake_run_completed', {
        wakeId: id, kind, catchUp: Boolean(catchUp), evaluated: evaluation.evaluated,
        candidates: evaluation.candidates.length, suppressed: evaluation.suppressed.length,
        expired: evaluation.expired.length, failed: evaluation.failed.length,
      })
      return {
        wakeId: id, duplicate: false, status: 'completed', kind, catchUp: Boolean(catchUp), missedOccurrences,
        candidates: evaluation.candidates, suppressed: evaluation.suppressed, expired: evaluation.expired,
        failed: evaluation.failed, evaluated: evaluation.evaluated,
      }
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 500)
      this._finishRun(id, { status: 'failed', errorCode: 'wake_run_failed', errorMessage: message, at })
      this.recordFailure({ subjectId, wakeId: id, stage: 'run_wake', errorCode: 'wake_run_failed', errorMessage: message, at })
      this._audit(subjectId, 'wake_run_failed', { wakeId: id, errorCode: 'wake_run_failed' })
      return { wakeId: id, duplicate: false, status: 'failed', kind, errorCode: 'wake_run_failed', errorMessage: message, candidates: [], suppressed: [], expired: [], failed: [] }
    }
  }

  // -------------------------------------------------------------- schedule / catch-up

  _countMissed(subjectId, from, to) {
    let missed = 0
    for (const item of this.store.listProspective(subjectId) ?? []) {
      if (!CHECKABLE_STATUSES.has(item.status)) continue
      const parsed = parseTrigger(item)
      if (parsed.error) continue
      const { trigger, type, args } = parsed
      if (type === 'time') {
        const at = toEpochMs(args.at ?? trigger.at ?? item.due_at)
        if (at !== null && at > from && at <= to) missed += 1
      } else if (type === 'interval') {
        const interval = intervalOf(trigger, args)
        if (!interval) continue
        const next = toEpochMs(item.due_at) ?? ((toEpochMs(item.created_at) ?? from) + interval.periodMs)
        if (next > to) continue
        const first = Math.max(next, from + 1)
        const steps = Math.max(0, Math.ceil((first - next) / interval.periodMs))
        const firstOccurrence = next + steps * interval.periodMs
        if (firstOccurrence <= to) missed += Math.floor((to - firstOccurrence) / interval.periodMs) + 1
      }
    }
    return missed
  }

  /**
   * Startup / restart catch-up. For the window (last_tick_at, now] exactly one catch-up wake is
   * created, with a wake_id derived from the previous checkpoint. Re-running after a crash before
   * the checkpoint advanced hits the same wake_id and becomes a duplicate, so catch-up runs once.
   *
   * A failed catch-up attempt is consumed as well (recorded in wake_scheduler_failures and never
   * replayed under the same wake_id). Items it did not manage to evaluate stay active/waiting in
   * the store, so the next regular wake evaluates them again and marks them due; nothing is
   * dropped, but the failed attempt does not advance any due state on its own.
   */
  async catchUp({ subjectId, now = this.now(), wakeId = null, cue = null, event = null, budget = this.defaultBudget, source = 'scheduler' } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.catchUp requires subjectId')
    const lifecycleBlock = this._lifecycleBlock(subjectId)
    if (lifecycleBlock) {
      return { wakeId: null, skipped: true, reason: `lifecycle_${lifecycleBlock}`, duplicate: false, catchUp: false, candidates: [], suppressed: [], expired: [], failed: [] }
    }
    const meta = this._meta(subjectId)
    const from = meta?.last_tick_at ?? null
    if (from === null) {
      // First ever run has no missed window; evaluate normally and start the checkpoint.
      return this.tick({ subjectId, wakeId, now, cue, event, budget, source, allowCatchUp: false })
    }
    if (now <= from) {
      return { wakeId: meta.last_wake_id ?? null, skipped: true, reason: 'no_elapsed_window', duplicate: false, catchUp: false, candidates: [], suppressed: [], expired: [], failed: [] }
    }
    const id = wakeId ?? `wake:${subjectId}:catchup:${from}`
    let missed = 0
    try {
      missed = this._countMissed(subjectId, from, now)
    } catch (error) {
      // Counting is informational; the run below will surface a broken store as a failed wake.
      this.recordFailure({ subjectId, wakeId: id, stage: 'catch_up_count', errorCode: 'missed_count_failed', errorMessage: String(error?.message ?? error), at: now })
    }
    const result = await this.runWake({
      subjectId, wakeId: id, source, kind: 'catch_up', now, cue, event, budget,
      catchUp: true, catchUpFrom: from, missedOccurrences: missed,
    })
    if (!result.skipped) {
      this._advanceMeta(subjectId, {
        lastTickAt: now,
        lastWakeId: id,
        outcome: result.duplicate ? 'duplicate' : (result.status ?? 'unknown'),
      }, now)
    }
    return { ...result, catchUp: true, missedOccurrences: missed, checkpointedAt: result.skipped ? null : now }
  }

  /**
   * Regular scheduling tick. Advances the per-subject checkpoint; when the gap since the last
   * tick exceeds `catchUpAfterMs` it hands over to catchUp() so a restart gap produces one wake.
   */
  async tick({ subjectId, wakeId = null, now = this.now(), cue = null, event = null, budget = this.defaultBudget, source = 'scheduler', allowCatchUp = true } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.tick requires subjectId')
    const lifecycleBlock = this._lifecycleBlock(subjectId)
    if (lifecycleBlock) {
      return { wakeId: null, skipped: true, reason: `lifecycle_${lifecycleBlock}`, duplicate: false, catchUp: false, candidates: [], suppressed: [], expired: [], failed: [] }
    }
    const meta = this._meta(subjectId)
    const from = meta?.last_tick_at ?? null
    if (from === null) {
      const id = wakeId ?? `wake:${subjectId}:tick:${now}`
      const result = await this.runWake({ subjectId, wakeId: id, source, kind: 'tick', now, cue, event, budget, catchUp: false })
      if (!result.skipped) {
        this._advanceMeta(subjectId, { lastTickAt: now, lastWakeId: id, outcome: result.status ?? 'unknown' }, now)
      }
      return { ...result, catchUp: false, missedOccurrences: 0, checkpointedAt: result.skipped ? null : now }
    }
    const gap = now - from
    if (gap <= 0) {
      const id = wakeId ?? `wake:${subjectId}:tick:${now}`
      const result = await this.runWake({ subjectId, wakeId: id, source, kind: 'tick', now, cue, event, budget, catchUp: false })
      return { ...result, catchUp: false, missedOccurrences: 0 }
    }
    if (allowCatchUp && gap > this.catchUpAfterMs) {
      return this.catchUp({ subjectId, now, wakeId, cue, event, budget, source })
    }
    const id = wakeId ?? `wake:${subjectId}:tick:${now}`
    const result = await this.runWake({ subjectId, wakeId: id, source, kind: 'tick', now, cue, event, budget, catchUp: false })
    if (!result.skipped) {
      this._advanceMeta(subjectId, { lastTickAt: now, lastWakeId: id, outcome: result.status ?? 'unknown' }, now)
    }
    return { ...result, catchUp: false, missedOccurrences: 0, checkpointedAt: result.skipped ? null : now }
  }

  // ------------------------------------------------------------ event / message wakes

  async notifyEvent({ subjectId, eventType, eventId = null, payload = {}, now = this.now(), budget = this.defaultBudget } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.notifyEvent requires subjectId')
    if (typeof eventType !== 'string' || eventType.length === 0) throw new Error('WakeScheduler.notifyEvent requires eventType')
    const id = `wake:${subjectId}:event:${eventId ?? randomUUID()}`
    return this.runWake({ subjectId, wakeId: id, source: 'event', kind: 'event', now, event: { type: eventType, payload }, budget, catchUp: false })
  }

  async notifyUserMessage({ subjectId, text, messageId = null, now = this.now(), budget = this.defaultBudget } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.notifyUserMessage requires subjectId')
    const id = `wake:${subjectId}:message:${messageId ?? randomUUID()}`
    return this.runWake({ subjectId, wakeId: id, source: 'user_message', kind: 'user_message', now, cue: text ?? '', budget, catchUp: false })
  }

  // -------------------------------------------------------------- surfacing (injection)

  /**
   * Called AFTER a candidate was actually injected into the working context.
   * due -> surfaced (one-shot) or due -> active with the next due_at (interval).
   * Idempotent per (wake_id, item_id): a second confirmation is skipped.
   */
  confirmSurfaced({ subjectId, wakeId = null, itemIds = [], at = this.now() } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.confirmSurfaced requires subjectId')
    const applied = []
    const skipped = []
    for (const itemId of itemIds ?? []) {
      const item = this.db.prepare('SELECT * FROM prospective_items WHERE id = ? AND subject_id = ?').get(itemId, subjectId)
      if (!item) { skipped.push({ itemId, reason: 'not_found' }); continue }
      if (item.status !== 'due') { skipped.push({ itemId, reason: 'not_due', status: item.status }); continue }
      if (wakeId !== null) {
        const evaluated = this.db.prepare('SELECT 1 AS x FROM wake_scheduler_item_evals WHERE wake_id = ? AND prospective_id = ?').get(wakeId, itemId)
        if (!evaluated) { skipped.push({ itemId, reason: 'not_evaluated_in_wake' }); continue }
      }
      const state = this._ensureItemState(item, at)
      if (wakeId !== null && state.lastInjectedWakeId === wakeId && state.injectionStatus === 'injected') {
        skipped.push({ itemId, reason: 'already_surfaced' })
        continue
      }
      const parsed = parseTrigger(item)
      let nextDueAt = null
      let triggerType = null
      if (!parsed.error) {
        triggerType = parsed.type
        if (parsed.type === 'interval') {
          const interval = intervalOf(parsed.trigger, parsed.args)
          if (interval) {
            const base = Math.max(Number(item.due_at ?? at), at)
            nextDueAt = base + interval.periodMs
            this.store.setProspectiveDue(item.id, nextDueAt, 'active')
          } else {
            this.store.setProspectiveStatus(item.id, 'surfaced')
          }
        } else {
          this.store.setProspectiveStatus(item.id, 'surfaced')
        }
      } else {
        this.store.setProspectiveStatus(item.id, 'surfaced')
      }
      const surfaceCount = (state.surfaceCount ?? 0) + 1
      this._updateItemState(item.id, {
        injectionStatus: 'injected',
        suppressionReason: null,
        lastInjectedAt: at,
        lastInjectedWakeId: wakeId,
        lastSurfacedAt: at,
        surfaceCount,
        nextCheckAt: nextDueAt,
        statusBeforeDue: null,
      }, at)
      if (wakeId !== null) {
        this.db.prepare(`UPDATE wake_scheduler_item_evals SET outcome = 'surfaced' WHERE wake_id = ? AND prospective_id = ?`).run(wakeId, itemId)
      }
      applied.push({ itemId, triggerType, nextDueAt, surfaceCount })
    }
    if (applied.length > 0) this._audit(subjectId, 'prospective_surfaced', { count: applied.length, wakeId })
    return { applied, skipped }
  }

  // ------------------------------------------------------------- action idempotency

  getAction(actionIdempotencyKey) {
    const key = typeof actionIdempotencyKey === 'string' ? actionIdempotencyKey.trim() : ''
    if (key.length === 0) return null
    const row = this.db.prepare('SELECT * FROM wake_scheduler_actions WHERE action_key = ?').get(key)
    if (!row) return null
    return {
      actionKey: row.action_key, subjectId: row.subject_id, wakeId: row.wake_id, itemId: row.item_id, action: row.action,
      status: row.status, authorizationRef: row.authorization_ref, resultRef: row.result_ref, errorCode: row.error_code,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  /**
   * At-most-once claim for a side effect. Any existing key (started / completed / failed)
   * denies a second execution; retrying after an ambiguous failure needs a NEW key.
   * `requireAuthorization` additionally refuses external actions without a C-08 reference.
   */
  claimAction({ subjectId, actionIdempotencyKey, wakeId = null, itemId = null, action = 'unspecified', authorizationRef = null, at = this.now(), requireAuthorization = false } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.claimAction requires subjectId')
    const key = typeof actionIdempotencyKey === 'string' ? actionIdempotencyKey.trim() : ''
    if (key.length === 0) {
      this.recordFailure({ subjectId, wakeId, stage: 'action', itemId, actionKey: null, errorCode: 'missing_action_idempotency_key', at })
      return { allowed: false, reason: 'missing_action_idempotency_key' }
    }
    if (requireAuthorization && (typeof authorizationRef !== 'string' || authorizationRef.length === 0)) {
      this.recordFailure({ subjectId, wakeId, stage: 'action', itemId, actionKey: key, errorCode: 'authorization_required', at })
      return { allowed: false, reason: 'authorization_required', actionIdempotencyKey: key }
    }
    const existing = this.getAction(key)
    if (existing) {
      this._audit(subjectId, 'wake_action_duplicate_denied', { actionKey: key, existingStatus: existing.status })
      return {
        allowed: false, reason: 'duplicate_action_idempotency_key', actionIdempotencyKey: key,
        existing: { status: existing.status, wakeId: existing.wakeId, itemId: existing.itemId, resultRef: existing.resultRef },
      }
    }
    this.db.prepare(`INSERT INTO wake_scheduler_actions (action_key, subject_id, wake_id, item_id, action, status, authorization_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'started', ?, ?, ?)`).run(key, subjectId, wakeId, itemId, action ?? 'unspecified', authorizationRef, at, at)
    this._audit(subjectId, 'wake_action_claimed', { actionKey: key, action: action ?? 'unspecified', wakeId, itemId })
    return { allowed: true, first: true, actionIdempotencyKey: key, status: 'started' }
  }

  completeAction(actionIdempotencyKey, { resultRef = null, at = this.now() } = {}) {
    const key = typeof actionIdempotencyKey === 'string' ? actionIdempotencyKey.trim() : ''
    if (key.length === 0) return { ok: false, reason: 'missing_action_idempotency_key' }
    const existing = this.getAction(key)
    if (!existing) return { ok: false, reason: 'not_found' }
    if (existing.status === 'completed') return { ok: true, alreadyCompleted: true, actionIdempotencyKey: key }
    if (existing.status !== 'started') return { ok: false, reason: `action_${existing.status}` }
    this.db.prepare(`UPDATE wake_scheduler_actions SET status = 'completed', result_ref = ?, updated_at = ? WHERE action_key = ?`).run(resultRef, at, key)
    this._audit(existing.subjectId, 'wake_action_completed', { actionKey: key })
    return { ok: true, actionIdempotencyKey: key, status: 'completed', resultRef }
  }

  failAction(actionIdempotencyKey, { errorCode = 'action_failed', errorMessage = null, at = this.now() } = {}) {
    const key = typeof actionIdempotencyKey === 'string' ? actionIdempotencyKey.trim() : ''
    if (key.length === 0) return { ok: false, reason: 'missing_action_idempotency_key' }
    const existing = this.getAction(key)
    if (!existing) return { ok: false, reason: 'not_found' }
    if (existing.status === 'failed') return { ok: true, alreadyFailed: true, actionIdempotencyKey: key }
    if (existing.status !== 'started') return { ok: false, reason: `action_${existing.status}` }
    this.db.prepare(`UPDATE wake_scheduler_actions SET status = 'failed', error_code = ?, updated_at = ? WHERE action_key = ?`).run(String(errorCode), at, key)
    this.recordFailure({ subjectId: existing.subjectId, wakeId: existing.wakeId, stage: 'action', itemId: existing.itemId, actionKey: key, errorCode, errorMessage, at })
    this._audit(existing.subjectId, 'wake_action_failed', { actionKey: key, errorCode: String(errorCode) })
    return { ok: true, actionIdempotencyKey: key, status: 'failed', errorCode: String(errorCode) }
  }

  // ------------------------------------------------------- wake_queue integration

  scheduleWake({ subjectId, wakeId = null, dueAt = this.now(), id = null } = {}) {
    if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('WakeScheduler.scheduleWake requires subjectId')
    if (typeof this.store.enqueueWake !== 'function') throw new Error('store does not support wake_queue.enqueueWake')
    const wid = wakeId ?? `wake:${subjectId}:scheduled:${dueAt}`
    const rowId = id ?? wid
    this.store.enqueueWake({ id: rowId, subjectId, wakeId: wid, dueAt })
    return { id: rowId, wakeId: wid, dueAt }
  }

  async drainDueWakes({ now = this.now(), limit = 20, cue = null, event = null, budget = this.defaultBudget } = {}) {
    if (typeof this.store.drainWakes !== 'function' || typeof this.store.completeWake !== 'function') {
      throw new Error('store does not support wake_queue.drainWakes/completeWake')
    }
    const rows = this.store.drainWakes(now, limit) ?? []
    const results = []
    for (const row of rows) {
      const wid = row.wake_id ?? row.id
      const result = await this.runWake({ subjectId: row.subject_id, wakeId: wid, source: 'queue', kind: 'queued', now, cue, event, budget, catchUp: false })
      if (result.skipped) {
        // Keep the queue row pending: a paused/archived subject must not lose its queued wakes.
        results.push({ queueId: row.id, wakeId: wid, skipped: true, reason: result.reason })
        continue
      }
      const queueStatus = result.status === 'failed' ? 'failed' : 'done'
      this.store.completeWake(row.id, queueStatus)
      results.push({ queueId: row.id, wakeId: wid, status: result.status, duplicate: Boolean(result.duplicate), queueStatus })
    }
    return results
  }
}

export default WakeScheduler
