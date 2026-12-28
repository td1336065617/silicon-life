/**
 * habit-strength.mjs — v0.9 batch 5 (FR-38; C-19): the SHADOW habit strength.
 *
 * A shadow habit is a rule-extracted (cue token -> action token) pattern with
 * a strength bounded to [0.05, 0.95]. It is ONLY recorded and shown to the
 * owner ("仅记录"): this module is the only writer besides the legacy
 * `addHabitPattern`, and no gate / ranking / recall / injection / budget /
 * authorization path may read `habit_patterns` (asserted by grep test).
 *
 * Extraction (rules only, no model): the same cue token must occur in at least
 * `minCueEpisodes` (3) distinct user episodes inside the recent lookback, and
 * the same action token must occur in at least `minActionCount` (2) assistant
 * episodes of those turns. `id = 'habit:' + sha256(subject|cue|action)` and the
 * insert is `INSERT OR IGNORE`.
 *
 * Updates:
 *  - reinforce (new independent episode verifies): min(0.95, +0.10),
 *    success_count +1, use_count +1;
 *  - weaken (owner correction / negation): max(0.05, *0.70), corrected_count +1;
 *  - fade (>30 days without recurrence): *0.80 per 30 days, floor 0.05.
 * Idempotency uses the runner's `run_key` plus `cursor_json` (an `episode:<id>`
 * seen list), no new evidence table. Rows are never deleted and never cross a
 * subject. Budget: <= 5 updates/run, <= 2 runs/day, <= 200 rows/subject.
 *
 * Handler shape follows process-runner.mjs:
 *   { name:'habit', ops:['upsert_habit'], plan(input), apply({store, subjectId, op, now}) }
 */
import { createHash } from 'node:crypto'

import { tokenize } from './trust-gate.mjs'

export const HABIT_SOURCE = 'process:habit'
export const HABIT_OUTCOMES = Object.freeze(['success', 'failure', 'corrected', 'faded'])
export const HABIT_CURSOR_SEEN_MAX = 500
export const HABIT_PARAMS_VERSION = 'habit-v2'
export const HABIT_EVIDENCE_REFS_MAX = 24
export const HABIT_LIMITS = Object.freeze({
  min: 0.05,
  max: 0.95,
  reinforceDelta: 0.10,
  weakenFactor: 0.70,
  fadeFactor: 0.80,
  fadeAfterDays: 30,
  failureFactor: 0.80,
  minCueEpisodes: 3,
  minActionCount: 2,
  maxCueShare: 0.25,
  maxActionShare: 0.25,
  maxPerSubject: 200,
  updatesPerRun: 5,
  perDay: 2,
})

