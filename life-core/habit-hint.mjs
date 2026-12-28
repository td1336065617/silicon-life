/**
 * habit-hint.mjs — v2.1.0 (FR-64; C-34): rule-template "tendency hint".
 *
 * No model call, no egress, NO episode text: only `habit_patterns` columns and
 * the `result` sidecar (evidenceRefs / evidenceState / context.time_band).
 *
 * Selection rules (design §6.1, fixed):
 *   F1 sidecar.evidenceState==='active' and evidenceRefs non-empty
 *   F2 every evidence ref still exists, not deleted, not guarded, not purged
 *   F3 strength >= 0.6   F4 use_count >= 3   F5 last_used_at >= now - 30d
 *   F6 last_outcome !== 'corrected' and corrected_count === 0
 *   F7 cue/action not noise, length 2..32
 *   F8 cue/action and the final text pass isInstructionLike (false)
 * Sort: strength desc, use_count desc, last_used_at desc, cue asc, action asc
 * → first row only (≤1 per assembly; deterministic for a given turn).
 *
 * Fail-closed: a failed guard read yields 0 hints. The text is a fixed
 * template (zh/en) filled with the two already-filtered tokens + numbers; the
 * whole assembled text is scanned by `isInstructionLike` BEFORE truncation so
 * a truncated splice cannot smuggle an instruction-like string through.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseHabitSidecar, isHabitNoiseToken, habitTimeBand } from './habit-strength.mjs'
import { isInstructionLike } from './trust-gate.mjs'
import { readGuardsFresh } from './recall-guard.mjs'
import { resolveLocale } from './i18n.mjs'
import { HABIT_PROCESS_VERSION } from './process-registry.mjs'

export const HABIT_HINT_LIMITS = Object.freeze({
  minStrength: 0.6,
  minUseCount: 3,
  maxAgeDays: 30,
  bandHigh: 0.8,
  bandMid: 0.65,
  maxChars: 60,
})

const DAY_MS = 24 * 60 * 60 * 1000
const TOKEN_MIN = 2
const TOKEN_MAX = 32
const TIME_BANDS = Object.freeze(['morning', 'forenoon', 'afternoon', 'evening', 'late', 'night'])

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/** Opaque evidence handle: never the bare episode id. */
export function hintEvidenceHandle(subjectId, ref) {
  return `hev_${sha256Hex(`${subjectId}\u0000${ref}`).slice(0, 12)}`
}

function readLocale(root, override) {
  if (typeof override === 'string' && ['zh', 'en'].includes(override)) return override
  try {
    if (typeof root === 'string' && root.length > 0) {
      const path = join(root, 'ui-settings.json')
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8'))
        return resolveLocale(parsed?.locale)
      }
    }
  } catch { /* corrupt settings: fall back to zh */ }
  return resolveLocale(null)
}

function timeBandLabel(band, locale) {
  const normalized = TIME_BANDS.includes(band) ? band : 'night'
  if (locale === 'en') {
    if (normalized === 'forenoon') return 'forenoon'
    if (normalized === 'late') return 'late night'
    return normalized
  }
  if (normalized === 'morning') return '早晨'
  if (normalized === 'forenoon') return '上午'
  if (normalized === 'afternoon') return '下午'
  if (normalized === 'evening') return '晚上'
  return '深夜'
}

function strengthBandLabel(strength, locale) {
  const high = strength >= HABIT_HINT_LIMITS.bandHigh
  const mid = strength >= HABIT_HINT_LIMITS.bandMid
  if (locale === 'en') return high ? 'high' : (mid ? 'medium' : 'low')
  return high ? '高' : (mid ? '中' : '低')
}

function buildHintText({ cue, action, useCount, timeBand, band, locale }) {
  if (locale === 'en') {
    return `Tendency hint (reference only): you often pick "${action}" when "${cue}". Basis: ${useCount}× · ${timeBand} · strength ${band}`
  }
  return `倾向提示（仅供参考）：「${cue}」时你常会选「${action}」。依据：${useCount} 次 · ${timeBand} · 强度${band}`
}

function buildBadge(evidenceCount, locale) {
  if (locale === 'en') return `Source: habit log (${evidenceCount} evidence)`
  return `来源：习惯记录（证据 ${evidenceCount} 条）`
}

/** Shrink cue/action (never the badge, never the fixed template) to fit maxChars. */
function fitHintText(args) {
  let cue = args.cue
  let action = args.action
  let text = buildHintText({ ...args, cue, action })
  let guard = 0
  while (text.length > HABIT_HINT_LIMITS.maxChars && guard < 200) {
    guard += 1
    if (cue.length >= action.length && cue.length > TOKEN_MIN) {
      cue = `${cue.slice(0, Math.max(TOKEN_MIN, cue.length - 1))}…`
    } else if (action.length > TOKEN_MIN) {
      action = `${action.slice(0, Math.max(TOKEN_MIN, action.length - 1))}…`
    } else {
      break
    }
    text = buildHintText({ ...args, cue, action })
  }
  if (text.length > HABIT_HINT_LIMITS.maxChars) text = text.slice(0, HABIT_HINT_LIMITS.maxChars)
  return { text, cue, action }
}

function isGuardHit(guards, ids) {
  const targets = new Set()
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) continue
    targets.add(id)
    const stripped = id.replace(/^(?:episode|memory_entry|entry|candidate|entity|document):/, '')
    if (stripped) targets.add(stripped)
  }
  for (const guard of guards) {
    const targetId = String(guard?.target_id ?? '')
    const targetKind = String(guard?.target_kind ?? '')
    if (!targetId) continue
    if (targets.has(targetId) || targets.has(`${targetKind}:${targetId}`)) return true
    const stripped = targetId.replace(/^(?:episode|memory_entry|entry|candidate|entity|document):/, '')
    if (stripped && targets.has(stripped)) return true
  }
  return false
}

