/**
 * Recall trace v2: complete, auditable record of one automatic recall pass.
 *
 * Contract (实现文档 §4/§5.1, P0 C-10, FR-05/FR-17, NFR-11):
 *  - Every pass records the cue, the C-10 source envelope, epoch/session/turn,
 *    the six stages (`checked` -> `selected` -> `suppressed` -> `injected` ->
 *    `referenced` -> `used`), budget + latency, and why anything was ignored.
 *  - A trace stores ids, refs, hashes, a bounded cue summary (<=200 chars) and
 *    short bounded notes only. It never copies full memory/message content, so
 *    deleting or cleaning `recall_traces` (FR-10) does not need to know the
 *    memory language.
 *  - `local_only` is never injected; a missing/unknown envelope fails closed
 *    (`missing_envelope`); untrusted external content stays data-only and is not
 *    injected unless a caller explicitly opts in (`allowUntrusted: true`).
 *  - Pure builders/recorders return new objects and never mutate their input.
 *  - The store adapter (`createRecallTraceStore`) persists full traces into
 *    `recall_traces` while keeping the legacy columns populated for existing
 *    readers. Because this module may not edit `index.mjs`, it lazily adds the
 *    additive columns (`subject_id`, `epoch`, `trace_json`, `updated_at`) to
 *    the existing table; all legacy INSERTs keep working (new columns are
 *    nullable). If the store has no SQLite handle it falls back to the legacy
 *    `store.addRecallTrace`.
 */
import { createHash } from 'node:crypto'

export const TRACE_VERSION = 5
/** v3/v4 rows stay readable; v3/v4/v5 pass validation. */
export const TRACE_COMPATIBLE_VERSIONS = Object.freeze([3, 4, 5])
/** v5 (C-21/C-15): context activation metadata — additive, never raw text. */
export const CONTEXT_TRACE_VERSION = 'context-v1'
export const CONTEXT_TRACE_REASONS = Object.freeze(['disabled', 'no_query', 'no_tags', 'store_unavailable', 'deadline'])
export const CONTEXT_TRACE_DIMS = Object.freeze(['topic', 'entity', 'scene', 'state', 'time_band'])
export const CONTEXT_TRACE_STATES = Object.freeze(['warmth', 'frustration', 'worry', 'relief', 'uncertain'])
export const CONTEXT_TRACE_BANDS = Object.freeze(['morning', 'forenoon', 'afternoon', 'evening', 'late'])
/** Old v3/v4 rows have no `context`; the UI shows this label. */
export const CONTEXT_MISSING_LABEL = '未记录'
export const USAGE_SIGNAL_METHODS = Object.freeze(['reply_overlap'])
export const USAGE_SIGNAL_MAX_TOKENS = 5
export const USAGE_SIGNAL_MAX_TOKEN_CHARS = 24
export const STAGES = Object.freeze(['checked', 'selected', 'suppressed', 'injected', 'referenced', 'used'])

/** v3 degrade reasons for the vector route (design FR-22). */
export const DEGRADE_REASONS = Object.freeze([
  'embed_unavailable', 'deadline', 'no_index', 'rebuild_required', 'rebuilding',
])

export const SOURCE_KINDS = Object.freeze(['episode', 'memory_entry'])

export const SUPPRESS_REASONS = Object.freeze({
  DEFERRED_BUDGET: 'deferred_budget',
  LOCAL_ONLY: 'local_only',
  MISSING_ENVELOPE: 'missing_envelope',
  UNKNOWN_SENSITIVITY: 'unknown_sensitivity',
  UNTRUSTED_SOURCE: 'untrusted_source',
  EXPIRED: 'expired',
  SCOPE_MISMATCH: 'scope_mismatch',
  ORIGIN_NOT_ALLOWED: 'origin_not_allowed',
  TOMBSTONED: 'tombstoned',
  REVOKED: 'revoked',
  DUPLICATE: 'duplicate',
  LOW_SCORE: 'low_score',
  COOLDOWN: 'cooldown',
  USER_REJECTED: 'user_rejected',
  IRRELEVANT: 'irrelevant',
  CONFLICT: 'conflict',
  NOT_INJECTED: 'not_injected',
  UNSPECIFIED: 'unspecified',
})

export const TRUST_LEVELS = Object.freeze(['trusted_user', 'derived', 'untrusted'])
export const ORIGIN_TYPES = Object.freeze([
  'user_direct', 'agent_derived', 'model_inference', 'external_untrusted', 'third_party_sensitive', 'system',
])
export const SENSITIVITY_LEVELS = Object.freeze(['normal', 'sensitive', 'local_only'])

/** Additive columns appended to the existing `recall_traces` table. */
export const EXTENDED_COLUMNS = Object.freeze([
  ['subject_id', 'TEXT'],
  ['epoch', 'INTEGER'],
  ['trace_json', 'TEXT'],
  ['updated_at', 'INTEGER'],
])

const MAX_ID = 200
const MAX_REASON = 120
const MAX_DETAIL = 240
const MAX_SUMMARY = 200
const MAX_NOTE = 240

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function asArray(value) {
  if (value === null || value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

function parseJson(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return null }
}

function clip(value, max = MAX_ID) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text) return null
  return text.length > max ? text.slice(0, max) : text
}

function unique(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined && value !== ''))]
}

function toCount(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.floor(n)
}

function toMs(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'string' && value.trim() !== '' && !Number.isFinite(Number(value))) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return toCount(value)
}

function normalizeEpoch(value) {
  const n = toCount(value)
  return n !== null && n >= 1 ? n : null
}

function boundDetail(value) {
  if (value === null || value === undefined) return null
  const text = typeof value === 'string' ? value : (() => { try { return JSON.stringify(value) } catch { return String(value) } })()
  return clip(text, MAX_DETAIL)
}

function dedupeStrings(values, max = 50) {
  return unique(asArray(values)
    .map((value) => (typeof value === 'string' || typeof value === 'number'
      ? clip(value, 120)
      : clip(value?.text ?? value?.name ?? value?.label ?? value?.id ?? '', 120)))
    .filter(Boolean))
    .slice(0, max)
}

// ---------------------------------------------------------------------------
// cue normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a recall cue into a bounded summary + terms + typed cue atoms.
 * Accepts a string, a list of strings, or an object with any of
 * `summary/text/query/message/cue/terms/cues/entities/times/relations/unresolved`.
 * The raw message is never kept; `hash` lets audit match the same cue without
 * storing its text.
 */
export function normalizeCue(input) {
  let summary = null
  let terms = []
  let entities = []
  let times = []
  let relations = []
  let unresolved = []

  if (typeof input === 'string' || typeof input === 'number') {
    summary = clip(input, MAX_SUMMARY)
    terms = summary ? [summary] : []
  } else if (Array.isArray(input)) {
    terms = dedupeStrings(input, 50)
    summary = clip(terms.join(' / '), MAX_SUMMARY)
  } else if (input && typeof input === 'object') {
    summary = clip(input.summary ?? input.text ?? input.query ?? input.message ?? input.cue ?? '', MAX_SUMMARY)
    terms = dedupeStrings(input.terms ?? input.cues ?? input.keywords, 50)
    entities = dedupeStrings(input.entities ?? input.people ?? input.persons, 50)
    times = dedupeStrings(input.times ?? input.time, 50)
    relations = dedupeStrings(input.relations, 50)
    unresolved = dedupeStrings(input.unresolved ?? input.unfinished ?? input.openDecisions, 50)
    if (!summary && terms.length) summary = clip(terms.join(' / '), MAX_SUMMARY)
  }

  if (summary && terms.length === 0) terms = [summary]
  const hash = createHash('sha256')
    .update(JSON.stringify({ summary, terms, entities, times, relations, unresolved }))
    .digest('hex')

  return { summary, terms, entities, times, relations, unresolved, hash }
}

// ---------------------------------------------------------------------------
// C-10 source envelope normalization + injection eligibility
// ---------------------------------------------------------------------------

function mapTrust(raw) {
  switch (String(raw ?? '').trim().toLowerCase()) {
    case 'trusted_user':
    case 'trusted':
    case 'user_direct':
    case 'user':
      return 'trusted_user'
    case 'derived':
    case 'agent_derived':
    case 'agent':
      return 'derived'
    default:
      return 'untrusted'
  }
}

function mapOrigin(raw) {
  switch (String(raw ?? '').trim().toLowerCase()) {
    case 'user_direct':
    case 'user':
    case 'user_message':
    case 'conversation':
      return 'user_direct'
    case 'agent_derived':
    case 'agent':
    case 'derived':
    case 'memory':
    case 'diary':
    case 'reflection':
      return 'agent_derived'
    case 'model_inference':
    case 'model':
    case 'inference':
    case 'llm':
      return 'model_inference'
    case 'third_party_sensitive':
    case 'third_party':
    case 'third-party':
    case 'contact':
      return 'third_party_sensitive'
    case 'system':
    case 'system_rule':
      return 'system'
    default:
      return 'external_untrusted'
  }
}

/**
 * Normalize a C-10 SourceEnvelope from either a C-10 object or a
 * `source_envelopes` row (`source_kind`, `trust`, `scope`, `expires_at`,
 * `meta_json`). Returns null when nothing envelope-like was supplied.
 * Output is whitelisted metadata only (no content/text fields) and is
 * idempotent: normalizing a normalized envelope yields the same values.
 */
