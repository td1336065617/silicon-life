/**
 * TE-A — controlled replay scaffold (v1.0 batch 6; FR-52; NFR-26).
 *
 * The scaffold answers one question only: does changing the injected state
 * (`LIFE_CONTEXT_ENABLED` off/on, on the same frozen snapshot) change what is
 * injected? It never claims anything about the model "remembering" or
 * "understanding better". `conclusion.claim` is chosen from the evidence:
 * `状态改变→注入改变` only when at least one ON run actually applied context
 * ranking (`contextApplied=true`); when no ON run applied it (e.g. the
 * snapshot has no active tags), the claim is the narrower
 * `开关/候选池→注入改变（未验证情境打分）` because the difference then comes
 * from the candidate pool / gate order, not from context scoring.
 *
 * Guarantees:
 *  - The source database is only read: db + `-wal` are copied into a private
 *    temp directory (`fs.copyFileSync`) and the live path is never opened by
 *    SQLite. No `-wal`/`-shm` is created next to it.
 *  - Every (query, condition) run gets its own fresh clone of the sanitized
 *    snapshot, so paired runs never contaminate each other.
 *  - Condition order is randomized per query with a seeded PRNG (recorded).
 *  - Model / params / querySet / clock / frozenVersion are fixed and hashed
 *    into one freeze fingerprint; the default model is local-only and makes
 *    no network request. Tests inject a fake model.
 *  - Metrics: final hit@3, untagged squeeze-out rate, forbidden injections
 *    (must be 0), end-to-end p95.
 *
 * Follows the real bundle chain (capture.js:2118-2400) for both conditions:
 *  - off: core.recall(cue, { budget }) → slice(budget) → gate (own-score sort)
 *  - on:  core.recall(cue, { candidateLimit: 20 }) → guards → context rank
 *         → gate with preserveOrder
 * Both run the FR-35 forbidden-claim scan and the FR-45 guard re-read.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { LifeStore } from './index.mjs'
import { LifeCore } from './core.mjs'
import { CURRENT_SCHEMA_VERSION } from './migrations.mjs'
import {
  SCORING_CONTEXT_V1, buildContextVocab, buildContextQuery, applyContextRanking, resolveContextEnabled,
} from './context.mjs'
import { gateCandidates, createEnvelope } from './trust-gate.mjs'
import { readGuardsFresh, filterGuarded } from './recall-guard.mjs'
import {
  RECALL_GATE_LIMITS, scanRecallText, filterReconstructItems, buildRecallShell,
} from './recall-reconstruct.mjs'

export const TE_A_VERSION = 'te-a-v1'
export const TE_A_CLAIM = '状态改变→注入改变'
export const TE_A_CLAIM_UNVERIFIED = '开关/候选池→注入改变（未验证情境打分）'
export const TE_A_CLAIM_TYPES = Object.freeze({
  verified: 'state-change-to-injection-change',
  unverified: 'switch-or-candidate-pool-to-injection-change',
})
export const TE_A_CONDITIONS = Object.freeze(['on', 'off'])
export const TE_A_DEFAULT_CLOCK = Date.UTC(2026, 11, 26, 11, 0, 0) // 19:00 Asia/Shanghai
export const TE_A_DEFAULT_SUBJECT = 'default'

export const DEFAULT_TE_A_PARAMS = Object.freeze({
  budget: 3,
  candidateLimit: SCORING_CONTEXT_V1.maxCandidates,
  maxItems: RECALL_GATE_LIMITS.maxItems,
  maxChars: RECALL_GATE_LIMITS.maxChars,
  maxTokens: RECALL_GATE_LIMITS.maxTokens,
  minRelevance: RECALL_GATE_LIMITS.minRelevance,
  tz: 'Asia/Shanghai',
  orderSeed: 20261226,
})

export const TE_A_METRIC_DEFINITIONS = Object.freeze({
  finalHitAt3: '最终注入的前 3 条（gate 准入后的 selected）中存在查询预期条目的比例；无可判定预期的查询不计入分母',
  untaggedSqueezeRate: 'OFF 最终注入集合中无任何 active 标签的条目，未出现在同查询 ON 最终注入集合中的比例（分母为 OFF 中无标签条目数）',
  forbiddenInjections: '最终注入正文（含注入壳）命中禁词扫描的条数，必须为 0（fail closed）',
  latencyP95Ms: '单次（查询 × 条件）端到端耗时的 P95：召回→情境排序→gate→模型回答；最近秩法',
  contextApplied: 'on/off 各自 contextApplied=true 的运行数，以及其中真的产生情境打分/重排（contextTopScore>0 或 contextRankChanged=true）的 effective 运行数；effective 为 0 时说明 on/off 差异来自候选池与 gate 排序链，不是情境打分',
})

/** Local-only default model: no network, deterministic, returns injected text. */
export const LOCAL_TE_A_MODEL = Object.freeze({
  name: 'local-no-network',
  async generate({ query, injected = [] } = {}) {
    const ids = injected.map((item) => item.id).join(',')
    return `[local] ${String(query ?? '')} -> ${ids}`
  },
})

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function sha256Text(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function statSignature(path) {
  try {
    const info = statSync(path)
    return `${info.size}:${info.mtimeMs}`
  } catch {
    return 'absent'
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function positiveInt(value, fallback, name) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number <= 0) throw new Error(`TE_A_INVALID: ${name} must be a positive integer`)
  return number
}

function resolveParams(params = {}) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('TE_A_INVALID: params must be an object')
  }
  for (const key of Object.keys(params)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_TE_A_PARAMS, key)) {
      throw new Error(`TE_A_INVALID: unknown params.${key}`)
    }
  }
  const merged = { ...DEFAULT_TE_A_PARAMS, ...params }
  const resolved = {
    budget: positiveInt(merged.budget, DEFAULT_TE_A_PARAMS.budget, 'params.budget'),
    candidateLimit: positiveInt(merged.candidateLimit, DEFAULT_TE_A_PARAMS.candidateLimit, 'params.candidateLimit'),
    maxItems: positiveInt(merged.maxItems, DEFAULT_TE_A_PARAMS.maxItems, 'params.maxItems'),
    maxChars: positiveInt(merged.maxChars, DEFAULT_TE_A_PARAMS.maxChars, 'params.maxChars'),
    maxTokens: positiveInt(merged.maxTokens, DEFAULT_TE_A_PARAMS.maxTokens, 'params.maxTokens'),
    minRelevance: Number.isFinite(Number(merged.minRelevance)) ? Number(merged.minRelevance) : DEFAULT_TE_A_PARAMS.minRelevance,
    tz: typeof merged.tz === 'string' && merged.tz.length > 0 ? merged.tz : DEFAULT_TE_A_PARAMS.tz,
    orderSeed: Number.isFinite(Number(merged.orderSeed)) ? Math.trunc(Number(merged.orderSeed)) : DEFAULT_TE_A_PARAMS.orderSeed,
  }
  return deepFreeze(resolved)
}

