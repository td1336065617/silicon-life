/**
 * contracts-v08.mjs — v0.8 contract validators (batch 0).
 *
 * Field-frozen contracts from 设计 v0.8 §6 (C-11..C-15, additive — no new C
 * numbers) and 实现文档 v0.8 §2/§3. These validators are the single executable
 * description of the row/object shapes that later batches (memory entries,
 * embeddings, sleep, hybrid recall, turn tail) write and read. They are pure
 * and never mutate input.
 *
 * Conventions:
 *  - Rows use the SQLite column names (snake_case) from the v4 DDL. JSON
 *    text columns are accepted either as their stored JSON string or already
 *    parsed (object/array).
 *  - Each validator returns `{ ok, contract, errors }`; `assertContract()`
 *    throws `ContractViolationError` with the same details.
 *  - Evidence refs: canonical shape is `{ type: 'candidate'|'episode', id }`.
 *    Tolerant aliases are accepted (`episode_id`, `candidate_id`, `kind` +
 *    `id`, `episode:<id>`, `candidate:<id>`, plain strings = episode id).
 *  - Cross-row invariants (unique content_hash, unique run_key) are store
 *    constraints, not single-row checks.
 */
import { createHash } from 'node:crypto'
import { contentHash } from './text-index.mjs'

export const CONTRACT_IDS = Object.freeze({
  MEMORY_ENTRY: 'C-11',
  SLEEP_RECEIPT: 'C-12',
  EMBEDDING_RECORD: 'C-13.record',
  EMBEDDING_META: 'C-13.meta',
  SLEEP_PREIMAGE: 'C-14',
  RECALL_TRACE_V3: 'C-15',
})

/* ---------------------------------- C-11 ---------------------------------- */

// v2.42.0 审计 P1-4: v2.39 的临时事实到期会把状态置 expired（recall-time.expireDueEntries），
// 状态契约必须认识它，否则过期条目一被 update/validate 就抛 INVALID_MEMORY_ENTRY。
export const MEMORY_ENTRY_STATUSES = Object.freeze(['active', 'merged', 'superseded', 'archived', 'expired', 'tombstoned'])
export const MEMORY_ENTRY_TIERS = Object.freeze(['standard', 'core'])
export const MEMORY_ENTRY_DERIVATIONS = Object.freeze(['direct', 'derived_summary'])
export const MEMORY_ENTRY_KINDS = Object.freeze([
  'fact', 'preference', 'constraint', 'goal', 'relation', 'decision', 'episode_summary', 'other',
])

/* ---------------------------------- C-12 ---------------------------------- */

export const SLEEP_RECEIPT_STATUSES = Object.freeze([
  'running', 'succeeded', 'fallback', 'failed', 'aborted_lifecycle',
  'skipped_budget', 'skipped_notice', 'skipped_not_idle',
])
const SLEEP_TERMINAL_STATUSES = new Set([
  'succeeded', 'fallback', 'failed', 'aborted_lifecycle', 'skipped_budget', 'skipped_notice', 'skipped_not_idle',
])

/* ---------------------------------- C-13 ---------------------------------- */

export const EMBEDDING_OWNER_TYPES = Object.freeze(['episode', 'memory_entry'])
export const EMBEDDING_META_STATUSES = Object.freeze(['ready', 'rebuild_required', 'rebuilding', 'disabled'])
export const EMBEDDING_METRICS = Object.freeze(['cosine'])

/* ---------------------------------- C-14 ---------------------------------- */

/* ---------------------------------- C-15 ---------------------------------- */

export const TRACE_V3_DEGRADES = Object.freeze(['embed_unavailable', 'deadline', 'no_index'])
export const TRACE_V3_SOURCE_KINDS = Object.freeze(['episode', 'memory_entry', 'derived_summary'])
export const IMPRESSION_TIERS = Object.freeze(['stable', 'assoc', 'uncertain'])
export const HYBRID_VERSION_PATTERN = /^hybrid-v\d+$/
export const MAX_TRACE_STRING_LENGTH = 500

/* ------------------------------ tiny helpers ------------------------------ */

const HEX64 = /^[0-9a-f]{64}$/i
const SHA256 = /^[0-9a-f]{64}$/i

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isUnitInterval(value) {
  return isNumber(value) && value >= 0 && value <= 1
}

function makeResult(contract, errors) {
  return { ok: errors.length === 0, contract, errors }
}

function requireString(input, key, errors) {
  if (!isNonEmptyString(input[key])) errors.push(`${key} must be a non-empty string`)
}

