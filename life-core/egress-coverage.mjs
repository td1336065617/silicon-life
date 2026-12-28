/**
 * FR-15 / NFR-04 full-chain egress coverage gate.
 *
 * Every outbound path must pass through this gate, not only cloud model calls:
 *   - main conversation
 *   - background diary / reflection / encoding
 *   - wake model calls
 *   - DSH telemetry
 *   - error stacks
 *   - logs
 *   - reviewed exports
 *   - proactive outbound messages
 *
 * Classification labels are `normal`, `no_record`, `third_party`, `local_only`
 * and `unknown`. Fail-closed rules:
 *   - `local_only` content (label, unit or whole mode) never leaves; the whole
 *     request is denied.
 *   - untagged / `unknown` content is denied (C-10: untrusted/deny).
 *   - DSH telemetry is denied unless the host layer can intercept it or the
 *     host reports telemetry disabled (in which case sending is still denied).
 *   - exports require explicit user preview confirmation.
 *   - proactive outbound requires a valid C-08 owner authorization record.
 *   - if the receipt sink throws, the request is denied (audit is mandatory).
 *
 * The module is pure (no DSH imports, no I/O). Receipts contain metadata,
 * lengths and SHA-256 hashes only — never raw content, secrets or PII.
 */
import { createHash, randomUUID } from 'node:crypto'
import { isLoopbackUrl } from './embeddings.mjs'

export const SURFACES = Object.freeze({
  MAIN: 'main_conversation',
  DIARY: 'background_diary',
  REFLECTION: 'background_reflection',
  ENCODING: 'background_encoding',
  SLEEP: 'background_sleep',
  EMBEDDING: 'background_embedding',
  WAKE: 'wake',
  TELEMETRY: 'dsh_telemetry',
  ERROR_STACK: 'error_stack',
  LOGS: 'logs',
  EXPORT: 'export',
  PROACTIVE: 'proactive_message',
  // v1.0 batch 4 (FR-54 / NFR-27): the only new outbound surface.
  GRAPH_EXTRACTION: 'graph_extraction',
  // v2.1.1 (FR-63, B minimal deliverable): background process model surface.
  // The probe carries a fixed constant prompt (no user data); the switch is
  // off by default and `modelCall` stays false on every registered process.
  PROCESS_MODEL: 'process_model',
})

const S = SURFACES

export const CLASSIFICATIONS = Object.freeze(['normal', 'no_record', 'third_party', 'local_only', 'unknown'])

export const RECEIPT_SCHEMA = 'life.egress.receipt.v1'
export const COVERAGE_SCHEMA = 'life.egress.coverage.v1'

export const NO_RECORD_DISCLOSURE =
  'no_record 仅停止写入 life.db/日记/反思；DSH 会话、telemetry 与外部 provider 仍可能留存。'

const LABEL_PRIORITY = ['local_only', 'unknown', 'third_party', 'no_record', 'normal']

/**
 * Coverage matrix. `modelCall` is only one column: telemetry, error stacks,
 * logs, exports and proactive messages are independent egress entry points.
 */
