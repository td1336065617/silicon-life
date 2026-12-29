/**
 * sleep.mjs — v0.8 batch 4: FR-21 安静整理（内部标识 sleep / 离线巩固）.
 *
 * Five stages inside one bounded nightly sweep:
 *
 *   replay  → read candidates / entries / recall traces strictly after their
 *             per-source `(created_at, id)` cursors (capped by
 *             maxCandidatesPerRun / maxEntriesPerRun; the watermark only
 *             moves to the last row actually processed, never to the window
 *             end, so truncation resumes with no loss and no duplicates);
 *   merge   → deterministic `content_hash` duplicate merge + cosine >= 0.92
 *             nominations (`proposed_merges`, never auto-written) + conflict
 *             pairs (`needs_review`, never auto merged/superseded);
 *   abstract→ at most maxModelCallsPerRun model attempts, each charged to the
 *             sleep budget BEFORE the call and settled after; the model only
 *             picks `{op, targetId?, sourceIds, gist?}` — bodies of
 *             merge/supersede are assembled by code; `gist` becomes a
 *             `derived_summary` / `injectable=0` entry only with >= 2 distinct
 *             episode proofs and after system-text / instruction / attachment
 *             scans; the model wait holds NO write lease and NO write
 *             transaction, and its result is re-checked against lifecycle
 *             active + epoch + entry versions before anything is applied;
 *   decay   → conservative, rollback-able strength decay (never a status
 *             change unless the decayed strength reaches the archive floor);
 *   reindex → FTS is maintained by the store on every entry write; entries
 *             that changed are left for the batch-3 embedding backfill queue
 *             (no vectors are fabricated here).
 *
 * Loss is computed over the OLD entry id set: every old active id that is not
 * active after the run counts, additions never cancel losses. A preimage of
 * the old rows (ids / new ids / post-run versions / watermark / cursor /
 * snapshot + sha256) is written in the same transaction BEFORE any change. If
 * loss exceeds maxPriorEntryLossFraction (or an invariant fails) the mutating
 * ops are undone and the run falls back to append-only (`fallback_used=1`); a
 * second failure rolls everything back and writes a `failed` receipt.
 *
 * Rollback (`rollbackSleepRun`) is a C-08 owner action: old ids are restored
 * only when their current `version` still equals the preimage's recorded
 * post-run version (otherwise a conflict is reported and that row is NOT
 * overwritten); new ids become tombstones (ledger + HWM + audit), never
 * physically deleted.
 *
 * Scheduled + manual triggers share `shouldRunSleep` (quiet minute-of-day
 * 1410 = 23:30, idle >= 15min unless trigger=owner, notice gate before budget,
 * run_key `subject:localDay:nightly` UNIQUE).
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildIndexText, contentHash, looksLikeSystemText, normalizeKind, tokenize } from './text-index.mjs'
import { isInstructionLike, normalizeEnvelope } from './trust-gate.mjs'
import { preimageSha256, dedupeEpisodeIds, normalizeEvidenceRefs } from './contracts-v08.mjs'
import { conflictReason, mergeEntries, resolveCandidateEnvelope } from './memory-entries.mjs'
import { cosine } from './hybrid-retrieval.mjs'
import { scanAttachmentCoercion } from './diary-policy.mjs'
import { estimateTokens, tokensFromUsage, writePrivateJsonAtomic } from './budget.mjs'
import { Ledger } from './ledger.mjs'
import { usageHalfLifeDays } from './usage-decay.mjs'
import { expireDueEntries } from './recall-time.mjs'
import { recomputePersonWeights } from './people-weight.mjs'
import { pruneExpiredMoodStates } from './mood.mjs'
import { prunePeople } from './people.mjs'

export const SLEEP_STATE_FILE = 'sleep-state.json'
export const SLEEP_STATE_VERSION = 1
export const SLEEP_NOTICE_EVENT = 'quiet_organize_notice_seen'
export const SLEEP_TRIGGERS = Object.freeze(['timer', 'startup', 'owner', 'manual'])
export const SLEEP_BUDGET_PHASE = 'sleep'
export const SLEEP_RUN_SUFFIX = 'nightly'

/** FR-21 defaults (every value comes from 设计-v0.8 FR-21 / 实现 §4/§8). */
export const DEFAULT_SLEEP_POLICY = Object.freeze({
  enabled: true,
  quietMinuteOfDay: 1410,
  idleMinMs: 15 * 60 * 1000,
  maxRunsPerDay: 1,
  maxCandidatesPerRun: 120,
  maxEntriesPerRun: 40,
  maxModelCallsPerRun: 2,
  maxSleepCallsPerDay: 6,
  maxPriorEntryLossFraction: 0.2,
  minScore: 0.35,
  minRecallCount: 2,
  minUniqueQueryCount: 2,
  mergeCosineThreshold: 0.92,
  preimageTtlDays: 30,
  requireNotice: true,
})

/** FR-21 core score weights; sum = 1.0 (frozen for v0.8). */
export const CORE_SCORE_WEIGHTS = Object.freeze({
  relevance: 0.30,
  frequency: 0.24,
  queryDiversity: 0.15,
  recency: 0.15,
  consolidation: 0.10,
  richness: 0.06,
})

const DAY_MS = 24 * 60 * 60 * 1000
// A3: a `running` sleep row older than this (or written by an older lease
// epoch) is treated as a crash leftover and reclaimed as failed.
const DEFAULT_STALE_RUNNING_MS = 30 * 60 * 1000
const RECENCY_HALF_LIFE_DAYS = 30
const DECAY_HALF_LIFE_DAYS = 30
const ARCHIVE_STRENGTH_FLOOR = 0.05
const MAX_GIST_LENGTH = 120
const TRUST_RANK = Object.freeze({ untrusted: 0, derived: 1, trusted_user: 2 })
const ORIGIN_TRUST_CEILING = Object.freeze({
  user_direct: 'trusted_user',
  system: 'trusted_user',
  agent_derived: 'derived',
  model_inference: 'derived',
  third_party_sensitive: 'untrusted',
  external_untrusted: 'untrusted',
})

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return fallback }
}

function clamp01(value, fallback = 0) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(1, Math.max(0, n))
}

function envBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return fallback
}

function envNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** Local calendar day `YYYY-MM-DD` (the one day-boundary helper). */
export function localDay(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * Minute of the local day, 0..1439. The comparison is against 1410 (23:30):
 * 00:30 is 30, which is < 1410, so it must never trigger (the bug this
 * helper exists to prevent is comparing against a bare `quietMinute=30`).
 */
export function localMinuteOfDay(ms = Date.now()) {
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

export const minuteOfDay = localMinuteOfDay

export function runKeyFor(subjectId, ms = Date.now()) {
  return `${subjectId}:${localDay(ms)}:${SLEEP_RUN_SUFFIX}`
}

/* -------------------------------------------------------------------------- */
/* Policy resolution + state cache + notice                                    */
/* -------------------------------------------------------------------------- */

/** Resolve the sleep policy: options > env > defaults. */
export function resolveSleepPolicy(options = {}, env = process.env) {
  const d = DEFAULT_SLEEP_POLICY
  const o = options ?? {}
  const pickBool = (key, envName) => {
    if (o[key] !== undefined) return envBool(o[key], d[key])
    return envBool(env?.[envName], d[key])
  }
  const pickNumber = (key, envName) => {
    if (o[key] !== undefined) return envNumber(o[key], d[key])
    return envNumber(env?.[envName], d[key])
  }
  const enabled = o.enabled !== undefined
    ? envBool(o.enabled, d.enabled)
    : (env?.LIFE_SLEEP_ENABLED !== undefined ? envBool(env.LIFE_SLEEP_ENABLED, d.enabled) : (o.defaultEnabled ?? d.enabled))
  return {
    enabled,
    quietMinuteOfDay: pickNumber('quietMinuteOfDay', 'LIFE_SLEEP_QUIET_MINUTE_OF_DAY'),
    idleMinMs: pickNumber('idleMinMs', 'LIFE_SLEEP_IDLE_MS'),
    maxRunsPerDay: pickNumber('maxRunsPerDay', 'LIFE_SLEEP_MAX_RUNS_PER_DAY'),
    maxCandidatesPerRun: pickNumber('maxCandidatesPerRun', 'LIFE_SLEEP_MAX_CANDIDATES_PER_RUN'),
    maxEntriesPerRun: pickNumber('maxEntriesPerRun', 'LIFE_SLEEP_MAX_ENTRIES_PER_RUN'),
    maxModelCallsPerRun: pickNumber('maxModelCallsPerRun', 'LIFE_SLEEP_MAX_MODEL_CALLS_PER_RUN'),
    maxSleepCallsPerDay: pickNumber('maxSleepCallsPerDay', 'LIFE_MODEL_BUDGET_MAX_SLEEP_CALLS_PER_DAY'),
    maxPriorEntryLossFraction: pickNumber('maxPriorEntryLossFraction', 'LIFE_SLEEP_MAX_PRIOR_LOSS'),
    minScore: pickNumber('minScore', 'LIFE_SLEEP_MIN_SCORE'),
    minRecallCount: pickNumber('minRecallCount', 'LIFE_SLEEP_MIN_RECALL_COUNT'),
    minUniqueQueryCount: pickNumber('minUniqueQueryCount', 'LIFE_SLEEP_MIN_UNIQUE_QUERIES'),
    mergeCosineThreshold: pickNumber('mergeCosineThreshold', 'LIFE_SLEEP_MERGE_COSINE'),
    preimageTtlDays: pickNumber('preimageTtlDays', 'LIFE_SLEEP_PREIMAGE_TTL_DAYS'),
    requireNotice: pickBool('requireNotice', 'LIFE_SLEEP_REQUIRE_NOTICE'),
  }
}

export function sleepStatePath(root) {
  return join(root, SLEEP_STATE_FILE)
}

function emptySleepState() {
  return {
    version: SLEEP_STATE_VERSION,
    lastSuccessDay: null,
    lastRunId: null,
    lastStatus: null,
    lastAttemptAt: null,
    consecutiveFailures: 0,
    cursor: {},
    noticeSeenAt: null,
    updatedAt: null,
  }
}

/**
 * Read `sleep-state.json` (cache only). A corrupt/unreadable file is reported
 * as `{ corrupt: true }` and the scheduler treats it as "already ran today"
 * (the DB `sleep_runs.run_key` + `sleep_watermarks` remain authoritative).
 */
export function readSleepState(root) {
  const path = sleepStatePath(root)
  if (!existsSync(path)) return { exists: false, corrupt: false, path, state: emptySleepState() }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { exists: true, corrupt: true, path, state: emptySleepState() }
  }
  if (!isPlainRecord(parsed) || parsed.version !== SLEEP_STATE_VERSION) {
    return { exists: true, corrupt: true, path, state: emptySleepState() }
  }
  const state = emptySleepState()
  for (const key of Object.keys(state)) {
    if (parsed[key] !== undefined && parsed[key] !== null) state[key] = parsed[key]
  }
  state.consecutiveFailures = Math.max(0, Math.floor(Number(parsed.consecutiveFailures) || 0))
  state.cursor = isPlainRecord(parsed.cursor) ? parsed.cursor : {}
  return { exists: true, corrupt: false, path, state }
}

/** Atomic 0600 write of the state cache, merging `patch` with the old state. */
export function writeSleepState(root, patch = {}, { now = Date.now() } = {}) {
  const current = readSleepState(root)
  const base = current.corrupt ? emptySleepState() : current.state
  const next = { ...base, ...patch, version: SLEEP_STATE_VERSION, updatedAt: now }
  if (!isPlainRecord(next.cursor)) next.cursor = {}
  writePrivateJsonAtomic(root, SLEEP_STATE_FILE, next)
  return next
}

/** Read whether the quiet-organize notice was seen (audit log is authoritative). */
export function readSleepNoticeSeen(store, subjectId = 'default', { root = null } = {}) {
  let noticeSeenAt = null
  try {
    if (store?.db && typeof store.db.prepare === 'function') {
      const row = store.db.prepare('SELECT created_at, payload_json FROM audit_log WHERE subject_id = ? AND event = ? ORDER BY created_at DESC LIMIT 1')
        .get(subjectId, SLEEP_NOTICE_EVENT)
      if (row) {
        noticeSeenAt = Number(row.created_at) || 0
        const payload = parseJson(row.payload_json, {})
        if (Number.isFinite(Number(payload?.notice_seen_at))) noticeSeenAt = Number(payload.notice_seen_at)
      }
    } else if (typeof store?.listAudit === 'function') {
      const row = store.listAudit(subjectId, 1000).find((item) => item.event === SLEEP_NOTICE_EVENT)
      if (row) noticeSeenAt = Number(row.created_at) || 0
    }
  } catch { noticeSeenAt = null }
  if (noticeSeenAt === null && root) {
    const cached = readSleepState(root)
    if (!cached.corrupt && cached.state.noticeSeenAt !== null) noticeSeenAt = Number(cached.state.noticeSeenAt)
  }
  return { seen: noticeSeenAt !== null, noticeSeenAt }
}

/** Record that the owner acknowledged the quiet-organize notice. */
export function markSleepNoticeSeen(store, subjectId = 'default', { now = Date.now(), root = null, actor = 'owner' } = {}) {
  const current = readSleepNoticeSeen(store, subjectId, { root: null })
  if (current.seen) {
    const patch = root ? writeSleepState(root, { noticeSeenAt: current.noticeSeenAt }, { now }) : null
    return { seen: true, noticeSeenAt: current.noticeSeenAt, recorded: false, ...(patch ? { state: patch } : {}) }
  }
  if (typeof store?.recordAudit === 'function') {
    store.recordAudit(subjectId, SLEEP_NOTICE_EVENT, { notice_seen_at: now, actor })
  }
  const state = root ? writeSleepState(root, { noticeSeenAt: now }, { now }) : null
  return { seen: true, noticeSeenAt: now, recorded: true, ...(state ? { state } : {}) }
}

/* -------------------------------------------------------------------------- */
/* Scheduling                                                                  */
/* -------------------------------------------------------------------------- */

function lifecycleSnapshot(store, subjectId) {
  try {
    if (typeof store?.getLifecycle !== 'function') return null
    const row = store.getLifecycle(subjectId)
    if (!row) return null
    return { state: row.state ?? null, epoch: row.epoch ?? null }
  } catch { return null }
}

/**
 * Decide whether a quiet-organize run may start.
 *
 * @returns {{run:false, reason:string} | {run:true, runKey:string, day:string, catchUp:boolean, trigger:string}}
 *
 * Reasons (FR-21 / §4): `disabled`, `not_active`, `already_ran`, `before_window`,
 * `not_idle`, `notice_required`, `budget_skip`.
 * `trigger === 'owner'` bypasses the idle requirement (manual run), never the
 * notice gate, the budget gate, the lifecycle gate or the daily run key.
 */
export function shouldRunSleep({
  now = Date.now(),
  state = null,
  policy = DEFAULT_SLEEP_POLICY,
  lifecycle = null,
  budget = null,
  noticeSeen = false,
  idleMs = Infinity,
  trigger = 'timer',
  subjectId = 'default',
  runsToday = null,
} = {}) {
  const p = { ...DEFAULT_SLEEP_POLICY, ...(policy ?? {}) }
  if (!p.enabled || Number(p.maxRunsPerDay) === 0) return { run: false, reason: 'disabled' }
  if (!lifecycle || lifecycle.state !== 'active') return { run: false, reason: 'not_active' }
  const day = localDay(now)
  const corrupt = state?.corrupt === true
  if (corrupt || state?.lastSuccessDay === day) return { run: false, reason: 'already_ran' }
  if (Number.isFinite(runsToday) && runsToday >= Number(p.maxRunsPerDay)) return { run: false, reason: 'already_ran' }
  if (trigger !== 'owner') {
    if (localMinuteOfDay(now) < Number(p.quietMinuteOfDay)) return { run: false, reason: 'before_window' }
    if (Number(idleMs) < Number(p.idleMinMs)) return { run: false, reason: 'not_idle' }
  }
  if (p.requireNotice && noticeSeen !== true) return { run: false, reason: 'notice_required' }
  if (budget && typeof budget.peek === 'function') {
    const peek = budget.peek({ phase: SLEEP_BUDGET_PHASE, now })
    if (peek && peek.allowed === false) return { run: false, reason: 'budget_skip', budget: peek }
  }
  return {
    run: true,
    runKey: runKeyFor(subjectId, now),
    day,
    catchUp: Boolean(state?.lastSuccessDay && state.lastSuccessDay < day),
    trigger,
  }
}

/* -------------------------------------------------------------------------- */
/* Core score / gates                                                          */
/* -------------------------------------------------------------------------- */

/**
 * FR-21 core score. Component values (all 0..1, read-only inputs):
 *  - relevance            = confidence (default 0)
 *  - frequency            = min(1, recall_count / 4)
 *  - queryDiversity       = min(1, unique_query_count / 4)
 *  - recency              = 0.5 ** (ageDays / 30)   (30d half-life)
 *  - consolidation        = min(1, distinct evidence episodes / 3)
 *  - richness             = min(1, content length / 120)
 * The three hard gates are checked separately by `passesCoreGate`; a high
 * score alone never upgrades an entry.
 */
export function coreScore(entry, { now = Date.now(), halfLifeDays = RECENCY_HALF_LIFE_DAYS } = {}) {
  const row = entry ?? {}
  const confidence = clamp01(row.confidence, 0)
  const recallCount = Math.max(0, Number(row.recall_count) || 0)
  const uniqueQueries = Math.max(0, Number(row.unique_query_count) || 0)
  const createdAt = Number.isFinite(Number(row.created_at)) ? Number(row.created_at) : now
  const ageDays = Math.max(0, (now - createdAt) / DAY_MS)
  const evidenceCount = dedupeEpisodeIds(row.evidence_refs_json).length
  const components = {
    relevance: confidence,
    frequency: Math.min(1, recallCount / 4),
    queryDiversity: Math.min(1, uniqueQueries / 4),
    recency: 0.5 ** (ageDays / halfLifeDays),
    consolidation: Math.min(1, evidenceCount / 3),
    richness: Math.min(1, String(row.content ?? '').length / MAX_GIST_LENGTH),
  }
  let score = 0
  for (const [key, weight] of Object.entries(CORE_SCORE_WEIGHTS)) score += weight * components[key]
  return { score: Math.min(1, Math.max(0, score)), components, weights: CORE_SCORE_WEIGHTS, evidenceCount }
}

/** `score >= minScore && recall_count >= minRecallCount && unique_query_count >= minUniqueQueryCount`. */
export function passesCoreGate(entry, { policy = DEFAULT_SLEEP_POLICY, now = Date.now() } = {}) {
  const p = { ...DEFAULT_SLEEP_POLICY, ...(policy ?? {}) }
  const scored = coreScore(entry, { now })
  const recallCount = Math.max(0, Number(entry?.recall_count) || 0)
  const uniqueQueryCount = Math.max(0, Number(entry?.unique_query_count) || 0)
  const gates = {
    score: scored.score >= Number(p.minScore),
    recallCount: recallCount >= Number(p.minRecallCount),
    uniqueQueryCount: uniqueQueryCount >= Number(p.minUniqueQueryCount),
  }
  return {
    pass: gates.score && gates.recallCount && gates.uniqueQueryCount,
    score: scored.score,
    components: scored.components,
    gates,
  }
}

/* -------------------------------------------------------------------------- */
/* Replay helpers: taint gate, evidence, cosine                                */
/* -------------------------------------------------------------------------- */

function envelopeOf(store, row) {
  if (!row) return null
  let envelope = null
  let sourceEnvelopeId = null
  if (row.__kind === 'candidate' || Object.hasOwn(row, 'payload_json')) {
    const candidate = row
    const payload = parseJson(candidate.payload_json, {})
    const episodeId = candidateEpisodeIds(candidate)[0] ?? null
    const episode = episodeId && typeof store?.getEpisode === 'function' ? store.getEpisode(episodeId) : null
    const resolved = resolveCandidateEnvelope(store, candidate, episode, isPlainRecord(payload) ? payload : {})
    envelope = resolved.envelope
    sourceEnvelopeId = resolved.sourceEnvelopeId
  } else if (row.source_envelope_id) {
    sourceEnvelopeId = row.source_envelope_id
    try {
      const found = typeof store?.getSourceEnvelope === 'function' ? store.getSourceEnvelope(row.source_envelope_id) : null
      envelope = found ? normalizeEnvelope(found) : null
    } catch { envelope = null }
  } else {
    // Entries without a source envelope may still be traced through their
    // evidence episodes' envelopes (capture convention: episode.source_id).
    const episodeId = dedupeEpisodeIds(row.evidence_refs_json)[0] ?? null
    if (episodeId && typeof store?.getEpisode === 'function' && typeof store?.getSourceEnvelope === 'function') {
      try {
        const episode = store.getEpisode(episodeId)
        const found = episode?.source_id ? store.getSourceEnvelope(episode.source_id) : null
        envelope = found ? normalizeEnvelope(found) : null
      } catch { envelope = null }
    }
  }
  return { envelope: envelope ?? null, sourceEnvelopeId }
}

/**
 * Structured taint gate. `trust=untrusted` or `origin_type=system` (and, per
 * C-10, a missing envelope) are excluded BEFORE the prompt — counted in
 * `gated_out`, never scored down.
 */
export function sleepTaint(store, row, kind = 'candidate') {
  const probe = { ...(row ?? {}), __kind: kind }
  const { envelope, sourceEnvelopeId } = envelopeOf(store, probe)
  if (!envelope || !envelope.origin_type || !envelope.trust_level) {
    return { gated: true, reason: 'envelope_missing', trust: 'untrusted', origin: null, sourceEnvelopeId }
  }
  const origin = envelope.origin_type
  const declared = TRUST_RANK[envelope.trust_level]
  if (declared === undefined) return { gated: true, reason: 'envelope_missing', trust: 'untrusted', origin, sourceEnvelopeId }
  if (origin === 'system') return { gated: true, reason: 'system_origin', trust: envelope.trust_level, origin, sourceEnvelopeId }
  const ceiling = ORIGIN_TRUST_CEILING[origin] ?? 'untrusted'
  const effective = (TRUST_RANK[ceiling] ?? 0) < declared ? ceiling : envelope.trust_level
  if (effective === 'untrusted') return { gated: true, reason: 'untrusted_source', trust: effective, origin, sourceEnvelopeId }
  return { gated: false, reason: null, trust: effective, origin, sourceEnvelopeId }
}

function candidateEpisodeIds(candidate) {
  const payload = parseJson(candidate?.payload_json, {})
  const ids = []
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) ids.push(value)
  }
  add(candidate?.episode_id)
  add(candidate?.episodeId)
  add(candidate?.source_ref)
  add(candidate?.sourceRef)
  if (isPlainRecord(payload)) {
    add(payload.episode_id)
    add(payload.episodeId)
    add(payload.source_ref)
    add(payload.sourceRef)
    if (Array.isArray(payload.episodeIds)) for (const id of payload.episodeIds) add(id)
  }
  return ids
}

function entryEpisodeIds(entry) {
  return dedupeEpisodeIds(entry?.evidence_refs_json)
}

function textVector(text) {
  const tokens = tokenize(String(text ?? ''))
  const counts = new Map()
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}

function vectorCosine(a, b) {
  let dot = 0
  let normA = 0
  let normB = 0
  for (const [key, value] of a) {
    normA += value * value
    const other = b.get(key)
    if (other !== undefined) dot += value * other
  }
  for (const value of b.values()) normB += value * value
  if (!(normA > 0) || !(normB > 0)) return 0
  return dot / Math.sqrt(normA * normB)
}