function requireInt(input, key, errors, { min = null, nullable = false } = {}) {
  const value = input[key]
  if (nullable && (value === null || value === undefined)) return
  if (!isInt(value)) { errors.push(`${key} must be an integer`); return }
  if (min !== null && value < min) errors.push(`${key} must be >= ${min}`)
}

function requireUnit(input, key, errors) {
  if (!isUnitInterval(input[key])) errors.push(`${key} must be a finite number in [0,1]`)
}

/**
 * Parse a `*_json` column. Accepts the stored JSON string or an already
 * parsed value; checks the expected JSON root type.
 * @returns {any} parsed value, or undefined when invalid (error recorded)
 */
function jsonColumn(input, key, errors, expected, { optional = false } = {}) {
  let value = input[key]
  if (value === undefined || value === null) {
    if (optional) return undefined
    errors.push(`${key} is required`)
    return undefined
  }
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { errors.push(`${key} is not valid JSON`); return undefined }
  }
  if (expected === 'array' && !Array.isArray(value)) { errors.push(`${key} must be a JSON array`); return undefined }
  if (expected === 'object' && !isRecord(value)) { errors.push(`${key} must be a JSON object`); return undefined }
  return value
}

function stringArray(value, key, errors, { nonEmpty = true, unique = false } = {}) {
  if (!Array.isArray(value)) { errors.push(`${key} must be an array`); return [] }
  const seen = new Set()
  let valid = true
  for (const item of value) {
    if (typeof item !== 'string' || (nonEmpty && item.trim().length === 0)) { errors.push(`${key} entries must be non-empty strings`); valid = false; break }
    if (unique && seen.has(item)) { errors.push(`${key} must not contain duplicates: ${item}`); valid = false; break }
    seen.add(item)
  }
  return valid ? value : []
}

function findPath(input, predicate, path = '$', seen = new Set()) {
  if (typeof input === 'string') return predicate(input) ? path : null
  if (input === null || typeof input !== 'object') return null
  if (seen.has(input)) return null
  seen.add(input)
  if (Array.isArray(input)) {
    for (let index = 0; index < input.length; index += 1) {
      const found = findPath(input[index], predicate, `${path}[${index}]`, seen)
      if (found) return found
    }
    return null
  }
  for (const [key, value] of Object.entries(input)) {
    const found = findPath(value, predicate, `${path}.${key}`, seen)
    if (found) return found
  }
  return null
}

/* ------------------------------ C-11 evidence ------------------------------ */

const CANDIDATE_PREFIX = /^(?:cand|candidate)[:_]/i
const EPISODE_PREFIX = /^episode[:_]/i

/**
 * Canonicalize one evidence ref to `{ type: 'candidate'|'episode', id }`.
 * Returns null for unusable refs.
 */
export function normalizeEvidenceRef(ref) {
  if (typeof ref === 'string') {
    const value = ref.trim()
    if (!value) return null
    if (CANDIDATE_PREFIX.test(value)) return { type: 'candidate', id: value.replace(CANDIDATE_PREFIX, '') }
    if (EPISODE_PREFIX.test(value)) return { type: 'episode', id: value.replace(EPISODE_PREFIX, '') }
    return { type: 'episode', id: value }
  }
  if (!isRecord(ref)) return null
  const episodeId = [ref.episode_id, ref.episodeId].find(isNonEmptyString)
  if (episodeId) return { type: 'episode', id: episodeId }
  const candidateId = [ref.candidate_id, ref.candidateId].find(isNonEmptyString)
  if (candidateId) return { type: 'candidate', id: candidateId }
  const id = [ref.id, ref.ref, ref.value].find(isNonEmptyString)
  if (!id) return null
  const kind = String(ref.type ?? ref.kind ?? ref.source_type ?? '').trim().toLowerCase()
  if (['candidate', 'candidates', '候选'].includes(kind)) return { type: 'candidate', id }
  if (['episode', 'episodes', '片段', '来源', 'source'].includes(kind)) return { type: 'episode', id }
  return { type: 'episode', id }
}

/** Accept an array, a JSON array string, or a single ref; return canonical refs. */
export function normalizeEvidenceRefs(refs) {
  let list = refs
  if (typeof list === 'string') {
    try { list = JSON.parse(list) } catch { return [] }
  }
  if (list === null || list === undefined) return []
  if (!Array.isArray(list)) list = [list]
  const out = []
  for (const ref of list) {
    const normalized = normalizeEvidenceRef(ref)
    if (normalized) out.push(normalized)
  }
  return out
}