/** sha256(canonical params JSON)[:16] — the real parameter fingerprint. */
export function habitParamsHash(limits = HABIT_LIMITS) {
  const L = limits
  const payload = {
    min: L.min, max: L.max, reinforceDelta: L.reinforceDelta, weakenFactor: L.weakenFactor,
    fadeFactor: L.fadeFactor, fadeAfterDays: L.fadeAfterDays, failureFactor: L.failureFactor,
    maxCueShare: L.maxCueShare, maxActionShare: L.maxActionShare,
    minCueEpisodes: L.minCueEpisodes, minActionCount: L.minActionCount,
    maxPerSubject: L.maxPerSubject, updatesPerRun: L.updatesPerRun, perDay: L.perDay,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Function-word tokens that must never become a habit cue or action.
 * C9 (v0.9.x calibration): `tokenize()` lowercases ASCII words, so the list
 * needs English function words too — otherwise "and" (>=3 episodes) becomes a
 * shadow habit cue. Only function words belong here; content words such as
 * "coffee" and action words such as "core"/"dsh" are intentionally absent.
 */
const STOPWORDS = new Set([
  '我们', '你们', '他们', '她们', '这个', '那个', '一个', '什么', '怎么', '可以', '不是', '没有', '就是',
  '还是', '但是', '因为', '所以', '如果', '然后', '现在', '今天', '明天', '昨天', '时候', '自己', '知道',
  '觉得', '可能', '应该', '已经', '还有', '一下', '起来', '出来', '看来', '一样', '这样', '那样', '有点',
  '真的', '比较', '非常', '一些', '这些', '那些', '这里', '那里', '的话', '就是', '不过', '其实',
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'so', 'of', 'to', 'in', 'on', 'at', 'for', 'with',
  'by', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that',
  'these', 'those', 'i', 'you', 'he', 'she', 'we', 'they', 'me', 'my', 'your', 'our', 'their', 'not',
  'no', 'yes', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should',
  'may', 'might', 'just', 'very', 'more', 'most', 'some', 'any', 'all', 'about', 'into', 'over', 'than',
  'too', 'also', 'when', 'where', 'which', 'who', 'what', 'how', 'why', 'there', 'here', 'up', 'down',
  'out', 'off', 'again', 'only', 'own', 'same', 'such', 'both', 'each', 'few', 'other', 'while', 'after',
  'before', 'between', 'through', 'during', 'under', 'above', 'below', 'once', 'because', 'until',
  'unless', 'since', 'though', 'although', 'really',
])

const NEGATION_PATTERN = /(不对|不是这样|不是的|你记错了|记错了|没说过|没有这回事|说错了|弄错了|不用这样|别这样)/

/** Why a raw token cannot be a habit cue/action, or null when it can. */
export function habitNoiseReason(token) {
  const value = String(token ?? '')
  if (value.length < 2) return 'short'
  if (/^\d+$/.test(value)) return 'numeric'
  if (/^[^\p{L}\p{N}]+$/u.test(value)) return 'symbol'
  if (STOPWORDS.has(value)) return 'stopword'
  return null
}

/** True when a raw token is not usable as a habit cue/action at all. */
export function isHabitNoiseToken(token) {
  return habitNoiseReason(token) !== null
}

/** Local time-of-day band for the sidecar `context` (no user text). */
export function habitTimeBand(createdAt) {
  const ms = Number(createdAt)
  const date = new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now())
  const hour = date.getHours()
  if (hour >= 5 && hour < 12) return 'morning'
  if (hour >= 12 && hour < 18) return 'afternoon'
  if (hour >= 18 && hour < 22) return 'evening'
  return 'night'
}

function round6(value) {
  return Math.round(Number(value) * 1e6) / 1e6
}

function clampStrength(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return HABIT_LIMITS.min
  return round6(Math.max(HABIT_LIMITS.min, Math.min(HABIT_LIMITS.max, n)))
}

function localDayStart(now) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/* -------------------------------------------------------------------------- */
/* Identity / pure strength maths                                              */
/* -------------------------------------------------------------------------- */

/** `'habit:' + sha256(subject|cue|action)`. */
export function habitId(subjectId, cue, action) {
  const subject = String(subjectId ?? '')
  const cueToken = String(cue ?? '')
  const actionToken = String(action ?? '')
  const digest = createHash('sha256').update(`${subject}|${cueToken}|${actionToken}`).digest('hex')
  return `habit:${digest}`
}

function rowNumbers(row = {}) {
  return {
    strength: clampStrength(row.strength ?? 0.5),
    use_count: Number(row.use_count ?? row.useCount ?? 0) || 0,
    success_count: Number(row.success_count ?? row.successCount ?? 0) || 0,
    failure_count: Number(row.failure_count ?? row.failureCount ?? 0) || 0,
    corrected_count: Number(row.corrected_count ?? row.correctedCount ?? 0) || 0,
    last_used_at: Number(row.last_used_at ?? row.lastUsedAt ?? 0) || 0,
    last_outcome_at: Number(row.last_outcome_at ?? row.lastOutcomeAt ?? 0) || 0,
    created_at: Number(row.created_at ?? row.createdAt ?? 0) || 0,
    updated_at: Number(row.updated_at ?? row.updatedAt ?? 0) || 0,
  }
}

/**
 * Fade strength by 0.80 for every full 30-day period since the habit was last
 * seen (reinforced, corrected or faded). Never below 0.05; an idle habit of
 * exactly 30 days does not fade yet ("超过 30 天").
 */
export function fadeHabitStrength(row, now = Date.now()) {
  const current = rowNumbers(row)
  const anchor = Math.max(current.last_used_at, current.last_outcome_at, current.created_at)
  if (!Number.isFinite(anchor) || anchor <= 0) return current.strength
  const elapsed = Number(now) - anchor
  if (!Number.isFinite(elapsed) || elapsed <= 0) return current.strength
  const periodMs = HABIT_LIMITS.fadeAfterDays * DAY_MS
  if (elapsed <= periodMs) return current.strength
  const periods = Math.floor(elapsed / periodMs)
  if (periods < 1) return current.strength
  const next = current.strength * (HABIT_LIMITS.fadeFactor ** periods)
  return clampStrength(Math.max(HABIT_LIMITS.min, next))
}

/**
 * Pure outcome transition. `row` may be a DB row (snake_case) or a plain
 * object (camelCase also accepted). Returns the full shadow-strength field set
 * in snake_case; never throws for a valid outcome, never returns out-of-bounds.
 */
export function applyHabitOutcome(row, outcome, { now = Date.now() } = {}) {
  if (!HABIT_OUTCOMES.includes(outcome)) {
    throw new TypeError(`unknown habit outcome: ${String(outcome)}`)
  }
  const current = rowNumbers(row)
  const nowMs = Number(now) || Date.now()
  if (outcome === 'success') {
    return {
      strength: clampStrength(Math.min(HABIT_LIMITS.max, current.strength + HABIT_LIMITS.reinforceDelta)),
      use_count: current.use_count + 1,
      success_count: current.success_count + 1,
      failure_count: current.failure_count,
      corrected_count: current.corrected_count,
      last_outcome: 'success',
      last_outcome_at: nowMs,
      last_used_at: nowMs,
      updated_at: nowMs,
    }
  }
  if (outcome === 'failure') {
    return {
      strength: clampStrength(Math.max(HABIT_LIMITS.min, current.strength * HABIT_LIMITS.failureFactor)),
      use_count: current.use_count,
      success_count: current.success_count,
      failure_count: current.failure_count + 1,
      corrected_count: current.corrected_count,
      last_outcome: 'failure',
      last_outcome_at: nowMs,
      last_used_at: current.last_used_at,
      updated_at: nowMs,
    }
  }
  if (outcome === 'corrected') {
    return {
      strength: clampStrength(Math.max(HABIT_LIMITS.min, current.strength * HABIT_LIMITS.weakenFactor)),
      use_count: current.use_count,
      success_count: current.success_count,
      failure_count: current.failure_count,
      corrected_count: current.corrected_count + 1,
      last_outcome: 'corrected',
      last_outcome_at: nowMs,
      last_used_at: current.last_used_at,
      updated_at: nowMs,
    }
  }
  return {
    strength: fadeHabitStrength(row, nowMs),
    use_count: current.use_count,
    success_count: current.success_count,
    failure_count: current.failure_count,
    corrected_count: current.corrected_count,
    last_outcome: 'faded',
    last_outcome_at: nowMs,
    last_used_at: current.last_used_at,
    updated_at: nowMs,
  }
}

/* -------------------------------------------------------------------------- */
/* Cursor / extraction                                                         */
/* -------------------------------------------------------------------------- */

function normalizeCursor(cursor) {
  let raw = cursor
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { raw = {} }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
  const created = Number(raw.created_at)
  const created_at = Number.isFinite(created) && created > 0 ? created : null
  const id = typeof raw.id === 'string' ? raw.id : ''
  const seen = []
  if (Array.isArray(raw.seen)) {
    for (const item of raw.seen) {
      if (typeof item === 'string' && item.length > 0 && !seen.includes(item)) seen.push(item)
    }
  }
  return { created_at, id, seen }
}

/** Public cursor normaliser (tests / callers that read process_state). */
export function normalizeHabitCursor(cursor) {
  return normalizeCursor(cursor)
}

function usableTokens(content) {
  const out = new Set()
  for (const token of tokenize(content)) {
    if (!token || token.length < 2) continue
    if (/^\d+$/.test(token)) continue
    if (STOPWORDS.has(token)) continue
    out.add(token)
  }
  return out
}

function isNewEpisode(row, cursor) {
  if (cursor.created_at === null) return true
  if (Number(row.created_at) !== cursor.created_at) return Number(row.created_at) > cursor.created_at
  return String(row.id) > String(cursor.id)
}

function correctedEpisodes(db, subjectId, episodeIds) {
  const corrected = new Set()
  if (!Array.isArray(episodeIds) || episodeIds.length === 0) return corrected
  try {
    const placeholders = episodeIds.map(() => '?').join(',')
    const rows = db.prepare(`SELECT episode_id FROM episode_corrections
      WHERE episode_id IN (${placeholders})`).all(...episodeIds)
    for (const row of rows) corrected.add(row.episode_id)
  } catch { /* table missing: rely on the content scan below */ }
  return corrected
}

/**
 * Read-only extraction over the recent lookback window.
 *
 * Returns `{ candidates, scanned, cursorAfter }`:
 *  - `candidates`: `[{ id, habit_id, cue, action, episode_id, outcome,
 *    evidence_refs }]` — one observation per independent episode. An existing
 *    habit only gets observations for episodes that are new (after the cursor
 *    and not in `seen`); a brand-new habit is seeded from its whole qualifying
 *    cohort (so the 3 episodes that crossed the threshold are the first 3
 *    successes).
 *  - `cursorAfter`: `{ created_at, id, seen }` with `seen` capped.
 */
export function extractHabitCandidates({ store, subjectId = 'default', cursor = {}, limit = 40 } = {}) {
  const db = store?.db
  const parsed = normalizeCursor(cursor)
  const empty = { candidates: [], scanned: 0, cursorAfter: parsed, noiseSkipped: 0 }
  if (!db || typeof db.prepare !== 'function') return empty
  const L = HABIT_LIMITS
  const lookback = Math.max(L.minCueEpisodes, Math.max(1, Number(limit) || 40))
  let userRows
  try {
    userRows = db.prepare(`SELECT id, session_id, turn_id, content, created_at FROM episodes
      WHERE subject_id = ? AND deleted = 0 AND role = 'user'
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(subjectId, lookback)
  } catch { return empty }
  // FR-60 §3.3: active episode guards exclude the episode from the habit
  // recording window entirely (same window denominator for PR-1).
  let guardedEpisodes = new Set()
  try {
    guardedEpisodes = new Set(db.prepare(`SELECT target_id FROM recall_guards
      WHERE subject_id = ? AND target_kind = 'episode' AND revoked_at IS NULL`).all(subjectId)
      .map((row) => String(row.target_id)))
  } catch { guardedEpisodes = new Set() }
  userRows = userRows.filter((row) => !guardedEpisodes.has(String(row.id))).reverse()
  const last = userRows.length > 0 ? userRows[userRows.length - 1] : null
  const cursorAfter = {
    created_at: last ? Number(last.created_at) : parsed.created_at,
    id: last ? String(last.id) : parsed.id,
    seen: parsed.seen.slice(-HABIT_CURSOR_SEEN_MAX),
  }
  const seenNew = new Set(cursorAfter.seen)
  for (const row of userRows) seenNew.add(row.id)
  cursorAfter.seen = [...seenNew].slice(-HABIT_CURSOR_SEEN_MAX)
  if (userRows.length === 0) return { candidates: [], scanned: 0, cursorAfter, noiseSkipped: 0 }
  const scanned = userRows.length
  const windowIds = userRows.map((row) => row.id)
  // PR-1 action background denominator: assistant rows sharing subject+session+turn
  // with ANY user row in the window (not the cue's own assistant rows).
  let backgroundRows = []
  try {
    const placeholders = windowIds.map(() => '?').join(',')
    backgroundRows = db.prepare(`SELECT e.id, e.content FROM episodes e
      WHERE e.subject_id = ? AND e.deleted = 0 AND e.role = 'assistant'
        AND EXISTS (SELECT 1 FROM episodes u WHERE u.subject_id = e.subject_id AND u.deleted = 0
          AND u.role = 'user' AND u.session_id = e.session_id AND u.turn_id = e.turn_id
          AND u.id IN (${placeholders}))`).all(subjectId, ...windowIds)
  } catch { backgroundRows = [] }
  const backgroundTotal = backgroundRows.length
  const backgroundCounts = new Map()
  for (const row of backgroundRows) {
    for (const token of usableTokens(row.content)) {
      backgroundCounts.set(token, (backgroundCounts.get(token) ?? 0) + 1)
    }
  }
  let noiseSkipped = 0

  // cue tokens -> distinct user episodes
  const cueEpisodes = new Map()
  for (const row of userRows) {
    for (const token of usableTokens(row.content)) {
      let map = cueEpisodes.get(token)
      if (!map) { map = new Map(); cueEpisodes.set(token, map) }
      map.set(row.id, row)
    }
  }
  const cueListAll = [...cueEpisodes.entries()]
    .filter(([, map]) => map.size >= L.minCueEpisodes)
    .filter(([, map]) => {
      const share = map.size / scanned
      if (share < Number(L.maxCueShare)) return true
      noiseSkipped += 1
      return false
    })
    .map(([token, map]) => ({
      token,
      episodes: [...map.values()].sort((a, b) => (Number(a.created_at) - Number(b.created_at)) || String(a.id).localeCompare(String(b.id))),
    }))
    // Prefer the cue with the widest episode support first; overlapping
    // bigrams (e.g. 咖啡 inside 一杯咖啡 also yields 杯咖) are redundant and
    // must not create a second habit for the same episodes.
    .sort((a, b) => (b.episodes.length - a.episodes.length) || a.token.localeCompare(b.token))
  const cueList = []
  for (const cue of cueListAll) {
    const ids = new Set(cue.episodes.map((row) => row.id))
    const redundant = cueList.some((accepted) => {
      const acceptedIds = accepted.episodes.map((row) => row.id)
      return ids.size <= acceptedIds.length && [...ids].every((id) => acceptedIds.includes(id))
    })
    if (!redundant) cueList.push(cue)
  }

  const candidates = []
  for (const cue of cueList) {
    if (candidates.length >= lookback) break
    const episodeIds = cue.episodes.map((row) => row.id)
    const placeholders = episodeIds.map(() => '?').join(',')
    let assistantRows = []
    try {
      assistantRows = db.prepare(`SELECT e.id, e.content, e.created_at FROM episodes e
        WHERE e.subject_id = ? AND e.deleted = 0 AND e.role = 'assistant'
          AND EXISTS (SELECT 1 FROM episodes u WHERE u.subject_id = e.subject_id AND u.deleted = 0
            AND u.role = 'user' AND u.session_id = e.session_id AND u.turn_id = e.turn_id
            AND u.id IN (${placeholders}))
        ORDER BY e.created_at, e.id`).all(subjectId, ...episodeIds)
    } catch { assistantRows = [] }
    if (assistantRows.length === 0) continue
    const actionEpisodes = new Map()
    for (const row of assistantRows) {
      for (const token of usableTokens(row.content)) {
        if (token === cue.token) continue
        let set = actionEpisodes.get(token)
        if (!set) { set = new Set(); actionEpisodes.set(token, set) }
        set.add(row.id)
      }
    }
    const actions = [...actionEpisodes.entries()]
      .filter(([, set]) => set.size >= L.minActionCount)
      .filter(([token]) => {
        const share = backgroundTotal > 0 ? (backgroundCounts.get(token) ?? 0) / backgroundTotal : 0
        if (share < Number(L.maxActionShare)) return true
        noiseSkipped += 1
        return false
      })
      .sort((a, b) => (b[1].size - a[1].size) || a[0].localeCompare(b[0]))
    if (actions.length === 0) continue
    const actionToken = actions[0][0]
    const id = habitId(subjectId, cue.token, actionToken)
    const corrections = correctedEpisodes(db, subjectId, episodeIds)
    for (const episode of cue.episodes) {
      if (candidates.length >= lookback) break
      const isCorrected = corrections.has(episode.id) || NEGATION_PATTERN.test(String(episode.content ?? ''))
      // Only new independent episodes may change a habit (existing or new):
      // the baseline seeds `seen` with the history so nothing is back-filled.
      if (!isNewEpisode(episode, parsed)) continue
      if (parsed.seen.includes(episode.id)) continue
      candidates.push({
        id,
        habit_id: id,
        cue: cue.token,
        action: actionToken,
        episode_id: episode.id,
        episodeId: episode.id,
        outcome: isCorrected ? 'corrected' : 'success',
        evidence_refs: [`episode:${episode.id}`],
      })
    }
  }
  return { candidates: candidates.slice(0, lookback), scanned, cursorAfter, noiseSkipped }
}

/* -------------------------------------------------------------------------- */
/* Result sidecar (versioned JSON in the legacy `result` column) + projection  */
/* -------------------------------------------------------------------------- */

/**
 * Parse the versioned JSON sidecar stored in `habit_patterns.result`.
 * Legacy plain text, broken JSON or a missing paramsHash is treated as `null`
 * (never guessed). `evidenceRefs` never leaves read APIs — see habitRowSummary.
 */
export function parseHabitSidecar(value) {
  let raw = value
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return null }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.v !== 1) return null
  if (typeof raw.paramsVersion !== 'string' || raw.paramsVersion.length === 0) return null
  if (typeof raw.paramsHash !== 'string' || raw.paramsHash.length === 0) return null
  const refs = Array.isArray(raw.evidenceRefs)
    ? raw.evidenceRefs.filter((item) => typeof item === 'string' && item.startsWith('episode:'))
    : []
  const evidenceState = ['active', 'insufficient', 'guarded'].includes(raw.evidenceState)
    ? raw.evidenceState
    : 'active'
  return {
    v: 1,
    paramsVersion: raw.paramsVersion,
    paramsHash: raw.paramsHash,
    context: raw.context && typeof raw.context === 'object' && !Array.isArray(raw.context) ? raw.context : null,
    contextKind: typeof raw.contextKind === 'string' ? raw.contextKind : null,
    evidenceRefs: refs.slice(-HABIT_EVIDENCE_REFS_MAX),
    evidenceState,
    guardTouched: raw.guardTouched === true,
  }
}

/**
 * Safe owner-facing projection of one habit row. Never returns evidenceRefs,
 * bare episode ids or the raw `result` column value. When the habit is not
 * `active` (insufficient evidence or guard-touched), cue/action are null.
 */
export function habitRowSummary(row = {}) {
  const sidecar = parseHabitSidecar(row.result)
  const evidenceCount = sidecar ? sidecar.evidenceRefs.length : 0
  const guardTouched = sidecar ? sidecar.guardTouched === true : false
  let evidenceState = sidecar ? sidecar.evidenceState : 'active'
  if (guardTouched) evidenceState = 'guarded'
  const hidden = evidenceState !== 'active'
  const lastOutcome = row.last_outcome ?? row.lastOutcome ?? null
  const lastOutcomeAt = row.last_outcome_at ?? row.lastOutcomeAt ?? null
  return {
    id: row.id ?? null,
    cue: hidden ? null : (row.cue ?? null),
    action: hidden ? null : (row.action ?? null),
    strength: Number(row.strength) || 0,
    useCount: Number(row.use_count ?? row.useCount) || 0,
    successCount: Number(row.success_count ?? row.successCount) || 0,
    failureCount: Number(row.failure_count ?? row.failureCount) || 0,
    correctedCount: Number(row.corrected_count ?? row.correctedCount) || 0,
    lastOutcome,
    lastOutcomeAt,
    lastUsedAt: row.last_used_at ?? row.lastUsedAt ?? null,
    context: sidecar ? sidecar.context : null,
    evidenceCount,
    evidenceState,
    guardTouched,
    paramsVersion: sidecar ? sidecar.paramsVersion : null,
    paramsHash: sidecar ? sidecar.paramsHash : null,
    result: sidecar
      ? { v: 1, outcome: lastOutcome, lastOutcomeAt, evidenceCount }
      : null,
  }
}

/**
 * Strip one `episode:<id>` ref from every habit row of the subject. Runs in
 * the SAME transaction as deleteEpisode/setGuard. A guard hit sets
 * `guardTouched=true` + `evidenceState='guarded'` (takes priority over
 * insufficient); a plain source deletion only marks `insufficient` when fewer
 * than 3 valid refs remain. Returns `{count, state}` (counts only, no ids).
 */
export function detachHabitEvidence(db, subjectId, episodeId, { guard = false, now = Date.now() } = {}) {
  const ref = `episode:${String(episodeId)}`
  let rows = []
  try {
    rows = db.prepare('SELECT id, subject_id, result FROM habit_patterns WHERE subject_id = ?').all(subjectId)
  } catch { return { count: 0, state: null } }
  let count = 0
  let lastState = null
  for (const row of rows) {
    const sidecar = parseHabitSidecar(row.result)
    if (!sidecar) continue
    if (!sidecar.evidenceRefs.includes(ref)) continue
    const evidenceRefs = sidecar.evidenceRefs.filter((item) => item !== ref)
    const guardTouched = sidecar.guardTouched === true || guard === true
    let evidenceState
    if (guardTouched) evidenceState = 'guarded'
    else if (sidecar.evidenceState === 'guarded') evidenceState = 'guarded'
    else evidenceState = evidenceRefs.length < HABIT_LIMITS.minCueEpisodes ? 'insufficient' : 'active'
    const next = {
      v: 1,
      paramsVersion: sidecar.paramsVersion,
      paramsHash: sidecar.paramsHash,
      context: sidecar.context,
      contextKind: sidecar.contextKind,
      evidenceRefs,
      evidenceState,
      guardTouched,
    }
    db.prepare('UPDATE habit_patterns SET result = ?, updated_at = ? WHERE id = ? AND subject_id = ?')
      .run(JSON.stringify(next), now, row.id, subjectId)
    count += 1
    lastState = evidenceState
  }
  return { count, state: lastState }
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                     */
/* -------------------------------------------------------------------------- */

function collectFadeOps({ db, subjectId, now, exclude = new Set(), budget = 1 }) {
  const ops = []
  if (!(budget > 0)) return ops
  let rows = []
  try {
    rows = db.prepare('SELECT * FROM habit_patterns WHERE subject_id = ? ORDER BY last_used_at ASC, id ASC').all(subjectId)
  } catch { return ops }
  for (const row of rows) {
    if (ops.length >= budget) break
    if (exclude.has(row.id)) continue
    // Design §3.4: a guarded habit is terminal for automatic updates — it is
    // never faded (no strength change at all); only the owner can clear it.
    const sidecar = parseHabitSidecar(row.result)
    if (sidecar?.guardTouched === true || sidecar?.evidenceState === 'guarded') continue
    const next = fadeHabitStrength(row, now)
    if (next < Number(row.strength) - 1e-9) {
      ops.push({
        op: 'upsert_habit', habit_id: row.id, cue: row.cue, action: row.action,
        outcome: 'faded', episode_id: null, evidence_refs: ['habit:fade'],
      })
    }
  }
  return ops
}

function habitRunsToday(db, subjectId, now) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM process_runs
      WHERE process = 'habit' AND subject_id = ? AND started_at >= ?`).get(subjectId, localDayStart(now)).n) || 0
  } catch { return 0 }
}