export const COVERAGE_MATRIX = Object.freeze({
  [S.MAIN]: Object.freeze({
    id: S.MAIN,
    label: '主对话',
    destination: 'cloud_model',
    purpose: 'main',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'episodes',
    thirdParty: 'redact',
    noRecord: 'allow_no_persist',
    redactPii: 'third_party_only',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '主对话内容会外发给 DeepSeek（qianwen 路由方，外部处理者）。',
  }),
  [S.DIARY]: Object.freeze({
    id: S.DIARY,
    label: '后台日记',
    destination: 'cloud_model',
    purpose: 'diary',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'diary_entries',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '日记材料经云端模型生成；第三方敏感不进日记。',
  }),
  [S.REFLECTION]: Object.freeze({
    id: S.REFLECTION,
    label: '后台反思',
    destination: 'cloud_model',
    purpose: 'reflection',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'reflections',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '反思材料经云端模型生成；第三方敏感不进反思/自状态。',
  }),
  [S.ENCODING]: Object.freeze({
    id: S.ENCODING,
    label: '后台编码',
    destination: 'cloud_model',
    purpose: 'encoding',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'encoding_candidates',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '编码材料经云端模型抽取候选；只写候选，不覆盖档案。',
  }),
  [S.SLEEP]: Object.freeze({
    id: S.SLEEP,
    label: '安静整理',
    destination: 'cloud_model',
    purpose: 'sleep',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'sleep_runs',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '安静整理经云端模型产生整理决策；第三方敏感不进整理输入；手动与自动整理共用这一出口。',
  }),
  [S.EMBEDDING]: Object.freeze({
    id: S.EMBEDDING,
    label: '本机语义索引',
    destination: 'local_model',
    purpose: 'embedding',
    modelCall: false,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'embeddings',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'never',
    loopbackOnly: true,
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '本机语义索引只把正文发往回环嵌入服务（127.0.0.1 / ::1 / localhost），不出本机；非回环端点一律拒绝。',
  }),
  [S.WAKE]: Object.freeze({
    id: S.WAKE,
    label: '唤醒',
    destination: 'cloud_model',
    purpose: 'wake',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'wake_events',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '唤醒装载状态后经云端模型产生候选；第三方敏感不进唤醒输入。',
  }),
  [S.TELEMETRY]: Object.freeze({
    id: S.TELEMETRY,
    label: 'DSH telemetry',
    destination: 'host_telemetry',
    purpose: 'telemetry',
    modelCall: false,
    gateRequired: true,
    memoryPersistence: false,
    storage: 'host_telemetry',
    thirdParty: 'drop_unit',
    noRecord: 'drop_unit',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: true,
    disclosure: 'DSH telemetry 由宿主控制；宿主层不能拦截时按 fail-closed 拒绝外发。',
  }),
  [S.ERROR_STACK]: Object.freeze({
    id: S.ERROR_STACK,
    label: '错误栈',
    destination: 'local_log',
    purpose: 'error',
    modelCall: false,
    gateRequired: true,
    memoryPersistence: false,
    storage: 'error_log',
    thirdParty: 'drop_unit',
    noRecord: 'drop_unit',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '错误栈落盘/展示前必须脱敏，禁止携带秘密与第三方隐私。',
  }),
  [S.LOGS]: Object.freeze({
    id: S.LOGS,
    label: '日志',
    destination: 'local_log',
    purpose: 'log',
    modelCall: false,
    gateRequired: true,
    memoryPersistence: false,
    storage: 'log',
    thirdParty: 'drop_unit',
    noRecord: 'drop_unit',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '日志落盘前必须脱敏，不得记录原文秘密；no_record 内容不写入。',
  }),
  [S.EXPORT]: Object.freeze({
    id: S.EXPORT,
    label: '导出',
    destination: 'external_reviewer',
    purpose: 'export',
    modelCall: false,
    gateRequired: true,
    memoryPersistence: false,
    storage: 'export_file',
    thirdParty: 'drop_unit',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: true,
    requiresInterception: false,
    disclosure: '导出样本发送给独立审查者前需用户预览/确认；拒发记 aborted_privacy，不强迫。',
  }),
  [S.PROACTIVE]: Object.freeze({
    id: S.PROACTIVE,
    label: '主动消息',
    destination: 'outbound_channel',
    purpose: 'proactive_message',
    modelCall: false,
    gateRequired: true,
    memoryPersistence: false,
    storage: 'outbox',
    thirdParty: 'drop_unit',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: true,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '主动消息需有效 C-08 授权与宿主允许；无授权只可留存意图，不能发送。',
  }),
  [S.GRAPH_EXTRACTION]: Object.freeze({
    id: S.GRAPH_EXTRACTION,
    label: '图谱抽取',
    destination: 'cloud_model',
    purpose: 'graph_extraction',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: true,
    storage: 'graph_extraction_candidates',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '图谱抽取把最近经历/资料摘录发往云端模型，只产出待确认候选；默认关闭，需一次性披露、EgressGate 与每日≤2次预算。',
  }),
  [S.PROCESS_MODEL]: Object.freeze({
    id: S.PROCESS_MODEL,
    label: '过程模型',
    destination: 'cloud_model',
    purpose: 'process_model',
    modelCall: true,
    gateRequired: true,
    memoryPersistence: false,
    storage: 'none',
    thirdParty: 'deny_request',
    noRecord: 'deny',
    redactPii: 'always',
    requiresAuthorization: false,
    requiresExportApproval: false,
    requiresInterception: false,
    disclosure: '过程模型调用会把过程摘要发往云端模型；默认关闭，需一次性披露、EgressGate 与每日≤2次预算；输出只作候选。',
  }),
})

export const SURFACE_ALIASES = Object.freeze({
  main: S.MAIN,
  main_conversation: S.MAIN,
  conversation: S.MAIN,
  chat: S.MAIN,
  reply: S.MAIN,
  '主对话': S.MAIN,
  diary: S.DIARY,
  background_diary: S.DIARY,
  '日记': S.DIARY,
  reflection: S.REFLECTION,
  background_reflection: S.REFLECTION,
  '反思': S.REFLECTION,
  encoding: S.ENCODING,
  background_encoding: S.ENCODING,
  encode: S.ENCODING,
  '编码': S.ENCODING,
  sleep: S.SLEEP,
  background_sleep: S.SLEEP,
  quiet_organize: S.SLEEP,
  '安静整理': S.SLEEP,
  embedding: S.EMBEDDING,
  embed: S.EMBEDDING,
  background_embedding: S.EMBEDDING,
  '语义索引': S.EMBEDDING,
  wake: S.WAKE,
  wakeup: S.WAKE,
  '唤醒': S.WAKE,
  telemetry: S.TELEMETRY,
  dsh_telemetry: S.TELEMETRY,
  dsh: S.TELEMETRY,
  '遥测': S.TELEMETRY,
  error_stack: S.ERROR_STACK,
  error: S.ERROR_STACK,
  stack: S.ERROR_STACK,
  stderr: S.ERROR_STACK,
  '错误栈': S.ERROR_STACK,
  logs: S.LOGS,
  log: S.LOGS,
  logfile: S.LOGS,
  '日志': S.LOGS,
  export: S.EXPORT,
  export_review: S.EXPORT,
  '导出': S.EXPORT,
  proactive: S.PROACTIVE,
  proactive_message: S.PROACTIVE,
  outbound: S.PROACTIVE,
  '主动消息': S.PROACTIVE,
  graph: S.GRAPH_EXTRACTION,
  graph_extraction: S.GRAPH_EXTRACTION,
  graph_extract: S.GRAPH_EXTRACTION,
  '图谱抽取': S.GRAPH_EXTRACTION,
  process_model: S.PROCESS_MODEL,
  processModel: S.PROCESS_MODEL,
  '过程模型': S.PROCESS_MODEL,
})

const TRUSTED_ORIGINS = new Set([
  'user_direct', 'system', 'agent_derived', 'model_inference', 'owner',
  'runtime_context', 'user', 'assistant', 'life_core', 'core',
])
const THIRD_PARTY_ORIGINS = new Set(['third_party_sensitive', 'third_party', 'thirdparty', 'external_third_party'])
const UNTRUSTED_ORIGINS = new Set([
  'external_untrusted', 'untrusted', 'external', 'tool', 'tool_result',
  'web', 'web_page', 'search', 'import',
])
const TRUSTED_TRUST = new Set(['trusted_user', 'derived', 'trusted', 'user', 'owner', 'system'])
const UNTRUSTED_TRUST = new Set(['untrusted', 'unknown'])

