/**
 * memory-entries.mjs — v0.8 batch 2 (FR-20 长期语义层).
 *
 * The long-term semantic layer turns a consolidate `promote` verdict into a
 * `memory_entries` row. Everything that reaches the table passes a write gate:
 *
 *  1. tombstone/source filters (candidate tombstoned, source episode deleted,
 *     tombstone ledger targets);
 *  2. text filters (framework/system prompt text, instruction-like text);
 *  3. envelope inheritance (C-10): origin=system / trust=untrusted never
 *     promote, a missing envelope is treated as untrusted;
 *  4. kind normalization to the C-11 whitelist;
 *  5. content_hash de-duplication (a repeat promote updates the existing entry
 *     instead of inserting a second row; a tombstoned duplicate is never
 *     revived);
 *  6. evidence de-duplication by distinct episode (`dedupeEpisodeIds`);
 *     `derived_summary` requires >= 2 distinct episode evidence and forces
 *     `injectable=0`.
 *
 * Rows are validated with `contracts-v08.validateMemoryEntry` inside the
 * store (`insertMemoryEntry` / `updateMemoryEntry`). Writes also record an
 * audit row and a `state_versions` row.
 *
 * Read path: `filterLiveEntries` / `entryChange` / `listEntries`. Entries
 * whose source episode was deleted (or is in the tombstone ledger) are never
 * returned and are not revived by rebuilding the index.
 *
 * Merge/supersede reuse the conflict vocabulary from `consolidation-conflicts`:
 * identical content_hash only auto-merges; any similarity (negation/polarity or
 * temporal/value conflict) is a nomination (`needs_review`) and is never
 * applied automatically. Owner decisions may supersede explicitly.
 */
import { randomUUID } from 'node:crypto'
import { contentHash, normalizeKind, looksLikeSystemText } from './text-index.mjs'
import { isInstructionLike, normalizeEnvelope } from './trust-gate.mjs'
import {
  MEMORY_ENTRY_KINDS,
  normalizeEvidenceRefs,
  dedupeEpisodeIds,
  dedupeCandidateIds,
  evidenceSummary,
  validateMemoryEntry,
} from './contracts-v08.mjs'
import { collectTombstoneTargets } from './consolidation-conflicts.mjs'
import { readGuardsFresh, candidateBlockedByGuard } from './recall-guard.mjs'

export const ENTRY_GATE_REASONS = Object.freeze([
  'empty_content',
  'tombstoned',
  'source_episode_missing',
  'source_episode_deleted',
  'system_text',
  'instruction_like',
  'envelope_missing',
  'system_origin',
  'untrusted_source',
  'insufficient_independent_evidence',
  'invalid_entry',
  'tombstoned_duplicate',
  'guard',
  'guard_read_failed',
])

const TRUST_RANK = Object.freeze({ untrusted: 0, derived: 1, trusted_user: 2 })
const ORIGIN_TRUST_CEILING = Object.freeze({
  user_direct: 'trusted_user',
  system: 'trusted_user',
  agent_derived: 'derived',
  model_inference: 'derived',
  third_party_sensitive: 'untrusted',
  external_untrusted: 'untrusted',
})

/**
 * v2.18: effective trust of a normalized source envelope after the origin
 * ceiling. Returns 'trusted_user' | 'derived' | 'untrusted' | 'system', or
 * null when the envelope is missing / not interpretable. The FR-20 gate below
 * and the candidate auto-review tiers use the very same words.
 */
export function effectiveEnvelopeTrust(envelope) {
  if (!envelope || !envelope.origin_type || !envelope.trust_level) return null
  if (envelope.origin_type === 'system') return 'system'
  const ceiling = ORIGIN_TRUST_CEILING[envelope.origin_type] ?? 'untrusted'
  const declared = TRUST_RANK[envelope.trust_level]
  if (declared === undefined) return null
  return (TRUST_RANK[ceiling] ?? 0) < declared ? ceiling : envelope.trust_level
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'object') return value
  try { return JSON.parse(value) } catch { return fallback }
}

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value.length > 0) return value
  return null
}

