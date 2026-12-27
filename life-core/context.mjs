/**
 * context.mjs — v1.0 batch 2 (FR-41..46; C-20/21/22): 情境激活 `context-v1`.
 *
 * Pure functions only: zero model calls, zero I/O except the notice file
 * helpers at the bottom (used by 3210/capture). Every scoring constant is
 * frozen here and versioned as `context-v1`; changing one means a new version.
 *
 *   - tabs are lightweight tags on memory_entry / episode / entity (never
 *     documents), five dims (topic/entity/scene/state/time_band), source
 *     (owner/rule/process/import) and state (active/retired);
 *   - the per-turn query is derived from the cue, local clock, confirmed
 *     entities and (only when inference is on) active fast-layer affect;
 *   - `m_d = max(active tags of dim d)` with equality 1 / alias 0.5 /
 *     ambiguous ignored; fixed denominator Σw = 1;
 *     `finalScore = min(1, hybridScore + beta * contextScore)`;
 *   - ranking key (after admission, before budget): exact → finalScore →
 *     original hybrid rank → id. Zero-gain items keep their hybrid rank.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { exactTokens, tokenize } from './text-index.mjs'

export const CONTEXT_VERSION = 'context-v1'

export const SCORING_CONTEXT_V1 = Object.freeze({
  version: CONTEXT_VERSION,
  beta: 0.20,
  aliasMatch: 0.5,
  minTagConfidence: 0.5,
  dims: Object.freeze({ topic: 0.30, entity: 0.25, scene: 0.20, state: 0.15, time_band: 0.10 }),
  maxTagsPerItem: 12,
  maxQueryValuesPerDim: 8,
  maxCandidates: 20,
})

export const CONTEXT_LIMITS = Object.freeze({
  maxActiveTags: 12,
  maxRuleTags: 3,
  maxVocab: 500,
  maxGroups: 100,
  maxAliasesPerEntity: 8,
  valueMaxChars: 40,
  snippetMaxChars: 120,
  maxScanPerRecall: 240,
})

export const CONTEXT_DIMS = Object.freeze(['topic', 'entity', 'scene', 'state', 'time_band'])
export const CONTEXT_SOURCES = Object.freeze(['owner', 'rule', 'process', 'import'])
export const CONTEXT_OWNER_KINDS = Object.freeze(['memory_entry', 'episode', 'entity'])
export const RULE_TAG_DIMS = Object.freeze(['topic', 'entity', 'scene', 'time_band'])
export const CONTEXT_STATES = Object.freeze(['active', 'retired'])

/** `time_band` values in display order; display labels are Chinese. */
export const TIME_BANDS = Object.freeze(['morning', 'forenoon', 'afternoon', 'evening', 'late'])
export const TIME_BAND_LABELS = Object.freeze({
  morning: '早晨', forenoon: '上午', afternoon: '下午', evening: '晚上', late: '深夜',
})
/** [startHour, endHour) local clock; `late` wraps midnight. */
export const TIME_BAND_HOURS = Object.freeze({
  morning: [5, 9], forenoon: [9, 12], afternoon: [12, 18], evening: [18, 23], late: [23, 5],
})

/** `state` is an enum; the UI shows blame-free Chinese wording. */
export const STATE_VALUES = Object.freeze(['warmth', 'frustration', 'worry', 'relief', 'uncertain'])
export const STATE_LABELS = Object.freeze({
  warmth: '暖意', frustration: '有点烦', worry: '有点担心', relief: '松了口气', uncertain: '拿不准',
})

/** Degrade reasons for the context layer only (never added to DEGRADE_REASONS). */
export const CONTEXT_REASONS = Object.freeze(['disabled', 'no_query', 'no_tags', 'store_unavailable', 'deadline'])

