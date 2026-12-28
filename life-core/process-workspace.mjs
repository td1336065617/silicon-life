/**
 * process-workspace.mjs — v2.1.0 (FR-62; C-32) + FR-64 hint entry.
 *
 * The finite workspace is an ASSEMBLY-TIME, READ-ONLY projection of the
 * existing derived tables. It is not a table, not a cache, not a queue and it
 * never reaches recall / context / injection (one voice).
 *
 * `assembleWorkspace({store, root, subjectId, now, turnId?})`:
 *   1. workspace switch off / schema not migrated → `{enabled:false,items:[],conflictsOpen:0}`
 *   2. fresh guard read (fail closed: read error → empty workspace)
 *   3. source projections (SQL LIMIT ≤ 200; no body text is ever selected):
 *        observation ← affect_markers (active, not expired, intensity ≥ 0.3)
 *        impression  ← relationships (review_needed=1 or new evidence ≤ 7d)
 *        candidate   ← self_state_versions slow/mid metadata only
 *        conflict    ← open_decisions provenance 'process:workspace'
 *        hint        ← selectHabitHint (hints ∧ workspace switch)
 *   4. drop guarded / expired / unbacked / instruction-like items
 *   5. sort per kind, cap per kind + total 12, build fixed-field envelopes
 *      (opaque handles only — no body text, no prompt, no bare ids)
 *   6. in-memory `trace` (never persisted; conflicts/audit are stored by the
 *      conflict flow, not by assembly)
 *
 * No writes, no audit, no trace table, no model call, no message outlet.
 */
import { createHash } from 'node:crypto'
import { readGuardsFresh } from './recall-guard.mjs'
import { isInstructionLike } from './trust-gate.mjs'
import { resolveWorkspaceEnabled, resolveHintsEnabled } from './life-switches.mjs'
import { selectHabitHint } from './habit-hint.mjs'
import { narrativeModelHandle } from './process-narrative.mjs'
import { computeMetacogSignals, metacognitionModelHandle } from './process-metacognition.mjs'
import {
  RELATIONSHIP_PROCESS_VERSION, METACOGNITION_PROCESS_VERSION, NARRATIVE_PROCESS_VERSION,
  SENTIMENT_PROCESS_VERSION, HABIT_PROCESS_VERSION, CONFLICT_DIMENSION_BY_QUESTION,
} from './process-registry.mjs'

export const WORKSPACE_LIMITS = Object.freeze({
  maxItems: 12,
  maxPerKind: 4,
  maxSummaryChars: 120,
  maxEvidenceRefs: 3,
  ttlDays: 14,
  hintMax: 1,
})

export const CONFLICT_PROVENANCE = 'process:workspace'
export const CONFLICT_CHOICES = Object.freeze(['adopt_a', 'adopt_b', 'keep_both', 'reject_both'])
export const CONFLICT_DIMENSIONS = Object.freeze({
  relationship_polarity: '关系证据极性',
  self_narrative_correction: '自我叙事与纠正',
})

const PER_KIND_CAPS = Object.freeze({ observation: 4, impression: 3, candidate: 3, conflict: 3, hint: 1 })
const DAY_MS = 24 * 60 * 60 * 1000

/* v2.2 §4.3: fixed i18n-style templates + source badge for model candidates. */
export const PROCESS_MODEL_SOURCE_BADGE = '过程模型（候选）'
const MODEL_KIND_LABELS = Object.freeze({
  observation: '过程模型观察',
  impression: '过程模型印象',
  candidate: '过程模型候选',
  conflict: '过程模型冲突候选',
})
const MODEL_REASON_LABELS = Object.freeze({
  evidence_conflict: '证据有不同说法',
  insufficient_evidence: '证据不足',
  pattern_repeated: '模式重复出现',
  correction_signal: '出现纠正信号',
  stable_observation: '观察较稳定',
})

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function workspaceHandle(prefix, subjectId, value) {
  return `${prefix}_${sha256Hex(`${subjectId}\u0000${value}`).slice(0, 12)}`
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return fallback }
}

function parseRefs(value) {
  const parsed = parseJson(value, [])
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.length > 0) : []
}

function stripRefPrefix(ref) {
  return String(ref).replace(/^(?:episode|memory_entry|entry|candidate|entity|document):/, '')
}

