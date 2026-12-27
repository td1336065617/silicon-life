/**
 * C-07/C-08 旧治理表双真相检测与迁移（P0）。
 *
 * 背景：LifeStore 的旧表 `owner_authorizations` / `subject_expressions` 保存在 life.db 里，
 * 会随快照/备份一起复制；独立 `GovernanceLedger` 才是 C-07/C-08 的唯一权威。旧授权由旧
 * ensure / attachGovernance 自动补全 expiry/session/epoch/scope，按新契约不可信。两者并存
 * 时会出现“双真相”，旧快照恢复还可能把已撤销/未绑定的旧授权带回 life.db。
 *
 * 本模块（只新增，不改 index.mjs / governance-ledger.mjs）：
 * 1. `detectLegacyGovernance`：只读检测 life.db 中旧表是否存在、行数、active/revoked/expired。
 * 2. `planLegacyGovernanceMigration` / `migrateLegacyGovernance`：
 *    - 默认 `mode='deprecate'`（最安全）：任何 active 旧行都不再被当作有效授权，向账本追加
 *      `revocation`（target_ref=旧行 id）并写只读废弃清单（sidecar JSON，含原行快照与哈希）；
 *      旧行本身不删除、不改写。已 revoked/expired 的旧行只补 revocation 或不动作。
 *    - 可选 `mode='migrate-valid'`：只有同时满足新 C-08 绑定（过期时间、grantor session、epoch、
 *      有界 scope/targets、合法 decisionCode）或 C-07 约束的 active 旧行，才按原 id 原样导出到账本；
 *      其余旧行一律降级为 deprecate+revocation。账本拒绝的行自动回退为废弃，不伪成功。
 *    - 幂等：已存在同 id 账本记录或已存在 targeting revocation 的行不会重复追加；重复运行不新增条目。
 *    - 回执：逐行 disposition、账本 seq/head 前后值、冲突列表、`lossless` 账目（每行都出现在回执与
 *      废弃清单里，不丢行报告）。
 * 3. `startupGovernanceCheck` / `assertStartupGovernanceIntegrity`：
 *    - 启动检测：存在旧行但未挂治理账本（LifeStore 会 fallback 到旧表）→ 直接判失败
 *      `GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN`；账本不健康 → 失败；active 旧行在账本中没有任何
 *      同 id 记录/revocation 覆盖 → 失败 `GOVERNANCE_LEGACY_UNMIGRATED`（双真相）。
 *    - 已由账本 revocation 覆盖但 life.db 行仍 active 的，默认只告警（授权判定走账本）；调用方
 *      可传 `requireLegacyRowsRevoked: true` 收紧为阻塞。
 * 4. `verifyRestoreGovernance`：恢复后校验。账本已 revocation/已迁移的旧行若在恢复后的库里
 *    仍是 active，即视为“旧授权复活” → `ok=false`；`applyRevocations: true` 时只在恢复出的
 *    life.db 旧表上把 revoked_at 补齐（账本只读），再复核；没有账本覆盖的 active 旧行单独列为
 *    `uncovered`，不会静默放行。
 *
 * 边界：不打开/改写治理账本库本身（只用传入的 GovernanceLedger 实例的公开方法）；不写
 * life.db 的普通表；不改动任何旧行内容（唯一例外是 `verifyRestoreGovernance` 的显式
 * `applyRevocations` 修复 revoked_at）。所有失败 fail-closed，错误带稳定 code。
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DECISION_CODES,
  SUBJECT_EXPRESSIONS,
} from './governance-ledger.mjs'

export const LEGACY_OWNER_TABLE = 'owner_authorizations'
export const LEGACY_EXPRESSION_TABLE = 'subject_expressions'
export const LEGACY_GOVERNANCE_TABLES = Object.freeze([LEGACY_OWNER_TABLE, LEGACY_EXPRESSION_TABLE])
export const LEGACY_MIGRATION_MODES = Object.freeze(['deprecate', 'migrate-valid'])
export const LEGACY_MANIFEST_VERSION = 1
export const LEGACY_MANIFEST_KIND = 'life-core/governance-legacy-deprecation'
export const LEGACY_MIGRATION_AUTHORITY = 'system:legacy-migration'

const MAX_LEGACY_ROWS = 20_000
const REF_PATTERN = /^[A-Za-z0-9_./:#=@+,-]+$/
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{8,}|(api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*\S|bearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i
// 与 governance-ledger.mjs 内部校验保持一致（该文件未导出这两个正则）。
const NON_OWNER_AUTHORITY = /\b(model|worker|system|assistant|llm|agent|bot|ai)\b/i
const NON_SUBJECT_CHANNEL = /\b(model|worker|assistant|llm|agent|bot|ai)\b/i
const RESPONSE_EXPRESSIONS = new Set(['expressed_yes', 'expressed_no', 'undecided', 'unreachable'])
const FIXED_TIME_ERROR_CODES = new Set([
  'GOVERNANCE_CLOSED',
  'GOVERNANCE_HWM_UNWRITABLE',
  'GOVERNANCE_HWM_WRITE_FAILED',
  'GOVERNANCE_CONCURRENT_WRITE',
])

export class LegacyGovernanceError extends Error {
  constructor(code, message = code, details = {}) {
    super(message)
    this.name = 'LegacyGovernanceError'
    this.code = code
    this.details = details
  }
}

function fail(code, message = code, details = {}) {
  throw new LegacyGovernanceError(code, message, details)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function rowHash(row) {
  return sha256Hex(canonical(row))
}

function unique(list) {
  return [...new Set(list)]
}

function capabilityOf(table) {
  return table === LEGACY_OWNER_TABLE ? 'owner_authorization' : 'subject_expression'
}

function rowIdFor(table, row) {
  const value = table === LEGACY_OWNER_TABLE ? row.authorization_id : row.id
  return typeof value === 'string' && value.length > 0 ? value : null
}

function lifecycleOf(row, now) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return 'revoked'
  if (row.expires_at !== null && row.expires_at !== undefined && Number.isSafeInteger(row.expires_at) && row.expires_at <= now) {
    return 'expired'
  }
  return 'active'
}

function isRef(value, { required = false, max = 200 } = {}) {
  if (value === null || value === undefined || value === '') return !required
  return typeof value === 'string' && value.length <= max && REF_PATTERN.test(value)
}

function isShortText(value, { max = 120 } = {}) {
  if (value === null || value === undefined || value === '') return true
  return typeof value === 'string' && value.length <= max && !/[\r\n]/.test(value) && !SECRET_PATTERN.test(value)
}

function isSafeJson(value, depth = 0) {
  if (depth > 6) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return value.length <= 200 && !/[\r\n]/.test(value) && !SECRET_PATTERN.test(value)
  if (Array.isArray(value)) return value.length <= 100 && value.every((item) => isSafeJson(item, depth + 1))
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    return keys.length <= 50 && keys.every((key) => key.length <= 64 && isSafeJson(value[key], depth + 1))
  }
  return false
}

function hasWildcard(value) {
  if (typeof value === 'string') {
    return ['*', 'all', 'any', 'global', 'unbounded', 'everything'].includes(value.trim().toLowerCase())
  }
  if (Array.isArray(value)) return value.some(hasWildcard)
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (['all', 'any', 'wildcard', 'unlimited', 'everything', 'unbounded'].includes(key.toLowerCase()) && item === true) return true
      if (hasWildcard(item)) return true
    }
  }
  return false
}

function meaningfulBinding(scope, targets) {
  if (Array.isArray(targets) && targets.length > 0) return true
  if (!isPlainObject(scope)) return false
  return Object.keys(scope).some((key) => {
    const value = scope[key]
    if (value === null || value === undefined || value === '') return false
    if (Array.isArray(value)) return value.length > 0
    if (isPlainObject(value)) return Object.keys(value).length > 0
    return true
  })
}

function parseObject(text) {
  if (text === null || text === undefined || text === '') return { ok: true, value: {} }
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? { ok: true, value: parsed } : { ok: false, value: null }
  } catch {
    return { ok: false, value: null }
  }
}

function parseArray(text) {
  if (text === null || text === undefined || text === '') return { ok: true, value: [] }
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? { ok: true, value: parsed } : { ok: false, value: null }
  } catch {
    return { ok: false, value: null }
  }
}

function assertNotGovernanceLedger(db) {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
  if (names.has('governance_entries') && !names.has('episodes')) {
    fail('LEGACY_SOURCE_IS_GOVERNANCE_LEDGER', 'refusing to treat the governance ledger as life.db')
  }
}

function openLifeDbSource({ lifeDbPath = null, db = null, readOnly = true } = {}) {
  if (db && typeof db.prepare === 'function') {
    assertNotGovernanceLedger(db)
    return { db, owned: false, path: lifeDbPath ?? null }
  }
  if (typeof lifeDbPath !== 'string' || lifeDbPath.length === 0) {
    fail('LEGACY_SOURCE_REQUIRED', 'lifeDbPath or db is required')
  }
  if (!existsSync(lifeDbPath)) fail('LEGACY_SOURCE_MISSING', lifeDbPath)
  const handle = new DatabaseSync(lifeDbPath, { readOnly })
  try {
    assertNotGovernanceLedger(handle)
  } catch (error) {
    try { handle.close() } catch {}
    throw error
  }
  return { db: handle, owned: true, path: lifeDbPath }
}

function readLegacyTables(db) {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
  const tables = {}
  let total = 0
  for (const table of LEGACY_GOVERNANCE_TABLES) {
    const present = names.has(table)
    let rows = []
    if (present) {
      rows = db.prepare(`SELECT * FROM ${table}`).all()
      if (rows.length > MAX_LEGACY_ROWS) fail('LEGACY_TABLE_TOO_LARGE', `${table} has ${rows.length} rows`)
      total += rows.length
    }
    tables[table] = { present, rows }
  }
  return { tables, total, present: tables[LEGACY_OWNER_TABLE].present || tables[LEGACY_EXPRESSION_TABLE].present }
}

/* -------------------------------------------------------------------------- */
/* Ledger coverage helpers (read-only via public GovernanceLedger methods)     */
/* -------------------------------------------------------------------------- */