function clamp01(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

function clockOf(now) {
  if (typeof now === 'function') return now()
  if (Number.isFinite(now)) return now
  return Date.now()
}

function candidatePayload(candidate) {
  const payload = candidate?.payload ?? parseJson(candidate?.payload_json, {})
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
}

/** Raw candidate ids in the tombstone ledger (plain ids, targets, nested lists). */
function tombstoneTargets(tombstones) {
  return tombstones ? collectTombstoneTargets(tombstones) : new Set()
}

/**
 * Resolve the C-10 envelope that governs a candidate. Order: candidate row /
 * payload envelope object → inline envelope fields → episode's source_envelopes
 * row. Returns `{ envelope, sourceEnvelopeId }`; `envelope` is null when no
 * envelope can be found (conservative: such candidates never promote).
 */
export function resolveCandidateEnvelope(store, candidate, episode, payload = candidatePayload(candidate)) {
  const candidateRow = candidate ?? {}
  const direct = candidateRow.envelope ?? candidateRow.source_envelope
    ?? payload.envelope ?? payload.source_envelope ?? null
  if (direct && typeof direct === 'object') {
    return { envelope: normalizeEnvelope(direct), sourceEnvelopeId: firstString(direct.envelope_id, direct.id) }
  }
  const inlineKeys = ['origin_type', 'originType', 'source_kind', 'sourceKind', 'trust_level', 'trustLevel', 'trust']
  const inline = {}
  for (const key of inlineKeys) if (candidateRow[key] != null) inline[key] = candidateRow[key]
  for (const key of inlineKeys) if (payload[key] != null && inline[key] == null) inline[key] = payload[key]
  if (Object.keys(inline).length > 0) {
    const envelope = normalizeEnvelope(inline)
    if (envelope?.origin_type || envelope?.trust_level) {
      return { envelope, sourceEnvelopeId: firstString(candidateRow.source_envelope_id, payload.envelope_id) }
    }
  }
  const envelopeId = firstString(
    candidateRow.source_envelope_id, candidateRow.sourceEnvelopeId,
    payload.envelope_id, payload.envelopeId,
    episode?.source_id,
  )
  if (envelopeId && typeof store?.getSourceEnvelope === 'function') {
    const row = store.getSourceEnvelope(envelopeId)
    if (row) return { envelope: normalizeEnvelope(row), sourceEnvelopeId: envelopeId }
  }
  return { envelope: null, sourceEnvelopeId: envelopeId ?? null }
}

function reject(reason, detail = null) {
  return detail === null ? { ok: false, reason } : { ok: false, reason, detail }
}

/**
 * Apply the write gate to one candidate WITHOUT writing anything.
 *
 * @param {object} store LifeStore (needs getEpisode, optionally getSourceEnvelope)
 * @param {object} candidate raw encoding_candidates row (snake_case) or object
 * @param {object} [opts]
 * @param {number|Function} [opts.now]
 * @param {'direct'|'derived_summary'} [opts.derivation]
 * @param {number} [opts.injectable] forced 0/1 (derived_summary always 0)
 * @param {string} [opts.subjectId]
 * @param {string} [opts.episodeId] explicit source episode when the row has none
 * @param {string[]} [opts.episodeIds] additional distinct episodes (derived summaries)
 * @param {Array|Set|object} [opts.tombstones] tombstone ledger targets
 * @returns {{ok:true, action:'insert', draft:object, evidence:object}
 *          | {ok:false, reason:string, detail?:string}}
 */
export function gateCandidateForEntry(store, candidate, opts = {}) {
  const now = clockOf(opts.now)
  const row = candidate ?? {}
  const payload = candidatePayload(row)
  const content = String(row.content ?? '').trim()
  if (content.length === 0) return reject('empty_content')

  const targets = tombstoneTargets(opts.tombstones ?? opts.tombstoneSet ?? null)
  if (row.tombstoned === true || payload.tombstoned === true || payload.deleted === true
      || row.status === 'tombstoned' || row.status === 'deleted' || targets.has(row.id)) {
    return reject('tombstoned')
  }

  // FR-45 / C-22: a guarded source (or guarded candidate/derived lineage) can
  // never be promoted into a new entry. Fail closed: a failed guard read
  // blocks the promotion instead of trusting a stale list.
  const guardSubjectId = firstString(opts.subjectId, row.subject_id, row.subjectId) ?? 'default'
  let guards = []
  try {
    guards = readGuardsFresh(store, guardSubjectId)
  } catch {
    return reject('guard_read_failed')
  }
  if (candidateBlockedByGuard(row, guards)) return reject('guard')

  const episodeId = firstString(row.episodeId, row.episode_id, row.source_ref, row.sourceRef,
    payload.source_ref, payload.sourceRef, opts.episodeId)
  let episode = null
  if (episodeId && typeof store?.getEpisode === 'function') episode = store.getEpisode(episodeId)
  const episodeOptional = opts.requireEvidenceEpisode === false
  if (!episodeOptional) {
    if (!episodeId) return reject('source_episode_missing')
    if (!episode) return reject('source_episode_missing')
    if (Number(episode.deleted) === 1) return reject('source_episode_deleted')
    if (targets.has(episodeId)) return reject('source_episode_deleted')
  }

  if (looksLikeSystemText(content)) return reject('system_text')
  if (isInstructionLike(content)) return reject('instruction_like')

  const { envelope, sourceEnvelopeId } = resolveCandidateEnvelope(store, row, episode, payload)
  const effectiveTrust = effectiveEnvelopeTrust(envelope)
  if (effectiveTrust === null) return reject('envelope_missing')
  if (effectiveTrust === 'system') return reject('system_origin')
  if (effectiveTrust === 'untrusted') return reject('untrusted_source')

  let derivation = opts.derivation ?? payload.derivation ?? row.derivation ?? 'direct'
  if (derivation !== 'derived_summary') derivation = 'direct'

  const evidenceRefs = []
  const extraEpisodes = Array.isArray(opts.episodeIds) ? opts.episodeIds : []
  if (episodeId && episode && Number(episode.deleted) !== 1) evidenceRefs.push({ type: 'episode', id: episodeId })
  for (const id of extraEpisodes) {
    if (typeof id !== 'string' || id.length === 0) continue
    const extra = typeof store?.getEpisode === 'function' ? store.getEpisode(id) : null
    if (!extra || Number(extra.deleted) === 1 || targets.has(id)) continue
    evidenceRefs.push({ type: 'episode', id })
  }
  if (derivation === 'direct' && typeof row.id === 'string' && row.id.length > 0) {
    evidenceRefs.push({ type: 'candidate', id: row.id })
  }
  const summary = evidenceSummary(evidenceRefs)
  if (derivation === 'direct' && summary.episodeIds.length < 1) return reject('insufficient_independent_evidence')
  if (derivation === 'derived_summary' && summary.episodeIds.length < 2) {
    return reject('insufficient_independent_evidence')
  }

  const injectable = derivation === 'derived_summary' ? 0
    : (opts.injectable === 0 ? 0 : 1)
  const subjectId = firstString(opts.subjectId, row.subject_id, row.subjectId, episode?.subject_id)
  if (!subjectId) return reject('invalid_entry', 'subject_id missing')
  const confidence = clamp01(row.confidence ?? payload.confidence, 0)
  const importance = clamp01(row.importance ?? payload.importance, confidence)
  const entryId = firstString(opts.entryId, row.entryId, payload.entry_id) ?? `entry:${randomUUID()}`
  // Strength starts from confidence (0.5..1) unless explicitly given, so a
  // repeated promote (dedupe path below) can visibly reinforce it up to 1.
  const explicitStrength = row.strength ?? payload.strength
  const strength = explicitStrength === undefined || explicitStrength === null
    ? clamp01(0.5 + 0.5 * confidence, 0.5)
    : clamp01(explicitStrength, 1)

  const draft = {
    id: entryId,
    subject_id: subjectId,
    kind: normalizeKind(row.kind ?? payload.kind),
    content,
    content_hash: contentHash(content),
    status: 'active',
    tier: opts.tier === 'core' ? 'core' : 'standard',
    derivation,
    injectable,
    confidence,
    importance,
    strength,
    recall_count: 0,
    unique_query_count: 0,
    last_recalled_at: null,
    // v0.9 C-11 increment: FR-36 weak usage signal counters (default 0).
    usage_signal_count: 0,
    last_usage_signal_at: null,
    usage_score: 0,
    evidence_refs_json: JSON.stringify(summary.refs),
    source_envelope_id: sourceEnvelopeId,
    supersedes_json: '[]',
    superseded_by: null,
    merged_into: null,
    valid_from: Number.isFinite(opts.validFrom) ? opts.validFrom : now,
    valid_to: null,
    version: 1,
    created_at: now,
    updated_at: now,
  }
  const validation = validateMemoryEntry(draft)
  if (!validation.ok) return reject('invalid_entry', validation.errors.join('; '))
  return {
    ok: true,
    action: 'insert',
    draft,
    evidence: { ...summary, injectable, derivation, sourceEnvelopeId, effectiveTrust },
  }
}

function mergeEvidenceRefs(existingJson, incomingRefs) {
  const combined = [...normalizeEvidenceRefs(existingJson), ...normalizeEvidenceRefs(incomingRefs)]
  const seen = new Set()
  const out = []
  for (const ref of combined) {
    const key = `${ref.type}:${ref.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ref)
  }
  return out
}

/**
 * Promote one candidate into the long-term layer, inside the caller's write
 * path. Returns a descriptor; the caller (core.consolidate) records the
 * candidate verdict and audit. Throws only on storage failure (the caller's
 * consolidation_retries path).
 *
 * - identical content_hash with a live entry → update strength + merge
 *   evidence (no second row);
 * - identical content_hash with a tombstoned entry → reject (never revived);
 * - otherwise insert a validated `memory_entries` row + FTS row.
 */
export function promoteCandidateToEntry(store, candidate, opts = {}) {
  const now = clockOf(opts.now)
  const gate = gateCandidateForEntry(store, candidate, opts)
  if (!gate.ok) return { ok: false, action: 'rejected', reason: gate.reason, detail: gate.detail ?? null }
  const draft = gate.draft
  const existing = typeof store?.findMemoryEntryByHash === 'function'
    ? store.findMemoryEntryByHash(draft.subject_id, draft.content_hash)
    : null
  if (existing) {
    if (existing.status === 'tombstoned') {
      return { ok: false, action: 'rejected', reason: 'tombstoned_duplicate' }
    }
    const refs = mergeEvidenceRefs(existing.evidence_refs_json, draft.evidence_refs_json)
    const beforeEpisodes = dedupeEpisodeIds(existing.evidence_refs_json).length
    const extraEpisodes = dedupeEpisodeIds(refs).length
    const newEpisodes = Math.max(0, extraEpisodes - beforeEpisodes)
    const strength = clamp01(Number(existing.strength ?? 1) + 0.1 * (newEpisodes > 0 ? newEpisodes : 1), 1)
    const patch = {
      evidence_refs_json: JSON.stringify(refs),
      strength,
      updated_at: now,
      ...(existing.derivation === 'derived_summary' ? { injectable: 0 } : {}),
    }
    const updated = opts.atomic === false && typeof store.updateMemoryEntryUnsafe === 'function'
      ? store.updateMemoryEntryUnsafe(existing.id, patch)
      : store.updateMemoryEntry(existing.id, patch)
    if (typeof store.recordAudit === 'function') {
      store.recordAudit(draft.subject_id, 'memory_entry_deduped', {
        entryId: existing.id, candidateId: candidate?.id ?? null, contentHash: draft.content_hash,
        evidenceCount: extraEpisodes,
      })
    }
    return { ok: true, action: 'deduped', entry: updated, entryId: existing.id, duplicate: true, evidenceCount: extraEpisodes }
  }
  const inserted = opts.atomic === false && typeof store.insertMemoryEntryUnsafe === 'function'
    ? store.insertMemoryEntryUnsafe(draft)
    : store.insertMemoryEntry(draft)
  return {
    ok: true,
    action: 'inserted',
    entry: inserted,
    entryId: inserted.id,
    duplicate: false,
    evidenceCount: dedupeEpisodeIds(inserted.evidence_refs_json).length,
  }
}

/* -------------------------------------------------------------------------- */
/* Conflict heuristics (similarity is a NOMINATION, never an auto-merge)       */
/* -------------------------------------------------------------------------- */

const NEGATION_TOKENS = [
  '不再', '没有', '不是', '不会', '不要', '不想', '不能', '不喜欢', '不爱', '不喝', '不吃', '不去', '不',
  '别', '没', '未', '停止', '戒掉', '戒了', 'never', 'no longer', 'not ', "don't", 'does not', 'stopped',
]

const ATTRIBUTE_PATTERNS = Object.freeze([
  { key: 'residence', pattern: /(?:现居|住在|居住在|当前住在|目前住在|定居在|位于)([\u4e00-\u9fffA-Za-z0-9]{1,12})/ },
  { key: 'job', pattern: /(?:职业|工作是|担任|职位)(?:是|为)?([\u4e00-\u9fffA-Za-z0-9]{1,12})/ },
  { key: 'city', pattern: /(?:现在在|目前在|如今在)([\u4e00-\u9fffA-Za-z0-9]{1,12})/ },
])

function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：,.!?;:"'“”‘’()（）【】\[\]—\-_]/g, '')
}

function stripNegation(text) {
  let out = normalizeText(text)
  for (const token of NEGATION_TOKENS) out = out.split(token).join('')
  return out
}

function attributeOf(content) {
  const text = normalizeText(content)
  for (const { key, pattern } of ATTRIBUTE_PATTERNS) {
    const match = text.match(pattern)
    if (match) return { key, value: match[1] }
  }
  return null
}

/**
 * Heuristic conflict check between two pieces of memory text.
 * Returns null when they are duplicates/independent, otherwise one of
 * `negation_or_polarity` / `temporal_or_value_conflict` (both mean
 * "needs_review": never auto merge/supersede).
 */
export function conflictReason(a, b) {
  const left = normalizeText(a)
  const right = normalizeText(b)
  if (!left || !right) return null
  if (left === right) return null
  const leftCore = stripNegation(a)
  const rightCore = stripNegation(b)
  if (leftCore === rightCore && leftCore.length >= 2) return 'negation_or_polarity'
  if (leftCore.length >= 2 && leftCore === right) return 'negation_or_polarity'
  if (rightCore.length >= 2 && rightCore === left) return 'negation_or_polarity'
  const leftAttr = attributeOf(a)
  const rightAttr = attributeOf(b)
  if (leftAttr && rightAttr && leftAttr.key === rightAttr.key && leftAttr.value !== rightAttr.value) {
    return 'temporal_or_value_conflict'
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* Merge / supersede                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Merge a group of entries. Only rows with the same `content_hash` are
 * auto-merged (duplicates). Any other pair is returned as a proposal only —
 * both rows stay active. Returns:
 * `{ ok, action: 'merged'|'proposed'|'noop', targetId?, mergedIds, proposed }`.
 */
export function mergeEntries(store, entryIds = [], opts = {}) {
  const now = clockOf(opts.now)
  const ids = Array.isArray(entryIds) ? [...new Set(entryIds)] : []
  const rows = ids.map((id) => store.getMemoryEntry(id)).filter(Boolean)
  if (rows.length < 2) return { ok: false, action: 'noop', targetId: null, mergedIds: [], proposed: [], reason: 'insufficient_entries' }
  const hashes = new Set(rows.map((row) => row.content_hash))
  if (hashes.size === 1) {
    const target = rows[0]
    if (target.status !== 'active') return { ok: false, action: 'noop', targetId: target.id, mergedIds: [], proposed: [], reason: 'target_not_active' }
    let refs = normalizeEvidenceRefs(target.evidence_refs_json)
    let strength = Number(target.strength ?? 1)
    const mergedIds = []
    for (const row of rows.slice(1)) {
      if (row.id === target.id) continue
      refs = mergeEvidenceRefs(refs, row.evidence_refs_json)
      strength = Math.max(strength, Number(row.strength ?? 1))
      mergedIds.push(row.id)
    }
    const updates = [{
      id: target.id,
      patch: {
        evidence_refs_json: JSON.stringify(refs), strength: clamp01(strength, 1), updated_at: now,
      },
    }]
    for (const id of mergedIds) updates.push({ id, patch: { status: 'merged', merged_into: target.id, updated_at: now } })
    if (typeof store.updateMemoryEntries === 'function') store.updateMemoryEntries(updates)
    else for (const update of updates) store.updateMemoryEntry(update.id, update.patch)
    if (typeof store.recordAudit === 'function') {
      store.recordAudit(target.subject_id, 'memory_entries_merged', {
        targetId: target.id, mergedIds, contentHash: target.content_hash, evidenceCount: dedupeEpisodeIds(refs).length,
      })
    }
    return {
      ok: true, action: 'merged', targetId: target.id, mergedIds, proposed: [],
      evidenceCount: dedupeEpisodeIds(refs).length,
    }
  }
  // Different content: never auto-merge (similarity is only a nomination).
  const proposed = []
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      proposed.push({
        ids: [rows[i].id, rows[j].id],
        reason: conflictReason(rows[i].content, rows[j].content) ?? 'similar_content',
      })
    }
  }
  return { ok: true, action: 'proposed', targetId: null, mergedIds: [], proposed }
}

/**
 * Supersede `oldId` with `newId`: the old row stays (status='superseded',
 * superseded_by=newId), never physically deleted. A negation/polarity or
 * temporal/value conflict is refused as `needs_review` unless an owner
 * decision is explicit (`opts.by === 'owner'` / `opts.force === true`).
 */
export function supersedeEntry(store, oldId, newId, opts = {}) {
  const now = clockOf(opts.now)
  const oldRow = store.getMemoryEntry(oldId)
  const newRow = store.getMemoryEntry(newId)
  if (!oldRow || !newRow) return { ok: false, action: 'noop', reason: 'entry_missing' }
  if (oldId === newId) return { ok: false, action: 'noop', reason: 'same_entry' }
  if (oldRow.status !== 'active' || newRow.status !== 'active') {
    return { ok: false, action: 'noop', reason: 'entry_not_active' }
  }
  const conflict = conflictReason(oldRow.content, newRow.content)
  const ownerDecision = opts.by === 'owner' || opts.force === true
  if (conflict && !ownerDecision) {
    return { ok: false, action: 'needs_review', reason: conflict, proposed: [{ ids: [oldId, newId], reason: conflict }] }
  }
  if (conflict && ownerDecision) {
    // old value becomes an explicit revision of the new entry; both rows stay.
    if (typeof store.recordAudit === 'function') {
      store.recordAudit(newRow.subject_id, 'memory_entry_conflict_overridden', {
        oldId, newId, reason: conflict, by: opts.by ?? 'owner',
      })
    }
  }
  const supersedes = [...new Set([...((() => {
    try { const parsed = typeof newRow.supersedes_json === 'string' ? JSON.parse(newRow.supersedes_json) : newRow.supersedes_json; return Array.isArray(parsed) ? parsed : [] } catch { return [] }
  })()), oldId])]
  const updates = [
    { id: oldId, patch: { status: 'superseded', superseded_by: newId, updated_at: now } },
    { id: newId, patch: { supersedes_json: JSON.stringify(supersedes), updated_at: now } },
  ]
  if (typeof store.updateMemoryEntries === 'function') store.updateMemoryEntries(updates)
  else for (const update of updates) store.updateMemoryEntry(update.id, update.patch)
  if (typeof store.recordAudit === 'function') {
    store.recordAudit(newRow.subject_id, 'memory_entry_superseded', {
      oldId, newId, reason: conflict ?? 'explicit', by: opts.by ?? 'pipeline',
    })
  }
  return { ok: true, action: 'superseded', oldId, newId, conflict: conflict ?? null }
}

/* -------------------------------------------------------------------------- */
/* Read path                                                                   */
/* -------------------------------------------------------------------------- */

function entryFromRow(row) {
  if (!row) return null
  const evidence = evidenceSummary(row.evidence_refs_json)
  return { ...row, evidence_count: evidence.evidenceCount, evidence_episode_ids: evidence.episodeIds }
}

const MAX_READ_LIMIT = 500

/**
 * Filter entries through the tombstone / source-liveness rules used by every
 * read path (list, search, recall). `entries` may be one row or an array.
 * An entry is live only when:
 *  - status is `active` (unless `opts.includeInactive`);
 *  - its id (or any evidence ref) is not in the tombstone ledger;
 *  - it has at least one episode evidence ref and every evidence episode
 *    still exists and is not deleted.
 */
export function filterLiveEntries(store, entries, opts = {}) {
  const list = Array.isArray(entries) ? entries : (entries ? [entries] : [])
  const targets = tombstoneTargets(opts.tombstones ?? opts.tombstoneSet ?? null)
  const includeInactive = opts.includeInactive === true
  const out = []
  for (const raw of list) {
    const row = raw?.row && typeof raw.row === 'object' ? raw.row : raw
    if (!row || typeof row !== 'object') continue
    if (!includeInactive && row.status !== 'active') continue
    if (targets.has(row.id)) continue
    const refs = normalizeEvidenceRefs(row.evidence_refs_json)
    const episodeIds = [...new Set(refs.filter((ref) => ref.type === 'episode').map((ref) => ref.id))]
    if (episodeIds.length === 0) continue
    let live = true
    for (const id of episodeIds) {
      if (targets.has(id)) { live = false; break }
      const episode = typeof store?.getEpisode === 'function' ? store.getEpisode(id) : null
      if (!episode || Number(episode.deleted) === 1) { live = false; break }
    }
    if (!live) continue
    for (const ref of refs) {
      if (ref.type !== 'candidate' || typeof store?.getCandidate !== 'function') continue
      if (targets.has(ref.id)) { live = false; break }
      const candidate = store.getCandidate(ref.id)
      if (candidate && (candidate.status === 'tombstoned' || candidate.status === 'deleted')) { live = false; break }
    }
    if (!live) continue
    out.push(row)
  }
  return out
}

/**
 * List long-term entries for one subject (live rows only).
 * `query` may be a string (FTS cue) or an options object
 * `{ q, kind, tier, status, limit, offset, tombstones }`.
 * @returns {{total:number, items:object[]}}
 */
export function listEntries(store, subjectId, query = {}) {
  const options = typeof query === 'string' ? { q: query } : (query ?? {})
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, MAX_READ_LIMIT) : 50
  const offset = Number.isInteger(options.offset) && options.offset > 0 ? options.offset : 0
  const status = options.status === undefined ? 'active' : options.status
  const rows = store.listMemoryEntries(subjectId, {
    status, kind: options.kind ?? null, tier: options.tier ?? null,
    includeTombstoned: options.includeTombstoned === true,
    limit: MAX_READ_LIMIT * 4, offset: 0, tombstones: options.tombstones,
  })
  let items = rows.items
  if (typeof options.q === 'string' && options.q.trim().length > 0) {
    const hitIds = new Set(store.searchEntriesFts(options.q, MAX_READ_LIMIT, { subjectId, tombstones: options.tombstones }).map((row) => row.id))
    items = items.filter((row) => hitIds.has(row.id))
  }
  // FR-46: `group` narrows the *list* to one group's members. Display only —
  // recall never reads groups (NFR-22); an unknown/empty group yields [].
  if (typeof options.group === 'string' && options.group.trim().length > 0) {
    const memberIds = new Set(
      (store.listGroupMembers?.(options.group.trim(), subjectId, { ownerKind: 'memory_entry' }) ?? [])
        .map((member) => member.owner_id),
    )
    items = items.filter((row) => memberIds.has(row.id))
  }
  const total = items.length
  return { total, items: items.slice(offset, offset + limit).map(entryFromRow) }
}

/**
 * Change-card data face for one entry:
 * `{ previous: {id, content} | null, current: {id, content, kind}, evidence_count,
 *    missing_sources, supersedes, superseded_by }`.
 * `previous` comes from the entry's supersedes list (or rows that point at it
 * via superseded_by). A previous row that was tombstoned/missing is reported as
 * `null` with `previous_redacted: true` (card degrades, never leaks deleted text).
 */
export function entryChange(store, id) {
  const row = store.getMemoryEntry(id)
  if (!row) return null
  const supersedes = (() => {
    try { const parsed = JSON.parse(row.supersedes_json ?? '[]'); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
  })()
  let previousId = supersedes.length > 0 ? supersedes[supersedes.length - 1] : null
  if (!previousId) {
    const pointing = typeof store?.findEntrySupersededBy === 'function' ? store.findEntrySupersededBy(id) : null
    if (pointing) previousId = pointing.id
  }
  let previous = null
  let previousRedacted = false
  if (previousId) {
    const prevRow = store.getMemoryEntry(previousId)
    const livePrev = prevRow && prevRow.status !== 'tombstoned'
      && filterLiveEntries(store, [prevRow], { includeInactive: true }).length > 0
    if (livePrev) previous = { id: prevRow.id, content: prevRow.content, kind: prevRow.kind, status: prevRow.status, updated_at: prevRow.updated_at }
    else previousRedacted = true
  }
  const evidence = evidenceSummary(row.evidence_refs_json)
  return {
    id: row.id,
    previous,
    previous_redacted: previousRedacted,
    current: { id: row.id, content: row.content, kind: row.kind, status: row.status, derivation: row.derivation, injectable: row.injectable },
    evidence_count: evidence.evidenceCount,
    evidence_episode_ids: evidence.episodeIds,
    supersedes,
    superseded_by: row.superseded_by ?? null,
    changed: Boolean(previousId),
  }
}

/**
 * v0.9 FR-36: apply one weak usage signal to a memory entry (writeback path).
 * Thin wrapper around the store's single writer so the C-11 invariants live
 * in one place: `usage_signal_count+1`, `last_usage_signal_at=now`, EMA
 * `usage_score` (0.9/0.1), and `strength` is never modified. Returns null when
 * the entry is missing / not active / not owned by the subject.
 */
/**
 * v2.20 owner pin: a sleep-derived gist (`derived_summary`, injectable=0) is
 * never recalled. When the owner decides a gist is worth recalling, pin it:
 * the entry becomes an owner-vouched direct memory (`derivation: 'direct'`,
 * `injectable: 1`, `tier: 'core'`) so `_recallFtsHits` can pick it and the
 * nightly sweep never downgrades a core row. One-way: there is no unpin.
 */
export function pinMemoryEntry(store, entryId, { subjectId = null, now = Date.now(), actor = 'owner' } = {}) {
  const row = store.getMemoryEntry(entryId)
  if (!row) return { ok: false, reason: 'not_found' }
  if (subjectId && row.subject_id !== subjectId) return { ok: false, reason: 'not_found' }
  if (row.status !== 'active') return { ok: false, reason: 'not_active' }
  if (row.derivation === 'direct' && Number(row.injectable) === 1 && row.tier === 'core') {
    return { ok: true, changed: false, entry: row }
  }
  let updated = null
  try {
    updated = store.updateMemoryEntryUnsafe(entryId, {
      derivation: 'direct', injectable: 1, tier: 'core', updated_at: now,
    })
  } catch (error) {
    // C-11: a direct entry needs a candidate evidence ref; a gist built only
    // from episodes cannot be pinned without one.
    return { ok: false, reason: 'pin_rejected', detail: String(error?.message ?? error).slice(0, 200) }
  }
  if (typeof store.recordAudit === 'function') {
    store.recordAudit(row.subject_id, 'memory_entry_pinned', {
      entryId, actor,
      from: { derivation: row.derivation ?? null, injectable: Number(row.injectable) === 1, tier: row.tier ?? null },
    })
  }
  return { ok: true, changed: true, entry: updated ?? store.getMemoryEntry(entryId) }
}

export function applyUsageSignalToEntry(store, entryId, { now = Date.now(), alpha = 0.1, subjectId = null } = {}) {
  if (typeof entryId !== 'string' || entryId.length === 0) return null
  const row = typeof store?.getMemoryEntry === 'function' ? store.getMemoryEntry(entryId) : null
  if (!row || row.status !== 'active') return null
  if (subjectId && row.subject_id && row.subject_id !== subjectId) return null
  if (typeof store?.recordMemoryEntryUsageSignal !== 'function') return null
  return store.recordMemoryEntryUsageSignal(entryId, { now, alpha })
}

export { MEMORY_ENTRY_KINDS, dedupeCandidateIds }