/** Distinct episode ids referenced by evidence (dedupe in first-seen order). */
export function dedupeEpisodeIds(refs) {
  const ids = []
  const seen = new Set()
  for (const ref of normalizeEvidenceRefs(refs)) {
    if (ref.type !== 'episode' || seen.has(ref.id)) continue
    seen.add(ref.id)
    ids.push(ref.id)
  }
  return ids
}

/** Distinct candidate ids referenced by evidence (dedupe in first-seen order). */
export function dedupeCandidateIds(refs) {
  const ids = []
  const seen = new Set()
  for (const ref of normalizeEvidenceRefs(refs)) {
    if (ref.type !== 'candidate' || seen.has(ref.id)) continue
    seen.add(ref.id)
    ids.push(ref.id)
  }
  return ids
}

/** Evidence summary used by the write gate, sleep gates and change cards. */
export function evidenceSummary(refs) {
  const normalized = normalizeEvidenceRefs(refs)
  const episodeIds = dedupeEpisodeIds(normalized)
  const candidateIds = dedupeCandidateIds(normalized)
  return { refs: normalized, episodeIds, candidateIds, evidenceCount: episodeIds.length }
}

/* --------------------------------- C-11 ---------------------------------- */

/**
 * Validate a `memory_entries` row against C-11.
 *
 * Invariants enforced:
 *  - kind/status/tier/derivation whitelists; injectable is 0/1.
 *  - content_hash is sha256(content).
 *  - evidence_refs_json references >= 1 distinct episode; derivation
 *    `direct` must carry >= 1 candidate evidence; `derived_summary` must
 *    carry >= 2 distinct episodes and injectable = 0.
 *  - status `superseded` => superseded_by; status `merged` => merged_into.
 *  - confidence/importance/strength in [0,1]; counters non-negative ints;
 *    version >= 1; updated_at >= created_at; valid_to >= valid_from.
 */
export function validateMemoryEntry(input) {
  const errors = []
  if (!isRecord(input)) return makeResult(CONTRACT_IDS.MEMORY_ENTRY, ['memory entry must be an object'])

  requireString(input, 'id', errors)
  requireString(input, 'subject_id', errors)
  if (!MEMORY_ENTRY_KINDS.includes(input.kind)) errors.push(`kind must be one of ${MEMORY_ENTRY_KINDS.join('|')}`)
  requireString(input, 'content', errors)
  if (typeof input.content_hash !== 'string' || !HEX64.test(input.content_hash)) {
    errors.push('content_hash must be a 64-char sha256 hex string')
  } else if (typeof input.content === 'string' && input.content_hash.toLowerCase() !== contentHash(input.content)) {
    errors.push('content_hash does not match content')
  }
  if (!MEMORY_ENTRY_STATUSES.includes(input.status)) errors.push(`status must be one of ${MEMORY_ENTRY_STATUSES.join('|')}`)
  if (!MEMORY_ENTRY_TIERS.includes(input.tier)) errors.push(`tier must be one of ${MEMORY_ENTRY_TIERS.join('|')}`)
  if (!MEMORY_ENTRY_DERIVATIONS.includes(input.derivation)) errors.push(`derivation must be one of ${MEMORY_ENTRY_DERIVATIONS.join('|')}`)
  if (input.injectable !== 0 && input.injectable !== 1) errors.push('injectable must be 0 or 1')
  if (input.derivation === 'derived_summary' && input.injectable !== 0) errors.push('derived_summary requires injectable=0')

  requireUnit(input, 'confidence', errors)
  requireUnit(input, 'importance', errors)
  requireUnit(input, 'strength', errors)
  requireInt(input, 'recall_count', errors, { min: 0 })
  requireInt(input, 'unique_query_count', errors, { min: 0 })
  requireInt(input, 'last_recalled_at', errors, { min: 0, nullable: true })
  requireInt(input, 'version', errors, { min: 1 })
  requireInt(input, 'created_at', errors, { min: 0 })
  requireInt(input, 'updated_at', errors, { min: 0 })
  if (isInt(input.created_at) && isInt(input.updated_at) && input.updated_at < input.created_at) {
    errors.push('updated_at must be >= created_at')
  }
  requireInt(input, 'valid_from', errors, { nullable: true })
  requireInt(input, 'valid_to', errors, { nullable: true })
  if (input.valid_from !== null && input.valid_from !== undefined && input.valid_to !== null && input.valid_to !== undefined
      && isInt(input.valid_from) && isInt(input.valid_to) && input.valid_to < input.valid_from) {
    errors.push('valid_to must be >= valid_from')
  }
  if (input.source_envelope_id !== null && input.source_envelope_id !== undefined && !isNonEmptyString(input.source_envelope_id)) {
    errors.push('source_envelope_id must be a non-empty string or null')
  }
  if (input.superseded_by !== null && input.superseded_by !== undefined && !isNonEmptyString(input.superseded_by)) {
    errors.push('superseded_by must be a non-empty string or null')
  }
  if (input.merged_into !== null && input.merged_into !== undefined && !isNonEmptyString(input.merged_into)) {
    errors.push('merged_into must be a non-empty string or null')
  }
  if (input.status === 'superseded' && !isNonEmptyString(input.superseded_by)) errors.push('status superseded requires superseded_by')
  if (input.status === 'merged' && !isNonEmptyString(input.merged_into)) errors.push('status merged requires merged_into')

  const supersedes = jsonColumn(input, 'supersedes_json', errors, 'array')
  if (supersedes !== undefined) stringArray(supersedes, 'supersedes_json', errors)
  const evidence = jsonColumn(input, 'evidence_refs_json', errors, 'array')
  if (evidence !== undefined) {
    if (evidence.some((item) => normalizeEvidenceRef(item) === null)) {
      errors.push('evidence_refs_json entries must be candidate/episode references')
    }
    const summary = evidenceSummary(evidence)
    if (summary.episodeIds.length < 1) errors.push('evidence_refs_json must reference at least one distinct episode')
    if (input.derivation === 'direct' && summary.candidateIds.length < 1) {
      errors.push('direct entries require at least one candidate evidence ref')
    }
    if (input.derivation === 'derived_summary' && summary.episodeIds.length < 2) {
      errors.push('derived_summary requires at least 2 distinct episodes')
    }
  }

  return makeResult(CONTRACT_IDS.MEMORY_ENTRY, errors)
}