export function normalizeEnvelope(input) {
  if (!input || typeof input !== 'object') return null
  const meta = parseJson(input.meta_json ?? input.meta) ?? {}
  const trustRaw = input.trust_level ?? input.trust ?? meta.trust_level ?? meta.trust ?? null
  const marked = typeof input.marked === 'boolean'
    ? input.marked
    : Boolean(input.envelope_hash || input.trust_level || input.trust || input.source_kind || input.sensitivity || input.origin_type)
  const trustKnown = trustRaw !== null && trustRaw !== undefined && String(trustRaw).trim() !== ''
  const sensitivityRaw = String(input.sensitivity ?? meta.sensitivity ?? '').trim().toLowerCase()
  const sensitivity = SENSITIVITY_LEVELS.includes(sensitivityRaw) ? sensitivityRaw : 'unknown'
  const scope = clip(input.scope ?? meta.scope ?? 'local', 120)
  const sourceId = clip(
    input.source_id ?? input.sourceId ?? (input.source_kind || input.sourceKind ? input.id : null) ?? meta.source_id,
    MAX_ID,
  )
  const expiresAt = toMs(input.expires_at ?? input.expiresAt ?? meta.expires_at ?? meta.expiresAt)

  return {
    marked,
    trustKnown,
    origin_type: mapOrigin(input.origin_type ?? input.source_kind ?? input.sourceKind ?? meta.origin_type ?? meta.source_kind),
    trust_level: mapTrust(trustRaw),
    sensitivity,
    scope,
    relationship_scope: clip(input.relationship_scope ?? meta.relationship_scope, 120),
    content_ref: clip(input.content_ref ?? meta.content_ref, MAX_ID),
    content_hash: clip(input.content_hash ?? meta.content_hash ?? input.hash, 128),
    captured_at: toMs(input.captured_at ?? meta.captured_at),
    expires_at: expiresAt,
    derived_from: dedupeStrings(input.derived_from ?? meta.derived_from, 50),
    conflict_ref: clip(input.conflict_ref ?? meta.conflict_ref, MAX_ID),
    envelope_hash: clip(input.envelope_hash ?? meta.envelope_hash, 128),
    source_id: sourceId,
    data_only: true,
    valid: marked && trustKnown && sensitivity !== 'unknown' && scope !== null,
  }
}

/**
 * Pure eligibility check for injecting one item into the working space.
 * Order matters: local_only is checked before anything else, then unknown
 * sensitivity, expiry, scope, and trust. Unknown/missing envelopes fail closed.
 *
 * @returns {{eligible: boolean, reason: string|null}}
 */
export function checkInjectionEligibility(envelopeInput, options = {}) {
  const now = toMs(options.now) ?? Date.now()
  const allowedScopes = Array.isArray(options.allowedScopes) ? options.allowedScopes : null
  const allowedOriginTypes = Array.isArray(options.allowedOriginTypes) ? options.allowedOriginTypes : null
  const allowUntrusted = options.allowUntrusted === true
  const env = normalizeEnvelope(envelopeInput)

  if (!env || !env.marked || !env.trustKnown) return { eligible: false, reason: SUPPRESS_REASONS.MISSING_ENVELOPE }
  if (env.sensitivity === 'local_only') return { eligible: false, reason: SUPPRESS_REASONS.LOCAL_ONLY }
  if (env.sensitivity === 'unknown') return { eligible: false, reason: SUPPRESS_REASONS.UNKNOWN_SENSITIVITY }
  if (env.expires_at !== null && env.expires_at <= now) return { eligible: false, reason: SUPPRESS_REASONS.EXPIRED }
  if (allowedScopes && allowedScopes.length > 0 && !allowedScopes.includes(env.scope)) {
    return { eligible: false, reason: SUPPRESS_REASONS.SCOPE_MISMATCH }
  }
  if (allowedOriginTypes && allowedOriginTypes.length > 0 && !allowedOriginTypes.includes(env.origin_type)) {
    return { eligible: false, reason: SUPPRESS_REASONS.ORIGIN_NOT_ALLOWED }
  }
  if (env.trust_level === 'untrusted' && !allowUntrusted) {
    return { eligible: false, reason: SUPPRESS_REASONS.UNTRUSTED_SOURCE }
  }
  return { eligible: true, reason: null }
}

// ---------------------------------------------------------------------------
// budget / timings / entries
// ---------------------------------------------------------------------------

/**
 * Normalize a recall budget. A bare number keeps the legacy meaning used by
 * `core.recall` (maximum items). Usage counters are derived from the injected
 * stage by `refreshTrace`, never trusted from caller input.
 */
export function normalizeBudget(input) {
  let maxItems = null
  let maxTokens = null
  let maxChars = null
  if (input !== null && input !== undefined) {
    if (typeof input === 'number' || typeof input === 'string') {
      maxItems = toCount(input)
    } else if (typeof input === 'object') {
      maxItems = toCount(input.maxItems ?? input.items ?? (typeof input.budget === 'number' ? input.budget : null))
      maxTokens = toCount(input.maxTokens ?? input.tokens)
      maxChars = toCount(input.maxChars ?? input.chars)
    }
  }
  return {
    maxItems, maxTokens, maxChars,
    usedItems: 0, usedTokens: 0, usedChars: 0,
    remainingItems: maxItems, remainingTokens: maxTokens, remainingChars: maxChars,
    exceeded: false,
  }
}

function normalizeTimings(input, createdAt) {
  const source = input && typeof input === 'object' ? input : {}
  const startedAt = toMs(source.startedAt) ?? createdAt
  const finishedAt = toMs(source.finishedAt)
  const totalMs = toCount(source.totalMs) ?? (finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null)
  return {
    startedAt,
    finishedAt,
    totalMs,
    retrievalMs: toCount(source.retrievalMs),
    gateMs: toCount(source.gateMs),
    renderMs: toCount(source.renderMs),
  }
}

function clamp01Number(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return n < 0 ? 0 : n > 1 ? 1 : n
}

/**
 * v3 route presence `{fts, vector, exact}`. Missing input yields all-false so
 * a v2 trace upgraded on read is still a valid v3 trace.
 */
export function normalizeTraceRoutes(input) {
  const truthy = (value) => value === true || (typeof value === 'number' && value > 0) || value === 'true' || value === '1'
  if (!input || typeof input !== 'object') return { fts: false, vector: false, exact: false }
  return {
    fts: truthy(input.fts),
    vector: truthy(input.vector ?? input.vec),
    exact: truthy(input.exact),
  }
}

function normalizeTraceDegrade(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text || text === 'none' || text === 'ok') return null
  return DEGRADE_REASONS.includes(text) ? text : null
}

function normalizeTraceIdList(value, max = 200) {
  return unique(asArray(value)
    .map((item) => clip(typeof item === 'string' ? item : item?.id, MAX_ID))
    .filter(Boolean))
    .slice(0, max)
}

/** v3 `hits: {fts:[], vector:[]}` — ids only, never content. */
export function normalizeTraceHits(input) {
  if (!input || typeof input !== 'object') return { fts: [], vector: [] }
  return {
    fts: normalizeTraceIdList(input.fts),
    vector: normalizeTraceIdList(input.vector ?? input.vec),
  }
}