function findRevocationEntry(ledger, capability, row, id) {
  if (!ledger) return null
  let targeted = []
  try {
    targeted = ledger.listEntries({ kind: 'revocation', targetRef: id, limit: 10 })
  } catch {
    targeted = []
  }
  if (targeted.length > 0) return targeted[0]
  if (row?.subject_id) {
    let entries = []
    try {
      entries = ledger.listEntries({ kind: 'revocation', subjectId: row.subject_id, limit: 1000 })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      let payload
      try { payload = JSON.parse(entry.payload_json) } catch { continue }
      // 只有“无 target_ref 的 capability 级撤回”才覆盖整个能力；带 target_ref 的撤回只对它指向的 id 生效。
      // （restore-package 合并时会保守地按 capability 撤销同主体旧行；这里做逐行精确判定。）
      if (payload?.capability !== capability) continue
      if (entry.target_ref === null || entry.target_ref === undefined || entry.target_ref === '') return entry
    }
  }
  return null
}

function ledgerStateFor(ledger, table, row, id, now) {
  const capability = capabilityOf(table)
  let sameId = null
  try {
    sameId = table === LEGACY_OWNER_TABLE ? ledger.getOwnerAuthorization(id) : ledger.getSubjectExpression(id)
  } catch {
    sameId = null
  }
  let sameIdLive = false
  if (sameId) {
    if (table === LEGACY_OWNER_TABLE) {
      sameIdLive = typeof ledger.isAuthorizationValid === 'function'
        ? ledger.isAuthorizationValid(id, { now })
        : (sameId.revoked_at === null && sameId.expires_at !== null && sameId.expires_at > now)
    } else {
      sameIdLive = typeof ledger.isSubjectExpressionValid === 'function'
        ? ledger.isSubjectExpressionValid(id, { now })
        : (sameId.revoked_at === null && (sameId.expires_at === null || sameId.expires_at === undefined || sameId.expires_at > now))
    }
  }
  const revocation = findRevocationEntry(ledger, capability, row, id)
  return {
    sameId: Boolean(sameId),
    sameIdLive,
    revocation,
    revocationSeq: revocation?.seq ?? null,
    revocationRecordedAt: Number.isSafeInteger(revocation?.recorded_at) ? revocation.recorded_at : null,
  }
}

function latestRevocationSeq(ledger, id) {
  try {
    const rows = ledger.listEntries({ kind: 'revocation', targetRef: id, limit: 1000 })
    return rows.length > 0 ? rows[rows.length - 1].seq : null
  } catch {
    return null
  }
}

function ledgerSnapshot(ledger) {
  try {
    const head = ledger.head()
    return { seq: head.seq, head: head.head }
  } catch {
    try { return { seq: ledger.seq(), head: null } } catch { return { seq: null, head: null } }
  }
}

/* -------------------------------------------------------------------------- */
/* Row analysis                                                               */
/* -------------------------------------------------------------------------- */

function baseIssues(table, row) {
  const issues = []
  const id = rowIdFor(table, row)
  if (id === null || !isRef(id, { required: true, max: 200 })) issues.push(`${prefixOf(table)}_ID_INVALID`)
  if (!isRef(row.subject_id, { required: true, max: 128 })) issues.push(`${prefixOf(table)}_SUBJECT_INVALID`)
  if (!isRef(row.action, { required: true, max: 64 })) issues.push(`${prefixOf(table)}_ACTION_INVALID`)
  return { issues, id }
}

function prefixOf(table) {
  return table === LEGACY_OWNER_TABLE ? 'LEGACY_AUTH' : 'LEGACY_EXPR'
}

function evaluateCommonBinding(table, row) {
  const prefix = prefixOf(table)
  const issues = []
  const scope = parseObject(row.scope_json)
  const targets = parseArray(row.targets_json)
  if (!scope.ok) issues.push(`${prefix}_SCOPE_INVALID`)
  if (!targets.ok) issues.push(`${prefix}_TARGETS_INVALID`)
  if (scope.ok && !isSafeJson(scope.value)) issues.push(`${prefix}_SCOPE_UNSAFE`)
  if (targets.ok) {
    if (targets.value.length > 100) issues.push(`${prefix}_TARGETS_TOO_LARGE`)
    if (targets.value.some((target) => typeof target !== 'string' || target.length === 0 || target.length > 200 || /[\r\n]/.test(target) || SECRET_PATTERN.test(target))) {
      issues.push(`${prefix}_TARGET_INVALID`)
    }
  }
  if ((scope.ok && hasWildcard(scope.value)) || (targets.ok && targets.value.some(hasWildcard))) {
    issues.push(`${prefix}_WILDCARD_BINDING`)
  }
  return { issues, scope: scope.ok ? scope.value : {}, targets: targets.ok ? targets.value : [] }
}