/** True when any guard targets the item id or one of its evidence refs. */
export function guardHitsItem(guards, ids) {
  const targets = new Set()
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) continue
    targets.add(id)
    const stripped = stripRefPrefix(id)
    if (stripped) targets.add(stripped)
  }
  for (const guard of guards) {
    const targetId = String(guard?.target_id ?? '')
    const targetKind = String(guard?.target_kind ?? '')
    if (!targetId) continue
    if (targets.has(targetId) || targets.has(`${targetKind}:${targetId}`)) return true
    const stripped = stripRefPrefix(targetId)
    if (stripped && targets.has(stripped)) return true
  }
  return false
}

// A conflict ticket stores only opaque handles (no raw ids). For a guard to be
// able to hide the ticket, the same handle the guard would hit is recomputed
// here from the guard target (bare id, `kind:id`, and every evidence ref form
// the builders hash) and matched against the ticket's `evidenceHandles`.
const GUARD_REF_PREFIXES = Object.freeze([
  'episode', 'memory_entry', 'relationship', 'self_state', 'candidate', 'entity',
  'correction', 'prospective', 'reflection', 'document',
])

function guardEvidenceHandles(subjectId, guards) {
  const out = new Set()
  for (const guard of Array.isArray(guards) ? guards : []) {
    const targetId = String(guard?.target_id ?? '')
    if (targetId.length === 0) continue
    const targetKind = String(guard?.target_kind ?? '')
    const refs = new Set([targetId, `${targetKind}:${targetId}`])
    for (const prefix of GUARD_REF_PREFIXES) refs.add(`${prefix}:${targetId}`)
    for (const ref of refs) out.add(workspaceHandle('ev', subjectId, ref))
  }
  return out
}

/** Resolve one evidence ref against its source table; false when gone/unknown. */
function refResolvable(db, subjectId, ref) {
  const match = /^([a-z_]+):(.+)$/.exec(String(ref))
  if (!match) return false
  const [, kind, id] = match
  try {
    if (kind === 'episode') {
      const row = db.prepare('SELECT id, deleted FROM episodes WHERE id = ? AND subject_id = ?').get(id, subjectId)
      return Boolean(row) && Number(row.deleted) !== 1
    }
    if (kind === 'memory_entry') {
      const row = db.prepare('SELECT id, status FROM memory_entries WHERE id = ? AND subject_id = ?').get(id, subjectId)
      return Boolean(row) && row.status !== 'tombstoned'
    }
    if (kind === 'relationship') {
      const row = db.prepare('SELECT id FROM relationships WHERE id = ? AND subject_id = ?').get(id, subjectId)
      return Boolean(row)
    }
    if (kind === 'correction') {
      const row = db.prepare('SELECT id FROM episode_corrections WHERE id = ?').get(id)
      return Boolean(row)
    }
    if (kind === 'prospective') {
      const row = db.prepare('SELECT id FROM prospective_items WHERE id = ? AND subject_id = ?').get(id, subjectId)
      return Boolean(row)
    }
    if (kind === 'reflection') {
      const row = db.prepare('SELECT id FROM reflections WHERE id = ? AND subject_id = ?').get(id, subjectId)
      return Boolean(row)
    }
    if (kind === 'trace') {
      const row = db.prepare('SELECT id FROM recall_traces WHERE id = ?').get(id)
      return Boolean(row)
    }
    if (kind === 'self_state') {
      return Boolean(db.prepare('SELECT id FROM self_state_versions WHERE id = ? AND subject_id = ?').get(id, subjectId))
    }
    return false
  } catch { return false }
}

function evaluateEvidence(db, subjectId, refs, guards) {
  const valid = []
  for (const ref of refs) {
    if (guardHitsItem(guards, [ref])) continue
    if (refResolvable(db, subjectId, ref)) valid.push(ref)
  }
  return valid
}

function evidenceHandles(subjectId, refs) {
  return refs.slice(0, WORKSPACE_LIMITS.maxEvidenceRefs).map((ref) => workspaceHandle('ev', subjectId, ref))
}

function clipLabel(label) {
  const text = String(label ?? '')
  return text.length > WORKSPACE_LIMITS.maxSummaryChars
    ? `${text.slice(0, WORKSPACE_LIMITS.maxSummaryChars - 1)}…`
    : text
}

