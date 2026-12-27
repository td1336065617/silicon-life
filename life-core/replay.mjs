/**
 * FR-13 审计回放 / 脱敏模块（只读）。
 *
 * 职责（需求 v0.7 FR-13 / NFR-08）：
 *  - 从 audit_log（store.exportAudit）与 recall_traces 重建关键操作链：
 *    候选 → 入选 → 注入 → 纠正 → 授权 → 生命周期 → 删除；
 *  - 对 secret / 敏感字段脱敏（password / apiKey / token / secret / authorization / cookie 等）；
 *  - 输出可回放 JSON；未知 / 缺失 / 结构上不存在的地方显式写 `unavailable`，不推测、不补造；
 *  - 只读：不写库、不改 audit_log、不重新执行任何副作用（replay.reexecuted === false）。
 *
 * 数据缺口（照实写明，不假装已覆盖）：
 *  - audit_log 没有 prev_hash / signature，无法验证“不可静默改写”；本模块只输出脱敏
 *    evidence 的 sha256 digest，供事后比对，不能替代独立账本/签名。
 *  - recall_traces 没有 subject_id 列：轨迹是全局的；也没有 action / 引用列：
 *    “候选 → 注入 → 主模型是否引用 / 是否行动”的最后一跳只能标 unavailable。
 *  - lifecycle_transitions 不写 audit_log；删除证据也不在 audit_log（deleteLocalData
 *    写独立 ledger 并删除 life.db）。因此传入 LifeStore 时对 lifecycle_transitions 等表
 *    做只读 SELECT 补证；删除只接受显式传入的 deleteReceipts / tombstones / ledgerRecords。
 */
import { createHash } from 'node:crypto'

export const REPLAY_FORMAT = 'fr13.audit-replay'
export const REPLAY_FORMAT_VERSION = 1
export const UNAVAILABLE = 'unavailable'
export const REDACTED = '[REDACTED]'

const DEFAULT_LIMIT = 5000
const MAX_STRING = 8192
const MAX_ITEMS = 2000
const MAX_DEPTH = 12
const ID_CHUNK = 400
const DELETE_LEDGER_KINDS = new Set(['tombstone', 'delete', 'delete_receipt', 'deletion', 'physical_cleanup'])

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function atKey(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY
}

function uniqueSorted(values) {
  return [...new Set(values)].sort((a, b) => String(a).localeCompare(String(b)))
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function pickField(row, names) {
  if (!isObject(row)) return { found: false, value: undefined }
  for (const name of names) {
    if (hasOwn(row, name)) return { found: true, value: row[name] }
  }
  return { found: false, value: undefined }
}

/** 必填字符串：缺失 / null / 空串 → unavailable；nullable 时 null → null。 */
function strField(row, names, { nullable = true } = {}) {
  const { found, value } = pickField(row, names)
  if (!found) return UNAVAILABLE
  if (value === null || value === undefined) return nullable ? null : UNAVAILABLE
  if (typeof value === 'string') return value.length > 0 || nullable ? value : UNAVAILABLE
  return String(value)
}

function numField(row, names, { nullable = true } = {}) {
  const { found, value } = pickField(row, names)
  if (!found) return UNAVAILABLE
  if (value === null || value === undefined || value === '') return nullable ? null : UNAVAILABLE
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : UNAVAILABLE
}

function jsonField(row, names) {
  const { found, value } = pickField(row, names)
  if (!found || value === undefined || value === null || value === '') return { status: UNAVAILABLE, value: UNAVAILABLE }
  if (typeof value === 'string') {
    try {
      return { status: 'ok', value: JSON.parse(value) }
    } catch {
      return { status: UNAVAILABLE, value: UNAVAILABLE }
    }
  }
  return { status: 'ok', value }
}

function jsonArrayField(row, names) {
  const parsed = jsonField(row, names)
  if (parsed.status !== 'ok' || !Array.isArray(parsed.value)) return { status: UNAVAILABLE, value: UNAVAILABLE }
  return parsed
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonicalize(item)))
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    out[key] = canonicalize(value[key])
  }
  return out
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

function getDb(source) {
  return isObject(source) && isObject(source.db) && typeof source.db.prepare === 'function' ? source.db : null
}

function isLifeStore(source) {
  return isObject(source)
    && (typeof source.exportAudit === 'function' || typeof source.getLifecycle === 'function' || getDb(source) !== null)
}

/* ------------------------------------------------------------------ */
/* 脱敏                                                                */
/* ------------------------------------------------------------------ */

/**
 * 字段名脱敏（先去掉分隔符并小写，再做后缀匹配）：
 *  - 命中：password / passwd / passphrase / pwd / apiKey / secret / clientSecret /
 *    token / accessToken / refreshToken / idToken / authorization / cookie /
 *    credential / privateKey / accessKey / signingKey / write_authority 等；
 *  - 不命中：authorization_ref / authorizationRef / authorizationId / idempotency_key /
 *    session_id / source_ref / max_tokens / token_count / tokens 等“引用或计数”字段，
 *    它们是把链连起来所必需的。
 */
const SENSITIVE_SUFFIXES = [
  'password', 'passwd', 'passphrase', 'passcode', 'pwd',
  'apikey', 'secret', 'secretkey', 'clientsecret', 'accesskey', 'privatekey', 'signingkey', 'encryptionkey',
  'token', 'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'credential', 'credentials',
  'writeauthority', 'authheader', 'rawresponse',
]
const SENSITIVE_EXACT = new Set([
  'auth', 'bearer', 'pass', 'pwd', 'key', 'password', 'passwd', 'secret', 'token',
  'authorization', 'cookie', 'credential', 'credentials', 'apikey', 'privatekey', 'writeauthority',
])

function normalizeKeyName(key) {
  return String(key).replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
}

export function isSensitiveKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false
  const normalized = normalizeKeyName(key)
  if (SENSITIVE_EXACT.has(normalized)) return true
  return SENSITIVE_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/** 文本里的凭据模式（Bearer / Basic / JWT / PEM / sk- / AKIA / URL 凭据 / key=value）。 */
const VALUE_PATTERNS = [
  { kind: 'pem_private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g },
  { kind: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi },
  { kind: 'basic_auth', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi },
  { kind: 'api_key', re: /\b(?:sk|pk|rk|ghp|gho|ghs|ghr|github_pat|xox[baprs]|AKIA)[-_]?[A-Za-z0-9_-]{10,}\b/g },
  {
    kind: 'url_credentials',
    re: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replace: (_match, scheme) => `${scheme}[REDACTED]:[REDACTED]@`,
  },
  {
    // 容忍 JSON 写法："password":"hunter2" / password=hunter2 / Authorization: Bearer ...
    kind: 'key_value',
    re: /(^|[^A-Za-z0-9_])(["']?)(password|passwd|passphrase|api[_-]?key|secret|token|authorization|cookie)\2(\s*[:=]\s*)(["']?)([^\s"',;}]{3,})\5/gi,
    replace: (_match, pre, q1, key, sep, q2) => `${pre}${q1}${key}${q1}${sep}${q2}[REDACTED]${q2}`,
    // 已经是脱敏标记的值不再重复计数（前一条 bearer/jwt 规则可能刚替换过）。
    skip: (_match, _pre, _q1, _key, _sep, _q2, value) => typeof value === 'string' && value.startsWith('[REDACTED'),
  },
]

function emptyRedaction() {
  return { count: 0, fields: [], kinds: [], truncated: 0 }
}

function mergeRedactionMetas(...metas) {
  let count = 0
  let truncated = 0
  const fields = new Set()
  const kinds = new Set()
  for (const meta of metas) {
    if (!meta) continue
    count += Number.isFinite(meta.count) ? meta.count : 0
    truncated += Number.isFinite(meta.truncated) ? meta.truncated : 0
    for (const field of Array.isArray(meta.fields) ? meta.fields : []) fields.add(field)
    for (const kind of Array.isArray(meta.kinds) ? meta.kinds : []) kinds.add(kind)
  }
  return { count, truncated, fields: [...fields].sort(), kinds: [...kinds].sort() }
}

function sanitizeString(text, state, { redactText = true, maxString = MAX_STRING } = {}) {
  let out = text
  if (redactText) {
    for (const pattern of VALUE_PATTERNS) {
      out = out.replace(pattern.re, (...args) => {
        const alreadyRedacted = pattern.skip ? Boolean(pattern.skip(...args)) : false
        if (!alreadyRedacted) {
          state.redactions += 1
          state.kinds.add(pattern.kind)
        }
        if (pattern.replace) return pattern.replace(...args)
        return alreadyRedacted ? args[0] : `[REDACTED:${pattern.kind}]`
      })
    }
  }
  if (out.length > maxString) {
    state.truncated += 1
    out = `${out.slice(0, maxString)}…[truncated]`
  }
  return out
}

/**
 * 深度脱敏任意 JSON 值。不修改输入；循环引用断为 '[circular]'。
 * 返回 { value, redactions, fields, kinds, truncated }。
 */
export function redactValue(input, options = {}) {
  const { redactText = true, maxString = MAX_STRING, maxItems = MAX_ITEMS, maxDepth = MAX_DEPTH } = options
  const state = { redactions: 0, fields: new Set(), kinds: new Set(), truncated: 0 }
  const stack = new WeakSet()

  const walk = (value, depth) => {
    if (value === null || value === undefined) return null
    if (typeof value === 'string') return sanitizeString(value, state, { redactText, maxString })
    if (typeof value === 'number' || typeof value === 'boolean') return value
    if (typeof value === 'bigint') return String(value)
    if (typeof value === 'function' || typeof value === 'symbol') return '[omitted]'
    if (depth >= maxDepth) {
      state.truncated += 1
      return '[omitted:depth]'
    }
    if (stack.has(value)) return '[circular]'
    stack.add(value)
    try {
      if (Array.isArray(value)) {
        const out = []
        const count = Math.min(value.length, maxItems)
        for (let i = 0; i < count; i += 1) out.push(walk(value[i], depth + 1))
        if (value.length > maxItems) {
          state.truncated += 1
          out.push('[omitted:items]')
        }
        return out
      }
      const out = {}
      for (const key of Object.keys(value)) {
        if (isSensitiveKey(key)) {
          const fieldValue = value[key]
          if (fieldValue !== null && fieldValue !== undefined && fieldValue !== '') {
            state.redactions += 1
            state.fields.add(normalizeKeyName(key))
            state.kinds.add('sensitive_key')
          }
          out[key] = REDACTED
        } else {
          out[key] = walk(value[key], depth + 1)
        }
      }
      return out
    } finally {
      stack.delete(value)
    }
  }

  const value = walk(input, 0)
  return {
    value,
    redactions: state.redactions,
    fields: [...state.fields].sort(),
    kinds: [...state.kinds].sort(),
    truncated: state.truncated,
  }
}

/** 只要脱敏后的值。 */
export function redact(input, options = {}) {
  return redactValue(input, options).value
}

function redactInto(value, options = {}) {
  const result = redactValue(value, options)
  return {
    value: result.value,
    meta: { count: result.redactions, fields: result.fields, kinds: result.kinds, truncated: result.truncated },
  }
}

function sanitizeError(error, options = {}) {
  const raw = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error)
  const result = redactValue(raw, options)
  return typeof result.value === 'string' ? result.value : '[error]'
}

function aggregateRedaction(items) {
  let count = 0
  let truncated = 0
  const fields = new Set()
  const kinds = new Set()
  for (const item of items) {
    const meta = item && typeof item === 'object' && item.redaction ? item.redaction : item
    if (!isObject(meta)) continue
    count += Number.isFinite(meta.count) ? meta.count : 0
    truncated += Number.isFinite(meta.truncated) ? meta.truncated : 0
    for (const field of Array.isArray(meta.fields) ? meta.fields : []) fields.add(field)
    for (const kind of Array.isArray(meta.kinds) ? meta.kinds : []) kinds.add(kind)
  }
  return { count, truncated, fields: [...fields].sort(), kinds: [...kinds].sort() }
}