function evaluateAuthorizationRow(row, expressionContext) {
  const { issues, id } = baseIssues(LEGACY_OWNER_TABLE, row)
  const common = evaluateCommonBinding(LEGACY_OWNER_TABLE, row)
  issues.push(...common.issues)

  if (typeof row.granted_by !== 'string' || row.granted_by.length === 0 || NON_OWNER_AUTHORITY.test(row.granted_by) || !isRef(row.granted_by, { required: true, max: 128 })) {
    issues.push('LEGACY_AUTH_GRANTOR_INVALID')
  }
  if (!Number.isSafeInteger(row.granted_at) || row.granted_at < 0) issues.push('LEGACY_AUTH_GRANTED_AT_INVALID')
  if (!DECISION_CODES.includes(row.decision_code)) issues.push('LEGACY_AUTH_DECISION_CODE_INVALID')
  if (row.expires_at === null || row.expires_at === undefined) {
    issues.push('LEGACY_AUTH_MISSING_EXPIRY')
  } else if (!Number.isSafeInteger(row.expires_at) || !Number.isSafeInteger(row.granted_at) || row.expires_at <= row.granted_at) {
    issues.push('LEGACY_AUTH_EXPIRY_INVALID')
  }
  if (row.grantor_session_ref === null || row.grantor_session_ref === undefined || row.grantor_session_ref === '') {
    issues.push('LEGACY_AUTH_MISSING_SESSION')
  } else if (!isRef(row.grantor_session_ref, { max: 200 })) {
    issues.push('LEGACY_AUTH_SESSION_INVALID')
  }
  if (row.grantor_epoch === null || row.grantor_epoch === undefined) {
    issues.push('LEGACY_AUTH_MISSING_EPOCH')
  } else if (!Number.isSafeInteger(row.grantor_epoch) || row.grantor_epoch < 0) {
    issues.push('LEGACY_AUTH_EPOCH_INVALID')
  }
  const constraints = parseObject(row.constraints_json)
  if (!constraints.ok) issues.push('LEGACY_AUTH_CONSTRAINTS_INVALID')
  else {
    if (!isSafeJson(constraints.value)) issues.push('LEGACY_AUTH_CONSTRAINTS_UNSAFE')
    if (hasWildcard(constraints.value)) issues.push('LEGACY_AUTH_CONSTRAINTS_WILDCARD')
  }
  if (common.scope && common.targets && !meaningfulBinding(common.scope, common.targets)) {
    issues.push('LEGACY_AUTH_UNBOUNDED_SCOPE')
  }
  if (row.expression_ref !== null && row.expression_ref !== undefined && row.expression_ref !== '') {
    if (!isRef(row.expression_ref, { max: 200 })) {
      issues.push('LEGACY_AUTH_EXPRESSION_REF_INVALID')
    } else if (expressionContext) {
      const state = expressionContext.refState(row.expression_ref)
      if (state === 'missing') issues.push('LEGACY_AUTH_DANGLING_EXPRESSION')
      else if (state === 'legacy-not-migrated') issues.push('LEGACY_AUTH_EXPRESSION_UNAVAILABLE')
    }
  }
  if (row.idempotency_key !== null && row.idempotency_key !== undefined && row.idempotency_key !== '' && !isRef(row.idempotency_key, { max: 200 })) {
    issues.push('LEGACY_AUTH_IDEMPOTENCY_INVALID')
  }
  if (row.audit_ref !== null && row.audit_ref !== undefined && row.audit_ref !== '' && !isRef(row.audit_ref, { max: 200 })) {
    issues.push('LEGACY_AUTH_AUDIT_REF_INVALID')
  }
  if (!isShortText(row.decision_note, { max: 160 })) issues.push('LEGACY_AUTH_DECISION_NOTE_INVALID')
  return { id, issues, scope: common.scope, targets: common.targets, constraints: constraints.ok ? constraints.value : {} }
}

function evaluateExpressionRow(row) {
  const { issues, id } = baseIssues(LEGACY_EXPRESSION_TABLE, row)
  const common = evaluateCommonBinding(LEGACY_EXPRESSION_TABLE, row)
  issues.push(...common.issues)

  const isResponse = RESPONSE_EXPRESSIONS.has(row.subject_expression)
  if (!SUBJECT_EXPRESSIONS.includes(row.subject_expression)) issues.push('LEGACY_EXPR_INVALID_TYPE')
  if (!Number.isSafeInteger(row.requested_at) || row.requested_at < 0) issues.push('LEGACY_EXPR_REQUESTED_AT_INVALID')
  if (row.responded_at !== null && row.responded_at !== undefined) {
    if (!Number.isSafeInteger(row.responded_at) || row.responded_at < 0) issues.push('LEGACY_EXPR_RESPONDED_AT_INVALID')
    else if (Number.isSafeInteger(row.requested_at) && row.responded_at < row.requested_at) issues.push('LEGACY_EXPR_RESPONDED_BEFORE_REQUESTED')
  } else if (isResponse) {
    issues.push('LEGACY_EXPR_MISSING_RESPONSE')
  }
  const requestedBy = row.requested_by ?? 'owner'
  if (!isRef(requestedBy, { required: true, max: 128 })) {
    issues.push('LEGACY_EXPR_REQUESTER_INVALID')
  } else if (isResponse && NON_OWNER_AUTHORITY.test(requestedBy)) {
    issues.push('LEGACY_EXPR_REQUESTER_INVALID')
  } else if (!isResponse && NON_SUBJECT_CHANNEL.test(requestedBy)) {
    issues.push('LEGACY_EXPR_REQUESTER_INVALID')
  }
  const promptRef = row.prompt_ref ?? null
  if (isResponse) {
    if (!isRef(promptRef, { required: true, max: 200 })) issues.push('LEGACY_EXPR_MISSING_PROMPT')
  } else if (promptRef !== null && promptRef !== '') {
    issues.push('LEGACY_EXPR_UNEXPECTED_PROMPT')
  }
  if (isResponse) {
    if (!isRef(row.channel, { required: true, max: 200 })) issues.push('LEGACY_EXPR_MISSING_CHANNEL')
  } else if (row.channel !== null && row.channel !== undefined && row.channel !== '' && !isRef(row.channel, { max: 200 })) {
    issues.push('LEGACY_EXPR_CHANNEL_INVALID')
  }
  if (row.expires_at !== null && row.expires_at !== undefined) {
    if (!Number.isSafeInteger(row.expires_at) || !Number.isSafeInteger(row.requested_at) || row.expires_at <= row.requested_at) {
      issues.push('LEGACY_EXPR_EXPIRY_INVALID')
    }
  }
  if (row.raw_response_ref !== null && row.raw_response_ref !== undefined && row.raw_response_ref !== '' && !isRef(row.raw_response_ref, { max: 200 })) {
    issues.push('LEGACY_EXPR_RAW_REF_INVALID')
  }
  if (row.audit_ref !== null && row.audit_ref !== undefined && row.audit_ref !== '' && !isRef(row.audit_ref, { max: 200 })) {
    issues.push('LEGACY_EXPR_AUDIT_REF_INVALID')
  }
  if (!isShortText(row.reason, { max: 120 })) issues.push('LEGACY_EXPR_REASON_INVALID')
  return { id, issues, scope: common.scope, targets: common.targets }
}

