/**
 * relationship-service.mjs — v0.9 batch 2 (FR-31; C-17; FR-40; NFR-15).
 *
 * The ONLY write entry point for a relationship summary. `diary-policy.mjs`
 * (daily reflection) and the `relationship` process both call this module;
 * nothing else may write `relationships.summary`.
 *
 * Evidence-driven conclusions:
 *   - independence is defined over underlying sources (a diary inherits the
 *     episodes it cites, so retelling the same episode counts once);
 *   - a summary changes only when there are >= 2 independent sources, >= 2
 *     *new* independent sources and no unresolved conflict;
 *   - one new independent source does not change the summary but is surfaced
 *     as `review_note='有新证据，依据尚不足'`;
 *   - >= 2 independent conflict sources mark `review_needed=1` and keep both
 *     sides (the summary is never silently replaced or voted on);
 *   - deleting a supporting episode recomputes `evidence_count` and marks
 *     `< 2` as `依据不足`; it never rolls the summary back.
 *
 * Evidence rows carry `excerpt_hash` only — never raw text, never a bare id
 * on the card read path (`listRelationshipCards`).
 */
import { createHash } from 'node:crypto'
import { scanAttachmentCoercion, relationshipIdFor } from './diary-policy.mjs'
import { countVocabHits, scanInferenceText } from './process-sentiment.mjs'

export const RELATIONSHIP_LIMITS = Object.freeze({
  minIndependent: 2,
  minNewIndependent: 2,
  maxSummaryChars: 80,
  maxEvidencePerRel: 200,
  maxUpdatesPerRun: 10,
  maxEvidencePerRun: 40,
  perDay: 6,
})

export const RELATIONSHIP_POLARITIES = Object.freeze(['support', 'conflict'])

export const RELATIONSHIP_REVIEW_NOTES = Object.freeze({
  pending_evidence: '有新证据，依据尚不足',
  conflict: '存在不同说法，待确认',
  insufficient: '依据不足',
  cleared: '已清除',
})

export const RELATIONSHIP_REBUILD_TEMPLATES = Object.freeze({
  all_support: '<target>：近来更像是在往近处走（依据 <N> 条）',
  all_conflict: '<target>：近来有些说不拢（依据 <N> 条）',
  mixed: '<target>：说法不一，暂时说不准（依据 <N> 条）',
})

export class RelationshipError extends Error {
  constructor(code, message = '', details = {}) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'RelationshipError'
    this.code = code
    this.details = details
  }
}

function relationshipError(code, message = '', details = {}) {
  return new RelationshipError(code, message, details)
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.length > 0)
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.length > 0) : []
  } catch { return [] }
}

function dedupe(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function splitRef(ref) {
  const text = String(ref ?? '')
  for (const prefix of ['episode', 'diary', 'reflection', 'prospective', 'session', 'correction']) {
    if (text.startsWith(`${prefix}:`)) return { prefix, id: text.slice(prefix.length + 1) }
  }
  return { prefix: null, id: text }
}

function normalizePolarity(value) {
  return value === 'conflict' ? 'conflict' : 'support'
}

/* -------------------------------------------------------------------------- */
/* Evidence resolution (migrated from diary-policy.mjs)                        */
/* -------------------------------------------------------------------------- */

/**
 * Source keys for one or more evidence refs. With a lineage object the
 * original diary-policy behavior applies (a diary inherits the episodes it
 * cites). Without one, prefixed refs map to their own source key.
 */
export function keysFor(refs, { kind = null, lineage = null } = {}) {
  const list = Array.isArray(refs) ? refs : [refs]
  const out = []
  for (const raw of list) {
    const ref = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? (raw.ref ?? raw.id ?? null) : null)
    if (typeof ref !== 'string' || ref.length === 0) continue
    const { prefix, id } = splitRef(ref)
    let keys = []
    if (lineage && typeof lineage.keysFor === 'function') {
      keys = lineage.keysFor(id, prefix ?? kind ?? null) ?? []
    } else if (prefix === 'episode') {
      keys = [`episode:${id}`]
    } else if (prefix === 'session') {
      keys = [`session:${id}`]
    } else if (prefix === 'prospective') {
      keys = [`prospective:${id}`]
    } else if (prefix === 'correction') {
      keys = [`correction:${id}`]
    } else if (prefix === 'diary' || prefix === 'reflection') {
      keys = [`${prefix}:${id}`]
    } else {
      keys = [`episode:${id}`]
    }
    for (const key of keys) if (typeof key === 'string' && key.length > 0) out.push(key)
  }
  return dedupe(out)
}

/** Resolve a list of raw evidence refs against an evidence context `ctx`. */
export function resolveEvidenceList(refs, ctx) {
  const rawRefs = Array.isArray(refs) ? refs : []
  const valid = []
  const invalid = []
  const keys = new Set()
  const seen = new Set()
  for (const raw of rawRefs) {
    const resolved = ctx.resolve(raw)
    if (!resolved.ok) {
      invalid.push({ ref: typeof raw === 'string' ? raw : raw?.id ?? null, reason: resolved.reason })
      continue
    }
    if (seen.has(resolved.ref)) continue
    seen.add(resolved.ref)
    valid.push({ ref: resolved.ref, kind: resolved.kind, sourceKeys: resolved.sourceKeys })
    for (const key of resolved.sourceKeys) keys.add(key)
  }
  return { valid, invalid, keys, independentCount: keys.size }
}