/* ------------------------------------------------------------------ */
/* 事件分类 / 规范化                                                   */
/* ------------------------------------------------------------------ */

const EVENT_STAGES = {
  first_day_disclosure: 'disclosure',
  subject_expression_recorded: 'expression',
  owner_authorization_created: 'authorization',
  backup_created: 'backup',
  open_decision_created: 'decision',
  sandbox_item_added: 'sandbox',
  habit_pattern_added: 'habit',
  subject_imported: 'import',
  import_mnemon: 'import',
  episode_correction: 'correction',
}

/** 把 audit 事件名归到链的阶段；未知事件不猜，返回 unavailable（原事件名仍保留）。 */
export function classifyAuditEvent(event) {
  if (typeof event !== 'string' || event.length === 0) return UNAVAILABLE
  if (hasOwn(EVENT_STAGES, event)) return EVENT_STAGES[event]
  const name = event.toLowerCase()
  if (/correct/.test(name)) return 'correction'
  if (/authoriz|grant|revoke|consent/.test(name)) return 'authorization'
  if (/expression/.test(name)) return 'expression'
  if (/backup|manifest/.test(name)) return 'backup'
  if (/proactive|wake|remind/.test(name)) return 'proactive'
  if (/delet|tombstone|purge|cleanup/.test(name)) return 'delete'
  if (/lifecycle|transition|retire|archive|pause|resume|recover|fork|restore/.test(name)) return 'lifecycle'
  if (/recall|inject|candidate|select/.test(name)) return 'recall'
  if (/error|fail/.test(name)) return 'error'
  if (/disclos/.test(name)) return 'disclosure'
  return UNAVAILABLE
}

/**
 * 规范化一行 audit（exportAudit 的解析形状或 audit_log 原始行），并脱敏 payload。
 * payload 解析失败 / 缺失时 payload = 'unavailable'（不导出无法解析的原文）。
 */
export function normalizeAuditEvent(row, options = {}) {
  if (!isObject(row)) return null
  const id = strField(row, ['id'], { nullable: false })
  const eventRaw = strField(row, ['event'], { nullable: false })
  const eventRedacted = redactInto(eventRaw, options)
  const event = eventRedacted.value
  const subjectId = strField(row, ['subjectId', 'subject_id'])
  const createdAt = numField(row, ['createdAt', 'created_at'])

  let payloadValue
  let payloadStatus = 'ok'
  let payloadError = null
  if (hasOwn(row, 'payload') && row.payload !== undefined) {
    payloadValue = row.payload
  } else if (typeof row.payload_json === 'string') {
    if (row.payload_json.length === 0) {
      payloadStatus = UNAVAILABLE
      payloadError = 'payload_json_empty'
    } else {
      try {
        payloadValue = JSON.parse(row.payload_json)
      } catch {
        payloadStatus = UNAVAILABLE
        payloadError = 'invalid_payload_json'
      }
    }
  } else {
    payloadStatus = UNAVAILABLE
    payloadError = 'payload_missing'
  }

  let payload = UNAVAILABLE
  let redaction = emptyRedaction()
  if (payloadStatus === 'ok') {
    const result = redactValue(payloadValue, options)
    payload = result.value
    redaction = mergeRedactionMetas(
      { count: result.redactions, fields: result.fields, kinds: result.kinds, truncated: result.truncated },
      eventRedacted.meta,
    )
  } else {
    redaction = eventRedacted.meta
  }

  const node = {
    id,
    subjectId,
    event,
    stage: classifyAuditEvent(event === UNAVAILABLE ? '' : event),
    createdAt,
    payload,
    payloadStatus,
    redaction,
  }
  if (payloadError) node.payloadError = payloadError
  return node
}

/** 脱敏后的 audit 行（normalizeAuditEvent 的别名）。 */
export function redactAuditRow(row, options = {}) {
  return normalizeAuditEvent(row, options)
}

function parseIdArray(row, names, fieldStatus, field) {
  const { found, value } = pickField(row, names)
  if (!found || value === undefined || value === null) {
    fieldStatus[field] = UNAVAILABLE
    return UNAVAILABLE
  }
  let parsed = value
  if (typeof value === 'string') {
    if (value.length === 0) {
      fieldStatus[field] = UNAVAILABLE
      return UNAVAILABLE
    }
    try {
      parsed = JSON.parse(value)
    } catch {
      fieldStatus[field] = UNAVAILABLE
      return UNAVAILABLE
    }
  }
  if (!Array.isArray(parsed)) {
    fieldStatus[field] = UNAVAILABLE
    return UNAVAILABLE
  }
  fieldStatus[field] = 'ok'
  return parsed.filter((item) => item !== null && item !== undefined).map((item) => (typeof item === 'string' ? item : String(item)))
}

/**
 * 规范化一条 recall_trace：cue 脱敏；四个数组字段逐项记录 ok / unavailable，
 * 空的 [] 是“已知没有”，不等于缺失（缺失 / null / 解析失败才 unavailable）。
 */
export function normalizeRecallTrace(row, options = {}) {
  if (!isObject(row)) return null
  const fieldStatus = {}
  const id = strField(row, ['id'], { nullable: false })
  const sessionId = strField(row, ['sessionId', 'session_id'])
  const turnId = strField(row, ['turnId', 'turn_id'])
  const reasonRedacted = redactInto(strField(row, ['reason']), options)
  const reason = reasonRedacted.value
  const budget = numField(row, ['budget'])
  const latencyMs = numField(row, ['latencyMs', 'latency_ms'])
  const createdAt = numField(row, ['createdAt', 'created_at'])

  const candidateIds = parseIdArray(row, ['candidateIds', 'candidate_ids_json', 'candidate_ids'], fieldStatus, 'candidateIds')
  const selectedIds = parseIdArray(row, ['selectedIds', 'selected_ids_json', 'selected_ids'], fieldStatus, 'selectedIds')
  const injectedIds = parseIdArray(row, ['injectedIds', 'injected_ids_json', 'injected_ids'], fieldStatus, 'injectedIds')

  let cue = UNAVAILABLE
  let cueMeta = emptyRedaction()
  const cueField = pickField(row, ['cue', 'cue_json'])
  if (cueField.found && cueField.value !== undefined && cueField.value !== null) {
    let parsed = cueField.value
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed)
      } catch {
        parsed = UNAVAILABLE
      }
    }
    if (Array.isArray(parsed)) {
      const result = redactValue(parsed.map((item) => (typeof item === 'string' ? item : String(item))), options)
      cue = result.value
      cueMeta = { count: result.redactions, fields: result.fields, kinds: result.kinds, truncated: result.truncated }
      fieldStatus.cue = 'ok'
    } else {
      fieldStatus.cue = UNAVAILABLE
    }
  } else {
    fieldStatus.cue = UNAVAILABLE
  }
  if (reasonRedacted.meta.count > 0) cueMeta = mergeRedactionMetas(cueMeta, reasonRedacted.meta)

  return {
    id,
    sessionId,
    turnId,
    cue,
    candidateIds,
    selectedIds,
    injectedIds,
    reason,
    budget,
    latencyMs,
    createdAt,
    fieldStatus,
    subjectScoped: false,
    redaction: cueMeta,
  }
}

function normalizeCandidate(row) {
  if (!isObject(row)) return null
  // 只保留元数据；content 永不导出。
  return {
    id: strField(row, ['id'], { nullable: false }),
    subjectId: strField(row, ['subjectId', 'subject_id'], { nullable: false }),
    kind: strField(row, ['kind']),
    sourceRef: strField(row, ['sourceRef', 'source_ref']),
    candidateStatus: strField(row, ['candidateStatus', 'status']),
    confidence: numField(row, ['confidence']),
    createdAt: numField(row, ['createdAt', 'created_at']),
  }
}

function normalizeLifecycleTransition(row, options = {}) {
  if (!isObject(row)) return null
  const reason = redactInto(strField(row, ['reason']), options)
  const by = redactInto(strField(row, ['by'], { nullable: false }), options)
  return {
    id: strField(row, ['id'], { nullable: false }),
    subjectId: strField(row, ['subjectId', 'subject_id'], { nullable: false }),
    fromState: strField(row, ['fromState', 'from_state']),
    toState: strField(row, ['toState', 'to_state'], { nullable: false }),
    epoch: numField(row, ['epoch']),
    at: numField(row, ['at']),
    by: by.value,
    authorizationRef: strField(row, ['authorizationRef', 'authorization_ref']),
    reason: reason.value,
    redaction: mergeRedactionMetas(reason.meta, by.meta),
  }
}

function normalizeLifecycleState(row, options = {}) {
  if (!isObject(row)) return null
  const notice = redactInto(strField(row, ['interruptionNotice', 'interruption_notice']), options)
  const by = redactInto(strField(row, ['lastTransitionBy', 'last_transition_by']), options)
  // write_authority 是写权限能力令牌，刻意不复制到任何输出。
  return {
    subjectId: strField(row, ['subjectId', 'subject_id'], { nullable: false }),
    state: strField(row, ['state'], { nullable: false }),
    epoch: numField(row, ['epoch']),
    lastTransitionAt: numField(row, ['lastTransitionAt', 'last_transition_at']),
    lastTransitionBy: by.value,
    supersededBy: strField(row, ['supersededBy', 'superseded_by']),
    missingSegment: strField(row, ['missingSegment', 'missing_segment']),
    parentId: strField(row, ['parentId', 'parent_id']),
    authorizationRef: strField(row, ['authorizationRef', 'authorization_ref']),
    interruptionNotice: notice.value,
    redaction: mergeRedactionMetas(notice.meta, by.meta),
  }
}

function normalizeCorrection(row, { includeContentHashes = false, ...options } = {}) {
  if (!isObject(row)) return null
  const reason = redactInto(strField(row, ['reason']), options)
  const correctedBy = redactInto(strField(row, ['correctedBy', 'corrected_by']), options)
  const oldRaw = pickField(row, ['oldContent', 'old_content'])
  const newRaw = pickField(row, ['newContent', 'new_content'])
  const hash = (raw) => (includeContentHashes && typeof raw === 'string' ? sha256Hex(raw) : UNAVAILABLE)
  return {
    id: strField(row, ['id'], { nullable: false }),
    episodeId: strField(row, ['episodeId', 'episode_id'], { nullable: false }),
    oldContent: UNAVAILABLE,
    newContent: UNAVAILABLE,
    oldContentHash: hash(oldRaw.found ? oldRaw.value : undefined),
    newContentHash: hash(newRaw.found ? newRaw.value : undefined),
    contentPolicy: 'raw_content_not_exported',
    reason: reason.value,
    correctedBy: correctedBy.value,
    createdAt: numField(row, ['createdAt', 'created_at']),
    redaction: mergeRedactionMetas(reason.meta, correctedBy.meta),
  }
}