const SECRET_PATTERNS = [
  { name: 'canary', source: 'LIFE-SPIKE-CANARY', flags: 'g', replace: '[REDACTED:canary]' },
  {
    name: 'private_key',
    source: '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----',
    flags: 'g',
    replace: '[REDACTED:private_key]',
  },
  { name: 'openai_key', source: '\\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\\b', flags: 'g', replace: '[REDACTED:api_key]' },
  { name: 'github_token', source: '\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b', flags: 'g', replace: '[REDACTED:token]' },
  { name: 'aws_key', source: '\\bAKIA[0-9A-Z]{16}\\b', flags: 'g', replace: '[REDACTED:aws_key]' },
  { name: 'slack_token', source: '\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b', flags: 'g', replace: '[REDACTED:token]' },
  {
    name: 'jwt',
    source: '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b',
    flags: 'g',
    replace: '[REDACTED:jwt]',
  },
  { name: 'bearer', source: '\\bBearer\\s+[A-Za-z0-9._~+/=-]{10,}', flags: 'gi', replace: 'Bearer [REDACTED:token]' },
  {
    name: 'secret_assignment',
    source: '\\b(password|passwd|pwd|secret|token|api[_-]?key|authorization)\\b\\s*[:=]\\s*("[^"\\n]{1,200}"|\'[^\'\\n]{1,200}\'|[^\\s,;]{1,200})',
    flags: 'gi',
    replace: '$1=[REDACTED:secret]',
  },
]

const PII_PATTERNS = [
  { name: 'email', source: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', flags: 'g', replace: '[REDACTED:email]' },
  {
    name: 'id_card_cn',
    source: '(?<!\\d)[1-9]\\d{5}(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[\\dXx](?!\\d)',
    flags: 'g',
    replace: '[REDACTED:id_number]',
  },
  {
    name: 'phone_cn',
    source: '(?<!\\d)(?:\\+?86[- ]?)?1[3-9]\\d{9}(?!\\d)',
    flags: 'g',
    replace: '[REDACTED:phone]',
  },
  { name: 'bank_card', source: '(?<!\\d)\\d{16,19}(?!\\d)', flags: 'g', replace: '[REDACTED:card_number]' },
]

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

function unique(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined && value !== ''))]
}