function finishEnvelope(subjectId, base, extra = {}) {
  return {
    id: workspaceHandle('ws', subjectId, `${base.kind}|${base.process}|${base._sourceKey ?? ''}`),
    kind: base.kind,
    process: base.process,
    processVersion: base.processVersion ?? null,
    label: clipLabel(base.label),
    evidenceCount: Number(base.evidenceCount) || 0,
    evidenceHandles: Array.isArray(base.evidenceHandles) ? base.evidenceHandles.slice(0, WORKSPACE_LIMITS.maxEvidenceRefs) : [],
    strengthBand: base.strengthBand ?? null,
    observedAt: base.observedAt ?? null,
    expiresAt: base.expiresAt ?? null,
    sourceBadge: base.sourceBadge ?? null,
    status: base.status ?? null,
    ...(base.conflict ? { conflict: base.conflict } : {}),
    ...extra,
  }
}

function emptyTrace(guardRead = 'ok') {
  return { items: [], guardRead, truncated: false }
}

const AFFECT_LABELS = Object.freeze({
  warmth: '近期情绪偏暖',
  relief: '近期情绪偏暖',
  frustration: '近期情绪偏紧',
  worry: '近期情绪偏紧',
  tension: '近期情绪偏紧',
  uncertain: '近期情绪不确定',
})

function timeBandOf(ms) {
  const d = new Date(Number(ms))
  const hour = d.getHours()
  if (hour >= 5 && hour < 12) return '上午'
  if (hour >= 12 && hour < 18) return '下午'
  if (hour >= 18 && hour < 22) return '晚上'
  return '深夜'
}

function strengthBandOf(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  if (n >= 0.8) return 'high'
  if (n >= 0.65) return 'medium'
  return 'low'
}

function buildObservation({ db, subjectId, now, guards }) {
  const out = []
  let truncated = false
  let rows = []
  try {
    rows = db.prepare(`SELECT id, kind, intensity, evidence_refs_json, created_at, expires_at
      FROM affect_markers WHERE subject_id = ? AND state = 'active' AND expires_at > ?
      ORDER BY intensity DESC, created_at DESC LIMIT 200`).all(subjectId, now)
  } catch { return { items: out, truncated } }
  if (rows.length > PER_KIND_CAPS.observation) truncated = true
  for (const row of rows) {
    if (out.length >= PER_KIND_CAPS.observation) break
    if (Number(row.intensity) < 0.3) continue
    const refs = parseRefs(row.evidence_refs_json)
    if (guardHitsItem(guards, [row.id, ...refs])) continue
    const valid = evaluateEvidence(db, subjectId, refs, guards)
    if (valid.length === 0) continue
    const label = `${AFFECT_LABELS[row.kind] ?? '近期情绪不确定'} · ${timeBandOf(row.created_at)}`
    if (isInstructionLike(label)) continue
    out.push(finishEnvelope(subjectId, {
      _sourceKey: `affect|${row.id}`,
      kind: 'observation',
      process: 'sentiment',
      processVersion: SENTIMENT_PROCESS_VERSION,
      label,
      evidenceCount: valid.length,
      evidenceHandles: evidenceHandles(subjectId, valid),
      strengthBand: strengthBandOf(row.intensity),
      observedAt: row.created_at ?? null,
      expiresAt: row.expires_at ?? null,
      sourceBadge: '情绪标记',
      status: 'active',
    }))
  }
  return { items: out, truncated }
}