function normalizeAuthorization(row, options = {}) {
  if (!isObject(row)) return null
  const scope = jsonField(row, ['scope', 'scope_json'])
  const targets = jsonArrayField(row, ['targets', 'targets_json'])
  const constraints = jsonField(row, ['constraints', 'constraints_json'])
  const decisionNote = redactInto(strField(row, ['decisionNote', 'decision_note']), options)
  const grantedBy = redactInto(strField(row, ['grantedBy', 'granted_by'], { nullable: false }), options)
  const scopeR = scope.status === 'ok' ? redactInto(scope.value, options) : { value: UNAVAILABLE, meta: emptyRedaction() }
  const targetsR = targets.status === 'ok' ? redactInto(targets.value, options) : { value: UNAVAILABLE, meta: emptyRedaction() }
  const constraintsR = constraints.status === 'ok' ? redactInto(constraints.value, options) : { value: UNAVAILABLE, meta: emptyRedaction() }
  return {
    id: strField(row, ['authorizationId', 'authorization_id', 'id'], { nullable: false }),
    action: strField(row, ['action'], { nullable: false }),
    scope: scopeR.value,
    targets: targetsR.value,
    grantedBy: grantedBy.value,
    grantedAt: numField(row, ['grantedAt', 'granted_at']),
    grantorSessionRef: strField(row, ['grantorSessionRef', 'grantor_session_ref']),
    grantorEpoch: numField(row, ['grantorEpoch', 'grantor_epoch']),
    expiresAt: numField(row, ['expiresAt', 'expires_at']),
    revokedAt: numField(row, ['revokedAt', 'revoked_at']),
    expressionRef: strField(row, ['expressionRef', 'expression_ref']),
    decisionCode: strField(row, ['decisionCode', 'decision_code'], { nullable: false }),
    decisionNote: decisionNote.value,
    constraints: constraintsR.value,
    idempotencyKey: strField(row, ['idempotencyKey', 'idempotency_key']),
    auditRef: strField(row, ['auditRef', 'audit_ref']),
    recordStatus: 'complete',
    redaction: mergeRedactionMetas(decisionNote.meta, grantedBy.meta, scopeR.meta, targetsR.meta, constraintsR.meta),
  }
}

function normalizeSubjectExpression(row, options = {}) {
  if (!isObject(row)) return null
  const scope = jsonField(row, ['scope', 'scope_json'])
  const targets = jsonArrayField(row, ['targets', 'targets_json'])
  const reason = redactInto(strField(row, ['reason']), options)
  const rawResponseRef = redactInto(strField(row, ['rawResponseRef', 'raw_response_ref']), options)
  const requestedBy = redactInto(strField(row, ['requestedBy', 'requested_by']), options)
  const channel = redactInto(strField(row, ['channel']), options)
  const promptRef = redactInto(strField(row, ['promptRef', 'prompt_ref']), options)
  const scopeR = scope.status === 'ok' ? redactInto(scope.value, options) : { value: UNAVAILABLE, meta: emptyRedaction() }
  const targetsR = targets.status === 'ok' ? redactInto(targets.value, options) : { value: UNAVAILABLE, meta: emptyRedaction() }
  return {
    id: strField(row, ['id', 'expressionId', 'expression_id'], { nullable: false }),
    action: strField(row, ['action'], { nullable: false }),
    subjectExpression: strField(row, ['subjectExpression', 'subject_expression'], { nullable: false }),
    scope: scopeR.value,
    targets: targetsR.value,
    promptRef: promptRef.value,
    requestedAt: numField(row, ['requestedAt', 'requested_at']),
    requestedBy: requestedBy.value,
    reason: reason.value,
    respondedAt: numField(row, ['respondedAt', 'responded_at']),
    channel: channel.value,
    expiresAt: numField(row, ['expiresAt', 'expires_at']),
    revokedAt: numField(row, ['revokedAt', 'revoked_at']),
    rawResponseRef: rawResponseRef.value,
    auditRef: strField(row, ['auditRef', 'audit_ref']),
    recordStatus: 'complete',
    redaction: mergeRedactionMetas(reason.meta, scopeR.meta, targetsR.meta, rawResponseRef.meta, requestedBy.meta, channel.meta, promptRef.meta),
  }
}

/* ------------------------------------------------------------------ */
/* 只读读取：audit / recall_traces / 关联表                            */
/* ------------------------------------------------------------------ */

