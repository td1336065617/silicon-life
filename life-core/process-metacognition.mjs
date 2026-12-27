/**
 * process-metacognition.mjs — v0.9 batch 3 (FR-32; C-16/C-18 mid; NFR-15).
 *
 * Turns "where was I wrong" into reviewable COUNTS:
 *   - correction_rate  (corrected / injected over the last 7 days)
 *   - stale_claims[]   (corrected and not re-confirmed — the next injection
 *     passes `corrected:true`, nothing else: the trust-gate thresholds are
 *     not changed here)
 *   - overclaim_flags[] (a correction in the same turn as an injection)
 *   - conflict_unresolved (relationships whose evidence is in conflict)
 *
 * The counts go ONLY into the process receipt (`output_json.metacog_signals`)
 * and observability. The only thing that may reach the model is ONE short
 * experience phrase on the `mid` layer, with no digits, no percentages and no
 * personhood claim. When there is no natural wording, nothing is written.
 *
 * Rules only. No model call, no egress, no changes to entries or ranking.
 * Handler shape follows process-runner.mjs:
 *   { name:'metacognition', ops, plan(input), apply({store, subjectId, op, now}) }
 */
import { createHash } from 'node:crypto'

export const METACOG_LIMITS = Object.freeze({
  windowDays: 7,
  tracesPerRun: 200,
  signalsPerRun: 20,
  perDay: 6,
})

export const METACOG_PROCESS_NAME = 'metacognition'
export const METACOG_SOURCE = 'process:metacognition'
/** R18: FR-32 may add at most one phrase to `mid`; combined with FR-33 ≤3/day. */
export const METACOG_MID_PER_DAY = 3
export const METACOG_MID_MAX_CHARS = 40

const DAY_MS = 86_400_000
const COLLECT_LIMIT = 40

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function safeAll(db, sql, ...args) {
  try { return db.prepare(sql).all(...args) } catch { return [] }
}

function safeGet(db, sql, ...args) {
  try { return db.prepare(sql).get(...args) ?? null } catch { return null }
}