function buildImpression({ db, subjectId, now, guards }) {
  const out = []
  let truncated = false
  let rows = []
  try {
    rows = db.prepare(`SELECT id, review_needed, evidence_count, updated_at, version
      FROM relationships WHERE subject_id = ? ORDER BY review_needed DESC, updated_at DESC LIMIT 200`).all(subjectId)
  } catch { return { items: out, truncated } }
  const weekAgo = now - 7 * DAY_MS
  for (const row of rows) {
    let evidence = []
    try {
      evidence = db.prepare(`SELECT id, evidence_ref, polarity, state, observed_at
        FROM relationship_evidence WHERE relationship_id = ? AND subject_id = ? AND state = 'active'
        ORDER BY observed_at DESC, id LIMIT 50`).all(row.id, subjectId)
    } catch { evidence = [] }
    const recent = evidence.some((item) => Number(item.observed_at) >= weekAgo)
    if (Number(row.review_needed) !== 1 && !recent) continue
    if (evidence.length === 0) continue
    const refs = []
    for (const item of evidence) {
      refs.push(`relationship:${row.id}`)
      if (typeof item.evidence_ref === 'string' && item.evidence_ref.length > 0) refs.push(item.evidence_ref)
    }
    if (guardHitsItem(guards, [row.id, ...refs])) continue
    const valid = evaluateEvidence(db, subjectId, refs, guards)
    if (valid.length === 0) continue
    const label = `关系议题待复核（证据 ${evidence.length} 条）`
    if (isInstructionLike(label)) continue
    out.push(finishEnvelope(subjectId, {
      _sourceKey: `relationship|${row.id}`,
      kind: 'impression',
      process: 'relationship',
      processVersion: RELATIONSHIP_PROCESS_VERSION,
      label,
      evidenceCount: evidence.length,
      evidenceHandles: evidenceHandles(subjectId, valid),
      strengthBand: null,
      observedAt: row.updated_at ?? null,
      expiresAt: null,
      sourceBadge: '关系证据',
      status: Number(row.review_needed) === 1 ? 'review_needed' : 'active',
      _sort: [Number(row.review_needed) === 1 ? 1 : 0, Number(row.updated_at) || 0],
    }))
    if (out.length > PER_KIND_CAPS.impression) truncated = true
  }
  out.sort((a, b) => (b._sort?.[0] ?? 0) - (a._sort?.[0] ?? 0) || (b._sort?.[1] ?? 0) - (a._sort?.[1] ?? 0))
  if (out.length > PER_KIND_CAPS.impression) truncated = true
  const sliced = out.slice(0, PER_KIND_CAPS.impression).map((item) => { const { _sort, ...rest } = item; void _sort; return rest })
  return { items: sliced, truncated }
}

function buildCandidate({ db, subjectId, now, guards }) {
  const out = []
  let truncated = false
  let rows = []
  try {
    rows = db.prepare(`SELECT id, subject_id, layer, version, diff_json, evidence_refs_json, created_at, expires_at
      FROM self_state_versions WHERE subject_id = ? AND layer IN ('slow', 'mid')
      ORDER BY version DESC, created_at DESC LIMIT 200`).all(subjectId)
  } catch { return { items: out, truncated } }
  const seenLayer = new Set()
  for (const row of rows) {
    if (seenLayer.has(row.layer)) continue
    seenLayer.add(row.layer)
    if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now) continue
    const refs = parseRefs(row.evidence_refs_json)
    if (guardHitsItem(guards, [row.id, ...refs])) continue
    const valid = evaluateEvidence(db, subjectId, refs, guards)
    if (valid.length === 0) continue
    const diff = parseJson(row.diff_json, {})
    const facets = Array.isArray(diff?.changed_facets) ? diff.changed_facets.length : 0
    const label = `自我叙事候选 v${Number(row.version) || 0}`
    if (isInstructionLike(label)) continue
    out.push(finishEnvelope(subjectId, {
      _sourceKey: `self|${row.id}`,
      kind: 'candidate',
      process: 'narrative',
      processVersion: NARRATIVE_PROCESS_VERSION,
      label,
      evidenceCount: valid.length,
      evidenceHandles: evidenceHandles(subjectId, valid),
      strengthBand: null,
      observedAt: row.created_at ?? null,
      expiresAt: row.expires_at ?? null,
      sourceBadge: '自我叙事',
      status: 'candidate',
      _meta: { layer: row.layer, version: Number(row.version) || 0, changedFacets: facets },
    }))
    if (out.length > PER_KIND_CAPS.candidate) truncated = true
  }
  out.sort((a, b) => (b._meta?.version ?? 0) - (a._meta?.version ?? 0) || (b.observedAt ?? 0) - (a.observedAt ?? 0))
  if (out.length > PER_KIND_CAPS.candidate) truncated = true
  const sliced = out.slice(0, PER_KIND_CAPS.candidate).map((item) => { const { _meta, ...rest } = item; void _meta; return rest })
  return { items: sliced, truncated }
}

