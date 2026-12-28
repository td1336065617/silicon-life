/**
 * process-narrative.mjs — v0.9 batch 3 (FR-33; C-18 slow/mid; NFR-15).
 *
 * The slow layer's only writer (plus the main `mid` writer). It turns new
 * reflections and major events into ONE layered self-state version per run:
 *
 *   - slow (≤1/day): only with ≥2 independent new reflections OR ≥1 major
 *     event (a "我原来以为…现在…" correction, an overdue promise, or a
 *     relationship flagged `review_needed`);
 *   - mid  (≤3/day, shared with FR-32): one new reflection that does not
 *     reach the slow bar.
 *
 * Every version carries `diff_json {previous_text, changed_facets[],
 * evidence_refs[]}` and `source='process:narrative'`, and its history is
 * appended to `state_versions` by the store write entry. It never writes
 * `fast`, never overwrites a historical version and never touches identity.
 *
 * Trait labels are rejected by pattern only (`我是一个?…的人`, `我天生`,
 * `我一向`, `我这种人`, `我性格`); a bare `我是` is NOT a trait label, so
 * "我是昨天才想明白的" and "我是 AI" pass.
 *
 * Rules only. No model call, no egress.
 * Handler shape follows process-runner.mjs:
 *   { name:'narrative', ops, plan(input), apply({store, subjectId, op, now}) }
 */
import { createHash } from 'node:crypto'

export const NARRATIVE_LIMITS = Object.freeze({
  maxCharsPerLayer: 200,
  slowPerDay: 1,
  midPerDay: 3,
  minReflectionsForSlow: 2,
  lookbackDays: 14,
})

export const NARRATIVE_PROCESS_NAME = 'narrative'
export const NARRATIVE_SOURCE = 'process:narrative'

/** FR-33 / R8: trait-label sentence patterns only — never a bare `我是`. */
export const TRAIT_PATTERNS = Object.freeze([
  /我是(?:一个|个|名)?.{0,12}的人/,
  /我天生/,
  /我一向/,
  /我这种人/,
  /我性格/,
])

/**
 * Placeholder bodies the reflection writer uses when the model returned no
 * text (`diary-policy.mjs`): `（内部反思未记录文字。）` for a no-op
 * reflection and `（内部反思更新了自状态。）` when only the state changed.
 * The row itself is a day-level receipt (idempotency slot), not reflection
 * content, so the narrative process must never quote it as evidence.
 */
export const REFLECTION_PLACEHOLDERS = Object.freeze([
  '（内部反思未记录文字。）',
  '（内部反思更新了自状态。）',
])