/* --------------------------------- C-12 ---------------------------------- */

/**
 * Validate a `sleep_runs` receipt row against C-12.
 *
 * Invariants enforced: status whitelist; run_key/run_id/subject_id/epoch
 * present; JSON columns have the right root types; window_start <= window_end;
 * watermark_after >= watermark_before; loss_fraction in [0,1]; counts >= 0;
 * fallback_used 0/1; terminal statuses carry finished_at, `failed` carries
 * `error`; model attempts are objects with non-negative call accounting;
 * rejected.by_reason values are non-negative integers.
 */
export function validateSleepConsolidationReceipt(input) {
  const errors = []
  if (!isRecord(input)) return makeResult(CONTRACT_IDS.SLEEP_RECEIPT, ['sleep receipt must be an object'])

  requireString(input, 'run_id', errors)
  requireString(input, 'run_key', errors)
  requireString(input, 'subject_id', errors)
  requireInt(input, 'epoch', errors, { min: 1 })
  if (!SLEEP_RECEIPT_STATUSES.includes(input.status)) errors.push(`status must be one of ${SLEEP_RECEIPT_STATUSES.join('|')}`)
  requireInt(input, 'window_start', errors, { nullable: true })
  requireInt(input, 'window_end', errors, { nullable: true })
  if (isInt(input.window_start) && isInt(input.window_end) && input.window_end < input.window_start) {
    errors.push('window_end must be >= window_start')
  }
  jsonColumn(input, 'cursor_json', errors, 'object')
  requireInt(input, 'watermark_before', errors, { nullable: true })
  requireInt(input, 'watermark_after', errors, { nullable: true })
  if (isInt(input.watermark_before) && isInt(input.watermark_after) && input.watermark_after < input.watermark_before) {
    errors.push('watermark_after must be >= watermark_before')
  }
  for (const key of ['old_ids_json', 'new_ids_json']) {
    const list = jsonColumn(input, key, errors, 'array')
    if (list !== undefined) stringArray(list, key, errors, { unique: true })
  }
  const attempts = jsonColumn(input, 'model_attempts_json', errors, 'array')
  if (attempts !== undefined) {
    attempts.forEach((attempt, index) => {
      if (!isRecord(attempt)) { errors.push(`model_attempts_json[${index}] must be an object`); return }
      if (attempt.calls !== undefined && (!isInt(attempt.calls) || attempt.calls < 0)) errors.push(`model_attempts_json[${index}].calls must be a non-negative integer`)
    })
  }
  const conflicts = jsonColumn(input, 'conflicts_json', errors, 'array')
  if (conflicts !== undefined) {
    conflicts.forEach((item, index) => {
      if (!isRecord(item) || !isNonEmptyString(item.id)) errors.push(`conflicts_json[${index}] must be an object with id`)
    })
  }
  for (const key of ['phases_json', 'input_json', 'gates_json', 'decisions_json', 'rejected_json', 'budget_json']) {
    jsonColumn(input, key, errors, 'object')
  }
  const proposed = jsonColumn(input, 'proposed_merges_json', errors, 'array', { optional: true })
  if (proposed !== undefined) {
    proposed.forEach((item, index) => {
      if (!isRecord(item)) errors.push(`proposed_merges_json[${index}] must be an object`)
    })
  }
  const rejected = jsonColumn(input, 'rejected_json', errors, 'object')
  if (rejected !== undefined && rejected.by_reason !== undefined) {
    if (!isRecord(rejected.by_reason)) errors.push('rejected_json.by_reason must be an object of counts')
    else {
      for (const [reason, count] of Object.entries(rejected.by_reason)) {
        if (!isInt(count) || count < 0) errors.push(`rejected_json.by_reason.${reason} must be a non-negative integer`)
      }
    }
  }
  if (input.preimage_id !== null && input.preimage_id !== undefined && !isNonEmptyString(input.preimage_id)) {
    errors.push('preimage_id must be a non-empty string or null')
  }
  requireInt(input, 'before_count', errors, { min: 0, nullable: true })
  requireInt(input, 'after_count', errors, { min: 0, nullable: true })
  if (input.loss_fraction !== null && input.loss_fraction !== undefined && !isUnitInterval(input.loss_fraction)) {
    errors.push('loss_fraction must be a finite number in [0,1]')
  }
  if (input.fallback_used !== 0 && input.fallback_used !== 1) errors.push('fallback_used must be 0 or 1')
  requireInt(input, 'lease_epoch', errors, { min: 0, nullable: true })
  requireInt(input, 'started_at', errors, { min: 0 })
  requireInt(input, 'finished_at', errors, { min: 0, nullable: true })
  if (isInt(input.started_at) && isInt(input.finished_at) && input.finished_at < input.started_at) {
    errors.push('finished_at must be >= started_at')
  }
  if (input.error !== null && input.error !== undefined && typeof input.error !== 'string') errors.push('error must be a string or null')
  if (SLEEP_TERMINAL_STATUSES.has(input.status)) {
    if (!isInt(input.finished_at)) errors.push('terminal receipts require finished_at')
    if (input.status === 'failed' && !isNonEmptyString(input.error)) errors.push('failed receipts require error')
  }

  return makeResult(CONTRACT_IDS.SLEEP_RECEIPT, errors)
}