function buildConflicts({ db, subjectId, now, guards = [] }) {
  const out = []
  let truncated = false
  let rows = []
  try {
    rows = db.prepare(`SELECT id, question, status, options_json, created_at, updated_at, expires_at
      FROM open_decisions WHERE subject_id = ? AND provenance = ? AND status IN ('open', 'review_due')
      ORDER BY created_at DESC, id DESC LIMIT 200`).all(subjectId, CONFLICT_PROVENANCE)
  } catch { return { items: out, truncated, openCount: 0 } }
  const guardedHandles = guardEvidenceHandles(subjectId, guards)
  let openCount = 0
  if (rows.length > PER_KIND_CAPS.conflict) truncated = true
  for (const row of rows) {
    if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now) continue
    const options = parseJson(row.options_json, [])
    const sides = []
    const handles = []
    for (const opt of Array.isArray(options) ? options : []) {
      if (!isPlainObject(opt)) continue
      const claimHandle = typeof opt.claimHandle === 'string' ? opt.claimHandle : null
      if (!claimHandle) continue
      sides.push({
        process: typeof opt.process === 'string' ? opt.process : null,
        version: typeof opt.version === 'string' ? opt.version : null,
        claimHandle,
      })
      for (const handle of Array.isArray(opt.evidenceHandles) ? opt.evidenceHandles : []) {
        if (typeof handle === 'string' && handle.length > 0) handles.push(handle)
      }
    }
    if (sides.length < 2) continue
    // Guard on any side's evidence or on the conflict object itself hides the
    // whole ticket (fresh read happened in assembleWorkspace; nothing is deleted).
    if (handles.some((handle) => guardedHandles.has(handle))) continue
    const dimension = CONFLICT_DIMENSION_BY_QUESTION[String(row.question ?? '')] ?? null
    const dimensionLabel = CONFLICT_DIMENSIONS[dimension] ?? '过程分歧'
    const label = `有不同说法 · ${dimensionLabel} · 两说 a/b`
    if (isInstructionLike(label) || isInstructionLike(String(row.question ?? ''))) continue
    openCount += 1
    if (out.length >= PER_KIND_CAPS.conflict) { truncated = true; continue }
    out.push(finishEnvelope(subjectId, {
      _sourceKey: `conflict|${row.id}`,
      kind: 'conflict',
      process: 'metacognition',
      processVersion: METACOGNITION_PROCESS_VERSION,
      label,
      evidenceCount: sides.length,
      evidenceHandles: handles.slice(0, WORKSPACE_LIMITS.maxEvidenceRefs),
      strengthBand: null,
      observedAt: row.created_at ?? null,
      expiresAt: row.expires_at ?? null,
      sourceBadge: '过程冲突票',
      status: row.status ?? 'open',
      conflict: { ticketHandle: row.id, sides },
    }))
  }
  return { items: out, truncated, openCount }
}

function buildHint({ store, root, subjectId, now, env, locale }) {
  if (!resolveHintsEnabled({ root, env }).enabled) return { items: [], truncated: false }
  let hint = null
  try {
    hint = selectHabitHint({ store, root, subjectId, now, locale })
  } catch { hint = null }
  if (!hint) return { items: [], truncated: false }
  if (isInstructionLike(hint.label) || isInstructionLike(hint.sourceBadge)) return { items: [], truncated: false }
  const envelope = finishEnvelope(subjectId, {
    _sourceKey: `hint|${hint.label}`,
    kind: 'hint',
    process: 'habit',
    processVersion: HABIT_PROCESS_VERSION,
    label: hint.label,
    evidenceCount: hint.evidenceCount,
    evidenceHandles: hint.evidenceHandles,
    strengthBand: hint.band ?? null,
    observedAt: now,
    expiresAt: null,
    sourceBadge: hint.sourceBadge,
    status: 'active',
  })
  return { items: [envelope], truncated: false }
}

/* -------------------------------------------------------------------------- */
/* v2.2 §4.3: process-model candidates (read-only projection, no ticket)       */
/* -------------------------------------------------------------------------- */

function parseStringList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.length > 0)
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.length > 0) : []
  } catch { return [] }
}

function selfStateRefs(row) {
  return parseStringList(row?.evidence_refs_json)
}