/** Unique source keys across resolved entries (one entry may cite several). */
export function independentSourceKeys(entries) {
  const keys = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry === 'string') { if (entry.length > 0) keys.add(entry); continue }
    const list = Array.isArray(entry?.sourceKeys)
      ? entry.sourceKeys
      : (typeof entry?.sourceKey === 'string' ? [entry.sourceKey] : [])
    for (const key of list) if (typeof key === 'string' && key.length > 0) keys.add(key)
  }
  return [...keys].sort()
}

/**
 * The single source key of one evidence item: the earliest traceable episode,
 * falling back to `session:<id>` (or the first available key). A diary citing
 * two episodes therefore contributes ONE source key ("earliest" = first cited).
 */
export function sourceKeyFor(entry) {
  const keys = Array.isArray(entry?.sourceKeys)
    ? entry.sourceKeys.filter((key) => typeof key === 'string' && key.length > 0)
    : (typeof entry?.sourceKey === 'string' && entry.sourceKey.length > 0 ? [entry.sourceKey] : [])
  const episode = keys.find((key) => key.startsWith('episode:'))
  if (episode) return episode
  const session = keys.find((key) => key.startsWith('session:'))
  if (session) return session
  const prospective = keys.find((key) => key.startsWith('prospective:'))
  if (prospective) return prospective
  return keys[0] ?? null
}

/* -------------------------------------------------------------------------- */
/* Evaluation (migrated from diary-policy.mjs:811)                             */
/* -------------------------------------------------------------------------- */

function evidenceKeysOf(entry) {
  return Array.isArray(entry?.sourceKeys) ? entry.sourceKeys : []
}

/**
 * Gate one proposed relationship update.
 *
 * Returns `{ decision, entry }`. New vs old behavior:
 *   - `evidence_only` update (process path): no summary, just evidence;
 *   - summary must be <= 80 chars and pass both attachment and inference scans;
 *   - an unresolved conflict (`review_needed=1`) blocks any summary change;
 *   - exactly one new independent source yields `pendingReviewNote: true`
 *     (the service writes `有新证据，依据尚不足`, never `review_needed=1`).
 */
export function evaluateRelationshipUpdate(update, {
  subjectId, relationships = [], ctx, lineage = null, nowMs = Date.now(), cfg = {}, currentKeys = null, db = null,
} = {}) {
  const minIndependent = Number(cfg.minIndependentEvidence ?? RELATIONSHIP_LIMITS.minIndependent)
  const minNewIndependent = Number(cfg.minNewIndependentEvidence ?? RELATIONSHIP_LIMITS.minNewIndependent)
  const maxSummaryChars = Number(cfg.maxSummaryChars ?? RELATIONSHIP_LIMITS.maxSummaryChars)
  const nowDate = nowMs
  const declaredChange = typeof update?.change === 'string' ? update.change : 'update'
  const evidenceOnly = declaredChange === 'evidence_only' || update?.evidenceOnly === true
  const proposedSummary = typeof update?.summary === 'string' ? update.summary.trim() : ''
  const targetInput = typeof update?.target === 'string' ? update.target.trim() : ''
  const idInput = typeof update?.id === 'string' ? update.id.trim() : ''
  const list = Array.isArray(relationships) ? relationships : []
  const current = list.find((row) => (idInput && row.id === idInput) || (targetInput && row.target === targetInput)) ?? null
  const target = targetInput || current?.target || ''
  const base = {
    target, proposedSummary, change: declaredChange, evidenceRefs: [], evidenceKeys: [], newEvidenceKeys: [],
  }

  if (!target) return { decision: { ...base, action: 'rejected', reason: 'missing_target' }, entry: null }
  if (!current && idInput && !targetInput) {
    return { decision: { ...base, target: '', action: 'rejected', reason: 'unknown_relationship' }, entry: null }
  }

  if (!evidenceOnly) {
    if (!proposedSummary) return { decision: { ...base, action: 'rejected', reason: 'missing_summary' }, entry: null }
    if (proposedSummary.length > maxSummaryChars) {
      return {
        decision: { ...base, action: 'rejected', reason: 'summary_too_long', maxSummaryChars },
        entry: null,
      }
    }
    // Anti-attachment / anti-guilt / anti-exaggeration + inference gate on the
    // conclusion text itself: an unsafe summary is rejected before evidence.
    const summaryScan = scanAttachmentCoercion(proposedSummary)
    if (!summaryScan.ok) {
      return {
        decision: { ...base, action: 'rejected', reason: 'unsafe_language', issues: summaryScan.issues },
        entry: null,
      }
    }
    const inferenceScan = scanInferenceText(proposedSummary)
    if (!inferenceScan.ok) {
      return {
        decision: { ...base, action: 'rejected', reason: 'unsafe_language', issues: inferenceScan.issues },
        entry: null,
      }
    }
  }

  const evidence = resolveEvidenceList(update?.evidence, ctx)
  const evidenceRefs = evidence.valid.map((v) => v.ref)
  const evidenceKeys = [...evidence.keys].sort()
  const baseWithEvidence = { ...base, evidenceRefs, evidenceKeys }
  if (evidence.invalid.length > 0) {
    return { decision: { ...baseWithEvidence, action: 'rejected', reason: 'invalid_evidence', invalid: evidence.invalid }, entry: null }
  }

  if (evidenceOnly) {
    if (!current) {
      return {
        decision: { ...baseWithEvidence, action: 'rejected', reason: 'unknown_relationship', independentCount: evidence.independentCount },
        entry: null,
      }
    }
    const currentKeySet = new Set([
      ...currentSourceKeys(current, lineage, currentKeys, db),
    ])
    const newKeys = evidenceKeys.filter((key) => !currentKeySet.has(key))
    return {
      decision: {
        ...baseWithEvidence, id: current.id, action: 'evidence_only',
        independentCount: evidence.independentCount, newEvidenceKeys: newKeys,
        pendingReviewNote: newKeys.length === 1,
      },
      entry: null,
    }
  }

  if (!current) {
    if (evidence.independentCount < minIndependent) {
      return {
        decision: { ...baseWithEvidence, action: 'rejected', reason: 'insufficient_evidence', independentCount: evidence.independentCount },
        entry: null,
      }
    }
    const id = relationshipIdFor({ subjectId, target })
    return {
      decision: { ...baseWithEvidence, id, action: 'created', evidenceRefs, independentCount: evidence.independentCount },
      entry: { id, subjectId, target, summary: proposedSummary, evidenceRefs, updatedAt: nowDate },
    }
  }

  const currentRefs = parseJsonArray(current.evidence_refs_json)
  const currentKeySet = new Set([
    ...currentSourceKeys(current, lineage, currentKeys, db),
  ])
  const newEvidenceKeys = evidenceKeys.filter((key) => !currentKeySet.has(key))
  const sameSummary = proposedSummary === current.summary
  const unionRefs = dedupe([...currentRefs, ...evidenceRefs])

  if (sameSummary) {
    if (evidenceRefs.length === 0) {
      return { decision: { ...baseWithEvidence, id: current.id, action: 'unchanged' }, entry: null }
    }
    return {
      decision: { ...baseWithEvidence, id: current.id, action: 'reinforced', newEvidenceKeys },
      entry: { id: current.id, subjectId, target: current.target, summary: current.summary, evidenceRefs: unionRefs, updatedAt: nowDate },
    }
  }

  // Condition ③: an unresolved conflict blocks any summary rewrite.
  if (Number(current.review_needed) === 1) {
    return {
      decision: {
        ...baseWithEvidence, id: current.id, action: 'rejected', reason: 'insufficient_new_evidence',
        newEvidenceKeys, independentCount: evidence.independentCount, conflictUnresolved: true,
        pendingReviewNote: newEvidenceKeys.length === 1,
      },
      entry: null,
    }
  }

  // >= 2 independent conflict-flagged new sources never rewrite the summary:
  // both sides stay and the owner is asked to review.
  const newConflictKeys = new Set()
  for (const entry of evidence.valid) {
    if (normalizePolarity(entry.polarity) !== 'conflict') continue
    for (const key of evidenceKeysOf(entry)) if (!currentKeySet.has(key)) newConflictKeys.add(key)
  }
  if (newConflictKeys.size >= minIndependent) {
    return {
      decision: {
        ...baseWithEvidence, id: current.id, action: 'review', reason: 'conflict_evidence',
        newConflictKeys: [...newConflictKeys].sort(), newEvidenceKeys,
      },
      entry: null,
    }
  }

  if (evidence.independentCount < minIndependent || newEvidenceKeys.length < minNewIndependent) {
    const reason = declaredChange === 'conflict' ? 'single_conflict' : 'insufficient_new_evidence'
    return {
      decision: {
        ...baseWithEvidence, id: current.id, action: 'rejected', reason,
        independentCount: evidence.independentCount, newEvidenceKeys,
        pendingReviewNote: declaredChange !== 'conflict' && newEvidenceKeys.length === 1,
      },
      entry: null,
    }
  }
  return {
    decision: { ...baseWithEvidence, id: current.id, action: 'updated', newEvidenceKeys, independentCount: evidence.independentCount },
    entry: { id: current.id, subjectId, target: current.target, summary: proposedSummary, evidenceRefs: unionRefs, updatedAt: nowDate },
  }
}