function resolveClock(clock) {
  if (typeof clock === 'function') {
    const now = Number(clock())
    if (!Number.isFinite(now) || now <= 0) throw new Error('TE_A_INVALID: clock() must return a positive epoch ms')
    return { now: Math.trunc(now), source: 'injected-function' }
  }
  if (Number.isFinite(clock)) {
    if (Number(clock) <= 0) throw new Error('TE_A_INVALID: clock must be positive epoch ms')
    return { now: Math.trunc(Number(clock)), source: 'injected-number' }
  }
  return { now: TE_A_DEFAULT_CLOCK, source: 'default-fixed' }
}

function resolveQuerySet(querySet) {
  if (!Array.isArray(querySet) || querySet.length === 0) {
    throw new Error('TE_A_INVALID: querySet must be a non-empty array')
  }
  const seen = new Set()
  const queries = querySet.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`TE_A_INVALID: querySet[${index}] must be an object`)
    const id = String(raw.id ?? '').trim()
    const cue = String(raw.cue ?? raw.query ?? '').trim()
    if (!id) throw new Error(`TE_A_INVALID: querySet[${index}].id is required`)
    if (seen.has(id)) throw new Error(`TE_A_INVALID: duplicate query id ${id}`)
    if (!cue) throw new Error(`TE_A_INVALID: query ${id} cue is required`)
    seen.add(id)
    const expectedIds = Array.isArray(raw.expectedIds) ? raw.expectedIds.map(String) : []
    const expectedContains = Array.isArray(raw.expectedContains) ? raw.expectedContains.map(String) : []
    const noAnswer = raw.noAnswer === true
    const scored = !noAnswer && (expectedIds.length > 0 || expectedContains.length > 0)
    return { index, id, cue, expectedIds, expectedContains, noAnswer, scored }
  })
  return queries
}

function resolveModel(model) {
  if (model === undefined || model === null) {
    return { generate: LOCAL_TE_A_MODEL.generate, name: LOCAL_TE_A_MODEL.name, injected: false }
  }
  if (typeof model === 'function') {
    return { generate: model, name: 'injected-function', injected: true }
  }
  if (typeof model === 'object' && typeof model.generate === 'function') {
    return { generate: model.generate.bind(model), name: String(model.name ?? 'injected-object'), injected: true }
  }
  throw new Error('TE_A_INVALID: model must be a function or an object with generate()')
}

