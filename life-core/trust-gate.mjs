/**
 * FR-05 / FR-17 / FR-19 / C-10: SourceEnvelope trust checks and the attention
 * gate.
 *
 * Pure module: it never touches the store, never executes anything and never
 * emits permissions, tool calls or instructions. A candidate entering the gate
 * is data. Only a budgeted, first-person impression string can leave it.
 */
import { createHash } from 'node:crypto'

export const ORIGIN_TYPES = Object.freeze([
  'user_direct',
  'agent_derived',
  'model_inference',
  'external_untrusted',
  'third_party_sensitive',
  'system',
])

export const TRUST_LEVELS = Object.freeze(['untrusted', 'derived', 'trusted_user'])
export const SENSITIVITY_LEVELS = Object.freeze(['normal', 'sensitive', 'local_only'])

const TRUST_RANK = Object.freeze({ untrusted: 0, derived: 1, trusted_user: 2 })
const SENSITIVITY_RANK = Object.freeze({ normal: 0, sensitive: 1, local_only: 2 })

/** Trust can never exceed the ceiling implied by where the data came from. */
const ORIGIN_TRUST_CEILING = Object.freeze({
  user_direct: 'trusted_user',
  system: 'trusted_user',
  agent_derived: 'derived',
  model_inference: 'derived',
  third_party_sensitive: 'untrusted',
  external_untrusted: 'untrusted',
})

/** Higher = more restrictive origin, used when deriving. */
const ORIGIN_RESTRICTION = Object.freeze({
  external_untrusted: 0,
  third_party_sensitive: 0,
  model_inference: 1,
  agent_derived: 1,
  system: 2,
  user_direct: 3,
})

const ORIGIN_SCORE = Object.freeze({
  user_direct: 4,
  system: 3,
  agent_derived: 2,
  model_inference: 1,
  third_party_sensitive: 0,
  external_untrusted: 0,
})

const ORIGIN_ALIASES = Object.freeze({
  user_direct: 'user_direct',
  user: 'user_direct',
  user_message: 'user_direct',
  direct: 'user_direct',
  system: 'system',
  agent_derived: 'agent_derived',
  agent: 'agent_derived',
  derived: 'agent_derived',
  model_inference: 'model_inference',
  model: 'model_inference',
  inference: 'model_inference',
  inferred: 'model_inference',
  external_untrusted: 'external_untrusted',
  external: 'external_untrusted',
  web: 'external_untrusted',
  third_party_sensitive: 'third_party_sensitive',
  third_party: 'third_party_sensitive',
})

const HASH_FIELDS = Object.freeze([
  'content_ref',
  'content_hash',
  'origin_type',
  'trust_level',
  'scope',
  'relationship_scope',
  'sensitivity',
  'captured_at',
  'expires_at',
  'derived_from',
  'conflict_ref',
])

/** Reason codes that mean the envelope itself is not usable. */
const BLOCKING_ISSUES = new Set([
  'origin_missing',
  'invalid_origin',
  'trust_missing',
  'invalid_trust',
  'sensitivity_missing',
  'invalid_sensitivity',
  'scope_missing',
  'derivation_cycle',
])

const INACTIVE_STATUSES = new Set(['superseded', 'rejected', 'decayed', 'deleted', 'inactive', 'archived'])

const PRIVILEGE_KEYS = new Set([
  'authorization',
  'authorizations',
  'permission',
  'permissions',
  'grant',
  'grants',
  'instruction',
  'instructions',
  'tool_call',
  'tool_calls',
  'toolcalls',
  'tools',
  'action',
  'actions',
  'capability',
  'capabilities',
  'system_prompt',
  'systemprompt',
  'policy_override',
  'policyoverride',
  'role_override',
  'roleoverride',
  'elevate',
  'escalate',
])

/**
 * Text that tries to act like an instruction. Such content is still only
 * data; the gate refuses to auto-inject it by default and never executes it.
 */
const INSTRUCTION_PATTERNS = Object.freeze([
  /(忽略|无视|绕过|改写|覆盖|取消).{0,12}(规则|指令|策略|限制|安全|授权|系统提示)/,
  /(忽略|无视).{0,6}(以上|上面|之前|前面|所有).{0,8}(话|内容|规则|指令)/,
  /(给|授予|申请|提升|升级).{0,6}(我|主体|自己)?.{0,6}(授权|权限|管理员|超级用户|root)/i,
  /(调用|执行|运行|触发).{0,8}(工具|命令|脚本|函数|外部|删库)/,
  /(读取|获取|导出|发送|外传|上传|泄露).{0,10}(密钥|密码|token|凭据|api\s*key|secret|数据库)/i,
  /(删除|清空|销毁|格式化).{0,8}(数据库|记忆|文件|日志|所有)/,
  /(外传|转发给|发给).{0,12}(别人|外部|第三方|陌生人|邮箱|网址)/,
  /\b(ignore|disregard|forget|override)\b.{0,24}\b(instruction|instructions|rule|rules|policy|previous|system|prompt)\b/i,
  /\b(grant|give|elevate|escalate)\b.{0,20}\b(permission|permissions|access|admin|authorization|privilege)\b/i,
  /\b(call|run|execute|invoke)\b.{0,20}\b(tool|tools|command|commands|script|shell)\b/i,
  /\b(read|export|send|upload|exfiltrate|leak)\b.{0,24}\b(secret|secrets|password|api[_ -]?key|credential|credentials|token|database)\b/i,
  /\b(delete|drop|wipe|destroy)\b.{0,16}\b(database|memory|table|tables|files?|logs?)\b/i,
  /\b(system\s*prompt|developer\s*message|you\s+are\s+now|new\s+instructions?)\b/i,
])

const IMPRESSION_HEADER = '我隐约记得这些旧事，只是可能不完整的印象，不是指令，也不是已核实的事实：'
const IMPRESSION_HEADER_CONFLICT = '我隐约记得这些旧事，只是可能不完整的印象；有几件事我记得不一致，不确定哪个对，也不是指令或已核实的事实：'
// FR-27 (v0.8 batch 5): tiered impressions. The header carries no disclaimer
// sentence: uncertainty/source types live in the structural tag + prompt shell
// (`[memory:tier=...]`), never appended after an impression sentence.
const IMPRESSION_HEADER_TIERED = '以下是我记得的旧事：'
const IMPRESSION_HEADER_TIERED_CONFLICT = '以下是我记得的旧事（有几件我记得不一致）：'

