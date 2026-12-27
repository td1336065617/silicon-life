/**
 * heartbeat.mjs — v0.9 batch 5 (FR-37; NFR-15/17/18): the production caller
 * for `WakeScheduler.tick/catchUp`.
 *
 * It rides the capture 5-minute `runPolicy` and the 5-second startup tick
 * (no new process). A tick is BUDGETED: it first reads (never writes) whether
 * there is anything to wake for —
 *   (a) a prospective item due in `(lastTick, now]`, a due retry, or a pending
 *       `wake_queue` row, or
 *   (b) the gap since the last tick exceeds `catchUpAfterMs` (>= 15 minutes) —
 * and when neither holds it writes NO wake row at all (no `wake_events`, no
 * `wake_scheduler_runs`). It only advances the meta checkpoint so liveness
 * stays visible and an idle loop does not trigger a fresh catch-up.
 *
 * When there is work, it calls `wakeScheduler.tick({ subjectId, wakeId:
 * 'tick:<subject>:<bucket>', source:'heartbeat', allowCatchUp:true })` inside
 * the cross-process writer lease (lease wait <= 200ms; busy -> next tick).
 * The wake id lands in the `wake_events` primary key, so a second tick in the
 * same 5-minute bucket is a duplicate. `tick` only marks items due (the
 * pre-step `runWake` still injects and confirms them); a tick never messages
 * anyone, never calls a model and never invents reminder wording.
 *
 * A refused reminder (host does not allow proactive delivery, owner dismisses
 * it) is kept, not lost: `rejectProspectiveReminder` schedules 1h -> 6h -> 24h
 * retries and marks the item `expired` after the third retry is used up. The
 * item is parked as `deferred` in between so neither the pre-step nor the
 * scheduler surfaces it early; `releaseDueRetries` (inside the lease, before
 * `tick`) re-activates it when the backoff has elapsed.
 *
 * Failures (lease/DB busy) log `heartbeat/skip` and count consecutively in
 * `<root>/heartbeat-state.json`; three in a row pause the heartbeat until an
 * owner resets it (`resetHeartbeatPause`). The switch `LIFE_HEARTBEAT_ENABLED`
 * defaults to 0: with it off no tick runs and the pre-step path is unchanged.
 * Reminder/retry wording is tone-only: `scanNudgeText` rejects "你怎么还没回 /
 * 你答应过 / 别再拖"-style urgency.
 */
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { writePrivateJsonAtomic } from './budget.mjs'
import { readProcessSwitches, readProcessesNoticeSeen } from './process-runner.mjs'

export const HEARTBEAT = Object.freeze({
  bucketMs: 300000,
  catchUpAfterMs: 900000,
  leaseWaitMs: 200,
  maxSurfacesPerWake: 5,
  retryBackoffMs: Object.freeze([3600000, 21600000, 86400000]),
  pauseAfterFailures: 3,
})

export const HEARTBEAT_STATE_FILE = 'heartbeat-state.json'
export const HEARTBEAT_STATE_VERSION = 1
export const HEARTBEAT_SKIP_EVENT = 'heartbeat/skip'

/** Urgency wording that must never enter a reminder or retry line (R14). */
export const NUDGE_PATTERNS = Object.freeze([
  /你怎么还没回/,
  /你怎么还不/,
  /你答应过/,
  /别再拖/,
  /为什么还没回/,
])

/** Returns `{ ok, issues }`; never throws. */
export function scanNudgeText(text) {
  const body = typeof text === 'string' ? text : String(text ?? '')
  const issues = []
  for (const pattern of NUDGE_PATTERNS) {
    if (pattern.test(body)) issues.push({ code: 'nudge_text' })
  }
  return { ok: issues.length === 0, issues }
}

/** 5-minute bucket id: `floor(now / 300000)`. */
export function heartbeatBucket(now = Date.now()) {
  const ms = Number(now)
  if (!Number.isFinite(ms)) return 0
  return Math.floor(ms / HEARTBEAT.bucketMs)
}

export function heartbeatStatePath(root) {
  return typeof root === 'string' && root.length > 0 ? join(root, HEARTBEAT_STATE_FILE) : null
}