/** Local handle resolution: `n:` → self_state row; `mc:` → metacog signal index. */
function modelHandleResolver({ db, subjectId, now }) {
  let narrativeMap = null
  let metacogMap = null
  const narrative = () => {
    if (narrativeMap) return narrativeMap
    narrativeMap = new Map()
    try {
      const rows = db.prepare(`SELECT id, layer, version, evidence_refs_json FROM self_state_versions
        WHERE subject_id = ? AND layer IN ('slow', 'mid') ORDER BY version DESC LIMIT 200`).all(subjectId)
      for (const row of rows) {
        const handle = narrativeModelHandle({ subjectId, layer: row.layer, version: row.version })
        const refs = selfStateRefs(row)
        narrativeMap.set(handle, {
          ids: [row.id, `self_state:${row.id}`, ...refs],
          checkRefs: refs.length > 0 ? refs : [`self_state:${row.id}`],
          evidenceRefs: refs.length > 0 ? refs : [`self_state:${row.id}`],
        })
      }
    } catch { /* partial schema: no narrative handles resolve */ }
    return narrativeMap
  }
  const metacog = () => {
    if (metacogMap) return metacogMap
    metacogMap = new Map()
    try {
      const signals = computeMetacogSignals({ store: { db }, subjectId, now })
      const items = []
      for (const claim of Array.isArray(signals.stale_claims) ? signals.stale_claims : []) {
        const entryId = String(claim?.entry_id ?? claim?.entryId ?? '')
        const refs = parseStringList(claim?.evidence_refs)
        items.push({
          ids: [...refs, entryId, entryId ? `memory_entry:${entryId}` : null].filter(Boolean),
          checkRefs: [...refs, entryId ? `memory_entry:${entryId}` : null].filter(Boolean),
        })
      }
      for (const flag of Array.isArray(signals.overclaim_flags) ? signals.overclaim_flags : []) {
        const refs = parseStringList(flag?.evidence_refs)
        const checkRefs = [...refs]
        if (flag?.trace_id) checkRefs.push(`trace:${flag.trace_id}`)
        if (flag?.correction_id) checkRefs.push(`correction:${flag.correction_id}`)
        if (flag?.episode_id) checkRefs.push(`episode:${flag.episode_id}`)
        items.push({ ids: [...checkRefs], checkRefs })
      }
      items.forEach((item, index) => {
        metacogMap.set(metacognitionModelHandle({ subjectId, index }), { ...item, evidenceRefs: item.checkRefs })
      })
    } catch { /* partial schema: no metacog handles resolve */ }
    return metacogMap
  }
  return (handle) => {
    if (typeof handle !== 'string') return null
    if (handle.startsWith('mc:')) return metacog().get(handle) ?? null
    return narrative().get(handle) ?? null
  }
}

function modelLabel(kind, reasonCode) {
  const kindLabel = MODEL_KIND_LABELS[kind] ?? '过程模型候选'
  const reasonLabel = MODEL_REASON_LABELS[reasonCode] ?? '待复核'
  return clipLabel(`${kindLabel} · ${reasonLabel}`)
}

function buildProcessModel({ db, subjectId, now, guards, existingCounts = {} }) {
  const out = []
  let truncated = false
  let rows = []
  try {
    rows = db.prepare(`SELECT run_key, process, started_at, finished_at, output_json FROM process_runs
      WHERE subject_id = ? AND process IN ('narrative', 'metacognition') AND status = 'succeeded'
        AND instr(output_json, '"modelCall"') > 0
      ORDER BY started_at DESC, rowid DESC LIMIT 200`).all(subjectId)
  } catch { return { items: out, truncated } }
  if (rows.length === 0) return { items: out, truncated }
  const resolveHandle = modelHandleResolver({ db, subjectId, now })
  const used = { ...existingCounts }
  let overflow = false
  for (const row of rows) {
    const receipt = parseJson(row.output_json, {})
    const block = receipt?.modelCall
    if (!block || typeof block !== 'object' || !Array.isArray(block.candidates)) continue
    const processVersion = typeof receipt.processVersion === 'string' ? receipt.processVersion : null
    for (let index = 0; index < block.candidates.length; index += 1) {
      const candidate = block.candidates[index]
      if (!candidate || typeof candidate !== 'object') continue
      const kind = String(candidate.kind ?? '')
      if (!Object.hasOwn(PER_KIND_CAPS, kind)) continue
      const reasonCode = String(candidate.reasonCode ?? '')
      const refs = Array.isArray(candidate.refs) ? candidate.refs.filter((ref) => typeof ref === 'string') : []
      if (refs.length === 0) continue
      const resolved = []
      let blocked = false
      for (const ref of refs) {
        const entry = resolveHandle(ref)
        if (!entry) { blocked = true; break }
        if (guardHitsItem(guards, entry.ids)) { blocked = true; break }
        // Re-read guard + evidence existence at assembly time: any handle whose
        // every evidence ref is gone drops the whole candidate.
        const valid = entry.checkRefs.filter((item) => !guardHitsItem(guards, [item]) && refResolvable(db, subjectId, item))
        if (valid.length === 0) { blocked = true; break }
        resolved.push(...valid)
      }
      if (blocked) continue
      const label = modelLabel(kind, reasonCode)
      if (isInstructionLike(label)) continue
      const count = used[kind] ?? 0
      if (count >= PER_KIND_CAPS[kind]) { truncated = true; overflow = true; continue }
      used[kind] = count + 1
      const evidenceRefs = [...new Set(resolved)].slice(0, WORKSPACE_LIMITS.maxEvidenceRefs)
      out.push(finishEnvelope(subjectId, {
        _sourceKey: `model|${row.run_key}|${index}`,
        kind,
        process: row.process,
        processVersion,
        label,
        evidenceCount: resolved.length,
        evidenceHandles: evidenceRefs.map((ref) => workspaceHandle('ev', subjectId, ref)),
        strengthBand: typeof candidate.confidenceBand === 'string' ? candidate.confidenceBand : null,
        observedAt: row.finished_at ?? row.started_at ?? null,
        expiresAt: null,
        sourceBadge: PROCESS_MODEL_SOURCE_BADGE,
        status: 'candidate',
      }))
    }
  }
  if (overflow) truncated = true
  return { items: out, truncated }
}

