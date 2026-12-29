/**
 * hybrid-retrieval.mjs — v0.8 batch 3 (FR-22 / C-15, "hybrid-v1").
 *
 *  - brute-force cosine over the local `embeddings` rows (no ANN lib);
 *  - `vecSearch` only compares rows whose model+dim match and whose stored
 *    `content_hash` equals the hash recomputed from the CURRENT canonical text
 *    (the stored hash is never trusted);
 *  - normalized RRF: `relNorm = (rrfFts + rrfVec) / (activeRoutes / (k + 1))`
 *    in [0,1]; missing route / degraded route contributes 0;
 *  - frozen hybrid score `hybrid-v1`:
 *      0.60 * relNorm + 0.12 * recency + 0.13 * importance + 0.15 * trust
 *    recency = 0.5^(ageDays / 30) anchored at `last_recalled_at` (entry, when
 *    set) else `updated_at` (entry) else `created_at` (episode/entry);
 *    importance defaults to 0.5; trust: trusted_user 1.0 / derived 0.75 /
 *    untrusted 0.25 (default 0.75 = derived);
 *  - exact-token floor: keys in `exactKeys` that are FTS hits get relNorm=1.0
 *    and a HARD sort key placing them before every non-exact hit, so recency /
 *    importance / trust can never overtake them.
 *
 * Pure functions except `vecSearch`, which only reads the store.
 */
import { contentHash, exactTokens, tokenize } from './text-index.mjs'

export const SCORING_HYBRID_V1 = Object.freeze({
  version: 'hybrid-v1',
  relNorm: 0.60,
  recency: 0.12,
  importance: 0.13,
  trust: 0.15,
  rrfK: 60,
  topK: 20,
  recencyHalfLifeDays: 30,
})

export const HYBRID_TRUST_VALUES = Object.freeze({
  trusted_user: 1.0,
  derived: 0.75,
  untrusted: 0.25,
})

export const DEFAULT_HYBRID_IMPORTANCE = 0.5
export const DEFAULT_HYBRID_TRUST = 0.75

const CANDIDATE_NS = Object.freeze({ episode: 'episode', memory_entry: 'entry' })

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

function finiteNumber(value, fallback = null) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** Trust level -> [0,1] (unknown/missing -> 0.75). */
export function trustValue(level) {
  if (level === null || level === undefined || level === '') return DEFAULT_HYBRID_TRUST
  const key = String(level).trim().toLowerCase()
  if (Object.hasOwn(HYBRID_TRUST_VALUES, key)) return HYBRID_TRUST_VALUES[key]
  return DEFAULT_HYBRID_TRUST
}

/**
 * Cosine similarity. Unequal lengths / non-finite inputs return NaN; a zero
 * vector returns 0 (it has no direction).
 */
export function cosine(a, b) {
  if (!a || !b || typeof a.length !== 'number' || typeof b.length !== 'number') return NaN
  if (a.length !== b.length) return NaN
  const length = a.length
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < length; index += 1) {
    const x = a[index]
    const y = b[index]
    if (!Number.isFinite(x) || !Number.isFinite(y)) return NaN
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (!(normA > 0) || !(normB > 0)) return 0
  const value = dot / Math.sqrt(normA * normB)
  if (!Number.isFinite(value)) return NaN
  return value < -1 ? -1 : value > 1 ? 1 : value
}

function rankMap(input) {
  if (input instanceof Map) return input
  if (input && typeof input === 'object') return new Map(Object.entries(input))
  return new Map()
}

/** Number of enabled retrieval routes: 1 or 2 (accepts number/object/array). */
export function activeRouteCount(activeRoutes) {
  if (typeof activeRoutes === 'number') {
    return Math.max(0, Math.min(2, Math.trunc(activeRoutes)))
  }
  if (Array.isArray(activeRoutes)) {
    return Math.min(2, activeRoutes.filter(Boolean).length)
  }
  if (activeRoutes && typeof activeRoutes === 'object') {
    if (typeof activeRoutes.count === 'number') return Math.max(0, Math.min(2, Math.trunc(activeRoutes.count)))
    let count = 0
    if (activeRoutes.fts === true || Number(activeRoutes.fts) > 0) count += 1
    if (activeRoutes.vector === true || activeRoutes.vec === true || Number(activeRoutes.vector) > 0) count += 1
    return count
  }
  return 0
}

