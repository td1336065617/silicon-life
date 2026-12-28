/**
 * PR-1 §2.3: one-off cleanup of noise rows in `habit_patterns` (`and -> dsh`).
 *
 * - `findHabitNoise(rows)` is pure and never echoes cue/action text: only
 *   `{id, reason}` + counts leave this module.
 * - `deleteHabitRowsWithTombstone(...)` is the shared helper used by the
 *   `habits-noise --apply` CLI and by `POST /api/habit/delete`: tombstone
 *   first in the deletion ledger (HWM semantics of ledger.mjs), then delete
 *   the exact ids in ONE transaction, then count-only audit.
 *
 * It deliberately does NOT call `executeDeleteInventory` (that is a
 * subject-level full-copy deletion) and does not add a tombstone target kind.
 */
import { randomUUID } from 'node:crypto'
import { habitNoiseReason } from './habit-strength.mjs'
import { Ledger } from './ledger.mjs'

/** Pure: noise rows by token shape only (share cannot be judged from a row). */
export function findHabitNoise(rows = []) {
  const out = []
  for (const row of rows ?? []) {
    if (!row || typeof row !== 'object') continue
    const cueReason = habitNoiseReason(row.cue)
    const actionReason = habitNoiseReason(row.action)
    const reason = cueReason ?? actionReason
    if (reason) out.push({ id: String(row.id), reason })
  }
  return out
}

export function byReason(targets = []) {
  const counts = {}
  for (const target of targets) counts[target.reason] = (counts[target.reason] ?? 0) + 1
  return counts
}

/**
 * Tombstone-first delete of specific habit ids (same subject).
 *
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {string} opts.subjectId
 * @param {string[]} opts.ids
 * @param {string} opts.ledgerPath
 * @param {string} opts.hwmPath
 * @param {number} [opts.now]
 * @param {string} [opts.scope] e.g. 'habit_noise_cleanup' | 'habit_clear'
 * @param {boolean} [opts.transaction=true] open BEGIN IMMEDIATE (CLI); false when the caller already holds a transaction/savepoint
 * @param {(count:number)=>void} [opts.audit] count-only audit callback
 */
export function deleteHabitRowsWithTombstone({
  db, subjectId, ids, ledgerPath, hwmPath, now = Date.now(),
  scope = 'habit_noise_cleanup', transaction = true, audit = null,
} = {}) {
  const targets = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id.length > 0))]
  if (targets.length === 0) return { deleted: 0, tombstoneSeq: null }
  if (typeof ledgerPath !== 'string' || typeof hwmPath !== 'string') {
    throw Object.assign(new Error('habit delete requires ledgerPath and hwmPath'), { code: 'HABIT_LEDGER_REQUIRED' })
  }
  const ledger = new Ledger(ledgerPath, hwmPath)
  let tombstoneSeq
  try {
    tombstoneSeq = ledger.append(JSON.stringify({
      kind: 'tombstone',
      schema: 'life.delete.event.v1',
      entry_id: randomUUID(),
      target_ref: scope === 'habit_clear' ? 'habit_clear' : 'habit_noise_cleanup',
      targets,
      target_kind: 'habit',
      subject_id: subjectId,
      scope,
      authority: 'owner',
      reason: scope === 'habit_clear' ? 'owner_clear' : 'noise_cleanup',
      at: now,
    }))
  } catch (error) {
    try { ledger.close() } catch {}
    throw Object.assign(new Error(`habit tombstone failed: ${error?.message ?? error}`), { code: 'HABIT_TOMBSTONE_FAILED' })
  }
  let deleted = 0
  try {
    if (transaction) db.exec('BEGIN IMMEDIATE')
    const placeholders = targets.map(() => '?').join(',')
    deleted = Number(db.prepare(`DELETE FROM habit_patterns WHERE id IN (${placeholders}) AND subject_id = ?`)
      .run(...targets, subjectId).changes) || 0
    if (deleted !== targets.length) {
      if (transaction) db.exec('ROLLBACK')
      throw Object.assign(new Error(`habit delete mismatch: expected ${targets.length}, deleted ${deleted}`), { code: 'HABIT_DELETE_MISMATCH' })
    }
    if (transaction) db.exec('COMMIT')
  } catch (error) {
    if (transaction) { try { db.exec('ROLLBACK') } catch {} }
    throw error
  } finally {
    try { ledger.close() } catch {}
  }
  if (typeof audit === 'function') {
    try { audit(deleted) } catch { /* audit is best effort */ }
  }
  return { deleted, tombstoneSeq }
}