function normalizeTraceScores(input) {
  if (!input || typeof input !== 'object') return null
  const out = {}
  for (const key of ['relNorm', 'recency', 'importance', 'trust', 'hybridScore']) {
    const n = clamp01Number(input[key])
    if (n !== null) out[key] = n
  }
  const version = clip(input.hybridVersion ?? input.hybrid_version, 60)
  if (version) out.hybridVersion = version
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Normalize the v5 `context.dims[]` list (only match>0; ≤5; each value in
 * [0,1]). Raw text never enters here — only dim names and numbers.
 */
export function normalizeTraceContextDims(input) {
  const out = []
  for (const item of asArray(input)) {
    if (!item || typeof item !== 'object') continue
    const dim = clip(item.dim, 20)
    if (!CONTEXT_TRACE_DIMS.includes(dim)) continue
    const match = clamp01Number(item.match)
    const weight = clamp01Number(item.weight)
    const contribution = clamp01Number(item.contribution)
    if (match === null || weight === null || contribution === null) continue
    if (out.some((existing) => existing.dim === dim)) continue
    out.push({ dim, match, weight, contribution })
    if (out.length >= 5) break
  }
  return out
}

/**
 * Normalize the v5 top-level `context` block. Returns `null` when the trace
 * has no context record (v3/v4 rows, or context off in an old writer).
 */
export function normalizeTraceContext(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const applied = input.applied === true
  let reason = null
  if (input.reason !== null && input.reason !== undefined && input.reason !== '') {
    const raw = clip(input.reason, 40)
    reason = CONTEXT_TRACE_REASONS.includes(raw) ? raw : null
  }
  const dims = normalizeTraceContextDims(input.dims)
  const summed = dims.reduce((sum, item) => sum + item.contribution, 0)
  let score = clamp01Number(input.score)
  if (score === null) score = summed
  const q = input.query && typeof input.query === 'object' ? input.query : {}
  const values = (raw) => asArray(raw)
    .map((item) => clip(item, 40))
    .filter((item) => item && item.length > 0)
    .slice(0, 8)
  const stateRaw = q.state
  let state = null
  if (Array.isArray(stateRaw)) {
    const values = [...new Set(stateRaw.map((item) => clip(item, 40)).filter((item) => CONTEXT_TRACE_STATES.includes(item)))].slice(0, 3)
    state = values.length > 0 ? values : null
  } else if (typeof stateRaw === 'string' && CONTEXT_TRACE_STATES.includes(stateRaw)) {
    state = [stateRaw]
  }
  const band = clip(q.time_band, 20)
  const scene = clip(q.scene, 40)
  const query = {
    topic: values(q.topic),
    entity: values(q.entity),
    scene: scene && scene.length > 0 ? scene : null,
    state,
    time_band: band && CONTEXT_TRACE_BANDS.includes(band) ? band : null,
  }
  return {
    version: CONTEXT_TRACE_VERSION,
    applied,
    reason: applied ? null : reason,
    score: Math.max(0, Math.min(1, score)),
    query,
    dims,
  }
}

/** Normalize one stage entry, whitelisting metadata and dropping raw text. */
export function normalizeEntry(entry, stage = 'checked') {
  if (typeof entry === 'string' || typeof entry === 'number') entry = { id: entry }
  if (!entry || typeof entry !== 'object') return null
  const id = clip(entry.id ?? entry.candidateId ?? entry.episodeId, MAX_ID)
  if (!id) return null

  const entryStage = STAGES.includes(stage) ? stage : 'checked'
  const out = { id }
  if (entryStage === 'suppressed') {
    out.reason = clip(entry.reason ?? entry.suppression_reason, MAX_REASON) ?? SUPPRESS_REASONS.UNSPECIFIED
  } else if (entry.reason !== undefined && entry.reason !== null) {
    out.reason = clip(entry.reason, MAX_REASON) ?? undefined
    if (out.reason === undefined) delete out.reason
  }
  const detail = boundDetail(entry.detail)
  if (detail) out.detail = detail
  const score = Number(entry.score)
  if (Number.isFinite(score)) out.score = score
  const tokens = toCount(entry.tokens)
  if (tokens !== null) out.tokens = tokens
  // v2.57.0: 注入字数（给每会话总量预算用；只记数字不记正文）。
  const chars = toCount(entry.chars)
  if (chars !== null) out.chars = chars
  const position = toCount(entry.position ?? entry.rank)
  if (position !== null) out.position = position

  // v3 candidate-level scoring metadata (C-15 / FR-22 hybrid-v1).
  for (const key of ['relNorm', 'semanticScore', 'lexicalScore', 'hybridScore', 'recency', 'importance']) {
    const value = clamp01Number(entry[key])
    if (value !== null) out[key] = value
  }
  if (typeof entry.exact === 'boolean') out.exact = entry.exact
  // B4 (v0.8 audit): the detail card needs the correction flag, gate flags
  // and the tier the gate assigned, not a recomputation from scratch.
  if (entry.corrected === true) out.corrected = true
  if (Array.isArray(entry.flags)) {
    const flags = entry.flags.filter((flag) => typeof flag === 'string' && flag.length > 0)
      .slice(0, 16).map((flag) => clip(flag, 40)).filter(Boolean)
    if (flags.length > 0) out.flags = flags
  }
  const entryTier = clip(entry.impression?.tier ?? entry.tier, 20)
  if (entryTier && TRACE_IMPRESSION_TIERS.includes(entryTier)) out.tier = entryTier
  // v2.53.0: 回忆场景/时间抬头（只记标签/时间，不记正文）。
  const entryScene = clip(entry.scene, 60)
  if (entryScene) out.scene = entryScene
  if (entry.time_ref && typeof entry.time_ref === 'object') {
    const timeRef = {}
    const relative = clip(entry.time_ref.relative, 40)
    if (relative) timeRef.relative = relative
    const date = clip(entry.time_ref.date, 20)
    if (date) timeRef.date = date
    const band = clip(entry.time_ref.band, 20)
    if (band) timeRef.band = band
    if (Object.keys(timeRef).length > 0) out.time_ref = timeRef
  }
  if (typeof entry.trust === 'string') out.trust = clip(entry.trust, 40)
  const sourceKind = clip(entry.source_kind ?? entry.sourceKind, 40)
  if (sourceKind) out.source_kind = sourceKind
  const hybridVersion = clip(entry.hybridVersion ?? entry.hybrid_version, 60)
  if (hybridVersion) out.hybridVersion = hybridVersion
  // v5 (C-21): per-candidate context score, contributing dims and original /
  // new ranks (numbers + dim names only; never raw text).
  const contextScore = clamp01Number(entry.contextScore)
  if (contextScore !== null) out.contextScore = contextScore
  // `dims` is recorded for EVERY candidate when a context array was given
  // (an empty array means "no matching dim", not "unrecorded").
  const contextDims = normalizeTraceContextDims(entry.dims)
  if (Array.isArray(entry.dims)) out.dims = contextDims
  const originalRank = toCount(entry.originalRank)
  if (originalRank !== null && originalRank > 0) out.originalRank = originalRank
  const newRank = toCount(entry.newRank)
  if (newRank !== null && newRank > 0) out.newRank = newRank
  if (entry.routes && typeof entry.routes === 'object') {
    out.routes = { fts: entry.routes.fts === true, vector: entry.routes.vector === true }
  }

  const envelope = normalizeEnvelope(entry.sourceEnvelope ?? entry.envelope)
  if (envelope) out.sourceEnvelope = envelope

  for (const [key, max] of [
    ['sourceId', MAX_ID], ['sourceRef', MAX_ID], ['evidenceRef', MAX_ID], ['note', MAX_NOTE],
    ['actionRef', MAX_ID], ['idempotencyKey', MAX_ID], ['outcome', MAX_REASON],
  ]) {
    const value = clip(entry[key], max)
    if (value) out[key] = value
  }
  return out
}

function entrySummary(entry) {
  const summary = { id: entry.id }
  if (entry.sourceEnvelope) summary.sourceEnvelope = entry.sourceEnvelope
  if (entry.tokens !== undefined) summary.tokens = entry.tokens
  if (entry.score !== undefined) summary.score = entry.score
  return summary
}

function upsertEntry(list, entry) {
  const index = list.findIndex((item) => item.id === entry.id)
  if (index === -1) {
    list.push(entry)
    return
  }
  list[index] = { ...list[index], ...entry }
}

function pushRejection(list, rejection) {
  const key = `${rejection.id}:${rejection.stage}:${rejection.reason}`
  const index = list.findIndex((item) => `${item.id}:${item.stage}:${item.reason}` === key)
  if (index === -1) list.push(rejection)
  else list[index] = { ...list[index], ...rejection }
}

function removeFromStage(trace, stage, id) {
  const list = trace[stage]
  if (!Array.isArray(list)) return
  const index = list.findIndex((item) => item?.id === id)
  if (index !== -1) list.splice(index, 1)
}

// ---------------------------------------------------------------------------
// trace construction + stage recording (pure)
// ---------------------------------------------------------------------------

function budgetDenial(trace, entry) {
  const { maxItems, maxTokens } = trace.budget
  if (maxItems !== null && trace.injected.length >= maxItems) return `maxItems=${maxItems}`
  if (maxTokens !== null) {
    const usedTokens = trace.injected.reduce((sum, item) => sum + (item.tokens ?? 0), 0)
    const nextTokens = entry.tokens ?? 0
    if (usedTokens + nextTokens > maxTokens) return `maxTokens=${maxTokens}`
  }
  return null
}

function suppressEntry(trace, entry, reason, detail) {
  upsertEntry(trace.checked, entrySummary(entry))
  removeFromStage(trace, 'selected', entry.id)
  removeFromStage(trace, 'injected', entry.id)
  removeFromStage(trace, 'referenced', entry.id)
  removeFromStage(trace, 'used', entry.id)
  const suppressed = {
    ...entry,
    reason: clip(reason, MAX_REASON) ?? SUPPRESS_REASONS.UNSPECIFIED,
  }
  const finalDetail = boundDetail(detail) ?? entry.detail
  if (finalDetail) suppressed.detail = finalDetail
  delete suppressed.actionRef
  delete suppressed.evidenceRef
  upsertEntry(trace.suppressed, suppressed)
}

function applyStage(trace, stage, entries, options) {
  for (const raw of asArray(entries)) {
    const entry = normalizeEntry(raw, stage)
    if (!entry) continue

    if (stage === 'checked') {
      upsertEntry(trace.checked, entry)
      continue
    }

    if (stage === 'selected') {
      upsertEntry(trace.checked, entrySummary(entry))
      removeFromStage(trace, 'suppressed', entry.id)
      upsertEntry(trace.selected, entry)
      continue
    }

    if (stage === 'suppressed') {
      upsertEntry(trace.checked, entrySummary(entry))
      removeFromStage(trace, 'selected', entry.id)
      removeFromStage(trace, 'injected', entry.id)
      removeFromStage(trace, 'referenced', entry.id)
      removeFromStage(trace, 'used', entry.id)
      upsertEntry(trace.suppressed, entry)
      continue
    }

    if (stage === 'injected') {
      if (options.enforcePolicy) {
        const eligibility = checkInjectionEligibility(entry.sourceEnvelope, {
          now: options.now ?? trace.createdAt,
          allowedScopes: options.allowedScopes,
          allowedOriginTypes: options.allowedOriginTypes,
          allowUntrusted: options.allowUntrusted,
        })
        if (!eligibility.eligible) {
          suppressEntry(trace, entry, eligibility.reason, null)
          continue
        }
      }
      if (options.enforceBudget) {
        const denial = budgetDenial(trace, entry)
        if (denial) {
          suppressEntry(trace, entry, SUPPRESS_REASONS.DEFERRED_BUDGET, denial)
          continue
        }
      }
      upsertEntry(trace.checked, entrySummary(entry))
      upsertEntry(trace.selected, entrySummary(entry))
      removeFromStage(trace, 'suppressed', entry.id)
      upsertEntry(trace.injected, entry)
      continue
    }

    if (stage === 'referenced' || stage === 'used') {
      if (!trace.injected.some((item) => item.id === entry.id)) {
        pushRejection(trace.rejections, {
          id: entry.id,
          stage,
          reason: SUPPRESS_REASONS.NOT_INJECTED,
          ...(entry.detail ? { detail: entry.detail } : {}),
        })
        continue
      }
      upsertEntry(trace[stage], entry)
    }
  }
}

function deriveReason(trace) {
  if (trace.injected.length > 0) {
    if (trace.used.length > 0) return 'used'
    if (trace.referenced.length > 0) return 'referenced'
    return 'injected'
  }
  if (trace.selected.length > 0) return 'not_injected'
  if (trace.suppressed.length > 0) return 'all_suppressed'
  if (trace.checked.length > 0) return 'nothing_selected'
  return 'no_candidates'
}

function refreshTrace(trace) {
  trace.checked = Array.isArray(trace.checked) ? trace.checked : []
  trace.selected = Array.isArray(trace.selected) ? trace.selected : []
  trace.suppressed = Array.isArray(trace.suppressed) ? trace.suppressed : []
  trace.injected = Array.isArray(trace.injected) ? trace.injected : []
  trace.referenced = Array.isArray(trace.referenced) ? trace.referenced : []
  trace.used = Array.isArray(trace.used) ? trace.used : []
  trace.rejections = Array.isArray(trace.rejections) ? trace.rejections : []
  trace.notes = Array.isArray(trace.notes) ? trace.notes : []

  const ignored = []
  for (const entry of trace.suppressed) {
    ignored.push({
      id: entry.id,
      stage: 'injection',
      reason: entry.reason ?? SUPPRESS_REASONS.UNSPECIFIED,
      ...(entry.detail ? { detail: entry.detail } : {}),
    })
  }
  for (const rejection of trace.rejections) ignored.push({ ...rejection })
  trace.ignored = ignored

  const usedItems = trace.injected.length
  const usedTokens = trace.injected.reduce((sum, entry) => sum + (entry.tokens ?? 0), 0)
  const usedChars = trace.injected.reduce((sum, entry) => sum + (entry.chars ?? 0), 0)
  const budget = trace.budget ?? normalizeBudget(null)
  budget.usedItems = usedItems
  budget.usedTokens = usedTokens
  budget.usedChars = usedChars
  budget.remainingItems = budget.maxItems === null ? null : Math.max(0, budget.maxItems - usedItems)
  budget.remainingTokens = budget.maxTokens === null ? null : Math.max(0, budget.maxTokens - usedTokens)
  budget.remainingChars = budget.maxChars === null || budget.maxChars === undefined ? null : Math.max(0, budget.maxChars - usedChars)
  budget.exceeded = (budget.maxItems !== null && usedItems > budget.maxItems)
    || (budget.maxTokens !== null && usedTokens > budget.maxTokens)
    || (budget.maxChars !== null && budget.maxChars !== undefined && usedChars > budget.maxChars)
  trace.budget = budget

  if (trace.reasonIsDerived !== false) {
    trace.reason = deriveReason(trace)
    trace.reasonIsDerived = true
  }
}

function traceOptions(options = {}, trace) {
  return {
    now: toMs(options.now) ?? trace.createdAt,
    enforcePolicy: options.enforcePolicy ?? true,
    enforceBudget: options.enforceBudget ?? true,
    allowedScopes: options.allowedScopes ?? null,
    allowedOriginTypes: options.allowedOriginTypes ?? null,
    allowUntrusted: options.allowUntrusted === true,
  }
}

/** FR-27 / C-15: optional tiered-impression stamp `{tier, label}`. */
export const TRACE_IMPRESSION_TIERS = Object.freeze(['stable', 'assoc', 'uncertain'])
export function normalizeTraceImpression(input, fallbackTier = null) {
  if (!input && !fallbackTier) return null
  if (typeof input === 'string') input = { tier: input }
  if (!input || typeof input !== 'object') return null
  const tier = String(input.tier ?? fallbackTier ?? '')
  if (!TRACE_IMPRESSION_TIERS.includes(tier)) return null
  const label = String(input.label ?? tier).slice(0, 40)
  return { tier, label }
}

/**
 * v4 (C-15 increment): normalize a weak usage signal.
 * `{method:'reply_overlap', tokens[<=5], overlap, system_checked}` only —
 * tokens are short bounded strings (<=24 chars), never raw text.
 * Returns `null` for `null`/garbage so the trace row stays clean.
 */
export function normalizeUsageSignal(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const method = String(input.method ?? '')
  if (!USAGE_SIGNAL_METHODS.includes(method)) return null
  const tokens = []
  for (const raw of asArray(input.tokens)) {
    if (typeof raw !== 'string') continue
    const token = clip(raw.trim(), USAGE_SIGNAL_MAX_TOKEN_CHARS)
    if (!token) continue
    if (!tokens.includes(token)) tokens.push(token)
    if (tokens.length >= USAGE_SIGNAL_MAX_TOKENS) break
  }
  const overlap = toCount(input.overlap)
  return {
    method,
    tokens,
    overlap: overlap === null ? tokens.length : overlap,
    system_checked: input.system_checked === true,
  }
}

/** v2.39.0: time-awareness intent for one recall pass (`current` | `past`). */
export const TIME_INTENT_VALUES = Object.freeze(['current', 'past'])
export const TRACE_ENTITY_HITS_MAX = 10

export function normalizeTraceTimeIntent(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const intent = TIME_INTENT_VALUES.includes(input.intent) ? input.intent : 'current'
  const matched = []
  for (const raw of asArray(input.matched)) {
    if (typeof raw !== 'string') continue
    const word = clip(raw.trim(), 40)
    if (!word || matched.includes(word)) continue
    matched.push(word)
    if (matched.length >= 5) break
  }
  return { intent, matched }
}

/**
 * v2.50.0: recall granularity trace block (never raw text).
 * `{ intent: 'detail'|'gist'|'default', matched: string|null, gistUsed, rawUsed }`
 */
export function normalizeTraceGranularity(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const intent = RECALL_GRANULARITY_VALUES.includes(input.intent) ? input.intent : 'default'
  const matched = typeof input.matched === 'string' && input.matched.length > 0 ? clip(input.matched, 40) : null
  const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.min(50, Math.trunc(Number(value)))) : 0)
  return { intent, matched, gistUsed: count(input.gistUsed), rawUsed: count(input.rawUsed) }
}