/* --------------------------------- C-13 ---------------------------------- */

/** Validate an `embeddings` row (C-13 record). */
export function validateEmbeddingRecord(input) {
  const errors = []
  if (!isRecord(input)) return makeResult(CONTRACT_IDS.EMBEDDING_RECORD, ['embedding record must be an object'])
  if (!EMBEDDING_OWNER_TYPES.includes(input.owner_type)) errors.push(`owner_type must be one of ${EMBEDDING_OWNER_TYPES.join('|')}`)
  requireString(input, 'owner_id', errors)
  requireString(input, 'model', errors)
  requireInt(input, 'dim', errors, { min: 1 })
  if (isInt(input.dim) && input.dim > 65536) errors.push('dim must be <= 65536')
  if (input.normalize !== 0 && input.normalize !== 1) errors.push('normalize must be 0 or 1')
  if (typeof input.content_hash !== 'string' || !HEX64.test(input.content_hash)) errors.push('content_hash must be a 64-char sha256 hex string')
  requireInt(input, 'created_at', errors, { min: 0 })

  const vector = input.vector
  const bytes = Buffer.isBuffer(vector) ? vector
    : (vector instanceof Uint8Array ? Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength) : null)
  if (!bytes) {
    errors.push('vector must be a BLOB (Buffer or Uint8Array)')
  } else if (!isInt(input.dim) || input.dim < 1) {
    // dim error already recorded
  } else if (bytes.byteLength !== input.dim * 4) {
    errors.push(`vector byte length ${bytes.byteLength} must equal dim*4 (${input.dim * 4})`)
  } else {
    let sum = 0
    let finite = true
    for (let index = 0; index < input.dim; index += 1) {
      const value = bytes.readFloatLE(index * 4)
      if (!Number.isFinite(value)) { finite = false; break }
      sum += value * value
    }
    if (!finite) errors.push('vector contains NaN/Infinity')
    else {
      const norm = Math.sqrt(sum)
      if (norm === 0) errors.push('vector must not be all zeros')
      else if (input.normalize === 1 && Math.abs(norm - 1) > 0.02) errors.push(`vector is not L2-normalized (norm=${norm.toFixed(4)})`)
    }
  }
  return makeResult(CONTRACT_IDS.EMBEDDING_RECORD, errors)
}