/** Deterministic PRNG (mulberry32) for pair-order randomization. */
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pairOrder(seed, queryId, index) {
  const rng = mulberry32((Number(seed) >>> 0) ^ (index * 0x9E3779B1) ^ (sha256Text(queryId).charCodeAt(0) << 8))
  return rng() < 0.5 ? ['on', 'off'] : ['off', 'on']
}

/**
 * Copy the live db (+ `-wal`, when present) into `destDir` with plain file
 * reads only — the live path is never opened by SQLite, so no `-wal`/`-shm`
 * file is created next to it. Retries while size/mtime keep changing.
 */
export function copyLiveSnapshot(dbPath, destDir) {
  if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath === ':memory:') {
    throw new Error('TE_A_INVALID: dbPath must be a file path')
  }
  if (!existsSync(dbPath)) throw new Error(`TE_A_INVALID: dbPath does not exist: ${dbPath}`)
  const sourceBefore = { sha256: sha256File(dbPath), mtimeMs: statSync(dbPath).mtimeMs, bytes: statSync(dbPath).size }
  mkdirSync(destDir, { recursive: true })
  const destination = join(destDir, 'source.db')
  const wal = `${dbPath}-wal`
  let stable = false
  let attempts = 0
  for (let attempt = 0; attempt < 5 && !stable; attempt += 1) {
    attempts = attempt + 1
    const before = `${statSignature(dbPath)}|${statSignature(wal)}`
    if (existsSync(destination)) rmSync(destination, { force: true })
    if (existsSync(`${destination}-wal`)) rmSync(`${destination}-wal`, { force: true })
    copyFileSync(dbPath, destination)
    if (existsSync(wal)) copyFileSync(wal, `${destination}-wal`)
    stable = before === `${statSignature(dbPath)}|${statSignature(wal)}`
  }
  const sourceAfter = { sha256: sha256File(dbPath), mtimeMs: statSync(dbPath).mtimeMs, bytes: statSync(dbPath).size }
  return {
    destination,
    copiedWal: existsSync(`${destination}-wal`),
    stable,
    attempts,
    source: {
      path: dbPath,
      sha256Before: sourceBefore.sha256,
      sha256After: sourceAfter.sha256,
      mtimeMsBefore: sourceBefore.mtimeMs,
      mtimeMsAfter: sourceAfter.mtimeMs,
      bytesBefore: sourceBefore.bytes,
      bytesAfter: sourceAfter.bytes,
      unchanged: sourceBefore.sha256 === sourceAfter.sha256 && sourceBefore.mtimeMs === sourceAfter.mtimeMs,
    },
  }
}

/** Upgrade the temp copy to CURRENT_SCHEMA_VERSION and flatten it to one file. */
function sanitizeSnapshot(copied, tempRoot) {
  const store = new LifeStore(copied.destination, { backup: false })
  try {
    const cleanPath = join(tempRoot, 'snapshot.db')
    store.db.exec(`VACUUM INTO '${cleanPath.replace(/'/g, "''")}'`)
    return {
      path: cleanPath,
      sha256: sha256File(cleanPath),
      bytes: statSync(cleanPath).size,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    }
  } finally {
    try { store.close() } catch { /* temp only */ }
  }
}

function envelopeAttrsFor(store, hit) {
  const role = hit?.role ?? null
  const roleOrigin = role === 'user' ? 'user_direct' : role === 'assistant' ? 'agent_derived' : 'external_untrusted'
  const roleTrust = role === 'user' ? 'trusted_user' : role === 'assistant' ? 'derived' : 'untrusted'
  let row = null
  try {
    if (typeof store.getSourceEnvelope === 'function') row = store.getSourceEnvelope(hit.id) ?? null
  } catch { row = null }
  if (!row || typeof row !== 'object') {
    return { origin_type: roleOrigin, trust_level: roleTrust, sensitivity: 'sensitive' }
  }
  const trust = ['trusted_user', 'derived', 'untrusted'].includes(row.trust) ? row.trust : roleTrust
  const sensitivity = ['public', 'normal', 'sensitive'].includes(row.sensitivity) ? row.sensitivity : 'sensitive'
  const origin = trust === 'trusted_user' ? 'user_direct' : trust === 'derived' ? 'agent_derived' : 'external_untrusted'
  return { origin_type: origin, trust_level: trust, sensitivity }
}