const RECALL_GRANULARITY_VALUES = Object.freeze(['detail', 'gist', 'default'])

/** v2.53.0: 回忆场景/时间抬头开关 + 用到几条（标签，不记正文）。 */
export function normalizeTraceRecallScene(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const used = Number.isFinite(Number(input.used)) ? Math.max(0, Math.min(50, Math.trunc(Number(input.used)))) : 0
  return { enabled: input.enabled === true, used }
}

/**
 * v2.61.0: QQ 机器人发送者识别（只记结果与来源；不记 id/昵称/正文）。
 * outcome: owner（命中主用户）| person（命中已建档人物）| new（未见过→自动建档）。
 */
export function normalizeTraceSpeakerPerson(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const outcome = ['owner', 'person', 'new'].includes(input.outcome) ? input.outcome : 'none'
  // v2.65.0: qqbot-prefs-c2c —— qqbot 0.5.6 的 turn-meta 恒空，私聊改由
  // model-prefs.json 反查发送者 openid（群聊仍走 message-tag）。
  const source = ['turn-meta', 'message-tag', 'message-source', 'qqbot-prefs-c2c'].includes(input.source) ? input.source : 'none'
  return { outcome, source }
}

/**
 * v2.57.0: 注入治理块 —— 工作模式/策略（mode + reason + signals + cap）与
 * 每会话字数预算（sessionChars）以及注入槽位（injectionForm）。只记标签与
 * 数字，绝不记正文。
 */
export function normalizeTraceGovernance(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) return null
  const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : null)
  const mode = input.mode === 'work' ? 'work' : 'chat'
  // v2.58.0 会话级记忆档位（long/work/all）——只记标签，不记正文。
  const memoryMode = ['long', 'work', 'all'].includes(input.memoryMode) ? input.memoryMode : 'all'
  const reason = clip(input.reason, 40) ?? null
  const signals = input.signals && typeof input.signals === 'object'
    ? {
        toolMessages: count(input.signals.toolMessages) ?? 0,
        codeCue: input.signals.codeCue === true,
      }
    : null
  const cap = input.cap && typeof input.cap === 'object'
    ? { items: count(input.cap.items), chars: count(input.cap.chars), tokens: count(input.cap.tokens) }
    : null
  const sessionChars = input.sessionChars && typeof input.sessionChars === 'object'
    ? {
        used: count(input.sessionChars.used) ?? 0,
        budget: count(input.sessionChars.budget) ?? 0,
        windowHours: count(input.sessionChars.windowHours) ?? 0,
        skipped: input.sessionChars.skipped === true,
      }
    : null
  return {
    mode, reason,
    work: input.work === true,
    workModeEnabled: input.workModeEnabled === true,
    memoryMode,
    ...(Number.isFinite(Number(input.memoryModeDropped)) ? { memoryModeDropped: count(input.memoryModeDropped) ?? 0 } : {}),
    ...(signals ? { signals } : {}),
    ...(cap ? { cap } : {}),
    ...(sessionChars ? { sessionChars } : {}),
    injectionForm: clip(input.injectionForm, 24) ?? 'user',
  }
}

/** v2.39.0: aliases of entities the query hit (names only, never content). */
export function normalizeTraceEntityHits(input) {
  if (input === null || input === undefined) return []
  const list = Array.isArray(input) ? input : []
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const alias = clip(raw.trim(), 60)
    if (!alias || out.includes(alias)) continue
    out.push(alias)
    if (out.length >= TRACE_ENTITY_HITS_MAX) break
  }
  return out
}

/**
 * v4 (C-15 increment): pure recorder for the weak usage signal. Returns a new
 * trace; the input is untouched. `signal === null` records "no signal".
 */