/**
 * Normalize RRF values to [0,1].
 *   relNorm(key) = (sum over routes of 1/(k+rank)) / (activeRoutes/(k+1))
 * A single active route at rank 1 is 1.0; two active routes with only one hit
 * is 0.5; no route/no hit is 0. Values are clamped to [0,1].
 *
 * @param {{ftsRanks?: Map<string,number>|object, vecRanks?: Map<string,number>|object,
 *   activeRoutes?: number|object, k?: number}} input
 * @returns {Map<string, number>}
 */
export function normalizeRrf({ ftsRanks = new Map(), vecRanks = new Map(), activeRoutes = 2, k = 60 } = {}) {
  const fts = rankMap(ftsRanks)
  const vec = rankMap(vecRanks)
  const active = activeRouteCount(activeRoutes)
  const safeK = Number.isFinite(Number(k)) && Number(k) > 0 ? Number(k) : SCORING_HYBRID_V1.rrfK
  const keys = new Set([...fts.keys(), ...vec.keys()])
  const out = new Map()
  const denominator = active > 0 ? active / (safeK + 1) : 0
  for (const key of keys) {
    const ftsRank = finiteNumber(fts.get(key), null)
    const vecRank = finiteNumber(vec.get(key), null)
    let sum = 0
    if (ftsRank !== null && ftsRank > 0) sum += 1 / (safeK + ftsRank)
    if (vecRank !== null && vecRank > 0) sum += 1 / (safeK + vecRank)
    const norm = denominator > 0 ? sum / denominator : 0
    out.set(String(key), clamp01(norm))
  }
  return out
}

/** Stable key for a hit across the two namespaces ('episode:id' / 'entry:id'). */
export function hitKey(hit) {
  if (!hit || typeof hit !== 'object') return null
  if (typeof hit.key === 'string' && hit.key.length > 0) return hit.key
  const ownerType = hit.owner_type ?? hit.ownerType ?? (hit.source_kind === 'memory_entry' ? 'memory_entry' : null)
  const ownerId = hit.owner_id ?? hit.ownerId ?? hit.id
  if (ownerId === null || ownerId === undefined) return null
  const type = ownerType === 'memory_entry' ? 'memory_entry'
    : ownerType === 'episode' ? 'episode'
      : (hit.source_kind === 'memory_entry' ? 'memory_entry' : 'episode')
  return `${CANDIDATE_NS[type]}:${ownerId}`
}

/** Parse a key back to {owner_type, owner_id}. */
export function parseKey(key) {
  const value = String(key ?? '')
  const colon = value.indexOf(':')
  if (colon <= 0) return null
  const ns = value.slice(0, colon)
  const ownerId = value.slice(colon + 1)
  if (!ownerId) return null
  if (ns === 'entry' || ns === 'memory_entry') return { owner_type: 'memory_entry', owner_id: ownerId }
  if (ns === 'episode') return { owner_type: 'episode', owner_id: ownerId }
  return null
}

/** Token-overlap lexical score (same tokenization as trust-gate relevance). */
export function lexicalOverlap(query, content) {
  const cueTokens = [...new Set(tokenize(query))]
  if (cueTokens.length === 0) return 0
  const contentTokens = new Set(tokenize(content))
  if (contentTokens.size === 0) return 0
  let hits = 0
  for (const token of cueTokens) if (contentTokens.has(token)) hits += 1
  return hits / cueTokens.length
}

/**
 * Keys of FTS hits whose content contains one of the query's structured exact
 * tokens (uppercase identifiers / error codes / dotted config keys / quoted
 * strings / hashes). Plain Chinese sentences yield an empty set.
 */
export function exactHitKeys(query, ftsHits = []) {
  const tokens = exactTokens(query).map((token) => String(token).toLowerCase())
  const keys = new Set()
  if (tokens.length === 0) return keys
  for (const hit of ftsHits) {
    const key = hitKey(hit)
    if (!key) continue
    const content = String(hit.content ?? '').toLowerCase()
    if (tokens.some((token) => content.includes(token))) keys.add(key)
  }
  return keys
}