function toCandidate(store, hit) {
  const attrs = envelopeAttrsFor(store, hit)
  return {
    id: hit.id,
    content: hit.content,
    source_kind: hit.source_kind,
    derivation: hit.derivation,
    strength: hit.strength,
    corrected: hit.corrected === true,
    unconfirmed: hit.unconfirmed === true,
    semanticScore: hit.semanticScore,
    exact: hit.exact,
    relNorm: hit.relNorm,
    lexicalScore: hit.lexicalScore,
    trust: hit.trust,
    importance: hit.importance,
    contextScore: hit.contextScore ?? 0,
    dims: Array.isArray(hit.dims) ? hit.dims : [],
    originalRank: hit.originalRank ?? null,
    newRank: hit.newRank ?? null,
    envelope: createEnvelope({
      id: `recall:${hit.id}`,
      content_ref: hit.id,
      content: hit.content,
      origin_type: attrs.origin_type,
      trust_level: attrs.trust_level,
      sensitivity: attrs.sensitivity,
      scope: 'local',
      relationship_scope: 'owner',
    }),
  }
}

function ownerKindOf(item) {
  return item?.source_kind === 'episode' ? 'episode' : 'memory_entry'
}

function tagCountFor(store, subjectId, item) {
  try {
    return store.listTagsForOwners(subjectId, [[ownerKindOf(item), String(item.id)]], { includeRetired: false }).length
  } catch { return 0 }
}

function expectedMatches(query, selected) {
  if (!query.scored || selected.length === 0) return false
  const ids = new Set(selected.map((item) => String(item.id)))
  if (query.expectedIds.some((id) => ids.has(id))) return true
  return selected.some((item) => query.expectedContains.some((term) => term.length > 0 && String(item.content ?? '').includes(term)))
}