export function recordUsageSignal(trace, signal) {
  if (!trace || typeof trace !== 'object') throw new TypeError('recall trace must be an object')
  const next = structuredClone(trace)
  next.usage_signal = normalizeUsageSignal(signal)
  return next
}

/**
 * Build a complete recall trace from a partial input.
 *
 * @param {object} input
 * @param {object} [options] {now, enforcePolicy=true, enforceBudget=true, allowedScopes, allowedOriginTypes, allowUntrusted=false}
 * @returns {object} a new normalized trace (input is not mutated)
 */
export function createRecallTrace(input = {}, options = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('recall trace input must be an object')
  }
  const nowFn = typeof options.now === 'function' ? options.now : () => (options.now ?? Date.now())
  const createdAt = toMs(input.createdAt ?? input.startedAt) ?? nowFn()
  const id = clip(input.id ?? input.traceId, MAX_ID) ?? `recall:${clip(input.sessionId ?? input.session_id, MAX_ID) ?? 'local'}:${clip(input.turnId ?? input.turn_id, MAX_ID) ?? createdAt}`
  const timings = normalizeTimings(input.timings, createdAt)
  const latencyMs = toCount(input.latencyMs) ?? timings.totalMs

  const trace = {
    // Reading an old v3/v4 row upgrades the in-memory view to the current
    // version; the stored row itself is never rewritten.
    traceVersion: TRACE_VERSION,
    id,
    subjectId: clip(input.subjectId ?? input.subject_id, MAX_ID),
    sessionId: clip(input.sessionId ?? input.session_id, MAX_ID),
    turnId: clip(input.turnId ?? input.turn_id, MAX_ID),
    epoch: normalizeEpoch(input.epoch),
    createdAt,
    finishedAt: toMs(input.finishedAt) ?? timings.finishedAt,
    latencyMs,
    timings,
    cue: normalizeCue(input.cue ?? input.query ?? input.cueSummary ?? ''),
    sourceEnvelope: normalizeEnvelope(input.sourceEnvelope ?? input.envelope ?? input.source_envelope),
    checked: [],
    selected: [],
    suppressed: [],
    injected: [],
    referenced: [],
    used: [],
    rejections: [],
    ignored: [],
    budget: normalizeBudget(input.budget),
    reason: null,
    reasonIsDerived: true,
    degraded: input.degraded === true,
    // v3 (C-15): turn correlation + route/degrade/candidate scoring metadata.
    turn_key: clip(input.turn_key ?? input.turnKey, MAX_ID),
    routes: normalizeTraceRoutes(input.routes),
    degrade: normalizeTraceDegrade(input.degrade ?? input.degradedReason),
    hits: normalizeTraceHits(input.hits),
    scores: normalizeTraceScores(input.scores),
    hybridVersion: clip(input.hybridVersion ?? input.scores?.hybridVersion, 60),
    impression: normalizeTraceImpression(input.impression, input.impressionTier),
    // v4 (C-15 increment): weak usage signal (`null` when no signal);
    // never raw text — bounded reply∩entry tokens only.
    usage_signal: normalizeUsageSignal(input.usage_signal ?? input.usageSignal),
    // v5 (C-21): context activation block (null for v3/v4 rows).
    context: normalizeTraceContext(input.context),
    // v2.39.0: time-aware recall intent + entity hits (names only, never content).
    timeIntent: normalizeTraceTimeIntent(input.timeIntent ?? input.time_intent),
    entityHits: normalizeTraceEntityHits(input.entityHits ?? input.entity_hits),
    // v2.50.0: recall granularity — 原文 or 总结/经验（detail|gist|default），只记计数不记正文。
    granularity: normalizeTraceGranularity(input.granularity ?? input.granularityInfo),
    // v2.53.0: 回忆场景/时间抬头开关 + 用到几条（不记正文）。
    recallScene: normalizeTraceRecallScene(input.recallScene),
    // v2.61.0: QQ 机器人发送者识别结果与来源（不记 id/昵称/正文）。
    speakerPerson: normalizeTraceSpeakerPerson(input.speakerPerson),
    // v2.57.0: 注入治理（工作模式 + 会话预算 + 注入槽位；不记正文）。
    governance: normalizeTraceGovernance(input.governance),
    notes: dedupeStrings(input.notes, 50).map((note) => clip(note, MAX_NOTE)),
  }

  if (input.reason !== undefined && input.reason !== null) {
    trace.reason = clip(input.reason, MAX_REASON)
    trace.reasonIsDerived = input.reasonIsDerived === true
  }

  const stageOptions = traceOptions({
    now: createdAt,
    enforcePolicy: options.enforcePolicy ?? input.enforcePolicy ?? true,
    enforceBudget: options.enforceBudget ?? input.enforceBudget ?? true,
    allowedScopes: options.allowedScopes,
    allowedOriginTypes: options.allowedOriginTypes,
    allowUntrusted: options.allowUntrusted ?? input.allowUntrusted,
  }, trace)

  for (const stage of ['checked', 'suppressed', 'selected', 'injected', 'referenced', 'used']) {
    if (input[stage] !== undefined) applyStage(trace, stage, input[stage], stageOptions)
  }
  for (const rejection of asArray(input.rejections)) {
    if (!rejection || typeof rejection !== 'object') continue
    const id = clip(rejection.id, MAX_ID)
    if (!id) continue
    const stage = rejection.stage === 'used' ? 'used' : 'referenced'
    const reason = clip(rejection.reason, MAX_REASON) ?? SUPPRESS_REASONS.NOT_INJECTED
    const detail = boundDetail(rejection.detail)
    pushRejection(trace.rejections, { id, stage, reason, ...(detail ? { detail } : {}) })
  }
  refreshTrace(trace)
  return trace
}

/**
 * Pure stage recorder. Returns a new trace; the input trace is untouched.
 * Recording `selected`/`injected` implies `checked` (and `injected` implies
 * `selected`). Recording `suppressed` removes the id from later stages.
 * Recording `referenced`/`used` for an id that was never injected records a
 * rejection with reason `not_injected` instead of silently accepting it.
 */
export function recordStage(trace, stage, entries, options = {}) {
  if (!STAGES.includes(stage)) throw new Error(`unknown recall trace stage: ${stage}`)
  const next = structuredClone(trace)
  applyStage(next, stage, entries, traceOptions(options, next))
  refreshTrace(next)
  return next
}

export const recordChecked = (trace, entries, options) => recordStage(trace, 'checked', entries, options)
export const recordSelected = (trace, entries, options) => recordStage(trace, 'selected', entries, options)
export const recordSuppressed = (trace, entries, options) => recordStage(trace, 'suppressed', entries, options)
export const recordInjected = (trace, entries, options) => recordStage(trace, 'injected', entries, options)
export const recordReferenced = (trace, entries, options) => recordStage(trace, 'referenced', entries, options)
export const recordUsed = (trace, entries, options) => recordStage(trace, 'used', entries, options)

/**
 * Finalize a trace after the response/action: record referenced/used entries,
 * the finish time/latency or a degraded marker. Pure (returns a new trace).
 */
export function finalizeTrace(trace, patch = {}, options = {}) {
  if (!trace || typeof trace !== 'object') throw new TypeError('recall trace must be an object')
  const next = structuredClone(trace)
  if (patch.suppressed !== undefined) applyStage(next, 'suppressed', patch.suppressed, traceOptions(options, next))
  if (patch.selected !== undefined) applyStage(next, 'selected', patch.selected, traceOptions(options, next))
  if (patch.injected !== undefined) applyStage(next, 'injected', patch.injected, traceOptions(options, next))
  if (patch.referenced !== undefined) applyStage(next, 'referenced', patch.referenced, traceOptions(options, next))
  if (patch.used !== undefined) applyStage(next, 'used', patch.used, traceOptions(options, next))

  if (patch.reason !== undefined && patch.reason !== null) {
    next.reason = clip(patch.reason, MAX_REASON)
    next.reasonIsDerived = false
  }
  if (patch.latencyMs !== undefined && patch.latencyMs !== null) {
    next.latencyMs = toCount(patch.latencyMs) ?? next.latencyMs
  }
  if (patch.timings && typeof patch.timings === 'object') {
    const merged = normalizeTimings({ ...next.timings, ...patch.timings }, next.createdAt)
    next.timings = merged
    if (patch.latencyMs === undefined && merged.totalMs !== null) next.latencyMs = merged.totalMs
  }
  const finishedAt = toMs(patch.finishedAt)
  if (finishedAt !== null) {
    next.finishedAt = finishedAt
    if (patch.timings === undefined && patch.latencyMs === undefined) {
      const startedAt = toMs(next.timings?.startedAt) ?? next.createdAt
      next.latencyMs = Math.max(0, finishedAt - startedAt)
      next.timings = { ...next.timings, finishedAt, totalMs: next.latencyMs }
    }
  }
  if (patch.degraded !== undefined) next.degraded = patch.degraded === true
  refreshTrace(next)
  return next
}

// ---------------------------------------------------------------------------
// validation + summary
// ---------------------------------------------------------------------------