function currentSourceKeys(row, lineage, extraCurrentKeys, db = null) {
  const keys = new Set(Array.isArray(extraCurrentKeys) ? extraCurrentKeys : [])
  // v0.9 audit fix: the `relationships.evidence_refs_json` column is only
  // refreshed on created/updated/reinforced/evidence_only. A rejected batch
  // still records its evidence rows (so a later run can reach the threshold),
  // so the "already known" key set must come from the active evidence rows.
  // Without this, a rejected new source was counted as new again on the next
  // run and one old + one new key passed the ">= 2 new" gate.
  for (const key of activeEvidenceSourceKeys(db, row?.id)) keys.add(key)
  for (const ref of parseJsonArray(row?.evidence_refs_json)) {
    let resolved = []
    if (lineage && typeof lineage.keysFor === 'function') {
      const { prefix, id } = splitRef(ref)
      resolved = lineage.keysFor(id, prefix) ?? []
    } else {
      resolved = keysFor(ref)
    }
    for (const key of resolved) keys.add(key)
  }
  return keys
}

function activeEvidenceSourceKeys(db, relationshipId) {
  if (!db || typeof db.prepare !== 'function' || typeof relationshipId !== 'string' || relationshipId.length === 0) return []
  try {
    return db.prepare("SELECT source_key, evidence_ref FROM relationship_evidence WHERE relationship_id = ? AND state = 'active'")
      .all(relationshipId)
      .map((row) => (typeof row.source_key === 'string' && row.source_key.length > 0 ? row.source_key : `ref:${row.evidence_ref}`))
      .filter((key) => typeof key === 'string' && key.length > 0)
  } catch {
    return []
  }
}

/* -------------------------------------------------------------------------- */
/* Store reads / writes (all summary writes go through upsertRelationship)    */
/* -------------------------------------------------------------------------- */

function dbOf(store) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') throw relationshipError('RELATIONSHIP_STORE_INVALID', 'store.db is required')
  return db
}

function relationshipRow(db, id) {
  return db.prepare('SELECT * FROM relationships WHERE id = ?').get(id) ?? null
}