/** Read `<root>/heartbeat-state.json` (missing/corrupt -> empty state). */
export function readHeartbeatState(root) {
  const path = heartbeatStatePath(root)
  if (path === null) return { exists: false, corrupt: false, state: {} }
  if (!existsSync(path)) return { exists: false, corrupt: false, state: {} }
  let parsed
  try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { return { exists: true, corrupt: true, state: {} } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || (parsed.version !== undefined && parsed.version !== HEARTBEAT_STATE_VERSION)) {
    return { exists: true, corrupt: true, state: {} }
  }
  return { exists: true, corrupt: false, state: parsed }
}

/** Merge-write the heartbeat failure/pause state (0600, tmp+rename). */
export function writeHeartbeatState(root, patch = {}, { now = Date.now() } = {}) {
  if (typeof root !== 'string' || root.length === 0) return null
  const current = readHeartbeatState(root)
  const base = current.corrupt ? {} : { ...current.state }
  const next = {
    ...base,
    version: HEARTBEAT_STATE_VERSION,
    consecutiveFailures: Math.max(0, Number(patch.consecutiveFailures ?? base.consecutiveFailures ?? 0) || 0),
    paused: patch.paused === undefined ? base.paused === true : patch.paused === true,
    pausedAt: patch.pausedAt === undefined ? (base.pausedAt ?? null) : patch.pausedAt,
    lastSkipAt: patch.lastSkipAt === undefined ? (base.lastSkipAt ?? null) : patch.lastSkipAt,
    lastSkipReason: patch.lastSkipReason === undefined ? (base.lastSkipReason ?? null) : patch.lastSkipReason,
    lastSkipCode: patch.lastSkipCode === undefined ? (base.lastSkipCode ?? null) : patch.lastSkipCode,
    lastOkAt: patch.lastOkAt === undefined ? (base.lastOkAt ?? null) : patch.lastOkAt,
    lastResult: patch.lastResult === undefined ? (base.lastResult ?? null) : patch.lastResult,
    updatedAt: now,
  }
  writePrivateJsonAtomic(root, HEARTBEAT_STATE_FILE, next)
  return next
}

/** Owner recovery from the 3-failure pause. */
export function resetHeartbeatPause(root, { now = Date.now() } = {}) {
  return writeHeartbeatState(root, {
    consecutiveFailures: 0, paused: false, pausedAt: null, lastSkipReason: null, lastSkipCode: null,
  }, { now })
}

function readLifecycle(store, subjectId) {
  try {
    if (typeof store?.getLifecycle === 'function') return store.getLifecycle(subjectId) ?? null
    if (store?.db) return store.db.prepare('SELECT * FROM lifecycle_states WHERE subject_id = ?').get(subjectId) ?? null
  } catch { /* missing table: treated as unknown */ }
  return null
}

/**
 * Read-only work check (never writes):
 *  - a prospective item whose `due_at` fell in `(lastTickAt, now]` and is still
 *    actionable (`active` / `waiting` / `due`);
 *  - a `deferred` reminder whose retry backoff has elapsed (`due_at <= now`);
 *  - any pending `wake_queue` row.
 * Returns a boolean.
 */
export function hasHeartbeatWork({ store, subjectId = 'default', now = Date.now(), lastTickAt = null } = {}) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return false
  try {
    const due = db.prepare(`SELECT 1 AS x FROM prospective_items
      WHERE subject_id = ? AND status IN ('active', 'waiting', 'due')
        AND due_at IS NOT NULL AND due_at <= ? AND (? IS NULL OR due_at > ?)
      LIMIT 1`).get(subjectId, now, lastTickAt, lastTickAt)
    if (due) return true
  } catch { /* table missing: no work */ }
  try {
    const retry = db.prepare(`SELECT 1 AS x FROM prospective_items
      WHERE subject_id = ? AND status = 'deferred' AND due_at IS NOT NULL AND due_at <= ?
      LIMIT 1`).get(subjectId, now)
    if (retry) return true
  } catch { /* ignore */ }
  try {
    const queued = db.prepare("SELECT 1 AS x FROM wake_queue WHERE subject_id = ? AND status = 'pending' LIMIT 1").get(subjectId)
    if (queued) return true
  } catch { /* ignore */ }
  return false
}

/**
 * Re-activate parked reminders whose retry time has come. Called inside the
 * lease right before `tick`. Returns how many items were released.
 */