/** Validate a trace against C-10/FR-05/FR-17 invariants. */
export function validateTrace(trace) {
  const errors = []
  const warnings = []
  if (!trace || typeof trace !== 'object') return { ok: false, errors: ['trace must be an object'], warnings }

  if (!clip(trace.id)) errors.push('missing id')
  if (!TRACE_COMPATIBLE_VERSIONS.includes(trace.traceVersion)) errors.push(`unsupported traceVersion: ${trace.traceVersion}`)
  for (const stage of STAGES) {
    if (!Array.isArray(trace[stage])) errors.push(`stage ${stage} must be an array`)
  }
  if (!trace.cue || typeof trace.cue !== 'object') errors.push('missing cue')
  if (!trace.budget || typeof trace.budget !== 'object') errors.push('missing budget')
  // v3 fields (C-15): turn_key, routes, degrade, hits, candidate scoring.
  if (trace.turn_key !== null && trace.turn_key !== undefined && typeof trace.turn_key !== 'string') {
    errors.push('turn_key must be a string or null')
  }
  if (trace.turn_key && trace.turn_key.length > MAX_ID) errors.push('turn_key too long')
  const routes = trace.routes
  if (
    !routes || typeof routes !== 'object'
    || typeof routes.fts !== 'boolean' || typeof routes.vector !== 'boolean' || typeof routes.exact !== 'boolean'
  ) {
    errors.push('routes must be {fts,vector,exact} booleans')
  }
  if (trace.degrade !== null && trace.degrade !== undefined && !DEGRADE_REASONS.includes(trace.degrade)) {
    errors.push(`unsupported degrade: ${trace.degrade}`)
  }
  if (trace.impression !== null && trace.impression !== undefined) {
    if (typeof trace.impression !== 'object' || !TRACE_IMPRESSION_TIERS.includes(trace.impression.tier)) {
      errors.push('impression must be {tier: stable|assoc|uncertain, label}')
    }
  }
  if (trace.hits !== undefined && trace.hits !== null && typeof trace.hits !== 'object') {
    errors.push('hits must be an object')
  }
  // v4 (C-15 increment): weak usage signal is append-only; absent on v3 rows.
  if (trace.usage_signal !== undefined && trace.usage_signal !== null) {
    const usage = trace.usage_signal
    if (typeof usage !== 'object' || Array.isArray(usage)) {
      errors.push('usage_signal must be an object or null')
    } else {
      if (!USAGE_SIGNAL_METHODS.includes(usage.method)) errors.push(`unsupported usage_signal.method: ${usage.method}`)
      if (!Array.isArray(usage.tokens)) errors.push('usage_signal.tokens must be an array')
      else {
        if (usage.tokens.length > USAGE_SIGNAL_MAX_TOKENS) errors.push('usage_signal.tokens too many')
        for (const token of usage.tokens) {
          if (typeof token !== 'string' || token.length === 0) errors.push('usage_signal token must be a non-empty string')
          else if (token.length > USAGE_SIGNAL_MAX_TOKEN_CHARS) errors.push('usage_signal token too long')
        }
      }
      if (typeof usage.overlap !== 'number' || !Number.isInteger(usage.overlap) || usage.overlap < 0) {
        errors.push('usage_signal.overlap must be a non-negative integer')
      }
      if (typeof usage.system_checked !== 'boolean') errors.push('usage_signal.system_checked must be a boolean')
    }
  }
  if (trace.timeIntent !== undefined && trace.timeIntent !== null) {
    const timeIntent = trace.timeIntent
    if (
      typeof timeIntent !== 'object' || Array.isArray(timeIntent)
      || !TIME_INTENT_VALUES.includes(timeIntent.intent) || !Array.isArray(timeIntent.matched)
    ) {
      errors.push('timeIntent must be {intent: current|past, matched: []}')
    }
  }
  if (trace.entityHits !== undefined && trace.entityHits !== null) {
    if (!Array.isArray(trace.entityHits)) errors.push('entityHits must be an array')
    else if (trace.entityHits.length > TRACE_ENTITY_HITS_MAX) errors.push('entityHits too many')
  }
  for (const stage of ['checked', 'selected', 'injected']) {
    for (const entry of asArray(trace[stage])) {
      if (!entry || typeof entry !== 'object') continue
      for (const key of ['relNorm', 'semanticScore', 'lexicalScore', 'hybridScore', 'recency', 'importance']) {
        if (entry[key] === undefined) continue
        if (typeof entry[key] !== 'number' || !Number.isFinite(entry[key]) || entry[key] < 0 || entry[key] > 1) {
          errors.push(`${stage} entry ${key} out of range: ${entry.id}`)
        }
      }
      if (entry.exact !== undefined && typeof entry.exact !== 'boolean') {
        errors.push(`${stage} entry exact must be a boolean: ${entry.id}`)
      }
      if (entry.source_kind !== undefined && !SOURCE_KINDS.includes(entry.source_kind)) {
        errors.push(`${stage} entry has unsupported source_kind: ${entry.id}`)
      }
      // v5 (C-21): per-candidate context fields, when present, are bounded.
      if (entry.contextScore !== undefined) {
        if (typeof entry.contextScore !== 'number' || !Number.isFinite(entry.contextScore)
          || entry.contextScore < 0 || entry.contextScore > 1) {
          errors.push(`${stage} entry contextScore out of range: ${entry.id}`)
        }
      }
      if (entry.dims !== undefined) {
        if (!Array.isArray(entry.dims) || entry.dims.length > 5) errors.push(`${stage} entry dims invalid: ${entry.id}`)
        else for (const dim of entry.dims) {
          if (!dim || !CONTEXT_TRACE_DIMS.includes(dim.dim)) errors.push(`${stage} entry dim name unsupported: ${entry.id}`)
        }
      }
      for (const key of ['originalRank', 'newRank']) {
        if (entry[key] === undefined) continue
        if (!Number.isInteger(entry[key]) || entry[key] < 1) errors.push(`${stage} entry ${key} invalid: ${entry.id}`)
      }
    }
  }
  // v5 context block (optional: v3/v4 rows have none and stay valid).
  if (trace.context !== undefined && trace.context !== null) {
    const ctx = trace.context
    if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) {
      errors.push('context must be an object or null')
    } else {
      if (ctx.version !== CONTEXT_TRACE_VERSION) errors.push(`unsupported context.version: ${ctx.version}`)
      if (typeof ctx.applied !== 'boolean') errors.push('context.applied must be a boolean')
      if (ctx.reason !== null && ctx.reason !== undefined && !CONTEXT_TRACE_REASONS.includes(ctx.reason)) {
        errors.push(`unsupported context.reason: ${ctx.reason}`)
      }
      if (ctx.applied === true && ctx.reason !== null && ctx.reason !== undefined) {
        errors.push('applied context must have a null reason')
      }
      if (typeof ctx.score !== 'number' || !Number.isFinite(ctx.score) || ctx.score < 0 || ctx.score > 1) {
        errors.push('context.score out of range')
      }
      if (!Array.isArray(ctx.dims)) errors.push('context.dims must be an array')
      else {
        if (ctx.dims.length > 5) errors.push('context.dims has more than 5 dims')
        const seen = new Set()
        let sum = 0
        for (const dim of ctx.dims) {
          if (!dim || typeof dim !== 'object') { errors.push('context.dims entry must be an object'); continue }
          if (!CONTEXT_TRACE_DIMS.includes(dim.dim)) errors.push(`context.dims has unsupported dim: ${dim.dim}`)
          if (seen.has(dim.dim)) errors.push(`context.dims repeats dim: ${dim.dim}`)
          seen.add(dim.dim)
          for (const key of ['match', 'weight', 'contribution']) {
            if (typeof dim[key] !== 'number' || !Number.isFinite(dim[key]) || dim[key] < 0 || dim[key] > 1) {
              errors.push(`context.dims.${key} out of range: ${dim.dim}`)
            }
          }
          sum += Number(dim.contribution) || 0
        }
        if (typeof ctx.score === 'number' && Math.abs(sum - ctx.score) > 1e-9) {
          errors.push(`context score must equal Σ contribution (${sum} != ${ctx.score})`)
        }
      }
      const q = ctx.query
      if (!q || typeof q !== 'object' || Array.isArray(q)) errors.push('context.query must be an object')
      else {
        for (const dim of ['topic', 'entity']) {
          if (!Array.isArray(q[dim])) { errors.push(`context.query.${dim} must be an array`); continue }
          if (q[dim].length > 8) errors.push(`context.query.${dim} has more than 8 values`)
          for (const value of q[dim]) {
            if (typeof value !== 'string' || value.length === 0 || value.length > 40) {
              errors.push(`context.query.${dim} value invalid`)
            }
          }
        }
        if (q.scene !== null && q.scene !== undefined && (typeof q.scene !== 'string' || q.scene.length > 40)) {
          errors.push('context.query.scene invalid')
        }
        if (q.state !== null && q.state !== undefined) {
          if (!Array.isArray(q.state) || q.state.length > 3) errors.push('context.query.state invalid')
          else for (const value of q.state) {
            if (!CONTEXT_TRACE_STATES.includes(value)) errors.push(`context.query.state has unsupported value: ${value}`)
          }
        }
        if (q.time_band !== null && q.time_band !== undefined && !CONTEXT_TRACE_BANDS.includes(q.time_band)) {
          errors.push(`context.query.time_band unsupported: ${q.time_band}`)
        }
      }
    }
  }
  for (const stage of ['checked', 'selected', 'injected']) {
    if (!trace.context || trace.context.applied !== true) continue
    for (const entry of asArray(trace[stage])) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.originalRank === undefined || entry.newRank === undefined) {
        errors.push(`${stage} entry missing context ranks: ${entry.id}`)
      }
      if (entry.contextScore === undefined) errors.push(`${stage} entry missing contextScore: ${entry.id}`)
    }
  }
  if (trace.epoch === null || trace.epoch === undefined) warnings.push('epoch missing')
  if (!clip(trace.sessionId)) warnings.push('sessionId missing')

  const ids = (stage) => new Set(asArray(trace[stage]).map((entry) => entry?.id).filter(Boolean))
  for (const stage of STAGES) {
    const seen = new Set()
    for (const entry of asArray(trace[stage])) {
      if (!entry || !clip(entry.id)) { errors.push(`${stage} entry missing id`); continue }
      if (seen.has(entry.id)) errors.push(`${stage} has duplicate id: ${entry.id}`)
      seen.add(entry.id)
    }
  }

  const checked = ids('checked')
  const selected = ids('selected')
  const suppressed = ids('suppressed')
  const injected = ids('injected')
  const referenced = ids('referenced')
  const used = ids('used')
  const notIn = (set, superset) => [...set].filter((id) => !superset.has(id))

  for (const id of notIn(selected, checked)) errors.push(`selected id not checked: ${id}`)
  for (const id of notIn(injected, selected)) errors.push(`injected id not selected: ${id}`)
  for (const id of notIn(referenced, injected)) errors.push(`referenced id not injected: ${id}`)
  for (const id of notIn(used, injected)) errors.push(`used id not injected: ${id}`)
  for (const id of [...suppressed].filter((id) => injected.has(id))) errors.push(`id both suppressed and injected: ${id}`)
  for (const id of [...suppressed].filter((id) => selected.has(id))) errors.push(`id both suppressed and selected: ${id}`)

  for (const entry of asArray(trace.injected)) {
    if (!entry?.sourceEnvelope) {
      errors.push(`injected id missing C-10 envelope: ${entry?.id}`)
      continue
    }
    const eligibility = checkInjectionEligibility(entry.sourceEnvelope, { now: trace.createdAt })
    if (!eligibility.eligible) errors.push(`injected id violates C-10 policy (${eligibility.reason}): ${entry.id}`)
  }

  for (const entry of asArray(trace.suppressed)) {
    if (!entry?.reason || entry.reason === SUPPRESS_REASONS.UNSPECIFIED) {
      warnings.push(`suppressed id missing reason: ${entry?.id}`)
    }
  }
  const unaccounted = [...checked].filter((id) => !selected.has(id) && !suppressed.has(id) && !injected.has(id))
  if (unaccounted.length > 0) warnings.push(`checked without outcome: ${unaccounted.join(', ')}`)
  for (const id of [...used].filter((id) => !referenced.has(id))) warnings.push(`used but not referenced: ${id}`)

  const budget = trace.budget ?? {}
  if (toCount(budget.maxItems) !== null && injected.size > budget.maxItems) errors.push('injected count exceeds maxItems budget')
  if (toCount(budget.maxTokens) !== null) {
    const tokens = asArray(trace.injected).reduce((sum, entry) => sum + (entry?.tokens ?? 0), 0)
    if (tokens > budget.maxTokens) errors.push('injected tokens exceed maxTokens budget')
  }
  if (trace.latencyMs !== null && trace.latencyMs !== undefined && (typeof trace.latencyMs !== 'number' || trace.latencyMs < 0)) {
    errors.push('latencyMs must be a non-negative number')
  }
  return { ok: errors.length === 0, errors, warnings }
}