function entryCosine(store, a, b, cache) {
  const embeddings = (entry) => {
    if (cache.has(entry.id)) return cache.get(entry.id)
    let rows = []
    try {
      if (typeof store?.loadEmbeddings === 'function') {
        rows = store.loadEmbeddings({ ownerType: 'memory_entry', ownerId: entry.id, skipInvalid: true })
      }
    } catch { rows = [] }
    const usable = Array.isArray(rows) ? rows.filter((row) => row && row.vector && Number.isFinite(Number(row.dim))) : []
    cache.set(entry.id, usable)
    return usable
  }
  const left = embeddings(a)
  const right = embeddings(b)
  for (const one of left) {
    for (const two of right) {
      if (one.model === two.model && Number(one.dim) === Number(two.dim)) {
        const stored = cosine(one.vector, two.vector)
        if (Number.isFinite(stored)) return { cosine: stored, source: 'embedding' }
      }
    }
  }
  // Fallback for entries that have no vector yet: deterministic bigram cosine.
  return { cosine: vectorCosine(textVector(a.content), textVector(b.content)), source: 'tokens' }
}

/* -------------------------------------------------------------------------- */
/* Promptable summaries + model output validation                              */
/* -------------------------------------------------------------------------- */

function shortText(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function opReason(rejected, reason) {
  rejected.by_reason[reason] = (rejected.by_reason[reason] ?? 0) + 1
}

/**
 * Validate raw model output into executable operations without throwing.
 * Only `{op, targetId?, sourceIds, gist?}` objects are accepted; everything
 * else is counted in `rejected.by_reason` and ignored.
 */
export function validateAbstractOps(rawOps, {
  candidates = [], entries = [], store = null, rejected = null, proposedMerges = null,
} = {}) {
  const out = { ops: [], rejected: rejected ?? { by_reason: {} }, proposed_merges: proposedMerges ?? [] }
  if (!Array.isArray(rawOps)) {
    out.rejected.by_reason.invalid_output = (out.rejected.by_reason.invalid_output ?? 0) + 1
    return out
  }
  const candidateMap = new Map(candidates.map((row) => [row.id, row]))
  const entryMap = new Map(entries.map((row) => [row.id, row]))
  for (const raw of rawOps) {
    if (!isPlainRecord(raw)) { opReason(out.rejected, 'invalid_op'); continue }
    const op = typeof raw.op === 'string' ? raw.op : null
    if (!['add', 'merge', 'supersede'].includes(op)) { opReason(out.rejected, 'invalid_op'); continue }
    const sourceIds = Array.isArray(raw.sourceIds) ? [...new Set(raw.sourceIds.filter((id) => typeof id === 'string' && id.length > 0))] : []
    if (sourceIds.length === 0) { opReason(out.rejected, 'missing_source'); continue }
    const missing = sourceIds.filter((id) => !candidateMap.has(id) && !entryMap.has(id))
    if (missing.length > 0) { opReason(out.rejected, 'missing_source'); continue }
    const targetId = typeof raw.targetId === 'string' && raw.targetId.length > 0 ? raw.targetId : null
    if (op !== 'add') {
      if (!targetId || !entryMap.has(targetId)) { opReason(out.rejected, 'invalid_target'); continue }
      // Conflict pairs are never auto merged/superseded: nominate them.
      const target = entryMap.get(targetId)
      let conflict = null
      for (const id of sourceIds) {
        if (id === targetId) continue
        const sourceRow = entryMap.get(id) ?? candidateMap.get(id)
        const conflictValue = conflictReason(target.content, sourceRow?.content)
        if (conflictValue) { conflict = conflictValue; break }
      }
      if (conflict) {
        out.proposed_merges.push({ ids: [targetId, ...sourceIds], reason: conflict, needs_review: true, source: 'model' })
        opReason(out.rejected, 'needs_review')
        continue
      }
    }
    // Independent-episode evidence: one episode counts once no matter how
    // many candidates were extracted from it.
    const episodeIds = new Set()
    for (const id of sourceIds) {
      const candidate = candidateMap.get(id)
      if (candidate) { for (const episodeId of candidateEpisodeIds(candidate)) episodeIds.add(episodeId) }
      const entry = entryMap.get(id)
      if (entry) { for (const episodeId of entryEpisodeIds(entry)) episodeIds.add(episodeId) }
    }
    const independent = [...episodeIds]
    if (op === 'add') {
      if (independent.length < 1) { opReason(out.rejected, 'insufficient_independent_evidence'); continue }
      let gist = typeof raw.gist === 'string' ? raw.gist.trim() : null
      let gistValid = false
      if (gist) {
        if (independent.length < 2) {
          // A gist is a derived summary: fewer than two distinct episode
          // proofs rejects the whole gist op (no silent fallback to original).
          opReason(out.rejected, 'insufficient_independent_evidence')
          continue
        }
        const gistIssues = []
        if (gist.length > MAX_GIST_LENGTH) gistIssues.push('gist_too_long')
        if (looksLikeSystemText(gist)) gistIssues.push('system_text')
        if (isInstructionLike(gist)) gistIssues.push('instruction_like')
        if (!scanAttachmentCoercion(gist).ok) gistIssues.push('attachment_language')
        if (gistIssues.length === 0) gistValid = true
        else {
          // Fall back to adding the ORIGINAL source text (no gist).
          for (const reason of gistIssues) opReason(out.rejected, reason)
        }
      }
      out.ops.push({
        op: 'add', sourceIds, episodeIds: independent, gist: gistValid ? gist : null,
        derivation: gistValid ? 'derived_summary' : 'direct',
        injectable: gistValid ? 0 : 1,
        fallback_gist: Boolean(gist) && !gistValid,
      })
      continue
    }
    if (op === 'merge') {
      out.ops.push({ op: 'merge', targetId, sourceIds, episodeIds: independent })
      continue
    }
    // supersede: code assembles the new body from the sources (never the
    // model); it still needs at least one independent episode.
    if (independent.length < 1) { opReason(out.rejected, 'insufficient_independent_evidence'); continue }
    out.ops.push({ op: 'supersede', targetId, sourceIds, episodeIds: independent })
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* Deterministic merge nominations                                             */
/* -------------------------------------------------------------------------- */

function deterministicMergePlan({ entries, store, policy, proposedMerges }) {
  const groups = new Map()
  for (const row of entries) {
    const key = row.content_hash ?? contentHash(row.content)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  const duplicateGroups = []
  const mergedIds = new Set()
  for (const [hash, rows] of groups) {
    if (rows.length < 2) continue
    // Identical content hash is never a conflict (same text).
    const [target, ...rest] = rows
    duplicateGroups.push({ targetId: target.id, mergedIds: rest.map((row) => row.id), contentHash: hash })
    for (const row of rest) mergedIds.add(row.id)
  }
  const cache = new Map()
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i]
      const b = entries[j]
      if (mergedIds.has(a.id) || mergedIds.has(b.id)) continue
      const conflict = conflictReason(a.content, b.content)
      if (conflict) {
        proposedMerges.push({ ids: [a.id, b.id], reason: conflict, needs_review: true, source: 'deterministic' })
        continue
      }
      if (normalizeKind(a.kind) !== normalizeKind(b.kind)) continue
      const { cosine: similarity, source } = entryCosine(store, a, b, cache)
      if (similarity >= Number(policy.mergeCosineThreshold)) {
        proposedMerges.push({ ids: [a.id, b.id], reason: 'cosine_similarity', cosine: Math.round(similarity * 1000) / 1000, source, needs_review: false })
      }
    }
  }
  return { duplicateGroups, mergedIds }
}

/* -------------------------------------------------------------------------- */
/* Sweep                                                                       */
/* -------------------------------------------------------------------------- */

function buildAuditTail(fn) {
  try { fn() } catch { /* audit must never break the sweep */ }
}

function parseCursor(row) {
  const cursor = parseJson(row?.cursor_json, {})
  return isPlainRecord(cursor) ? cursor : {}
}

function cursorKey(row) {
  if (!row) return null
  return { created_at: Number(row.created_at), id: row.id }
}

function mergeCursor(existing, updates) {
  const out = { ...(isPlainRecord(existing) ? existing : {}) }
  for (const [key, value] of Object.entries(updates)) {
    const prior = out[key]
    if (!value) continue
    if (!prior || value.created_at > prior.created_at || (value.created_at === prior.created_at && value.id > prior.id)) {
      out[key] = value
    }
  }
  return out
}

function receiptParse(row) {
  if (!row) return null
  const parsed = { ...row }
  for (const key of [
    'cursor_json', 'old_ids_json', 'new_ids_json', 'model_attempts_json', 'conflicts_json',
    'phases_json', 'input_json', 'gates_json', 'decisions_json', 'rejected_json',
    'proposed_merges_json', 'budget_json',
  ]) {
    if (typeof parsed[key] === 'string') parsed[key] = parseJson(parsed[key], key.endsWith('json') ? {} : null)
    parsed[key.replace(/_json$/, '')] = parsed[key]
  }
  parsed.fallback_used = Number(parsed.fallback_used) === 1
  return parsed
}

/** Normalize a receipt row into a public, text-free shape (API/CLI output). */
export function sanitizeSleepReceipt(row) {
  const parsed = receiptParse(row)
  if (!parsed) return null
  return {
    runId: parsed.run_id,
    runKey: parsed.run_key,
    subjectId: parsed.subject_id,
    epoch: parsed.epoch,
    status: parsed.status,
    windowStart: parsed.window_start,
    windowEnd: parsed.window_end,
    cursor: parsed.cursor_json ?? {},
    watermarkBefore: parsed.watermark_before,
    watermarkAfter: parsed.watermark_after,
    oldIds: parsed.old_ids_json ?? [],
    newIds: parsed.new_ids_json ?? [],
    beforeCount: parsed.before_count,
    afterCount: parsed.after_count,
    lossFraction: parsed.loss_fraction,
    fallbackUsed: Number(parsed.fallback_used) === 1,
    modelAttempts: parsed.model_attempts_json ?? [],
    conflicts: parsed.conflicts_json ?? [],
    phases: parsed.phases_json ?? {},
    input: parsed.input_json ?? {},
    gates: parsed.gates_json ?? {},
    decisions: parsed.decisions_json ?? {},
    rejected: parsed.rejected_json ?? {},
    proposedMerges: parsed.proposed_merges_json ?? [],
    preimageId: parsed.preimage_id,
    leaseEpoch: parsed.lease_epoch,
    budget: parsed.budget_json ?? {},
    startedAt: parsed.started_at,
    finishedAt: parsed.finished_at,
    error: parsed.error,
  }
}

function summarizeOperationList(ops) {
  const counts = { add: 0, merge: 0, supersede: 0 }
  for (const op of ops ?? []) counts[op.op] = (counts[op.op] ?? 0) + 1
  return counts
}

/**
 * Run one quiet-organize sweep (FR-21).
 *
 * @param {object} core  LifeCore-like `{ store, model, budget, now }` (any may be null except store)
 * @param {object} options
 * @param {boolean} [options.dryRun]  zero writes, zero model calls
 * @param {object} [options.lease]    WriterLease (released around the model wait)
 * @param {number|Function} [options.now]
 * @param {string} [options.runKey]
 * @param {'timer'|'startup'|'owner'|'manual'} [options.trigger]
 * @param {string} [options.subjectId]
 * @param {object} [options.policy]   overrides DEFAULT_SLEEP_POLICY
 * @param {object} [options.model]    override core.model
 * @param {object} [options.budget]   override core.budget
 * @param {object} [options.egressCoverage] shared `background_sleep` gate
 * @param {string} [options.stateRoot] write sleep-state.json cache here
 */
export async function runSleepSweep(core, options = {}) {
  const store = core?.store
  if (!store) throw new Error('runSleepSweep requires core.store')
  const policy = { ...DEFAULT_SLEEP_POLICY, ...(options.policy ?? {}) }
  const subjects = options.subjectId ?? 'default'
  const trigger = options.trigger ?? 'timer'
  const nowValue = typeof options.now === 'function' ? options.now() : options.now
  const now = Number.isFinite(nowValue) ? nowValue : (typeof core.now === 'function' ? core.now() : Date.now())
  const dryRun = options.dryRun === true
  const day = localDay(now)
  const runKey = options.runKey ?? runKeyFor(subjects, now)
  const stateRoot = options.stateRoot ?? null
  const budget = options.budget ?? core.budget ?? null
  const model = options.model ?? core.model ?? null
  const egressCoverage = options.egressCoverage ?? core.egressCoverage ?? null
  const lease = options.lease ?? null
  const lifecycle = lifecycleSnapshot(store, subjects)
  const epoch = Number(lifecycle?.epoch ?? 0)

  const wmBefore = typeof store.getSleepWatermarks === 'function' ? store.getSleepWatermarks(subjects) : null
  const cursorBefore = parseCursor(wmBefore)
  const watermarkBefore = Number.isFinite(Number(wmBefore?.watermark_ts)) ? Number(wmBefore.watermark_ts) : null

  const baseRejected = { by_reason: {} }
  const baseProposed = []

  // ---------------------------------------------------------------------- //
  // Stage 1: replay (read-only)                                             //
  // ---------------------------------------------------------------------- //
  const candidateRows = store.listCandidatesAfter(subjects, {
    afterCreatedAt: cursorBefore.candidates?.created_at ?? null,
    afterId: cursorBefore.candidates?.id ?? null,
    limit: policy.maxCandidatesPerRun,
    statuses: ['candidate'],
  })
  const isLiveEntry = (row) => {
    try {
      return typeof store._entryEvidenceLive !== 'function' || store._entryEvidenceLive(row)
    } catch { return true }
  }
  const entryRows = store.listMemoryEntriesAfter(subjects, {
    afterCreatedAt: cursorBefore.entries?.created_at ?? null,
    afterId: cursorBefore.entries?.id ?? null,
    limit: policy.maxEntriesPerRun,
    status: 'active',
  }).filter(isLiveEntry)
  const traceRows = store.listRecallTracesAfter({
    afterCreatedAt: cursorBefore.traces?.created_at ?? null,
    afterId: cursorBefore.traces?.id ?? null,
    limit: 100,
  })

  const gates = {
    gated_out: 0,
    gated_by_reason: { envelope_missing: 0, system_origin: 0, untrusted_source: 0 },
    taint: {},
  }
  const eligibleCandidates = []
  for (const row of candidateRows) {
    const taint = sleepTaint(store, row, 'candidate')
    if (taint.gated) {
      gates.gated_out += 1
      gates.gated_by_reason[taint.reason] = (gates.gated_by_reason[taint.reason] ?? 0) + 1
      gates.taint[row.id] = taint.reason
      continue
    }
    if (looksLikeSystemText(row.content) || isInstructionLike(row.content)) {
      gates.gated_out += 1
      gates.gated_by_reason.system_text = (gates.gated_by_reason.system_text ?? 0) + 1
      gates.taint[row.id] = 'system_text'
      continue
    }
    eligibleCandidates.push(row)
  }
  const eligibleEntries = []
  for (const row of entryRows) {
    const taint = sleepTaint(store, row, 'entry')
    if (taint.gated) {
      gates.gated_out += 1
      gates.gated_by_reason[taint.reason] = (gates.gated_by_reason[taint.reason] ?? 0) + 1
      gates.taint[row.id] = taint.reason
      continue
    }
    eligibleEntries.push(row)
  }

  const oldRows = store.listActiveMemoryEntries(subjects).filter(isLiveEntry)
  const oldIds = oldRows.map((row) => row.id)
  const oldVersions = new Map(oldRows.map((row) => [row.id, Number(row.version ?? 1)]))
  const snapshotRows = oldRows.map((row) => ({ ...row }))
  const snapshotJson = JSON.stringify(snapshotRows)

  const input = {
    candidates_seen: candidateRows.length,
    entries_seen: entryRows.length,
    traces_seen: traceRows.length,
    candidates_eligible: eligibleCandidates.length,
    entries_eligible: eligibleEntries.length,
    window_start: Number.isFinite(Number(wmBefore?.last_success_at)) ? Number(wmBefore.last_success_at) : null,
    window_end: now,
    trigger,
  }
  const cursorAfter = mergeCursor(cursorBefore, {
    candidates: cursorKey(candidateRows[candidateRows.length - 1]),
    entries: cursorKey(entryRows[entryRows.length - 1]),
    traces: cursorKey(traceRows[traceRows.length - 1]),
  })
  const maximumProcessedAt = Math.max(
    ...candidateRows.map((row) => Number(row.created_at) || 0),
    ...entryRows.map((row) => Number(row.created_at) || 0),
    ...traceRows.map((row) => Number(row.created_at) || 0),
    watermarkBefore ?? 0,
  )
  const watermarkAfter = Number.isFinite(maximumProcessedAt) ? maximumProcessedAt : watermarkBefore

  // ---------------------------------------------------------------------- //
  // Stage 2: deterministic merge (nominations) + conflict pairs             //
  // ---------------------------------------------------------------------- //
  const proposedMerges = [...baseProposed]
  const { duplicateGroups } = deterministicMergePlan({
    entries: eligibleEntries, store, policy, proposedMerges,
  })

  // ---------------------------------------------------------------------- //
  // Dry-run: plan only, no model, no writes                                 //
  // ---------------------------------------------------------------------- //
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      status: 'planned',
      runKey,
      day,
      trigger,
      cursor: { before: cursorBefore, after: cursorAfter },
      watermark: { before: watermarkBefore, after: watermarkAfter },
      input,
      gates,
      oldIds,
      before_count: oldIds.length,
      decisions: {
        deterministic_merges: duplicateGroups,
        deterministic_merge_count: duplicateGroups.reduce((sum, group) => sum + group.mergedIds.length, 0),
      },
      proposed_merges: proposedMerges,
      rejected: baseRejected,
      budget: budget ? { peek: typeof budget.peek === 'function' ? budget.peek({ phase: SLEEP_BUDGET_PHASE, now }) : null } : null,
      would_call_model: Boolean(model && typeof model.abstract === 'function' && policy.maxModelCallsPerRun > 0),
      would_model_calls: Math.min(policy.maxModelCallsPerRun, 1),
    }
  }

  // ---------------------------------------------------------------------- //
  // Budget pre-check: exhausted budget means no call and NO write at all.   //
  // ---------------------------------------------------------------------- //
  if (budget && typeof budget.peek === 'function') {
    const peek = budget.peek({ phase: SLEEP_BUDGET_PHASE, now })
    if (peek && peek.allowed === false) {
      return {
        ok: false,
        persisted: false,
        status: 'skipped_budget',
        reason: 'budget_skip',
        runKey,
        day,
        trigger,
        budget: peek,
        stages: { replay: input, merge: { proposed_merges: proposedMerges.length } },
      }
    }
  }

  // Housekeeping (real runs only; dry-run stays zero-write): expired preimage
  // mirrors are removed, canonical rows/receipts are never touched.
  try {
    if (typeof store.pruneSleepPreimages === 'function') store.pruneSleepPreimages({ now, subjectId: subjects })
  } catch { /* housekeeping must never block the sweep */ }

  // ---------------------------------------------------------------------- //
  // Claim the unique run key (concurrent triggers mutually exclude)         //
  // ---------------------------------------------------------------------- //
  let runId = options.runId ?? `sleep:${randomUUID()}`
  let retryCount = 0
  let claimRow = null
  if (options.skipReceiptInsert === true) {
    claimRow = store.getSleepRun(runId)
  } else {
    const claim = store.insertSleepRunIfAbsent({
      run_id: runId,
      run_key: runKey,
      subject_id: subjects,
      epoch: Math.max(1, epoch),
      status: 'running',
      window_start: input.window_start ?? 0,
      window_end: now,
      cursor_json: cursorBefore,
      watermark_before: watermarkBefore,
      old_ids_json: [],
      phases_json: {},
      input_json: input,
      gates_json: gates,
      decisions_json: {},
      rejected_json: baseRejected,
      proposed_merges_json: proposedMerges,
      started_at: now,
      lease_epoch: lease ? Number(lease.epoch ?? 0) : 0,
    })
    if (!claim.inserted) {
      let existing = claim.row
      // A3 (v0.8 audit): a run left in `running` by a crash (process killed
      // mid-sweep) must not block the rest of the day with 409. Reclaim it as
      // failed when its start is older than the stale threshold OR the lease
      // epoch that wrote it is older than the current writer's epoch; the
      // normal failed-run retry path below then allows one same-day retry.
      const startedAt = Number(existing?.started_at ?? existing?.created_at ?? 0)
      const staleMs = Number.isFinite(Number(options.staleRunningMs))
        ? Number(options.staleRunningMs)
        : DEFAULT_STALE_RUNNING_MS
      const staleByAge = startedAt > 0 && now - startedAt > staleMs
      const staleByLease = Boolean(lease) && existing?.lease_epoch !== null && existing?.lease_epoch !== undefined
        && Number(existing.lease_epoch) < Number(lease.epoch ?? 0)
      if (existing?.status === 'running' && (staleByAge || staleByLease)) {
        store.updateSleepRun(existing.run_id, {
          status: 'failed',
          finished_at: Math.max(now, Date.now()),
          error: 'stale_running_reclaimed',
          phases_json: { replay: { ok: true }, merge: { ok: true }, abstract: { ok: false, reason: 'stale_running_reclaimed' } },
        })
        buildAuditTail(() => store.recordAudit(subjects, 'sleep_failed', {
          runId: existing.run_id, runKey, error: 'stale_running_reclaimed',
        }))
        existing = { ...existing, status: 'failed' }
      }
      const persistFailure = existing?.status === 'failed'
      const priorRetry = Number(parseJson(existing?.input_json, {})?.retryCount ?? 0)
      if (persistFailure && priorRetry < 1) {
        runId = existing.run_id
        retryCount = priorRetry + 1
        claimRow = store.updateSleepRun(runId, {
          status: 'running',
          epoch: Math.max(1, epoch),
          window_start: input.window_start ?? 0,
          window_end: now,
          cursor_json: cursorBefore,
          watermark_before: watermarkBefore,
          phases_json: {},
          input_json: { ...input, retryCount },
          gates_json: gates,
          decisions_json: {},
          rejected_json: baseRejected,
          proposed_merges_json: proposedMerges,
          old_ids_json: [],
          new_ids_json: [],
          model_attempts_json: [],
          conflicts_json: [],
          before_count: null,
          after_count: null,
          loss_fraction: null,
          fallback_used: 0,
          preimage_id: null,
          started_at: existing.started_at,
          finished_at: null,
          error: null,
          lease_epoch: lease ? Number(lease.epoch ?? 0) : 0,
        })
      } else {
        return {
          ok: false,
          persisted: true,
          duplicate: true,
          code: 'SLEEP_ALREADY_RUNNING',
          status: existing?.status ?? 'running',
          runId: existing?.run_id ?? null,
          runKey,
        }
      }
    } else {
      claimRow = claim.row
      runId = claim.row.run_id
    }
  }

  const finishFailed = (error, extra = {}) => {
    const message = String(error?.message ?? error ?? 'sleep_failed').slice(0, 500)
    const failed = store.updateSleepRun(runId, {
      status: 'failed',
      finished_at: Math.max(now, Date.now()),
      error: message,
      phases_json: { replay: { ok: true }, merge: { ok: true }, abstract: { ok: false } },
      ...extra,
    })
    buildAuditTail(() => store.recordAudit(subjects, 'sleep_failed', { runId, runKey, error: message }))
    buildAuditTail(() => {
      if (stateRoot) writeSleepState(stateRoot, {
        lastRunId: runId, lastStatus: 'failed',
        consecutiveFailures: (readSleepState(stateRoot).state.consecutiveFailures ?? 0) + 1,
        cursor: cursorBefore, lastAttemptAt: now,
      }, { now })
    })
    return { ok: false, persisted: true, status: 'failed', runId, runKey, receipt: failed, error: message }
  }

  // ---------------------------------------------------------------------- //
  // Stage 3: abstract (model only decides operations; wait is unleased)     //
  // ---------------------------------------------------------------------- //
  const modelAttempts = []
  let modelOps = []
  let modelAbort = null
  // G3 (v0.8 audit): count calls that actually reached the model and calls
  // that produced a valid response. If at least one call was made and none
  // succeeded, the sweep fails instead of reporting a successful no-op.
  let modelCallsMade = 0
  let modelOk = 0
  let budgetUsed = { calls: 0, tokens: 0 }
  const summaries = {
    candidates: eligibleCandidates.map((row) => ({
      id: row.id, kind: row.kind, content: row.content, summary: shortText(row.content), episodeIds: candidateEpisodeIds(row),
    })),
    entries: eligibleEntries.map((row) => ({
      id: row.id, kind: row.kind, content: row.content, summary: shortText(row.content), episodeIds: entryEpisodeIds(row), tier: row.tier,
    })),
  }

  if (model && typeof model.abstract === 'function' && Number(policy.maxModelCallsPerRun) > 0) {
    const batchVersionSnapshot = new Map(eligibleEntries.map((row) => [row.id, Number(row.version ?? 1)]))
    const maxAttempts = Math.max(0, Math.floor(Number(policy.maxModelCallsPerRun) || 0))
    const leaseTtlMs = Number(lease?.ttlMsActive || lease?.defaultTtlMs || 15000)
    let attempt = 0
    while (attempt < maxAttempts) {
      attempt += 1
      const preCallTokens = estimateTokens(summaries)
      // Egress gate FIRST: a denied surface never charges the sleep budget.
      if (egressCoverage && typeof egressCoverage.decide === 'function') {
        let decision = null
        try {
          decision = egressCoverage.decide({
            surface: 'background_sleep',
            mode: options.egressMode ?? 'record',
            units: [{ id: 'sleep_input', text: JSON.stringify(summaries), originType: 'agent_derived', trustLevel: 'derived', sensitivity: 'normal', sourceKind: 'agent_derived' }],
          })
        } catch (error) {
          decision = { allowed: false, reason: 'GATE_INTERNAL_ERROR', detail: String(error?.message ?? error) }
        }
        if (!decision || decision.allowed === false) {
          modelAttempts.push({ attempt, allowed: false, calls: 0, reason: decision?.reason ?? 'egress_denied' })
          break
        }
      }
      let budgetGate = null
      if (budget && typeof budget.tryConsume === 'function') {
        const reservation = budget.tryConsume({ phase: SLEEP_BUDGET_PHASE, tokens: preCallTokens, now })
        if (!reservation || reservation.allowed === false) {
          modelAttempts.push({ attempt, allowed: false, calls: 0, reason: reservation?.reason ?? 'budget_exceeded' })
          break
        }
        budgetGate = reservation
      }

      // Model wait is OUTSIDE any transaction and holds NO write lease.
      let released = false
      if (lease && typeof lease.release === 'function' && lease.held) {
        try { lease.release(); released = true } catch { released = false }
      }
      let rawResult = null
      let callError = null
      try {
        rawResult = await model.abstract({ candidates: summaries.candidates, entries: summaries.entries })
      } catch (error) {
        callError = error
      }
      modelCallsMade += 1
      if (budgetGate && typeof budget.settle === 'function') {
        const usageTokens = tokensFromUsage(model?.lastUsage)
        budget.settle(budgetGate.ticket, usageTokens ?? preCallTokens, { now })
      }
      budgetUsed = { calls: budgetUsed.calls + 1, tokens: budgetUsed.tokens + (tokensFromUsage(model?.lastUsage) ?? preCallTokens) }

      if (released) {
        try {
          await lease.acquire({ waitMs: options.leaseWaitMs ?? 2000, ttlMs: leaseTtlMs, autoRenew: true, renewIntervalMs: Math.max(50, Math.floor(leaseTtlMs / 3)) })
        } catch (error) {
          modelAttempts.push({ attempt, ok: false, calls: 1, reason: 'lease_unavailable', error: String(error?.message ?? error).slice(0, 200) })
          modelAbort = { status: 'failed', error: `lease_unavailable: ${String(error?.message ?? error).slice(0, 200)}`, reason: 'lease_unavailable' }
          break
        }
      }
      if (lease && typeof lease.assertHeld === 'function') {
        try { lease.assertHeld() } catch (error) {
          modelAttempts.push({ attempt, ok: false, calls: 1, reason: 'lease_lost', error: String(error?.message ?? error).slice(0, 200) })
          modelAbort = { status: 'failed', error: `lease_lost: ${String(error?.message ?? error).slice(0, 200)}`, reason: 'lease_lost' }
          break
        }
      }
      if (callError) {
        modelAttempts.push({ attempt, ok: false, calls: 1, reason: 'model_error', error: String(callError?.message ?? callError).slice(0, 200) })
        continue // retry, still charged
      }
      // Lifecycle active + epoch re-check after the wait.
      const afterLifecycle = lifecycleSnapshot(store, subjects)
      if (!afterLifecycle || afterLifecycle.state !== 'active'
          || (lifecycle && lifecycle.epoch !== null && lifecycle.epoch !== undefined && afterLifecycle.epoch !== lifecycle.epoch)) {
        modelAttempts.push({ attempt, ok: true, calls: 1, reason: 'aborted_lifecycle' })
        modelAbort = { status: 'aborted_lifecycle', error: 'lifecycle_not_active', reason: 'aborted_lifecycle' }
        break
      }
      // Entry version re-check for the batch (a later correction must win).
      const changed = []
      for (const [id, version] of batchVersionSnapshot) {
        const current = store.getMemoryEntry(id)
        if (!current || Number(current.version) !== Number(version)) changed.push(id)
      }
      if (changed.length > 0) {
        modelAttempts.push({ attempt, ok: true, calls: 1, reason: 'version_changed' })
        modelAbort = { status: 'aborted_lifecycle', error: 'version_changed', reason: 'version_changed' }
        break
      }
      const validated = validateAbstractOps(rawResult, {
        candidates: eligibleCandidates, entries: eligibleEntries, store, rejected: baseRejected, proposedMerges,
      })
      if (!Array.isArray(rawResult)) {
        // v2.20: a reply that is not a JSON array (prose / unparsable) is NOT a
        // usable answer. Count it as invalid_output and retry within
        // maxModelCallsPerRun instead of ending the run with zero ops while
        // occupying the day's run key.
        modelAttempts.push({ attempt, ok: false, calls: 1, reason: 'invalid_output' })
        if (attempt < maxAttempts) continue
        break
      }
      modelAttempts.push({ attempt, ok: true, calls: 1, reason: 'ok' })
      modelOk += 1
      modelOps = validated.ops
      break // one successful abstract call is enough
    }
  }

  // G3 (v0.8 audit): a model that was called but never answered leaves
  // `modelOps = []`; treating that as `succeeded` would occupy the day's run
  // key, skip the failure retry path and hide a dead model. Fail the run
  // (audit `sleep_failed`, no watermark/lastSuccessDay advance, retryable).
  if (!modelAbort && modelCallsMade > 0 && modelOk === 0) {
    return finishFailed(new Error('model_all_attempts_failed'), {
      model_attempts_json: modelAttempts,
      budget_json: { used: budgetUsed },
      input_json: { ...input, retryCount },
      gates_json: gates,
      rejected_json: baseRejected,
      proposed_merges_json: proposedMerges,
      phases_json: { replay: { ok: true }, merge: { ok: true }, abstract: { ok: false, reason: 'model_all_attempts_failed' } },
    })
  }

  if (modelAbort) {
    const aborted = store.updateSleepRun(runId, {
      status: modelAbort.status === 'failed' ? 'failed' : 'aborted_lifecycle',
      finished_at: Math.max(now, Date.now()),
      error: modelAbort.error,
      model_attempts_json: modelAttempts,
      budget_json: { used: budgetUsed },
      phases_json: { replay: { ok: true }, merge: { ok: true }, abstract: { ok: false, reason: modelAbort.reason } },
      input_json: { ...input, retryCount },
      gates_json: gates,
      rejected_json: baseRejected,
      proposed_merges_json: proposedMerges,
    })
    buildAuditTail(() => store.recordAudit(subjects, 'sleep_aborted', { runId, runKey, reason: modelAbort.reason }))
    return {
      ok: false, persisted: true, status: aborted.status, runId, runKey, receipt: aborted,
      error: modelAbort.error, reason: modelAbort.reason,
    }
  }

  // ---------------------------------------------------------------------- //
  // Stage 4/5: apply (single transaction) with preimage + loss fallback      //
  // ---------------------------------------------------------------------- //
  const newEntryIds = []
  for (const op of modelOps) {
    if (op.op === 'add' || op.op === 'supersede') newEntryIds.push(`entry:${randomUUID()}`)
  }
  const preimageId = `preimage:${randomUUID()}`
  const preimageExpiresAt = now + Math.max(0, Number(policy.preimageTtlDays) || 0) * DAY_MS
  const sourceMap = new Map()
  for (const row of eligibleCandidates) sourceMap.set(row.id, { kind: 'candidate', row })
  for (const row of eligibleEntries) sourceMap.set(row.id, { kind: 'entry', row })

  const decisions = {
    deterministic_merges: duplicateGroups,
    model_ops: modelOps.map((op) => ({ ...op, gist: op.gist ? '[gist]' : null })),
    model_op_counts: summarizeOperationList(modelOps),
    applied: { add: 0, merge: 0, supersede: 0, decay: 0, archive: 0, expired: 0, peopleWeight: 0, moodPruned: 0, peoplePruned: 0 },
    core: { promoted: [], owner_pinned: [] },
    fallback: null,
  }

  let applied = null
  try {
    applied = store.transaction(() => {
      const freshLifecycle = lifecycleSnapshot(store, subjects)
      if (!freshLifecycle || freshLifecycle.state !== 'active') {
        const error = new Error('lifecycle_not_active')
        error.code = 'ABORTED_LIFECYCLE'
        throw error
      }
      if (lifecycle && lifecycle.epoch !== null && lifecycle.epoch !== undefined && freshLifecycle.epoch !== lifecycle.epoch) {
        const error = new Error('lifecycle_epoch_changed')
        error.code = 'ABORTED_LIFECYCLE'
        throw error
      }
      // Re-check batch versions inside the write transaction (TOCTOU).
      for (const [id, version] of new Map(eligibleEntries.map((row) => [row.id, Number(row.version ?? 1)]))) {
        const current = store.getMemoryEntry(id)
        if (!current || Number(current.version) !== Number(version)) {
          const error = new Error('version_changed')
          error.code = 'VERSION_CHANGED'
          throw error
        }
      }

      const hasWork = duplicateGroups.length > 0 || modelOps.length > 0
        || eligibleEntries.some((row) => Number(row.strength ?? 1) > ARCHIVE_STRENGTH_FLOOR && ageDays(row, now) >= 30)
      if (hasWork) {
        store.insertSleepPreimage({
          id: preimageId,
          subject_id: subjects,
          run_id: runId,
          scope: 'sleep_sweep',
          old_ids_json: oldIds,
          new_ids_json: newEntryIds,
          versions_json: Object.fromEntries(oldVersions),
          watermark_json: { before: watermarkBefore, after: watermarkAfter },
          cursor_json: cursorAfter,
          snapshot_json: snapshotJson,
          entry_count: snapshotRows.length,
          sha256: preimageSha256(snapshotJson),
          created_at: now,
          expires_at: preimageExpiresAt,
        })
      }

      const newIdsApplied = []
      const addEntryIds = new Set()
      const supersedeEntryIds = new Set()
      const addedDraftById = new Map()
      const contentOfSource = (id) => {
        const source = sourceMap.get(id)
        return String(source?.row?.content ?? '')
      }
      const metaOfSource = (id) => {
        const source = sourceMap.get(id)
        if (!source) return null
        return {
          kind: normalizeKind(source.row.kind),
          confidence: clamp01(source.row.confidence, 0.5),
          importance: clamp01(source.row.importance, 0.5),
          strength: clamp01(source.row.strength, 1),
        }
      }
      const evidenceRefsFor = (sourceIds, episodeIds) => {
        const refs = []
        const seen = new Set()
        for (const episodeId of episodeIds) {
          const key = `episode:${episodeId}`
          if (seen.has(key)) continue
          seen.add(key)
          refs.push({ type: 'episode', id: episodeId })
        }
        for (const sourceId of sourceIds) {
          const source = sourceMap.get(sourceId)
          if (source?.kind === 'candidate') {
            const key = `candidate:${sourceId}`
            if (!seen.has(key)) { seen.add(key); refs.push({ type: 'candidate', id: sourceId }) }
          } else if (source?.kind === 'entry') {
            // Direct entries require a candidate evidence ref (C-11): inherit
            // the source entry's own candidate refs (episodes are already
            // covered above).
            for (const ref of normalizeEvidenceRefs(source.row.evidence_refs_json)) {
              if (ref.type !== 'candidate') continue
              const key = `candidate:${ref.id}`
              if (!seen.has(key)) { seen.add(key); refs.push({ type: 'candidate', id: ref.id }) }
            }
          }
        }
        return refs
      }
      const envelopeIdFor = (sourceIds) => {
        for (const sourceId of sourceIds) {
          const source = sourceMap.get(sourceId)
          if (!source) continue
          const taint = sleepTaint(store, source.row, source.kind)
          if (taint.sourceEnvelopeId) return taint.sourceEnvelopeId
          for (const episodeId of candidateEpisodeIds(source.row).concat(entryEpisodeIds(source.row))) {
            try {
              const episode = typeof store.getEpisode === 'function' ? store.getEpisode(episodeId) : null
              if (episode?.source_id && typeof store.getSourceEnvelope === 'function' && store.getSourceEnvelope(episode.source_id)) {
                return episode.source_id
              }
            } catch { /* fall through to the next episode */ }
          }
        }
        return null
      }
      const insertNewEntry = (draft) => {
        const inserted = store.insertMemoryEntryUnsafe(draft)
        newIdsApplied.push(inserted.id)
        addedDraftById.set(inserted.id, draft)
        return inserted
      }
      const addFromSources = (op, entryId, content, derivation, injectable, primaryKind) => {
        const primarySource = sourceMap.get(op.sourceIds[0])
        const meta = metaOfSource(op.sourceIds[0]) ?? { kind: 'other', confidence: 0.5, importance: 0.5, strength: 1 }
        const evidenceRefs = evidenceRefsFor(op.sourceIds, op.episodeIds)
        if (evidenceRefs.filter((ref) => ref.type === 'episode').length < (derivation === 'derived_summary' ? 2 : 1)) {
          const error = new Error('insufficient_independent_evidence')
          error.code = 'INVARIANT_EVIDENCE'
          throw error
        }
        return insertNewEntry({
          id: entryId,
          subject_id: subjects,
          kind: primaryKind ?? meta.kind,
          content,
          content_hash: contentHash(content),
          status: 'active',
          tier: 'standard',
          derivation,
          injectable,
          confidence: meta.confidence,
          importance: meta.importance,
          strength: meta.strength,
          evidence_refs_json: JSON.stringify(evidenceRefs),
          source_envelope_id: envelopeIdFor(op.sourceIds),
          supersedes_json: '[]',
          valid_from: now,
          created_at: now,
          updated_at: now,
          version: 1,
        })
      }

      // 4a. deterministic duplicate merge (same content_hash only).
      for (const group of duplicateGroups) {
        const result = mergeEntries(store, [group.targetId, ...group.mergedIds], { now })
        if (!result.ok) continue
        decisions.applied.merge += 1
        decisions.deterministic_merges_applied = (decisions.deterministic_merges_applied ?? 0) + 1
      }

      // 4b. model operations (bodies assembled by code).
      let newEntryCursor = 0
      for (const op of modelOps) {
        if (op.op === 'add') {
          let entryId = newEntryIds[newEntryCursor] ?? `entry:${randomUUID()}`
          // Only consume the planned id when it belongs to this add/supersede op.
          let content
          let derivation = op.derivation ?? 'direct'
          let injectable = op.injectable ?? 1
          const primary = sourceMap.get(op.sourceIds[0])
          if (op.gist) {
            content = op.gist
            derivation = 'derived_summary'
            injectable = 0
          } else {
            content = contentOfSource(op.sourceIds[0])
            derivation = 'direct'
            injectable = 1
          }
          const created = addFromSources(op, entryId, content, derivation, injectable, primary?.row?.kind)
          addEntryIds.add(created.id)
          newEntryCursor += 1
          decisions.applied.add += 1
          decisions.decisions_added = (decisions.decisions_added ?? 0) + 1
          // Mark source candidates as promoted (consolidated into the entry).
          for (const sourceId of op.sourceIds) {
            const source = sourceMap.get(sourceId)
            if (source?.kind === 'candidate') {
              try { store.setCandidateStatus(sourceId, 'promoted') } catch { /* candidate row may be gone */ }
            }
          }
          void created
          continue
        }
        if (op.op === 'merge') {
          const target = store.getMemoryEntry(op.targetId)
          if (!target || target.status !== 'active') { opReason(baseRejected, 'invalid_target'); continue }
          const refs = normalizeEvidenceRefs(target.evidence_refs_json)
          const mergedIds = []
          let strength = Number(target.strength ?? 1)
          for (const sourceId of op.sourceIds) {
            if (sourceId === op.targetId) continue
            const source = sourceMap.get(sourceId)
            if (!source) continue
            if (source.kind === 'entry') {
              const row = store.getMemoryEntry(sourceId)
              if (!row || row.status !== 'active') continue
              for (const ref of normalizeEvidenceRefs(row.evidence_refs_json)) {
                if (!refs.some((item) => item.type === ref.type && item.id === ref.id)) refs.push(ref)
              }
              strength = Math.max(strength, Number(row.strength ?? 1))
              store.updateMemoryEntryUnsafe(sourceId, { status: 'merged', merged_into: op.targetId, updated_at: now })
              mergedIds.push(sourceId)
            } else {
              for (const episodeId of candidateEpisodeIds(source.row)) {
                if (!refs.some((item) => item.type === 'episode' && item.id === episodeId)) refs.push({ type: 'episode', id: episodeId })
              }
              try { store.setCandidateStatus(sourceId, 'promoted') } catch {}
            }
          }
          const uniqueRefs = []
          const seen = new Set()
          for (const ref of refs) {
            const key = `${ref.type}:${ref.id}`
            if (seen.has(key)) continue
            seen.add(key); uniqueRefs.push(ref)
          }
          store.updateMemoryEntryUnsafe(op.targetId, {
            evidence_refs_json: JSON.stringify(uniqueRefs),
            strength: clamp01(strength, 1),
            updated_at: now,
          })
          decisions.applied.merge += 1
          decisions.merged_into = { ...(decisions.merged_into ?? {}), ...Object.fromEntries(mergedIds.map((id) => [id, op.targetId])) }
          continue
        }
        // supersede: create a code-assembled replacement and keep the old row.
        const old = store.getMemoryEntry(op.targetId)
        if (!old || old.status !== 'active') { opReason(baseRejected, 'invalid_target'); continue }
        const contents = []
        for (const sourceId of op.sourceIds) {
          const text = contentOfSource(sourceId).trim()
          if (text && !contents.includes(text)) contents.push(text)
        }
        const newContent = contents.slice(0, 2).join('；')
        if (!newContent) { opReason(baseRejected, 'missing_source'); continue }
        const conflict = conflictReason(old.content, newContent)
        if (conflict) {
          proposedMerges.push({ ids: [op.targetId, ...op.sourceIds], reason: conflict, needs_review: true, source: 'model' })
          opReason(baseRejected, 'needs_review')
          continue
        }
        let entryId = newEntryIds[newEntryCursor] ?? `entry:${randomUUID()}`
        const created = addFromSources(op, entryId, newContent, 'direct', 1, old.kind)
        supersedeEntryIds.add(created.id)
        newEntryCursor += 1
        store.updateMemoryEntryUnsafe(old.id, {
          status: 'superseded', superseded_by: created.id, updated_at: now,
        })
        store.updateMemoryEntryUnsafe(created.id, { supersedes_json: JSON.stringify([op.targetId]) })
        decisions.applied.supersede += 1
        decisions.superseded = { ...(decisions.superseded ?? {}), [op.targetId]: created.id }
      }

      // 4b2. v2.39.0 临时事实到期：valid_to 到期的 active 条目置 expired（不删原文）。
      try {
        const expiredNow = expireDueEntries(store.db, { subjectId: subjects, now })
        if (expiredNow.expired > 0) decisions.applied.expired += expiredNow.expired
      } catch { /* best effort：不挡 sleep */ }

      // 4b3. v2.40.0 D2：自动算人物分量（weight_source=auto；manual 跳过；每日净变动 ±1.5）。
      try {
        const weighted = recomputePersonWeights(store, { subjectId: subjects, now })
        if (weighted.updated > 0) decisions.applied.peopleWeight += weighted.updated
      } catch { /* best effort：不挡 sleep */ }

      // 4b4. v2.42.0 审计 P2-4：清掉过期的 mood_states 行（只删过期行，不删审计）。
      try {
        const prunedMood = pruneExpiredMoodStates(store.db, { subjectId: subjects, now })
        if (prunedMood.pruned > 0) decisions.applied.moodPruned += prunedMood.pruned
      } catch { /* best effort：不挡 sleep */ }

      // 4b5. v2.46.0 遗忘机制：低档（weight<25）+ 无具体信息 + 久未见的人物卡删掉（owner 不删）。
      try {
        const forgotten = prunePeople(store.db, { subjectId: subjects, now })
        if (forgotten.pruned > 0) {
          decisions.applied.peoplePruned += forgotten.pruned
          for (const person of forgotten.forgotten ?? []) {
            try { store.recordAudit(subjects, 'person_forgotten', { personId: person.id, displayName: person.displayName, band: person.band }) } catch { /* audit best effort */ }
          }
        }
      } catch { /* best effort：不挡 sleep */ }

      // 4c. conservative decay: strength *= 0.5 ** (ageDays/halfLife), floored at
      // ARCHIVE_STRENGTH_FLOOR (0.05). Decay NEVER changes status by itself:
      // the design/implementation define no automatic archive rule for sleep,
      // and archiving whole old batches would count as loss and trip the
      // append-only fallback. `archive` is therefore reported as 0.
      // v2.39.0 衰减按使用加强：halfLife 由 recall_count / unique_query_count /
      // usage_score / last_recalled_at 拉长（usageHalfLifeDays，封顶 180 天）；
      // 没被召回过的条目仍是 30 天（行为同前）。
      for (const row of eligibleEntries) {
        const current = store.getMemoryEntry(row.id)
        if (!current || current.status !== 'active') continue
        const age = ageDays(current, now)
        const strength = Number(current.strength ?? 1)
        if (age < 30 || strength <= ARCHIVE_STRENGTH_FLOOR) continue
        const halfLifeDays = usageHalfLifeDays(current, { now })
        const decayed = Math.round(strength * (0.5 ** (age / halfLifeDays)) * 1e6) / 1e6
        const nextStrength = Math.max(ARCHIVE_STRENGTH_FLOOR, decayed)
        if (nextStrength >= strength) continue
        store.updateMemoryEntryUnsafe(current.id, { strength: nextStrength, updated_at: now })
        decisions.applied.decay += 1
      }

      // 4d. core upgrade (same transaction): three hard gates; owner-pinned
      // (already core) rows are never downgraded and are recorded in audit.
      const afterApply = store.listActiveMemoryEntries(subjects)
      for (const row of afterApply) {
        const gate = passesCoreGate(row, { policy, now })
        if (row.tier === 'core') {
          if (!gate.pass) {
            decisions.core.owner_pinned.push(row.id)
            buildAuditTail(() => store.recordAudit(subjects, 'sleep_core_owner_pinned', { entryId: row.id, runId, score: gate.score, gates: gate.gates }))
          }
          continue
        }
        if (gate.pass) {
          store.updateMemoryEntryUnsafe(row.id, { tier: 'core', updated_at: now })
          decisions.core.promoted.push({ id: row.id, score: gate.score })
          buildAuditTail(() => store.recordAudit(subjects, 'sleep_core_promoted', { entryId: row.id, runId, score: gate.score, gates: gate.gates }))
        }
      }

      // 4e. loss over the OLD id set; additions never cancel losses.
      const postActive = new Set(store.listActiveMemoryEntries(subjects).map((row) => row.id))
      const lostIds = oldIds.filter((id) => !postActive.has(id))
      const lossFraction = oldIds.length === 0 ? 0 : lostIds.length / oldIds.length
      const invariantFailures = []
      for (const newId of newIdsApplied) {
        const row = store.getMemoryEntry(newId)
        if (!row) { invariantFailures.push(`new entry missing: ${newId}`); continue }
        const episodes = dedupeEpisodeIds(row.evidence_refs_json)
        if (episodes.length < 1) invariantFailures.push(`new entry without episode evidence: ${newId}`)
        if (row.derivation === 'derived_summary') {
          if (Number(row.injectable) !== 0) invariantFailures.push(`derived_summary must not be injectable: ${newId}`)
          if (episodes.length < 2) invariantFailures.push(`derived_summary needs >=2 distinct episodes: ${newId}`)
        }
      }
      if (newIdsApplied.length > 20) invariantFailures.push('too many new entries in one run')

      let fallbackUsed = false
      if (lossFraction > Number(policy.maxPriorEntryLossFraction) || invariantFailures.length > 0) {
        // Fallback: undo delete/downgrade-class ops, keep append-only adds.
        decisions.fallback = { loss_fraction: lossFraction, lost_ids: lostIds, invariant_failures: invariantFailures }
        const snapshotById = new Map(snapshotRows.map((row) => [row.id, row]))
        for (const oldRow of oldRows) {
          const current = store.getMemoryEntry(oldRow.id)
          if (!current) continue
          const wanted = snapshotById.get(oldRow.id)
          const different = current.status !== wanted.status
            || current.tier !== wanted.tier
            || Number(current.strength) !== Number(wanted.strength)
            || String(current.evidence_refs_json) !== String(wanted.evidence_refs_json)
            || current.superseded_by !== wanted.superseded_by
            || current.merged_into !== wanted.merged_into
            || String(current.supersedes_json) !== String(wanted.supersedes_json)
          if (!different) continue
          store.updateMemoryEntryUnsafe(oldRow.id, {
            status: wanted.status,
            tier: wanted.tier,
            injectable: wanted.injectable,
            strength: wanted.strength,
            evidence_refs_json: wanted.evidence_refs_json,
            supersedes_json: wanted.supersedes_json,
            superseded_by: wanted.superseded_by,
            merged_into: wanted.merged_into,
            updated_at: now,
          })
        }
        // Append-only: only entries added by this run survive.
        for (const id of supersedeEntryIds) {
          try {
            store.deleteEntryFts(id)
            store.db.prepare('DELETE FROM memory_entries WHERE id = ?').run(id)
          } catch { /* best effort inside the transaction */ }
        }
        for (const id of supersedeEntryIds) {
          const index = newIdsApplied.indexOf(id)
          if (index !== -1) newIdsApplied.splice(index, 1)
        }
        decisions.applied.merge = 0
        decisions.applied.supersede = 0
        decisions.applied.decay = 0
        decisions.applied.archive = 0
        decisions.merged_into = {}
        decisions.superseded = {}
        fallbackUsed = true
      }

      const finalActive = new Set(store.listActiveMemoryEntries(subjects).map((row) => row.id))
      const finalLost = oldIds.filter((id) => !finalActive.has(id))
      const finalLoss = oldIds.length === 0 ? 0 : finalLost.length / oldIds.length
      const finalNewIds = newIdsApplied.filter((id) => store.getMemoryEntry(id) !== null)

      // Re-read post-run versions for the preimage (rollback compares them).
      const postVersions = {}
      for (const id of oldIds) {
        const row = store.getMemoryEntry(id)
        if (row) postVersions[id] = Number(row.version ?? 1)
      }
      if (hasWork) {
        try {
          store.db.prepare('UPDATE sleep_preimages SET versions_json = ? WHERE id = ?')
            .run(JSON.stringify({ ...Object.fromEntries(oldVersions), ...postVersions }), preimageId)
        } catch { /* versions stay at the pre-apply snapshot on failure */ }
      }

      return {
        fallbackUsed,
        finalLoss,
        lostIds: finalLost,
        newIds: finalNewIds,
        afterCount: finalActive.size,
        invariantFailures,
        preimageWritten: hasWork,
      }
    })
  } catch (error) {
    if (error?.code === 'ABORTED_LIFECYCLE') {
      const aborted = store.updateSleepRun(runId, {
        status: 'aborted_lifecycle',
        finished_at: Math.max(now, Date.now()),
        error: error.message,
        model_attempts_json: modelAttempts,
        budget_json: { used: budgetUsed },
        input_json: { ...input, retryCount },
        gates_json: gates,
        rejected_json: baseRejected,
        proposed_merges_json: proposedMerges,
        phases_json: { replay: { ok: true }, merge: { ok: true }, abstract: { ok: true }, apply: { ok: false, reason: error.message } },
      })
      buildAuditTail(() => store.recordAudit(subjects, 'sleep_aborted', { runId, runKey, reason: error.message }))
      return { ok: false, persisted: true, status: 'aborted_lifecycle', runId, runKey, receipt: aborted, error: error.message }
    }
    if (error?.code === 'VERSION_CHANGED') {
      const aborted = store.updateSleepRun(runId, {
        status: 'aborted_lifecycle',
        finished_at: Math.max(now, Date.now()),
        error: 'version_changed',
        model_attempts_json: modelAttempts,
        budget_json: { used: budgetUsed },
        input_json: { ...input, retryCount },
        gates_json: gates,
        rejected_json: baseRejected,
        proposed_merges_json: proposedMerges,
        phases_json: { replay: { ok: true }, merge: { ok: true }, abstract: { ok: true }, apply: { ok: false, reason: 'version_changed' } },
      })
      buildAuditTail(() => store.recordAudit(subjects, 'sleep_aborted', { runId, runKey, reason: 'version_changed' }))
      return { ok: false, persisted: true, status: 'aborted_lifecycle', runId, runKey, receipt: aborted, error: 'version_changed' }
    }
    return finishFailed(error)
  }

  // ---------------------------------------------------------------------- //
  // Commit receipt + watermarks + state cache                               //
  // ---------------------------------------------------------------------- //
  const phaseCounts = {
    replay: { ...input },
    merge: { deterministic_groups: duplicateGroups.length, proposed_merges: proposedMerges.length, gated_out: gates.gated_out },
    abstract: { attempts: modelAttempts.length, ops: summarizeOperationList(modelOps) },
    decay: { decayed: decisions.applied.decay, archived: decisions.applied.archive },
    reindex: { fts: 'store_maintained', embed: { queued: applied.newIds.length, pending: true } },
    core: { promoted: decisions.core.promoted.length, owner_pinned: decisions.core.owner_pinned.length },
  }
  const status = applied.fallbackUsed ? 'fallback' : 'succeeded'
  const receipt = store.updateSleepRun(runId, {
    status,
    finished_at: Math.max(now, Date.now()),
    cursor_json: cursorAfter,
    watermark_after: watermarkAfter,
    old_ids_json: oldIds,
    new_ids_json: applied.newIds,
    model_attempts_json: modelAttempts,
    conflicts_json: [],
    phases_json: phaseCounts,
    input_json: { ...input, retryCount },
    gates_json: gates,
    decisions_json: decisions,
    rejected_json: baseRejected,
    proposed_merges_json: proposedMerges,
    preimage_id: applied.preimageWritten ? preimageId : null,
    before_count: oldIds.length,
    after_count: applied.afterCount,
    loss_fraction: applied.finalLoss,
    fallback_used: applied.fallbackUsed ? 1 : 0,
    lease_epoch: lease ? Number(lease.epoch ?? 0) : 0,
    budget_json: {
      used: budgetUsed,
      remaining: budget && typeof budget.usage === 'function'
        ? { calls: budget.usage(now).byPhase?.[SLEEP_BUDGET_PHASE] ?? 0 }
        : null,
    },
    error: null,
  })
  store.upsertSleepWatermarks(subjects, {
    lastRunId: runId,
    lastSuccessAt: status === 'fallback' ? (wmBefore?.last_success_at ?? null) : now,
    watermarkTs: watermarkAfter,
    cursor: cursorAfter,
    updatedAt: now,
  })
  buildAuditTail(() => store.recordAudit(subjects, status === 'fallback' ? 'sleep_run_fallback' : 'sleep_run_succeeded', {
    runId, runKey, day, trigger, before_count: oldIds.length, after_count: applied.afterCount,
    loss_fraction: applied.finalLoss, new_ids: applied.newIds.length, fallback_used: applied.fallbackUsed,
    model_calls: modelAttempts.filter((attempt) => attempt.calls === 1).length,
  }))
  if (stateRoot) {
    buildAuditTail(() => writeSleepState(stateRoot, {
      lastSuccessDay: day,
      lastRunId: runId,
      lastStatus: status,
      lastAttemptAt: now,
      consecutiveFailures: status === 'failed' ? (readSleepState(stateRoot).state.consecutiveFailures ?? 0) + 1 : 0,
      cursor: cursorAfter,
    }, { now }))
  }
  return {
    ok: true,
    persisted: true,
    status,
    runId,
    runKey,
    receipt,
    parsed: sanitizeSleepReceipt(receipt),
  }
}