function buildExpressionRecord(row) {
  return {
    id: row.id,
    subjectId: row.subject_id,
    action: row.action,
    scope: parseObject(row.scope_json).value ?? {},
    targets: parseArray(row.targets_json).value ?? [],
    promptRef: row.prompt_ref ?? null,
    requestedAt: row.requested_at,
    requestedBy: row.requested_by ?? 'owner',
    reason: row.reason ?? null,
    subjectExpression: row.subject_expression,
    rawResponseRef: row.raw_response_ref ?? null,
    respondedAt: row.responded_at ?? null,
    channel: row.channel ?? null,
    expiresAt: row.expires_at ?? null,
    auditRef: row.audit_ref ?? null,
  }
}

function buildAuthorizationRecord(row) {
  const constraints = parseObject(row.constraints_json)
  return {
    authorizationId: row.authorization_id,
    subjectId: row.subject_id,
    action: row.action,
    scope: parseObject(row.scope_json).value ?? {},
    targets: parseArray(row.targets_json).value ?? [],
    grantedBy: row.granted_by,
    grantedAt: row.granted_at,
    grantorSessionRef: row.grantor_session_ref,
    grantorEpoch: row.grantor_epoch,
    expiresAt: row.expires_at,
    expressionRef: row.expression_ref ?? null,
    decisionCode: row.decision_code,
    decisionNote: row.decision_note ?? null,
    constraints: constraints.ok ? constraints.value : {},
    idempotencyKey: row.idempotency_key ?? null,
    auditRef: row.audit_ref ?? null,
  }
}

/* -------------------------------------------------------------------------- */
/* detect                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 只读检测 life.db 旧治理表。不会写库（传 path 时以 readOnly 打开）。
 * @returns {{ok:boolean, present:boolean, totalRows:number, activeRows:number,
 *   tables:Record<string,{present:boolean,total:number,active:number,revoked:number,expired:number,missingId:number}>,
 *   rows?:Record<string,object[]>}}
 */
export function detectLegacyGovernance({ lifeDbPath = null, db = null, now = Date.now(), includeRows = true } = {}) {
  if (!Number.isSafeInteger(now)) fail('LEGACY_INVALID_NOW', 'now must be a safe integer')
  const source = openLifeDbSource({ lifeDbPath, db, readOnly: true })
  try {
    const { tables, total, present } = readLegacyTables(source.db)
    const summary = {}
    const rowsOut = {}
    let activeRows = 0
    for (const table of LEGACY_GOVERNANCE_TABLES) {
      const rows = tables[table].rows
      let active = 0
      let revoked = 0
      let expired = 0
      let missingId = 0
      for (const row of rows) {
        const lifecycle = lifecycleOf(row, now)
        if (lifecycle === 'active') active += 1
        else if (lifecycle === 'revoked') revoked += 1
        else expired += 1
        if (rowIdFor(table, row) === null) missingId += 1
      }
      summary[table] = { present: tables[table].present, total: rows.length, active, revoked, expired, missingId }
      activeRows += active
      if (includeRows) rowsOut[table] = rows.map((row) => ({ ...row }))
    }
    return {
      ok: true,
      kind: 'life-core/governance-legacy-detect',
      lifeDbPath: source.path,
      present,
      totalRows: total,
      activeRows,
      tables: summary,
      ...(includeRows ? { rows: rowsOut } : {}),
      checkedAt: now,
    }
  } finally {
    if (source.owned) { try { source.db.close() } catch {} }
  }
}

/* -------------------------------------------------------------------------- */
/* plan / migrate                                                             */
/* -------------------------------------------------------------------------- */

function makeExpressionContext(ledger, legacyExpressionIds, plannedMigratedIds) {
  const cache = new Map()
  return {
    refState(ref) {
      if (cache.has(ref)) return cache.get(ref)
      let inLedger = false
      try { inLedger = Boolean(ledger.getSubjectExpression(ref)) } catch { inLedger = false }
      let state
      if (inLedger) state = 'ledger'
      else if (plannedMigratedIds.has(ref)) state = 'ledger'
      else if (legacyExpressionIds.has(ref)) state = 'legacy-not-migrated'
      else state = 'missing'
      cache.set(ref, state)
      return state
    },
  }
}

function analyzeLegacy({ tables, ledger, mode, now }) {
  const items = []
  const legacyExpressionIds = new Set()
  for (const row of tables[LEGACY_EXPRESSION_TABLE].rows) {
    const id = rowIdFor(LEGACY_EXPRESSION_TABLE, row)
    if (id !== null) legacyExpressionIds.add(id)
  }

  // 先分析 subject_expressions（migrate-valid 时它们必须先于授权进入账本）。
  const expressionItems = []
  for (const row of tables[LEGACY_EXPRESSION_TABLE].rows) {
    const lifecycle = lifecycleOf(row, now)
    const evaluated = lifecycle === 'active' ? evaluateExpressionRow(row) : { id: rowIdFor(LEGACY_EXPRESSION_TABLE, row), issues: [], scope: {}, targets: [] }
    const id = evaluated.id
    const hash = rowHash(row)
    const item = {
      table: LEGACY_EXPRESSION_TABLE,
      id: id ?? `legacy:missing:${LEGACY_EXPRESSION_TABLE}:${hash.slice(0, 12)}`,
      missingId: id === null,
      row,
      rowHash: hash,
      lifecycle,
      issues: [...evaluated.issues],
      parsed: { scope: evaluated.scope, targets: evaluated.targets },
      migratable: lifecycle === 'active' && evaluated.issues.length === 0,
      ...(id === null ? {} : ledgerStateFor(ledger, LEGACY_EXPRESSION_TABLE, row, id, now)),
    }
    if (id === null) item.issues.push('LEGACY_EXPR_ID_INVALID')
    expressionItems.push(item)
  }

  const plannedMigratedExpressionIds = new Set(
    expressionItems
      .filter((item) => item.lifecycle === 'active' && item.migratable && !item.sameId && !item.revocation && mode === 'migrate-valid')
      .map((item) => item.id),
  )
  const expressionContext = makeExpressionContext(ledger, legacyExpressionIds, plannedMigratedExpressionIds)

  for (const item of expressionItems) {
    decideItem(item, { mode })
    items.push(item)
  }

  for (const row of tables[LEGACY_OWNER_TABLE].rows) {
    const lifecycle = lifecycleOf(row, now)
    const evaluated = lifecycle === 'active'
      ? evaluateAuthorizationRow(row, expressionContext)
      : { id: rowIdFor(LEGACY_OWNER_TABLE, row), issues: [], scope: {}, targets: {}, constraints: {} }
    const id = evaluated.id
    const hash = rowHash(row)
    const item = {
      table: LEGACY_OWNER_TABLE,
      id: id ?? `legacy:missing:${LEGACY_OWNER_TABLE}:${hash.slice(0, 12)}`,
      missingId: id === null,
      row,
      rowHash: hash,
      lifecycle,
      issues: [...evaluated.issues],
      parsed: {
        scope: evaluated.scope,
        targets: evaluated.targets,
        constraints: evaluated.constraints,
      },
      migratable: lifecycle === 'active' && evaluated.issues.length === 0,
      ...(id === null ? {} : ledgerStateFor(ledger, LEGACY_OWNER_TABLE, row, id, now)),
    }
    if (id === null) item.issues.push('LEGACY_AUTH_ID_INVALID')
    decideItem(item, { mode })
    items.push(item)
  }

  return items
}