/** Compact report-friendly view of a trace. */
export function summarizeTrace(trace) {
  const ignoredReasons = {}
  for (const item of asArray(trace?.ignored)) {
    const reason = item?.reason ?? SUPPRESS_REASONS.UNSPECIFIED
    ignoredReasons[reason] = (ignoredReasons[reason] ?? 0) + 1
  }
  return {
    id: trace?.id ?? null,
    subjectId: trace?.subjectId ?? null,
    sessionId: trace?.sessionId ?? null,
    turnId: trace?.turnId ?? null,
    epoch: trace?.epoch ?? null,
    checked: asArray(trace?.checked).length,
    selected: asArray(trace?.selected).length,
    suppressed: asArray(trace?.suppressed).length,
    injected: asArray(trace?.injected).length,
    referenced: asArray(trace?.referenced).length,
    used: asArray(trace?.used).length,
    ignored: asArray(trace?.ignored).length,
    ignoredReasons,
    budget: trace?.budget ?? null,
    latencyMs: trace?.latencyMs ?? null,
    reason: trace?.reason ?? null,
    degraded: trace?.degraded === true,
    turn_key: trace?.turn_key ?? null,
    routes: trace?.routes ?? null,
    degrade: trace?.degrade ?? null,
    hybridVersion: trace?.hybridVersion ?? null,
    impression: trace?.impression ?? null,
    usageSignal: trace?.usage_signal ?? null,
    context: trace?.context
      ? {
        version: trace.context.version ?? null,
        applied: trace.context.applied === true,
        reason: trace.context.reason ?? null,
        score: trace.context.score ?? 0,
        dims: asArray(trace.context.dims).length,
      }
      : null,
  }
}

// ---------------------------------------------------------------------------
// store row mapping
// ---------------------------------------------------------------------------

function legacyCueArray(cue) {
  if (cue && Array.isArray(cue.terms) && cue.terms.length > 0) return cue.terms
  if (cue && cue.summary) return [cue.summary]
  return []
}

function legacyBudgetNumber(budget) {
  if (!budget || typeof budget !== 'object') return null
  return budget.maxItems ?? budget.maxTokens ?? null
}

/**
 * Map a trace to the legacy `addRecallTrace` row shape (base columns stay
 * populated for existing readers) plus the full trace for extended storage.
 */
export function toStoreRow(input) {
  const trace = input && input.traceVersion === TRACE_VERSION
    ? input
    : createRecallTrace(input ?? {}, { enforcePolicy: false, enforceBudget: false })
  return {
    id: trace.id,
    subjectId: trace.subjectId ?? null,
    epoch: trace.epoch ?? null,
    sessionId: trace.sessionId ?? null,
    turnId: trace.turnId ?? null,
    cue: legacyCueArray(trace.cue),
    candidateIds: asArray(trace.checked).map((entry) => entry.id),
    selectedIds: asArray(trace.selected).map((entry) => entry.id),
    injectedIds: asArray(trace.injected).map((entry) => entry.id),
    reason: trace.reason ?? null,
    budget: legacyBudgetNumber(trace.budget),
    latencyMs: trace.latencyMs ?? null,
    createdAt: trace.createdAt,
    updatedAt: trace.finishedAt ?? trace.createdAt,
    trace,
  }
}

/** Rebuild a trace from a `recall_traces` row (v2 `trace_json` or legacy). */
export function fromStoreRow(row) {
  if (!row || typeof row !== 'object') return null
  const parsed = parseJson(row.trace_json)
  if (parsed && typeof parsed === 'object' && parsed.id) {
    return createRecallTrace(parsed, { enforcePolicy: false, enforceBudget: false })
  }

  const idList = (value) => asArray(parseJson(value))
    .map((item) => (typeof item === 'string' ? item : item?.id))
    .filter(Boolean)
  const cueValue = parseJson(row.cue_json)
  const trace = createRecallTrace({
    id: row.id,
    subjectId: row.subject_id ?? null,
    epoch: row.epoch ?? null,
    sessionId: row.session_id ?? null,
    turnId: row.turn_id ?? null,
    cue: Array.isArray(cueValue) ? cueValue : (cueValue ?? []),
    checked: idList(row.candidate_ids_json),
    selected: idList(row.selected_ids_json),
    injected: idList(row.injected_ids_json),
    reason: row.reason ?? null,
    budget: row.budget ?? null,
    latencyMs: row.latency_ms ?? null,
    createdAt: row.created_at,
  }, { enforcePolicy: false, enforceBudget: false })
  trace.legacy = true
  return trace
}

// ---------------------------------------------------------------------------
// LifeStore adapter
// ---------------------------------------------------------------------------

/** Read-only inspection of the `recall_traces` schema in a LifeStore. */
export function inspectRecallTraceSchema(store) {
  if (!store?.db || typeof store.db.prepare !== 'function') {
    return { available: false, extended: false, columns: [] }
  }
  let columns = []
  try {
    columns = store.db.prepare('PRAGMA table_info(recall_traces)').all().map((row) => row.name)
  } catch {
    return { available: false, extended: false, columns: [] }
  }
  return {
    available: columns.length > 0,
    extended: EXTENDED_COLUMNS.every(([name]) => columns.includes(name)),
    columns,
  }
}

/**
 * Lazily add the additive trace columns to the existing `recall_traces` table.
 * Idempotent; never drops/renames anything; legacy INSERTs keep working.
 */
export function ensureRecallTraceSchema(store) {
  const info = inspectRecallTraceSchema(store)
  if (!info.available) return { available: false, extended: false, added: [], columns: [] }
  const added = []
  const existing = new Set(info.columns)
  for (const [name, type] of EXTENDED_COLUMNS) {
    if (existing.has(name)) continue
    try {
      store.db.exec(`ALTER TABLE recall_traces ADD COLUMN ${name} ${type}`)
      added.push(name)
    } catch (error) {
      if (!/duplicate column/i.test(String(error?.message ?? error))) throw error
    }
  }
  const next = inspectRecallTraceSchema(store)
  return { ...next, added }
}

function isNormalizedTrace(value) {
  return Boolean(value && typeof value === 'object' && value.traceVersion === TRACE_VERSION
    && typeof value.id === 'string' && Array.isArray(value.checked) && Array.isArray(value.suppressed)
    && Array.isArray(value.ignored) && value.budget && typeof value.budget === 'object')
}

const SQL_COLUMNS = 'id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at, subject_id, epoch, trace_json, updated_at'
const SQL_PLACEHOLDERS = '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?'

function sqlParams(row, trace) {
  return [
    row.id,
    row.sessionId ?? null,
    row.turnId ?? null,
    JSON.stringify(row.cue ?? []),
    JSON.stringify(row.candidateIds ?? []),
    JSON.stringify(row.selectedIds ?? []),
    JSON.stringify(row.injectedIds ?? []),
    row.reason ?? null,
    row.budget ?? null,
    row.latencyMs ?? null,
    row.createdAt,
    row.subjectId ?? null,
    row.epoch ?? null,
    JSON.stringify(trace),
    row.updatedAt ?? row.createdAt,
  ]
}