function ageDays(row, now) {
  const createdAt = Number.isFinite(Number(row?.created_at)) ? Number(row.created_at) : now
  return Math.max(0, (now - createdAt) / DAY_MS)
}

/* -------------------------------------------------------------------------- */
/* Rollback (C-08 owner action)                                                */
/* -------------------------------------------------------------------------- */

export class SleepRollbackError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SleepRollbackError'
    this.code = code
    this.details = details
    this.status = code === 'SLEEP_VERSION_CONFLICT' ? 409 : 400
  }
}

/**
 * Roll back one applied sleep run.
 *
 * - Requires an active lifecycle and (fail-closed) a valid C-08 owner
 *   authorization bound to the live epoch + session + targets including the
 *   run id, with action `deleted` and scope `{action:'deleted'}`.
 * - Old ids are restored from the preimage only when the current `version`
 *   still equals the post-run version recorded in `versions_json`; otherwise
 *   the row is left untouched and reported in `conflicts[]` (overall code
 *   `SLEEP_VERSION_CONFLICT`, HTTP 409).
 * - New ids are tombstoned (`status='tombstoned'`), appended to the tombstone
 *   ledger (HWM increments), audited, and never physically deleted.
 * - Writes the rollback decision + conflicts onto the receipt and advances
 *   the replay watermark (`watermark_ts = now`, cursor kept monotonic).
 *
 * `allowUnauthenticated: true` exists only for internal mechanics tests; the
 * CLI/UI paths never pass it.
 */