/** Validate the `embedding_meta` singleton row (C-13 metadata). */
export function validateEmbeddingMeta(input) {
  const errors = []
  if (!isRecord(input)) return makeResult(CONTRACT_IDS.EMBEDDING_META, ['embedding meta must be an object'])
  if (input.id !== 1) errors.push('embedding_meta.id must be 1 (singleton)')
  requireString(input, 'model_id', errors)
  requireInt(input, 'dim', errors, { min: 1 })
  if (isInt(input.dim) && input.dim > 65536) errors.push('dim must be <= 65536')
  if (!EMBEDDING_METRICS.includes(input.metric)) errors.push(`metric must be one of ${EMBEDDING_METRICS.join('|')}`)
  if (input.normalize !== 0 && input.normalize !== 1) errors.push('normalize must be 0 or 1')
  if (!EMBEDDING_META_STATUSES.includes(input.status)) errors.push(`status must be one of ${EMBEDDING_META_STATUSES.join('|')}`)
  requireInt(input, 'total_rows', errors, { min: 0 })
  requireInt(input, 'embedded_rows', errors, { min: 0 })
  if (isInt(input.total_rows) && isInt(input.embedded_rows) && input.embedded_rows > input.total_rows) {
    errors.push('embedded_rows must be <= total_rows')
  }
  if (input.last_error !== null && input.last_error !== undefined && typeof input.last_error !== 'string') errors.push('last_error must be a string or null')
  requireInt(input, 'updated_at', errors, { min: 0 })
  return makeResult(CONTRACT_IDS.EMBEDDING_META, errors)
}

/**
 * Cross-check a record against the active embedding meta row: a record may
 * only be queried when model/dim/normalize match the meta (no mixing models).
 */
export function validateEmbeddingPair(record, meta) {
  const recordResult = validateEmbeddingRecord(record)
  const metaResult = validateEmbeddingMeta(meta)
  const errors = [...recordResult.errors.map((error) => `record: ${error}`), ...metaResult.errors.map((error) => `meta: ${error}`)]
  if (recordResult.ok && metaResult.ok) {
    if (record.model !== meta.model_id) errors.push(`record model ${record.model} != meta model_id ${meta.model_id}`)
    if (record.dim !== meta.dim) errors.push(`record dim ${record.dim} != meta dim ${meta.dim}`)
    if (record.normalize !== meta.normalize) errors.push(`record normalize ${record.normalize} != meta normalize ${meta.normalize}`)
  } else {
    // fall back to raw comparison when individual validation already failed
    if (isRecord(record) && isRecord(meta)) {
      if (isNonEmptyString(record.model) && isNonEmptyString(meta.model_id) && record.model !== meta.model_id) errors.push(`record model ${record.model} != meta model_id ${meta.model_id}`)
      if (isInt(record.dim) && isInt(meta.dim) && record.dim !== meta.dim) errors.push(`record dim ${record.dim} != meta dim ${meta.dim}`)
    }
  }
  return makeResult('C-13.pair', errors)
}

/* --------------------------------- C-14 ---------------------------------- */