function relationshipByTarget(db, subjectId, target) {
  return db.prepare('SELECT * FROM relationships WHERE subject_id = ? AND target = ? ORDER BY updated_at, id LIMIT 1')
    .get(subjectId, target) ?? null
}

function activeEvidenceRows(db, relationshipId) {
  return db.prepare("SELECT * FROM relationship_evidence WHERE relationship_id = ? AND state = 'active' ORDER BY observed_at, id")
    .all(relationshipId)
}

function summarizeEvidence(rows) {
  const keys = new Set()
  const supportKeys = new Set()
  const conflictKeys = new Set()
  for (const row of rows ?? []) {
    const key = typeof row.source_key === 'string' && row.source_key.length > 0 ? row.source_key : `ref:${row.evidence_ref}`
    keys.add(key)
    if (normalizePolarity(row.polarity) === 'conflict') conflictKeys.add(key)
    else supportKeys.add(key)
  }
  return {
    rows: (rows ?? []).length,
    keys: [...keys].sort(),
    supportKeys: [...supportKeys].sort(),
    conflictKeys: [...conflictKeys].sort(),
  }
}

function evidenceRowId(relationshipId, evidenceRef) {
  return `relev:${sha256(`${relationshipId}|${evidenceRef}`).slice(0, 20)}`
}

function validateSummaryText(text, maxChars = RELATIONSHIP_LIMITS.maxSummaryChars) {
  const summary = typeof text === 'string' ? text.trim() : ''
  if (!summary) return { ok: false, reason: 'missing_summary', issues: [] }
  if (summary.length > maxChars) return { ok: false, reason: 'summary_too_long', issues: [] }
  const attachment = scanAttachmentCoercion(summary)
  if (!attachment.ok) return { ok: false, reason: 'unsafe_language', issues: attachment.issues }
  const inference = scanInferenceText(summary)
  if (!inference.ok) return { ok: false, reason: 'unsafe_language', issues: inference.issues }
  return { ok: true, summary, issues: [] }
}

function normalizeEvidenceItems(evidence, now, { relationshipId = null } = {}) {
  const items = []
  const seen = new Set()
  for (const raw of Array.isArray(evidence) ? evidence : []) {
    if (!raw || typeof raw !== 'object') continue
    const evidenceRef = raw.evidenceRef ?? raw.evidence_ref ?? raw.ref ?? null
    if (typeof evidenceRef !== 'string' || evidenceRef.length === 0 || seen.has(evidenceRef)) continue
    seen.add(evidenceRef)
    const sourceKey = raw.sourceKey ?? raw.source_key ?? sourceKeyFor(raw) ?? `ref:${evidenceRef}`
    items.push({
      evidenceRef,
      evidenceKind: raw.evidenceKind ?? raw.evidence_kind ?? raw.kind ?? 'episode_mention',
      sourceKey,
      polarity: normalizePolarity(raw.polarity),
      excerptHash: raw.excerptHash ?? raw.excerpt_hash ?? null,
      observedAt: Number(raw.observedAt ?? raw.observed_at) || now,
      state: raw.state ?? 'active',
      id: relationshipId ? evidenceRowId(relationshipId, evidenceRef) : null,
    })
  }
  return items
}