export function rollbackSleepRun(store, runId, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const actor = options.actor ?? 'owner'
  const run = typeof store?.getSleepRun === 'function' ? store.getSleepRun(runId) : null
  if (!run) throw new SleepRollbackError('SLEEP_RUN_NOT_FOUND', `sleep run not found: ${runId}`)
  const subjectId = options.subjectId ?? run.subject_id ?? 'default'
  const lifecycle = lifecycleSnapshot(store, subjectId)
  if (!lifecycle || lifecycle.state !== 'active') {
    throw new SleepRollbackError('SLEEP_ROLLBACK_LIFECYCLE_NOT_ACTIVE', `rollback requires an active lifecycle (state=${lifecycle?.state ?? 'missing'})`)
  }
  const governance = options.governance ?? store.governance ?? null
  const authorizationRef = typeof options.authorizationRef === 'string' && options.authorizationRef.trim().length > 0
    ? options.authorizationRef.trim() : null
  const sessionRef = typeof options.sessionRef === 'string' && options.sessionRef.trim().length > 0
    ? options.sessionRef.trim() : null
  const epoch = Number.isSafeInteger(options.epoch) ? options.epoch : null
  const targets = Array.isArray(options.targets) && options.targets.length > 0
    ? options.targets.map((item) => String(item).trim()).filter(Boolean)
    : [runId]
  const authorization = { ref: authorizationRef, sessionRef, epoch, targets, scope: { action: 'deleted' } }
  if (options.allowUnauthenticated !== true) {
    if (!governance || typeof governance.isAuthorizationValid !== 'function') {
      throw new SleepRollbackError('SLEEP_ROLLBACK_AUTHORIZATION_REQUIRED', 'rollback requires the governance ledger (C-08)')
    }
    if (!authorizationRef || !sessionRef || epoch === null) {
      throw new SleepRollbackError('SLEEP_ROLLBACK_AUTHORIZATION_REQUIRED', 'C-08 rollback requires authorizationRef, sessionRef and epoch')
    }
    if (epoch !== Number(lifecycle.epoch)) {
      throw new SleepRollbackError('SLEEP_ROLLBACK_EPOCH_MISMATCH', `epoch ${epoch} does not match live lifecycle epoch ${lifecycle.epoch}`, { epoch, liveEpoch: Number(lifecycle.epoch) })
    }
    if (!targets.includes(runId)) {
      throw new SleepRollbackError('SLEEP_ROLLBACK_TARGET_REQUIRED', 'the authorization targets must include the run id being rolled back')
    }
    let valid = false
    try {
      valid = governance.isAuthorizationValid(authorizationRef, {
        subjectId, action: 'deleted', now, sessionRef, epoch,
        scope: { action: 'deleted' }, targets,
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      }) === true
    } catch { valid = false }
    if (!valid) {
      throw new SleepRollbackError('SLEEP_ROLLBACK_AUTHORIZATION_INVALID', 'C-08 owner authorization is missing, expired, revoked or out of scope')
    }
  }
  if (!['succeeded', 'fallback'].includes(run.status)) {
    throw new SleepRollbackError('SLEEP_RUN_NOT_ROLLBACKABLE', `sleep run ${runId} has status ${run.status}; only succeeded/fallback runs can be rolled back`)
  }
  const preimage = run.preimage_id && typeof store.getSleepPreimage === 'function'
    ? store.getSleepPreimage(run.preimage_id) : null
  if (!preimage) throw new SleepRollbackError('SLEEP_PREIMAGE_MISSING', `preimage missing for sleep run ${runId}`)
  if (preimageSha256(preimage.snapshot_json) !== preimage.sha256) {
    throw new SleepRollbackError('SLEEP_PREIMAGE_CORRUPT', 'preimage sha256 does not match snapshot_json')
  }
  const snapshotRows = parseJson(preimage.snapshot_json, [])
  const snapshotById = new Map((Array.isArray(snapshotRows) ? snapshotRows : []).map((row) => [row.id, row]))
  const oldIds = parseJson(preimage.old_ids_json, [])
  const newIds = parseJson(preimage.new_ids_json, [])
  const versions = parseJson(preimage.versions_json, {})

  const conflicts = []
  const restorePlan = []
  for (const id of oldIds) {
    const oldRow = snapshotById.get(id)
    if (!oldRow) continue
    const current = store.getMemoryEntry(id)
    const expected = Number(versions[id] ?? oldRow.version ?? 1)
    if (!current) {
      conflicts.push({ id, reason: 'missing', expected, current: null })
      continue
    }
    const differs = current.status !== oldRow.status || current.content !== oldRow.content
      || current.tier !== oldRow.tier || Number(current.strength) !== Number(oldRow.strength)
      || String(current.evidence_refs_json) !== String(oldRow.evidence_refs_json)
      || current.superseded_by !== oldRow.superseded_by || current.merged_into !== oldRow.merged_into
      || String(current.supersedes_json) !== String(oldRow.supersedes_json)
      || current.derivation !== oldRow.derivation || Number(current.injectable) !== Number(oldRow.injectable)
    // Already restored (a repeated rollback): matching the preimage snapshot
    // means there is nothing to overwrite, so the version bump from the first
    // rollback is not a conflict (idempotent).
    if (!differs) continue
    if (Number(current.version) !== expected) {
      conflicts.push({ id, reason: 'version_changed', expected, current: Number(current.version) })
      continue
    }
    restorePlan.push({ id, oldRow, expected })
  }
  const tombstonePlan = []
  for (const id of newIds) {
    const current = store.getMemoryEntry(id)
    if (!current) continue
    if (current.status === 'tombstoned') continue
    tombstonePlan.push(id)
  }

  // Tombstone ledger first (fail-closed: no DB change if the ledger cannot
  // record the tombstone). A file-backed DB defaults next to itself.
  let ledger = null
  let ledgerPath = options.ledgerPath ?? null
  let hwmPath = options.hwmPath ?? null
  const fileBacked = typeof store.path === 'string' && store.path !== ':memory:'
  if (tombstonePlan.length > 0) {
    if (!ledgerPath && fileBacked) {
      ledgerPath = join(requireDirname(store.path), 'ledger.db')
      hwmPath = hwmPath ?? `${ledgerPath}.hwm`
    }
    if (ledgerPath) {
      try {
        ledger = new Ledger(ledgerPath, hwmPath ?? `${ledgerPath}.hwm`)
      } catch (error) {
        throw new SleepRollbackError('SLEEP_TOMBSTONE_LEDGER_UNAVAILABLE', `tombstone ledger unavailable: ${error?.message ?? error}`)
      }
    } else if (options.allowUnauthenticated !== true) {
      throw new SleepRollbackError('SLEEP_TOMBSTONE_LEDGER_REQUIRED', 'rollback of new entries requires the tombstone ledger (ledgerPath/hwmPath)')
    }
  }
  let ledgerSeq = null
  let ledgerEvent = null
  if (ledger) {
    ledgerEvent = {
      kind: 'tombstone',
      schema: 'life.delete.event.v1',
      entry_id: randomUUID(),
      target_ref: `sleep_run:${runId}`,
      scope: 'sleep_rollback',
      subject_id: subjectId,
      reason: 'sleep_rollback',
      at: now,
      authority: actor,
      new_ids: tombstonePlan,
      restored_ids: restorePlan.map((item) => item.id),
      conflicts: conflicts.map((item) => ({ id: item.id, reason: item.reason })),
      authorization_ref: authorizationRef,
      authorization_session_ref: sessionRef,
      authorization_epoch: epoch,
    }
    try {
      ledgerSeq = ledger.append(JSON.stringify(ledgerEvent))
    } catch (error) {
      try { ledger.close() } catch {}
      throw new SleepRollbackError('SLEEP_TOMBSTONE_LEDGER_WRITE_FAILED', `tombstone ledger write failed: ${error?.message ?? error}`)
    }
    try { ledger.close() } catch {}
  }

  const restored = []
  const tombstoned = []
  store.transaction(() => {
    for (const item of restorePlan) {
      const oldRow = item.oldRow
      const patch = {
        kind: oldRow.kind,
        content: oldRow.content,
        content_hash: oldRow.content_hash,
        status: oldRow.status,
        tier: oldRow.tier,
        derivation: oldRow.derivation,
        injectable: oldRow.injectable,
        confidence: oldRow.confidence,
        importance: oldRow.importance,
        strength: oldRow.strength,
        recall_count: oldRow.recall_count,
        unique_query_count: oldRow.unique_query_count,
        last_recalled_at: oldRow.last_recalled_at,
        evidence_refs_json: oldRow.evidence_refs_json,
        source_envelope_id: oldRow.source_envelope_id,
        supersedes_json: oldRow.supersedes_json,
        superseded_by: oldRow.superseded_by,
        merged_into: oldRow.merged_into,
        valid_from: oldRow.valid_from,
        valid_to: oldRow.valid_to,
        version: Number(item.expected) + 1,
        updated_at: now,
      }
      store.updateMemoryEntryUnsafe(item.id, patch)
      restored.push(item.id)
    }
    for (const id of tombstonePlan) {
      const row = store.getMemoryEntry(id)
      if (!row || row.status === 'tombstoned') continue
      const currentVersion = Number(row.version ?? 1)
      store.updateMemoryEntryUnsafe(id, { status: 'tombstoned', updated_at: now, version: currentVersion + 1 })
      tombstoned.push(id)
    }
    const currentRun = store.getSleepRun(runId)
    const priorDecisions = parseJson(currentRun?.decisions_json, {})
    const rollbackRecord = {
      at: now,
      actor,
      restored: restored.length,
      tombstoned: tombstoned.length,
      conflicts: conflicts.length,
      ledgerSeq,
      authorizationRef,
      sessionRef,
      epoch,
      runId,
    }
    store.updateSleepRun(runId, {
      conflicts_json: conflicts,
      decisions_json: { ...priorDecisions, rollback: rollbackRecord },
    })
    const existingWatermark = store.getSleepWatermarks(subjectId)
    const cursor = parseJson(existingWatermark?.cursor_json, {})
    store.upsertSleepWatermarks(subjectId, {
      lastRunId: runId,
      lastSuccessAt: existingWatermark?.last_success_at ?? null,
      watermarkTs: now,
      cursor,
      updatedAt: now,
    })
    store.recordAudit(subjectId, 'sleep_rollback', {
      runId,
      actor,
      restored,
      tombstoned,
      conflicts,
      ledgerSeq,
      authorizationRef,
      sessionRef,
      epoch,
    })
  })

  const code = conflicts.length > 0 ? 'SLEEP_VERSION_CONFLICT' : 'OK'
  return {
    ok: conflicts.length === 0,
    code,
    runId,
    restored,
    tombstoned,
    conflicts,
    ledgerSeq,
    watermark: { ts: now, cursor: parseJson(store.getSleepWatermarks(subjectId)?.cursor_json, {}) },
    receipt: sanitizeSleepReceipt(store.getSleepRun(runId)),
  }
}

function requireDirname(path) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : '.'
}

/** Cleanup helper: expired preimages only (never canonical rows). */
export function pruneExpiredSleepPreimages(store, { now = Date.now(), subjectId = null } = {}) {
  if (typeof store?.pruneSleepPreimages !== 'function') return { removed: 0 }
  return store.pruneSleepPreimages({ now, subjectId })
}

export default {
  DEFAULT_SLEEP_POLICY,
  CORE_SCORE_WEIGHTS,
  localDay,
  localMinuteOfDay,
  minuteOfDay,
  runKeyFor,
  resolveSleepPolicy,
  readSleepState,
  writeSleepState,
  readSleepNoticeSeen,
  markSleepNoticeSeen,
  shouldRunSleep,
  coreScore,
  passesCoreGate,
  sleepTaint,
  validateAbstractOps,
  runSleepSweep,
  rollbackSleepRun,
  pruneExpiredSleepPreimages,
  sanitizeSleepReceipt,
}