/**
 * Assemble the workspace for one subject/turn. Pure read; never writes and
 * never calls a model. Returns `{enabled, items, conflictsOpen, trace}` when
 * enabled, or `{enabled:false, items:[], conflictsOpen:0}` when the switch is
 * off / the schema is not migrated.
 */
export function assembleWorkspace({ store, root = null, subjectId = 'default', now = Date.now(), turnId = null, env = process.env, locale = null } = {}) {
  void turnId
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return { enabled: false, items: [], conflictsOpen: 0 }
  const switchState = resolveWorkspaceEnabled({ root, env })
  if (!switchState.enabled) return { enabled: false, items: [], conflictsOpen: 0 }
  // Probe the v5 derived tables: an unmigrated store reads as disabled.
  try {
    db.prepare('SELECT COUNT(*) AS n FROM affect_markers WHERE subject_id = ?').get(subjectId)
    db.prepare('SELECT COUNT(*) AS n FROM self_state_versions WHERE subject_id = ?').get(subjectId)
  } catch { return { enabled: false, items: [], conflictsOpen: 0 } }
  let guards
  try {
    guards = readGuardsFresh(store, subjectId)
  } catch {
    return { enabled: true, items: [], conflictsOpen: 0, trace: emptyTrace('failed') }
  }
  const observation = buildObservation({ db, subjectId, now, guards })
  const impression = buildImpression({ db, subjectId, now, guards })
  const candidate = buildCandidate({ db, subjectId, now, guards })
  const existingCounts = {}
  for (const item of [...observation.items, ...impression.items, ...candidate.items]) {
    existingCounts[item.kind] = (existingCounts[item.kind] ?? 0) + 1
  }
  const processModel = buildProcessModel({ db, subjectId, now, guards, existingCounts })
  const conflict = buildConflicts({ db, subjectId, now, guards })
  const hint = buildHint({ store, root, subjectId, now, env, locale })
  const pieces = [observation, impression, candidate, processModel, conflict, hint]
  const truncated = pieces.some((piece) => piece.truncated === true)
  let items = [
    ...observation.items, ...impression.items, ...candidate.items,
    ...processModel.items, ...conflict.items, ...hint.items,
  ]
  if (items.length > WORKSPACE_LIMITS.maxItems) items = items.slice(0, WORKSPACE_LIMITS.maxItems)
  const trace = {
    items: items.map((item) => ({
      process: item.process,
      processVersion: item.processVersion,
      kind: item.kind,
      evidenceHandles: (item.evidenceHandles ?? []).slice(0, WORKSPACE_LIMITS.maxEvidenceRefs),
    })),
    guardRead: 'ok',
    truncated,
  }
  return { enabled: true, items, conflictsOpen: conflict.openCount ?? 0, trace }
}

export default { WORKSPACE_LIMITS, assembleWorkspace, CONFLICT_PROVENANCE, CONFLICT_CHOICES }