/**
 * Create a store adapter over an existing LifeStore (or anything exposing
 * `addRecallTrace` / a SQLite `db`). Persisting keeps the legacy columns in
 * sync and round-trips the complete trace through `trace_json`.
 */
export function createRecallTraceStore(store, options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => (options.now ?? Date.now())
  const policy = {
    enforcePolicy: options.enforcePolicy ?? true,
    enforceBudget: options.enforceBudget ?? true,
    allowedScopes: options.allowedScopes ?? null,
    allowedOriginTypes: options.allowedOriginTypes ?? null,
    allowUntrusted: options.allowUntrusted === true,
  }
  let schemaCache = null

  const getSchema = (extend) => {
    if (schemaCache?.extended) return schemaCache
    schemaCache = extend ? ensureRecallTraceSchema(store) : inspectRecallTraceSchema(store)
    return schemaCache
  }

  const lifecycleEpoch = (subjectId) => {
    if (!subjectId) return null
    try {
      if (typeof store.getLifecycle === 'function') return normalizeEpoch(store.getLifecycle(subjectId)?.epoch)
    } catch {}
    return null
  }

  const resolveEnvelope = (entry) => {
    if (typeof entry === 'string' || typeof entry === 'number') entry = { id: clip(entry, MAX_ID) }
    if (!entry || typeof entry !== 'object' || entry.sourceEnvelope || entry.envelope) return entry
    if (!store?.db || typeof store.db.prepare !== 'function') return entry
    let sourceId = entry.sourceId ?? entry.source_id ?? null
    try {
      if (!sourceId && entry.id) {
        sourceId = store.db.prepare('SELECT source_id FROM episodes WHERE id = ?').get(entry.id)?.source_id ?? null
      }
      if (!sourceId) return entry
      const row = store.db.prepare('SELECT * FROM source_envelopes WHERE id = ?').get(sourceId)
      if (!row) return entry
      return { ...entry, sourceEnvelope: normalizeEnvelope(row) }
    } catch {
      return entry
    }
  }

  const prepare = (input) => {
    if (isNormalizedTrace(input)) {
      const trace = structuredClone(input)
      if (trace.epoch === null && trace.subjectId) trace.epoch = lifecycleEpoch(trace.subjectId)
      return trace
    }
    if (!input || typeof input !== 'object') throw new TypeError('recall trace input must be an object')
    const raw = { ...input }
    for (const stage of STAGES) {
      // suppressed[] is id + reason only (e.g. a guard hit) — never hydrated
      // with an envelope; the other stages keep the C-10 envelope lookup.
      if (Array.isArray(raw[stage])) raw[stage] = raw[stage].map((entry) => (stage === 'suppressed' ? entry : resolveEnvelope(entry)))
    }
    const trace = createRecallTrace(raw, { now: nowFn, ...policy })
    if (trace.epoch === null && trace.subjectId) trace.epoch = lifecycleEpoch(trace.subjectId)
    return trace
  }

  const get = (id) => {
    if (!store?.db || typeof store.db.prepare !== 'function') return null
    try {
      const row = store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get(id)
      return row ? fromStoreRow(row) : null
    } catch {
      return null
    }
  }

  const legacyPersist = (trace) => {
    if (typeof store?.addRecallTrace !== 'function') {
      throw new Error('life store does not support recall traces (no db or addRecallTrace)')
    }
    store.addRecallTrace(toStoreRow(trace))
  }

  const append = (input) => {
    const trace = prepare(input)
    if (!store?.db) {
      legacyPersist(trace)
      return { id: trace.id, inserted: true, extended: false, trace }
    }
    const schema = getSchema(true)
    const row = toStoreRow(trace)
    if (!schema.extended) {
      legacyPersist(trace)
      return { id: trace.id, inserted: true, extended: false, trace }
    }
    const result = store.db.prepare(`INSERT OR IGNORE INTO recall_traces (${SQL_COLUMNS}) VALUES (${SQL_PLACEHOLDERS})`)
      .run(...sqlParams(row, trace))
    return { id: trace.id, inserted: result.changes > 0, extended: true, trace }
  }

  const save = (input) => {
    const trace = prepare(input)
    if (!store?.db) {
      legacyPersist(trace)
      return { id: trace.id, inserted: false, extended: false, trace }
    }
    const schema = getSchema(true)
    const row = toStoreRow(trace)
    if (!schema.extended) {
      legacyPersist(trace)
      return { id: trace.id, inserted: false, extended: false, trace }
    }
    const existed = Boolean(store.db.prepare('SELECT id FROM recall_traces WHERE id = ?').get(trace.id))
    const updates = [
      'session_id = excluded.session_id', 'turn_id = excluded.turn_id', 'cue_json = excluded.cue_json',
      'candidate_ids_json = excluded.candidate_ids_json', 'selected_ids_json = excluded.selected_ids_json',
      'injected_ids_json = excluded.injected_ids_json', 'reason = excluded.reason', 'budget = excluded.budget',
      'latency_ms = excluded.latency_ms', 'subject_id = excluded.subject_id', 'epoch = excluded.epoch',
      'trace_json = excluded.trace_json', 'updated_at = excluded.updated_at',
    ].join(', ')
    store.db.prepare(`INSERT INTO recall_traces (${SQL_COLUMNS}) VALUES (${SQL_PLACEHOLDERS})
      ON CONFLICT(id) DO UPDATE SET ${updates}`).run(...sqlParams(row, trace))
    return { id: trace.id, inserted: !existed, extended: true, trace }
  }

  const list = (filter = {}) => {
    if (!store?.db || typeof store.db.prepare !== 'function') return []
    const { subjectId = null, sessionId = null, turnId = null, epoch = null, limit = 50 } = filter ?? {}
    const where = []
    const params = []
    if (sessionId !== null) { where.push('session_id = ?'); params.push(sessionId) }
    if (turnId !== null) { where.push('turn_id = ?'); params.push(turnId) }
    const cap = Math.max(1, Math.min(5000, (toCount(limit) ?? 50) * 100))
    let rows = []
    try {
      rows = store.db.prepare(`SELECT * FROM recall_traces ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(...params, cap)
    } catch {
      return []
    }
    return rows
      .map(fromStoreRow)
      .filter((trace) => (subjectId === null || trace.subjectId === subjectId) && (epoch === null || trace.epoch === epoch))
      .slice(0, Math.max(1, Math.min(500, toCount(limit) ?? 50)))
  }

  const recordStageRow = (id, stage, entries, stageOptions = {}) => {
    if (!STAGES.includes(stage)) throw new Error(`unknown recall trace stage: ${stage}`)
    const current = get(id)
    if (!current) throw new Error(`recall trace not found: ${id}`)
    const raw = Array.isArray(entries) ? entries.map(resolveEnvelope) : resolveEnvelope(entries)
    const next = recordStage(current, stage, raw, {
      now: stageOptions.now ?? current.createdAt,
      enforcePolicy: stageOptions.enforcePolicy ?? policy.enforcePolicy,
      enforceBudget: stageOptions.enforceBudget ?? policy.enforceBudget,
      allowedScopes: stageOptions.allowedScopes ?? policy.allowedScopes,
      allowedOriginTypes: stageOptions.allowedOriginTypes ?? policy.allowedOriginTypes,
      allowUntrusted: stageOptions.allowUntrusted ?? policy.allowUntrusted,
    })
    save(next)
    return next
  }

  const finalizeRow = (id, patch = {}, finalizeOptions = {}) => {
    const current = get(id)
    if (!current) throw new Error(`recall trace not found: ${id}`)
    const next = finalizeTrace(current, patch, {
      enforcePolicy: finalizeOptions.enforcePolicy ?? policy.enforcePolicy,
      enforceBudget: finalizeOptions.enforceBudget ?? policy.enforceBudget,
      allowedScopes: finalizeOptions.allowedScopes ?? policy.allowedScopes,
      allowedOriginTypes: finalizeOptions.allowedOriginTypes ?? policy.allowedOriginTypes,
      allowUntrusted: finalizeOptions.allowUntrusted ?? policy.allowUntrusted,
      now: finalizeOptions.now ?? current.createdAt,
    })
    save(next)
    return next
  }

  /**
   * v4 (C-15 increment): record the weak usage signal on an existing trace
   * (`get -> record -> save`, one upsert; same trace id).
   */
  const recordUsageSignalRow = (id, signal) => {
    const current = get(id)
    if (!current) throw new Error(`recall trace not found: ${id}`)
    const next = recordUsageSignal(current, signal)
    save(next)
    return next
  }

  const count = () => {
    try {
      if (store?.db && typeof store.db.prepare === 'function') {
        return store.db.prepare('SELECT COUNT(*) AS n FROM recall_traces').get().n
      }
      if (typeof store?.count === 'function') return store.count('recall_traces')
    } catch {}
    return 0
  }

  return {
    append,
    save,
    get,
    list,
    count,
    recordStage: recordStageRow,
    recordReferenced: (id, entries, stageOptions) => recordStageRow(id, 'referenced', entries, stageOptions),
    recordUsed: (id, entries, stageOptions) => recordStageRow(id, 'used', entries, stageOptions),
    recordUsageSignal: (id, signal) => recordUsageSignalRow(id, signal),
    finalize: finalizeRow,
    ensureSchema: () => ensureRecallTraceSchema(store),
    inspectSchema: () => inspectRecallTraceSchema(store),
  }
}

/** Convenience: append one trace to a store. */
export function appendRecallTrace(store, input, options = {}) {
  return createRecallTraceStore(store, options).append(input)
}

/** Convenience: load one trace from a store by id. */
export function loadRecallTrace(store, id, options = {}) {
  return createRecallTraceStore(store, options).get(id)
}