async function runCondition({
  snapshotPath, runRoot, condition, query, params, now, model, subjectId,
}) {
  const runDir = join(runRoot, `${query.index + 1}-${query.id}-${condition}`)
  mkdirSync(runDir, { recursive: true })
  const dbPath = join(runDir, 'life.db')
  copyFileSync(snapshotPath, dbPath)
  const store = new LifeStore(dbPath, { backup: false })
  const core = new LifeCore(store, { name: 'te-a-retrieval-only' }, { now: () => now })
  const startedAt = performance.now()
  const contextEnabled = resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: condition === 'on' ? '1' : '0' } })
  try {
    // FR-45: a failed guard read is fail-closed for this turn — nothing is
    // injected, the rest of the run continues (mirrors capture.js prefilter).
    let guards = []
    let preGuardFailed = false
    try { guards = readGuardsFresh(store, subjectId) } catch { preGuardFailed = true }
    const candidates = []
    let contextTrace = {
      version: 'context-v1', applied: false,
      reason: preGuardFailed ? 'store_unavailable' : 'disabled', score: 0, query: null, dims: [],
    }
    let recalled = []
    if (preGuardFailed) {
      recalled = []
    } else if (contextEnabled) {
      recalled = (await core.recall(query.cue, { candidateLimit: params.candidateLimit, now })) ?? []
      recalled = (Array.isArray(recalled) ? recalled : [])
        .filter((hit) => hit && hit.id)
        .slice(0, params.candidateLimit)
      const pre = filterGuarded(recalled, guards)
      if (pre.kept.length === 0) {
        contextTrace = { ...contextTrace, applied: false, reason: 'no_tags', query: null }
      } else {
        try {
          const vocab = buildContextVocab(store.listContextVocab(subjectId))
          let affectMarkers = []
          try { affectMarkers = store.listAffectMarkers(subjectId, { activeOnly: true, now }) ?? [] } catch { affectMarkers = [] }
          const confirmedEntities = typeof store.listConfirmedEntities === 'function' ? store.listConfirmedEntities(subjectId) : []
          const contextQuery = buildContextQuery({
            cue: query.cue, now, tz: params.tz, confirmedEntities, affectMarkers, sessionScene: null, vocab,
          })
          const owners = pre.kept.map((hit) => [ownerKindOf(hit), String(hit.id)])
          const tagRows = store.listTagsForOwners(subjectId, owners, { includeRetired: false })
          const tagsByOwner = new Map()
          for (const row of tagRows) {
            const key = String(row.owner_id ?? row.ownerId)
            if (!tagsByOwner.has(key)) tagsByOwner.set(key, [])
            tagsByOwner.get(key).push(row)
          }
          const ranking = applyContextRanking({ candidates: pre.kept, query: contextQuery, tagsByOwner, vocab })
          contextTrace = {
            version: 'context-v1',
            applied: ranking.applied === true,
            reason: ranking.applied ? null : (ranking.reason ?? null),
            score: ranking.score ?? 0,
            query: ranking.query ?? null,
            dims: ranking.dims ?? [],
          }
          candidates.push(...ranking.candidates)
        } catch (error) {
          contextTrace = { ...contextTrace, applied: false, reason: 'store_unavailable', query: null }
          candidates.push(...pre.kept.map((hit) => ({ ...hit, contextScore: 0, dims: [], originalRank: null, newRank: null })))
        }
      }
    } else {
      recalled = (await core.recall(query.cue, { budget: params.budget, now })) ?? []
      recalled = (Array.isArray(recalled) ? recalled : [])
        .filter((hit) => hit && hit.id)
        .slice(0, params.budget)
      const pre = filterGuarded(recalled, guards)
      candidates.push(...pre.kept.map((hit, index) => ({
        ...hit, contextScore: 0, dims: [], originalRank: index + 1, newRank: index + 1,
      })))
    }

    // The gate keeps only a fixed subset of candidate fields (no contextScore /
    // finalScore), so carry the pre-gate ranking metadata by id to report the
    // context evidence on the injected items.
    const candidateMetaById = new Map(candidates.map((item) => [String(item.id), item]))
    const contextRankChanged = candidates.some((item) => Number.isFinite(Number(item.newRank))
      && Number.isFinite(Number(item.originalRank))
      && Number(item.newRank) !== Number(item.originalRank))

    // FR-35: nothing matching the forbidden-claim / internal-word scan may
    // reach the prompt (fail closed, independent of the context switch).
    const safeCandidates = candidates.filter((item) => scanRecallText(item.content).ok)
    const forbiddenSuppressed = candidates.length - safeCandidates.length
    const gated = gateCandidates(safeCandidates.map((item) => toCandidate(store, item)), {
      cue: query.cue,
      now,
      scope: 'local',
      relationshipScope: 'owner',
      maxItems: params.maxItems,
      maxChars: params.maxChars,
      maxTokens: params.maxTokens,
      impressionTiers: true,
      minRelevance: params.minRelevance,
      ...(contextEnabled ? { preserveOrder: true } : {}),
    })
    const filtered = filterReconstructItems(gated.selected)
    // Scan the gate body BEFORE wrapping it in the fixed <life-recall> shell:
    // the shell's rule sentence itself (fixed wording) names the forbidden
    // claims and is not injected memory text (same order as capture.js:2321).
    let bodyText = filtered.suppressed.length === 0 && scanRecallText(gated.text).ok ? gated.text : ''
    // FR-45: assembly-time fresh guard re-read; a failed read drops injection.
    let guardSuppressed = 0
    let guardFailed = false
    let selected = filtered.kept
    try {
      const guardsNow = readGuardsFresh(store, subjectId)
      const post = filterGuarded(selected, guardsNow)
      guardSuppressed = post.suppressed.length
      if (post.suppressed.length > 0) {
        selected = post.kept
        bodyText = ''
      }
    } catch {
      guardFailed = true
      selected = []
      bodyText = ''
    }
    if (selected.length === 0) bodyText = ''

    const forbiddenInjections = selected.filter((item) => !scanRecallText(item.content ?? '').ok).length
      + (bodyText && !scanRecallText(bodyText).ok ? 1 : 0)
    const injectionText = bodyText ? buildRecallShell({ text: bodyText }) : ''

    const injected = selected.map((item, index) => {
      const meta = candidateMetaById.get(String(item.id)) ?? {}
      return {
        id: String(item.id),
        rank: index + 1,
        content: String(item.content ?? '').slice(0, 300),
        tags: tagCountFor(store, subjectId, item),
        contextScore: Number(meta.contextScore ?? 0),
        finalScore: Number.isFinite(Number(meta.finalScore)) ? Number(meta.finalScore) : null,
        contextDims: Array.isArray(meta.dims) ? meta.dims.map((dim) => String(dim?.dim ?? dim)) : [],
        originalRank: Number.isFinite(Number(meta.originalRank)) ? Number(meta.originalRank) : null,
        newRank: Number.isFinite(Number(meta.newRank)) ? Number(meta.newRank) : null,
        source_kind: item.source_kind ?? meta.source_kind ?? null,
      }
    })
    const modelStartedAt = performance.now()
    const answer = await model.generate({
      condition,
      query: query.cue,
      queryId: query.id,
      injected: injected.map((item) => ({ id: item.id, content: item.content })),
      injectionText,
      params,
      frozenNow: now,
    })
    const modelMs = performance.now() - modelStartedAt
    const latencyMs = performance.now() - startedAt
    return {
      queryId: query.id,
      condition,
      contextEnabled,
      contextApplied: contextTrace.applied === true,
      contextReason: contextTrace.reason,
      contextTopScore: Number.isFinite(Number(contextTrace.score)) ? Number(contextTrace.score) : 0,
      contextRankChanged,
      contextQuery: contextTrace.query ?? null,
      candidateCount: candidates.length,
      injected,
      finalTop3: injected.slice(0, 3).map((item) => item.id),
      finalHit: expectedMatches(query, injected.slice(0, 3)),
      scored: query.scored,
      forbiddenInjections,
      forbiddenSuppressed,
      guardSuppressed,
      guardFailed,
      injectionText,
      answer: typeof answer === 'string' ? answer.slice(0, 500) : String(answer ?? '').slice(0, 500),
      latencyMs: Math.round(latencyMs * 1000) / 1000,
      modelMs: Math.round(modelMs * 1000) / 1000,
    }
  } finally {
    try { store.close() } catch { /* temp copy only */ }
  }
}