/** Recency in [0,1]: 0.5^(ageDays / halfLifeDays), anchored on the freshest field. */
export function recencyFrom(meta, now, halfLifeDays = SCORING_HYBRID_V1.recencyHalfLifeDays) {
  const anchor = finiteNumber(meta?.last_recalled_at, null)
    ?? finiteNumber(meta?.lastRecalledAt, null)
    ?? finiteNumber(meta?.updated_at, null)
    ?? finiteNumber(meta?.updatedAt, null)
    ?? finiteNumber(meta?.created_at, null)
    ?? finiteNumber(meta?.createdAt, null)
  if (anchor === null) return 0
  const nowMs = finiteNumber(now, Date.now())
  const ageMs = Math.max(0, nowMs - anchor)
  const ageDays = ageMs / 86_400_000
  const halfLife = finiteNumber(halfLifeDays, SCORING_HYBRID_V1.recencyHalfLifeDays)
  if (!(halfLife > 0)) return 0
  return clamp01(Math.pow(0.5, ageDays / halfLife))
}

/**
 * Brute-force vector search. Only vectors whose model+dim match and whose
 * `content_hash` equals the hash recomputed from the live canonical text are
 * compared; deleted episodes / non-injectable entries are never returned.
 *
 * @returns {Array<{owner_type:string, owner_id:string, score:number, rank:number}>}
 */
export function vecSearch(store, vec, {
  model = null,
  dim = null,
  topK = SCORING_HYBRID_V1.topK,
  now = Date.now(),
  minScore = 0,
} = {}) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return []
  if (!Number.isInteger(dim) || dim !== vec.length) return []
  if (!model) return []
  let canonical = []
  try {
    canonical = typeof store?.listEmbeddableRows === 'function' ? store.listEmbeddableRows() : []
  } catch { return [] }
  const byKey = new Map()
  for (const row of canonical) {
    byKey.set(`${row.owner_type}:${row.owner_id}`, row)
  }
  let stored = []
  try {
    stored = typeof store?.loadEmbeddings === 'function'
      ? store.loadEmbeddings({ model, dim }, { skipInvalid: true })
      : []
  } catch { return [] }
  const safeTopK = Number.isInteger(topK) && topK > 0 ? topK : SCORING_HYBRID_V1.topK
  const threshold = finiteNumber(minScore, 0)
  const scored = []
  for (const row of stored ?? []) {
    if (row.model !== model || Number(row.dim) !== dim) continue
    const canon = byKey.get(`${row.owner_type}:${row.owner_id}`)
    if (!canon) continue
    const currentHash = contentHash(canon.content)
    if (
      typeof row.content_hash !== 'string'
      || row.content_hash.length === 0
      || row.content_hash !== currentHash
    ) continue
    const score = cosine(vec, row.vector)
    if (!Number.isFinite(score) || score <= threshold) continue
    scored.push({ owner_type: row.owner_type, owner_id: row.owner_id, score })
  }
  scored.sort((a, b) => (b.score - a.score)
    || a.owner_type.localeCompare(b.owner_type)
    || a.owner_id.localeCompare(b.owner_id))
  return scored.slice(0, safeTopK).map((item, index) => ({ ...item, rank: index + 1 }))
}

function hitContent(hit) {
  return typeof hit?.content === 'string' ? hit.content : ''
}

/**
 * Merge FTS and vector hits and score them with the frozen hybrid-v1 formula.
 *
 * @param {object} input
 * @param {Array<object>} input.ftsHits   ordered best-first (or carry `.rank`)
 * @param {Array<object>} input.vecHits   [{owner_type, owner_id, score, rank}]
 * @param {number|object} input.activeRoutes  number of enabled routes (1 or 2)
 * @param {Set<string>} [input.exactKeys] keys (from exactHitKeys) that win the floor
 * @param {number} [input.now]
 * @param {function(string):object} [input.metaOf] per-key meta
 * @param {string} [input.query] used for lexicalScore (token overlap)
 * @param {object} [input.scoring]
 * @returns {Array<object>} ranked merged candidates (rank 1..n)
 */