function safeNow(now) {
  try {
    const value = typeof now === 'function' ? now() : Date.now()
    return Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

function errorMessage(error) {
  return String(error?.message ?? error).slice(0, 300)
}

function toArray(value) {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

export function normalizeLabel(value) {
  if (value == null) return null
  const raw = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!raw) return null
  if (['normal', 'public', 'allow', 'ok', 'internal', 'record'].includes(raw)) return 'normal'
  if (['no_record', 'norecord', 'no_persist', 'no_persistence'].includes(raw)) return 'no_record'
  if (['third_party', 'thirdparty', 'third_party_sensitive', 'sensitive', 'pii', 'private'].includes(raw)) return 'third_party'
  if (['local_only', 'localonly', 'local', 'never_egress'].includes(raw)) return 'local_only'
  if (['unknown', 'unclassified', 'unverified', 'untrusted'].includes(raw)) return 'unknown'
  // An explicit label we do not recognise must fail closed.
  return 'unknown'
}

function pickStrongest(labels) {
  if (labels.length === 0) return 'unknown'
  for (const candidate of LABEL_PRIORITY) {
    if (labels.includes(candidate)) return candidate
  }
  return 'unknown'
}

function pickSourceField(sources, keys) {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue
    for (const key of keys) {
      const value = source[key]
      if (typeof value === 'string' && value.trim()) {
        return value.trim().toLowerCase().replace(/[\s-]+/g, '_')
      }
    }
  }
  return null
}

function inferLabelFromSource(unit, requestSource) {
  const sources = []
  if (unit && typeof unit === 'object') {
    sources.push(unit)
    for (const key of ['source', 'sourceEnvelope', 'source_envelope', 'envelope']) {
      if (unit[key] && typeof unit[key] === 'object') sources.push(unit[key])
    }
  }
  if (requestSource && typeof requestSource === 'object') sources.push(requestSource)
  const origin = pickSourceField(sources, ['origin_type', 'originType', 'sourceKind', 'source_kind'])
  const trust = pickSourceField(sources, ['trust_level', 'trustLevel', 'trust'])
  if (trust && UNTRUSTED_TRUST.has(trust)) return 'unknown'
  if (origin && UNTRUSTED_ORIGINS.has(origin)) return 'unknown'
  if (origin && THIRD_PARTY_ORIGINS.has(origin)) return 'third_party'
  if ((origin && TRUSTED_ORIGINS.has(origin)) || (trust && TRUSTED_TRUST.has(trust))) return 'normal'
  // No source metadata at all: an explicit sensitivity label may still classify
  // the unit. With no explicit label either, classifyUnit fails closed later.
  const hasSourceMetadata = Boolean(origin || trust)
  return hasSourceMetadata ? 'unknown' : null
}

/**
 * Classify one content unit into `normal | no_record | third_party | local_only | unknown`.
 * Untagged / unrecognised units fail closed as `unknown`.
 */
export function classifyUnit(unit, options = {}) {
  const { mode = 'record', requestLabels = null, requestSource = null } = options
  const explicit = []
  const push = (value) => {
    if (value == null) return
    if (Array.isArray(value)) {
      value.forEach(push)
      return
    }
    if (typeof value === 'string' && value.trim() === '') return
    explicit.push(value)
  }

  if (unit && typeof unit === 'object') {
    push(unit.classification)
    push(unit.label)
    push(unit.labels)
    push(unit.privacy)
    if (unit.sensitivity != null) push(unit.sensitivity)
    for (const key of ['envelope', 'sourceEnvelope', 'source_envelope']) {
      const envelope = unit[key]
      if (envelope && typeof envelope === 'object') {
        push(envelope.sensitivity)
        push(envelope.label)
        push(envelope.labels)
        push(envelope.classification)
        push(envelope.privacy)
      }
    }
    if (unit.noRecord === true || unit.no_record === true) push('no_record')
    if (typeof unit.mode === 'string' && ['no_record', 'norecord', 'no-record'].includes(unit.mode.toLowerCase())) {
      push('no_record')
    }
  }
  push(requestLabels)

  const explicitLabels = explicit
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
    .map(normalizeLabel)
    .filter(Boolean)

  const inferred = inferLabelFromSource(unit, requestSource)
  const candidates = [...explicitLabels]
  if (mode === 'local_only') return 'local_only'
  // Trust may only downgrade: an untrusted source or third-party origin always
  // contributes its label even when the unit carries an explicit `normal`.
  if (inferred === 'unknown' || inferred === 'third_party') candidates.push(inferred)
  else if (candidates.length === 0 && inferred != null) candidates.push(inferred)
  if (candidates.length === 0) return 'unknown'

  let label = pickStrongest(candidates)
  if (mode === 'no_record' && label === 'normal') return 'no_record'
  return label
}

export function normalizeSurface(value) {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (COVERAGE_MATRIX[key]) return key
  const canonical = SURFACE_ALIASES[key]
  return canonical && COVERAGE_MATRIX[canonical] ? canonical : null
}

export function normalizeMode(request = {}) {
  let raw = request.mode ?? request.egressMode ?? request.egress_mode ?? request.privacyMode ?? null
  if (raw == null && request.noRecord === true) raw = 'no_record'
  if (raw == null && request.no_record === true) raw = 'no_record'
  if (raw == null) return 'record'
  const value = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (['record', 'normal', 'default'].includes(value)) return 'record'
  if (['no_record', 'norecord', 'no_persist'].includes(value)) return 'no_record'
  if (['local_only', 'localonly'].includes(value)) return 'local_only'
  return null
}

function unitText(unit) {
  if (typeof unit === 'string') return unit
  if (!unit || typeof unit !== 'object') return null
  if (typeof unit.text === 'string') return unit.text
  if (typeof unit.content === 'string') return unit.content
  return null
}

function unitId(unit) {
  if (!unit || typeof unit !== 'object') return null
  const id = unit.id ?? unit.unitId ?? unit.unit_id ?? null
  return id == null ? null : String(id)
}

function applyPatterns(input, patterns) {
  let text = input
  const hits = []
  for (const pattern of patterns) {
    const re = new RegExp(pattern.source, pattern.flags)
    const replaced = text.replace(re, pattern.replace)
    if (replaced !== text) {
      text = replaced
      hits.push(pattern.name)
    }
  }
  return { text, hits }
}

function summarize(decision) {
  return {
    index: decision.index,
    id: decision.id,
    classification: decision.classification,
    action: decision.action,
    reason: decision.reasons[0] ?? null,
    reasons: [...decision.reasons],
    length: decision.original.length,
    hash: sha256(decision.original),
  }
}

function normalizeRequestLabels(request) {
  const labels = []
  const push = (value) => {
    if (value == null) return
    if (Array.isArray(value)) {
      value.forEach(push)
      return
    }
    labels.push(value)
  }
  push(request.labels)
  push(request.label)
  push(request.privacy)
  push(request.classification)
  return labels
}

function normalizeRequestSource(request) {
  if (request.source && typeof request.source === 'object') return request.source
  const originType = request.originType ?? request.origin_type ?? request.sourceKind ?? request.source_kind ?? null
  const trustLevel = request.trustLevel ?? request.trust_level ?? request.trust ?? null
  if (originType == null && trustLevel == null) return null
  return { originType, trustLevel }
}

function validateAuthorization(request, { at, subjectId, sessionId, epoch, policy }) {
  const auth = request.authorization
  if (!auth || typeof auth !== 'object') return { ok: false, reason: 'UNAUTHORIZED_OUTBOUND', ref: null }
  const ref = auth.authorizationId ?? auth.authorization_id ?? auth.id ?? request.authorizationRef ?? request.authorization_ref ?? null
  if (!ref) return { ok: false, reason: 'UNAUTHORIZED_OUTBOUND', ref: null }

  if (auth.revoked === true) return { ok: false, reason: 'AUTHORIZATION_REVOKED', ref }
  const revokedAt = auth.revokedAt ?? auth.revoked_at ?? null
  if (revokedAt != null && Number(revokedAt) > 0) return { ok: false, reason: 'AUTHORIZATION_REVOKED', ref }

  if (auth.status != null) {
    const status = String(auth.status).trim().toLowerCase()
    if (status === 'expired') return { ok: false, reason: 'AUTHORIZATION_EXPIRED', ref }
    if (['revoked', 'withdrawn', 'inactive', 'invalid'].includes(status)) {
      return { ok: false, reason: 'AUTHORIZATION_REVOKED', ref }
    }
    if (!['active', 'valid', 'granted'].includes(status)) {
      return { ok: false, reason: 'UNAUTHORIZED_OUTBOUND', ref }
    }
  }
  if (auth.valid === false) return { ok: false, reason: 'UNAUTHORIZED_OUTBOUND', ref }

  const looksLikeRecord = auth.valid === true
    || auth.grantedBy != null
    || auth.granted_by != null
    || auth.decisionCode != null
    || auth.decision_code != null
  if (!looksLikeRecord) return { ok: false, reason: 'UNAUTHORIZED_OUTBOUND', ref }

  const expiresAt = auth.expiresAt ?? auth.expires_at ?? null
  if (expiresAt != null && Number(expiresAt) <= at) return { ok: false, reason: 'AUTHORIZATION_EXPIRED', ref }

  const authSubject = auth.subjectId ?? auth.subject_id ?? null
  if (authSubject != null && subjectId != null && String(authSubject) !== String(subjectId)) {
    return { ok: false, reason: 'AUTHORIZATION_SUBJECT_MISMATCH', ref }
  }

  const grantedBy = auth.grantedBy ?? auth.granted_by ?? null
  if (grantedBy != null && /(model|worker|system|assistant)/i.test(String(grantedBy))) {
    return { ok: false, reason: 'AUTHORIZATION_GRANTOR_INVALID', ref }
  }

  const action = auth.action ?? auth.purpose ?? null
  const allowedActions = new Set([policy.purpose, 'proactive_message', 'proactive', 'outbound', 'send_message'])
  if (action != null && !allowedActions.has(String(action))) {
    return { ok: false, reason: 'AUTHORIZATION_SCOPE_MISMATCH', ref }
  }

  const grantorSession = auth.grantorSessionRef ?? auth.grantor_session_ref ?? null
  if (grantorSession != null && sessionId != null && String(grantorSession) !== String(sessionId)) {
    return { ok: false, reason: 'AUTHORIZATION_SESSION_MISMATCH', ref }
  }
  const grantorEpoch = auth.grantorEpoch ?? auth.grantor_epoch ?? null
  if (grantorEpoch != null && epoch != null && Number(grantorEpoch) !== Number(epoch)) {
    return { ok: false, reason: 'AUTHORIZATION_EPOCH_MISMATCH', ref }
  }
  return { ok: true, ref }
}

export class EgressCoverageGate {
  constructor(options = {}) {
    const settings = options && typeof options === 'object' ? options : {}
    const telemetry = settings.telemetry && typeof settings.telemetry === 'object' ? settings.telemetry : {}
    this.now = typeof settings.now === 'function' ? settings.now : () => Date.now()
    this.telemetryIntercepted = settings.telemetryIntercepted === true || telemetry.intercepted === true
    this.hostTelemetryDisabled = settings.hostTelemetryDisabled === true
      || telemetry.hostDisabled === true
      || telemetry.disabled === true
    this.onReceipt = typeof settings.onReceipt === 'function' ? settings.onReceipt : null
    this.maxReceipts = Number.isInteger(settings.maxReceipts) && settings.maxReceipts > 0 ? settings.maxReceipts : 200
    this.gateId = typeof settings.gateId === 'string' && settings.gateId ? settings.gateId : 'egress-coverage'
    this.receipts = []
    this.sequence = 0
  }

  setTelemetryIntercepted(value = true) {
    this.telemetryIntercepted = value === true
    return this
  }

  setHostTelemetryDisabled(value = true) {
    this.hostTelemetryDisabled = value === true
    return this
  }

  /** Coverage report used by FR-15 evidence: lists every outbound surface. */
  coverage() {
    const surfaces = Object.values(COVERAGE_MATRIX).map((policy) => {
      let status = 'gate_enforced'
      let controlled = true
      if (policy.requiresInterception) {
        if (this.hostTelemetryDisabled) {
          status = 'host_disabled'
          controlled = true
        } else if (this.telemetryIntercepted) {
          status = 'intercepted'
          controlled = true
        } else {
          status = 'not_controlled'
          controlled = false
        }
      }
      return {
        id: policy.id,
        label: policy.label,
        destination: policy.destination,
        modelCall: policy.modelCall,
        gateRequired: policy.gateRequired,
        status,
        controlled,
      }
    })
    return {
      schema: COVERAGE_SCHEMA,
      gateId: this.gateId,
      at: safeNow(this.now),
      surfaces,
      modelCallSurfaces: surfaces.filter((surface) => surface.modelCall).map((surface) => surface.id),
      nonModelSurfaces: surfaces.filter((surface) => !surface.modelCall).map((surface) => surface.id),
      allSurfacesListed: true,
      fr15: {
        modelSurfacesCovered: true,
        nonModelSurfacesCovered: true,
        telemetryControlled: this.telemetryIntercepted,
        hostTelemetryDisabled: this.hostTelemetryDisabled,
        // Honest claim: FR-15 is only covered when host telemetry is controlled.
        claimsFullCoverage: this.telemetryIntercepted || this.hostTelemetryDisabled,
      },
    }
  }

  /**
   * Evaluate one outbound request.
   * @returns {{allowed:boolean, denied:Array, redacted:Array, reason:string, reasons:string[], units:Array, outbound:string[], record:boolean, persist:boolean, mode:string, surface:string|null, receipt:object}}
   */
  check(request = {}) {
    const safeRequest = Array.isArray(request) ? { units: request } : (request && typeof request === 'object' ? request : {})
    let result
    try {
      result = this._decide(safeRequest)
    } catch (error) {
      result = this._internalDeny(safeRequest, safeNow(this.now), 'GATE_INTERNAL_ERROR', { error: errorMessage(error) })
    }

    if (result.receipt) {
      if (this.onReceipt) {
        try {
          this.onReceipt(result.receipt)
        } catch (error) {
          // The gate must leave an auditable receipt; if the sink fails, fail closed.
          const denied = this._internalDeny(safeRequest, safeNow(this.now), 'AUDIT_SINK_FAILED', { error: errorMessage(error) })
          this._storeReceipt(denied.receipt)
          return denied
        }
      }
      this._storeReceipt(result.receipt)
    }
    return result
  }

  // Alias so adapters can call `gate.decide(request)` uniformly.
  decide(request = {}) {
    return this.check(request)
  }

  _storeReceipt(receipt) {
    if (!receipt) return
    this.receipts.push(receipt)
    if (this.receipts.length > this.maxReceipts) {
      this.receipts.splice(0, this.receipts.length - this.maxReceipts)
    }
  }

  _telemetryCoverage() {
    if (this.hostTelemetryDisabled) {
      return { status: 'host_disabled', intercepted: this.telemetryIntercepted, hostTelemetryDisabled: true }
    }
    if (this.telemetryIntercepted) {
      return { status: 'intercepted', intercepted: true, hostTelemetryDisabled: false }
    }
    return { status: 'not_controlled', intercepted: false, hostTelemetryDisabled: false }
  }

  _decide(request) {
    const at = safeNow(this.now)
    const rawSurface = request.surface ?? request.channel ?? S.MAIN
    const mode = normalizeMode(request)
    const surfaceId = normalizeSurface(rawSurface)
    const base = {
      at,
      request,
      mode: mode ?? 'record',
      surfaceId,
      policy: surfaceId ? COVERAGE_MATRIX[surfaceId] : null,
      requestedSurface: rawSurface,
    }

    if (!mode) {
      return this._deny({ ...base, mode: typeof request.mode === 'string' ? request.mode : 'unsupported', reason: 'UNSUPPORTED_MODE', parsed: [] })
    }
    if (!surfaceId) {
      return this._deny({ ...base, reason: 'UNSUPPORTED_SURFACE', parsed: [], extra: { surfaceRequested: typeof rawSurface === 'string' ? rawSurface : null } })
    }

    const policy = base.policy
    // FR-22: the local embedding surface may only target a loopback endpoint.
    // A missing or non-loopback endpoint is refused before any content check
    // (fail closed: no request leaves the host).
    if (policy.loopbackOnly === true || policy.destination === 'local_model') {
      const hasEndpoint = ['endpoint', 'url', 'baseUrl', 'base_url'].some((key) => Object.hasOwn(request, key))
      const endpoint = request.endpoint ?? request.url ?? request.baseUrl ?? request.base_url ?? null
      // The EmbeddingClient always passes its endpoint; when the gate is asked
      // to judge an explicit endpoint it must be loopback (fail closed).
      if (hasEndpoint && (typeof endpoint !== 'string' || !isLoopbackUrl(endpoint))) {
        return this._deny({
          ...base,
          reason: 'NON_LOOPBACK_ENDPOINT',
          parsed: [],
          extra: { endpoint: typeof endpoint === 'string' ? endpoint : null },
        })
      }
    }
    const rawUnits = request.units ?? request.contentUnits ?? request.content_units ?? request.contents ?? null
    let rawList
    if (rawUnits == null) {
      if (typeof request.text === 'string') rawList = [{ text: request.text, id: request.id ?? null }]
      else if (typeof request.content === 'string') rawList = [{ text: request.content, id: request.id ?? null }]
      else rawList = []
    } else if (Array.isArray(rawUnits)) {
      rawList = rawUnits
    } else {
      rawList = null
    }
    if (rawList === null) return this._deny({ ...base, reason: 'INVALID_CONTENT_UNIT', parsed: [] })
    if (rawList.length === 0) return this._deny({ ...base, reason: 'NO_CONTENT', parsed: [] })

    const requestLabels = normalizeRequestLabels(request)
    const requestSource = normalizeRequestSource(request)
    const parsed = []
    for (let index = 0; index < rawList.length; index += 1) {
      const unit = rawList[index]
      const text = unitText(unit)
      if (typeof text !== 'string') {
        return this._deny({ ...base, reason: 'INVALID_CONTENT_UNIT', parsed, extra: { invalidIndex: index } })
      }
      parsed.push({
        index,
        id: unitId(unit),
        text,
        classification: classifyUnit(unit, { mode, requestLabels, requestSource }),
      })
    }

    // 1. local_only is absolute: one local-only unit blocks the whole request.
    if (mode === 'local_only') {
      return this._deny({
        ...base,
        reason: 'LOCAL_ONLY_BLOCKED',
        parsed,
        extra: { localOnlyIndices: parsed.map((unit) => unit.index), mode: 'local_only' },
      })
    }
    const localOnlyIndices = parsed.filter((unit) => unit.classification === 'local_only').map((unit) => unit.index)
    if (localOnlyIndices.length > 0) {
      return this._deny({ ...base, reason: 'LOCAL_ONLY_BLOCKED', parsed, extra: { localOnlyIndices } })
    }

    // 2. Unknown / unlabelled content fails closed (C-10: untrusted/deny).
    const unknownIndices = parsed.filter((unit) => unit.classification === 'unknown').map((unit) => unit.index)
    if (unknownIndices.length > 0) {
      return this._deny({ ...base, reason: 'UNKNOWN_CLASSIFICATION_BLOCKED', parsed, extra: { unknownIndices } })
    }

    // 3. DSH telemetry: never send unless the host boundary is controlled.
    if (policy.requiresInterception) {
      if (this.hostTelemetryDisabled) {
        return this._deny({
          ...base,
          reason: 'TELEMETRY_DISABLED_AT_HOST',
          parsed,
          extra: { telemetry: this._telemetryCoverage() },
        })
      }
      if (!this.telemetryIntercepted) {
        return this._deny({
          ...base,
          reason: 'TELEMETRY_NOT_INTERCEPTED',
          parsed,
          extra: { telemetry: this._telemetryCoverage() },
        })
      }
    }

    // 4. Export needs user preview/confirmation; refusal is recorded, never forced.
    if (policy.requiresExportApproval) {
      const previewConfirmed = request.previewConfirmed === true || request.preview?.confirmed === true
      const approved = request.exportApproved === true
      if (request.userDeclined === true || request.userRefused === true || request.abortedPrivacy === true) {
        return this._deny({
          ...base,
          reason: 'ABORTED_PRIVACY',
          parsed,
          extra: { export: { approved, previewConfirmed, aborted_privacy: true } },
        })
      }
      if (!approved) {
        return this._deny({
          ...base,
          reason: 'EXPORT_NOT_APPROVED',
          parsed,
          extra: { export: { approved, previewConfirmed, aborted_privacy: false } },
        })
      }
      if (!previewConfirmed) {
        return this._deny({
          ...base,
          reason: 'EXPORT_PREVIEW_NOT_CONFIRMED',
          parsed,
          extra: { export: { approved, previewConfirmed, aborted_privacy: false } },
        })
      }
    }

    // 5. Proactive messages require a valid, bound C-08 authorization record.
    let authorization = null
    if (policy.requiresAuthorization) {
      const auth = validateAuthorization(request, {
        at,
        subjectId: request.subjectId ?? request.subject_id ?? null,
        sessionId: request.sessionId ?? request.session_id ?? null,
        epoch: request.epoch ?? null,
        policy,
      })
      if (!auth.ok) {
        return this._deny({
          ...base,
          reason: auth.reason,
          parsed,
          extra: { authorization: { ref: auth.ref ?? null, valid: false } },
        })
      }
      authorization = { ref: auth.ref, valid: true }
    }

    // 6. Session mode no_record: cloud reply allowed for main, persistence denied.
    const hasNoRecord = mode === 'no_record' || parsed.some((unit) => unit.classification === 'no_record')
    if (hasNoRecord && policy.noRecord === 'deny') {
      return this._deny({
        ...base,
        reason: 'NO_RECORD_NOT_ALLOWED',
        parsed,
        extra: { noRecord: true, disclosure: [NO_RECORD_DISCLOSURE] },
      })
    }

    // 7. Third-party sensitive content never enters background processes.
    const hasThirdParty = parsed.some((unit) => unit.classification === 'third_party')
    if (hasThirdParty && policy.thirdParty === 'deny_request') {
      return this._deny({ ...base, reason: 'THIRD_PARTY_NOT_ALLOWED', parsed, extra: { noRecord: hasNoRecord } })
    }

    // 8. Per-unit processing.
    const decisions = parsed.map((unit) => {
      const baseDecision = {
        index: unit.index,
        id: unit.id,
        classification: unit.classification,
        original: unit.text,
      }
      if (unit.classification === 'no_record' && policy.noRecord === 'drop_unit') {
        return { ...baseDecision, action: 'deny', reasons: ['NO_RECORD_NOT_PERSISTED'], output: null }
      }
      if (unit.classification === 'third_party' && policy.thirdParty === 'redact') {
        // Explicit third-party label: never send the original text, not even to
        // the main model; replace the whole unit with a placeholder.
        return { ...baseDecision, action: 'redact', reasons: ['THIRD_PARTY_REDACTED'], output: '[REDACTED:third_party]' }
      }
      if (unit.classification === 'third_party' && policy.thirdParty === 'drop_unit') {
        return { ...baseDecision, action: 'deny', reasons: ['THIRD_PARTY_NOT_EGRESSED'], output: null }
      }

      let output = unit.text
      const reasons = []
      const secret = applyPatterns(output, SECRET_PATTERNS)
      if (secret.hits.length > 0) {
        output = secret.text
        reasons.push('SECRET_REDACTED', ...secret.hits.map((hit) => `SECRET_${hit.toUpperCase()}`))
      }
      if (policy.redactPii === 'always') {
        const pii = applyPatterns(output, PII_PATTERNS)
        if (pii.hits.length > 0) {
          output = pii.text
          reasons.push('PERSONAL_DATA_REDACTED', ...pii.hits.map((hit) => `PII_${hit.toUpperCase()}`))
        }
      }
      if (output.trim() === '') {
        return { ...baseDecision, action: 'deny', reasons: ['EMPTY_AFTER_REDACTION'], output: null }
      }
      if (reasons.length > 0) {
        return { ...baseDecision, action: 'redact', reasons: unique(reasons), output }
      }
      return { ...baseDecision, action: 'allow', reasons: [], output }
    })

    const allowedDecisions = decisions.filter((decision) => decision.action !== 'deny')
    if (allowedDecisions.length === 0) {
      const primary = decisions.find((decision) => decision.reasons.length > 0)?.reasons[0] ?? 'NO_ALLOWED_CONTENT'
      return this._emit({
        at,
        request,
        mode,
        surfaceId,
        policy,
        requestedSurface: rawSurface,
        decisions,
        allowed: false,
        reason: primary,
        reasons: [],
        extra: authorization ? { authorization } : {},
      })
    }

    const anyRedacted = decisions.some((decision) => decision.action === 'redact')
    const anyDenied = decisions.some((decision) => decision.action === 'deny')
    const noRecordCloudOnly = hasNoRecord && policy.noRecord === 'allow_no_persist'
    let reason = 'ALLOWED'
    if (noRecordCloudOnly) reason = 'NO_RECORD_CLOUD_ONLY'
    else if (anyRedacted) reason = 'ALLOWED_WITH_REDACTION'
    else if (anyDenied) reason = 'ALLOWED_WITH_PARTIAL_DENIAL'

    const reasons = []
    if (noRecordCloudOnly) reasons.push('NO_RECORD_CLOUD_ONLY')
    if (anyRedacted) reasons.push('ALLOWED_WITH_REDACTION')
    if (anyDenied) reasons.push('ALLOWED_WITH_PARTIAL_DENIAL')

    const finalExtra = {}
    if (authorization) finalExtra.authorization = authorization
    if (policy.requiresExportApproval) {
      finalExtra.export = {
        approved: request.exportApproved === true,
        previewConfirmed: request.previewConfirmed === true || request.preview?.confirmed === true,
        aborted_privacy: false,
      }
    }

    return this._emit({
      at,
      request,
      mode,
      surfaceId,
      policy,
      requestedSurface: rawSurface,
      decisions,
      allowed: true,
      reason,
      reasons,
      extra: finalExtra,
    })
  }

  _deny({ at, request = {}, mode = 'record', surfaceId = null, policy = null, requestedSurface = null, parsed = [], reason, extra = {} }) {
    const decisions = parsed.map((unit) => ({
      index: unit.index,
      id: unit.id,
      classification: unit.classification,
      original: unit.text,
      action: 'deny',
      reasons: [reason],
      output: null,
    }))
    return this._emit({
      at,
      request,
      mode,
      surfaceId,
      policy,
      requestedSurface,
      decisions,
      allowed: false,
      reason,
      reasons: [],
      extra,
    })
  }

  _internalDeny(request, at, reason, detail = {}) {
    const safeRequest = request && typeof request === 'object' ? request : {}
    const rawSurface = safeRequest.surface ?? safeRequest.channel ?? null
    const surfaceId = normalizeSurface(rawSurface)
    const policy = surfaceId ? COVERAGE_MATRIX[surfaceId] : null
    let mode = 'record'
    try {
      mode = normalizeMode(safeRequest) ?? 'record'
    } catch {
      mode = 'record'
    }
    return this._emit({
      at,
      request: safeRequest,
      mode,
      surfaceId,
      policy,
      requestedSurface: rawSurface,
      decisions: [],
      allowed: false,
      reason,
      reasons: [],
      extra: { error: detail.error ?? null },
    })
  }

  _emit({ at, request = {}, mode = 'record', surfaceId = null, policy = null, requestedSurface = null, decisions = [], allowed = false, reason = 'UNKNOWN', reasons = [], extra = {} }) {
    const total = decisions.length
    const denied = decisions.filter((decision) => decision.action === 'deny').map(summarize)
    const redacted = decisions.filter((decision) => decision.action === 'redact').map(summarize)
    const allowedUnits = decisions.filter((decision) => decision.action !== 'deny')
    const anyRedacted = decisions.some((decision) => decision.action === 'redact')
    const anyDenied = decisions.some((decision) => decision.action === 'deny')
    const hasNoRecord = mode === 'no_record' || decisions.some((decision) => decision.classification === 'no_record')
    const hasThirdParty = decisions.some((decision) => decision.classification === 'third_party')
    // `record` is true only when the caller may persist content as-is: no
    // no_record/third_party content and no redaction happened in this request.
    const record = allowed
      && mode === 'record'
      && policy?.memoryPersistence === true
      && !hasNoRecord
      && !hasThirdParty
      && !anyRedacted

    const mergedReasons = unique([reason, ...reasons, ...decisions.flatMap((decision) => decision.reasons)])
    const extraFieldList = extra && typeof extra === 'object' ? extra : {}
    const extraDisclosure = Array.isArray(extraFieldList.disclosure)
      ? extraFieldList.disclosure
      : extraFieldList.disclosure ? [extraFieldList.disclosure] : []
    const disclosure = unique([
      ...extraDisclosure,
      policy?.disclosure ?? null,
      hasNoRecord ? NO_RECORD_DISCLOSURE : null,
      policy?.destination === 'cloud_model' ? '目标为云端模型（外部处理者），provider 边界记录入模清单。' : null,
      surfaceId === S.TELEMETRY && !this.telemetryIntercepted && !this.hostTelemetryDisabled
        ? 'DSH telemetry 未能被宿主层拦截：按 fail-closed 拒绝外发。'
        : null,
    ])

    this.sequence += 1
    const sequence = this.sequence
    const coverage = surfaceId === S.TELEMETRY
      ? this._telemetryCoverage()
      : policy ? { status: 'gate_enforced', destination: policy.destination } : { status: 'unsupported' }

    const { disclosure: _ignoredDisclosure, ...extraFields } = extraFieldList
    const receipt = {
      schema: RECEIPT_SCHEMA,
      gateId: this.gateId,
      receiptId: `egress:${sequence}:${randomUUID()}`,
      at,
      sequence,
      surface: surfaceId,
      surfaceRequested: typeof requestedSurface === 'string' ? requestedSurface : null,
      purpose: typeof request.purpose === 'string' ? request.purpose : policy?.purpose ?? null,
      mode,
      subjectId: request.subjectId ?? request.subject_id ?? null,
      sessionId: request.sessionId ?? request.session_id ?? null,
      turnId: request.turnId ?? request.turn_id ?? null,
      target: request.target ?? null,
      allowed,
      reason,
      reasons: mergedReasons,
      counts: {
        total,
        allowed: decisions.filter((decision) => decision.action === 'allow').length,
        redacted: decisions.filter((decision) => decision.action === 'redact').length,
        denied: decisions.filter((decision) => decision.action === 'deny').length,
      },
      units: decisions.map(summarize),
      policy: policy ? {
        destination: policy.destination,
        modelCall: policy.modelCall,
        gateRequired: policy.gateRequired,
        memoryPersistence: policy.memoryPersistence,
        storage: policy.storage,
      } : null,
      coverage,
      disclosure,
      noRecord: hasNoRecord,
      record,
      ...extraFields,
    }

    return {
      allowed,
      denied,
      redacted,
      reason,
      reasons: mergedReasons,
      receipt,
      units: decisions.map((decision) => ({
        index: decision.index,
        id: decision.id,
        classification: decision.classification,
        action: decision.action,
        reason: decision.reasons[0] ?? null,
        reasons: decision.reasons,
        text: decision.action === 'deny' ? null : decision.output,
      })),
      outbound: allowedUnits.map((decision) => decision.output),
      record,
      persist: record,
      mode,
      surface: surfaceId,
    }
  }
}

// Compatibility alias for adapters that refer to the full-chain gate as EgressGate.
export { EgressCoverageGate as EgressGate }

export function createEgressCoverageGate(options = {}) {
  return new EgressCoverageGate(options)
}