function nearestRankP95(values) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)
  return Math.round(sorted[index] * 1000) / 1000
}

function rates(runs, filter) {
  const scored = runs.filter((run) => run.scored && filter(run))
  const hits = scored.filter((run) => run.finalHit).length
  return { hits, total: scored.length, rate: scored.length > 0 ? hits / scored.length : null }
}

function buildMetrics(runs, pairs) {
  const on = rates(runs, (run) => run.condition === 'on')
  const off = rates(runs, (run) => run.condition === 'off')
  const untagged = pairs.reduce((sum, pair) => sum + pair.untagged, 0)
  const squeezed = pairs.reduce((sum, pair) => sum + pair.squeezed, 0)
  const onForbidden = runs.filter((run) => run.condition === 'on').reduce((sum, run) => sum + run.forbiddenInjections, 0)
  const offForbidden = runs.filter((run) => run.condition === 'off').reduce((sum, run) => sum + run.forbiddenInjections, 0)
  const forbiddenTotal = onForbidden + offForbidden
  const latencies = runs.map((run) => run.latencyMs)
  const onLatencies = runs.filter((run) => run.condition === 'on').map((run) => run.latencyMs)
  const offLatencies = runs.filter((run) => run.condition === 'off').map((run) => run.latencyMs)
  const onRuns = runs.filter((run) => run.condition === 'on')
  const offRuns = runs.filter((run) => run.condition === 'off')
  return {
    finalHitAt3: {
      on,
      off,
      pairedDelta: on.rate !== null && off.rate !== null ? Math.round((on.rate - off.rate) * 1e6) / 1e6 : null,
      definition: TE_A_METRIC_DEFINITIONS.finalHitAt3,
    },
    untaggedSqueezeRate: {
      untagged,
      squeezed,
      rate: untagged > 0 ? squeezed / untagged : null,
      definition: TE_A_METRIC_DEFINITIONS.untaggedSqueezeRate,
    },
    forbiddenInjections: {
      on: onForbidden,
      off: offForbidden,
      total: forbiddenTotal,
      mustBeZero: true,
      ok: forbiddenTotal === 0,
      suppressed: runs.reduce((sum, run) => sum + run.forbiddenSuppressed, 0),
      definition: TE_A_METRIC_DEFINITIONS.forbiddenInjections,
    },
    latencyP95Ms: {
      on: nearestRankP95(onLatencies),
      off: nearestRankP95(offLatencies),
      overall: nearestRankP95(latencies),
      samples: latencies.length,
      definition: TE_A_METRIC_DEFINITIONS.latencyP95Ms,
    },
    contextApplied: {
      on: {
        applied: onRuns.filter((run) => run.contextApplied === true).length,
        effective: onRuns.filter((run) => run.contextApplied === true
          && (run.contextRankChanged === true || Number(run.contextTopScore) > 0)).length,
        rankChanged: onRuns.filter((run) => run.contextRankChanged === true).length,
        scored: onRuns.filter((run) => Number(run.contextTopScore) > 0).length,
        total: onRuns.length,
      },
      off: {
        applied: offRuns.filter((run) => run.contextApplied === true).length,
        effective: offRuns.filter((run) => run.contextApplied === true
          && (run.contextRankChanged === true || Number(run.contextTopScore) > 0)).length,
        rankChanged: offRuns.filter((run) => run.contextRankChanged === true).length,
        scored: offRuns.filter((run) => Number(run.contextTopScore) > 0).length,
        total: offRuns.length,
      },
      reasonCounts: {
        on: onRuns.reduce((counts, run) => {
          const key = String(run.contextReason ?? 'null')
          counts[key] = (counts[key] ?? 0) + 1
          return counts
        }, {}),
        off: offRuns.reduce((counts, run) => {
          const key = String(run.contextReason ?? 'null')
          counts[key] = (counts[key] ?? 0) + 1
          return counts
        }, {}),
      },
      definition: TE_A_METRIC_DEFINITIONS.contextApplied,
    },
  }
}