function decideItem(item, { mode }) {
  if (item.missingId) {
    item.action = 'none'
    item.disposition = 'missing_id'
    return
  }
  if (item.sameIdLive) {
    item.action = 'none'
    item.disposition = 'already_in_ledger'
    return
  }
  if (item.revocationSeq !== null && item.revocationSeq !== undefined) {
    item.action = 'none'
    item.disposition = 'already_revoked'
    return
  }
  if (item.lifecycle === 'expired') {
    item.action = 'none'
    item.disposition = 'inactive_expired'
    return
  }
  if (item.lifecycle === 'revoked') {
    item.action = 'revoke'
    item.disposition = 'revoked'
    return
  }
  // 仍 active 且账本未覆盖：
  if (item.sameId) {
    // 账本有同 id 记录但已失效（过期/被撤回视图未命中）。不能再授予新效力，直接废弃。
    item.action = 'revoke'
    item.disposition = 'deprecated'
    item.issues.push('LEGACY_LEDGER_ENTRY_NOT_LIVE')
    return
  }
  if (mode === 'migrate-valid' && item.migratable) {
    item.action = 'migrate'
    item.disposition = 'migrated'
    return
  }
  item.action = 'revoke'
  item.disposition = 'deprecated'
}

function isFatalLedgerError(error, ledger) {
  if (!error) return false
  if (ledger?.failed === true) return true
  return FIXED_TIME_ERROR_CODES.has(error.code)
}

function appendDeprecationRevocation(ledger, item, now) {
  return ledger.appendRevocation({
    targetRef: item.id,
    capability: capabilityOf(item.table),
    subjectId: item.row.subject_id ?? null,
    action: item.row.action ?? null,
    scope: item.parsed?.scope ?? {},
    targets: item.parsed?.targets ?? [],
    authority: LEGACY_MIGRATION_AUTHORITY,
    reason: item.disposition === 'revoked' ? 'legacy_governance_revoked' : 'legacy_governance_deprecated',
    revokedAt: now,
    recipient: null,
  })
}

function applyItem({ ledger, item, now, conflicts }) {
  if (item.action === 'none') return
  if (item.action === 'revoke') {
    try {
      appendDeprecationRevocation(ledger, item, now)
      item.ledgerSeq = latestRevocationSeq(ledger, item.id)
      item.applied = true
    } catch (error) {
      if (isFatalLedgerError(error, ledger)) {
        fail('LEGACY_MIGRATION_LEDGER_FAILED', `ledger failed while revoking ${item.table}:${item.id}: ${error.message}`, { table: item.table, id: item.id, cause: error.code ?? null })
      }
      item.disposition = 'failed'
      item.applied = false
      item.issues.push(`REVOCATION_REJECTED:${error.code ?? error.message}`)
      conflicts.push({ code: 'LEGACY_REVOCATION_REJECTED', table: item.table, id: item.id, detail: error.code ?? error.message })
    }
    return
  }
  if (item.action === 'migrate') {
    try {
      let result
      if (item.table === LEGACY_EXPRESSION_TABLE) {
        result = ledger.createSubjectExpression(buildExpressionRecord(item.row))
      } else {
        const record = buildAuthorizationRecord(item.row)
        if (record.expressionRef && !ledger.getSubjectExpression(record.expressionRef)) {
          const error = new Error(`expression ${record.expressionRef} is not in the ledger`)
          error.code = 'LEGACY_AUTH_EXPRESSION_UNAVAILABLE'
          throw error
        }
        result = ledger.createOwnerAuthorization(record)
      }
      item.ledgerSeq = result.seq ?? null
      item.disposition = 'migrated'
      item.applied = true
      return
    } catch (error) {
      if (isFatalLedgerError(error, ledger)) {
        fail('LEGACY_MIGRATION_LEDGER_FAILED', `ledger failed while migrating ${item.table}:${item.id}: ${error.message}`, { table: item.table, id: item.id, cause: error.code ?? null })
      }
      // 账本拒绝（字段不被新契约接受、idempotency 重复等）→ 冲突报告 + 降级为废弃，不伪成功。
      item.issues.push(`MIGRATION_REJECTED:${error.code ?? error.message}`)
      conflicts.push({ code: 'LEGACY_MIGRATION_REJECTED', table: item.table, id: item.id, detail: error.code ?? error.message })
      item.fallbackFrom = 'migrate'
      item.fallback = true
      item.action = 'revoke'
      item.disposition = 'deprecated'
      try {
        appendDeprecationRevocation(ledger, item, now)
        item.ledgerSeq = latestRevocationSeq(ledger, item.id)
        item.applied = true
      } catch (fallbackError) {
        if (isFatalLedgerError(fallbackError, ledger)) {
          fail('LEGACY_MIGRATION_LEDGER_FAILED', `ledger failed during fallback for ${item.table}:${item.id}: ${fallbackError.message}`, { table: item.table, id: item.id })
        }
        item.disposition = 'failed'
        item.applied = false
        item.issues.push(`REVOCATION_REJECTED:${fallbackError.code ?? fallbackError.message}`)
        conflicts.push({ code: 'LEGACY_MIGRATION_FAILED', table: item.table, id: item.id, detail: fallbackError.code ?? fallbackError.message })
      }
    }
  }
}

function summarizeItems(items) {
  const totals = {
    rows: items.length,
    alreadyInLedger: 0,
    alreadyRevoked: 0,
    expired: 0,
    deprecated: 0,
    migrated: 0,
    revoked: 0,
    missingId: 0,
    failed: 0,
  }
  for (const item of items) {
    if (item.disposition === 'already_in_ledger') totals.alreadyInLedger += 1
    else if (item.disposition === 'already_revoked') totals.alreadyRevoked += 1
    else if (item.disposition === 'inactive_expired') totals.expired += 1
    else if (item.disposition === 'deprecated') totals.deprecated += 1
    else if (item.disposition === 'migrated') totals.migrated += 1
    else if (item.disposition === 'revoked') totals.revoked += 1
    else if (item.disposition === 'missing_id') totals.missingId += 1
    else if (item.disposition === 'failed') totals.failed += 1
  }
  return totals
}

function publicItem(item) {
  return {
    table: item.table,
    id: item.id,
    lifecycle: item.lifecycle,
    disposition: item.disposition,
    action: item.action,
    migratable: item.migratable,
    applied: item.applied === true,
    fallback: item.fallback === true,
    ledgerSeq: item.ledgerSeq ?? null,
    rowHash: item.rowHash,
    issues: unique(item.issues ?? []),
  }
}