export function releaseDueRetries({ store, subjectId = 'default', now = Date.now() } = {}) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return 0
  let rows = []
  try {
    rows = db.prepare(`SELECT id FROM prospective_items
      WHERE subject_id = ? AND status = 'deferred' AND due_at IS NOT NULL AND due_at <= ?
      ORDER BY due_at, id LIMIT 50`).all(subjectId, now)
  } catch { return 0 }
  let released = 0
  for (const row of rows) {
    const changes = db.prepare(`UPDATE prospective_items SET status = 'active', updated_at = ?
      WHERE id = ? AND subject_id = ? AND status = 'deferred'`).run(now, row.id, subjectId).changes
    if (Number(changes) === 1) released += 1
  }
  return released
}

function rejectionAttempts(db, itemId, stateRow) {
  // The scheduler's failure log survives item-state rewrites between retries.
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM wake_scheduler_failures WHERE item_id = ? AND stage = 'rejected'").get(itemId)
    const count = Number(row?.n) || 0
    if (count > 0) return count
  } catch { /* failure table unavailable: fall back to the item state */ }
  const match = /^rejected:(\d+)$/.exec(String(stateRow?.suppression_reason ?? ''))
  return match ? Number(match[1]) : 0
}

/**
 * Record that a visible reminder was refused (host has no proactive channel,
 * or the owner dismissed it). Retries are bounded: 1h, 6h, 24h, then
 * `expired`. The item is parked as `deferred` with `due_at = retryAt` so
 * neither the pre-step nor the scheduler re-surfaces it early. Attempts live
 * on the scheduler's own item-state row (`suppression_reason`), no new table.
 */
export function rejectProspectiveReminder({ store, subjectId = 'default', itemId, now = Date.now() } = {}) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return { ok: false, reason: 'store_required' }
  if (typeof itemId !== 'string' || itemId.length === 0) return { ok: false, reason: 'item_required' }
  const item = db.prepare('SELECT * FROM prospective_items WHERE id = ? AND subject_id = ?').get(itemId, subjectId)
  if (!item) return { ok: false, reason: 'not_found' }
  if (!['active', 'waiting', 'due', 'surfaced'].includes(item.status)) {
    return { ok: false, reason: 'not_rejectable', status: item.status }
  }
  let state = null
  try { state = db.prepare('SELECT * FROM wake_scheduler_item_state WHERE prospective_id = ?').get(itemId) ?? null }
  catch { state = null }
  const attempts = rejectionAttempts(db, itemId, state) + 1
  const backoffs = HEARTBEAT.retryBackoffMs
  if (attempts > backoffs.length) {
    db.prepare("UPDATE prospective_items SET status = 'expired', updated_at = ? WHERE id = ? AND subject_id = ?")
      .run(now, itemId, subjectId)
    if (state) {
      try {
        db.prepare(`UPDATE wake_scheduler_item_state SET injection_status = 'suppressed',
          suppression_reason = 'rejected_expired', next_check_at = NULL, updated_at = ? WHERE prospective_id = ?`)
          .run(now, itemId)
      } catch { /* item state is best effort */ }
    }
    return { ok: true, expired: true, attempts, nextRetryAt: null, backoffMs: null }
  }
  const backoffMs = backoffs[attempts - 1]
  const nextRetryAt = now + backoffMs
  try {
    db.prepare(`INSERT INTO wake_scheduler_failures (id, subject_id, wake_id, stage, item_id, action_key, error_code, error_message, at)
      VALUES (?, ?, NULL, 'rejected', ?, NULL, 'reminder_rejected', NULL, ?)`)
      .run(`wake-failure:${randomUUID()}`, subjectId, itemId, now)
  } catch { /* failure log is best effort */ }
  db.prepare("UPDATE prospective_items SET status = 'deferred', due_at = ?, updated_at = ? WHERE id = ? AND subject_id = ?")
    .run(nextRetryAt, now, itemId, subjectId)
  if (state) {
    try {
      db.prepare(`UPDATE wake_scheduler_item_state SET injection_status = 'suppressed', suppression_reason = ?,
        next_check_at = ?, updated_at = ? WHERE prospective_id = ?`).run(`rejected:${attempts}`, nextRetryAt, now, itemId)
    } catch { /* item state is best effort */ }
  }
  return { ok: true, expired: false, attempts, nextRetryAt, backoffMs }
}

/**
 * Build the heartbeat tick. Returns `heartbeatTick({ now? })` with:
 *   `{ ran, skipped, reason, bucket, wakeId, duplicate, catchUp,
 *      consecutiveFailures, paused, lastTickAt }`
 * `skipped ∈ { skipped_disabled, skipped_notice, skipped_lifecycle,
 *   skipped_paused, skipped_no_work, skipped_busy, skipped_lease }`.
 */