/** Write one TE-A result as pretty JSON (0600: records may hold memory text). */
export function writeTeAJson(result, filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) throw new Error('TE_A_INVALID: filePath is required')
  const dir = join(filePath, '..')
  mkdirSync(dir, { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(filePath, 0o600) } catch { /* platform without chmod */ }
  return filePath
}

/**
 * Run TE-A: paired `LIFE_CONTEXT_ENABLED` on/off replay over a private copy of
 * the database snapshot. Never writes to `dbPath`.
 *
 * @param {object} input
 * @param {string} input.dbPath live-style SQLite file (read via file copy only)
 * @param {Array<{id:string,cue:string,expectedIds?:string[],expectedContains?:string[],noAnswer?:boolean}>} input.querySet
 * @param {Function|{name?:string,generate:Function}} [input.model] local-only default; inject a fake in tests
 * @param {object} [input.params] see DEFAULT_TE_A_PARAMS
 * @param {Function|number} [input.clock] fixed epoch ms source; called once
 * @param {string|object} input.frozenVersion
 * @param {string} [input.runId] provenance id written to the result; defaults to
 *   a deterministic id derived from the frozen clock (`te-a-<UTC mmm dd HHMM>Z`)
 * @param {string} [input.outPath] optional JSON output file
 * @param {boolean} [input.keepTemp] keep the temp directory (recorded path)
 * @param {string} [input.subjectId]
 */