function readAuditRowsFromDb(db, subjectId, capPlusOne) {
  // 与 exportAudit 一致：取最近的（DESC），最后再按时间升序排序。
  return db.prepare('SELECT * FROM audit_log WHERE subject_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(subjectId, capPlusOne)
}

/**
 * 读取 audit 行（只读）。兼容：
 *  - LifeStore（调用 store.exportAudit；失败时回退到只读 SELECT audit_log）
 *  - 纯数据 { audit: [...] }、exportAudit 返回的数组、或行数组
 * 返回 { status, source, count, total, truncated, skipped, items, error, notes }。
 */
export function readAuditEvents(source, options = {}) {
  const { subjectId = 'default', limit = DEFAULT_LIMIT, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  let rawRows = null
  let sourceLabel = UNAVAILABLE
  let error = null
  const notes = []

  if (Array.isArray(source)) {
    rawRows = source
    sourceLabel = 'provided'
  } else if (isObject(source) && Array.isArray(source.audit)) {
    rawRows = source.audit
    sourceLabel = 'provided.audit'
  } else if (isLifeStore(source)) {
    const db = getDb(source)
    if (typeof source.exportAudit === 'function') {
      try {
        rawRows = source.exportAudit(subjectId, cap + 1)
        sourceLabel = 'store.exportAudit'
      } catch (err) {
        error = sanitizeError(err, redactOptions)
        if (db) {
          try {
            rawRows = readAuditRowsFromDb(db, subjectId, cap + 1)
            sourceLabel = 'store.db:audit_log'
            notes.push('exportAudit failed (e.g. invalid payload JSON); fell back to raw audit_log SELECT')
            error = null
          } catch (err2) {
            error = sanitizeError(err2, redactOptions)
          }
        }
      }
    } else if (db) {
      try {
        rawRows = readAuditRowsFromDb(db, subjectId, cap + 1)
        sourceLabel = 'store.db:audit_log'
      } catch (err) {
        error = sanitizeError(err, redactOptions)
      }
    } else {
      error = 'store has neither exportAudit() nor db handle'
    }
  } else if (source === undefined || source === null) {
    error = 'audit source not provided'
  } else {
    error = 'audit source unavailable'
  }

  if (!Array.isArray(rawRows)) {
    return { status: UNAVAILABLE, source: sourceLabel, count: 0, total: UNAVAILABLE, truncated: false, skipped: 0, items: [], error: error ?? 'audit source unavailable', notes }
  }

  const truncated = rawRows.length > cap
  const rows = truncated ? rawRows.slice(0, cap) : rawRows
  const items = []
  let skipped = 0
  for (const row of rows) {
    const normalized = normalizeAuditEvent(row, redactOptions)
    if (normalized) items.push(normalized)
    else skipped += 1
  }
  items.sort((a, b) => {
    const t = atKey(a.createdAt) - atKey(b.createdAt)
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
  })
  return { status: 'available', source: sourceLabel, count: items.length, total: rawRows.length, truncated, skipped, items, error: null, notes }
}

/**
 * 读取 recall_traces（只读）。LifeStore 当前没有 listRecallTraces，则 SELECT recall_traces；
 * recall_traces 表没有 subject_id，返回的是全局轨迹（subjectScoped: false）。
 */
export function readRecallTraces(source, options = {}) {
  const { limit = DEFAULT_LIMIT, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  let rawRows = null
  let sourceLabel = UNAVAILABLE
  let error = null

  if (Array.isArray(source)) {
    rawRows = source
    sourceLabel = 'provided'
  } else if (isObject(source) && Array.isArray(source.recallTraces)) {
    rawRows = source.recallTraces
    sourceLabel = 'provided.recallTraces'
  } else if (isObject(source) && Array.isArray(source.recall_traces)) {
    rawRows = source.recall_traces
    sourceLabel = 'provided.recall_traces'
  } else if (isLifeStore(source)) {
    try {
      if (typeof source.listRecallTraces === 'function') {
        rawRows = source.listRecallTraces(cap + 1)
        sourceLabel = 'store.listRecallTraces'
      } else {
        const db = getDb(source)
        if (!db) throw new Error('store.db unavailable')
        rawRows = db.prepare('SELECT * FROM recall_traces ORDER BY created_at DESC, id DESC LIMIT ?').all(cap + 1)
        sourceLabel = 'store.db:recall_traces'
      }
    } catch (err) {
      error = sanitizeError(err, redactOptions)
    }
  } else if (source === undefined || source === null) {
    error = 'recall trace source not provided'
  } else {
    error = 'recall trace source unavailable'
  }

  if (!Array.isArray(rawRows)) {
    return { status: UNAVAILABLE, source: sourceLabel, count: 0, total: UNAVAILABLE, truncated: false, skipped: 0, items: [], error: error ?? 'recall trace source unavailable', subjectScoped: false }
  }

  const truncated = rawRows.length > cap
  const rows = truncated ? rawRows.slice(0, cap) : rawRows
  const items = []
  let skipped = 0
  for (const row of rows) {
    const normalized = normalizeRecallTrace(row, redactOptions)
    if (normalized) items.push(normalized)
    else skipped += 1
  }
  items.sort((a, b) => {
    const t = atKey(a.createdAt) - atKey(b.createdAt)
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
  })
  return { status: 'available', source: sourceLabel, count: items.length, total: rawRows.length, truncated, skipped, items, error: null, subjectScoped: false }
}

function readCorrections(source, options = {}) {
  const { subjectId = 'default', limit = DEFAULT_LIMIT, includeContentHashes = false, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  let rawRows = null
  let sourceLabel = UNAVAILABLE
  let error = null

  if (isObject(source) && Array.isArray(source.corrections)) {
    rawRows = source.corrections
    sourceLabel = 'provided.corrections'
  } else if (isLifeStore(source)) {
    const db = getDb(source)
    if (!db) {
      error = 'store.db unavailable'
    } else {
      try {
        rawRows = db.prepare(`SELECT c.id, c.episode_id, c.old_content, c.new_content, c.reason, c.corrected_by, c.created_at
          FROM episode_corrections c JOIN episodes e ON e.id = c.episode_id
          WHERE e.subject_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT ?`).all(subjectId, cap + 1)
        sourceLabel = 'store.db:episode_corrections'
      } catch (err) {
        error = sanitizeError(err, redactOptions)
      }
    }
  } else {
    error = 'correction source not provided'
  }

  if (!Array.isArray(rawRows)) {
    return { status: UNAVAILABLE, source: sourceLabel, count: 0, total: UNAVAILABLE, truncated: false, skipped: 0, items: [], error: error ?? 'correction source unavailable' }
  }

  const truncated = rawRows.length > cap
  const rows = truncated ? rawRows.slice(0, cap) : rawRows
  const items = []
  let skipped = 0
  for (const row of rows) {
    const normalized = normalizeCorrection(row, { includeContentHashes, ...redactOptions })
    if (normalized) items.push(normalized)
    else skipped += 1
  }
  items.sort((a, b) => {
    const t = atKey(a.createdAt) - atKey(b.createdAt)
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
  })
  return { status: 'available', source: sourceLabel, count: items.length, total: rawRows.length, truncated, skipped, items, error: null }
}

function readAuthorizations(source, options = {}) {
  const { subjectId = 'default', limit = DEFAULT_LIMIT, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  let rawRows = null
  let sourceLabel = UNAVAILABLE
  let error = null

  if (isObject(source) && Array.isArray(source.authorizations)) {
    rawRows = source.authorizations
    sourceLabel = 'provided.authorizations'
  } else if (isLifeStore(source)) {
    const db = getDb(source)
    if (!db) {
      error = 'store.db unavailable'
    } else {
      try {
        rawRows = db.prepare('SELECT * FROM owner_authorizations WHERE subject_id = ? ORDER BY granted_at DESC, authorization_id DESC LIMIT ?').all(subjectId, cap + 1)
        sourceLabel = 'store.db:owner_authorizations'
      } catch (err) {
        error = sanitizeError(err, redactOptions)
      }
    }
  } else {
    error = 'authorization source not provided'
  }

  if (!Array.isArray(rawRows)) {
    return { status: UNAVAILABLE, source: sourceLabel, count: 0, total: UNAVAILABLE, truncated: false, items: [], error: error ?? 'authorization source unavailable' }
  }

  const truncated = rawRows.length > cap
  const rows = truncated ? rawRows.slice(0, cap) : rawRows
  const items = []
  for (const row of rows) {
    const normalized = normalizeAuthorization(row, redactOptions)
    if (normalized) items.push(normalized)
  }
  items.sort((a, b) => {
    const t = atKey(a.grantedAt) - atKey(b.grantedAt)
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
  })
  return { status: 'available', source: sourceLabel, count: items.length, total: rawRows.length, truncated, items, error: null }
}

function readSubjectExpressions(source, options = {}) {
  const { subjectId = 'default', limit = DEFAULT_LIMIT, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  let rawRows = null
  let sourceLabel = UNAVAILABLE
  let error = null

  if (isObject(source) && Array.isArray(source.subjectExpressions)) {
    rawRows = source.subjectExpressions
    sourceLabel = 'provided.subjectExpressions'
  } else if (isObject(source) && Array.isArray(source.expressions)) {
    rawRows = source.expressions
    sourceLabel = 'provided.expressions'
  } else if (isLifeStore(source)) {
    const db = getDb(source)
    if (!db) {
      error = 'store.db unavailable'
    } else {
      try {
        rawRows = db.prepare('SELECT * FROM subject_expressions WHERE subject_id = ? ORDER BY requested_at DESC, id DESC LIMIT ?').all(subjectId, cap + 1)
        sourceLabel = 'store.db:subject_expressions'
      } catch (err) {
        error = sanitizeError(err, redactOptions)
      }
    }
  } else {
    error = 'subject expression source not provided'
  }

  if (!Array.isArray(rawRows)) {
    return { status: UNAVAILABLE, source: sourceLabel, count: 0, total: UNAVAILABLE, truncated: false, items: [], error: error ?? 'subject expression source unavailable' }
  }

  const truncated = rawRows.length > cap
  const rows = truncated ? rawRows.slice(0, cap) : rawRows
  const items = []
  for (const row of rows) {
    const normalized = normalizeSubjectExpression(row, redactOptions)
    if (normalized) items.push(normalized)
  }
  items.sort((a, b) => {
    const t = atKey(a.requestedAt) - atKey(b.requestedAt)
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
  })
  return { status: 'available', source: sourceLabel, count: items.length, total: rawRows.length, truncated, items, error: null }
}

function readLifecycleTransitions(source, options = {}) {
  const { subjectId = 'default', limit = DEFAULT_LIMIT, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  let rawRows = null
  let sourceLabel = UNAVAILABLE
  let error = null

  if (isObject(source) && Array.isArray(source.lifecycleTransitions)) {
    rawRows = source.lifecycleTransitions
    sourceLabel = 'provided.lifecycleTransitions'
  } else if (isLifeStore(source)) {
    const db = getDb(source)
    if (!db) {
      error = 'store.db unavailable'
    } else {
      try {
        rawRows = db.prepare('SELECT * FROM lifecycle_transitions WHERE subject_id = ? ORDER BY at DESC, id DESC LIMIT ?').all(subjectId, cap + 1)
        sourceLabel = 'store.db:lifecycle_transitions'
      } catch (err) {
        error = sanitizeError(err, redactOptions)
      }
    }
  } else {
    error = 'lifecycle transition source not provided'
  }

  if (!Array.isArray(rawRows)) {
    return { status: UNAVAILABLE, source: sourceLabel, count: 0, total: UNAVAILABLE, truncated: false, items: [], error: error ?? 'lifecycle transition source unavailable' }
  }

  const truncated = rawRows.length > cap
  const rows = truncated ? rawRows.slice(0, cap) : rawRows
  const items = []
  for (const row of rows) {
    const normalized = normalizeLifecycleTransition(row, redactOptions)
    if (normalized) items.push(normalized)
  }
  items.sort((a, b) => {
    const t = atKey(a.at) - atKey(b.at)
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
  })
  return { status: 'available', source: sourceLabel, count: items.length, total: rawRows.length, truncated, items, error: null }
}

function readLifecycleState(source, subjectId, redactOptions = {}) {
  let raw = undefined
  let sourceLabel = UNAVAILABLE
  let error = null
  let present = false

  if (isObject(source) && (isObject(source.lifecycleState) || isObject(source.lifecycle))) {
    raw = source.lifecycleState ?? source.lifecycle
    sourceLabel = 'provided.lifecycleState'
    present = true
  } else if (isLifeStore(source)) {
    try {
      if (typeof source.getLifecycle === 'function') {
        raw = source.getLifecycle(subjectId)
        sourceLabel = 'store.getLifecycle'
      } else {
        const db = getDb(source)
        if (!db) throw new Error('store.db unavailable')
        raw = db.prepare('SELECT * FROM lifecycle_states WHERE subject_id = ?').get(subjectId)
        sourceLabel = 'store.db:lifecycle_states'
      }
      if (raw === null || raw === undefined) {
        return { status: 'available', source: sourceLabel, state: null, present: false, error: null }
      }
      present = true
    } catch (err) {
      error = sanitizeError(err, redactOptions)
    }
  } else {
    error = 'lifecycle state source not provided'
  }

  if (!present || !isObject(raw)) {
    return { status: error ? UNAVAILABLE : 'available', source: sourceLabel, state: null, present: false, error: error ?? null }
  }
  return { status: 'available', source: sourceLabel, state: normalizeLifecycleState(raw, redactOptions), present: true, error: null }
}

function readCandidatesByIds(source, ids, { subjectId = 'default' } = {}) {
  const wanted = uniqueSorted(ids).filter((id) => typeof id === 'string' && id.length > 0)
  if (wanted.length === 0) return { status: 'available', source: 'not_queried', count: 0, items: [], error: null }

  if (isLifeStore(source)) {
    const db = getDb(source)
    if (!db) return { status: UNAVAILABLE, source: 'store', count: 0, items: [], error: 'store.db unavailable' }
    try {
      const items = []
      for (let i = 0; i < wanted.length; i += ID_CHUNK) {
        const chunk = wanted.slice(i, i + ID_CHUNK)
        const placeholders = chunk.map(() => '?').join(',')
        const rows = db.prepare(`SELECT id, subject_id, kind, source_ref, status, confidence, created_at
          FROM encoding_candidates WHERE id IN (${placeholders}) AND subject_id = ?`).all(...chunk, subjectId)
        for (const row of rows) {
          const normalized = normalizeCandidate(row)
          if (normalized) items.push(normalized)
        }
      }
      items.sort((a, b) => {
        const t = atKey(a.createdAt) - atKey(b.createdAt)
        return t !== 0 ? t : String(a.id).localeCompare(String(b.id))
      })
      return { status: 'available', source: 'store.db:encoding_candidates', count: items.length, items, error: null }
    } catch (err) {
      return { status: UNAVAILABLE, source: 'store.db:encoding_candidates', count: 0, items: [], error: sanitizeError(err) }
    }
  }

  if (isObject(source) && Array.isArray(source.candidates)) {
    const items = []
    for (const row of source.candidates) {
      const normalized = normalizeCandidate(row)
      if (normalized && wanted.includes(normalized.id)) items.push(normalized)
    }
    items.sort((a, b) => String(a.id).localeCompare(String(b.id)))
    return { status: 'available', source: 'provided.candidates', count: items.length, items, error: null }
  }

  return { status: UNAVAILABLE, source: UNAVAILABLE, count: 0, items: [], error: 'candidate source unavailable' }
}

function readEpisodeIndex(source, refs, { subjectId = 'default' } = {}) {
  const wanted = uniqueSorted(refs).filter((id) => typeof id === 'string' && id.length > 0)
  if (wanted.length === 0) return { status: 'available', source: 'not_queried', map: new Map(), count: 0, error: null }

  if (isLifeStore(source)) {
    const db = getDb(source)
    if (!db) return { status: UNAVAILABLE, source: 'store', map: new Map(), count: 0, error: 'store.db unavailable' }
    try {
      const map = new Map()
      for (let i = 0; i < wanted.length; i += ID_CHUNK) {
        const chunk = wanted.slice(i, i + ID_CHUNK)
        const placeholders = chunk.map(() => '?').join(',')
        const rows = db.prepare(`SELECT id, deleted FROM episodes WHERE id IN (${placeholders}) AND subject_id = ?`).all(...chunk, subjectId)
        for (const row of rows) map.set(row.id, { deleted: row.deleted === 1 || row.deleted === true || row.deleted === '1' })
      }
      return { status: 'available', source: 'store.db:episodes', map, count: map.size, error: null }
    } catch (err) {
      return { status: UNAVAILABLE, source: 'store.db:episodes', map: new Map(), count: 0, error: sanitizeError(err) }
    }
  }

  if (isObject(source) && Array.isArray(source.episodes)) {
    const map = new Map()
    for (const row of source.episodes) {
      if (!isObject(row)) continue
      const id = strField(row, ['id'], { nullable: false })
      if (!wanted.includes(id)) continue
      const deletedField = pickField(row, ['deleted'])
      map.set(id, { deleted: deletedField.found && (deletedField.value === 1 || deletedField.value === true || deletedField.value === '1') })
    }
    return { status: 'available', source: 'provided.episodes', map, count: map.size, error: null }
  }

  return { status: UNAVAILABLE, source: UNAVAILABLE, map: new Map(), count: 0, error: 'episode source unavailable' }
}

function parseLedgerEntry(entry) {
  let value = entry
  let ledgerSeq = UNAVAILABLE
  if (typeof entry === 'string') {
    try {
      value = JSON.parse(entry)
    } catch {
      return { ok: false, error: 'invalid_ledger_json', record: null, ledgerSeq }
    }
  } else if (isObject(entry) && hasOwn(entry, 'body')) {
    ledgerSeq = numField(entry, ['seq', 'ledgerSeq'])
    if (typeof entry.body === 'string') {
      try {
        value = JSON.parse(entry.body)
      } catch {
        return { ok: false, error: 'invalid_ledger_body_json', record: null, ledgerSeq }
      }
    } else if (isObject(entry.body)) {
      value = entry.body
    } else {
      return { ok: false, error: 'invalid_ledger_body', record: null, ledgerSeq }
    }
    if (isObject(value) && !hasOwn(value, 'ledgerSeq')) value = { ...value, ledgerSeq }
  }
  if (!isObject(value)) return { ok: false, error: 'invalid_ledger_record', record: null, ledgerSeq }
  if (ledgerSeq === UNAVAILABLE) ledgerSeq = numField(value, ['ledgerSeq', 'seq'])
  return { ok: true, record: value, ledgerSeq }
}

function readDeleteEvidence(input, options = {}) {
  const { deleteReceipts, ledgerRecords, limit = DEFAULT_LIMIT, ...redactOptions } = options
  const cap = positiveInt(limit, DEFAULT_LIMIT)
  const rawReceipts = []
  const ledgerOther = []
  let provided = false

  const collectReceipts = (value) => {
    if (Array.isArray(value)) {
      provided = true
      rawReceipts.push(...value)
    }
  }
  collectReceipts(deleteReceipts)
  if (isObject(input)) {
    collectReceipts(input.deleteReceipts)
    collectReceipts(input.tombstones)
    collectReceipts(input.delete_receipts)
  }

  const rawLedger = []
  if (Array.isArray(ledgerRecords)) rawLedger.push(...ledgerRecords)
  if (isObject(input) && Array.isArray(input.ledgerRecords)) rawLedger.push(...input.ledgerRecords)
  if (rawLedger.length > 0) provided = true
  for (const entry of rawLedger) {
    const parsed = parseLedgerEntry(entry)
    if (!parsed.ok) {
      ledgerOther.push({ status: UNAVAILABLE, reason: parsed.error })
      continue
    }
    const kind = typeof parsed.record.kind === 'string' ? parsed.record.kind : ''
    if (DELETE_LEDGER_KINDS.has(kind)) {
      rawReceipts.push({ ...parsed.record, ledgerSeq: parsed.ledgerSeq })
    } else {
      const redactedOther = redactInto(parsed.record, redactOptions)
      ledgerOther.push({ ...redactedOther.value, ledgerSeq: parsed.ledgerSeq, ledgerKind: kind || UNAVAILABLE })
    }
  }

  if (!provided) {
    return { status: UNAVAILABLE, source: 'not_provided', count: 0, items: [], error: 'delete receipts / ledger records not provided', ledgerOtherCount: 0 }
  }

  const truncated = rawReceipts.length > cap
  const rows = truncated ? rawReceipts.slice(0, cap) : rawReceipts
  const items = []
  for (const rawEntry of rows) {
    const parsed = parseLedgerEntry(rawEntry)
    if (!parsed.ok) {
      items.push({
        ledgerSeq: UNAVAILABLE,
        kind: UNAVAILABLE,
        at: UNAVAILABLE,
        reason: UNAVAILABLE,
        counts: UNAVAILABLE,
        removed: UNAVAILABLE,
        uncontrolled: UNAVAILABLE,
        db: UNAVAILABLE,
        record: UNAVAILABLE,
        parseError: parsed.error,
        redaction: emptyRedaction(),
      })
      continue
    }
    const redacted = redactInto(parsed.record, redactOptions)
    const value = redacted.value
    const seqValue = parsed.ledgerSeq !== UNAVAILABLE ? parsed.ledgerSeq : (value.ledgerSeq ?? value.seq ?? UNAVAILABLE)
    items.push({
      ledgerSeq: typeof seqValue === 'number' && Number.isFinite(seqValue) ? seqValue : UNAVAILABLE,
      kind: strField(value, ['kind'], { nullable: false }),
      at: numField(value, ['at', 'createdAt', 'created_at']),
      reason: strField(value, ['reason']),
      counts: hasOwn(value, 'counts') ? value.counts : UNAVAILABLE,
      removed: hasOwn(value, 'removed') ? value.removed : UNAVAILABLE,
      uncontrolled: hasOwn(value, 'uncontrolled') ? value.uncontrolled : UNAVAILABLE,
      db: hasOwn(value, 'db') ? value.db : UNAVAILABLE,
      record: value,
      redaction: redacted.meta,
    })
  }
  items.sort((a, b) => {
    const t = atKey(a.at) - atKey(b.at)
    if (t !== 0) return t
    return String(a.ledgerSeq).localeCompare(String(b.ledgerSeq))
  })
  return { status: 'available', source: 'provided.deleteReceipts', count: items.length, total: rawReceipts.length, truncated, items, error: null, ledgerOtherCount: ledgerOther.length }
}

/* ------------------------------------------------------------------ */
/* 由 audit 事件合成最小授权 / 表达记录（表不可用或未落表时）           */
/* ------------------------------------------------------------------ */

function synthesizeAuthorizationFromAudit(event, id) {
  const payload = isObject(event.payload) ? event.payload : {}
  return {
    id,
    action: strField(payload, ['action'], { nullable: false }),
    scope: UNAVAILABLE,
    targets: UNAVAILABLE,
    grantedBy: UNAVAILABLE,
    grantedAt: event.createdAt,
    grantorSessionRef: UNAVAILABLE,
    grantorEpoch: UNAVAILABLE,
    expiresAt: UNAVAILABLE,
    revokedAt: UNAVAILABLE,
    expressionRef: UNAVAILABLE,
    decisionCode: strField(payload, ['decisionCode', 'decision_code'], { nullable: false }),
    decisionNote: UNAVAILABLE,
    constraints: UNAVAILABLE,
    idempotencyKey: UNAVAILABLE,
    auditRef: event.id,
    recordStatus: 'partial',
    redaction: emptyRedaction(),
  }
}

function synthesizeExpressionFromAudit(event, id) {
  const payload = isObject(event.payload) ? event.payload : {}
  return {
    id,
    action: strField(payload, ['action'], { nullable: false }),
    subjectExpression: strField(payload, ['expression', 'subjectExpression', 'subject_expression'], { nullable: false }),
    scope: UNAVAILABLE,
    targets: UNAVAILABLE,
    promptRef: UNAVAILABLE,
    requestedAt: event.createdAt,
    requestedBy: UNAVAILABLE,
    reason: UNAVAILABLE,
    respondedAt: UNAVAILABLE,
    channel: UNAVAILABLE,
    expiresAt: UNAVAILABLE,
    revokedAt: UNAVAILABLE,
    rawResponseRef: UNAVAILABLE,
    auditRef: event.id,
    recordStatus: 'partial',
    redaction: emptyRedaction(),
  }
}

/* ------------------------------------------------------------------ */
/* 回放构建                                                            */
/* ------------------------------------------------------------------ */

function validAtReplay(authorization, now) {
  if (authorization.grantedAt === UNAVAILABLE) return UNAVAILABLE
  if (authorization.expiresAt === UNAVAILABLE || authorization.revokedAt === UNAVAILABLE) return UNAVAILABLE
  if (authorization.revokedAt !== null && authorization.revokedAt <= now) return 'revoked'
  if (authorization.expiresAt !== null && authorization.expiresAt <= now) return 'expired'
  return 'valid'
}

function deleteReceiptNodeId(receipt, index) {
  if (typeof receipt.ledgerSeq === 'number' && Number.isFinite(receipt.ledgerSeq)) return `delete:ledger:${receipt.ledgerSeq}`
  if (typeof receipt.id === 'string' && receipt.id.length > 0) return `delete:${receipt.id}`
  return `delete:receipt:${index}`
}

/** 统一节点 id：已有同名/同义前缀就不重复叠加（如 audit:xxx 保持 audit:xxx，auth:xxx → authorization:xxx）。 */
function artifactNodeId(kind, id) {
  const raw = id === undefined || id === null ? '' : String(id)
  if (raw.length === 0 || raw === UNAVAILABLE) return `${kind}:${UNAVAILABLE}`
  if (kind === 'authorization') {
    if (raw.startsWith('authorization:')) return raw
    if (raw.startsWith('auth:')) return `authorization:${raw.slice(5)}`
    return `authorization:${raw}`
  }
  if (raw.startsWith(`${kind}:`)) return raw
  return `${kind}:${raw}`
}

function compareAtThenId(a, b, atField, idField = 'id') {
  const t = atKey(a[atField]) - atKey(b[atField])
  return t !== 0 ? t : String(a[idField]).localeCompare(String(b[idField]))
}

/**
 * 从 audit_log/exportAudit + recall_traces 重建关键操作链，输出可回放、已脱敏的 JSON。
 *
 * @param {object|Array} input LifeStore 实例、纯数据对象（audit / recallTraces / corrections /
 *   authorizations / subjectExpressions / lifecycleTransitions / lifecycleState / candidates /
 *   episodes / deleteReceipts / tombstones / ledgerRecords），或 exportAudit 返回的行数组。
 *   undefined/null 不抛错：全部证据标 unavailable。
 * @param {object} [options] subjectId、now、limit、auditLimit、includeContentHashes、
 *   deleteReceipts、ledgerRecords、redactText、maxString、maxItems、maxDepth。
 */
export function buildReplay(input, options = {}) {
  const subjectId = typeof options.subjectId === 'string' && options.subjectId.length > 0 ? options.subjectId : 'default'
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const limit = positiveInt(options.limit, DEFAULT_LIMIT)
  const auditLimit = positiveInt(options.auditLimit, limit)
  const includeContentHashes = options.includeContentHashes === true
  const redactOptions = { redactText: options.redactText !== false }
  if (Number.isFinite(options.maxString)) redactOptions.maxString = options.maxString
  if (Number.isFinite(options.maxItems)) redactOptions.maxItems = options.maxItems
  if (Number.isFinite(options.maxDepth)) redactOptions.maxDepth = options.maxDepth

  const isInputArray = Array.isArray(input)
  const store = !isInputArray && isLifeStore(input) ? input : null
  const data = !store && isObject(input) ? input : {}
  const detailsSource = store ?? (isInputArray ? {} : data)

  const auditEvidence = readAuditEvents(isInputArray ? input : detailsSource, { subjectId, limit: auditLimit, ...redactOptions })
  const recallEvidence = readRecallTraces(isInputArray ? undefined : detailsSource, { limit, ...redactOptions })
  const correctionsEvidence = readCorrections(detailsSource, { subjectId, limit, includeContentHashes, ...redactOptions })
  const authorizationsEvidence = readAuthorizations(detailsSource, { subjectId, limit, ...redactOptions })
  const expressionsEvidence = readSubjectExpressions(detailsSource, { subjectId, limit, ...redactOptions })
  const transitionsEvidence = readLifecycleTransitions(detailsSource, { subjectId, limit, ...redactOptions })
  const lifecycleStateEvidence = readLifecycleState(detailsSource, subjectId, redactOptions)
  const deleteEvidence = readDeleteEvidence(input, { deleteReceipts: options.deleteReceipts, ledgerRecords: options.ledgerRecords, limit, ...redactOptions })
  const lcState = lifecycleStateEvidence.state
  const transitions = transitionsEvidence.items

  const referencedCandidateIds = uniqueSorted(recallEvidence.items.flatMap((trace) => [
    ...(Array.isArray(trace.candidateIds) ? trace.candidateIds : []),
    ...(Array.isArray(trace.selectedIds) ? trace.selectedIds : []),
    ...(Array.isArray(trace.injectedIds) ? trace.injectedIds : []),
  ]))
  const candidatesEvidence = readCandidatesByIds(detailsSource, referencedCandidateIds, { subjectId })
  const candidateMap = new Map(candidatesEvidence.items.map((candidate) => [candidate.id, candidate]))
  const sourceRefs = uniqueSorted(candidatesEvidence.items
    .map((candidate) => (typeof candidate.sourceRef === 'string' && candidate.sourceRef.length > 0 ? candidate.sourceRef : null))
    .filter(Boolean))
  const episodeIndex = readEpisodeIndex(detailsSource, sourceRefs, { subjectId })

  // 用 audit 事件补最小授权 / 表达记录（表里已有同 id 的以表为准）。
  const auditAuthorizations = []
  const auditExpressions = []
  for (const event of auditEvidence.items) {
    if (event.payloadStatus !== 'ok' || !isObject(event.payload)) continue
    if (event.event === 'owner_authorization_created') {
      const id = typeof event.payload.authorizationId === 'string' && event.payload.authorizationId.length > 0 ? event.payload.authorizationId : null
      if (id && !authorizationsEvidence.items.some((item) => item.id === id) && !auditAuthorizations.some((item) => item.id === id)) {
        auditAuthorizations.push(synthesizeAuthorizationFromAudit(event, id))
      }
    }
    if (event.event === 'subject_expression_recorded') {
      const id = typeof event.payload.expressionId === 'string' && event.payload.expressionId.length > 0 ? event.payload.expressionId : null
      if (id && !expressionsEvidence.items.some((item) => item.id === id) && !auditExpressions.some((item) => item.id === id)) {
        auditExpressions.push(synthesizeExpressionFromAudit(event, id))
      }
    }
  }
  const authorizations = [...authorizationsEvidence.items, ...auditAuthorizations].sort((a, b) => compareAtThenId(a, b, 'grantedAt'))
  const expressions = [...expressionsEvidence.items, ...auditExpressions].sort((a, b) => compareAtThenId(a, b, 'requestedAt'))
  const expressionMap = new Map(expressions.map((expression) => [expression.id, expression]))
  const knownAuthorizationIds = new Set(authorizations.map((authorization) => authorization.id))

  const links = []
  const pushLink = (from, to, relation, evidence) => {
    links.push({ from, to, relation, evidence })
  }
  const candidateItem = (id) => {
    const candidate = candidateMap.get(id)
    if (!candidate) {
      return {
        id,
        status: UNAVAILABLE,
        reason: candidatesEvidence.status === 'available' ? 'candidate_not_found_in_encoding_candidates' : 'encoding_candidates_unavailable',
        kind: UNAVAILABLE,
        sourceRef: UNAVAILABLE,
        candidateStatus: UNAVAILABLE,
        confidence: UNAVAILABLE,
        sourceStatus: UNAVAILABLE,
        content: UNAVAILABLE,
      }
    }
    let sourceStatus = UNAVAILABLE
    if (typeof candidate.sourceRef === 'string' && candidate.sourceRef.length > 0) {
      if (episodeIndex.status === 'available') {
        const entry = episodeIndex.map.get(candidate.sourceRef)
        sourceStatus = entry ? (entry.deleted ? 'deleted' : 'present') : 'missing'
      }
    }
    return {
      id,
      status: 'available',
      kind: candidate.kind,
      sourceRef: candidate.sourceRef,
      candidateStatus: candidate.candidateStatus,
      confidence: candidate.confidence,
      sourceStatus,
      content: UNAVAILABLE,
    }
  }

  /* --------------------------- recall 链 --------------------------- */
  const recallChains = []
  for (const [index, trace] of recallEvidence.items.entries()) {
    const traceNodeId = trace.id !== UNAVAILABLE ? artifactNodeId('recall', trace.id) : `recall:unavailable:${index}`
    const candidateOk = Array.isArray(trace.candidateIds)
    const selectedOk = Array.isArray(trace.selectedIds)
    const injectedOk = Array.isArray(trace.injectedIds)
    const gaps = []
    if (!isObject(trace.fieldStatus) || trace.fieldStatus.cue !== 'ok') gaps.push(`cue:${UNAVAILABLE}`)
    if (!candidateOk) gaps.push(`candidate_ids:${UNAVAILABLE}`)
    if (!selectedOk) gaps.push(`selected_ids:${UNAVAILABLE}`)
    if (!injectedOk) gaps.push(`injected_ids:${UNAVAILABLE}`)
    if (candidateOk && selectedOk) {
      for (const id of trace.selectedIds) if (!trace.candidateIds.includes(id)) gaps.push(`selected_not_in_candidates:${id}`)
    }
    if (candidateOk && injectedOk) {
      for (const id of trace.injectedIds) if (!trace.candidateIds.includes(id)) gaps.push(`injected_not_in_candidates:${id}`)
    }
    if (selectedOk && injectedOk) {
      for (const id of trace.injectedIds) if (!trace.selectedIds.includes(id)) gaps.push(`injected_not_selected:${id}`)
    }
    if (candidateOk) {
      if (candidatesEvidence.status !== 'available') gaps.push(`candidate_source:${UNAVAILABLE}`)
      for (const id of uniqueSorted(trace.candidateIds)) {
        if (!candidateMap.has(id)) gaps.push(`candidate_unresolved:${id}`)
      }
    }
    const ignored = candidateOk && selectedOk ? trace.candidateIds.filter((id) => !trace.selectedIds.includes(id)) : UNAVAILABLE
    const stages = [
      {
        stage: 'candidate',
        status: candidateOk ? 'available' : UNAVAILABLE,
        ids: candidateOk ? trace.candidateIds : UNAVAILABLE,
        items: candidateOk ? trace.candidateIds.map(candidateItem) : UNAVAILABLE,
        evidence: 'recall_traces.candidate_ids_json',
      },
      { stage: 'selected', status: selectedOk ? 'available' : UNAVAILABLE, ids: selectedOk ? trace.selectedIds : UNAVAILABLE, evidence: 'recall_traces.selected_ids_json' },
      { stage: 'injected', status: injectedOk ? 'available' : UNAVAILABLE, ids: injectedOk ? trace.injectedIds : UNAVAILABLE, evidence: 'recall_traces.injected_ids_json' },
      {
        stage: 'action',
        status: UNAVAILABLE,
        reason: 'recall_traces has no action/outcome or model-reference column; whether the model referenced or acted on injected memory is not attributable from this trace',
      },
    ]
    const anyStageOk = candidateOk || selectedOk || injectedOk
    const status = gaps.length === 0 && candidateOk && selectedOk && injectedOk ? 'complete' : (anyStageOk ? 'partial' : UNAVAILABLE)
    recallChains.push({
      chainId: traceNodeId,
      kind: 'recall',
      traceId: trace.id,
      subjectId: UNAVAILABLE,
      subjectScoped: false,
      sessionId: trace.sessionId,
      turnId: trace.turnId,
      at: trace.createdAt,
      cue: trace.cue,
      reason: trace.reason,
      budget: trace.budget,
      latencyMs: trace.latencyMs,
      status,
      stages,
      ignored,
      action: UNAVAILABLE,
      actionReason: 'no action/reference column in recall_traces',
      gaps: uniqueSorted(gaps),
    })
    if (candidateOk) {
      for (const id of uniqueSorted(trace.candidateIds)) {
        pushLink(traceNodeId, artifactNodeId('candidate', id), 'candidate_reference', 'recall_traces.candidate_ids_json')
      }
    }
  }

  /* ------------------------- correction 链 ------------------------- */
  const correctionGroups = new Map()
  const ensureCorrectionGroup = (key) => {
    if (!correctionGroups.has(key)) correctionGroups.set(key, { rows: [], audits: [] })
    return correctionGroups.get(key)
  }
  for (const row of correctionsEvidence.items) {
    ensureCorrectionGroup(typeof row.episodeId === 'string' && row.episodeId.length > 0 ? row.episodeId : UNAVAILABLE).rows.push(row)
  }
  for (const event of auditEvidence.items) {
    if (event.stage !== 'correction') continue
    const episodeId = event.payloadStatus === 'ok' && isObject(event.payload)
      && typeof event.payload.episodeId === 'string' && event.payload.episodeId.length > 0
      ? event.payload.episodeId
      : UNAVAILABLE
    ensureCorrectionGroup(episodeId).audits.push(event)
  }
  const correctionChains = []
  for (const episodeId of [...correctionGroups.keys()].sort()) {
    const group = correctionGroups.get(episodeId)
    const rows = [...group.rows].sort((a, b) => compareAtThenId(a, b, 'createdAt'))
    const audits = [...group.audits].sort((a, b) => compareAtThenId(a, b, 'createdAt'))
    const gaps = []
    if (episodeId === UNAVAILABLE) gaps.push(`episode_id:${UNAVAILABLE}`)
    if (rows.length === 0) gaps.push(`correction_record:${UNAVAILABLE}`)
    if (audits.length === 0) gaps.push(`audit_event:${UNAVAILABLE}`)
    const nodes = [
      ...rows.map((row) => ({
        nodeId: artifactNodeId('correction', row.id), type: 'correction', ref: artifactNodeId('correction', row.id), at: row.createdAt,
        reason: row.reason, correctedBy: row.correctedBy,
      })),
      ...audits.map((event) => ({
        nodeId: artifactNodeId('audit', event.id), type: 'audit', ref: artifactNodeId('audit', event.id), at: event.createdAt, event: event.event,
      })),
    ].sort((a, b) => {
      const t = atKey(a.at) - atKey(b.at)
      return t !== 0 ? t : String(a.nodeId).localeCompare(String(b.nodeId))
    })
    correctionChains.push({
      chainId: `correction:${episodeId === UNAVAILABLE ? UNAVAILABLE : episodeId}`,
      kind: 'correction',
      episodeId,
      status: gaps.length === 0 ? 'complete' : 'partial',
      content: {
        old: UNAVAILABLE,
        new: UNAVAILABLE,
        policy: 'raw_content_not_exported',
        hashes: includeContentHashes ? 'sha256_in_evidence' : 'not_exported',
      },
      nodes,
      gaps,
    })
    for (const row of rows) {
      for (const event of audits) {
        pushLink(artifactNodeId('audit', event.id), artifactNodeId('correction', row.id), 'same_episode', 'audit_log episode_correction.payload.episodeId = episode_corrections.episode_id')
      }
    }
  }

  /* ------------------------ authorization 链 ----------------------- */
  const sortedTransitions = [...transitions].sort((a, b) => compareAtThenId(a, b, 'at'))
  const authorizationChains = authorizations.map((authorization) => {
    const gaps = []
    const auditRecords = auditEvidence.items.filter((event) => event.event === 'owner_authorization_created'
      && event.payloadStatus === 'ok' && isObject(event.payload) && event.payload.authorizationId === authorization.id)
    const linkedTransitions = sortedTransitions.filter((transition) => transition.authorizationRef === authorization.id)
    const expression = authorization.expressionRef && authorization.expressionRef !== UNAVAILABLE
      ? expressionMap.get(authorization.expressionRef) ?? null
      : null
    if (authorization.recordStatus !== 'complete') gaps.push(`authorization_record:${UNAVAILABLE}`)
    if (auditRecords.length === 0) gaps.push(`audit_event:${UNAVAILABLE}`)
    if (authorization.expressionRef === UNAVAILABLE) {
      gaps.push(`expression_ref:${UNAVAILABLE}`)
    } else if (authorization.expressionRef !== null) {
      if (!expression) gaps.push(`expression_record:${UNAVAILABLE}`)
      if (expressionsEvidence.status !== 'available') gaps.push(`expression_source:${UNAVAILABLE}`)
    }
    let expressionField
    if (authorization.expressionRef === null) expressionField = null
    else if (expression) {
      expressionField = {
        id: expression.id,
        action: expression.action,
        subjectExpression: expression.subjectExpression,
        requestedAt: expression.requestedAt,
        respondedAt: expression.respondedAt,
        channel: expression.channel,
      }
    } else {
      expressionField = UNAVAILABLE
    }
    const nodes = [
      ...auditRecords.map((event) => ({ nodeId: artifactNodeId('audit', event.id), type: 'audit', ref: artifactNodeId('audit', event.id), at: event.createdAt, event: event.event })),
      ...linkedTransitions.map((transition) => ({
        nodeId: artifactNodeId('lifecycle', transition.id), type: 'lifecycle', ref: artifactNodeId('lifecycle', transition.id), at: transition.at,
        fromState: transition.fromState, toState: transition.toState, epoch: transition.epoch,
      })),
    ].sort((a, b) => {
      const t = atKey(a.at) - atKey(b.at)
      return t !== 0 ? t : String(a.nodeId).localeCompare(String(b.nodeId))
    })
    for (const event of auditRecords) {
      pushLink(artifactNodeId('audit', event.id), artifactNodeId('authorization', authorization.id), 'records', 'audit_log owner_authorization_created.payload.authorizationId')
    }
    if (authorization.expressionRef && expressionMap.has(authorization.expressionRef)) {
      pushLink(artifactNodeId('expression', authorization.expressionRef), artifactNodeId('authorization', authorization.id), 'referenced_by', 'owner_authorizations.expression_ref')
    }
    for (const transition of linkedTransitions) {
      pushLink(artifactNodeId('authorization', authorization.id), artifactNodeId('lifecycle', transition.id), 'authorizes', 'lifecycle_transitions.authorization_ref')
    }
    return {
      chainId: artifactNodeId('authorization', authorization.id),
      kind: 'authorization',
      authorizationId: authorization.id,
      action: authorization.action,
      decisionCode: authorization.decisionCode,
      grantedBy: authorization.grantedBy,
      grantedAt: authorization.grantedAt,
      expiresAt: authorization.expiresAt,
      revokedAt: authorization.revokedAt,
      validAtReplay: validAtReplay(authorization, now),
      validAtReplayBasis: 'stored expires_at/revoked_at vs replay now; does not re-validate scope/session/epoch',
      expressionRef: authorization.expressionRef,
      expression: expressionField,
      idempotencyKey: authorization.idempotencyKey,
      auditRef: authorization.auditRef,
      constraints: authorization.constraints,
      decisionNote: authorization.decisionNote,
      source: authorization.recordStatus === 'complete' ? 'owner_authorizations' : 'audit_log',
      nodes,
      lifecycleTransitions: linkedTransitions.map((transition) => transition.id),
      status: gaps.length === 0 ? 'complete' : 'partial',
      gaps: uniqueSorted(gaps),
    }
  })

  /* -------------------------- lifecycle 链 ------------------------- */
  const lifecycleGaps = []
  if (transitionsEvidence.status !== 'available') lifecycleGaps.push(`lifecycle_transitions:${UNAVAILABLE}`)
  else if (sortedTransitions.length === 0 && lcState) lifecycleGaps.push('lifecycle_transitions:empty')
  if (!lcState) lifecycleGaps.push(`lifecycle_state:${UNAVAILABLE}`)
  const lastTransition = sortedTransitions.length > 0 ? sortedTransitions[sortedTransitions.length - 1] : null
  if (lcState && lastTransition) {
    if (lcState.state !== lastTransition.toState) lifecycleGaps.push('current_state_mismatch_with_last_transition')
    if (lcState.epoch !== UNAVAILABLE && lastTransition.epoch !== UNAVAILABLE && lcState.epoch !== lastTransition.epoch) {
      lifecycleGaps.push('current_epoch_mismatch_with_last_transition')
    }
  }
  const unresolvedAuthorizationRefs = uniqueSorted(sortedTransitions
    .map((transition) => transition.authorizationRef)
    .filter((ref) => typeof ref === 'string' && ref.length > 0 && !knownAuthorizationIds.has(ref)))
  const lifecycleHasEvidence = Boolean(lcState) || sortedTransitions.length > 0
  const lifecycleChain = {
    chainId: `lifecycle:${subjectId}`,
    kind: 'lifecycle',
    subjectId,
    currentState: lcState ? {
      state: lcState.state,
      epoch: lcState.epoch,
      lastTransitionAt: lcState.lastTransitionAt,
      lastTransitionBy: lcState.lastTransitionBy,
      authorizationRef: lcState.authorizationRef,
      supersededBy: lcState.supersededBy,
      missingSegment: lcState.missingSegment,
      parentId: lcState.parentId,
      interruptionNotice: lcState.interruptionNotice,
    } : UNAVAILABLE,
    transitions: sortedTransitions.map((transition) => ({
      nodeId: artifactNodeId('lifecycle', transition.id),
      id: transition.id,
      fromState: transition.fromState,
      toState: transition.toState,
      epoch: transition.epoch,
      at: transition.at,
      by: transition.by,
      authorizationRef: transition.authorizationRef,
      reason: transition.reason,
    })),
    unresolvedAuthorizationRefs,
    status: !lifecycleHasEvidence ? UNAVAILABLE : (lifecycleGaps.length > 0 ? 'partial' : 'complete'),
    gaps: uniqueSorted(lifecycleGaps),
  }

  /* --------------------------- delete 链 --------------------------- */
  const receipts = deleteEvidence.items
  const lifecycleDeleted = lcState ? lcState.state === 'deleted' : false
  const deleteHasEvidence = receipts.length > 0 || lifecycleDeleted
  const deleteGaps = []
  if (receipts.length === 0) deleteGaps.push(`delete_receipt:${UNAVAILABLE}`)
  if (deleteHasEvidence) {
    if (!receipts.some((receipt) => Array.isArray(receipt.removed))) deleteGaps.push(`physical_cleanup:${UNAVAILABLE}`)
    if (!receipts.some((receipt) => Array.isArray(receipt.uncontrolled))) deleteGaps.push(`uncontrolled_copies:${UNAVAILABLE}`)
  }
  const deleteChain = {
    chainId: `delete:${subjectId}`,
    kind: 'delete',
    subjectId,
    lifecycleState: lcState ? lcState.state : UNAVAILABLE,
    status: !deleteHasEvidence ? UNAVAILABLE : (deleteGaps.length > 0 ? 'partial' : 'complete'),
    receipts: receipts.map((receipt, index) => ({
      nodeId: deleteReceiptNodeId(receipt, index),
      ledgerSeq: receipt.ledgerSeq,
      kind: receipt.kind,
      at: receipt.at,
      reason: receipt.reason,
      counts: receipt.counts,
      removed: receipt.removed,
      uncontrolled: receipt.uncontrolled,
      db: receipt.db,
    })),
    physicalCleanup: receipts.some((receipt) => Array.isArray(receipt.removed)) ? 'reported_in_receipt' : UNAVAILABLE,
    uncontrolledCopies: receipts.some((receipt) => Array.isArray(receipt.uncontrolled)) ? 'reported_in_receipt' : UNAVAILABLE,
    gaps: uniqueSorted(deleteGaps),
    note: 'deleteLocalData removes life.db and writes only the separate ledger/HWM; audit_log records no delete event. Pass deleteReceipts/tombstones/ledgerRecords explicitly to replay deletion evidence.',
  }

  const chains = [...recallChains, ...correctionChains, ...authorizationChains, lifecycleChain, deleteChain]

  /* --------------------------- 时间线 ------------------------------ */
  const timeline = [
    ...auditEvidence.items.map((event) => ({
      nodeId: artifactNodeId('audit', event.id), at: event.createdAt, kind: 'audit', stage: event.stage, event: event.event,
      status: event.payloadStatus === 'ok' ? 'available' : 'partial',
    })),
    ...recallChains.map((chain) => ({ nodeId: chain.chainId, at: chain.at, kind: 'recall', stage: 'recall', status: chain.status })),
    ...correctionsEvidence.items.map((row) => ({ nodeId: artifactNodeId('correction', row.id), at: row.createdAt, kind: 'correction', stage: 'correction', status: 'available' })),
    ...expressions.map((expression) => ({
      nodeId: artifactNodeId('expression', expression.id), at: expression.requestedAt, kind: 'expression', stage: 'expression',
      status: expression.recordStatus === 'complete' ? 'available' : 'partial',
    })),
    ...authorizations.map((authorization) => ({
      nodeId: artifactNodeId('authorization', authorization.id), at: authorization.grantedAt, kind: 'authorization', stage: 'authorization',
      status: authorization.recordStatus === 'complete' ? 'available' : 'partial',
    })),
    ...sortedTransitions.map((transition) => ({ nodeId: artifactNodeId('lifecycle', transition.id), at: transition.at, kind: 'lifecycle', stage: 'lifecycle', status: 'available' })),
    ...receipts.map((receipt, index) => ({ nodeId: deleteReceiptNodeId(receipt, index), at: receipt.at, kind: 'delete', stage: 'delete', status: 'available' })),
  ].sort((a, b) => {
    const t = atKey(a.at) - atKey(b.at)
    return t !== 0 ? t : String(a.nodeId).localeCompare(String(b.nodeId))
  })

  const linkSeen = new Set()
  const uniqueLinks = []
  for (const link of links) {
    const key = `${link.from}|${link.relation}|${link.to}`
    if (linkSeen.has(key)) continue
    linkSeen.add(key)
    uniqueLinks.push(link)
  }
  uniqueLinks.sort((a, b) => `${a.from}|${a.relation}|${a.to}`.localeCompare(`${b.from}|${b.relation}|${b.to}`))

  /* ------------------------- 统计与覆盖度 -------------------------- */
  const auditByStage = {}
  for (const event of auditEvidence.items) {
    const key = event.stage === UNAVAILABLE ? UNAVAILABLE : event.stage
    auditByStage[key] = (auditByStage[key] ?? 0) + 1
  }
  const unknownEventNames = uniqueSorted(auditEvidence.items.filter((event) => event.stage === UNAVAILABLE).map((event) => String(event.event)))

  const chainCounts = {
    recall: recallChains.length,
    correction: correctionChains.length,
    authorization: authorizationChains.length,
    lifecycle: 1,
    delete: 1,
  }
  const chainStatus = { complete: 0, partial: 0, unavailable: 0 }
  for (const chain of chains) chainStatus[chain.status] = (chainStatus[chain.status] ?? 0) + 1

  const recallMetric = {
    traces: recallEvidence.status === 'available' ? recallEvidence.items.length : UNAVAILABLE,
    candidatesObserved: UNAVAILABLE,
    selectedObserved: UNAVAILABLE,
    injectedObserved: UNAVAILABLE,
    ignoredObserved: UNAVAILABLE,
    tracesWithInjection: UNAVAILABLE,
    noHitTraces: UNAVAILABLE,
    parseErrors: UNAVAILABLE,
    avgLatencyMs: UNAVAILABLE,
    actionAttribution: UNAVAILABLE,
  }
  if (recallEvidence.status === 'available') {
    let candidates = 0
    let selected = 0
    let injected = 0
    let ignoredCount = 0
    let withInjection = 0
    let noHit = 0
    let parseErrors = 0
    let latencySum = 0
    let latencyCount = 0
    for (const trace of recallEvidence.items) {
      if (Array.isArray(trace.candidateIds)) candidates += trace.candidateIds.length
      if (Array.isArray(trace.selectedIds)) selected += trace.selectedIds.length
      if (Array.isArray(trace.injectedIds)) {
        injected += trace.injectedIds.length
        if (trace.injectedIds.length > 0) withInjection += 1
      }
      if (Array.isArray(trace.candidateIds) && Array.isArray(trace.selectedIds)) {
        ignoredCount += trace.candidateIds.filter((id) => !trace.selectedIds.includes(id)).length
      }
      if (trace.reason === 'no_hit' || (Array.isArray(trace.candidateIds) && trace.candidateIds.length === 0)) noHit += 1
      if (isObject(trace.fieldStatus) && ['candidateIds', 'selectedIds', 'injectedIds'].some((field) => trace.fieldStatus[field] !== 'ok')) parseErrors += 1
      if (typeof trace.latencyMs === 'number') {
        latencySum += trace.latencyMs
        latencyCount += 1
      }
    }
    recallMetric.candidatesObserved = candidates
    recallMetric.selectedObserved = selected
    recallMetric.injectedObserved = injected
    recallMetric.ignoredObserved = ignoredCount
    recallMetric.tracesWithInjection = withInjection
    recallMetric.noHitTraces = noHit
    recallMetric.parseErrors = parseErrors
    recallMetric.avgLatencyMs = latencyCount > 0 ? Math.round((latencySum / latencyCount) * 100) / 100 : UNAVAILABLE
  }

  const coverage = {
    audit: {
      status: auditEvidence.status, source: auditEvidence.source, count: auditEvidence.count, total: auditEvidence.total,
      truncated: auditEvidence.truncated, skipped: auditEvidence.skipped, error: auditEvidence.error, notes: auditEvidence.notes,
      byStage: auditEvidence.status === 'available' ? auditByStage : UNAVAILABLE,
    },
    recallTraces: {
      status: recallEvidence.status, source: recallEvidence.source, count: recallEvidence.count, total: recallEvidence.total,
      truncated: recallEvidence.truncated, skipped: recallEvidence.skipped, error: recallEvidence.error,
      subjectScoped: false,
      note: 'recall_traces has no subject_id column: traces are global and cannot be filtered by subject; the most recent `limit` rows are included',
    },
    candidates: {
      status: candidatesEvidence.status, source: candidatesEvidence.source, count: candidatesEvidence.count,
      requested: referencedCandidateIds.length, error: candidatesEvidence.error,
      note: 'only metadata of candidates referenced by recall traces is resolved; candidate content is never exported',
    },
    episodeSources: {
      status: episodeIndex.status, source: episodeIndex.source, count: episodeIndex.count, error: episodeIndex.error,
      note: 'existence/deleted flag of episodes referenced by candidate.source_ref',
    },
    corrections: {
      status: correctionsEvidence.status, source: correctionsEvidence.source, count: correctionsEvidence.count,
      total: correctionsEvidence.total, truncated: correctionsEvidence.truncated, error: correctionsEvidence.error,
      contentPolicy: 'raw_content_not_exported', contentHashes: includeContentHashes ? 'sha256' : 'not_exported',
    },
    authorizations: {
      status: authorizationsEvidence.status, source: authorizationsEvidence.source, count: authorizationsEvidence.count,
      total: authorizationsEvidence.total, truncated: authorizationsEvidence.truncated, error: authorizationsEvidence.error,
      mergedFromAudit: auditAuthorizations.length, totalAfterMerge: authorizations.length,
    },
    subjectExpressions: {
      status: expressionsEvidence.status, source: expressionsEvidence.source, count: expressionsEvidence.count,
      total: expressionsEvidence.total, truncated: expressionsEvidence.truncated, error: expressionsEvidence.error,
      mergedFromAudit: auditExpressions.length, totalAfterMerge: expressions.length,
    },
    lifecycleTransitions: {
      status: transitionsEvidence.status, source: transitionsEvidence.source, count: transitionsEvidence.count,
      total: transitionsEvidence.total, truncated: transitionsEvidence.truncated, error: transitionsEvidence.error,
    },
    lifecycleState: {
      status: lifecycleStateEvidence.status, source: lifecycleStateEvidence.source, present: lifecycleStateEvidence.present === true,
      error: lifecycleStateEvidence.error, note: 'write_authority (write-capability token) is intentionally not exported',
    },
    deleteReceipts: {
      status: deleteEvidence.status, source: deleteEvidence.source, count: deleteEvidence.count,
      total: deleteEvidence.total ?? UNAVAILABLE, truncated: deleteEvidence.truncated === true, error: deleteEvidence.error,
      ledgerOtherRecords: deleteEvidence.ledgerOtherCount ?? 0,
      note: 'deletion evidence comes only from explicit deleteReceipts/tombstones/ledgerRecords; audit_log has no delete event and deleteLocalData removes life.db',
    },
    auditIntegrity: {
      status: UNAVAILABLE,
      auditChainVerified: UNAVAILABLE,
      reason: 'audit_log rows have no prev_hash/signature columns; hash-chain / non-silent-rewrite verification is unavailable',
      digestOnly: true,
    },
  }

  const unavailableSources = []
  const sourceStatuses = {
    audit: auditEvidence, recallTraces: recallEvidence, corrections: correctionsEvidence,
    authorizations: authorizationsEvidence, subjectExpressions: expressionsEvidence,
    lifecycleTransitions: transitionsEvidence, lifecycleState: lifecycleStateEvidence,
    candidates: candidatesEvidence, episodeSources: episodeIndex, deleteReceipts: deleteEvidence,
  }
  for (const [name, entry] of Object.entries(sourceStatuses)) {
    if (entry && entry.status !== 'available') unavailableSources.push(name)
  }
  if (lifecycleStateEvidence.present !== true && !unavailableSources.includes('lifecycleState')) unavailableSources.push('lifecycleState')

  const summary = {
    auditEvents: auditEvidence.status === 'available' ? auditEvidence.items.length : UNAVAILABLE,
    recallTraces: recallEvidence.status === 'available' ? recallEvidence.items.length : UNAVAILABLE,
    chains: chainCounts,
    chainStatus,
    auditByStage: auditEvidence.status === 'available' ? auditByStage : UNAVAILABLE,
    unknownEventNames,
    unavailableSources,
  }

  const evidence = {
    audit: auditEvidence.items,
    recallTraces: recallEvidence.items,
    corrections: correctionsEvidence.items,
    authorizations,
    subjectExpressions: expressions,
    lifecycleTransitions: sortedTransitions,
    lifecycleState: lcState ?? UNAVAILABLE,
    candidates: candidatesEvidence.items,
    deleteReceipts: receipts,
  }
  const digest = createHash('sha256').update(canonicalJson(evidence)).digest('hex')

  const redactionTotals = aggregateRedaction([
    ...auditEvidence.items,
    ...recallEvidence.items,
    ...correctionsEvidence.items,
    ...authorizations,
    ...expressions,
    ...sortedTransitions,
    ...(lcState ? [lcState] : []),
    ...receipts,
  ])

  const metrics = {
    recall: recallMetric,
    audit: {
      events: auditEvidence.status === 'available' ? auditEvidence.items.length : UNAVAILABLE,
      byStage: auditEvidence.status === 'available' ? auditByStage : UNAVAILABLE,
      unknownEventNames,
    },
    errors: auditByStage.error ?? UNAVAILABLE,
    tokenUsage: UNAVAILABLE,
    cost: UNAVAILABLE,
    writeQueue: UNAVAILABLE,
    proactiveMessages: auditByStage.proactive ?? UNAVAILABLE,
    backupRestore: auditByStage.backup ?? UNAVAILABLE,
    note: 'only metrics derivable from audit_log/recall_traces are filled; the rest are unavailable rather than guessed',
  }

  const limitations = [
    'read-only reconstruction: no store write and no action is re-executed (reexecuted=false)',
    'audit_log has no prev_hash/signature; integrity.digest (sha256 over redacted evidence) detects post-export edits only and can be recomputed by a writer, so it is not proof of non-rewrite',
    'recall_traces has no subject_id: traces are global and included regardless of subjectId',
    'recall_traces has no action/model-reference column: candidate→injected→action attribution ends at injected; action is unavailable',
    'audit_log records no lifecycle or delete events: lifecycle comes from lifecycle_transitions/lifecycle_states; deletion only from explicit deleteReceipts/tombstones/ledgerRecords, and deleteLocalData removes life.db so a deleted db cannot be replayed',
    'validAtReplay only compares stored expires_at/revoked_at with replay now; it does not re-validate scope, session or epoch',
    'raw episode/diary/correction content is never exported; correction hashes are emitted only when includeContentHashes=true',
    'write_authority capability tokens are never exported; sensitive key names and inline credential patterns are redacted with [REDACTED]',
    'unknown audit event names are kept verbatim (redacted) and classified as unavailable; missing columns/sources become unavailable rather than inferred',
  ]

  return {
    format: REPLAY_FORMAT,
    formatVersion: REPLAY_FORMAT_VERSION,
    kind: 'audit-replay',
    generatedAt: now,
    generatedAtIso: new Date(now).toISOString(),
    subjectId,
    readOnly: true,
    reexecuted: false,
    replaySemantics: 'reconstruct-only; no action is re-executed and no store write is performed',
    evidence,
    evidenceCounts: {
      audit: auditEvidence.status === 'available' ? auditEvidence.items.length : UNAVAILABLE,
      recallTraces: recallEvidence.status === 'available' ? recallEvidence.items.length : UNAVAILABLE,
      corrections: correctionsEvidence.status === 'available' ? correctionsEvidence.items.length : UNAVAILABLE,
      authorizations: authorizations.length,
      subjectExpressions: expressions.length,
      lifecycleTransitions: transitionsEvidence.status === 'available' ? sortedTransitions.length : UNAVAILABLE,
      candidates: candidatesEvidence.count,
      deleteReceipts: receipts.length,
    },
    coverage,
    summary,
    metrics,
    chains,
    links: uniqueLinks,
    timeline,
    redaction: {
      marker: REDACTED,
      status: redactionTotals.count > 0 ? 'applied' : 'none-needed',
      count: redactionTotals.count,
      fields: redactionTotals.fields,
      kinds: redactionTotals.kinds,
      truncated: redactionTotals.truncated,
      policy: 'credential-like field names are replaced with [REDACTED]; inline secret patterns are replaced with [REDACTED:<kind>]; raw episode/diary/correction content is never exported',
      contentPolicy: {
        rawContent: 'not_exported',
        correctionHashes: includeContentHashes ? 'sha256' : 'not_exported',
      },
    },
    integrity: {
      digestAlgorithm: 'sha256',
      digest,
      digestScope: 'evidence (canonical JSON, sorted keys)',
      verifyWith: 'verifyReplayDigest(replay)',
      auditChainVerified: UNAVAILABLE,
      auditLogTamperEvidence: UNAVAILABLE,
      auditLogTamperEvidenceReason: 'audit_log rows have no prev_hash/signature; a writer can recompute this digest',
      externalAnchor: UNAVAILABLE,
    },
    limitations,
  }
}

/** 只要链与时间线（内部用 buildReplay，保证与完整回放一致）。 */
export function reconstructChains(source, options = {}) {
  const replay = buildReplay(source, options)
  return {
    format: replay.format,
    formatVersion: replay.formatVersion,
    generatedAt: replay.generatedAt,
    generatedAtIso: replay.generatedAtIso,
    subjectId: replay.subjectId,
    chains: replay.chains,
    links: replay.links,
    timeline: replay.timeline,
    summary: replay.summary,
    coverage: replay.coverage,
  }
}

/** 脱敏后的审计导出（可直接作为回放 JSON 的一段）。 */
export function exportRedactedAudit(source, options = {}) {
  const subjectId = typeof options.subjectId === 'string' && options.subjectId.length > 0 ? options.subjectId : 'default'
  const limit = positiveInt(options.limit, 1000)
  const evidence = readAuditEvents(source, { ...options, subjectId, limit })
  const totals = aggregateRedaction(evidence.items)
  return {
    format: 'fr13.redacted-audit',
    formatVersion: REPLAY_FORMAT_VERSION,
    generatedAt: Date.now(),
    subjectId,
    readOnly: true,
    source: evidence.source,
    status: evidence.status,
    count: evidence.count,
    total: evidence.total,
    truncated: evidence.truncated,
    skipped: evidence.skipped,
    error: evidence.error,
    events: evidence.items,
    redaction: {
      marker: REDACTED,
      status: totals.count > 0 ? 'applied' : 'none-needed',
      count: totals.count,
      fields: totals.fields,
      kinds: totals.kinds,
      truncated: totals.truncated,
    },
  }
}

/** 重算并比对 integrity.digest；只能检出与导出结果不一致的改动。 */
export function verifyReplayDigest(replay) {
  if (!isObject(replay) || !isObject(replay.integrity) || !isObject(replay.evidence)) {
    return { ok: false, recorded: UNAVAILABLE, computed: UNAVAILABLE, reason: 'invalid replay shape' }
  }
  const computed = createHash('sha256').update(canonicalJson(replay.evidence)).digest('hex')
  const recorded = typeof replay.integrity.digest === 'string' ? replay.integrity.digest : UNAVAILABLE
  return { ok: computed === recorded, recorded, computed }
}

export default {
  buildReplay,
  reconstructChains,
  exportRedactedAudit,
  verifyReplayDigest,
  readAuditEvents,
  readRecallTraces,
  normalizeAuditEvent,
  normalizeRecallTrace,
  redactAuditRow,
  classifyAuditEvent,
  redactValue,
  redact,
  isSensitiveKey,
  REPLAY_FORMAT,
  REPLAY_FORMAT_VERSION,
  UNAVAILABLE,
  REDACTED,
}