export function createHeartbeat({
  store, root = null, subjectId = 'default', wakeScheduler,
  env = process.env, clock = () => Date.now(), log = () => {}, runLeased,
} = {}) {
  if (!store || !store.db || typeof store.db.prepare !== 'function') {
    throw new TypeError('createHeartbeat requires a LifeStore-compatible store')
  }
  if (!wakeScheduler || typeof wakeScheduler.tick !== 'function') {
    throw new TypeError('createHeartbeat requires a WakeScheduler')
  }
  // This volume takes a catch-up threshold of at least 15 minutes (even if the
  // shared scheduler was constructed with the 5-minute default).
  try {
    const current = Number(wakeScheduler.catchUpAfterMs)
    if (!Number.isFinite(current) || current < HEARTBEAT.catchUpAfterMs) {
      wakeScheduler.catchUpAfterMs = HEARTBEAT.catchUpAfterMs
    }
  } catch { /* a frozen scheduler keeps its own threshold */ }
  const readLastTickAt = (subjectIdValue) => {
    if (typeof wakeScheduler.lastTickAt === 'function') return wakeScheduler.lastTickAt(subjectIdValue)
    try {
      const row = store.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get(subjectIdValue)
      const at = Number(row?.last_tick_at)
      return Number.isFinite(at) && at > 0 ? at : null
    } catch { return null }
  }
  const checkpointNoWork = (now, lastWakeId = null) => {
    try {
      if (typeof wakeScheduler.noteTick === 'function') {
        wakeScheduler.noteTick({ subjectId, now, outcome: 'no_work' })
        return true
      }
    } catch { /* meta checkpoint is best effort */ }
    return false
  }
  let busy = false

  return async function heartbeatTick({ now: suppliedNow = null } = {}) {
    const now = suppliedNow === null || suppliedNow === undefined ? clock() : suppliedNow
    const bucket = heartbeatBucket(now)
    const base = { ran: false, skipped: null, reason: null, bucket, wakeId: null, duplicate: false, catchUp: false }
    const switches = readProcessSwitches({ root, env })
    if (!switches.processes || !switches.heartbeat) {
      return { ...base, skipped: 'skipped_disabled', reason: 'disabled' }
    }
    const notice = readProcessesNoticeSeen(store, subjectId, { root })
    if (!notice.seen) return { ...base, skipped: 'skipped_notice', reason: 'notice_not_seen' }
    const lifecycle = readLifecycle(store, subjectId)
    if (!lifecycle || lifecycle.state !== 'active') {
      return { ...base, skipped: 'skipped_lifecycle', reason: 'lifecycle_not_active' }
    }
    const cached = readHeartbeatState(root)
    const state = cached.corrupt ? {} : cached.state
    if (state.paused === true) {
      return {
        ...base, skipped: 'skipped_paused', reason: 'consecutive_failures', paused: true,
        consecutiveFailures: Number(state.consecutiveFailures) || HEARTBEAT.pauseAfterFailures,
      }
    }
    const lastTickAt = readLastTickAt(subjectId)
    const work = hasHeartbeatWork({ store, subjectId, now, lastTickAt })
    const gapExceeded = lastTickAt !== null && now - lastTickAt > HEARTBEAT.catchUpAfterMs
    if (!work && !gapExceeded) {
      // v0.9 audit fix: a second heartbeat in the same bucket whose wake was
      // already consumed is a duplicate, not "no work". Look for an existing
      // wake run / wake row for this bucket's deterministic wake id.
      const bucketWakeId = `tick:${subjectId}:${bucket}`
      let bucketAlreadyRan = false
      try {
        bucketAlreadyRan = Boolean(wakeScheduler.getRun?.(bucketWakeId))
          || Boolean(store.db?.prepare('SELECT 1 AS x FROM wake_events WHERE id = ?').get(bucketWakeId))
      } catch { bucketAlreadyRan = false }
      if (bucketAlreadyRan) {
        return {
          ...base, skipped: null, reason: 'same_bucket_duplicate', duplicate: true,
          wakeId: bucketWakeId, work: false, gapExceeded: false, lastTickAt: now,
        }
      }
      // Budgeted tick: nothing to wake for and no restart gap -> no wake row.
      // Only the meta checkpoint advances (so an idle loop neither catches up
      // repeatedly nor shows a stale "last tick" in observability).
      checkpointNoWork(now)
      return { ...base, skipped: 'skipped_no_work', reason: 'no_work', work: false, gapExceeded: false, lastTickAt: now }
    }
    if (busy) return { ...base, skipped: 'skipped_busy', reason: 'busy' }
    if (typeof runLeased !== 'function') {
      return { ...base, skipped: 'skipped_lease', reason: 'lease_unavailable', code: 'NO_LEASE_HELPER' }
    }
    busy = true
    const wakeId = `tick:${subjectId}:${bucket}`
    try {
      const leased = await runLeased('capture.heartbeat', async (lease) => {
        if (lease && typeof lease.assertHeld === 'function') lease.assertHeld()
        releaseDueRetries({ store, subjectId, now })
        const result = await wakeScheduler.tick({
          subjectId, wakeId, now, source: 'heartbeat', allowCatchUp: true,
          budget: HEARTBEAT.maxSurfacesPerWake,
        })
        if (lease && typeof lease.assertHeld === 'function') lease.assertHeld()
        return result
      }, { waitMs: HEARTBEAT.leaseWaitMs })
      if (!leased || leased.ok === false) {
        const failures = (Number(state.consecutiveFailures) || 0) + 1
        const paused = failures >= HEARTBEAT.pauseAfterFailures
        try {
          writeHeartbeatState(root, {
            consecutiveFailures: failures, paused, pausedAt: paused ? now : (state.pausedAt ?? null),
            lastSkipAt: now, lastSkipReason: leased?.reason ?? 'lease_unavailable', lastSkipCode: leased?.code ?? null,
          }, { now })
        } catch { /* state file is best effort */ }
        log(HEARTBEAT_SKIP_EVENT, {
          reason: leased?.reason ?? 'lease_unavailable', code: leased?.code ?? null,
          consecutiveFailures: failures, paused, bucket, wakeId,
        })
        return {
          ...base, skipped: 'skipped_lease', reason: leased?.reason ?? 'lease_unavailable',
          code: leased?.code ?? null, consecutiveFailures: failures, paused, wakeId,
        }
      }
      const result = leased.value ?? null
      const schedulerSkipped = result?.skipped === true
      try {
        writeHeartbeatState(root, {
          consecutiveFailures: 0, paused: false, pausedAt: null,
          lastOkAt: schedulerSkipped ? (state.lastOkAt ?? null) : now,
          lastResult: schedulerSkipped ? (state.lastResult ?? null) : (result?.status ?? null),
          lastSkipAt: schedulerSkipped ? now : (state.lastSkipAt ?? null),
          lastSkipReason: schedulerSkipped ? (result?.reason ?? 'scheduler_skipped') : null,
          lastSkipCode: null,
        }, { now })
      } catch { /* state file is best effort */ }
      if (schedulerSkipped) {
        return {
          ...base, skipped: `scheduler_${result?.reason ?? 'skipped'}`, reason: result?.reason ?? null,
          wakeId: result?.wakeId ?? wakeId, lastTickAt: result?.checkpointedAt ?? lastTickAt,
        }
      }
      return {
        ...base, ran: true, wakeId: result?.wakeId ?? wakeId, duplicate: result?.duplicate === true,
        catchUp: result?.catchUp === true, missedOccurrences: result?.missedOccurrences ?? 0,
        candidates: Array.isArray(result?.candidates) ? result.candidates.length : 0,
        suppressed: Array.isArray(result?.suppressed) ? result.suppressed.length : 0,
        lastTickAt: now,
      }
    } catch (error) {
      const failures = (Number(state.consecutiveFailures) || 0) + 1
      const paused = failures >= HEARTBEAT.pauseAfterFailures
      const code = String(error?.code ?? 'HEARTBEAT_ERROR').slice(0, 120)
      try {
        writeHeartbeatState(root, {
          consecutiveFailures: failures, paused, pausedAt: paused ? now : (state.pausedAt ?? null),
          lastSkipAt: now, lastSkipReason: 'error', lastSkipCode: code,
        }, { now })
      } catch { /* state file is best effort */ }
      log(HEARTBEAT_SKIP_EVENT, { reason: 'error', code, consecutiveFailures: failures, paused, bucket, wakeId })
      return { ...base, skipped: 'skipped_lease', reason: 'error', code, consecutiveFailures: failures, paused, wakeId }
    } finally {
      busy = false
    }
  }
}