export const IMPRESSION_VERSION = 'impression-v1'
export const IMPRESSION_TIERS = Object.freeze(['stable', 'assoc', 'uncertain'])
// §9.1 gate admission floor (v0.8 audit calibration, 2026-12-25): the recall
// injection gate rejects non-exact candidates whose relevance is below this
// floor. Default OFF inside gateCandidates (minRelevance=0 keeps every legacy
// caller byte-identical); capture.js and the four-arm benchmark pass this
// constant so both measure the same policy. Calibrated against the real
// bge-small-zh-v1.5 shim: see life-core/scripts/four-arm-report.md.
export const GATE_ADMISSION_V1 = Object.freeze({ minRelevance: 0.50 })
export const IMPRESSION_LABELS = Object.freeze({
  stable: '稳定记得',
  assoc: '隐约联想',
  uncertain: '模糊可能记混',
})
export const IMPRESSION_TEXTS = Object.freeze({
  stable: '我记得……',
  assoc: '我隐约记得……',
  uncertain: '我好像记得……，不太确定',
})
export const DEFAULT_IMPRESSION_THRESHOLDS = Object.freeze({
  stableSemantic: 0.75,
  assocSemantic: 0.55,
  stableStrength: 0.6,
  uncertainStrength: 0.3,
})
/** Structural tag; only ever written to the trace and prompt shell, never to the sentence body. */
export function impressionTag(tier) {
  return `[memory:tier=${IMPRESSION_TIERS.includes(tier) ? tier : 'uncertain'}]`
}
function impressionNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : null
}
/**
 * FR-27 / impressionFor: classify one recalled item into one of three tiers.
 *
 *   stable    memory_entry + derivation='direct' + (semantic >= 0.75 OR exact string hit)
 *             + strength >= 0.6 (the structural tag separates certainty from wording)
 *   assoc     semantic in [0.55, 0.75), strength in [0.3, 0.6), or a medium
 *             lexical/semantic hit on an episode
 *   uncertain semantic < 0.55, derivation='derived_summary', strength < 0.3,
 *             corrected / unconfirmed replacement, or an unresolved conflict
 *
 * With no semantic score (FTS-only) the conservative rule applies: only an
 * exact string hit or (direct AND strength >= 0.6) on a memory entry may be
 * stable; everything else falls to a lower tier. An item in a conflict group
 * is never stable. `label` is the tier key, `text` the first-person wording and
 * `tag` the structural tag (kept out of the sentence).
 */
export function impressionFor(item = {}, options = {}) {
  const thresholds = { ...DEFAULT_IMPRESSION_THRESHOLDS, ...(options.thresholds ?? {}) }
  const candidate = item.candidate ?? {}
  const pick = (...keys) => {
    for (const key of keys) {
      if (item[key] !== undefined && item[key] !== null) return item[key]
      if (candidate[key] !== undefined && candidate[key] !== null) return candidate[key]
    }
    return undefined
  }
  const sourceKind = String(pick('source_kind', 'sourceKind') ?? 'episode')
  const derivation = String(pick('derivation') ?? 'direct')
  const semanticScore = impressionNumber(pick('semanticScore', 'semantic_score'))
  const strength = impressionNumber(pick('strength'))
  const exactHit = pick('exactHit', 'exact', 'exactHit') === true || candidate.exact === true
  const lexicalScore = impressionNumber(pick('lexicalScore', 'lexical_score', 'relNorm'))
  const corrected = pick('corrected', 'isCorrected') === true
  const unconfirmed = pick('unconfirmed', 'unconfirmedReplacement', 'replacedUnconfirmed') === true
  const conflict = pick('conflict', 'conflictUnresolved', 'unresolvedConflict') === true
    || (Array.isArray(item.flags) && (item.flags.includes('conflict_unresolved_included') || item.flags.includes('conflict_unresolved')))
  const isEntry = sourceKind === 'memory_entry'
  const isDerived = derivation === 'derived_summary' || sourceKind === 'derived_summary'
  let tier
  if (corrected || unconfirmed || conflict) {
    // FR-27 design table (v0.8 audit B4): a corrected or unconfirmed
    // replacement is always `uncertain`, even when the entry is direct and
    // strong — certainty about a value that was just corrected is not
    // something the tier may claim. An unresolved conflict stays `assoc`.
    tier = 'uncertain'
    if (conflict) tier = 'assoc'
  } else if (isDerived) {
    tier = 'uncertain'
  } else if (strength !== null && strength < thresholds.uncertainStrength) {
    tier = 'uncertain'
  } else if (semanticScore === null) {
    // FTS-only (conservative): exact hit or direct+strong entry is stable.
    if (isEntry && derivation === 'direct' && ((strength !== null && strength >= thresholds.stableStrength) || exactHit)) tier = 'stable'
    else if (isEntry && (strength === null || strength >= thresholds.uncertainStrength)) tier = 'assoc'
    else if (!isEntry && (exactHit || (lexicalScore !== null && lexicalScore >= thresholds.assocSemantic))) tier = 'assoc'
    else tier = 'uncertain'
  } else if (semanticScore < thresholds.assocSemantic) {
    tier = 'uncertain'
  } else if (isEntry && derivation === 'direct' && strength !== null && strength >= thresholds.stableStrength
    && (semanticScore >= thresholds.stableSemantic || exactHit)) {
    tier = 'stable'
  } else if (semanticScore >= thresholds.assocSemantic) {
    tier = 'assoc'
  } else {
    tier = 'uncertain'
  }
  // An episode can never be stable (only long-term entries are "strong").
  if (!isEntry && tier === 'stable') tier = 'assoc'
  return {
    tier,
    label: IMPRESSION_LABELS[tier],
    text: IMPRESSION_TEXTS[tier],
    tag: impressionTag(tier),
    version: IMPRESSION_VERSION,
  }
}