function parseList(value) {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

function localDayStart(now) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function uniqueStrings(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function parseCursor(cursor) {
  const c = cursor && typeof cursor === 'object' && !Array.isArray(cursor) ? cursor : {}
  const inputAt = Number(c.input_at)
  return { input_at: Number.isFinite(inputAt) && inputAt > 0 ? inputAt : 0 }
}

/* -------------------------------------------------------------------------- */
/* Text scan and phrase                                                        */
/* -------------------------------------------------------------------------- */

/**
 * A `mid` experience phrase must never read like a report or a personality
 * claim: digits/percentages are rejected outright, as are personhood
 * assertions and internal table/layer names. Returns `{ ok, issues }`.
 */
export function scanMetacogText(text) {
  const body = typeof text === 'string' ? text : String(text ?? '')
  const issues = []
  if (/[0-9０-９]/.test(body)) issues.push({ code: 'digit' })
  if (/[%％]/.test(body)) issues.push({ code: 'percent' })
  if (/(我(?:一定|总是|从不|永远|绝不|天生)|我(?:变成|成了|学会了|懂了|明白了一切|看透了|成熟了|长大了|成长了)|我这种人|我这个人|我这样的人|我的性格|我的人格|我的本质)/.test(body)) {
    issues.push({ code: 'anthropomorphic_claim' })
  }
  if (/(self_state_versions|affect_markers|relationship_evidence|process_[a-z0-9_]+|\blayer\b)/i.test(body)) {
    issues.push({ code: 'internal_table' })
  }
  return { ok: issues.length === 0, issues }
}

const PHRASE_MISREMEMBERED = '近来有几件事我记岔过，先别说得太满'
const PHRASE_OVERCLAIM = '近来有些话说得太满了，先留点余地'
const PHRASE_CONFLICT = '有些事我看到两种说法，先不急着下结论'

/**
 * The single `mid` experience phrase, or `null` when the signals carry no
 * natural wording. Never contains a number or a percentage.
 */
export function midExperiencePhrase(signals) {
  const s = signals && typeof signals === 'object' ? signals : {}
  const count = (value) => (Array.isArray(value) ? value.length : (Number(value) || 0))
  const corrected = Number(s.corrected) || 0
  const stale = count(s.stale_claims)
  const overclaim = count(s.overclaim_flags)
  const conflict = Number(s.conflict_unresolved) || 0
  let phrase = null
  if (corrected > 0 || stale > 0) phrase = PHRASE_MISREMEMBERED
  else if (overclaim > 0) phrase = PHRASE_OVERCLAIM
  else if (conflict > 0) phrase = PHRASE_CONFLICT
  if (!phrase) return null
  if (phrase.length > METACOG_MID_MAX_CHARS) return null
  if (!scanMetacogText(phrase).ok) return null
  return phrase
}

/* -------------------------------------------------------------------------- */
/* Signal computation                                                          */
/* -------------------------------------------------------------------------- */

function episodeRefsOf(value) {
  const refs = parseList(value)
  const ids = []
  for (const ref of refs) {
    if (typeof ref === 'string') {
      if (ref.startsWith('episode:')) ids.push(ref.slice('episode:'.length))
    } else if (ref && typeof ref === 'object') {
      const type = String(ref.type ?? ref.kind ?? '')
      if ((type === 'episode' || type === '') && typeof ref.id === 'string') ids.push(ref.id)
    }
  }
  return uniqueStrings(ids)
}

function correctionsInWindow(db, since, now, limit) {
  return safeAll(db, `SELECT id, episode_id, created_at FROM episode_corrections
    WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT ?`, since, now, limit)
}

function tracesInWindow(db, since, now, limit) {
  // recall_traces has no subject_id column (single-subject store); the
  // window itself is the scope.
  return safeAll(db, `SELECT * FROM recall_traces
    WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT ?`, since, now, limit)
}

function staleClaims(db, subjectId, now) {
  const entries = safeAll(db, `SELECT id, evidence_refs_json, updated_at, status, superseded_by
    FROM memory_entries WHERE subject_id = ? AND status <> 'tombstoned' ORDER BY updated_at DESC, id LIMIT ?`, subjectId, COLLECT_LIMIT)
  const claims = []
  for (const entry of entries) {
    const updatedAt = Number(entry.updated_at) || 0
    const episodeIds = episodeRefsOf(entry.evidence_refs_json)
    let correction = null
    for (const episodeId of episodeIds) {
      const row = safeGet(db, `SELECT id, episode_id, created_at, new_content FROM episode_corrections
        WHERE episode_id = ? AND created_at > ? ORDER BY created_at DESC, id DESC LIMIT 1`, episodeId, updatedAt)
      if (row && (!correction || Number(row.created_at) > Number(correction.created_at))) correction = row
    }
    const superseded = entry.status === 'superseded'
    if (!correction && !superseded) continue
    const refs = []
    if (correction) {
      refs.push(`correction:${correction.id}`)
      refs.push(`episode:${correction.episode_id}`)
    }
    if (superseded) refs.push(`memory_entry:${entry.id}`)
    claims.push({
      entry_id: entry.id,
      entryId: entry.id,
      corrected: true,
      reason: correction ? 'corrected_unconfirmed' : 'superseded',
      evidence_refs: uniqueStrings(refs),
      observed_at: correction ? Number(correction.created_at) || now : Number(entry.updated_at) || now,
    })
  }
  return claims
}

function overclaimFlags(db, corrections) {
  const flags = []
  for (const correction of corrections) {
    const episode = safeGet(db, 'SELECT id, session_id, turn_id FROM episodes WHERE id = ?', correction.episode_id)
    if (!episode) continue
    const trace = episode.turn_id
      ? safeGet(db, `SELECT id, session_id, turn_id, injected_ids_json FROM recall_traces
          WHERE turn_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`, episode.turn_id)
      : null
    if (!trace) continue
    if (parseList(trace.injected_ids_json).length === 0) continue
    flags.push({
      trace_id: trace.id,
      turn_id: trace.turn_id,
      correction_id: correction.id,
      episode_id: correction.episode_id,
      evidence_refs: uniqueStrings([`correction:${correction.id}`, `episode:${correction.episode_id}`, `trace:${trace.id}`]),
      observed_at: Number(correction.created_at) || 0,
    })
  }
  return flags
}

/**
 * Compute the metacognition signals for the last `windowDays` days.
 * Pure read; returns the counts/arrays documented in 实现文档 §2.4.
 * Cap: at most `tracesPerRun` traces and `signalsPerRun` array entries.
 */
export function computeMetacogSignals({ store, subjectId = 'default', now = Date.now() } = {}) {
  const signals = {
    correction_rate: null,
    injected: 0,
    corrected: 0,
    stale_claims: [],
    overclaim_flags: [],
    conflict_unresolved: 0,
  }
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return signals
  const windowMs = METACOG_LIMITS.windowDays * DAY_MS
  const since = Number(now) - windowMs

  const traces = tracesInWindow(db, since, now, METACOG_LIMITS.tracesPerRun)
  for (const trace of traces) signals.injected += parseList(trace.injected_ids_json).length

  const corrections = correctionsInWindow(db, since, now, COLLECT_LIMIT * 5)
  signals.corrected = corrections.length

  if (signals.injected > 0) {
    signals.correction_rate = Math.round((signals.corrected / signals.injected) * 10000) / 10000
  }

  const stale = staleClaims(db, subjectId, now)
  const overclaim = overclaimFlags(db, corrections.slice(0, COLLECT_LIMIT))
  const room = METACOG_LIMITS.signalsPerRun
  signals.stale_claims = stale.slice(0, room)
  signals.overclaim_flags = overclaim.slice(0, Math.max(0, room - signals.stale_claims.length))

  const conflict = safeGet(db, 'SELECT COUNT(*) AS n FROM relationships WHERE subject_id = ? AND review_needed = 1', subjectId)
  signals.conflict_unresolved = Number(conflict?.n) || 0

  return signals
}

/** Latest input timestamp for the cursor: any trace/correction/flag newer than it is new work. */
function latestInputAt(db, subjectId, now) {
  const since = Number(now) - METACOG_LIMITS.windowDays * DAY_MS
  let latest = 0
  const trace = safeGet(db, 'SELECT MAX(created_at) AS t FROM recall_traces WHERE created_at >= ? AND created_at <= ?', since, now)
  latest = Math.max(latest, Number(trace?.t) || 0)
  const correction = safeGet(db, 'SELECT MAX(created_at) AS t FROM episode_corrections WHERE created_at >= ? AND created_at <= ?', since, now)
  latest = Math.max(latest, Number(correction?.t) || 0)
  const entry = safeGet(db, `SELECT MAX(updated_at) AS t FROM memory_entries
    WHERE subject_id = ? AND status = 'superseded'`, subjectId)
  latest = Math.max(latest, Number(entry?.t) || 0)
  const relationship = safeGet(db, 'SELECT MAX(updated_at) AS t FROM relationships WHERE subject_id = ? AND review_needed = 1', subjectId)
  latest = Math.max(latest, Number(relationship?.t) || 0)
  const overdue = safeGet(db, `SELECT MAX(due_at) AS t FROM prospective_items
    WHERE subject_id = ? AND status IN ('active', 'surfaced', 'pending') AND due_at IS NOT NULL AND due_at <= ?`, subjectId, now)
  latest = Math.max(latest, Number(overdue?.t) || 0)
  return latest
}

function midWritesToday(db, subjectId, now) {
  const row = safeGet(db, `SELECT COUNT(*) AS n FROM self_state_versions
    WHERE subject_id = ? AND layer = 'mid' AND created_at >= ?`, subjectId, localDayStart(now))
  return Number(row?.n) || 0
}

function previousMidText(db, subjectId) {
  const row = safeGet(db, `SELECT text FROM self_state_versions WHERE subject_id = ? AND layer = 'mid'
    ORDER BY version DESC LIMIT 1`, subjectId)
  return row?.text ?? null
}

/** Evidence refs backing the mid phrase: every signal family that fired. */
function midEvidence(db, subjectId, signals, now) {
  const refs = []
  for (const claim of signals.stale_claims) refs.push(...(claim.evidence_refs ?? []))
  for (const flag of signals.overclaim_flags) refs.push(...(flag.evidence_refs ?? []))
  if (signals.corrected > 0) {
    const since = Number(now) - METACOG_LIMITS.windowDays * DAY_MS
    for (const row of correctionsInWindow(db, since, now, COLLECT_LIMIT)) refs.push(`correction:${row.id}`, `episode:${row.episode_id}`)
  }
  if (signals.conflict_unresolved > 0) {
    for (const row of safeAll(db, 'SELECT id FROM relationships WHERE subject_id = ? AND review_needed = 1 ORDER BY updated_at DESC, id LIMIT ?', subjectId, COLLECT_LIMIT)) {
      refs.push(`relationship:${row.id}`)
    }
  }
  return uniqueStrings(refs).slice(0, METACOG_LIMITS.signalsPerRun)
}

function traceCount(db, now) {
  const since = Number(now) - METACOG_LIMITS.windowDays * DAY_MS
  const row = safeGet(db, 'SELECT COUNT(*) AS n FROM recall_traces WHERE created_at >= ? AND created_at <= ?', since, now)
  return Number(row?.n) || 0
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                     */
/* -------------------------------------------------------------------------- */

function writeMid(store, subjectId, text, evidence, previousText, now) {
  if (typeof store.writeSelfState === 'function') {
    return store.writeSelfState({
      subjectId,
      layer: 'mid',
      text,
      source: METACOG_SOURCE,
      evidenceRefs: evidence,
      diff: { previous_text: previousText ?? null, changed_facets: ['mid_experience'], evidence_refs: evidence },
      createdAt: now,
    })
  }
  const version = typeof store.nextSelfStateVersion === 'function'
    ? store.nextSelfStateVersion(subjectId, 'mid')
    : ((store.db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM self_state_versions WHERE subject_id = ? AND layer = 'mid'").get(subjectId)?.v ?? 0) + 1)
  store.addSelfState({
    id: `self:${subjectId}:mid:${version}`, subjectId, version, text,
    diff: { previous_text: previousText ?? null, changed_facets: ['mid_experience'], evidence_refs: evidence },
    createdAt: now, layer: 'mid', source: METACOG_SOURCE, evidenceRefs: evidence,
  })
  return { id: `self:${subjectId}:mid:${version}`, version, layer: 'mid' }
}

export const metacognitionHandler = {
  name: METACOG_PROCESS_NAME,
  ops: Object.freeze(['write_self_state']),
  plan({ store, subjectId = 'default', cursor = {}, now = Date.now(), limits = {} }) {
    const db = store.db
    const signals = computeMetacogSignals({ store, subjectId, now })
    const parsed = parseCursor(cursor)
    const inputAt = latestInputAt(db, subjectId, now)
    const hasSignals = signals.injected > 0 || signals.corrected > 0
      || signals.stale_claims.length > 0 || signals.overclaim_flags.length > 0
      || signals.conflict_unresolved > 0

    // No input at all, or nothing new since the last run: no receipt, no
    // version (同日二次无新输入不产版本).
    if (!hasSignals || inputAt <= parsed.input_at || inputAt <= 0) return { ops: [], skip: 'no_work' }

    // FR-34 / R18: mid is shared with FR-33, combined ≤ 3/day.
    if (midWritesToday(db, subjectId, now) >= METACOG_MID_PER_DAY) return { ops: [], skip: 'rate_limit' }

    const phrase = midExperiencePhrase(signals)
    const scanned = traceCount(db, now)
    const inputCount = Math.min(Number(limits.maxInput) || 40, scanned + signals.corrected)
    const cursorAfter = { input_at: inputAt, at: now }
    const receipt = { metacog_signals: signals }

    if (!phrase) {
      // Counts still land in the receipt; nothing is injected.
      return { ops: [], cursorAfter, receipt: { ...receipt, mid_written: false }, inputCount }
    }
    const previousText = previousMidText(db, subjectId)
    if (previousText === phrase) {
      return { ops: [], cursorAfter, receipt: { ...receipt, mid_written: false, mid_duplicate: true }, inputCount }
    }
    const evidence = midEvidence(db, subjectId, signals, now)
    if (evidence.length === 0) {
      return { ops: [], cursorAfter, receipt: { ...receipt, mid_written: false, mid_evidence_missing: true }, inputCount }
    }
    return {
      ops: [{
        op: 'write_self_state',
        layer: 'mid',
        text: phrase,
        source: METACOG_SOURCE,
        evidence_refs: evidence,
        previous_text: previousText,
      }],
      cursorAfter,
      receipt: { ...receipt, mid_written: true },
      inputCount,
    }
  },
  apply({ store, subjectId = 'default', op, now = Date.now() }) {
    if (op.op !== 'write_self_state') {
      throw Object.assign(new Error(`unknown metacognition op: ${op.op}`), { code: 'PROCESS_INVALID_OPS' })
    }
    if (op.layer !== 'mid') {
      throw Object.assign(new Error('metacognition may only write the mid layer'), { code: 'METACOG_INVALID_LAYER' })
    }
    if (!scanMetacogText(op.text).ok) {
      throw Object.assign(new Error('metacognition phrase failed the text scan'), { code: 'METACOG_UNSAFE_TEXT' })
    }
    if (String(op.text ?? '').length > METACOG_MID_MAX_CHARS) {
      throw Object.assign(new Error('metacognition phrase is too long'), { code: 'METACOG_TEXT_TOO_LONG' })
    }
    const evidence = uniqueStrings(Array.isArray(op.evidence_refs) ? op.evidence_refs : [])
    if (evidence.length === 0) {
      throw Object.assign(new Error('metacognition phrase requires evidence'), { code: 'METACOG_EVIDENCE_REQUIRED' })
    }
    writeMid(store, subjectId, op.text, evidence, op.previous_text ?? null, now)
  },
}

/** Deterministic short digest of the signal shape (used by tests/observability helpers). */
export function metacogDigest(signals) {
  const s = signals && typeof signals === 'object' ? signals : {}
  const canonical = JSON.stringify({
    injected: Number(s.injected) || 0,
    corrected: Number(s.corrected) || 0,
    stale: (s.stale_claims ?? []).map((item) => item.entry_id ?? item.entryId ?? ''),
    overclaim: (s.overclaim_flags ?? []).map((item) => item.correction_id ?? ''),
    conflict: Number(s.conflict_unresolved) || 0,
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}