function manifestRowFor(item, now) {
  const deprecated = ['deprecated', 'revoked'].includes(item.disposition)
  return {
    table: item.table,
    id: item.id,
    rowHash: item.rowHash,
    lifecycle: item.lifecycle,
    disposition: item.disposition,
    action: item.action,
    deprecated,
    migrated: item.disposition === 'migrated',
    ledgerSeq: item.ledgerSeq ?? null,
    issues: unique(item.issues ?? []),
    row: item.row,
    recordedAt: now,
  }
}

function writeManifestFile(manifestPath, manifest) {
  mkdirSync(dirname(manifestPath), { recursive: true })
  const text = JSON.stringify(manifest, null, 2)
  const tmp = `${manifestPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, manifestPath)
  return sha256Hex(text)
}

function defaultManifestPath(ledger) {
  const dbPath = ledger?.dbPath
  if (typeof dbPath === 'string' && dbPath.length > 0 && dbPath !== ':memory:') {
    return join(dirname(dbPath), 'governance-legacy.deprecation.json')
  }
  return null
}

function runMigration({
  lifeDbPath = null,
  db = null,
  ledger = null,
  mode = 'deprecate',
  now = Date.now(),
  apply = false,
  manifestPath = null,
  manifestWrite = true,
  overwriteManifest = false,
  includeRows = false,
} = {}) {
  if (!LEGACY_MIGRATION_MODES.includes(mode)) fail('LEGACY_INVALID_MODE', `mode must be one of ${LEGACY_MIGRATION_MODES.join(', ')}`)
  if (!Number.isSafeInteger(now)) fail('LEGACY_INVALID_NOW', 'now must be a safe integer')
  if (!ledger || typeof ledger.appendRevocation !== 'function' || typeof ledger.listEntries !== 'function') {
    fail('LEGACY_LEDGER_REQUIRED', 'a GovernanceLedger instance is required')
  }
  if (typeof ledger.verify === 'function') {
    const health = ledger.verify()
    if (!health?.ok) fail('LEGACY_LEDGER_UNHEALTHY', `governance ledger is not healthy: ${health?.error ?? 'unknown'}`, { health })
  }

  const source = openLifeDbSource({ lifeDbPath, db, readOnly: true })
  try {
    const { tables, total } = readLegacyTables(source.db)
    const items = analyzeLegacy({ tables, ledger, mode, now })
    const extraConflicts = []
    const ledgerBefore = ledgerSnapshot(ledger)

    // 先校验/加载既有清单，再写账本：损坏清单（未显式 overwrite）必须在任何追加前 fail-closed。
    let manifestTarget = null
    let manifestPrevious = null
    if (apply && manifestWrite) {
      manifestTarget = manifestPath ?? defaultManifestPath(ledger)
      if (!manifestTarget) fail('LEGACY_MANIFEST_PATH_REQUIRED', 'manifestPath is required when the ledger has no file path')
      manifestPrevious = new Map()
      if (existsSync(manifestTarget)) {
        const read = readLegacyDeprecationManifest(manifestTarget)
        if (!read.ok) {
          if (!overwriteManifest) {
            fail(read.code, read.error ? `${read.code}: ${read.error}` : read.code, { manifestPath: manifestTarget })
          }
        } else {
          for (const entry of read.manifest.rows) manifestPrevious.set(`${entry.table}\u0000${entry.id}`, entry)
        }
      }
    }

    if (apply) {
      for (const item of items) {
        if (item.action !== 'none') applyItem({ ledger, item, now, conflicts: extraConflicts })
      }
    }

    const ledgerAfter = apply ? ledgerSnapshot(ledger) : ledgerBefore
    const totals = summarizeItems(items)

    const conflicts = []
    const seen = new Set()
    for (const item of items) {
      if (item.lifecycle !== 'active' && item.issues.length === 0) continue
      for (const code of item.issues ?? []) {
        const key = `${item.table}\u0000${item.id}\u0000${code}`
        if (seen.has(key)) continue
        seen.add(key)
        conflicts.push({ code, table: item.table, id: item.id, detail: null })
      }
    }
    for (const conflict of extraConflicts) {
      const key = `${conflict.table}\u0000${conflict.id}\u0000${conflict.code}`
      if (seen.has(key)) continue
      seen.add(key)
      conflicts.push(conflict)
    }

    const unaccounted = items.filter((item) => !item.rowHash).map((item) => ({ table: item.table, id: item.id }))
    const lossless = {
      legacyRows: total,
      accountedRows: items.length,
      unaccounted,
      ok: unaccounted.length === 0 && items.length === total,
    }

    const receipt = {
      ok: totals.failed === 0 && lossless.ok,
      kind: 'life-core/governance-legacy-migration',
      version: 1,
      mode,
      dryRun: !apply,
      generatedAt: now,
      lifeDbPath: source.path,
      source: {
        present: tables[LEGACY_OWNER_TABLE].present || tables[LEGACY_EXPRESSION_TABLE].present,
        totalRows: total,
        tables: {
          [LEGACY_OWNER_TABLE]: tables[LEGACY_OWNER_TABLE].rows.length,
          [LEGACY_EXPRESSION_TABLE]: tables[LEGACY_EXPRESSION_TABLE].rows.length,
        },
      },
      ledger: {
        before: ledgerBefore,
        after: ledgerAfter,
        appendedEntries: items.filter((item) => item.applied === true).length,
      },
      totals,
      lossless,
      conflicts,
      rows: items.map((item) => (includeRows ? { ...publicItem(item), row: item.row } : publicItem(item))),
      manifest: null,
    }

    if (apply && manifestWrite) {
      const path = manifestTarget
      const previous = manifestPrevious
      for (const item of items) {
        const key = `${item.table}\u0000${item.id}`
        const prior = previous.get(key)
        if (prior && ['already_in_ledger', 'already_revoked', 'inactive_expired'].includes(item.disposition)) {
          // 幂等重跑：保留首次迁移/废弃记录（含 deprecated 标记），不要被 skip 状态覆盖。
          previous.set(key, { ...prior, lastSeenAt: now })
          continue
        }
        const next = manifestRowFor(item, now)
        if (prior?.firstSeenAt) next.firstSeenAt = prior.firstSeenAt
        else next.firstSeenAt = now
        previous.set(key, next)
      }
      const manifestRows = [...previous.values()].sort((a, b) => {
        const tableOrder = LEGACY_GOVERNANCE_TABLES.indexOf(a.table) - LEGACY_GOVERNANCE_TABLES.indexOf(b.table)
        return tableOrder !== 0 ? tableOrder : String(a.id).localeCompare(String(b.id))
      })
      const manifest = {
        version: LEGACY_MANIFEST_VERSION,
        kind: LEGACY_MANIFEST_KIND,
        generatedAt: now,
        updatedAt: now,
        lifeDbPath: source.path,
        mode,
        ledger: { seq: ledgerAfter.seq, head: ledgerAfter.head },
        totals: {
          rows: manifestRows.length,
          deprecated: manifestRows.filter((row) => row.deprecated === true).length,
          migrated: manifestRows.filter((row) => row.migrated === true).length,
        },
        rows: manifestRows,
      }
      const hash = writeManifestFile(path, manifest)
      receipt.manifest = { path, written: true, hash, rows: manifestRows.length }
    }

    return receipt
  } finally {
    if (source.owned) { try { source.db.close() } catch {} }
  }
}

/** 只读计划（dry-run）：不追加账本、不写清单；返回与迁移相同的回执结构（dryRun=true）。 */
export function planLegacyGovernanceMigration(options = {}) {
  return runMigration({ ...options, apply: false, manifestWrite: false })
}

/**
 * 执行迁移/导出。默认 `apply=false`（只计划）；显式 `apply:true` 才写账本与废弃清单。
 * 账本条目只追加、不修改；life.db 旧行不删除也不改内容。
 */
export function migrateLegacyGovernance(options = {}) {
  return runMigration(options)
}

/* -------------------------------------------------------------------------- */
/* deprecation manifest reader                                                */
/* -------------------------------------------------------------------------- */

export function readLegacyDeprecationManifest(manifestPath) {
  if (typeof manifestPath !== 'string' || manifestPath.length === 0) {
    return { ok: false, code: 'LEGACY_MANIFEST_PATH_REQUIRED', manifest: null }
  }
  if (!existsSync(manifestPath)) return { ok: false, code: 'LEGACY_MANIFEST_MISSING', manifest: null }
  let raw
  try {
    raw = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    return { ok: false, code: 'LEGACY_MANIFEST_UNREADABLE', manifest: null, error: error.message }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, code: 'LEGACY_MANIFEST_INVALID', manifest: null, error: 'not valid JSON' }
  }
  if (!isPlainObject(parsed) || parsed.version !== LEGACY_MANIFEST_VERSION || parsed.kind !== LEGACY_MANIFEST_KIND || !Array.isArray(parsed.rows)) {
    return { ok: false, code: 'LEGACY_MANIFEST_INVALID', manifest: null, error: 'invalid manifest shape' }
  }
  for (const row of parsed.rows) {
    if (!isPlainObject(row) || !LEGACY_GOVERNANCE_TABLES.includes(row.table) || typeof row.id !== 'string' || typeof row.rowHash !== 'string') {
      return { ok: false, code: 'LEGACY_MANIFEST_INVALID', manifest: null, error: 'invalid manifest row' }
    }
  }
  return { ok: true, manifest: parsed, hash: sha256Hex(raw) }
}

/* -------------------------------------------------------------------------- */
/* startup check                                                              */
/* -------------------------------------------------------------------------- */

function gatherLedgerState(ledger, tables, now) {
  const inactive = []
  const active = []
  for (const table of LEGACY_GOVERNANCE_TABLES) {
    for (const row of tables[table].rows) {
      const id = rowIdFor(table, row)
      const lifecycle = lifecycleOf(row, now)
      if (lifecycle !== 'active') {
        inactive.push({ table, id: id ?? null, lifecycle })
        continue
      }
      if (id === null) {
        active.push({ table, id: null, missingId: true, shadowed: false, coveredByRevocation: false, sameId: false })
        continue
      }
      const state = ledger ? ledgerStateFor(ledger, table, row, id, now) : null
      active.push({
        table,
        id,
        lifecycle,
        sameId: state?.sameId ?? false,
        sameIdLive: state?.sameIdLive ?? false,
        revocationSeq: state?.revocationSeq ?? null,
        revocationRecordedAt: state?.revocationRecordedAt ?? null,
        shadowed: state?.sameIdLive === true,
        coveredByRevocation: state?.revocationSeq !== null && state?.revocationSeq !== undefined,
      })
    }
  }
  return { active, inactive }
}

function manifestCoverageWarnings({ manifestPath, ledger, now }) {
  const warnings = []
  const mismatches = []
  let manifest = null
  if (!manifestPath) return { warnings, mismatches, manifest }
  const read = readLegacyDeprecationManifest(manifestPath)
  if (!read.ok) {
    warnings.push(read.code)
    return { warnings, mismatches, manifest }
  }
  manifest = { path: manifestPath, hash: read.hash, rows: read.manifest.rows.length }
  for (const row of read.manifest.rows) {
    if (!row.deprecated) continue
    const revocation = findRevocationEntry(ledger, capabilityOf(row.table), { subject_id: null }, row.id)
    if (!revocation) {
      mismatches.push({ table: row.table, id: row.id, code: 'LEGACY_MANIFEST_WITHOUT_LEDGER_REVOCATION' })
    }
  }
  if (mismatches.length > 0) warnings.push('LEGACY_MANIFEST_LEDGER_MISMATCH')
  return { warnings, mismatches, manifest }
}

/**
 * 启动检测：旧表存在且活跃时，必须有健康账本覆盖，且 LifeStore 必须已 attachGovernance。
 * 只读；返回报告，不抛异常（断言版见 `assertStartupGovernanceIntegrity`）。
 */
export function startupGovernanceCheck({
  store = null,
  lifeDbPath = null,
  db = null,
  ledger = null,
  manifestPath = null,
  now = Date.now(),
  requireLegacyRowsRevoked = false,
} = {}) {
  if (!Number.isSafeInteger(now)) fail('LEGACY_INVALID_NOW', 'now must be a safe integer')
  const gov = ledger ?? store?.governance ?? null
  const source = openLifeDbSource({
    lifeDbPath: lifeDbPath ?? (store?.path && store.path !== ':memory:' ? store.path : null),
    db: db ?? store?.db ?? null,
    readOnly: true,
  })
  try {
    const { tables, total, present } = readLegacyTables(source.db)
    const codes = []
    const warnings = []
    const base = {
      ok: false,
      kind: 'life-core/governance-legacy-startup',
      checkedAt: now,
      legacyPresent: present,
      totalRows: total,
      tables: {
        [LEGACY_OWNER_TABLE]: tables[LEGACY_OWNER_TABLE].rows.length,
        [LEGACY_EXPRESSION_TABLE]: tables[LEGACY_EXPRESSION_TABLE].rows.length,
      },
    }
    if (total === 0) {
      return {
        ...base,
        ok: true,
        blocked: false,
        codes: [],
        warnings: present ? ['LEGACY_TABLES_EMPTY'] : [],
        activeRows: 0,
        active: [],
        inactive: [],
        uncovered: [],
        shadowed: [],
        coveredByRevocation: [],
        ledger: gov ? { attached: true, verified: true } : { attached: false, verified: false },
        fallbackForbidden: false,
      }
    }

    if (store && !store.governance) codes.push('GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN')
    if (!gov) {
      codes.push('GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN')
      return {
        ...base,
        ok: false,
        blocked: true,
        codes: unique(codes),
        warnings: unique(warnings),
        activeRows: null,
        active: [],
        inactive: [],
        uncovered: [],
        shadowed: [],
        coveredByRevocation: [],
        ledger: { attached: false, verified: false },
        fallbackForbidden: true,
      }
    }

    let health = { ok: true, seq: null, head: null }
    if (typeof gov.verify === 'function') {
      health = gov.verify()
      if (!health?.ok) codes.push('GOVERNANCE_LEGACY_LEDGER_UNHEALTHY')
    } else {
      health = { ok: false, error: 'GOVERNANCE_VERIFY_UNAVAILABLE' }
      codes.push('GOVERNANCE_LEGACY_LEDGER_UNHEALTHY')
    }

    const { active, inactive } = gatherLedgerState(gov, tables, now)
    const uncovered = active.filter((entry) => !entry.shadowed && !entry.coveredByRevocation).map((entry) => ({
      table: entry.table,
      id: entry.id,
      reason: entry.missingId ? 'LEGACY_ROW_ID_MISSING' : entry.sameId ? 'LEDGER_SAME_ID_NOT_LIVE' : 'NOT_IN_LEDGER',
    }))
    const shadowed = active.filter((entry) => entry.shadowed).map((entry) => ({ table: entry.table, id: entry.id }))
    const coveredByRevocation = active.filter((entry) => !entry.shadowed && entry.coveredByRevocation).map((entry) => ({
      table: entry.table,
      id: entry.id,
      revocationSeq: entry.revocationSeq,
    }))

    if (uncovered.length > 0) codes.push('GOVERNANCE_LEGACY_UNMIGRATED')
    if (requireLegacyRowsRevoked && coveredByRevocation.length > 0) codes.push('GOVERNANCE_LEGACY_STALE_ACTIVE')
    if (coveredByRevocation.length > 0 && !requireLegacyRowsRevoked) warnings.push('LEGACY_ROW_COVERED_BY_LEDGER_REVOCATION')

    const manifest = manifestCoverageWarnings({ manifestPath, ledger: gov, now })
    warnings.push(...manifest.warnings)

    return {
      ...base,
      ok: codes.length === 0,
      blocked: codes.length > 0,
      codes: unique(codes),
      warnings: unique(warnings),
      activeRows: active.length,
      active,
      inactive,
      uncovered,
      shadowed,
      coveredByRevocation,
      manifest: manifest.manifest,
      manifestMismatches: manifest.mismatches,
      fallbackForbidden: codes.includes('GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN'),
      ledger: {
        attached: Boolean(store?.governance) || Boolean(ledger),
        verified: health?.ok === true,
        seq: health?.seq ?? null,
        head: health?.head ?? null,
        error: health?.error ?? null,
      },
    }
  } finally {
    if (source.owned) { try { source.db.close() } catch {} }
  }
}

/** 启动断言版：任何阻塞 code 都抛 LegacyGovernanceError（fail-closed，禁止旧表 fallback）。 */
export function assertStartupGovernanceIntegrity(options = {}) {
  const report = startupGovernanceCheck(options)
  if (!report.ok) {
    const code = report.codes[0] ?? 'GOVERNANCE_LEGACY_STARTUP_BLOCKED'
    throw new LegacyGovernanceError(code, `legacy governance startup check failed: ${report.codes.join(', ')}`, { report })
  }
  return report
}

/* -------------------------------------------------------------------------- */
/* restore verification                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 恢复后校验旧授权不复活：
 * - active 旧行被账本 revocation 覆盖但恢复库里 revoked_at 仍为空 → `revived`（ok=false）；
 *   `applyRevocations:true` 只补写恢复库旧表的 revoked_at，然后复核。
 * - active 旧行在账本中既无生效同 id 记录也无 revocation → `uncovered`（ok=false），不静默接受。
 * - 同 id 且账本记录仍生效（migrate-valid 显式迁移）→ `shadowed`，账本为权威（仍带 epoch 绑定）。
 */
export function verifyRestoreGovernance({
  store = null,
  lifeDbPath = null,
  db = null,
  ledger = null,
  now = Date.now(),
  applyRevocations = false,
  manifestPath = null,
} = {}) {
  if (!Number.isSafeInteger(now)) fail('LEGACY_INVALID_NOW', 'now must be a safe integer')
  const gov = ledger ?? store?.governance ?? null
  if (!gov) fail('LEGACY_LEDGER_REQUIRED', 'a GovernanceLedger instance or store.governance is required')
  if (typeof gov.verify === 'function') {
    const health = gov.verify()
    if (!health?.ok) fail('LEGACY_LEDGER_UNHEALTHY', `governance ledger is not healthy: ${health?.error ?? 'unknown'}`, { health })
  }
  if (applyRevocations && !store?.db && !db && (!lifeDbPath || !existsSync(lifeDbPath))) {
    fail('LEGACY_SOURCE_REQUIRED', 'applyRevocations requires a writable store/db path')
  }
  const source = openLifeDbSource({
    lifeDbPath: lifeDbPath ?? (store?.path && store.path !== ':memory:' ? store.path : null),
    db: db ?? store?.db ?? null,
    readOnly: !applyRevocations,
  })
  try {
    const analyze = () => {
      const { tables } = readLegacyTables(source.db)
      const { active, inactive } = gatherLedgerState(gov, tables, now)
      const revived = []
      const uncovered = []
      const shadowed = []
      for (const entry of active) {
        if (entry.shadowed) {
          shadowed.push({ table: entry.table, id: entry.id })
          continue
        }
        if (entry.coveredByRevocation) {
          revived.push({
            table: entry.table,
            id: entry.id,
            revocationSeq: entry.revocationSeq,
            revokedAt: entry.revocationRecordedAt,
            reason: 'LEDGER_REVOCATION_NOT_APPLIED',
          })
          continue
        }
        uncovered.push({
          table: entry.table,
          id: entry.id,
          reason: entry.missingId ? 'LEGACY_ROW_ID_MISSING' : entry.sameId ? 'LEDGER_SAME_ID_NOT_LIVE' : 'NOT_IN_LEDGER',
        })
      }
      return { revived, uncovered, shadowed, inactive }
    }

    let state = analyze()
    const repaired = []
    let applied = false
    if (applyRevocations && state.revived.length > 0) {
      applied = true
      const update = (table) => (table === LEGACY_OWNER_TABLE
        ? source.db.prepare('UPDATE owner_authorizations SET revoked_at = ? WHERE authorization_id = ? AND revoked_at IS NULL')
        : source.db.prepare('UPDATE subject_expressions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'))
      const applyUpdates = () => {
        for (const entry of state.revived) {
          const revocationAt = Number.isSafeInteger(entry.revokedAt) ? entry.revokedAt : now
          const changes = update(entry.table).run(revocationAt, entry.id).changes
          if (changes > 0) repaired.push({ table: entry.table, id: entry.id, revokedAt: revocationAt })
        }
      }
      if (typeof store?.transaction === 'function') store.transaction(applyUpdates)
      else applyUpdates()
      state = analyze()
    }

    const warnings = []
    const manifest = manifestCoverageWarnings({ manifestPath, ledger: gov, now })
    warnings.push(...manifest.warnings)
    const ledgerHead = ledgerSnapshot(gov)
    return {
      ok: state.revived.length === 0 && state.uncovered.length === 0,
      kind: 'life-core/governance-legacy-restore-verify',
      checkedAt: now,
      applied,
      repaired,
      revived: state.revived,
      uncovered: state.uncovered,
      shadowed: state.shadowed,
      inactive: state.inactive,
      manifest: manifest.manifest,
      manifestMismatches: manifest.mismatches,
      warnings: unique(warnings),
      ledger: ledgerHead,
    }
  } finally {
    if (source.owned) { try { source.db.close() } catch {} }
  }
}

export default {
  detectLegacyGovernance,
  planLegacyGovernanceMigration,
  migrateLegacyGovernance,
  readLegacyDeprecationManifest,
  startupGovernanceCheck,
  assertStartupGovernanceIntegrity,
  verifyRestoreGovernance,
}