function recentUserEpisodeIds(db, subjectId, limit = 40) {
  try {
    return db.prepare(`SELECT id FROM episodes WHERE subject_id = ? AND deleted = 0 AND role = 'user'
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(subjectId, Math.max(1, Number(limit) || 40)).map((row) => row.id)
  } catch { return [] }
}

export const habitHandler = {
  name: 'habit',
  ops: Object.freeze(['upsert_habit']),
  plan({ store, subjectId = 'default', items = [], cursor = {}, now = Date.now(), limits = {} } = {}) {
    const db = store?.db
    if (!db || typeof db.prepare !== 'function') {
      throw Object.assign(new Error('habit handler requires a LifeStore-compatible store'), { code: 'PROCESS_INVALID' })
    }
    const L = { ...HABIT_LIMITS, ...(limits ?? {}) }
    const maxUpdates = Math.max(1, Number(L.updatesPerRun) || 5)
    const maxInput = Math.max(1, Number(limits?.maxInput) || 40)
    // The process runner's shared `perDay` (6) is the generic gate; the habit
    // shadow has its own, stricter daily run cap (2). A caller may override it
    // with the dedicated `habitPerDay` limit only.
    const dailyRunCap = Number.isFinite(Number(limits?.habitPerDay))
      ? Number(limits.habitPerDay)
      : HABIT_LIMITS.perDay
    if (habitRunsToday(db, subjectId, now) >= dailyRunCap) return { ops: [], skip: 'rate_limit' }
    const parsed = normalizeCursor(cursor)
    const ops = []
    const usedEpisodes = new Set()
    const usedKeys = new Set()
    const observationKey = (id, episodeId) => `${id}|${episodeId}`

    // Queue hints (future turn/end wiring): payload carries cue/action or an
    // existing habit id; `payload.outcome` is success|corrected.
    for (const item of items ?? []) {
      if (ops.length >= maxUpdates) break
      const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {}
      const key = String(item?.item_key ?? item?.itemKey ?? '')
      let cue = typeof payload.cue === 'string' && payload.cue.length > 0 ? payload.cue : null
      let action = typeof payload.action === 'string' && payload.action.length > 0 ? payload.action : null
      let habitKey = typeof payload.habitId === 'string' && payload.habitId.length > 0
        ? payload.habitId
        : (typeof payload.id === 'string' && payload.id.length > 0 ? payload.id : null)
      if (!habitKey && key.startsWith('habit:')) habitKey = key
      if ((!cue || !action) && habitKey) {
        try {
          const row = db.prepare('SELECT cue, action FROM habit_patterns WHERE id = ? AND subject_id = ?')
            .get(habitKey.startsWith('habit:') ? habitKey : `habit:${habitKey}`, subjectId)
          if (row) { cue = cue ?? row.cue; action = action ?? row.action }
        } catch { /* ignore */ }
      }
      if (!cue || !action) continue
      const episodeId = typeof payload.episodeId === 'string' ? payload.episodeId
        : (typeof payload.episode_id === 'string' ? payload.episode_id : null)
      const hintId = habitId(subjectId, cue, action)
      if (episodeId && (parsed.seen.includes(episodeId) || usedKeys.has(observationKey(hintId, episodeId)))) continue
      if (episodeId) usedEpisodes.add(episodeId)
      if (episodeId) usedKeys.add(observationKey(hintId, episodeId))
      const outcome = payload.outcome === 'corrected' ? 'corrected' : 'success'
      ops.push({
        op: 'upsert_habit', habit_id: hintId, cue, action, outcome, episode_id: episodeId,
        evidence_refs: [episodeId ? `episode:${episodeId}` : 'habit:queue'],
      })
    }

    // First run with no cursor: establish the baseline so history is never
    // back-filled (A5). Queue observations (if any) still apply; only fading
    // of old rows is added on top.
    if (parsed.created_at === null) {
      // FR-60 §3.2: the first baseline run of the (default-on) habit engine
      // issues the fixed disclosure audit row exactly once.
      try {
        const seen = db.prepare("SELECT 1 AS found FROM audit_log WHERE subject_id = ? AND event = 'habits_notice_issued' LIMIT 1").get(subjectId)
        if (!seen && typeof store.recordAudit === 'function') {
          store.recordAudit(subjectId, 'habits_notice_issued', { version: 'habits-v1' })
        }
      } catch { /* audit is best effort */ }
      const fadeOps = collectFadeOps({
        db, subjectId, now, exclude: new Set(ops.map((op) => op.habit_id).filter(Boolean)),
        budget: maxUpdates - ops.length,
      })
      ops.push(...fadeOps)
      // `seen` starts with the existing history so a habit created later only
      // counts independent episodes after this baseline (no back-fill, A5;
      // also keeps a purged purge from resurrecting old shadow rows).
      const historyIds = recentUserEpisodeIds(db, subjectId, maxInput)
      return {
        ops,
        cursorAfter: {
          created_at: now, id: '',
          seen: [...new Set([...parsed.seen, ...historyIds, ...usedEpisodes])].slice(-HABIT_CURSOR_SEEN_MAX),
        },
        receipt: { baseline: true, scanned: 0, updates: ops.length, created: 0, faded: fadeOps.length, noiseSkipped: 0 },
        inputCount: 0,
      }
    }

    const extracted = extractHabitCandidates({ store, subjectId, cursor: parsed, limit: maxInput })
    let existingIds = new Set()
    let existingRows = []
    let guardedHabitIds = new Set()
    try {
      existingRows = db.prepare('SELECT id, cue, action, result FROM habit_patterns WHERE subject_id = ?').all(subjectId)
      existingIds = new Set(existingRows.map((row) => row.id))
      // Design §3.4: `guarded` no longer accepts automatic success and never
      // recovers automatically (owner clear only). Matching the stored sidecar
      // lets the existing-habit direct match skip these rows entirely.
      guardedHabitIds = new Set(existingRows.filter((row) => {
        const sidecar = parseHabitSidecar(row.result)
        return sidecar?.guardTouched === true || sidecar?.evidenceState === 'guarded'
      }).map((row) => row.id))
    }
    catch { existingIds = new Set(); guardedHabitIds = new Set() }
    const newHabitIds = new Set()
    for (const candidate of extracted.candidates ?? []) {
      if (ops.length >= maxUpdates) break
      const id = candidate.id ?? candidate.habit_id
      const episodeId = candidate.episode_id ?? candidate.episodeId ?? null
      if (guardedHabitIds.has(id)) continue
      if (episodeId && usedKeys.has(observationKey(id, episodeId))) continue
      const isNew = !existingIds.has(id) && !newHabitIds.has(id)
      if (episodeId && !isNew && parsed.seen.includes(episodeId)) continue
      if (isNew && (existingIds.size + newHabitIds.size) >= Number(L.maxPerSubject)) continue
      if (episodeId) usedEpisodes.add(episodeId)
      if (episodeId) usedKeys.add(observationKey(id, episodeId))
      if (isNew) newHabitIds.add(id)
      ops.push({
        op: 'upsert_habit', habit_id: id, cue: candidate.cue, action: candidate.action,
        outcome: candidate.outcome === 'corrected' ? 'corrected' : 'success', episode_id: episodeId,
        evidence_refs: Array.isArray(candidate.evidence_refs) && candidate.evidence_refs.length > 0
          ? candidate.evidence_refs : ['habit:extract'],
      })
    }

    // FR-60 §3.3: an EXISTING habit is matched directly by its stored
    // cue/action on independent new episodes — it must not depend on the
    // current window's cue threshold / PR-1 share (the window drifts, and an
    // established habit would otherwise never update again).
    try {
      let guardedIds = new Set()
      try {
        guardedIds = new Set(db.prepare(`SELECT target_id FROM recall_guards
          WHERE subject_id = ? AND target_kind = 'episode' AND revoked_at IS NULL`).all(subjectId)
          .map((row) => String(row.target_id)))
      } catch { guardedIds = new Set() }
      let newEpisodes = []
      if (parsed.created_at !== null) {
        newEpisodes = db.prepare(`SELECT id, session_id, turn_id, content, created_at FROM episodes
          WHERE subject_id = ? AND deleted = 0 AND role = 'user'
            AND (created_at > ? OR (created_at = ? AND id > ?))
          ORDER BY created_at ASC, id ASC LIMIT ?`)
          .all(subjectId, parsed.created_at, parsed.created_at, parsed.id ?? '', maxInput)
      }
      newEpisodes = newEpisodes.filter((row) => !parsed.seen.includes(row.id) && !guardedIds.has(String(row.id)))
      for (const habit of existingRows) {
        if (ops.length >= maxUpdates) break
        if (typeof habit.cue !== 'string' || typeof habit.action !== 'string') continue
        if (guardedHabitIds.has(habit.id)) continue
        for (const episode of newEpisodes) {
          if (ops.length >= maxUpdates) break
          if (usedKeys.has(observationKey(habit.id, episode.id))) continue
          const tokens = usableTokens(episode.content)
          if (!tokens.has(habit.cue)) continue
          let assistantRows = []
          try {
            assistantRows = db.prepare(`SELECT content FROM episodes
              WHERE subject_id = ? AND deleted = 0 AND role = 'assistant' AND session_id = ? AND turn_id = ?`)
              .all(subjectId, episode.session_id, episode.turn_id)
          } catch { assistantRows = [] }
          const actionSeen = assistantRows.some((row) => usableTokens(row.content).has(habit.action))
          if (!actionSeen) continue
          const corrections = correctedEpisodes(db, subjectId, [episode.id])
          const corrected = corrections.has(episode.id) || NEGATION_PATTERN.test(String(episode.content ?? ''))
          usedEpisodes.add(episode.id)
          usedKeys.add(observationKey(habit.id, episode.id))
          ops.push({
            op: 'upsert_habit', habit_id: habit.id, cue: habit.cue, action: habit.action,
            outcome: corrected ? 'corrected' : 'success', episode_id: episode.id,
            evidence_refs: [`episode:${episode.id}`],
          })
        }
      }
    } catch { /* existing-habit direct matching is best effort */ }

    // Fade idle habits only when the update budget is not spent by fresh
    // observations; a habit reinforced in this same run is never faded.
    const usedHabitIds = new Set(ops.map((op) => op.habit_id).filter(Boolean))
    const fadeOps = collectFadeOps({ db, subjectId, now, exclude: usedHabitIds, budget: maxUpdates - ops.length })
    ops.push(...fadeOps)

    const cursorAfter = {
      created_at: extracted.cursorAfter?.created_at ?? parsed.created_at,
      id: extracted.cursorAfter?.id ?? parsed.id,
      seen: [...new Set([...(extracted.cursorAfter?.seen ?? parsed.seen), ...usedEpisodes])]
        .slice(-HABIT_CURSOR_SEEN_MAX),
    }
    return {
      ops,
      cursorAfter,
      receipt: {
        baseline: false,
        scanned: extracted.scanned ?? 0,
        updates: ops.length,
        created: newHabitIds.size,
        faded: fadeOps.length,
        noiseSkipped: Number(extracted.noiseSkipped) || 0,
      },
      inputCount: Math.min(Number(extracted.scanned) || 0, maxInput),
    }
  },
  apply({ store, subjectId = 'default', op, now = Date.now() } = {}) {
    if (!op || op.op !== 'upsert_habit') {
      throw Object.assign(new Error(`unknown habit op: ${String(op?.op)}`), { code: 'PROCESS_INVALID_OPS' })
    }
    const db = store?.db
    if (!db || typeof db.prepare !== 'function') {
      throw Object.assign(new Error('habit apply requires a LifeStore-compatible store'), { code: 'PROCESS_INVALID' })
    }
    if (!HABIT_OUTCOMES.includes(op.outcome)) {
      throw Object.assign(new Error(`unknown habit outcome: ${String(op.outcome)}`), { code: 'PROCESS_INVALID_OPS' })
    }
    const outcome = op.outcome
    let id = typeof op.habit_id === 'string' && op.habit_id.length > 0
      ? op.habit_id
      : (typeof op.id === 'string' && op.id.length > 0 ? op.id : null)
    if (!id && typeof op.cue === 'string' && typeof op.action === 'string') id = habitId(subjectId, op.cue, op.action)
    if (!id) throw Object.assign(new Error('habit op requires habit_id'), { code: 'PROCESS_INVALID_OPS' })

    // Never cross a subject: an id owned by another subject is left untouched.
    let existing = null
    try { existing = db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id) ?? null } catch { existing = null }
    if (existing && existing.subject_id !== subjectId) return
    // Design §3.4: `guarded` is terminal for automatic updates — once a guard
    // has touched the evidence, no op may change strength or counts (not even
    // success from a new episode, and not fade); only owner clear removes it.
    if (existing) {
      const existingSidecar = parseHabitSidecar(existing.result)
      if (existingSidecar?.guardTouched === true || existingSidecar?.evidenceState === 'guarded') return
    }
    // Fading only adjusts an existing shadow row; if it vanished (e.g. purge)
    // the fade op must not resurrect it.
    if (!existing && outcome === 'faded') return
    if (!existing) {
      if (typeof store.upsertHabitPattern === 'function') {
        store.upsertHabitPattern({
          id, subjectId,
          cue: typeof op.cue === 'string' ? op.cue : '',
          action: typeof op.action === 'string' ? op.action : '',
          strength: 0.5, useCount: 0, successCount: 0, failureCount: 0, correctedCount: 0,
          lastUsedAt: now, createdAt: now, updatedAt: now,
        })
      } else {
        db.prepare(`INSERT OR IGNORE INTO habit_patterns
          (id, subject_id, cue, action, result, strength, use_count, last_used_at, created_at,
           success_count, failure_count, corrected_count, last_outcome, last_outcome_at, updated_at)
          VALUES (?, ?, ?, ?, NULL, 0.5, 0, ?, ?, 0, 0, 0, NULL, NULL, ?)`).run(
          id, subjectId, typeof op.cue === 'string' ? op.cue : '', typeof op.action === 'string' ? op.action : '',
          now, now, now)
      }
    }
    const current = db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
    if (!current || current.subject_id !== subjectId) return
    const next = applyHabitOutcome(current, outcome, { now })
    if (typeof store.updateHabitStrength === 'function') {
      store.updateHabitStrength(id, { subjectId, ...next })
    } else {
      db.prepare(`UPDATE habit_patterns SET strength = ?, use_count = ?, success_count = ?, failure_count = ?,
        corrected_count = ?, last_outcome = ?, last_outcome_at = ?, last_used_at = ?, updated_at = ?
        WHERE id = ? AND subject_id = ?`).run(
        next.strength, next.use_count, next.success_count, next.failure_count, next.corrected_count,
        next.last_outcome, next.last_outcome_at, next.last_used_at, next.updated_at, id, subjectId)
    }

    // Persist the versioned sidecar (`result`) after the strength fields.
    const prevSidecar = parseHabitSidecar(current.result)
    const refs = [...(prevSidecar?.evidenceRefs ?? [])]
    const episodeId = typeof op.episode_id === 'string' ? op.episode_id
      : (typeof op.episodeId === 'string' ? op.episodeId : null)
    const incomingRefs = Array.isArray(op.evidence_refs) ? op.evidence_refs : []
    const candidateRefs = [...incomingRefs]
    if (episodeId) candidateRefs.push(`episode:${episodeId}`)
    for (const item of candidateRefs) {
      if (typeof item === 'string' && item.startsWith('episode:') && !refs.includes(item)) refs.push(item)
    }
    let createdAt = null
    if (episodeId) {
      try {
        const episode = db.prepare('SELECT created_at FROM episodes WHERE id = ?').get(episodeId)
        if (episode) createdAt = episode.created_at
      } catch { /* missing episode: keep the previous context */ }
    }
    const context = createdAt !== null
      ? { time_band: habitTimeBand(createdAt) }
      : (prevSidecar?.context ?? null)
    const guardTouched = prevSidecar?.guardTouched === true
    const evidenceState = guardTouched
      ? 'guarded'
      : (refs.length >= HABIT_LIMITS.minCueEpisodes ? 'active' : 'insufficient')
    const sidecar = {
      v: 1,
      paramsVersion: HABIT_PARAMS_VERSION,
      paramsHash: habitParamsHash(),
      context,
      contextKind: 'scene',
      evidenceRefs: refs.slice(-HABIT_EVIDENCE_REFS_MAX),
      evidenceState,
      guardTouched,
    }
    const sidecarJson = JSON.stringify(sidecar)
    if (typeof store.updateHabitMeta === 'function') {
      store.updateHabitMeta(id, { subjectId, result: sidecarJson, updatedAt: now })
    } else {
      db.prepare('UPDATE habit_patterns SET result = ? WHERE id = ? AND subject_id = ?').run(sidecarJson, id, subjectId)
    }
  },
}

export default habitHandler