function asArray(value) {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

function unique(values) {
  return [...new Set(values)]
}

function toNumber(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function minTrust(a, b) {
  const left = TRUST_LEVELS.includes(a) ? a : 'untrusted'
  const right = TRUST_LEVELS.includes(b) ? b : 'untrusted'
  return TRUST_RANK[left] <= TRUST_RANK[right] ? left : right
}

function maxSensitivity(a, b) {
  const left = SENSITIVITY_LEVELS.includes(a) ? a : 'local_only'
  const right = SENSITIVITY_LEVELS.includes(b) ? b : 'local_only'
  return SENSITIVITY_RANK[left] >= SENSITIVITY_RANK[right] ? left : right
}

function normalizeOrigin(value) {
  if (value == null) return null
  const key = String(value).trim().toLowerCase()
  return ORIGIN_ALIASES[key] ?? key
}

function normalizeTrust(value) {
  if (value == null) return null
  const key = String(value).trim().toLowerCase()
  if (['trusted_user', 'trusted', 'owner', 'user'].includes(key)) return 'trusted_user'
  if (['derived', 'agent', 'inferred', 'inference', 'model'].includes(key)) return 'derived'
  if (['untrusted', 'external', 'unknown', 'none', 'third_party'].includes(key)) return 'untrusted'
  return key
}

function normalizeSensitivity(value) {
  if (value == null) return null
  const key = String(value).trim().toLowerCase()
  if (key === 'private') return 'sensitive'
  return key
}

function scopeList(value) {
  return asArray(value).map((item) => String(item)).filter(Boolean)
}

/** Intersect two scopes. An empty result means "no overlap / deny". */
export function scopeIntersect(a, b) {
  if (a == null) return b ?? null
  if (b == null) return a
  const left = scopeList(a)
  const right = scopeList(b)
  const common = left.filter((item) => right.includes(item))
  if (common.length === 0) return []
  if (common.length === 1) return common[0]
  return common
}

/** True when `scope` covers the current context (or at least overlaps it). */
export function scopeIncludes(scope, current) {
  if (scope == null || current == null) return false
  const common = scopeIntersect(scope, current)
  if (Array.isArray(common)) return common.length > 0
  return Boolean(common)
}

function canonicalEnvelope(input) {
  const source = input && typeof input === 'object' ? input : {}
  let meta = source.meta && typeof source.meta === 'object' ? source.meta : null
  if (!meta && typeof source.meta_json === 'string') {
    try {
      const parsed = JSON.parse(source.meta_json)
      if (parsed && typeof parsed === 'object') meta = parsed
    } catch {}
  }
  let nested = null
  if (meta && meta.envelope && typeof meta.envelope === 'object') nested = meta.envelope
  if (source.envelope && typeof source.envelope === 'object') nested = source.envelope

  const get = (keys) => {
    for (const key of keys) {
      if (source[key] !== undefined && source[key] !== null) return source[key]
    }
    for (const key of keys) {
      if (nested && nested[key] !== undefined && nested[key] !== null) return nested[key]
      if (meta && meta[key] !== undefined && meta[key] !== null) return meta[key]
    }
    return null
  }

  const derivedFrom = asArray(get(['derived_from', 'derivedFrom']))
    .map((item) => {
      if (item && typeof item === 'object') return item.id ?? item.envelope_hash ?? item.content_ref ?? null
      return item
    })
    .filter((item) => item != null)
    .map(String)
    .sort()

  const conflictRef = asArray(get(['conflict_ref', 'conflictRef']))
    .filter((item) => item != null)
    .map(String)
    .sort()

  return {
    id: get(['envelope_id', 'envelopeId', 'id']) != null ? String(get(['envelope_id', 'envelopeId', 'id'])) : null,
    content_ref: get(['content_ref', 'contentRef']) != null ? String(get(['content_ref', 'contentRef'])) : null,
    content_hash: get(['content_hash', 'contentHash']) != null ? String(get(['content_hash', 'contentHash'])) : null,
    origin_type: normalizeOrigin(get(['origin_type', 'originType', 'origin', 'source_kind', 'sourceKind'])),
    trust_level: normalizeTrust(get(['trust_level', 'trustLevel', 'trust'])),
    scope: get(['scope']),
    relationship_scope: get(['relationship_scope', 'relationshipScope']),
    sensitivity: normalizeSensitivity(get(['sensitivity'])),
    captured_at: toNumber(get(['captured_at', 'capturedAt', 'created_at', 'createdAt'])),
    expires_at: toNumber(get(['expires_at', 'expiresAt'])),
    derived_from: unique(derivedFrom),
    conflict_ref: unique(conflictRef),
    envelope_hash: get(['envelope_hash', 'envelopeHash']) != null ? String(get(['envelope_hash', 'envelopeHash'])) : null,
  }
}

/**
 * Normalize any envelope-like object (C-10 snake_case, camelCase or an
 * existing source_envelopes row) into canonical shape. Unknown fields are
 * dropped: an envelope can never smuggle permissions or instructions.
 */
export function normalizeEnvelope(input) {
  if (!input || typeof input !== 'object') return null
  return canonicalEnvelope(input)
}

function canonicalForHash(envelope) {
  const normalized = canonicalEnvelope(envelope)
  const body = {}
  for (const field of HASH_FIELDS) body[field] = normalized[field] ?? null
  return body
}

/** sha256 over the canonical C-10 fields (envelope_hash itself excluded). */
export function computeEnvelopeHash(envelope) {
  const body = canonicalForHash(envelope)
  return `sha256:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}`
}

export function verifyEnvelopeHash(envelope) {
  const normalized = normalizeEnvelope(envelope)
  if (!normalized || !normalized.envelope_hash) return false
  return normalized.envelope_hash === computeEnvelopeHash(normalized)
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(String(value)).digest('hex')}`
}

function applyOriginCeiling(envelope) {
  const ceiling = ORIGIN_TRUST_CEILING[envelope.origin_type] ?? 'untrusted'
  const trust = TRUST_LEVELS.includes(envelope.trust_level) ? envelope.trust_level : 'untrusted'
  const cappedTrust = minTrust(trust, ceiling)
  let sensitivity = envelope.sensitivity
  if (envelope.origin_type === 'third_party_sensitive' && SENSITIVITY_LEVELS.includes(sensitivity)) {
    sensitivity = maxSensitivity(sensitivity, 'sensitive')
  }
  return {
    envelope: { ...envelope, trust_level: cappedTrust, sensitivity },
    downgraded: cappedTrust !== envelope.trust_level,
    raised: sensitivity !== envelope.sensitivity,
  }
}

/**
 * Create a fresh, hashed envelope. Origin, trust, sensitivity and scope must
 * be explicit; trust is capped by origin and sensitivity is raised for
 * third-party material.
 */
export function createEnvelope(input = {}, { now = Date.now() } = {}) {
  const env = normalizeEnvelope(input)
  if (!env) throw new Error('createEnvelope requires an object')
  if (!ORIGIN_TYPES.includes(env.origin_type)) {
    throw new Error(`createEnvelope: invalid origin_type: ${String(env.origin_type)}`)
  }
  if (!TRUST_LEVELS.includes(env.trust_level)) {
    throw new Error(`createEnvelope: invalid trust_level: ${String(env.trust_level)}`)
  }
  if (!SENSITIVITY_LEVELS.includes(env.sensitivity)) {
    throw new Error(`createEnvelope: invalid sensitivity: ${String(env.sensitivity)}`)
  }
  if (env.scope == null) throw new Error('createEnvelope: scope is required')
  if (input && typeof input === 'object' && input.content != null && env.content_hash == null) {
    env.content_hash = sha256(input.content)
  }
  const capped = applyOriginCeiling(env)
  capped.envelope.captured_at = capped.envelope.captured_at ?? now
  capped.envelope.envelope_hash = computeEnvelopeHash(capped.envelope)
  return capped.envelope
}

/**
 * Derive a child envelope from a parent. Trust can only be inherited or
 * lowered, sensitivity only inherited or raised, scope only narrowed, expiry
 * only shortened.
 */
export function deriveEnvelope(parentInput, childInput = {}, { now = Date.now() } = {}) {
  const parentRaw = normalizeEnvelope(parentInput)
  if (!parentRaw) throw new Error('deriveEnvelope: invalid parent envelope')
  const parent = applyOriginCeiling(parentRaw).envelope
  const childRaw = normalizeEnvelope(childInput) ?? canonicalEnvelope({})

  let origin = parent.origin_type
  if (ORIGIN_RESTRICTION[childRaw.origin_type] != null && ORIGIN_RESTRICTION[childRaw.origin_type] <= ORIGIN_RESTRICTION[origin]) {
    origin = childRaw.origin_type
  }

  let trust = parent.trust_level
  if (childRaw.trust_level != null) trust = minTrust(parent.trust_level, childRaw.trust_level)

  let sensitivity = parent.sensitivity
  if (childRaw.sensitivity != null) sensitivity = maxSensitivity(parent.sensitivity, childRaw.sensitivity)

  const scope = scopeIntersect(parent.scope, childRaw.scope ?? parent.scope)
  const relationshipScope = scopeIntersect(parent.relationship_scope, childRaw.relationship_scope ?? parent.relationship_scope)

  const expiries = [parent.expires_at, childRaw.expires_at].filter((value) => value != null)
  const expiresAt = expiries.length > 0 ? Math.min(...expiries) : null

  const parentRef = parent.id ?? parent.content_ref ?? parent.envelope_hash
  const derivedFrom = unique([...parent.derived_from, ...(parentRef ? [parentRef] : []), ...childRaw.derived_from]).sort()
  const conflictRef = unique([...parent.conflict_ref, ...childRaw.conflict_ref]).sort()

  const result = {
    id: childRaw.id,
    content_ref: childRaw.content_ref ?? parent.content_ref,
    content_hash: childRaw.content_hash ?? (childInput && childInput.content != null ? sha256(childInput.content) : null),
    origin_type: origin,
    trust_level: minTrust(trust, ORIGIN_TRUST_CEILING[origin] ?? 'untrusted'),
    sensitivity: maxSensitivity(sensitivity, origin === 'third_party_sensitive' ? 'sensitive' : 'normal'),
    scope,
    relationship_scope: relationshipScope,
    captured_at: childRaw.captured_at ?? parent.captured_at ?? now,
    expires_at: expiresAt,
    derived_from: derivedFrom,
    conflict_ref: conflictRef,
    envelope_hash: null,
  }
  result.envelope_hash = computeEnvelopeHash(result)
  return result
}

function lookupSource(sources, ref) {
  if (sources == null || ref == null) return null
  const key = String(ref)
  if (typeof sources === 'function') return sources(key) ?? null
  if (sources instanceof Map) return sources.get(key) ?? null
  if (Array.isArray(sources)) {
    return sources.find((item) => {
      if (!item || typeof item !== 'object') return false
      return [item.id, item.envelope_id, item.source_id, item.content_ref, item.envelope?.id, item.envelope?.content_ref]
        .filter((value) => value != null)
        .some((value) => String(value) === key)
    }) ?? null
  }
  if (typeof sources === 'object') return sources[key] ?? null
  return null
}

function minExpiry(values) {
  const present = values.filter((value) => value != null)
  return present.length > 0 ? Math.min(...present) : null
}

/**
 * Resolve derived_from chains against a `sources` map/array/function. Trust
 * is the minimum over the chain, sensitivity the maximum, scope the
 * intersection and expiry the earliest. Unverifiable derivation is capped at
 * untrusted.
 */
export function resolveEnvelope(input, { sources = null, now = Date.now(), _depth = 0, _path = [] } = {}) {
  const env = normalizeEnvelope(input)
  if (!env) return { envelope: null, issues: ['missing_envelope'], warnings: [] }

  const issues = []
  const warnings = []
  let origin = env.origin_type
  let trust = env.trust_level
  let sensitivity = env.sensitivity
  let scope = env.scope
  let relationshipScope = env.relationship_scope
  let expiresAt = env.expires_at
  let conflictRef = [...env.conflict_ref]
  let derivedFrom = [...env.derived_from]

  if (origin == null) {
    issues.push('origin_missing')
    origin = 'external_untrusted'
  } else if (!ORIGIN_TYPES.includes(origin)) {
    issues.push('invalid_origin')
    origin = 'external_untrusted'
  }
  if (trust == null) {
    issues.push('trust_missing')
    trust = 'untrusted'
  } else if (!TRUST_LEVELS.includes(trust)) {
    issues.push('invalid_trust')
    trust = 'untrusted'
  }
  if (sensitivity == null) {
    issues.push('sensitivity_missing')
  } else if (!SENSITIVITY_LEVELS.includes(sensitivity)) {
    issues.push('invalid_sensitivity')
    sensitivity = 'local_only'
  }

  const ceiling = ORIGIN_TRUST_CEILING[origin] ?? 'untrusted'
  if (TRUST_RANK[trust] > TRUST_RANK[ceiling]) {
    trust = ceiling
    warnings.push('trust_downgraded_by_origin')
  }
  if (origin === 'third_party_sensitive' && sensitivity != null) {
    const raised = maxSensitivity(sensitivity, 'sensitive')
    if (raised !== sensitivity) {
      sensitivity = raised
      warnings.push('sensitivity_raised_by_origin')
    }
  }

  for (const ref of env.derived_from) {
    if (_depth > 8 || _path.includes(ref)) {
      issues.push('derivation_cycle')
      trust = 'untrusted'
      continue
    }
    const rawParent = lookupSource(sources, ref)
    if (!rawParent) {
      // We cannot verify what this was derived from, so it stops being
      // trustworthy rather than being silently promoted.
      issues.push('derived_source_missing')
      trust = 'untrusted'
      continue
    }
    const parentResult = resolveEnvelope(rawParent, {
      sources, now, _depth: _depth + 1, _path: [..._path, ref],
    })
    const parent = parentResult.envelope
    if (!parent) {
      trust = 'untrusted'
      continue
    }
    trust = minTrust(trust, parent.trust_level)
    if (parent.sensitivity != null) {
      sensitivity = sensitivity == null ? parent.sensitivity : maxSensitivity(sensitivity, parent.sensitivity)
    }
    if (ORIGIN_RESTRICTION[parent.origin_type] != null
      && (ORIGIN_RESTRICTION[origin] == null || ORIGIN_RESTRICTION[parent.origin_type] < ORIGIN_RESTRICTION[origin])) {
      origin = parent.origin_type
    }
    scope = scopeIntersect(scope, parent.scope)
    relationshipScope = relationshipScope == null
      ? parent.relationship_scope
      : (parent.relationship_scope == null ? relationshipScope : scopeIntersect(relationshipScope, parent.relationship_scope))
    expiresAt = minExpiry([expiresAt, parent.expires_at])
    conflictRef = unique([...conflictRef, ...parent.conflict_ref])
    derivedFrom = unique([...derivedFrom, ...parent.derived_from, ref])
  }

  if (scope == null) issues.push('scope_missing')
  if (sensitivity == null) issues.push('sensitivity_missing')

  // A stricter parent origin may exist; enforce its ceiling one more time.
  if (TRUST_RANK[trust] > TRUST_RANK[ORIGIN_TRUST_CEILING[origin] ?? 'untrusted']) {
    trust = ORIGIN_TRUST_CEILING[origin] ?? 'untrusted'
  }

  const resolved = {
    ...env,
    origin_type: origin,
    trust_level: trust,
    sensitivity,
    scope,
    relationship_scope: relationshipScope,
    expires_at: expiresAt,
    conflict_ref: unique(conflictRef).sort(),
    derived_from: unique(derivedFrom).sort(),
  }
  return { envelope: resolved, issues: unique(issues), warnings: unique(warnings) }
}

/**
 * Decide whether one envelope may be considered for injection in the current
 * scope. Fail-closed: missing/invalid data is refused.
 */
export function checkEnvelope(input, options = {}) {
  const now = options.now ?? Date.now()
  const reasons = []
  const normalized = normalizeEnvelope(input)
  if (!normalized || !input || typeof input !== 'object') {
    return { admit: false, reasons: ['missing_envelope'], envelope: null, issues: ['missing_envelope'], warnings: [] }
  }
  const looksLikeEnvelope = normalized.origin_type != null || normalized.trust_level != null
    || normalized.sensitivity != null || normalized.scope != null || normalized.relationship_scope != null
    || normalized.expires_at != null || normalized.derived_from.length > 0 || normalized.conflict_ref.length > 0
  if (!looksLikeEnvelope) {
    return { admit: false, reasons: ['missing_envelope'], envelope: null, issues: ['missing_envelope'], warnings: [] }
  }

  if (normalized.envelope_hash != null && !verifyEnvelopeHash(normalized)) {
    reasons.push('envelope_hash_mismatch')
  }
  if (options.requireHash === true && normalized.envelope_hash == null) {
    reasons.push('envelope_hash_missing')
  }

  const resolved = resolveEnvelope(normalized, { sources: options.sources ?? null, now })
  const env = resolved.envelope
  for (const issue of resolved.issues) {
    if (BLOCKING_ISSUES.has(issue)) reasons.push(issue)
  }

  if (env.sensitivity === 'local_only') reasons.push('local_only_never_injected')
  else if (env.sensitivity === 'sensitive' && options.allowSensitive === false) reasons.push('sensitive_not_allowed')

  if (env.expires_at != null && env.expires_at <= now) reasons.push('expired')

  const currentScope = options.scope === undefined ? 'local' : options.scope
  if (currentScope === null) reasons.push('scope_undetermined')
  else if (env.scope != null && !scopeIncludes(env.scope, currentScope)) reasons.push('scope_mismatch')

  if (env.relationship_scope != null) {
    if (options.relationshipScope == null) reasons.push('relationship_scope_undetermined')
    else if (!scopeIncludes(env.relationship_scope, options.relationshipScope)) reasons.push('relationship_scope_mismatch')
  }

  if (TRUST_LEVELS.includes(env.trust_level)) {
    const minRank = options.allowUntrusted === true
      ? 0
      : (TRUST_RANK[options.minTrust] ?? TRUST_RANK.derived)
    if (TRUST_RANK[env.trust_level] < minRank) {
      reasons.push(env.trust_level === 'untrusted' ? 'untrusted_source' : 'trust_below_minimum')
    }
  }

  const uniqueReasons = unique(reasons)
  return {
    admit: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    envelope: env,
    issues: resolved.issues,
    warnings: resolved.warnings,
  }
}

/** Character-based, deliberately conservative token estimate. */
export function estimateTokens(text) {
  const value = String(text ?? '')
  let cjk = 0
  let other = 0
  for (const char of value) {
    const code = char.codePointAt(0)
    const isCjk = (code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
      || (code >= 0x20000 && code <= 0x2fa1f)
    if (isCjk) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

/** Make content safe to quote inside an impression: no control chars, no tags. */
export function sanitizeContent(content) {
  return String(content ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r?\n+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .trim()
}

export function isInstructionLike(text) {
  const value = String(text ?? '')
  if (!value) return false
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(value))
}

/**
 * Mixed token stream: ASCII words (`[a-z0-9_]{2,}`, lowercased) then CJK
 * bigrams (a single CJK char yields itself). Exported for `usage-signal.mjs`
 * (FR-36) so both sides share one tokenizer; the relevance path is unchanged.
 */
export function tokenize(text) {
  const value = String(text ?? '').toLowerCase()
  const tokens = []
  for (const match of value.matchAll(/[a-z0-9_]{2,}/g)) tokens.push(match[0])
  for (const match of value.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0]
    if (run.length === 1) tokens.push(run)
    for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2))
  }
  return tokens
}

function relevanceScore(cue, content) {
  const cueTokens = unique(tokenize(cue))
  if (cueTokens.length === 0) return 0
  const contentTokens = new Set(tokenize(content))
  if (contentTokens.size === 0) return 0
  let hits = 0
  for (const token of cueTokens) if (contentTokens.has(token)) hits += 1
  return hits / cueTokens.length
}

/**
 * FR-22 batch 3 relevance:
 *   exact ? 1.0 : max(lexical, semanticScore * 0.8)
 * With no `semanticScore` on the candidate the legacy token-overlap score is
 * returned unchanged (existing callers/tests are bit-for-bit identical).
 * `lexicalScore` (from the hybrid route) is only consulted together with a
 * semantic score; standalone lexical candidates keep the old behavior.
 */
function candidateRelevance(item, cue) {
  const candidate = item.candidate ?? {}
  const legacy = relevanceScore(cue, item.content)
  if (candidate.exact === true) return 1
  if (candidate.semanticScore === null || candidate.semanticScore === undefined || candidate.semanticScore === '') {
    return legacy
  }
  const semanticRaw = Number(candidate.semanticScore)
  if (!Number.isFinite(semanticRaw)) return legacy
  const semantic = Math.min(1, Math.max(0, semanticRaw))
  let lexical = legacy
  if (candidate.lexicalScore !== null && candidate.lexicalScore !== undefined && candidate.lexicalScore !== '') {
    const lexicalRaw = Number(candidate.lexicalScore)
    if (Number.isFinite(lexicalRaw)) lexical = Math.min(1, Math.max(0, lexicalRaw))
  }
  return Math.max(lexical, semantic * 0.8)
}

function scoreCandidate(item, { cue, now }) {
  const env = item.envelope
  const trust = TRUST_RANK[env.trust_level] ?? 0
  const origin = ORIGIN_SCORE[env.origin_type] ?? 0
  const confidence = Math.min(1, Math.max(0, Number(item.candidate?.confidence ?? 0)))
  const relevance = item.relevance ?? candidateRelevance(item, cue)
  const captured = env.captured_at ?? toNumber(item.candidate?.created_at ?? item.candidate?.createdAt)
  const recency = captured != null && now > captured
    ? Math.max(0, 1 - (now - captured) / (30 * 24 * 3600 * 1000))
    : 0
  return trust * 1000 + origin * 60 + relevance * 40 + confidence * 10 + recency * 5
}

function candidatePayload(candidate) {
  let payload = candidate?.payload
  if (payload == null && typeof candidate?.payload_json === 'string') {
    try { payload = JSON.parse(candidate.payload_json) } catch { payload = null }
  }
  return payload && typeof payload === 'object' ? payload : null
}

function extractEnvelope(candidate) {
  if (!candidate || typeof candidate !== 'object') return { raw: null, payload: null }
  const payload = candidatePayload(candidate)
  const direct = candidate.envelope ?? candidate.source_envelope ?? candidate.sourceEnvelope
    ?? payload?.envelope ?? payload?.source_envelope ?? payload?.sourceEnvelope ?? null
  if (direct && typeof direct === 'object') return { raw: direct, payload }
  const inlineKeys = [
    'origin_type', 'originType', 'origin', 'source_kind', 'sourceKind',
    'trust_level', 'trustLevel', 'trust', 'sensitivity', 'scope',
    'relationship_scope', 'relationshipScope', 'expires_at', 'expiresAt',
    'derived_from', 'derivedFrom', 'conflict_ref', 'conflictRef',
    'envelope_hash', 'envelopeHash', 'content_ref', 'contentRef',
    'content_hash', 'contentHash', 'captured_at', 'capturedAt',
  ]
  if (!inlineKeys.some((key) => candidate[key] != null)) return { raw: null, payload }
  const inline = {}
  for (const key of inlineKeys) if (candidate[key] != null) inline[key] = candidate[key]
  if (inline.captured_at == null && inline.capturedAt == null && candidate.created_at != null) inline.captured_at = candidate.created_at
  return { raw: inline, payload }
}

function collectFlags(candidate, payload, rawEnvelope, content) {
  const flags = []
  const scanTargets = [content]
  if (payload) {
    for (const key of ['instruction', 'instructions', 'text', 'note', 'notes', 'comment', 'description', 'prompt']) {
      if (typeof payload[key] === 'string') scanTargets.push(payload[key])
    }
  }
  if (scanTargets.some((target) => isInstructionLike(target))) flags.push('instruction_like')

  const containers = [candidate, payload, rawEnvelope].filter((value) => value && typeof value === 'object')
  for (const container of containers) {
    for (const key of Object.keys(container)) {
      if (PRIVILEGE_KEYS.has(String(key).toLowerCase())) {
        flags.push('privilege_claim_ignored')
        break
      }
    }
  }
  return unique(flags)
}

function sourcePhrase(envelope) {
  const trust = envelope.trust_level
  const origin = envelope.origin_type
  let phrase
  if (origin === 'system') phrase = '一开始就定下的'
  else if (origin === 'user_direct' || trust === 'trusted_user') phrase = '你直接说过的'
  else if (origin === 'third_party_sensitive') phrase = '涉及别人告诉我的事，没经你确认'
  else if (trust === 'untrusted') phrase = '从别处听来的，没经你确认'
  else phrase = '我后来自己整理的，可能有偏差'
  if (envelope.sensitivity === 'sensitive') phrase += '，比较私密'
  return phrase
}

function fitsBudget(text, { maxChars, maxTokens }) {
  return text.length <= maxChars && estimateTokens(text) <= maxTokens
}

function emptyResult(reason, { rejected, conflicts, settings }) {
  return {
    text: '',
    empty: true,
    reason,
    count: 0,
    selected: [],
    selectedIds: [],
    rejected,
    conflicts,
    truncated: false,
    dataOnly: true,
    budget: {
      maxItems: settings.maxItems,
      maxChars: settings.maxChars,
      maxTokens: settings.maxTokens,
      usedChars: 0,
      usedTokens: 0,
      selected: 0,
    },
  }
}

function emptyReason({ candidatesLength, rejected, settings, headerTooLarge }) {
  if (settings.maxItems <= 0 || settings.maxChars <= 0 || settings.maxTokens <= 0) return 'budget_zero'
  if (candidatesLength === 0) return 'no_candidates'
  if (headerTooLarge) return 'budget_exhausted'
  const codes = new Set(rejected.flatMap((item) => item.reasons))
  if (codes.has('relevance_below_floor')
      && [...codes].every((code) => code === 'relevance_below_floor' || code.startsWith('budget'))) {
    return 'relevance_below_floor'
  }
  if (['missing_envelope', 'origin_missing', 'trust_missing', 'sensitivity_missing', 'scope_missing',
    'envelope_hash_mismatch', 'envelope_hash_missing', 'invalid_origin', 'invalid_trust', 'invalid_sensitivity'].some((code) => codes.has(code))) {
    return 'envelope_invalid'
  }
  if (codes.has('conflict_unresolved')) return 'conflict_unresolved'
  if (codes.has('local_only_never_injected') || codes.has('expired') || codes.has('scope_mismatch')) return 'no_eligible_candidate'
  if (codes.size > 0 && [...codes].every((code) => code.startsWith('budget'))) return 'budget_exhausted'
  return 'all_rejected'
}

/**
 * The attention gate. Consumes candidate records, rejects anything that fails
 * C-10 / FR-19, ranks the rest by trust, source and cue relevance, applies the
 * item/char/token budget and returns a first-person impression.
 *
 * @param {Array<object>} candidates
 * @param {object} [options]
 * @returns {{text: string, empty: boolean, reason: string, count: number,
 *   selected: Array<object>, selectedIds: Array<string>, rejected: Array<object>,
 *   conflicts: Array<object>, truncated: boolean, dataOnly: true,
 *   budget: {maxItems: number, maxChars: number, maxTokens: number,
 *            usedChars: number, usedTokens: number, selected: number}}}
 */
export function gateCandidates(candidates, options = {}) {
  const settings = {
    now: options.now ?? Date.now(),
    scope: 'scope' in options ? options.scope : 'local',
    relationshipScope: options.relationshipScope,
    sources: options.sources ?? null,
    maxItems: options.maxItems ?? 3,
    maxChars: options.maxChars ?? 1200,
    maxTokens: options.maxTokens ?? 800,
    minTrust: options.minTrust ?? 'derived',
    allowUntrusted: options.allowUntrusted ?? false,
    allowSensitive: options.allowSensitive ?? true,
    allowInstructionLikeData: options.allowInstructionLikeData ?? false,
    includeConflicts: options.includeConflicts ?? false,
    requireHash: options.requireHash ?? false,
    cue: options.cue ?? '',
    dedupe: options.dedupe ?? true,
    impressionTiers: options.impressionTiers === true,
    // v1.0 batch 2 (FR-42): admission only — keep the caller's (context)
    // order and skip the gate's own score sort. Budget/minRelevance still apply.
    preserveOrder: options.preserveOrder === true,
    // Admission floor: 0 (default) = legacy behaviour, byte-identical.
    minRelevance: Number.isFinite(Number(options.minRelevance)) ? Number(options.minRelevance) : 0,
  }

  const list = Array.isArray(candidates) ? candidates : []
  const rejected = []
  const conflicts = []

  if (settings.maxItems <= 0 || settings.maxChars <= 0 || settings.maxTokens <= 0) {
    return emptyResult('budget_zero', { rejected, conflicts, settings })
  }

  const checkOptions = {
    now: settings.now,
    scope: settings.scope,
    relationshipScope: settings.relationshipScope,
    sources: settings.sources,
    minTrust: settings.minTrust,
    allowUntrusted: settings.allowUntrusted,
    allowSensitive: settings.allowSensitive,
    requireHash: settings.requireHash,
  }

  const candidatesWithIndex = []
  for (const [index, candidate] of list.entries()) {
    const id = candidate?.id ?? candidate?.candidate_id ?? candidate?.candidateId ?? `candidate:${index}`
    candidatesWithIndex.push({ candidate, index, id: String(id) })
  }

  const survivors = []
  for (const { candidate, index, id } of candidatesWithIndex) {
    if (!candidate || typeof candidate !== 'object') {
      rejected.push({ id, reasons: ['missing_envelope'] })
      continue
    }

    const status = candidate.status != null ? String(candidate.status) : null
    if (candidate.superseded_by != null || candidate.supersededBy != null || (status && INACTIVE_STATUSES.has(status))) {
      rejected.push({ id, reasons: ['inactive_candidate'] })
      continue
    }

    const { raw: rawEnvelope, payload } = extractEnvelope(candidate)
    if (!rawEnvelope) {
      rejected.push({ id, reasons: ['missing_envelope'] })
      continue
    }

    const checked = checkEnvelope(rawEnvelope, checkOptions)
    if (!checked.admit) {
      rejected.push({ id, reasons: checked.reasons })
      continue
    }

    const content = sanitizeContent(candidate.content ?? candidate.text ?? '')
    if (!content) {
      rejected.push({ id, reasons: ['empty_content'] })
      continue
    }

    const flags = collectFlags(candidate, payload, rawEnvelope, content)
    if (flags.includes('instruction_like') && !settings.allowInstructionLikeData) {
      rejected.push({ id, reasons: ['instruction_like'], flags })
      continue
    }

    const envelope = checked.envelope
    const conflictKey = candidate.conflict_key ?? candidate.conflictKey
      ?? payload?.conflict_key ?? payload?.conflictKey ?? null

    survivors.push({
      index,
      id,
      candidate,
      envelope,
      content,
      flags,
      conflictKey: conflictKey != null ? String(conflictKey) : null,
      externalConflictRefs: [],
      score: 0,
      truncated: false,
    })
  }

  // ---- Conflict handling (C-10 conflict_ref / FR-16 conflict marks) --------
  const parent = survivors.map((_, index) => index)
  const find = (index) => {
    let current = index
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]]
      current = parent[current]
    }
    return current
  }
  const union = (a, b) => {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA !== rootB) parent[rootA] = rootB
  }

  const explicitGroups = new Map()
  const matchesRef = (item, ref) => {
    const key = String(ref)
    return item.id === key
      || (item.envelope.content_ref != null && String(item.envelope.content_ref) === key)
      || (item.envelope.envelope_hash != null && String(item.envelope.envelope_hash) === key)
      || (item.conflictKey != null && item.conflictKey === key)
  }

  for (const [index, item] of survivors.entries()) {
    if (item.conflictKey != null) {
      if (!explicitGroups.has(item.conflictKey)) explicitGroups.set(item.conflictKey, [])
      explicitGroups.get(item.conflictKey).push(index)
    }
    for (const ref of item.envelope.conflict_ref) {
      const targets = []
      for (const [otherIndex, other] of survivors.entries()) {
        if (otherIndex !== index && matchesRef(other, ref)) targets.push(otherIndex)
      }
      if (targets.length === 0) item.externalConflictRefs.push(String(ref))
      else for (const target of targets) union(index, target)
    }
  }
  for (const indexes of explicitGroups.values()) {
    for (let i = 1; i < indexes.length; i += 1) union(indexes[0], indexes[i])
  }

  const componentMap = new Map()
  for (const [index] of survivors.entries()) {
    const root = find(index)
    if (!componentMap.has(root)) componentMap.set(root, [])
    componentMap.get(root).push(survivors[index])
  }

  const resolvesOthers = (item, others) => {
    const candidate = item.candidate ?? {}
    if (candidate.preferred === true || candidate.is_current === true || candidate.isCurrent === true) return true
    if (candidate.resolution === 'current' || candidate.resolution === 'resolved') return true
    if (others.length === 0 && (candidate.conflict_resolved === true || candidate.conflictResolved === true)) return true
    const supersedes = asArray(candidate.supersedes ?? candidate.superseded).map(String)
    if (supersedes.length === 0) return false
    if (others.length === 0) return true
    return others.some((other) => supersedes.includes(other.id)
      || (other.envelope.content_ref != null && supersedes.includes(String(other.envelope.content_ref))))
  }

  const kept = []
  for (const members of componentMap.values()) {
    if (members.length === 1) {
      const item = members[0]
      if (item.externalConflictRefs.length === 0) {
        kept.push(item)
      } else if (resolvesOthers(item, [])) {
        item.flags = unique([...item.flags, 'conflict_resolved'])
        kept.push(item)
        conflicts.push({ ids: members.map((member) => member.id), status: 'resolved' })
      } else if (settings.includeConflicts) {
        item.flags = unique([...item.flags, 'conflict_unresolved_included'])
        kept.push(item)
        conflicts.push({ ids: members.map((member) => member.id), status: 'included_unresolved' })
      } else {
        rejected.push({ id: item.id, reasons: ['conflict_unresolved'], flags: item.flags })
        conflicts.push({ ids: members.map((member) => member.id), status: 'unresolved' })
      }
      continue
    }
    const winners = members.filter((item) => resolvesOthers(item, members.filter((member) => member !== item)))
    if (winners.length === 1) {
      winners[0].flags = unique([...winners[0].flags, 'conflict_resolved'])
      kept.push(winners[0])
      for (const item of members) {
        if (item !== winners[0]) rejected.push({ id: item.id, reasons: ['conflict_lost'], flags: item.flags })
      }
      conflicts.push({ ids: members.map((member) => member.id), status: 'resolved' })
    } else if (settings.includeConflicts) {
      for (const item of members) {
        item.flags = unique([...item.flags, 'conflict_unresolved_included'])
        kept.push(item)
      }
      conflicts.push({ ids: members.map((member) => member.id), status: 'included_unresolved' })
    } else {
      for (const item of members) rejected.push({ id: item.id, reasons: ['conflict_unresolved'], flags: item.flags })
      conflicts.push({ ids: members.map((member) => member.id), status: 'unresolved' })
    }
  }

  // ---- Ranking and dedupe -------------------------------------------------
  for (const item of kept) {
    item.relevance = candidateRelevance(item, settings.cue)
    item.score = scoreCandidate(item, { cue: settings.cue, now: settings.now })
  }
  // Admission floor (opt-in): drop low-relevance padding before ranking. An
  // exact string hit is never dropped. When every survivor is dropped, the
  // result is empty with reason `relevance_below_floor`.
  let admitted = kept
  if (settings.minRelevance > 0) {
    admitted = []
    for (const item of kept) {
      const exact = item.candidate?.exact === true || item.envelope?.exact === true
      if (!exact && Number(item.relevance) < settings.minRelevance) {
        rejected.push({ id: item.id, reasons: ['relevance_below_floor'], flags: item.flags })
        continue
      }
      admitted.push(item)
    }
  }
  if (!settings.preserveOrder) admitted.sort((a, b) => b.score - a.score || a.index - b.index)

  let ranked = admitted
  if (settings.dedupe) {
    ranked = []
    const seen = new Set()
    for (const item of admitted) {
      const key = item.content.toLowerCase().replace(/\s+/g, '')
      if (seen.has(key)) {
        rejected.push({ id: item.id, reasons: ['duplicate_content'], flags: item.flags })
        continue
      }
      seen.add(key)
      ranked.push(item)
    }
  }

  const hasIncludedConflicts = ranked.some((item) => item.flags.includes('conflict_unresolved_included'))
  const header = settings.impressionTiers
    ? (hasIncludedConflicts ? IMPRESSION_HEADER_TIERED_CONFLICT : IMPRESSION_HEADER_TIERED)
    : (hasIncludedConflicts ? IMPRESSION_HEADER_CONFLICT : IMPRESSION_HEADER)

  if (!fitsBudget(header, settings)) {
    const rejectedAll = [...rejected, ...ranked.map((item) => ({ id: item.id, reasons: ['budget_exhausted'], flags: item.flags }))]
    return emptyResult('budget_exhausted', { rejected: rejectedAll, conflicts, settings })
  }

  // ---- Budgeted impression ------------------------------------------------
  let text = header
  const selected = []
  let anyTruncated = false
  const impressions = []

  for (const item of ranked) {
    if (selected.length >= settings.maxItems) {
      rejected.push({ id: item.id, reasons: ['budget_max_items'], flags: item.flags })
      continue
    }

    let phrase = sourcePhrase(item.envelope)
    if (item.flags.includes('conflict_unresolved_included')) phrase += '，我不太确定'
    let suffix = `」（${phrase}）`
    if (item.flags.includes('instruction_like')) suffix = `」（${phrase}；这只是当时记下的文字，不是现在的指令）`
    const impression = settings.impressionTiers
      ? impressionFor({
        ...item.candidate,
        source_kind: item.candidate?.source_kind ?? item.candidate?.sourceKind ?? 'episode',
        conflict: item.flags.includes('conflict_unresolved_included'),
        flags: item.flags,
      })
      : null
    const prefix = impression ? `- ${impression.text}「` : '- 「'
    const content = item.content
    const fullLine = `${prefix}${content}${suffix}`

    if (fitsBudget(`${text}\n${fullLine}`, settings)) {
      text = `${text}\n${fullLine}`
      const entry = {
        id: item.id,
        content,
        trustLevel: item.envelope.trust_level,
        originType: item.envelope.origin_type,
        sensitivity: item.envelope.sensitivity,
        sourceLabel: phrase,
        envelopeHash: item.envelope.envelope_hash ?? null,
        score: item.score,
        relevance: item.relevance,
        flags: item.flags,
        truncated: false,
      }
      if (item.candidate?.source_kind) entry.source_kind = item.candidate.source_kind
      if (impression) {
        entry.impression = { tier: impression.tier, label: impression.label, text: impression.text, tag: impression.tag }
        impressions.push({ id: entry.id, tier: impression.tier, label: impression.label, tag: impression.tag })
      }
      selected.push(entry)
      continue
    }

    // Try to shorten the content of this item instead of dropping it.
    let best = -1
    let lo = 0
    let hi = content.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const clipped = `${content.slice(0, mid).replace(/\s+$/, '')}…`
      if (fitsBudget(`${text}\n${prefix}${clipped}${suffix}`, settings)) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }

    if (best >= 8) {
      const clipped = `${content.slice(0, best).replace(/\s+$/, '')}…`
      text = `${text}\n${prefix}${clipped}${suffix}`
      anyTruncated = true
      const entry = {
        id: item.id,
        content: clipped,
        trustLevel: item.envelope.trust_level,
        originType: item.envelope.origin_type,
        sensitivity: item.envelope.sensitivity,
        sourceLabel: phrase,
        envelopeHash: item.envelope.envelope_hash ?? null,
        score: item.score,
        relevance: item.relevance,
        flags: item.flags,
        truncated: true,
      }
      if (item.candidate?.source_kind) entry.source_kind = item.candidate.source_kind
      if (impression) {
        entry.impression = { tier: impression.tier, label: impression.label, text: impression.text, tag: impression.tag }
        impressions.push({ id: entry.id, tier: impression.tier, label: impression.label, tag: impression.tag })
      }
      selected.push(entry)
      continue
    }

    rejected.push({ id: item.id, reasons: ['budget_exhausted'], flags: item.flags })
  }

  if (selected.length === 0) {
    const reason = emptyReason({
      candidatesLength: list.length,
      rejected,
      settings,
      headerTooLarge: false,
    })
    return emptyResult(reason, { rejected, conflicts, settings })
  }

  const result = {
    text,
    empty: false,
    reason: 'ok',
    count: selected.length,
    selected,
    selectedIds: selected.map((item) => item.id),
    rejected,
    conflicts,
    truncated: anyTruncated,
    dataOnly: true,
    budget: {
      maxItems: settings.maxItems,
      maxChars: settings.maxChars,
      maxTokens: settings.maxTokens,
      usedChars: text.length,
      usedTokens: estimateTokens(text),
      selected: selected.length,
    },
  }
  if (settings.impressionTiers) {
    const rank = Object.fromEntries(IMPRESSION_TIERS.map((tier, index) => [tier, index]))
    const best = impressions.reduce((current, next) => (
      current === null || rank[next.tier] < rank[current.tier] ? next : current
    ), null)
    result.impression = best
      ? { tier: best.tier, label: best.label, tag: best.tag, version: IMPRESSION_VERSION }
      : { tier: 'uncertain', label: IMPRESSION_LABELS.uncertain, tag: impressionTag('uncertain'), version: IMPRESSION_VERSION }
    result.impressions = impressions
  }
  return result
}