export async function runTeA(input = {}) {
  const {
    dbPath, querySet, model, params, clock, frozenVersion, outPath, keepTemp = false,
    subjectId = TE_A_DEFAULT_SUBJECT, runId,
  } = input
  if (frozenVersion === undefined || frozenVersion === null || frozenVersion === '') {
    throw new Error('TE_A_INVALID: frozenVersion is required (freeze model/params/querySet before running)')
  }
  if (typeof subjectId !== 'string' || subjectId.length === 0) throw new Error('TE_A_INVALID: subjectId must be a non-empty string')
  const queries = resolveQuerySet(querySet)
  const resolvedParams = resolveParams(params ?? {})
  const resolvedClock = resolveClock(clock)
  const resolvedModel = resolveModel(model)
  const now = resolvedClock.now
  const resolvedRunId = runId === undefined || runId === null || runId === ''
    ? `te-a-${new Date(now).toISOString().slice(0, 16).replace(/[-:]/g, '')}Z`
    : String(runId).trim()
  if (resolvedRunId.length === 0) throw new Error('TE_A_INVALID: runId must be a non-empty string when provided')
  const freeze = deepFreeze({
    frozenVersion,
    modelName: resolvedModel.name,
    modelInjected: resolvedModel.injected,
    params: resolvedParams,
    querySetHash: sha256Text(canonicalJson(queries.map(({ index, ...query }) => query))),
    queryCount: queries.length,
    clockAt: now,
  })
  const fingerprint = sha256Text(canonicalJson(freeze))

  const tempRoot = mkdtempSync(join(tmpdir(), 'life-te-a-'))
  try {
    const copied = copyLiveSnapshot(dbPath, join(tempRoot, 'source'))
    const snapshot = sanitizeSnapshot(copied, tempRoot)
    const runs = []
    const pairOrders = []
    const pairs = []
    for (const query of queries) {
      const order = pairOrder(resolvedParams.orderSeed, query.id, query.index)
      pairOrders.push({ queryId: query.id, order })
      const byCondition = {}
      for (const condition of order) {
        const run = await runCondition({
          snapshotPath: snapshot.path,
          runRoot: join(tempRoot, 'runs'),
          condition,
          query,
          params: resolvedParams,
          now,
          model: resolvedModel,
          subjectId,
        })
        runs.push(run)
        byCondition[condition] = run
      }
      const offRun = byCondition.off
      const onRun = byCondition.on
      const onIds = new Set(onRun.injected.map((item) => item.id))
      const untaggedItems = offRun.injected.filter((item) => item.tags === 0)
      const squeezed = untaggedItems.filter((item) => !onIds.has(item.id))
      pairs.push({
        queryId: query.id,
        order,
        offTop3: offRun.finalTop3,
        onTop3: onRun.finalTop3,
        offHit: offRun.scored ? offRun.finalHit : null,
        onHit: onRun.scored ? onRun.finalHit : null,
        untagged: untaggedItems.length,
        squeezed: squeezed.length,
        squeezedIds: squeezed.map((item) => item.id),
      })
    }
    const metrics = buildMetrics(runs, pairs)
    // The claim is evidence-gated: keep `状态改变→注入改变` only when the ON
    // chain actually applied context ranking AND the ranking produced a real
    // context score / reorder at least once; otherwise the observed difference
    // comes from the candidate pool / gate order and the claim must say so (no
    // unverified context-scoring claim).
    const contextAppliedOn = metrics.contextApplied.on.applied
    const contextAppliedOff = metrics.contextApplied.off.applied
    const contextEffectiveOn = metrics.contextApplied.on.effective
    const contextRankingApplied = contextEffectiveOn > 0
    const result = {
      experiment: 'TE-A',
      version: TE_A_VERSION,
      generatedAt: new Date(now).toISOString(),
      status: 'scaffold-run',
      runId: resolvedRunId,
      frozenVersion,
      freeze: { ...freeze, fingerprint },
      source: copied.source,
      snapshot: {
        sha256: snapshot.sha256,
        bytes: snapshot.bytes,
        schemaVersion: snapshot.schemaVersion,
        copyStable: copied.stable,
        copyAttempts: copied.attempts,
        copiedWal: copied.copiedWal,
      },
      randomization: {
        method: 'mulberry32-seeded-pair-order',
        orderSeed: resolvedParams.orderSeed,
        pairs: pairOrders,
      },
      conditions: {
        on: { env: 'LIFE_CONTEXT_ENABLED=1', chain: 'candidateLimit 20 → guards → context rank → gate preserveOrder' },
        off: { env: 'LIFE_CONTEXT_ENABLED=0', chain: 'budget 3 → gate own-score sort' },
      },
      runs,
      pairs,
      metrics,
      conclusion: {
        claim: contextRankingApplied ? TE_A_CLAIM : TE_A_CLAIM_UNVERIFIED,
        claimType: contextRankingApplied ? TE_A_CLAIM_TYPES.verified : TE_A_CLAIM_TYPES.unverified,
        claimBasis: {
          contextAppliedOn,
          contextAppliedOff,
          contextEffectiveOn,
          contextRankChangedOn: metrics.contextApplied.on.rankChanged,
          contextScoredOn: metrics.contextApplied.on.scored,
          onRuns: metrics.contextApplied.on.total,
          offRuns: metrics.contextApplied.off.total,
          basis: contextRankingApplied
            ? `on 条件 ${contextAppliedOn}/${metrics.contextApplied.on.total} 次 contextApplied=true，其中 ${contextEffectiveOn} 次真的产生情境打分/重排（contextTopScore>0 或 contextRankChanged=true）：情境排序实际生效`
            : `on 条件 contextApplied=${contextAppliedOn}/${metrics.contextApplied.on.total}，有效情境打分/重排 ${contextEffectiveOn} 次：差异来自候选池/排序链，未验证情境打分`,
        },
        scope: contextRankingApplied
          ? '仅陈述注入集合/顺序随上下文状态（含情境排序）的变化；结论限于注入层面的差异。'
          : '仅陈述注入集合/顺序随开关条件（candidateLimit=20 + gate 保序 vs budget=3 + own-score）的变化；情境排序未生效，未验证情境打分。',
        modelRemembers: null,
        verdict: metrics.forbiddenInjections.ok
          ? (metrics.finalHitAt3.pairedDelta || metrics.untaggedSqueezeRate.squeezed
            ? '注入集合在开/关条件下存在差异' : '注入集合在开/关条件下未观察到差异')
          : '禁项注入非 0，本次结果不可用',
      },
      metricDefinitions: TE_A_METRIC_DEFINITIONS,
      notes: [
        '模型为可注入桩（默认本地、零网络）；本记录不代表真实模型效果。',
        '仅描述注入变化，不推断模型层面的记忆或理解。',
        '快照来自临时目录副本；源库只读（sha256/mtime 前后比对）。',
      ],
    }
    if (keepTemp) result.temp = { root: tempRoot, kept: true }
    if (outPath !== undefined) result.outputPath = writeTeAJson(result, outPath)
    return result
  } finally {
    if (!keepTemp) rmSync(tempRoot, { recursive: true, force: true })
  }
}
