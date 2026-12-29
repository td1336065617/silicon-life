/**
 * recall-governance.mjs — v2.19.0 注入治理（同 id 冷却 + 纠正后降权）.
 *
 * Two deterministic, read-only helpers used by the recall path:
 *
 *  1) same-id cooldown — an id that reached the prompt (`recall_traces.injected`)
 *     inside the last `hours` is filtered out before the trust gate, so one
 *     memory cannot be shoved into every turn. The window lives in
 *     `ui-settings.json` (`recallCooldown.hours`, default 24, 0 = off) with the
 *     env override `LIFE_RECALL_COOLDOWN_HOURS`. The anchor is a wall-clock
 *     window (not "last K turns"): it is stable across restarts, independent
 *     of how chatty a session is, and easy to explain to the owner. A repeated
 *     question inside the window is still cooled — the answer from the first
 *     turn is already in the conversation context; the cooldown only stops the
 *     same memory being re-injected turn after turn.
 *  2) correction down-weight — episodes that have a row in
 *     `episode_corrections` get `hybridScore * 0.5` and are tagged `corrected`
 *     (`trust-gate` then stamps them `uncertain`, so they render as "模糊可能
 *     记混" and sink in the ranking). The row is still recallable on purpose:
 *     the correction record is how a wrong memory is re-read, not erased.
 *
 * Everything is best effort: a missing table/column (older schema) yields an
 * empty set instead of throwing.
 */

export const RECALL_COOLDOWN = Object.freeze({
  defaultHours: 24,
  maxHours: 168,
  envKey: 'LIFE_RECALL_COOLDOWN_HOURS',
})

export const RECALL_CORRECTION = Object.freeze({ downweight: 0.5 })

/** 0..168 h; invalid/missing → default (24). 0 means "off". */
export function normalizeRecallCooldownHours(value) {
  if (value === undefined || value === null || value === '') return RECALL_COOLDOWN.defaultHours
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return RECALL_COOLDOWN.defaultHours
  return Math.min(RECALL_COOLDOWN.maxHours, Math.round(n))
}

/** Settings section wins unless the env override is a valid number (>= 0). */
export function resolveRecallCooldownHours(section = null, env = process.env) {
  const raw = env?.[RECALL_COOLDOWN.envKey]
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return Math.min(RECALL_COOLDOWN.maxHours, Math.round(n))
  }
  const hours = section && typeof section === 'object' ? section.hours : undefined
  return normalizeRecallCooldownHours(hours)
}

/**
 * Ids injected inside the window (>= sinceMs), across recall traces of one
 * subject. v2.36.0: pass `sessionId` to scope the window to ONE conversation
 * (the cool-down is "same chat" by wall clock); omitting it keeps the old
 * subject-wide behaviour for callers that do not know their session. Reads the
 * stored trace (v5 `injected` stage); malformed rows are skipped, never thrown.
 *
 * @param {import('node:sqlite').DatabaseSync | null} db
 * @param {{subjectId?: string|null, sessionId?: string|null, sinceMs?: number, excludeTraceId?: string|null}} options
 * @returns {Set<string>}
 */
export function injectedWithinWindow(db, { subjectId = null, sessionId = null, sinceMs, excludeTraceId = null } = {}) {
  const out = new Set()
  const since = Number(sinceMs)
  if (!db || !Number.isFinite(since)) return out
  try {
    const clauses = ['created_at >= ?']
    const params = [since]
    if (subjectId) { clauses.push('subject_id = ?'); params.push(subjectId) }
    if (sessionId) { clauses.push('session_id = ?'); params.push(sessionId) }
    const rows = db.prepare(`SELECT id, trace_json FROM recall_traces WHERE ${clauses.join(' AND ')}`).all(...params)
    for (const row of rows) {
      if (excludeTraceId && row.id === excludeTraceId) continue
      let trace = null
      try { trace = JSON.parse(row.trace_json ?? 'null') } catch { continue }
      for (const item of Array.isArray(trace?.injected) ? trace.injected : []) {
        if (item && typeof item.id === 'string' && item.id.length > 0) out.add(item.id)
      }
    }
  } catch { /* partial schema */ }
  return out
}

/**
 * v2.38.0 最近注入软衰减用：同一个 subject 内、**别的对话窗口**（session）最近
 * 注入过的 id 集合（= 全 subject 窗口 − 当前 session 窗口）。当前 session 的
 * 冷却由 v2.36 的 injectedWithinWindow(sessionId) 硬拦；这里只给别的窗口的
 * 命中做软降权（×0.7），仍然可召回。没有 sessionId 时退化成全 subject 集合。
 */
export function injectedInOtherSessions(db, { subjectId = null, sessionId = null, sinceMs } = {}) {
  const all = injectedWithinWindow(db, { subjectId, sinceMs })
  if (!sessionId || all.size === 0) return all
  const same = injectedWithinWindow(db, { subjectId, sessionId, sinceMs })
  for (const id of same) all.delete(id)
  return all
}

/** Episode ids that have at least one correction row (this subject only). */
export function correctedEpisodeIds(db, subjectId = null) {
  const out = new Set()
  if (!db) return out
  try {
    const rows = subjectId
      ? db.prepare(`SELECT DISTINCT c.episode_id AS id FROM episode_corrections c
          JOIN episodes e ON e.id = c.episode_id WHERE e.subject_id = ?`).all(subjectId)
      : db.prepare('SELECT DISTINCT episode_id AS id FROM episode_corrections').all()
    for (const row of rows) {
      if (typeof row.id === 'string' && row.id.length > 0) out.add(row.id)
    }
  } catch { /* older schema */ }
  return out
}

/**
 * Multiply the hybrid score of corrected episode rows by RECALL_CORRECTION
 * downweight and tag them `corrected`; mutates the ranked rows in place and
 * returns how many were touched.
 */
export function downweightCorrected(ranked, correctedIds) {
  if (!Array.isArray(ranked) || !(correctedIds instanceof Set) || correctedIds.size === 0) return 0
  let touched = 0
  for (const row of ranked) {
    if (!row || row.owner_type !== 'episode' || !correctedIds.has(row.owner_id)) continue
    row.hybridScore = Number(row.hybridScore) * RECALL_CORRECTION.downweight
    row.corrected = true
    touched += 1
  }
  return touched
}