/** INSERT OR IGNORE evidence rows (unique `(relationship_id, evidence_ref)`). */
export function recordRelationshipEvidence(store, { subjectId = 'default', relationshipId, items = [], now = Date.now() } = {}) {
  const db = dbOf(store)
  if (typeof relationshipId !== 'string' || relationshipId.length === 0) {
    throw relationshipError('RELATIONSHIP_INVALID', 'relationshipId is required')
  }
  const normalized = normalizeEvidenceItems(items, now, { relationshipId })
  let inserted = 0
  for (const item of normalized) {
    if (typeof store.addRelationshipEvidence === 'function') {
      const result = store.addRelationshipEvidence({
        id: item.id ?? evidenceRowId(relationshipId, item.evidenceRef),
        subjectId, relationshipId, evidenceKind: item.evidenceKind, evidenceRef: item.evidenceRef,
        sourceKey: item.sourceKey, polarity: item.polarity, excerptHash: item.excerptHash,
        observedAt: item.observedAt, state: item.state, createdAt: now,
      })
      if (result?.inserted) inserted += 1
    } else {
      const result = db.prepare(`INSERT OR IGNORE INTO relationship_evidence
        (id, subject_id, relationship_id, evidence_kind, evidence_ref, source_key, polarity, excerpt_hash, observed_at, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        item.id ?? evidenceRowId(relationshipId, item.evidenceRef), subjectId, relationshipId,
        item.evidenceKind, item.evidenceRef, item.sourceKey, item.polarity, item.excerptHash,
        item.observedAt, item.state, now)
      if (result.changes === 1) inserted += 1
    }
  }
  return { inserted, items: normalized }
}

/**
 * Refresh `evidence_count` / `review_needed` / `review_note` from the active
 * evidence rows. Never changes `summary` or `version`.
 */
export function refreshRelationshipState(store, relationshipId, {
  now = Date.now(), markSparseReview = false, pendingReviewNote = false,
} = {}) {
  const db = dbOf(store)
  const row = relationshipRow(db, relationshipId)
  if (!row) return null
  const summary = summarizeEvidence(activeEvidenceRows(db, relationshipId))
  const count = summary.keys.length
  let reviewNeeded = Number(row.review_needed) || 0
  let reviewNote = row.review_note ?? null
  if (summary.conflictKeys.length >= RELATIONSHIP_LIMITS.minIndependent) {
    reviewNeeded = 1
    reviewNote = RELATIONSHIP_REVIEW_NOTES.conflict
  } else if (markSparseReview && count < RELATIONSHIP_LIMITS.minIndependent) {
    reviewNeeded = 1
    reviewNote = RELATIONSHIP_REVIEW_NOTES.insufficient
  } else if (pendingReviewNote && reviewNeeded !== 1) {
    reviewNote = RELATIONSHIP_REVIEW_NOTES.pending_evidence
  }
  db.prepare('UPDATE relationships SET evidence_count = ?, review_needed = ?, review_note = ?, updated_at = ? WHERE id = ?')
    .run(count, reviewNeeded, reviewNote, now, relationshipId)
  return {
    evidenceCount: count, reviewNeeded, reviewNote, rows: summary.rows,
    conflictCount: summary.conflictKeys.length, supportCount: summary.supportKeys.length,
  }
}

/**
 * Recompute after an evidence source disappeared (episode delete / restore
 * filter). `< 2` independent sources mark `review_needed=1` + `依据不足`;
 * the summary text is never rolled back automatically.
 */
export function recomputeRelationshipEvidence(store, relationshipId, { now = Date.now(), markReview = true } = {}) {
  return refreshRelationshipState(store, relationshipId, { now, markSparseReview: markReview })
}

/**
 * The only summary write entry point.
 *
 * `evaluation` is the decision returned by `evaluateRelationshipUpdate`
 * (action/reason/proposedSummary/newEvidenceKeys/pendingReviewNote). Evidence
 * rows are recorded even when the summary is rejected, so a later run can
 * satisfy the thresholds; `evidence_refs_json` (legacy column) is only
 * refreshed when the decision is created/updated/reinforced/evidence_only.
 */
export function upsertRelationship({
  store, subjectId = 'default', target = '', evaluation = null, evidence = [],
  now = Date.now(), source = 'diary_policy',
} = {}) {
  const db = dbOf(store)
  const decision = evaluation ?? {}
  const action = decision.action ?? 'rejected'
  let id = decision.id ?? null
  let existing = id ? relationshipRow(db, id) : null
  if (!existing && target) existing = relationshipByTarget(db, subjectId, target)
  if (existing) id = existing.id
  if (!id && action === 'created') id = relationshipIdFor({ subjectId, target })
  if (!id) return { action, id: null, written: false, reason: 'unknown_relationship' }

  const maxSummaryChars = RELATIONSHIP_LIMITS.maxSummaryChars
  const proposed = typeof decision.proposedSummary === 'string'
    ? decision.proposedSummary.trim()
    : (typeof decision.summary === 'string' ? decision.summary.trim() : '')
  const wantsSummary = action === 'created' || action === 'updated'
  if (wantsSummary) {
    const validation = validateSummaryText(proposed, maxSummaryChars)
    if (!validation.ok) return { action: 'rejected', id, written: false, reason: validation.reason, issues: validation.issues }
  }
  if (!existing && action !== 'created') {
    return { action: 'rejected', id, written: false, reason: decision.reason ?? 'unknown_relationship' }
  }

  // Evidence items may be passed explicitly or come from a resolved list.
  const items = normalizeEvidenceItems(evidence, now, { relationshipId: id })
    .slice(0, RELATIONSHIP_LIMITS.maxEvidencePerRun)

  let inserted = 0
  if (items.length > 0) {
    const recorded = recordRelationshipEvidence(store, { subjectId, relationshipId: id, items, now })
    inserted = recorded.inserted
  }

  const summary = summarizeEvidence(activeEvidenceRows(db, id))
  const independentCount = summary.keys.length
  const conflictNew = summary.conflictKeys.length >= RELATIONSHIP_LIMITS.minIndependent && wantsSummary && existing
    && Number(existing.review_needed) !== 1

  if (action === 'created') {
    const references = dedupe([...(decision.evidenceRefs ?? []), ...items.map((item) => item.evidenceRef)])
    const reviewed = summary.conflictKeys.length >= RELATIONSHIP_LIMITS.minIndependent
    db.prepare(`INSERT OR IGNORE INTO relationships
      (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, subjectId, target, proposed, JSON.stringify(references), now, independentCount,
      reviewed ? 1 : 0, reviewed ? RELATIONSHIP_REVIEW_NOTES.conflict : null, 1)
    return {
      action: 'created', id, written: true, summaryChanged: true, version: 1,
      evidenceCount: independentCount, evidenceInserted: inserted, reviewNeeded: reviewed ? 1 : 0,
      reviewNote: reviewed ? RELATIONSHIP_REVIEW_NOTES.conflict : null,
    }
  }

  if (action === 'updated') {
    if (conflictNew) {
      // >= 2 independent conflict sources: keep the old summary, keep both
      // sides, and ask the owner to review.
      db.prepare('UPDATE relationships SET evidence_count = ?, review_needed = 1, review_note = ?, updated_at = ? WHERE id = ?')
        .run(independentCount, RELATIONSHIP_REVIEW_NOTES.conflict, now, id)
      return {
        action: 'review', id, written: false, summaryChanged: false,
        evidenceCount: independentCount, evidenceInserted: inserted, reviewNeeded: 1,
        reviewNote: RELATIONSHIP_REVIEW_NOTES.conflict,
      }
    }
    const version = (Number(existing.version) || 1) + 1
    const references = dedupe([
      ...parseJsonArray(existing.evidence_refs_json),
      ...(decision.evidenceRefs ?? []),
      ...items.map((item) => item.evidenceRef),
    ])
    db.prepare(`UPDATE relationships SET summary = ?, evidence_refs_json = ?, evidence_count = ?,
      version = ?, updated_at = ? WHERE id = ?`).run(proposed, JSON.stringify(references), independentCount, version, now, id)
    try {
      store.appendStateVersion?.({
        subjectId, entityType: 'relationship', entityId: id,
        diff: { before: existing.summary ?? '', after: proposed, source }, sourceRef: source,
      })
    } catch { /* state version is best effort; the summary is already committed */ }
    return {
      action: 'updated', id, written: true, summaryChanged: true, version,
      evidenceCount: independentCount, evidenceInserted: inserted, reviewNeeded: Number(existing.review_needed) || 0,
      reviewNote: existing.review_note ?? null,
    }
  }

  // reinforced / evidence_only / rejected / unchanged / review
  const references = dedupe([
    ...parseJsonArray(existing.evidence_refs_json),
    ...(action === 'rejected' ? [] : (decision.evidenceRefs ?? [])),
    ...(action === 'rejected' ? [] : items.map((item) => item.evidenceRef)),
  ])
  const pendingNote = Boolean(decision.pendingReviewNote)
  const reviewed = summary.conflictKeys.length >= RELATIONSHIP_LIMITS.minIndependent
  let reviewNeeded = Number(existing.review_needed) || 0
  let reviewNote = existing.review_note ?? null
  if (reviewed) {
    reviewNeeded = 1
    reviewNote = RELATIONSHIP_REVIEW_NOTES.conflict
  } else if (pendingNote && reviewNeeded !== 1) {
    reviewNote = RELATIONSHIP_REVIEW_NOTES.pending_evidence
  }
  const updateReferences = action !== 'rejected' && references.length > 0
  if (updateReferences) {
    db.prepare(`UPDATE relationships SET evidence_refs_json = ?, evidence_count = ?, review_needed = ?, review_note = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(references), independentCount, reviewNeeded, reviewNote, now, id)
  } else {
    db.prepare('UPDATE relationships SET evidence_count = ?, review_needed = ?, review_note = ?, updated_at = ? WHERE id = ?')
      .run(independentCount, reviewNeeded, reviewNote, now, id)
  }
  return {
    action, id, written: inserted > 0 || pendingNote, summaryChanged: false,
    evidenceCount: independentCount, evidenceInserted: inserted, reviewNeeded, reviewNote,
  }
}

/* -------------------------------------------------------------------------- */
/* FR-40 rebuild / clear review                                                */
/* -------------------------------------------------------------------------- */

/** Fixed rebuild template: polarity bucket + count only (R19). */
/** v2.10.0：owner 新建关系对象时的初始摘要（只写称呼，不下判断）。 */
export function initialRelationshipSummary(target) {
  const name = String(target ?? '').trim()
  return name ? `${name}：刚记下的关系对象` : null
}

export function rebuildSummaryText({ target, polarity, count } = {}) {
  const name = typeof target === 'string' ? target.trim() : ''
  const n = Number(count)
  if (!name || !Number.isFinite(n) || n < RELATIONSHIP_LIMITS.minIndependent) return null
  let template = null
  if (polarity === 'all_support') template = RELATIONSHIP_REBUILD_TEMPLATES.all_support
  else if (polarity === 'all_conflict') template = RELATIONSHIP_REBUILD_TEMPLATES.all_conflict
  else if (polarity === 'mixed') template = RELATIONSHIP_REBUILD_TEMPLATES.mixed
  if (!template) return null
  const suffix = template.slice(template.indexOf('<target>') + '<target>'.length)
    .replace('<N>', String(Math.floor(n)))
  const room = RELATIONSHIP_LIMITS.maxSummaryChars - suffix.length
  if (room < 1) return null
  const trimmedName = name.length > room ? name.slice(0, room) : name
  const text = `${trimmedName}${suffix}`
  if (text.length > RELATIONSHIP_LIMITS.maxSummaryChars) return null
  if (!scanAttachmentCoercion(text).ok || !scanInferenceText(text).ok) return null
  return text
}

/**
 * Rebuild a relationship summary from the active evidence only: one polarity
 * bucket (or `mixed` when both sides have >= 2 independent sources), a fixed
 * template and a `version+1` diff. Too little evidence is refused.
 */
export function rebuildRelationshipSummary(store, relationshipId, { actor = 'owner', now = Date.now() } = {}) {
  const db = dbOf(store)
  const existing = relationshipRow(db, relationshipId)
  if (!existing) return { ok: false, reason: 'unknown_relationship' }
  const summary = summarizeEvidence(activeEvidenceRows(db, relationshipId))
  const support = summary.supportKeys.length
  const conflict = summary.conflictKeys.length
  let polarity = null
  let count = 0
  if (support >= RELATIONSHIP_LIMITS.minIndependent && conflict === 0) { polarity = 'all_support'; count = support }
  else if (conflict >= RELATIONSHIP_LIMITS.minIndependent && support === 0) { polarity = 'all_conflict'; count = conflict }
  else if (support >= RELATIONSHIP_LIMITS.minIndependent && conflict >= RELATIONSHIP_LIMITS.minIndependent) {
    polarity = 'mixed'
    count = summary.keys.length
  }
  if (!polarity) return { ok: false, reason: 'insufficient_evidence', support, conflict }
  const text = rebuildSummaryText({ target: existing.target, polarity, count })
  if (!text) return { ok: false, reason: 'unsafe_language' }
  const version = (Number(existing.version) || 1) + 1
  const references = dedupe(activeEvidenceRows(db, relationshipId).map((row) => row.evidence_ref))
  db.prepare(`UPDATE relationships SET summary = ?, evidence_refs_json = ?, evidence_count = ?, version = ?,
    review_needed = 0, review_note = NULL, updated_at = ? WHERE id = ?`)
    .run(text, JSON.stringify(references), summary.keys.length, version, now, relationshipId)
  try {
    store.appendStateVersion?.({
      subjectId: existing.subject_id, entityType: 'relationship', entityId: relationshipId,
      diff: { before: existing.summary ?? '', after: text, actor, template: polarity }, sourceRef: 'relationship_rebuild',
    })
    store.recordAudit?.(existing.subject_id, 'relationship_summary_rebuilt', {
      relationshipId, template: polarity, count, version, actor,
    })
  } catch { /* audit/state-version are best effort */ }
  return { ok: true, summary: text, version, template: polarity, count, reviewNeeded: 0, evidenceCount: summary.keys.length }
}

/** "先这样": clear the review flag without touching the summary or version. */
export function clearRelationshipReview(store, relationshipId, { actor = 'owner', now = Date.now() } = {}) {
  const db = dbOf(store)
  const existing = relationshipRow(db, relationshipId)
  if (!existing) return { ok: false, reason: 'unknown_relationship' }
  db.prepare('UPDATE relationships SET review_needed = 0, review_note = NULL, updated_at = ? WHERE id = ?').run(now, relationshipId)
  try {
    store.recordAudit?.(existing.subject_id, 'relationship_review_cleared', { relationshipId, actor })
  } catch { /* best effort */ }
  return { ok: true, reviewNeeded: 0, summary: existing.summary, version: Number(existing.version) || 1 }
}

/* -------------------------------------------------------------------------- */
/* Card read path (no raw evidence_ref / source_key / excerpt text)            */
/* -------------------------------------------------------------------------- */

export function evidenceHandle(id) {
  return `evh_${sha256(id).slice(0, 16)}`
}

export function relationshipHandle(id) {
  return `relh_${sha256(id).slice(0, 16)}`
}

/**
 * Resolve an opaque relationship handle (or a raw id for internal callers)
 * to the stored row id. Returns null when nothing matches.
 */
export function resolveRelationshipHandle(store, subjectId, handle) {
  if (typeof handle !== 'string' || handle.length === 0) return null
  const db = dbOf(store)
  const rows = db.prepare('SELECT id FROM relationships WHERE subject_id = ? ORDER BY updated_at, id').all(subjectId)
  for (const row of rows) if (relationshipHandle(row.id) === handle) return row.id
  const direct = rows.find((row) => row.id === handle)
  return direct ? direct.id : null
}

export function resolveEvidenceHandle(store, subjectId, handle) {
  if (typeof handle !== 'string' || handle.length === 0) return null
  const db = dbOf(store)
  const rows = db.prepare('SELECT * FROM relationship_evidence WHERE subject_id = ? ORDER BY created_at, id').all(subjectId)
  for (const row of rows) if (evidenceHandle(row.id) === handle) return row
  return null
}

/**
 * Relationship page projection: evidence cards carry an opaque handle, kind,
 * polarity, date, source kind and the excerpt hash — never `evidence_ref`,
 * `source_key`, raw ids or raw text.
 */
export function listRelationshipCards(store, subjectId = 'default') {
  const db = dbOf(store)
  const relationships = db.prepare('SELECT * FROM relationships WHERE subject_id = ? ORDER BY updated_at, id').all(subjectId)
  return relationships.map((row) => ({
    relationship: relationshipHandle(row.id),
    target: row.target,
    summary: row.summary,
    evidenceCount: Number(row.evidence_count) || 0,
    reviewNeeded: Number(row.review_needed) || 0,
    reviewNote: row.review_note ?? null,
    version: Number(row.version) || 1,
    updatedAt: Number(row.updated_at) || 0,
    evidence: activeEvidenceRows(db, row.id).map((evidence) => ({
      handle: evidenceHandle(evidence.id),
      kind: evidence.evidence_kind,
      polarity: normalizePolarity(evidence.polarity),
      observedAt: Number(evidence.observed_at) || 0,
      sourceKind: String(evidence.source_key ?? '').split(':')[0] || null,
      excerptHash: evidence.excerpt_hash ?? null,
    })),
  }))
}

/* -------------------------------------------------------------------------- */
/* Process handler (FR-31 relationship process; FR-40 preview)                 */
/* -------------------------------------------------------------------------- */

function parseCursor(cursor) {
  const c = cursor && typeof cursor === 'object' && !Array.isArray(cursor) ? cursor : {}
  const createdAt = Number(c.created_at)
  return {
    created_at: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null,
    id: typeof c.id === 'string' ? c.id : '',
  }
}

function polarityForText(text) {
  if (/(不对|不是这样|你记错了|记错了|没说过|没有这回事|说错了|弄错了)/.test(String(text ?? ''))) return 'conflict'
  const vocab = countVocabHits(text)
  const conflict = (vocab.byKind.frustration ?? 0) + (vocab.byKind.uncertain ?? 0)
  const support = (vocab.byKind.warmth ?? 0) + (vocab.byKind.relief ?? 0)
  return conflict >= 2 || (conflict > support && conflict >= 1) ? 'conflict' : 'support'
}

function snippetHash(content, index, targetLength) {
  const start = Math.max(0, index - 12)
  const end = Math.min(content.length, index + targetLength + 24)
  return sha256(content.slice(start, end))
}

function episodesAfter(db, subjectId, cursor, limit) {
  try {
    return db.prepare(`SELECT id, content, created_at FROM episodes
      WHERE subject_id = ? AND deleted = 0 AND (created_at > ? OR (created_at = ? AND id > ?))
      ORDER BY created_at, id LIMIT ?`).all(subjectId, cursor.created_at, cursor.created_at, cursor.id, limit)
  } catch { return [] }
}

export const relationshipHandler = {
  name: 'relationship',
  ops: Object.freeze(['add_evidence', 'mark_review', 'set_summary', 'upsert_relationship']),
  plan({ store, subjectId, cursor = {}, now = Date.now(), limits = {} }) {
    const db = dbOf(store)
    const parsed = parseCursor(cursor)
    const maxInput = Math.max(1, Number(limits.maxInput) || 40)
    if (parsed.created_at === null) {
      return {
        ops: [],
        cursorAfter: { created_at: now, id: '' },
        receipt: { scanned: 0, mentions: 0, evidence: 0, baseline: true },
        inputCount: 0,
      }
    }
    const episodes = episodesAfter(db, subjectId, parsed, maxInput)
    if (episodes.length === 0) return { ops: [], skip: 'no_work' }

    let relationships = []
    try { relationships = store.listRelationships(subjectId) } catch { relationships = [] }

    const batch = new Map()
    let mentions = 0
    let evidenceCount = 0
    for (const episode of episodes) {
      const content = String(episode.content ?? '')
      const lower = content.toLowerCase()
      for (const relationship of relationships) {
        if (batch.size >= RELATIONSHIP_LIMITS.maxUpdatesPerRun && !batch.has(relationship.id)) continue
        if (evidenceCount >= RELATIONSHIP_LIMITS.maxEvidencePerRun) break
        const target = String(relationship.target ?? '').trim()
        if (target.length < 2) continue
        const index = lower.indexOf(target.toLowerCase())
        if (index < 0) continue
        const hash = snippetHash(content, index, target.length)
        const evidenceRef = `episode:${episode.id}#${hash.slice(0, 8)}`
        let list = batch.get(relationship.id)
        if (!list) {
          list = []
          batch.set(relationship.id, list)
        }
        if (list.some((item) => item.evidence_ref === evidenceRef)) continue
        list.push({
          evidence_ref: evidenceRef,
          evidence_kind: 'episode_mention',
          source_key: `episode:${episode.id}`,
          polarity: polarityForText(content),
          excerpt_hash: hash,
          observed_at: Number(episode.created_at) || now,
        })
        mentions += 1
        evidenceCount += 1
      }
    }

    const ops = []
    for (const [relationshipId, items] of batch) {
      if (items.length === 0) continue
      ops.push({
        op: 'add_evidence',
        relationship_id: relationshipId,
        items,
        evidence_refs: items.map((item) => item.evidence_ref),
      })
    }
    const last = episodes[episodes.length - 1]
    return {
      ops,
      cursorAfter: { created_at: Number(last.created_at) || parsed.created_at, id: last.id },
      receipt: { scanned: episodes.length, mentions, relationships: batch.size, evidence: evidenceCount },
      inputCount: episodes.length,
    }
  },
  apply({ store, subjectId, op, now = Date.now() }) {
    const db = dbOf(store)
    if (op.op === 'add_evidence') {
      const relationshipId = op.relationship_id
      if (typeof relationshipId !== 'string' || relationshipId.length === 0) {
        throw relationshipError('RELATIONSHIP_INVALID', 'relationship_id is required')
      }
      const items = Array.isArray(op.items) ? op.items : (op.evidence_refs ?? []).map((ref) => ({ evidence_ref: ref }))
      const recorded = recordRelationshipEvidence(store, { subjectId, relationshipId, items, now })
      refreshRelationshipState(store, relationshipId, {
        now, pendingReviewNote: recorded.inserted === 1,
      })
      return
    }
    if (op.op === 'mark_review') {
      const relationshipId = op.relationship_id
      if (typeof relationshipId !== 'string' || relationshipId.length === 0) {
        throw relationshipError('RELATIONSHIP_INVALID', 'relationship_id is required')
      }
      db.prepare('UPDATE relationships SET review_needed = 1, review_note = ?, updated_at = ? WHERE id = ?')
        .run(op.review_note ?? RELATIONSHIP_REVIEW_NOTES.conflict, now, relationshipId)
      return
    }
    if (op.op === 'set_summary' || op.op === 'upsert_relationship') {
      const target = String(op.target ?? '').trim()
      const summary = String(op.summary ?? '').trim()
      const existing = op.id ? relationshipRow(db, op.id) : (target ? relationshipByTarget(db, subjectId, target) : null)
      const validation = validateSummaryText(summary)
      if (!validation.ok) throw relationshipError('RELATIONSHIP_SUMMARY_REJECTED', validation.reason)
      if (!existing) {
        // A brand-new conclusion still needs >= 2 independent evidence items.
        const items = normalizeEvidenceItems(op.items ?? [], now)
        const keys = new Set(items.map((item) => item.sourceKey))
        if (keys.size < RELATIONSHIP_LIMITS.minIndependent) {
          throw relationshipError('insufficient_evidence', 'new relationship needs two independent sources')
        }
        upsertRelationship({
          store, subjectId, target,
          evaluation: { id: relationshipIdFor({ subjectId, target }), action: 'created', proposedSummary: summary, evidenceRefs: items.map((item) => item.evidenceRef) },
          evidence: op.items ?? [], now, source: 'process:relationship',
        })
        return
      }
      if (existing.summary === summary) return
      upsertRelationship({
        store, subjectId, target: existing.target,
        evaluation: { id: existing.id, action: 'updated', proposedSummary: summary, evidenceRefs: op.evidence_refs ?? [] },
        evidence: [], now, source: 'process:relationship',
      })
      return
    }
    throw relationshipError('RELATIONSHIP_INVALID', `unknown relationship op: ${op.op}`)
  },
}