function evidenceRefValid(db, subjectId, ref, guards) {
  if (typeof ref !== 'string' || !ref.startsWith('episode:')) return false
  const episodeId = ref.slice('episode:'.length)
  if (!episodeId) return false
  if (isGuardHit(guards, [`episode:${episodeId}`, episodeId])) return false
  try {
    const row = db.prepare('SELECT id, deleted FROM episodes WHERE id = ? AND subject_id = ?').get(episodeId, subjectId)
    if (!row || Number(row.deleted) === 1) return false
  } catch { return false }
  return true
}

function latestPurgeAt(db, subjectId) {
  try {
    const row = db.prepare(`SELECT MAX(created_at) AS t FROM audit_log
      WHERE subject_id = ? AND event = 'inferences_purged'`).get(subjectId)
    return Number(row?.t) || 0
  } catch { return 0 }
}

function eligibleRow(row, { db, subjectId, now, guards, purgeAt }) {
  const sidecar = parseHabitSidecar(row.result)
  // F1
  if (!sidecar || sidecar.evidenceState !== 'active' || sidecar.guardTouched === true) return null
  if (!Array.isArray(sidecar.evidenceRefs) || sidecar.evidenceRefs.length === 0) return null
  const rowCenter = Number(row.updated_at ?? row.created_at) || 0
  if (purgeAt > 0 && rowCenter > 0 && purgeAt > rowCenter) return null
  // A guard on the habit row itself (target) hides it as well (guard > hint).
  if (isGuardHit(guards, [row.id])) return null
  // F2
  for (const ref of sidecar.evidenceRefs) {
    if (!evidenceRefValid(db, subjectId, ref, guards)) return null
  }
  // F3-F6
  const strength = Number(row.strength) || 0
  const useCount = Number(row.use_count) || 0
  const lastUsedAt = Number(row.last_used_at) || 0
  if (!(strength >= HABIT_HINT_LIMITS.minStrength)) return null
  if (!(useCount >= HABIT_HINT_LIMITS.minUseCount)) return null
  if (!(lastUsedAt >= Number(now) - HABIT_HINT_LIMITS.maxAgeDays * DAY_MS)) return null
  if (row.last_outcome === 'corrected') return null
  if ((Number(row.corrected_count) || 0) !== 0) return null
  // F7
  const cue = typeof row.cue === 'string' ? row.cue : ''
  const action = typeof row.action === 'string' ? row.action : ''
  if (cue.length < TOKEN_MIN || cue.length > TOKEN_MAX || action.length < TOKEN_MIN || action.length > TOKEN_MAX) return null
  if (isHabitNoiseToken(cue) || isHabitNoiseToken(action)) return null
  // F8
  if (isInstructionLike(cue) || isInstructionLike(action)) return null
  const storedBand = sidecar.context && typeof sidecar.context === 'object' ? sidecar.context.time_band : null
  const timeBand = TIME_BANDS.includes(storedBand) ? storedBand : habitTimeBand(lastUsedAt)
  return { sidecar, cue, action, strength, useCount, timeBand }
}

/**
 * Select at most ONE tendency hint (deterministic). Returns `null` when no
 * row qualifies or the guard read fails (fail-closed).
 */
export function selectHabitHint({ store, root = null, subjectId = 'default', now = Date.now(), locale = null } = {}) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return null
  let guards
  try {
    guards = readGuardsFresh(store, subjectId)
  } catch {
    return null
  }
  let rows
  try {
    rows = db.prepare(`SELECT id, subject_id, cue, action, result, strength, use_count, success_count, failure_count,
      corrected_count, last_outcome, last_outcome_at, last_used_at, updated_at, created_at
      FROM habit_patterns WHERE subject_id = ?
      ORDER BY strength DESC, use_count DESC, last_used_at DESC, cue ASC, action ASC LIMIT 200`).all(subjectId)
  } catch { return null }
  const resolvedLocale = readLocale(root, locale)
  const purgeAt = latestPurgeAt(db, subjectId)
  for (const row of rows) {
    const picked = eligibleRow(row, { db, subjectId, now, guards, purgeAt })
    if (!picked) continue
    const band = strengthBandLabel(picked.strength, resolvedLocale)
    const timeBand = timeBandLabel(picked.timeBand, resolvedLocale)
    const evidenceCount = picked.sidecar.evidenceRefs.length
    // Scan the whole untruncated text first (a splice must not bypass the scan).
    const full = buildHintText({
      cue: picked.cue, action: picked.action, useCount: picked.useCount, timeBand, band, locale: resolvedLocale,
    })
    if (isInstructionLike(full)) continue
    const fitted = fitHintText({
      cue: picked.cue, action: picked.action, useCount: picked.useCount, timeBand, band, locale: resolvedLocale,
    })
    if (isInstructionLike(fitted.text)) continue
    const badge = buildBadge(evidenceCount, resolvedLocale)
    return {
      kind: 'hint',
      process: 'habit',
      processVersion: HABIT_PROCESS_VERSION,
      label: fitted.text,
      text: fitted.text,
      cue: fitted.cue,
      action: fitted.action,
      band,
      timeBand,
      useCount: picked.useCount,
      strength: picked.strength,
      evidenceCount,
      evidenceHandles: picked.sidecar.evidenceRefs.slice(0, 3).map((ref) => hintEvidenceHandle(subjectId, ref)),
      sourceBadge: badge,
      badge,
      status: 'active',
    }
  }
  return null
}

export default { HABIT_HINT_LIMITS, selectHabitHint }