export const AUTOTAG_STATE_FILE = 'context-autotag-state.json'
export const CONTEXT_NOTICE_VERSION = 'context-autotag-v1'
export const CONTEXT_NOTICE_EVENT = 'context_autotag_notice_seen'
export const CONTEXT_TAG_EVENT = Object.freeze({
  added: 'context_tag_added', retired: 'context_tag_retired', restored: 'context_tag_restored', cleared: 'context_tag_cleared',
})
export const CONTEXT_GUARD_EVENT = Object.freeze({ set: 'context_guard_set', revoked: 'context_guard_revoked', readFailed: 'context_guard_read_failed' })
export const CONTEXT_CORRECTION_EVENT = 'context_correction'

/**
 * Documented code defaults are 0 (off) for both the activation switch and
 * auto-tagging; the v1.0 release defaults below turn both on (U3/Q2) and are
 * what an unconfigured install resolves to. An explicit 0 (settings file or
 * env) still turns either off. `LIFE_CONTEXT_TRACE_ENABLED` defaults to 1.
 * Read env booleans without throwing on junk.
 */
export const CONTEXT_FLAG_DEFAULTS = Object.freeze({ context: false, autotag: false, trace: true })
export const CONTEXT_RELEASE_DEFAULTS = Object.freeze({ context: true, autotag: true, trace: true })

function envBool(value) {
  if (value === undefined || value === null || value === '') return undefined
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return undefined
}

/**
 * Resolve the switch: 3210/owner file > env > v1.0 release default (1).
 * The historical code default (0) remains documented in CONTEXT_FLAG_DEFAULTS
 * but is not what an unconfigured install runs: the v1.0 release profile ships
 * both switches on; an explicit file/env 0 still turns them off.
 */
export function resolveContextEnabled({ settings = null, env = process.env } = {}) {
  const fromFile = settings?.context?.enabled
  if (typeof fromFile === 'boolean') return fromFile
  const fromEnv = envBool(env?.LIFE_CONTEXT_ENABLED)
  return fromEnv === undefined ? CONTEXT_RELEASE_DEFAULTS.context : fromEnv
}

/** Auto-tag switch: owner file > env > v1.0 release default (1). */
export function resolveContextAutotagEnabled({ settings = null, env = process.env } = {}) {
  const fromFile = settings?.context?.autotag
  if (typeof fromFile === 'boolean') return fromFile
  const fromEnv = envBool(env?.LIFE_CONTEXT_AUTOTAG_ENABLED)
  return fromEnv === undefined ? CONTEXT_RELEASE_DEFAULTS.autotag : fromEnv
}

export function resolveContextTraceEnabled({ settings = null, env = process.env } = {}) {
  const fromFile = settings?.context?.trace
  if (typeof fromFile === 'boolean') return fromFile
  const fromEnv = envBool(env?.LIFE_CONTEXT_TRACE_ENABLED)
  return fromEnv === undefined ? CONTEXT_RELEASE_DEFAULTS.trace : fromEnv
}

function pad2(n) { return String(n).padStart(2, '0') }

/**
 * Local wall-clock hour for `now` in `tz` (IANA zone/offset; omitted/invalid ->
 * the host's system zone). `LIFE_TIMEZONE` is honoured when `tz` is absent.
 */