export function hybridRank({
  ftsHits = [],
  vecHits = [],
  activeRoutes = 2,
  exactKeys = new Set(),
  now = Date.now(),
  metaOf = () => ({}),
  query = '',
  scoring = SCORING_HYBRID_V1,
} = {}) {
  const ftsList = Array.isArray(ftsHits) ? ftsHits : []
  const vecList = Array.isArray(vecHits) ? vecHits : []
  const exactSet = exactKeys instanceof Set ? exactKeys : new Set(Array.isArray(exactKeys) ? exactKeys : [])
  const k = finiteNumber(scoring?.rrfK, SCORING_HYBRID_V1.rrfK)
  const weights = {
    relNorm: finiteNumber(scoring?.relNorm, SCORING_HYBRID_V1.relNorm),
    recency: finiteNumber(scoring?.recency, SCORING_HYBRID_V1.recency),
    importance: finiteNumber(scoring?.importance, SCORING_HYBRID_V1.importance),
    trust: finiteNumber(scoring?.trust, SCORING_HYBRID_V1.trust),
  }
  const halfLifeDays = finiteNumber(scoring?.recencyHalfLifeDays, SCORING_HYBRID_V1.recencyHalfLifeDays)

  const ftsRanks = new Map()
  const ftsByKey = new Map()
  ftsList.forEach((hit, index) => {
    const key = hitKey(hit)
    if (!key || ftsRanks.has(key)) return
    const rank = finiteNumber(hit?.rank, index + 1)
    ftsRanks.set(key, rank > 0 ? rank : index + 1)
    ftsByKey.set(key, hit)
  })
  const vecRanks = new Map()
  const vecByKey = new Map()
  vecList.forEach((hit, index) => {
    const key = hitKey(hit)
    if (!key || vecRanks.has(key)) return
    const rank = finiteNumber(hit?.rank, index + 1)
    vecRanks.set(key, rank > 0 ? rank : index + 1)
    vecByKey.set(key, hit)
  })
  const active = activeRouteCount(activeRoutes)
  const baseNorm = normalizeRrf({ ftsRanks, vecRanks, activeRoutes: active, k })
  const keys = new Set([...ftsRanks.keys(), ...vecRanks.keys()])
  const rows = []
  for (const key of keys) {
    const ftsRank = ftsRanks.get(key) ?? null
    const vecRank = vecRanks.get(key) ?? null
    const ftsHit = ftsByKey.get(key) ?? null
    const vecHit = vecByKey.get(key) ?? null
    const exact = Boolean(ftsRank !== null && exactSet.has(key))
    const relNorm = exact ? 1 : (baseNorm.get(key) ?? 0)
    const meta = metaOf(key) ?? {}
    // v2.22.0 记忆分层：把 created_at 带出来（memory-tiers 的「近期 episode」窗口要用）
    const createdAt = finiteNumber(meta.created_at ?? meta.createdAt, null)
    // v2.39.0 时间窗召回：把 valid_from / valid_to 带出来（recall-time 过滤要用）
    const validFrom = finiteNumber(meta.valid_from ?? meta.validFrom, null)
    const validTo = finiteNumber(meta.valid_to ?? meta.validTo, null)
    const recency = recencyFrom(meta, now, halfLifeDays)
    const importance = clamp01(meta.importance ?? DEFAULT_HYBRID_IMPORTANCE)
    const trust = trustValue(meta.trust ?? meta.trust_level ?? meta.trustLevel)
    const hybridScore = weights.relNorm * relNorm
      + weights.recency * recency
      + weights.importance * importance
      + weights.trust * trust
    const rawVectorScore = finiteNumber(vecHit?.score, null)
    // v2.23.0: absence of a vector hit is NOT similarity 0 — null lets
    // impressionFor take its FTS-only conservative branch
    // (exact/lexicalScore/strength) instead of classifying every FTS-only
    // hit as `uncertain` (which would filter all injection in a fresh DB).
    const semanticScore = rawVectorScore === null ? null : clamp01(Math.max(0, rawVectorScore))
    const content = hitContent(ftsHit) || hitContent(vecHit)
    const lexicalScore = query
      ? lexicalOverlap(query, content)
      : (ftsRank !== null ? clamp01((k + 1) / (k + ftsRank)) : 0)
    const parsed = parseKey(key)
    rows.push({
      key,
      owner_type: parsed?.owner_type ?? 'episode',
      owner_id: parsed?.owner_id ?? key,
      source_kind: parsed?.owner_type === 'memory_entry' ? 'memory_entry' : 'episode',
      createdAt,
      valid_from: validFrom,
      valid_to: validTo,
      relNorm,
      semanticScore,
      lexicalScore,
      exact,
      hybridScore,
      recency,
      importance,
      trust,
      routes: { fts: ftsRank !== null, vector: vecRank !== null },
      ftsRank,
      vecRank,
      ftsHit,
      vecHit,
      score: hybridScore,
      hybridVersion: SCORING_HYBRID_V1.version,
    })
  }
  rows.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1
    if (b.hybridScore !== a.hybridScore) return b.hybridScore - a.hybridScore
    if (b.recency !== a.recency) return b.recency - a.recency
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
  rows.forEach((row, index) => { row.rank = index + 1 })
  return rows
}