/** sha256 hex over the exact stored `snapshot_json` string. */
export function preimageSha256(snapshotJson) {
  const text = typeof snapshotJson === 'string' ? snapshotJson : JSON.stringify(snapshotJson ?? null)
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Validate a `sleep_preimages` row against C-14.
 *
 * Invariants enforced: old_ids/new_ids are duplicate-free string arrays;
 * versions_json maps every old id to an integer version (rollback conflict
 * check); snapshot_json parses to an array of rows (or {entries:[...]}) whose
 * length equals entry_count and covers every old id; sha256 equals
 * sha256(snapshot_json); expires_at >= created_at.
 */
export function validateSleepPreimage(input) {
  const errors = []
  if (!isRecord(input)) return makeResult(CONTRACT_IDS.SLEEP_PREIMAGE, ['sleep preimage must be an object'])
  requireString(input, 'id', errors)
  requireString(input, 'subject_id', errors)
  if (input.run_id !== null && input.run_id !== undefined && !isNonEmptyString(input.run_id)) errors.push('run_id must be a non-empty string or null')
  requireString(input, 'scope', errors)

  const oldIds = jsonColumn(input, 'old_ids_json', errors, 'array')
  const newIds = jsonColumn(input, 'new_ids_json', errors, 'array')
  const validOld = oldIds !== undefined ? stringArray(oldIds, 'old_ids_json', errors, { unique: true }) : []
  if (newIds !== undefined) stringArray(newIds, 'new_ids_json', errors, { unique: true })

  const versions = jsonColumn(input, 'versions_json', errors, 'object')
  if (versions !== undefined) {
    for (const [id, version] of Object.entries(versions)) {
      if (!isInt(version) || version < 1) errors.push(`versions_json.${id} must be a positive integer`)
    }
    for (const id of validOld) {
      if (!Object.hasOwn(versions, id)) errors.push(`versions_json is missing old id ${id}`)
    }
  }
  jsonColumn(input, 'watermark_json', errors, 'object')
  jsonColumn(input, 'cursor_json', errors, 'object')

  if (typeof input.snapshot_json !== 'string' || input.snapshot_json.length === 0) {
    errors.push('snapshot_json must be a JSON string')
  } else {
    let snapshot
    try { snapshot = JSON.parse(input.snapshot_json) } catch { errors.push('snapshot_json is not valid JSON') }
    if (snapshot !== undefined) {
      const rows = Array.isArray(snapshot) ? snapshot : (isRecord(snapshot) && Array.isArray(snapshot.entries) ? snapshot.entries : null)
      if (!rows) errors.push('snapshot_json must be an array of rows or {entries:[...]}')
      else {
        if (!isInt(input.entry_count) || input.entry_count !== rows.length) {
          errors.push(`entry_count (${input.entry_count}) must equal snapshot row count (${rows.length})`)
        }
        if (rows.some((row) => !isRecord(row))) errors.push('snapshot_json rows must be objects')
        const rowIds = new Set(rows.map((row) => (isRecord(row) ? row.id : null)).filter(isNonEmptyString))
        const missing = validOld.filter((id) => !rowIds.has(id))
        if (missing.length > 0) errors.push(`snapshot_json is missing old ids: ${missing.slice(0, 3).join(', ')}`)
      }
    }
    if (typeof input.sha256 !== 'string' || !SHA256.test(input.sha256)) {
      errors.push('sha256 must be a 64-char sha256 hex string')
    } else if (input.sha256.toLowerCase() !== preimageSha256(input.snapshot_json)) {
      errors.push('sha256 does not match snapshot_json')
    }
  }
  requireInt(input, 'entry_count', errors, { min: 0 })
  requireInt(input, 'created_at', errors, { min: 0 })
  requireInt(input, 'expires_at', errors, { min: 0, nullable: true })
  if (isInt(input.created_at) && isInt(input.expires_at) && input.expires_at < input.created_at) {
    errors.push('expires_at must be >= created_at')
  }
  return makeResult(CONTRACT_IDS.SLEEP_PREIMAGE, errors)
}

/* --------------------------------- C-15 ---------------------------------- */

function checkStageArray(input, stage, errors) {
  if (input[stage] === undefined) return
  if (!Array.isArray(input[stage])) { errors.push(`${stage} must be an array`); return }
  input[stage].forEach((entry, index) => {
    if (!isRecord(entry) || !isNonEmptyString(entry.id)) errors.push(`${stage}[${index}] must be an object with id`)
  })
}

/**
 * Validate a RecallTrace v3 object against C-15 (additive v2 trace).
 *
 * Required v3 fields: `traceVersion === 3`, `routes{fts,vector,exact}`,
 * `hits{fts[],vector[]}`, `scores{relNorm,recency,importance,trust,hybridScore,
 * hybridVersion}`, `source_kind`, `degrade`, `gate{thresholds,reasons,relevance}`,
 * `impression{tier,label}`, `turn_key`; stage arrays (selected/injected/...)
 * are checked when present. Any string longer than 500 chars is rejected:
 * traces never copy raw memory content.
 */
export function validateRecallTraceV3(input) {
  const errors = []
  if (!isRecord(input)) return makeResult(CONTRACT_IDS.RECALL_TRACE_V3, ['recall trace v3 must be an object'])
  if (input.traceVersion !== 3) errors.push(`traceVersion must be 3 (got ${input.traceVersion})`)

  if (!isRecord(input.routes)) errors.push('routes must be an object {fts,vector,exact}')
  else {
    for (const key of ['fts', 'vector', 'exact']) {
      if (!(key in input.routes)) { errors.push(`routes.${key} is required`); continue }
      const value = input.routes[key]
      const ok = typeof value === 'boolean' || (isInt(value) && value >= 0) || Array.isArray(value)
      if (!ok) errors.push(`routes.${key} must be a boolean, non-negative integer, or array`)
    }
  }

  if (!isRecord(input.hits)) errors.push('hits must be an object {fts[],vector[]}')
  else {
    for (const key of ['fts', 'vector']) {
      if (!Array.isArray(input.hits[key])) errors.push(`hits.${key} must be an array`)
      else if (input.hits[key].some((item) => !(isNonEmptyString(item) || (isRecord(item) && isNonEmptyString(item.id))))) {
        errors.push(`hits.${key} entries must be non-empty strings or { id } objects`)
      }
    }
    if (input.hits.exact !== undefined && !Array.isArray(input.hits.exact)) errors.push('hits.exact must be an array')
  }

  if (!isRecord(input.scores)) errors.push('scores must be an object')
  else {
    for (const key of ['relNorm', 'recency', 'importance', 'trust']) {
      if (!(key in input.scores)) errors.push(`scores.${key} is required`)
      else if (!isUnitInterval(input.scores[key])) errors.push(`scores.${key} must be in [0,1]`)
    }
    if (!('hybridScore' in input.scores)) errors.push('scores.hybridScore is required')
    else if (!isUnitInterval(input.scores.hybridScore)) errors.push('scores.hybridScore must be in [0,1]')
    if (typeof input.scores.hybridVersion !== 'string' || !HYBRID_VERSION_PATTERN.test(input.scores.hybridVersion)) {
      errors.push('scores.hybridVersion must match hybrid-vN')
    }
  }

  if (input.source_kind !== null && input.source_kind !== undefined && !TRACE_V3_SOURCE_KINDS.includes(input.source_kind)) {
    errors.push(`source_kind must be one of ${TRACE_V3_SOURCE_KINDS.join('|')} or null`)
  }
  if (input.degrade !== null && input.degrade !== undefined && !TRACE_V3_DEGRADES.includes(input.degrade)) {
    errors.push(`degrade must be one of ${TRACE_V3_DEGRADES.join('|')} or null`)
  }

  if (!isRecord(input.gate)) errors.push('gate must be an object {thresholds,reasons,relevance}')
  else {
    if (input.gate.thresholds !== undefined && !isRecord(input.gate.thresholds)) errors.push('gate.thresholds must be an object')
    if (input.gate.reasons !== undefined && !Array.isArray(input.gate.reasons) && !isRecord(input.gate.reasons)) {
      errors.push('gate.reasons must be an array or object')
    }
    if (input.gate.relevance !== undefined && input.gate.relevance !== null && !isUnitInterval(input.gate.relevance)) {
      errors.push('gate.relevance must be in [0,1] or null')
    }
  }

  if (!isRecord(input.impression)) errors.push('impression must be an object {tier,label}')
  else {
    if (!IMPRESSION_TIERS.includes(input.impression.tier)) errors.push(`impression.tier must be one of ${IMPRESSION_TIERS.join('|')}`)
    if (!isNonEmptyString(input.impression.label)) errors.push('impression.label must be a non-empty string')
  }
  if (!isNonEmptyString(input.turn_key)) errors.push('turn_key must be a non-empty string')

  for (const stage of ['checked', 'selected', 'suppressed', 'injected', 'referenced', 'used']) checkStageArray(input, stage, errors)

  const longStringPath = findPath(input, (value) => value.length > MAX_TRACE_STRING_LENGTH)
  if (longStringPath) errors.push(`trace must not embed raw content (string longer than ${MAX_TRACE_STRING_LENGTH} chars at ${longStringPath})`)

  return makeResult(CONTRACT_IDS.RECALL_TRACE_V3, errors)
}

/* ------------------------------- registry -------------------------------- */

export const CONTRACTS = Object.freeze({
  'C-11': validateMemoryEntry,
  'C-12': validateSleepConsolidationReceipt,
  'C-13.record': validateEmbeddingRecord,
  'C-13.meta': validateEmbeddingMeta,
  'C-13.pair': validateEmbeddingPair,
  'C-14': validateSleepPreimage,
  'C-15': validateRecallTraceV3,
})

export class ContractViolationError extends Error {
  constructor(contract, errors) {
    super(`${contract} contract violation: ${errors.join('; ')}`)
    this.name = 'ContractViolationError'
    this.code = 'CONTRACT_VIOLATION'
    this.contract = contract
    this.errors = errors
  }
}

/** Run one validator (e.g. `assertContract('C-11', row)`) or throw. */
export function assertContract(contract, input) {
  const validate = CONTRACTS[contract]
  if (typeof validate !== 'function') throw new Error(`unknown contract: ${contract}`)
  const result = validate(input)
  if (!result.ok) throw new ContractViolationError(contract, result.errors)
  return input
}