export function localHour(now = Date.now(), tz) {
  const zone = tz ?? process.env?.LIFE_TIMEZONE ?? undefined
  const date = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now())
  if (typeof zone === 'string' && zone.trim().length > 0) {
    try {
      const formatted = new Intl.DateTimeFormat('en-US', {
        timeZone: zone.trim(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(date)
      const hour = Number(String(formatted).slice(0, 2))
      if (Number.isFinite(hour)) return ((hour % 24) + 24) % 24
    } catch { /* fall back to the system zone */ }
  }
  return date.getHours()
}

/** 5-9 morning / 9-12 forenoon / 12-18 afternoon / 18-23 evening / 23-5 late. */
export function timeBand(now = Date.now(), tz) {
  const hour = localHour(now, tz)
  if (hour >= 5 && hour < 9) return 'morning'
  if (hour >= 9 && hour < 12) return 'forenoon'
  if (hour >= 12 && hour < 18) return 'afternoon'
  if (hour >= 18 && hour < 23) return 'evening'
  return 'late'
}

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return Math.max(0, Math.min(1, n))
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function asciiWord(value) {
  return /^[a-z0-9_.#/-]+$/i.test(value)
}

/** Does `text` contain `needle` as a whole ASCII token / CJK substring? */
function containsTerm(text, needle) {
  const haystack = String(text ?? '').toLowerCase()
  const term = String(needle ?? '').toLowerCase().trim()
  if (!term) return false
  if (asciiWord(term)) {
    return new RegExp(`(^|[^a-z0-9])${escapeRegExp(term)}([^a-z0-9]|$)`, 'i').test(haystack)
  }
  return haystack.includes(term)
}

/**
 * Build the in-memory vocabulary index from `context_vocab` rows (or accept an
 * already-built index). Each dim maps value -> { value, aliases, weightMultiplier };
 * alias -> canonical value (null when the alias maps to >1 value = ambiguous).
 */
export function buildContextVocab(rows = []) {
  const byDim = {}
  const alias = {}
  for (const dim of CONTEXT_DIMS) { byDim[dim] = new Map(); alias[dim] = new Map() }
  const list = Array.isArray(rows) ? rows : []
  let count = 0
  for (const row of list) {
    if (count >= CONTEXT_LIMITS.maxVocab) break
    if (!row || typeof row !== 'object') continue
    const dim = String(row.dim ?? '')
    if (!CONTEXT_DIMS.includes(dim)) continue
    const value = String(row.value ?? '').trim()
    if (!value || value.length > CONTEXT_LIMITS.valueMaxChars) continue
    let aliases = row.aliases ?? row.aliases_json ?? []
    if (typeof aliases === 'string') {
      try { aliases = JSON.parse(aliases) } catch { aliases = [] }
    }
    if (!Array.isArray(aliases)) aliases = []
    const cleanAliases = [...new Set(aliases
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0 && item.length <= CONTEXT_LIMITS.valueMaxChars && item !== value))]
      .slice(0, CONTEXT_LIMITS.maxAliasesPerEntity)
    const multiplier = clamp01(row.weightMultiplier ?? row.weight_multiplier ?? 1)
    byDim[dim].set(value, { value, aliases: cleanAliases, weightMultiplier: multiplier })
    for (const name of cleanAliases) {
      const key = name.toLowerCase()
      if (!alias[dim].has(key)) alias[dim].set(key, value)
      else if (alias[dim].get(key) !== value) alias[dim].set(key, null)
    }
    count += 1
  }
  return { byDim, alias, size: count }
}

function normalizeVocab(vocab) {
  if (vocab && vocab.byDim && vocab.alias) return vocab
  return buildContextVocab(Array.isArray(vocab) ? vocab : [])
}

function confirmedEntityList(confirmedEntities) {
  const list = Array.isArray(confirmedEntities) ? confirmedEntities : []
  const out = []
  for (const entity of list) {
    if (!entity || typeof entity !== 'object') continue
    if (entity.status !== undefined && entity.status !== 'confirmed') continue
    const name = String(entity.canonical_name ?? entity.canonicalName ?? entity.name ?? '').trim()
    if (!name) continue
    let aliases = entity.aliases ?? entity.aliases_json ?? []
    if (typeof aliases === 'string') {
      try { aliases = JSON.parse(aliases) } catch { aliases = [] }
    }
    if (!Array.isArray(aliases)) aliases = []
    out.push({
      id: entity.id !== undefined && entity.id !== null ? String(entity.id) : name,
      canonical: name,
      aliases: [...new Set(aliases.map((item) => String(item ?? '').trim()).filter((item) => item && item !== name))]
        .slice(0, CONTEXT_LIMITS.maxAliasesPerEntity),
      status: entity.status ?? 'confirmed',
    })
  }
  return out
}

function dimAliasSet() {
  return { topic: new Set(), entity: new Set(), scene: new Set(), state: new Set(), time_band: new Set() }
}

/**
 * Per-turn context query. Missing/empty dim → [] (arrays) or null (scene/state);
 * it never guesses, never fills, never calls a model.
 *
 * @returns {{topic:string[],entity:string[],scene:string|null,state:string[]|null,time_band:string|null}}
 */
export function buildContextQuery({
  cue = '', now = Date.now(), tz, confirmedEntities = [], affectMarkers = [], sessionScene = null,
  vocab = null, stateInference = true,
} = {}) {
  const index = normalizeVocab(vocab)
  const text = String(cue ?? '')
  const aliases = dimAliasSet()

  // topic: vocab.topic value/alias present in the cue (≤ maxQueryValuesPerDim)
  const topic = []
  const topics = [...index.byDim.topic.values()]
  topics.sort((a, b) => b.value.length - a.value.length)
  for (const entry of topics) {
    if (topic.length >= SCORING_CONTEXT_V1.maxQueryValuesPerDim) break
    if (containsTerm(text, entry.value)) { topic.push(entry.value); continue }
    const hitAlias = entry.aliases.find((alias) => containsTerm(text, alias)
      && index.alias.topic.get(String(alias).toLowerCase()) === entry.value)
    if (hitAlias) { topic.push(entry.value); aliases.topic.add(entry.value) }
  }

  // entity: only confirmed entities; alias match = 0.5, ambiguous alias ignored
  const entities = confirmedEntityList(confirmedEntities)
  const entity = []
  const matchedAliasTerms = new Map()
  for (const item of entities) {
    for (const alias of item.aliases) {
      if (!containsTerm(text, alias)) continue
      const set = matchedAliasTerms.get(alias.toLowerCase()) ?? new Set()
      set.add(item.id)
      matchedAliasTerms.set(alias.toLowerCase(), set)
    }
  }
  for (const item of entities) {
    if (entity.length >= SCORING_CONTEXT_V1.maxQueryValuesPerDim) break
    if (containsTerm(text, item.canonical)) { entity.push(item.canonical); continue }
    const aliasHit = item.aliases.find((alias) => {
      if (!containsTerm(text, alias)) return false
      const set = matchedAliasTerms.get(alias.toLowerCase())
      return set && set.size === 1
    })
    if (aliasHit) { entity.push(item.canonical); aliases.entity.add(item.canonical) }
  }

  // scene: only an explicit host/owner value; never guessed from content
  const scene = typeof sessionScene === 'string' && sessionScene.trim().length > 0
    ? sessionScene.trim().slice(0, CONTEXT_LIMITS.valueMaxChars)
    : null

  // state: only when inference is on; active fast-layer affect ≥0.3, unexpired, ≤3
  let state = null
  if (stateInference && Array.isArray(affectMarkers) && affectMarkers.length > 0) {
    const values = []
    for (const marker of affectMarkers) {
      if (!marker || typeof marker !== 'object') continue
      if (marker.state !== undefined && marker.state !== 'active') continue
      const intensity = Number(marker.intensity ?? 0)
      if (!Number.isFinite(intensity) || intensity < 0.3) continue
      const expires = Number(marker.expires_at ?? marker.expiresAt ?? Infinity)
      if (Number.isFinite(expires) && expires <= Number(now)) continue
      const kind = String(marker.kind ?? '')
      if (!STATE_VALUES.includes(kind) || values.includes(kind)) continue
      values.push(kind)
      if (values.length >= 3) break
    }
    state = values.length > 0 ? values : null
  }

  const query = {
    topic: [...new Set(topic)].slice(0, SCORING_CONTEXT_V1.maxQueryValuesPerDim),
    entity: [...new Set(entity)].slice(0, SCORING_CONTEXT_V1.maxQueryValuesPerDim),
    scene,
    state,
    time_band: timeBand(now, tz),
  }
  // Provenance of alias matches: kept non-enumerable so the trace `query`
  // stays exactly the five public dims.
  Object.defineProperty(query, 'aliases', { value: aliases, enumerable: false, configurable: true })
  Object.defineProperty(query, 'meta', {
    value: { version: CONTEXT_VERSION, builtAt: Number(now) || Date.now() },
    enumerable: false,
    configurable: true,
  })
  return query
}

/** True when the query carries at least one value in any dim. */
export function hasContextQueryValues(query) {
  if (!query || typeof query !== 'object') return false
  for (const dim of CONTEXT_DIMS) {
    const value = query[dim]
    if (Array.isArray(value) ? value.length > 0 : (value !== null && value !== undefined && String(value).length > 0)) return true
  }
  return false
}

/**
 * Pure decision table for the context layer's degrade reasons (FR-42/C-21):
 * disabled | store_unavailable | deadline | no_query | no_tags → applied:false.
 * Never throws; never adds to DEGRADE_REASONS.
 */
export function resolveContextOutcome({
  enabled = false, query = null, tagsByOwner = null, storeError = null, deadlineHit = false,
} = {}) {
  if (enabled !== true) return { applied: false, reason: 'disabled' }
  if (storeError) return { applied: false, reason: 'store_unavailable' }
  if (deadlineHit === true) return { applied: false, reason: 'deadline' }
  if (!query || !hasContextQueryValues(query)) return { applied: false, reason: 'no_query' }
  let any = false
  try {
    const lists = tagsByOwner instanceof Map ? [...tagsByOwner.values()] : Object.values(tagsByOwner ?? {})
    any = lists.some((list) => Array.isArray(list) && list.length > 0)
  } catch { any = false }
  if (!any) return { applied: false, reason: 'no_tags' }
  return { applied: true, reason: null }
}

function tagAliasesFor(index, dim, value) {
  const entry = index.byDim[dim]?.get(value)
  if (entry) return entry.aliases
  return []
}

/**
 * Score one set of tags against the query.
 *
 * `m_d = max over active tags of dim d of (1 equality | 0.5 alias) * multiplier`
 * where `multiplier = clamp(weight_multiplier, 0, 1)`.
 * `contextScore = Σ_d w_d · m_d` with the fixed weights (Σw = 1).
 *
 * @returns {{score:number, dims:Array<{dim:string,match:number,weight:number,contribution:number}>}}
 *   `dims` lists only dims with match > 0.
 */
export function scoreContext({ query, tags = [], vocab = null } = {}) {
  const index = normalizeVocab(vocab)
  const out = []
  if (!query || typeof query !== 'object') return { score: 0, dims: [] }
  const list = Array.isArray(tags) ? tags : []
  for (const dim of CONTEXT_DIMS) {
    const weight = SCORING_CONTEXT_V1.dims[dim]
    const raw = query[dim]
    const values = Array.isArray(raw) ? raw.map(String) : (raw === null || raw === undefined || raw === '' ? [] : [String(raw)])
    if (values.length === 0) continue
    const aliasValues = query.aliases?.[dim] ?? new Set()
    let best = 0
    for (const tag of list) {
      if (!tag || typeof tag !== 'object' || tag.dim !== dim) continue
      if (tag.state !== undefined && tag.state !== 'active') continue
      const confidence = tag.confidence === undefined || tag.confidence === null ? 1 : Number(tag.confidence)
      if (!Number.isFinite(confidence) || confidence < SCORING_CONTEXT_V1.minTagConfidence) continue
      const value = String(tag.value ?? '')
      if (!value) continue
      let match = 0
      if (values.includes(value)) {
        match = aliasValues.has(value) ? SCORING_CONTEXT_V1.aliasMatch : 1
      } else {
        // alias in either direction through the vocabulary index
        const tagAliases = tagAliasesFor(index, dim, value)
        const queryAliases = values.flatMap((q) => tagAliasesFor(index, dim, q))
        const tagAliasHit = tagAliases.some((alias) => values.includes(alias)
          && index.alias[dim]?.get(String(alias).toLowerCase()) === value)
        const queryAliasHit = values.some((q) => queryAliases.includes(value)
          && index.alias[dim]?.get(String(value).toLowerCase()) === q)
        if (tagAliasHit || queryAliasHit) match = SCORING_CONTEXT_V1.aliasMatch
        else if (tagAliases.some((alias) => values.includes(alias))) match = SCORING_CONTEXT_V1.aliasMatch
      }
      if (match === 0) continue
      const entry = index.byDim[dim]?.get(value)
      const multiplier = entry ? entry.weightMultiplier : 1
      const adjusted = match * multiplier
      if (adjusted > best) best = adjusted
    }
    if (best > 0) {
      out.push({ dim, match: best, weight, contribution: weight * best })
    }
  }
  const score = out.reduce((sum, item) => sum + item.contribution, 0)
  return { score, dims: out }
}

/**
 * Rank candidates: exact → finalScore → originalRank → id.
 * `hybridScore` is the input order's hybrid score; `finalScore = min(1,
 * hybridScore + beta * contextScore)`. Zero-gain and capped ties keep the
 * original hybrid order because `originalRank` breaks the tie.
 *
 * @param {object} input {candidates, query, tagsByOwner, vocab}
 * @returns {{candidates:object[], applied:boolean, reason:string|null, score:number,
 *   dims:Array, query:object}}
 */
export function applyContextRanking({ candidates = [], query = null, tagsByOwner = new Map(), vocab = null } = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const publicQuery = query && typeof query === 'object'
    ? {
      topic: Array.isArray(query.topic) ? [...query.topic] : [],
      entity: Array.isArray(query.entity) ? [...query.entity] : [],
      scene: query.scene ?? null,
      state: Array.isArray(query.state) ? [...query.state] : (query.state ?? null),
      time_band: query.time_band ?? null,
    }
    : { topic: [], entity: [], scene: null, state: null, time_band: null }
  const emptyResult = (reason) => ({
    candidates: list.map((item, index) => ({
      ...item,
      contextScore: 0,
      dims: [],
      originalRank: Number.isFinite(Number(item?.originalRank)) ? Number(item.originalRank) : index + 1,
      newRank: Number.isFinite(Number(item?.newRank)) ? Number(item.newRank) : index + 1,
      finalScore: Number.isFinite(Number(item?.hybridScore)) ? Math.min(1, Number(item.hybridScore)) : Number(item?.score ?? 0),
    })),
    applied: false,
    reason,
    score: 0,
    dims: [],
    query: publicQuery,
  })
  if (!query || !hasContextQueryValues(query)) return emptyResult('no_query')
  if (list.length === 0) return emptyResult('no_tags')
  const lookupTags = (item) => {
    if (tagsByOwner instanceof Map) return tagsByOwner.get(String(item?.id)) ?? []
    if (tagsByOwner && typeof tagsByOwner === 'object') return tagsByOwner[String(item?.id)] ?? []
    return []
  }
  const anyTags = list.some((item) => lookupTags(item).length > 0)
  if (!anyTags) return emptyResult('no_tags')

  const enriched = list.map((item, index) => {
    const scored = scoreContext({ query, tags: lookupTags(item), vocab })
    const hybrid = Number.isFinite(Number(item?.hybridScore)) ? Number(item.hybridScore) : Number(item?.score ?? 0)
    const finalScore = Math.min(1, hybrid + SCORING_CONTEXT_V1.beta * scored.score)
    return {
      ...item,
      contextScore: scored.score,
      dims: scored.dims,
      originalRank: Number.isFinite(Number(item?.originalRank)) ? Number(item.originalRank) : index + 1,
      finalScore,
    }
  })
  enriched.sort((a, b) => {
    const exactA = a.exact === true ? 1 : 0
    const exactB = b.exact === true ? 1 : 0
    if (exactA !== exactB) return exactB - exactA
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore
    if (a.originalRank !== b.originalRank) return a.originalRank - b.originalRank
    return String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })
  const ranked = enriched.map((item, index) => ({ ...item, newRank: index + 1 }))
  const top = ranked[0]
  return {
    candidates: ranked,
    applied: true,
    reason: null,
    score: top?.contextScore ?? 0,
    dims: top?.dims ?? [],
    query: publicQuery,
  }
}

/**
 * Rule / process auto-tag plan for one item (pure; no DB writes).
 *
 * Rules are limited to `topic/entity/scene/time_band`; `state` is only ever a
 * `process` tag, and only when inference is on (`confidence >= 0.5`). When the
 * auto-tag switch is off or the first notice is not confirmed, NO `rule` tag
 * is planned (Q2). `time_band` uses the item's creation time when present.
 *
 * @returns {{tags:Array<{dim:string,value:string,source:string,confidence:number}>, skipped:string|null}}
 */
export function autoTagPlan({
  entry = {}, now = Date.now(), tz, vocab = null, confirmedEntities = [], sessionScene = null,
  inferenceOn = false, noticeSeen = false, autotagEnabled = true,
} = {}) {
  const tags = []
  const index = normalizeVocab(vocab)
  const content = String(entry?.content ?? entry?.text ?? '')
  const ruleAllowed = autotagEnabled !== false && noticeSeen === true
  let skipped = null
  if (!ruleAllowed) skipped = (autotagEnabled === false) ? 'autotag_disabled' : 'notice_not_seen'

  if (ruleAllowed && content.length > 0) {
    // topic: vocab.topic value/alias hit in the entry content (≤ maxRuleTags)
    let topicCount = 0
    for (const item of index.byDim.topic.values()) {
      if (topicCount >= CONTEXT_LIMITS.maxRuleTags) break
      const hit = containsTerm(content, item.value)
        || item.aliases.some((alias) => containsTerm(content, alias)
          && index.alias.topic.get(String(alias).toLowerCase()) === item.value)
      if (!hit) continue
      tags.push({ dim: 'topic', value: item.value, source: 'rule', confidence: 1 })
      topicCount += 1
    }
    // entity: confirmed entities only (canonical/alias exact hit), ≤2
    const entities = confirmedEntityList(confirmedEntities)
    let entityCount = 0
    for (const item of entities) {
      if (entityCount >= 2) break
      const hit = containsTerm(content, item.canonical)
        || item.aliases.some((alias) => containsTerm(content, alias))
      if (!hit) continue
      tags.push({ dim: 'entity', value: item.canonical, source: 'rule', confidence: 1 })
      entityCount += 1
    }
    // scene: explicit host/owner value only
    if (typeof sessionScene === 'string' && sessionScene.trim().length > 0) {
      tags.push({ dim: 'scene', value: sessionScene.trim().slice(0, CONTEXT_LIMITS.valueMaxChars), source: 'rule', confidence: 1 })
    }
    // time_band: the item's creation clock (falls back to now)
    const created = Number.isFinite(Number(entry?.created_at ?? entry?.createdAt))
      ? Number(entry.created_at ?? entry.createdAt)
      : Number(now)
    tags.push({ dim: 'time_band', value: timeBand(created, tz), source: 'rule', confidence: 1 })
  }

  // state: process-only, inference switch on, confidence ≥ minTagConfidence
  if (inferenceOn === true) {
    let values = entry?.state ?? entry?.stateTags ?? entry?.state_tags ?? []
    if (typeof values === 'string') values = [values]
    if (Array.isArray(values)) {
      const clean = [...new Set(values.map((item) => String(item ?? '')).filter((item) => STATE_VALUES.includes(item)))]
      for (const value of clean.slice(0, 3)) {
        tags.push({ dim: 'state', value, source: 'process', confidence: 0.7 })
      }
    }
  }

  // Deduplicate by dim+value and cap at maxTagsPerItem.
  const seen = new Set()
  const unique = []
  for (const tag of tags) {
    const key = `${tag.dim}\u0000${tag.value}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(tag)
  }
  return { tags: unique.slice(0, SCORING_CONTEXT_V1.maxTagsPerItem), skipped }
}

/* -------------------------------------------------------------------------- */
/* Auto-tag notice state (`<root>/context-autotag-state.json`)                */
/* -------------------------------------------------------------------------- */

function readJsonFile(path) {
  try {
    if (!path || !existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

/** Read `{noticeSeenAt}` from `<root>/context-autotag-state.json`. */
export function readAutotagState(root) {
  const state = root ? readJsonFile(join(root, AUTOTAG_STATE_FILE)) : null
  const at = state && Number.isFinite(Number(state.noticeSeenAt)) && Number(state.noticeSeenAt) > 0
    ? Number(state.noticeSeenAt)
    : null
  return { noticeSeenAt: at, seen: at !== null, corrupt: Boolean(root && !state) }
}

function writeStateAtomic(root, file, payload) {
  if (typeof root !== 'string' || root.length === 0) throw new Error('context state root is required')
  const path = join(root, file)
  try { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }) } catch {}
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

/** Persist the first-notice acknowledgement (also mirrored in audit_log). */
export function writeAutotagState(root, { noticeSeenAt = Date.now(), actor = 'owner' } = {}) {
  const at = Number.isFinite(Number(noticeSeenAt)) && Number(noticeSeenAt) > 0 ? Number(noticeSeenAt) : Date.now()
  writeStateAtomic(root, AUTOTAG_STATE_FILE, {
    version: 1, noticeSeenAt: at, notice_version: CONTEXT_NOTICE_VERSION, updatedBy: actor, updatedAt: Date.now(),
  })
  return { noticeSeenAt: at }
}

/**
 * Read whether the auto-tag notice was acknowledged: audit row is
 * authoritative (survives a lost state file), the state file is the cache.
 */
export function readAutotagNoticeSeen(store, subjectId = 'default', { root = null } = {}) {
  let seenAt = null
  let source = 'none'
  try {
    const row = store?.db && typeof store.db.prepare === 'function'
      ? store.db.prepare('SELECT created_at, payload_json FROM audit_log WHERE subject_id = ? AND event = ? ORDER BY created_at DESC LIMIT 1')
        .get(subjectId, CONTEXT_NOTICE_EVENT)
      : (typeof store?.listAudit === 'function'
        ? store.listAudit(subjectId, 1000).find((item) => item.event === CONTEXT_NOTICE_EVENT)
        : null)
    if (row) {
      let payload = null
      try { payload = JSON.parse(row.payload_json ?? '{}') } catch { payload = {} }
      const versionOk = payload?.notice_version === undefined || payload.notice_version === CONTEXT_NOTICE_VERSION
      if (versionOk) {
        const at = Number(payload?.notice_seen_at ?? row.created_at)
        seenAt = Number.isFinite(at) && at > 0 ? at : 0
        source = 'audit'
      }
    }
  } catch { seenAt = null }
  if (seenAt === null && typeof root === 'string' && root.length > 0) {
    const state = readAutotagState(root)
    if (state.noticeSeenAt !== null) { seenAt = state.noticeSeenAt; source = 'file' }
  }
  return { seen: seenAt !== null, seenAt, source }
}

/** Record the one-time notice acknowledgement: audit (authoritative) + file. */
export function markAutotagNoticeSeen(store, subjectId = 'default', { root = null, now = Date.now(), actor = 'owner' } = {}) {
  const current = readAutotagNoticeSeen(store, subjectId, { root: null })
  let seenAt = current.seenAt
  let recorded = false
  if (!current.seen) {
    if (!store || typeof store.recordAudit !== 'function') throw new Error('context notice requires store.recordAudit')
    store.recordAudit(subjectId, CONTEXT_NOTICE_EVENT, {
      notice_seen_at: now, notice_version: CONTEXT_NOTICE_VERSION, actor,
    })
    seenAt = now
    recorded = true
  }
  if (typeof root === 'string' && root.length > 0) writeAutotagState(root, { noticeSeenAt: seenAt ?? now, actor })
  return { seen: true, seenAt, recorded, source: 'audit' }
}

/** Small stable summary for the 3210 settings card (no raw text). */
export function contextPublicSummary({ enabled = false, autotag = false, noticeSeen = false, weights = SCORING_CONTEXT_V1.dims } = {}) {
  return {
    version: CONTEXT_VERSION,
    enabled: enabled === true,
    autotag: autotag === true,
    noticeSeen: noticeSeen === true,
    beta: SCORING_CONTEXT_V1.beta,
    dims: CONTEXT_DIMS.map((dim) => ({ dim, weight: weights[dim], label: dim })),
    timeBands: TIME_BANDS.map((band) => ({ value: band, label: TIME_BAND_LABELS[band] })),
  }
}

export { exactTokens, tokenize }