/** True when the text is empty or one of the writer placeholder bodies. */
export function isPlaceholderReflectionText(text) {
  const body = typeof text === 'string' ? text.trim() : ''
  if (body.length === 0) return true
  if (REFLECTION_PLACEHOLDERS.includes(body)) return true
  const inner = body
    .replace(/^[\s（(\[【“”"'‘’。.!！?？,，;；:：、]+/u, '')
    .replace(/[\s）)\]】“”"'‘’。.!！?？,，;；:：、]+$/u, '')
  if (inner.length === 0) return true
  return inner === '内部反思未记录文字' || inner === '内部反思更新了自状态'
}

/**
 * A reflection row is evidence for the narrative layers only when it carries
 * real content AND records an actual state change:
 *  - empty / whitespace-only / punctuation-only text is not content;
 *  - a placeholder body is a receipt, not content;
 *  - before_state == after_state means the reflection explicitly recorded no
 *    self-state change, so it cannot justify a new slow/mid version.
 * Legacy rows that never recorded a state (both sides empty) stay usable.
 */
export function isReflectionEvidence(row) {
  if (!row || typeof row !== 'object') return false
  const text = typeof row.text === 'string' ? row.text.trim() : ''
  if (isPlaceholderReflectionText(text)) return false
  const before = typeof row.before_state === 'string' ? row.before_state.trim() : ''
  const after = typeof row.after_state === 'string' ? row.after_state.trim() : ''
  if (before.length > 0 && after.length > 0 && before === after) return false
  return true
}

const DAY_MS = 86_400_000
const REFLECTION_LIMIT = 40
const MAJOR_LIMIT = 40
const CORRECTION_MAJOR = /(原来|以前|之前|本来).{0,12}(以为|觉得|想|认为)|现在才(明白|知道|懂|发现)|(以为|觉得).{0,30}现在/

/* -------------------------------------------------------------------------- */
/* Scans and small helpers                                                     */
/* -------------------------------------------------------------------------- */

/**
 * True when the text contains a trait-label sentence. Returns `{ ok, issues }`.
 * Only the narrow `TRAIT_PATTERNS` are matched: "我是昨天才想明白的" and
 * "我是 AI" are not trait labels and stay accepted (R8).
 */
export function scanTraitLabel(text) {
  const body = typeof text === 'string' ? text : String(text ?? '')
  const issues = []
  for (const pattern of TRAIT_PATTERNS) {
    if (pattern.test(body)) issues.push({ code: 'trait_label' })
  }
  const unique = []
  const seen = new Set()
  for (const issue of issues) {
    if (seen.has(issue.code)) continue
    seen.add(issue.code)
    unique.push(issue)
  }
  return { ok: unique.length === 0, issues: unique }
}

function safeAll(db, sql, ...args) {
  try { return db.prepare(sql).all(...args) } catch { return [] }
}

function safeGet(db, sql, ...args) {
  try { return db.prepare(sql).get(...args) ?? null } catch { return null }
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

/** Production reflection ids already carry the `reflection:` kind prefix. */
function reflectionEvidenceRef(row) {
  const id = String(row?.id ?? '')
  return id.startsWith('reflection:') ? id : `reflection:${id}`
}

function stripTrailingPunctuation(value) {
  return String(value ?? '').trim().replace(/[。！？，；、.!?,;：:\s]+$/u, '')
}

function clipText(value, max) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function parseCursor(cursor, now, lookbackDays) {
  const c = cursor && typeof cursor === 'object' && !Array.isArray(cursor) ? cursor : {}
  const floor = Number(now) - Number(lookbackDays) * DAY_MS
  const at = Number(c.reflection_at)
  return {
    reflection_at: Number.isFinite(at) && at > floor ? at : floor,
    reflection_id: typeof c.reflection_id === 'string' ? c.reflection_id : '',
  }
}

/* -------------------------------------------------------------------------- */
/* Inputs                                                                      */
/* -------------------------------------------------------------------------- */

function newReflections(db, subjectId, parsed, lookbackDays, now) {
  const floor = Number(now) - Number(lookbackDays) * DAY_MS
  const rows = safeAll(db, `SELECT id, day, text, before_state, after_state, created_at FROM reflections
    WHERE subject_id = ? AND created_at >= ? AND created_at <= ?
      AND (created_at > ? OR (created_at = ? AND id > ?))
    ORDER BY created_at, id LIMIT ?`, subjectId, floor, now, parsed.reflection_at, parsed.reflection_at, parsed.reflection_id, REFLECTION_LIMIT)
  // Distinct reflection rows are independent evidence (dedupe by id).
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (typeof row.id !== 'string' || seen.has(row.id)) continue
    seen.add(row.id)
    out.push(row)
  }
  return out
}

/** Major-event candidates: "我原来以为…现在…" corrections, overdue promises, review-needed relationships. */
function majorEvents(db, subjectId, now, lookbackDays) {
  const floor = Number(now) - Number(lookbackDays) * DAY_MS
  const events = []

  const corrections = safeAll(db, `SELECT id, episode_id, old_content, new_content, reason, created_at
    FROM episode_corrections WHERE created_at >= ? AND created_at <= ?
    ORDER BY created_at DESC, id DESC LIMIT ?`, floor, now, MAJOR_LIMIT)
  for (const row of corrections) {
    const haystack = `${row.new_content ?? ''} ${row.old_content ?? ''} ${row.reason ?? ''}`
    if (!CORRECTION_MAJOR.test(haystack)) continue
    events.push({
      type: 'correction',
      id: row.id,
      evidence_refs: uniqueStrings([`correction:${row.id}`, row.episode_id ? `episode:${row.episode_id}` : null]),
      observed_at: Number(row.created_at) || now,
    })
  }

  const overdue = safeAll(db, `SELECT id, due_at FROM prospective_items
    WHERE subject_id = ? AND status IN ('active', 'surfaced', 'pending') AND due_at IS NOT NULL AND due_at <= ?
    ORDER BY due_at DESC, id DESC LIMIT ?`, subjectId, now, MAJOR_LIMIT)
  for (const row of overdue) {
    events.push({ type: 'promise_overdue', id: row.id, evidence_refs: [`prospective:${row.id}`], observed_at: Number(row.due_at) || now })
  }

  const review = safeAll(db, `SELECT id, updated_at FROM relationships
    WHERE subject_id = ? AND review_needed = 1 ORDER BY updated_at DESC, id DESC LIMIT ?`, subjectId, MAJOR_LIMIT)
  for (const row of review) {
    events.push({ type: 'relationship_review', id: row.id, evidence_refs: [`relationship:${row.id}`], observed_at: Number(row.updated_at) || now })
  }

  return events.slice(0, MAJOR_LIMIT)
}

function layerRows(db, subjectId) {
  const pick = (layer) => safeGet(db, `SELECT * FROM self_state_versions
    WHERE subject_id = ? AND layer = ? ORDER BY version DESC LIMIT 1`, subjectId, layer)
  return { narrative: pick('narrative'), slow: pick('slow'), mid: pick('mid') }
}

function writesToday(db, subjectId, layer, now) {
  const row = safeGet(db, `SELECT COUNT(*) AS n FROM self_state_versions
    WHERE subject_id = ? AND layer = ? AND created_at >= ?`, subjectId, layer, localDayStart(now))
  return Number(row?.n) || 0
}

/* -------------------------------------------------------------------------- */
/* Text composition (rule templates over the evidence)                         */
/* -------------------------------------------------------------------------- */

function composeSlowText({ reflections, majorEvents: events }) {
  const ordered = [...reflections].sort((a, b) => (Number(a.created_at) - Number(b.created_at)) || String(a.id).localeCompare(String(b.id)))
  const beforeRow = ordered.find((row) => typeof row.before_state === 'string' && row.before_state.trim().length > 0)
  const afterRow = [...ordered].reverse().find((row) => typeof row.after_state === 'string' && row.after_state.trim().length > 0)
  let before = beforeRow ? stripTrailingPunctuation(beforeRow.before_state) : ''
  let after = afterRow ? stripTrailingPunctuation(afterRow.after_state) : ''
  // The evidence may resolve to the very same state on both sides (e.g. a
  // reflection that reverted to the old state). Repeating it in the
  // "我以前觉得 X，现在 X" template reads as broken; say it stayed the same.
  const sameState = before.length > 0 && before === after
  const correctionEvent = events.find((event) => event.type === 'correction')
  if (!before && correctionEvent) before = '有些事会照原来的样子走'
  if (!after && correctionEvent) after = '有些事得重新看过再确认'
  if (!before) before = '把事记清楚就够了'
  if (!after) after = '更愿意先停下来核对一下'
  // The "because" clause quotes the latest new reflection (clipped), so the
  // slow text is traceable to its evidence and the same trait/length scans
  // cover it as for `mid`. With no new reflection (a major-event-only run)
  // it falls back to the event clause.
  const gist = ordered.length > 0 ? clipText(stripTrailingPunctuation(ordered[ordered.length - 1].text), 50) : ''
  const reason = gist.length > 0 ? `最近的反思让我想到：${gist}` : '最近有些事让我重新想过'
  if (sameState) {
    return clipText(`我以前觉得${clipText(before, 45)}，现在还是这样，是因为${reason}。`, NARRATIVE_LIMITS.maxCharsPerLayer)
  }
  return clipText(`我以前觉得${clipText(before, 45)}，现在${clipText(after, 60)}，是因为${reason}。`, NARRATIVE_LIMITS.maxCharsPerLayer)
}

function composeMidText({ reflections }) {
  const ordered = [...reflections].sort((a, b) => (Number(a.created_at) - Number(b.created_at)) || String(a.id).localeCompare(String(b.id)))
  const latest = ordered[ordered.length - 1]
  if (!latest) return null
  const gist = clipText(stripTrailingPunctuation(latest.text), 150)
  if (gist.length === 0) return null
  return clipText(`近来我在想${gist}，这一章先记着，慢慢来。`, NARRATIVE_LIMITS.maxCharsPerLayer)
}

/* -------------------------------------------------------------------------- */
/* Plan / handler                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Pure plan for one narrative run. Exported for direct testing.
 * Returns a process-runner plan (`{ops, cursorAfter, receipt, inputCount}`
 * or `{ops:[], skip:'no_work'|'rate_limit'}`). A trait-label hit throws a
 * `trait_label` error so the runner rejects the whole batch and the previous
 * versions stay untouched.
 */
export function narrativePlan({ store, subjectId = 'default', now = Date.now(), cursor = {}, limits = {} } = {}) {
  const db = store.db
  const L = { ...NARRATIVE_LIMITS, ...(limits ?? {}) }
  const parsed = parseCursor(cursor, now, L.lookbackDays)
  const seenReflections = newReflections(db, subjectId, parsed, L.lookbackDays, now)
  // Placeholder / empty / no-change rows are day receipts, not evidence
  // (C15: slow v1 quoted 内部反思未记录文字 and repeated the old narrative).
  const reflections = seenReflections.filter(isReflectionEvidence)
  const events = majorEvents(db, subjectId, now, L.lookbackDays)
  const latest = layerRows(db, subjectId)

  const slowCandidate = reflections.length >= Number(L.minReflectionsForSlow) || events.length >= 1
  const midCandidate = reflections.length >= 1
  if (!slowCandidate && !midCandidate) return { ops: [], skip: 'no_work' }

  const layer = slowCandidate ? 'slow' : 'mid'
  const text = layer === 'slow'
    ? composeSlowText({ reflections, majorEvents: events })
    : composeMidText({ reflections })
  // The cursor advances past every row we looked at, including ignored ones,
  // so placeholder receipts never get re-scanned forever.
  const cursorRow = seenReflections.length > 0 ? seenReflections[seenReflections.length - 1] : null
  const cursorAfter = cursorRow
    ? {
      reflection_at: Number(cursorRow.created_at) || parsed.reflection_at,
      reflection_id: cursorRow.id,
    }
    : { reflection_at: parsed.reflection_at, reflection_id: parsed.reflection_id }
  if (!text) return { ops: [], cursorAfter, receipt: { layer, written: false, reason: 'no_wording' } }

  // R8: a trait label rejects the whole batch; the previous version is kept.
  if (!scanTraitLabel(text).ok) {
    throw Object.assign(new Error('trait_label'), { code: 'trait_label' })
  }

  // Frequency ceilings (FR-34): slow ≤1/day, mid ≤3/day across both writers.
  if (layer === 'slow' && writesToday(db, subjectId, 'slow', now) >= Number(L.slowPerDay)) {
    return { ops: [], skip: 'rate_limit' }
  }
  if (layer === 'mid' && writesToday(db, subjectId, 'mid', now) >= Number(L.midPerDay)) {
    return { ops: [], skip: 'rate_limit' }
  }

  const currentText = layer === 'slow' ? (latest.slow?.text ?? null) : (latest.mid?.text ?? null)
  if (currentText === text) return { ops: [], cursorAfter, receipt: { layer, written: false, reason: 'unchanged' } }

  // R10: slow and narrative must never carry the same text.
  if (layer === 'slow' && latest.narrative?.text === text) {
    return { ops: [], cursorAfter, receipt: { layer, written: false, rejected: ['same_as_narrative'] } }
  }

  const evidence = layer === 'slow'
    ? uniqueStrings([...reflections.map(reflectionEvidenceRef), ...events.flatMap((event) => event.evidence_refs)])
    : uniqueStrings(reflections.map(reflectionEvidenceRef))
  if (evidence.length === 0) {
    return { ops: [], cursorAfter, receipt: { layer, written: false, reason: 'no_evidence' } }
  }

  const changedFacets = layer === 'slow' ? ['autobiography'] : ['chapter']
  return {
    ops: [{
      op: 'write_self_state',
      layer,
      text,
      source: NARRATIVE_SOURCE,
      evidence_refs: evidence.slice(0, 20),
      previous_text: layer === 'slow' ? (latest.slow?.text ?? null) : (latest.mid?.text ?? null),
      changed_facets: changedFacets,
    }],
    cursorAfter,
    receipt: {
      layer,
      written: true,
      chars: text.length,
      reflections: reflections.length,
      ignored_reflections: seenReflections.length - reflections.length,
      major_events: events.length,
    },
    inputCount: Math.min(Number(limits.maxInput) || 40, reflections.length + events.length),
  }
}

function writeLayer(store, entry) {
  if (typeof store.writeSelfState === 'function') return store.writeSelfState(entry)
  const version = typeof store.nextSelfStateVersion === 'function'
    ? store.nextSelfStateVersion(entry.subjectId, entry.layer)
    : ((store.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM self_state_versions WHERE subject_id = ? AND layer = ?')
      .get(entry.subjectId, entry.layer)?.v ?? 0) + 1)
  const id = `self:${entry.subjectId}:${entry.layer}:${version}`
  store.addSelfState({
    id, subjectId: entry.subjectId, version, text: entry.text, diff: entry.diff,
    createdAt: entry.createdAt, layer: entry.layer, source: entry.source, evidenceRefs: entry.evidenceRefs,
  })
  return { id, version, layer: entry.layer }
}

export const narrativeHandler = {
  name: NARRATIVE_PROCESS_NAME,
  ops: Object.freeze(['write_self_state']),
  plan({ store, subjectId = 'default', cursor = {}, now = Date.now(), limits = {} }) {
    return narrativePlan({ store, subjectId, cursor, now, limits })
  },
  apply({ store, subjectId = 'default', op, now = Date.now() }) {
    if (op.op !== 'write_self_state') {
      throw Object.assign(new Error(`unknown narrative op: ${op.op}`), { code: 'PROCESS_INVALID_OPS' })
    }
    if (op.layer !== 'slow' && op.layer !== 'mid') {
      throw Object.assign(new Error('narrative may only write the slow or mid layer'), { code: 'NARRATIVE_INVALID_LAYER' })
    }
    const text = String(op.text ?? '')
    if (text.length === 0 || text.length > NARRATIVE_LIMITS.maxCharsPerLayer) {
      throw Object.assign(new Error('narrative text length is out of range'), { code: 'NARRATIVE_TEXT_TOO_LONG' })
    }
    if (!scanTraitLabel(text).ok) {
      throw Object.assign(new Error('trait_label'), { code: 'trait_label' })
    }
    const evidence = uniqueStrings(Array.isArray(op.evidence_refs) ? op.evidence_refs : [])
    if (evidence.length === 0) {
      throw Object.assign(new Error('narrative text requires evidence'), { code: 'NARRATIVE_EVIDENCE_REQUIRED' })
    }
    const changedFacets = Array.isArray(op.changed_facets) && op.changed_facets.length > 0
      ? op.changed_facets
      : (op.layer === 'slow' ? ['autobiography'] : ['chapter'])
    writeLayer(store, {
      subjectId,
      layer: op.layer,
      text,
      source: NARRATIVE_SOURCE,
      evidenceRefs: evidence,
      diff: {
        previous_text: op.previous_text ?? null,
        changed_facets: changedFacets,
        evidence_refs: evidence,
      },
      createdAt: now,
    })
  },
}

/** Deterministic short digest of a narrative plan (trace helper). */
export function narrativeDigest(plan) {
  const op = Array.isArray(plan?.ops) ? plan.ops[0] : null
  const canonical = JSON.stringify({
    layer: op?.layer ?? null,
    text: op?.text ?? null,
    evidence: op?.evidence_refs ?? [],
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

/* -------------------------------------------------------------------------- */
/* v2.2 §4.1: model-call summary source (whitelisted fields + opaque handle)   */
/* -------------------------------------------------------------------------- */

/** `n:<8 hex>` = sha256(subjectId|layer|version)[:8] — never a raw id. */
export function narrativeModelHandle({ subjectId = 'default', layer, version }) {
  return `n:${createHash('sha256').update(`${subjectId}|${layer}|${Number(version) || 0}`).digest('hex').slice(0, 8)}`
}

/**
 * Build the structured summary for one successful narrative run. Only the
 * v2.2 §4.1 whitelisted fields: no reflection/event text, no state text, no
 * evidence refs, no absolute timestamps. `handleMap` is local only and is
 * never sent to the model.
 */
export function narrativeModelSummarySource({ store, subjectId = 'default', receipt = {} } = {}) {
  const db = store?.db
  const layer = receipt?.layer === 'slow' || receipt?.layer === 'mid' ? receipt.layer : null
  const row = layer && db
    ? safeGet(db, `SELECT * FROM self_state_versions
      WHERE subject_id = ? AND layer = ? ORDER BY version DESC LIMIT 1`, subjectId, layer)
    : null
  const changedFacets = layer === 'slow' ? ['autobiography'] : (layer === 'mid' ? ['chapter'] : [])
  const summary = {
    layer,
    written: receipt?.written === true,
    reflections: Number(receipt?.reflections) || 0,
    ignoredReflections: Number(receipt?.ignored_reflections) || 0,
    majorEvents: Number(receipt?.major_events) || 0,
    windowDays: NARRATIVE_LIMITS.lookbackDays,
    changedFacets,
  }
  const handles = []
  const handleMap = {}
  if (row && layer) {
    const version = Number(row.version) || 0
    const handle = narrativeModelHandle({ subjectId, layer, version })
    let refs = []
    try {
      const parsed = JSON.parse(typeof row.evidence_refs_json === 'string' ? row.evidence_refs_json : '[]')
      if (Array.isArray(parsed)) refs = parsed.filter((item) => typeof item === 'string' && item.length > 0)
    } catch { refs = [] }
    handles.push(handle)
    handleMap[handle] = {
      kind: 'self_state', signal: null, index: 0,
      ids: [row.id, `self_state:${row.id}`, ...refs], refs, layer, version,
    }
  }
  return { summary: { ...summary, handles }, handles, handleMap }
}
