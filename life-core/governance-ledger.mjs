/**
 * C-07/C-08 独立治理账本（append-only）。
 *
 * 设计要点（P0 契约 C-04/C-07/C-08 + 实现文档 5.5）：
 * - 独立的 SQLite 文件（默认 `governance-ledger.db`）与独立高水位文件（默认 `<db>.hwm`）；
 *   绝不写入 life.db，也不会进入 life.db 的快照/备份载荷。
 * - `governance_entries` 只允许 INSERT（SQLite 触发器拒绝 UPDATE/DELETE），
 *   每条记录带 `seq`、`prev_hash`、`record_hash`，可选 HMAC `signature`。
 * - 高水位锚点保存最后确认的 `{seq, head}`；打开时完整验链并校验高水位：
 *   - 账本落后/等高水位但链头不符、高水位缺失/损坏/超前：一律 fail-closed；
 *   - 账本领先高水位：只有构造参数 `antiRollback: true`（宿主提供反回滚保证）且链验证通过时
 *     才允许自动补写；否则 fail-closed，不许把“账本领先”当正常。
 * - 对外提供与 LifeStore 同名的只读视图 `subject_expressions` / `owner_authorizations`，
 *   列名与现有 life.db 表一致（snake_case），便于现有查询与调用方迁移。
 * - C-07 主体表达记录永远不能作为授权（`subjectExpressionGrantsAuthorization()` 恒为 false）。
 *
 * 说明：普通 0600 文件本身不提供 anti-rollback 保证；`antiRollback` 必须由宿主
 * （硬件单调计数器 / TPM NV / 可信 secure store）提供，本模块不伪造该保证。
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname } from 'node:path'

export const GENESIS_HASH = '0'.repeat(64)

export const GOVERNANCE_KINDS = Object.freeze(['subject_expression', 'owner_authorization', 'revocation'])
export const SUBJECT_EXPRESSIONS = Object.freeze([
  'expressed_yes', 'expressed_no', 'undecided', 'unreachable', 'not_requested', 'skipped_by_owner',
])
export const DECISION_CODES = Object.freeze(['owner_exit', 'owner_request', 'safety', 'legal', 'other'])

/** 已向宿主确认过的表达仍不等于授权；保留导出以便测试/调用方断言。 */
export function subjectExpressionGrantsAuthorization() {
  return false
}

/** 建议写进 LifePackage 备份 manifest `excluded` 的固定项（不包含路径）。 */
export const GOVERNANCE_SNAPSHOT_EXCLUSIONS = Object.freeze([
  'governance-ledger.db',
  'governance-ledger.hwm',
  'governance-ledger',
  'C-07/C-08-governance-ledger',
])

/** 判断一个路径是否属于治理账本（不应进入快照/备份/clone）。 */
export function isGovernanceLedgerPath(filePath, { dbPath = null, hwmPath = null } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false
  if (dbPath) {
    if (filePath === dbPath) return true
    for (const suffix of ['-wal', '-shm', '-journal']) if (filePath === `${dbPath}${suffix}`) return true
  }
  if (hwmPath) {
    if (filePath === hwmPath) return true
    if (filePath.startsWith(`${hwmPath}.tmp-`) || filePath === `${hwmPath}.tmp`) return true
  }
  const base = basename(filePath).toLowerCase()
  if (base === 'governance-ledger.db' || base === 'governance-ledger.hwm') return true
  if (/(^|[._-])governance[-_.]?ledger([._-]|$)/.test(base)) return true
  return /\.(govledger|govhwm)$/.test(base)
}

/** 从待快照/备份路径列表中过滤掉治理账本相关文件。 */
export function excludeGovernanceFromSnapshot(paths, options = {}) {
  if (!Array.isArray(paths)) throw new TypeError('paths must be an array')
  return paths.filter((path) => !isGovernanceLedgerPath(path, options))
}

/** 供备份 manifest 组装 excluded 字段。 */
export function governanceBackupExclusions({ dbPath = null, hwmPath = null } = {}) {
  const list = [...GOVERNANCE_SNAPSHOT_EXCLUSIONS]
  if (dbPath) list.push(dbPath)
  if (hwmPath) list.push(hwmPath)
  return list
}

function govError(code, detail = '') {
  const error = new Error(detail ? `${code}: ${detail}` : code)
  error.code = code
  return error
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

function hashEntryBody(prevHash, body) {
  return createHash('sha256').update(`${prevHash}\n${canonical(body)}`).digest('hex')
}

function signRecordHash(signingKey, recordHash) {
  return createHmac('sha256', signingKey).update(`governance-entry:v1:${recordHash}`).digest('hex')
}

function signHwm(signingKey, seq, head) {
  return createHmac('sha256', signingKey).update(`governance-hwm:v1:${seq}:${head}`).digest('hex')
}

const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{8,}|(api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*\S|bearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i
const FORBIDDEN_RAW_FIELDS = [
  'rawResponse', 'rawText', 'responseText', 'response', 'content', 'text',
  'promptText', 'message', 'transcript', 'originalText', 'rawContent',
]
const NON_OWNER_AUTHORITY = /\b(model|worker|system|assistant|llm|agent|bot|ai)\b/i
const NON_SUBJECT_CHANNEL = /\b(model|worker|assistant|llm|agent|bot|ai)\b/i

function assertNoRawContent(record) {
  if (!isPlainObject(record)) throw govError('GOVERNANCE_INVALID_RECORD', 'record must be an object')
  for (const key of FORBIDDEN_RAW_FIELDS) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== '') {
      throw govError('GOVERNANCE_RAW_CONTENT_FORBIDDEN', `${key} is not allowed in governance ledger`)
    }
  }
}

function assertShortText(name, value, { max = 120, allowNewline = false, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw govError('GOVERNANCE_FIELD_REQUIRED', name)
    return null
  }
  if (typeof value !== 'string') throw govError('GOVERNANCE_INVALID_TEXT', `${name} must be a string`)
  if (value.length === 0) {
    if (required) throw govError('GOVERNANCE_FIELD_REQUIRED', name)
    return null
  }
  if (value.length > max) throw govError('GOVERNANCE_TEXT_TOO_LONG', `${name} exceeds ${max} chars`)
  if (!allowNewline && /[\r\n]/.test(value)) throw govError('GOVERNANCE_TEXT_MULTILINE', `${name} must be single-line`)
  if (SECRET_PATTERN.test(value)) throw govError('GOVERNANCE_SECRET_DETECTED', name)
  return value
}

function assertReference(name, value, { required = false, max = 200 } = {}) {
  const text = assertShortText(name, value, { max, required })
  if (text === null) return null
  if (!/^[A-Za-z0-9_./:#=@+,-]+$/.test(text)) {
    throw govError('GOVERNANCE_INVALID_REFERENCE', `${name} must be an id/hash reference`)
  }
  return text
}

function assertSafeInt(name, value, { required = false, min = 0 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw govError('GOVERNANCE_FIELD_REQUIRED', name)
    return null
  }
  if (!Number.isSafeInteger(value) || value < min) throw govError('GOVERNANCE_INVALID_INTEGER', name)
  return value
}

function assertBoundedJson(name, value, depth = 0) {
  if (depth > 6) throw govError('GOVERNANCE_JSON_TOO_DEEP', name)
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw govError('GOVERNANCE_INVALID_JSON', name)
    return
  }
  if (typeof value === 'string') {
    if (value.length > 200) throw govError('GOVERNANCE_TEXT_TOO_LONG', name)
    if (/[\r\n]/.test(value)) throw govError('GOVERNANCE_TEXT_MULTILINE', name)
    if (SECRET_PATTERN.test(value)) throw govError('GOVERNANCE_SECRET_DETECTED', name)
    return
  }
  if (Array.isArray(value)) {
    if (value.length > 100) throw govError('GOVERNANCE_JSON_TOO_LARGE', name)
    for (const item of value) assertBoundedJson(name, item, depth + 1)
    return
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    if (keys.length > 50) throw govError('GOVERNANCE_JSON_TOO_LARGE', name)
    for (const key of keys) {
      if (key.length > 64) throw govError('GOVERNANCE_INVALID_JSON', `${name} key too long`)
      assertBoundedJson(`${name}.${key}`, value[key], depth + 1)
    }
    return
  }
  throw govError('GOVERNANCE_INVALID_JSON', name)
}

function hasWildcard(value) {
  if (typeof value === 'string') {
    return ['*', 'all', 'any', 'global', 'unbounded', 'everything'].includes(value.trim().toLowerCase())
  }
  if (Array.isArray(value)) return value.some(hasWildcard)
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (['all', 'any', 'wildcard', 'unlimited', 'everything', 'unbounded'].includes(key.toLowerCase()) && item === true) {
        return true
      }
      if (hasWildcard(item)) return true
    }
  }
  return false
}

function normalizeScope(scope) {
  if (scope === undefined || scope === null) return {}
  if (!isPlainObject(scope)) throw govError('GOVERNANCE_INVALID_SCOPE', 'scope must be an object')
  assertBoundedJson('scope', scope)
  if (hasWildcard(scope)) throw govError('GOVERNANCE_WILDCARD_SCOPE', 'unbounded scope is forbidden')
  return JSON.parse(JSON.stringify(scope))
}

function normalizeTargets(targets) {
  if (targets === undefined || targets === null) return []
  if (!Array.isArray(targets)) throw govError('GOVERNANCE_INVALID_TARGETS', 'targets must be an array')
  if (targets.length > 100) throw govError('GOVERNANCE_JSON_TOO_LARGE', 'targets')
  const out = []
  for (const target of targets) {
    if (typeof target !== 'string' || target.length === 0 || target.length > 200) {
      throw govError('GOVERNANCE_INVALID_TARGETS', 'target must be a short non-empty string')
    }
    if (target.includes('\n') || SECRET_PATTERN.test(target)) throw govError('GOVERNANCE_INVALID_TARGETS', 'unsafe target')
    if (hasWildcard(target)) throw govError('GOVERNANCE_WILDCARD_SCOPE', 'wildcard target is forbidden')
    out.push(target)
  }
  return out
}

function normalizeConstraints(constraints) {
  if (constraints === undefined || constraints === null) return {}
  if (!isPlainObject(constraints)) throw govError('GOVERNANCE_INVALID_CONSTRAINTS', 'constraints must be an object')
  assertBoundedJson('constraints', constraints)
  if (hasWildcard(constraints)) throw govError('GOVERNANCE_WILDCARD_SCOPE', 'unbounded constraints are forbidden')
  return JSON.parse(JSON.stringify(constraints))
}

function hasMeaningfulBinding(scope, targets) {
  if (targets.length > 0) return true
  return Object.keys(scope).some((key) => {
    const value = scope[key]
    if (value === null || value === undefined || value === '') return false
    if (Array.isArray(value)) return value.length > 0
    if (isPlainObject(value)) return Object.keys(value).length > 0
    return true
  })
}

function matchesGrantedValue(grantedValue, requestedValue) {
  if (Array.isArray(grantedValue)) {
    if (Array.isArray(requestedValue)) {
      return requestedValue.every((item) => grantedValue.some((granted) => canonical(granted) === canonical(item)))
    }
    return grantedValue.some((granted) => canonical(granted) === canonical(requestedValue))
  }
  return canonical(grantedValue) === canonical(requestedValue)
}

function scopeCovers(granted, requested) {
  if (!isPlainObject(granted) || !isPlainObject(requested)) return false
  for (const [key, value] of Object.entries(requested)) {
    if (!Object.prototype.hasOwnProperty.call(granted, key)) return false
    if (!matchesGrantedValue(granted[key], value)) return false
  }
  return true
}

function targetsCover(granted, requested) {
  if (!Array.isArray(granted) || !Array.isArray(requested)) return false
  return requested.every((target) => granted.includes(target))
}

function bodyFromRow(row) {
  return {
    seq: row.seq,
    entry_id: row.entry_id,
    kind: row.kind,
    subject_id: row.subject_id,
    action: row.action,
    target_ref: row.target_ref,
    scope: JSON.parse(row.scope_json),
    targets: JSON.parse(row.targets_json),
    recorded_at: row.recorded_at,
    authority: row.authority,
    reason: row.reason,
    derived_from: row.derived_from,
    payload: JSON.parse(row.payload_json),
  }
}

function writeHighWaterFile(hwmPath, payload) {
  const tmp = `${hwmPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, JSON.stringify(payload))
  chmodSync(tmp, 0o600)
  const fd = openSync(tmp, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, hwmPath)
  try {
    const dir = openSync(dirname(hwmPath), 'r')
    try { fsyncSync(dir) } finally { closeSync(dir) }
  } catch {}
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS governance_entries (
  seq INTEGER PRIMARY KEY,
  entry_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('subject_expression', 'owner_authorization', 'revocation')),
  subject_id TEXT,
  action TEXT,
  target_ref TEXT,
  scope_json TEXT NOT NULL DEFAULT '{}',
  targets_json TEXT NOT NULL DEFAULT '[]',
  recorded_at INTEGER NOT NULL,
  authority TEXT,
  reason TEXT,
  derived_from TEXT,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  signature TEXT
);
CREATE INDEX IF NOT EXISTS idx_governance_entries_target ON governance_entries(target_ref, kind);
CREATE INDEX IF NOT EXISTS idx_governance_entries_kind ON governance_entries(kind, subject_id, action);
CREATE INDEX IF NOT EXISTS idx_governance_entries_time ON governance_entries(recorded_at);

CREATE TRIGGER IF NOT EXISTS governance_entries_no_update
BEFORE UPDATE ON governance_entries
BEGIN
  SELECT RAISE(ABORT, 'GOVERNANCE_APPEND_ONLY');
END;
CREATE TRIGGER IF NOT EXISTS governance_entries_no_delete
BEFORE DELETE ON governance_entries
BEGIN
  SELECT RAISE(ABORT, 'GOVERNANCE_APPEND_ONLY');
END;

CREATE VIEW IF NOT EXISTS owner_authorizations AS
SELECT
  e.entry_id AS authorization_id,
  e.subject_id AS subject_id,
  e.action AS action,
  e.scope_json AS scope_json,
  e.targets_json AS targets_json,
  json_extract(e.payload_json, '$.granted_by') AS granted_by,
  json_extract(e.payload_json, '$.granted_at') AS granted_at,
  json_extract(e.payload_json, '$.grantor_session_ref') AS grantor_session_ref,
  json_extract(e.payload_json, '$.grantor_epoch') AS grantor_epoch,
  json_extract(e.payload_json, '$.expires_at') AS expires_at,
  (SELECT MIN(r.recorded_at) FROM governance_entries r
    WHERE r.kind = 'revocation' AND r.target_ref = e.entry_id) AS revoked_at,
  json_extract(e.payload_json, '$.expression_ref') AS expression_ref,
  json_extract(e.payload_json, '$.decision_code') AS decision_code,
  json_extract(e.payload_json, '$.decision_note') AS decision_note,
  json_extract(e.payload_json, '$.constraints_json') AS constraints_json,
  json_extract(e.payload_json, '$.idempotency_key') AS idempotency_key,
  json_extract(e.payload_json, '$.audit_ref') AS audit_ref
FROM governance_entries e
WHERE e.kind = 'owner_authorization';

CREATE VIEW IF NOT EXISTS subject_expressions AS
SELECT
  e.entry_id AS id,
  e.subject_id AS subject_id,
  e.action AS action,
  e.scope_json AS scope_json,
  e.targets_json AS targets_json,
  json_extract(e.payload_json, '$.prompt_ref') AS prompt_ref,
  json_extract(e.payload_json, '$.requested_at') AS requested_at,
  json_extract(e.payload_json, '$.requested_by') AS requested_by,
  e.reason AS reason,
  json_extract(e.payload_json, '$.subject_expression') AS subject_expression,
  json_extract(e.payload_json, '$.raw_response_ref') AS raw_response_ref,
  json_extract(e.payload_json, '$.responded_at') AS responded_at,
  json_extract(e.payload_json, '$.channel') AS channel,
  json_extract(e.payload_json, '$.expires_at') AS expires_at,
  (SELECT MIN(r.recorded_at) FROM governance_entries r
    WHERE r.kind = 'revocation' AND r.target_ref = e.entry_id) AS revoked_at,
  json_extract(e.payload_json, '$.audit_ref') AS audit_ref
FROM governance_entries e
WHERE e.kind = 'subject_expression';
`

export class GovernanceLedger {
  constructor(dbPath, hwmPath = null, options = {}) {
    if (typeof dbPath !== 'string' || dbPath.length === 0) {
      throw govError('GOVERNANCE_DB_REQUIRED', 'dbPath is required')
    }
    this.options = options ?? {}
    this.dbPath = dbPath
    this.memory = dbPath === ':memory:'
    this.hwmPath = this.memory ? null : (hwmPath ?? `${dbPath}.hwm`)
    this.signingKey = this.options.signingKey ?? null
    this.antiRollback = this.options.antiRollback === true
    this.resolveSubjectState = typeof this.options.resolveSubjectState === 'function' ? this.options.resolveSubjectState : null
    this.now = typeof this.options.now === 'function' ? this.options.now : Date.now
    this.closed = false
    this.failed = false
    this.hwm = { seq: 0, head: GENESIS_HASH }

    if (!this.memory) mkdirSync(dirname(dbPath), { recursive: true })
    const dbExisted = !this.memory && existsSync(dbPath)
    this.db = new DatabaseSync(dbPath)
    try {
      // 在写入任何 schema/PRAGMA 之前确认这不是 life.db：绝不把治理账本混进主库快照。
      this.assertDedicatedDatabase()
      if (!this.memory) chmodSync(dbPath, 0o600)
      this.db.exec('PRAGMA journal_mode = DELETE')
      this.db.exec('PRAGMA synchronous = FULL')
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.db.exec(SCHEMA)

      this.checkOpenState({ dbExisted })
    } catch (error) {
      try { this.db.close() } catch {}
      this.closed = true
      throw error
    }
  }

  assertDedicatedDatabase() {
    const rows = this.db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')").all()
    for (const row of rows) {
      if (row.type === 'table' && (row.name === 'owner_authorizations' || row.name === 'subject_expressions' || row.name === 'episodes')) {
        throw govError('GOVERNANCE_DB_CONFLICT', 'governance ledger requires its own db file; refusing LifeStore/life.db')
      }
    }
  }

  checkOpenState({ dbExisted }) {
    const chain = this.checkChain()
    if (!chain.ok) throw govError('GOVERNANCE_CHAIN_INVALID', chain.error)
    if (this.memory) {
      this.hwm = { seq: chain.seq, head: chain.head }
      return
    }
    if (!existsSync(this.hwmPath)) {
      if (dbExisted) throw govError('GOVERNANCE_HWM_MISSING', this.hwmPath)
      this.writeHwm({ seq: chain.seq, head: chain.head })
      this.hwm = { seq: chain.seq, head: chain.head }
      return
    }
    const hwm = this.readHwm()
    if (hwm.seq === chain.seq) {
      if (hwm.head !== chain.head) {
        throw govError('GOVERNANCE_HWM_HEAD_MISMATCH', `hwm=${hwm.head},ledger=${chain.head}`)
      }
    } else if (hwm.seq > chain.seq) {
      throw govError('GOVERNANCE_HWM_AHEAD', `hwm=${hwm.seq},ledger=${chain.seq}`)
    } else {
      // 账本领先高水位：只有宿主提供反回滚锚点且整条链验证通过时才能补写。
      if (!this.antiRollback) throw govError('GOVERNANCE_HWM_BEHIND', `hwm=${hwm.seq},ledger=${chain.seq}`)
      const expectedHead = hwm.seq === 0 ? GENESIS_HASH : this.getEntry(hwm.seq)?.record_hash
      if (expectedHead !== hwm.head) throw govError('GOVERNANCE_HWM_FORK', `anchor=${hwm.seq}`)
      this.writeHwm({ seq: chain.seq, head: chain.head })
    }
    this.hwm = { seq: chain.seq, head: chain.head }
  }

  readHwm() {
    let raw
    try {
      raw = readFileSync(this.hwmPath, 'utf8')
    } catch (error) {
      throw govError('GOVERNANCE_HWM_INVALID', error.message)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw govError('GOVERNANCE_HWM_INVALID', 'not valid JSON')
    }
    if (!isPlainObject(parsed) || parsed.version !== 1) throw govError('GOVERNANCE_HWM_INVALID', 'version')
    if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 0) throw govError('GOVERNANCE_HWM_INVALID', 'seq')
    if (typeof parsed.head !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.head)) throw govError('GOVERNANCE_HWM_INVALID', 'head')
    if (this.signingKey) {
      const mac = signHwm(this.signingKey, parsed.seq, parsed.head)
      if (parsed.mac !== mac) throw govError('GOVERNANCE_HWM_INVALID', 'mac mismatch')
    }
    return { seq: parsed.seq, head: parsed.head }
  }

  writeHwm({ seq, head }) {
    if (this.memory) return
    const payload = { version: 1, seq, head, updated_at: this.now() }
    if (this.signingKey) payload.mac = signHwm(this.signingKey, seq, head)
    try {
      writeHighWaterFile(this.hwmPath, payload)
    } catch (error) {
      throw govError('GOVERNANCE_HWM_WRITE_FAILED', error.message)
    }
  }

  checkChain() {
    const rows = this.db.prepare('SELECT * FROM governance_entries ORDER BY seq').all()
    let expectedPrev = GENESIS_HASH
    let lastSeq = 0
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (row.seq !== index + 1) return { ok: false, seq: lastSeq, head: expectedPrev, error: `seq gap at ${row.seq}` }
      let body
      try {
        body = bodyFromRow(row)
      } catch {
        return { ok: false, seq: lastSeq, head: expectedPrev, error: `invalid json at ${row.seq}` }
      }
      if (row.prev_hash !== expectedPrev) {
        return { ok: false, seq: lastSeq, head: expectedPrev, error: `prev_hash mismatch at ${row.seq}` }
      }
      if (hashEntryBody(row.prev_hash, body) !== row.record_hash) {
        return { ok: false, seq: lastSeq, head: expectedPrev, error: `record_hash mismatch at ${row.seq}` }
      }
      if (this.signingKey) {
        if (!row.signature || row.signature !== signRecordHash(this.signingKey, row.record_hash)) {
          return { ok: false, seq: lastSeq, head: expectedPrev, error: `signature mismatch at ${row.seq}` }
        }
      }
      expectedPrev = row.record_hash
      lastSeq = row.seq
    }
    return { ok: true, seq: lastSeq, head: expectedPrev }
  }

  assertOpen() {
    if (this.closed) throw govError('GOVERNANCE_CLOSED')
    if (this.failed) throw govError('GOVERNANCE_HWM_UNWRITABLE', 'governance ledger stopped after HWM write failure')
  }

  getEntry(seq) {
    const row = this.db.prepare('SELECT * FROM governance_entries WHERE seq = ?').get(seq)
    return row ?? null
  }

  listEntries({ kind = null, subjectId = null, action = null, targetRef = null, afterSeq = 0, limit = 100 } = {}) {
    const clauses = ['seq > ?']
    const args = [afterSeq]
    if (kind !== null) { clauses.push('kind = ?'); args.push(kind) }
    if (subjectId !== null) { clauses.push('subject_id = ?'); args.push(subjectId) }
    if (action !== null) { clauses.push('action = ?'); args.push(action) }
    if (targetRef !== null) { clauses.push('target_ref = ?'); args.push(targetRef) }
    args.push(Math.max(1, Math.min(Number(limit) || 100, 1000)))
    return this.db.prepare(`SELECT * FROM governance_entries WHERE ${clauses.join(' AND ')} ORDER BY seq LIMIT ?`).all(...args)
  }

  seq() {
    return this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM governance_entries').get().seq
  }

  head() {
    const chain = this.checkChain()
    return { seq: chain.seq, head: chain.head, hwm: { ...this.hwm } }
  }

  /** 不抛异常的健康检查（启动自检/UI/测试用）。 */
  verify() {
    const chain = this.checkChain()
    if (!chain.ok) {
      return { ok: false, seq: chain.seq, head: chain.head, chainValid: false, hwmConsistent: false, error: chain.error }
    }
    if (this.memory) {
      return { ok: true, seq: chain.seq, head: chain.head, chainValid: true, hwmConsistent: true, error: null }
    }
    let hwm
    try {
      hwm = this.readHwm()
    } catch (error) {
      return { ok: false, seq: chain.seq, head: chain.head, chainValid: true, hwmConsistent: false, error: error.code ?? 'GOVERNANCE_HWM_INVALID' }
    }
    const hwmConsistent = hwm.seq === chain.seq && hwm.head === chain.head
    return {
      ok: hwmConsistent,
      seq: chain.seq,
      head: chain.head,
      chainValid: true,
      hwmConsistent,
      hwmSeq: hwm.seq,
      hwmHead: hwm.head,
      error: hwmConsistent ? null : (hwm.seq > chain.seq ? 'GOVERNANCE_HWM_AHEAD' : hwm.seq < chain.seq ? 'GOVERNANCE_HWM_BEHIND' : 'GOVERNANCE_HWM_HEAD_MISMATCH'),
    }
  }

  assertHealthy() {
    const status = this.verify()
    if (!status.ok) throw govError('GOVERNANCE_UNHEALTHY', status.error ?? 'unknown')
    return status
  }

  append({
    entryId, kind, subjectId = null, action = null, targetRef = null,
    scope = {}, targets = [], recordedAt = this.now(), authority = null, reason = null,
    derivedFrom = null, payload = {},
  }) {
    this.assertOpen()
    if (!entryId) throw govError('GOVERNANCE_ENTRY_ID_REQUIRED')
    if (!GOVERNANCE_KINDS.includes(kind)) throw govError('GOVERNANCE_INVALID_KIND', kind)
    const scopeJson = JSON.stringify(scope)
    const targetsJson = JSON.stringify(targets)
    const payloadJson = JSON.stringify(payload)

    let inserted
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const last = this.db.prepare('SELECT seq, record_hash FROM governance_entries ORDER BY seq DESC LIMIT 1').get()
      const prevSeq = last?.seq ?? 0
      if (prevSeq !== this.hwm.seq) {
        throw govError('GOVERNANCE_CONCURRENT_WRITE', `seq=${prevSeq},hwm=${this.hwm.seq}`)
      }
      const duplicate = this.db.prepare('SELECT seq FROM governance_entries WHERE entry_id = ?').get(entryId)
      if (duplicate) throw govError('GOVERNANCE_DUPLICATE_ENTRY', entryId)
      const nextSeq = prevSeq + 1
      const prevHash = last?.record_hash ?? GENESIS_HASH
      const body = {
        seq: nextSeq, entry_id: entryId, kind, subject_id: subjectId, action, target_ref: targetRef,
        scope, targets, recorded_at: recordedAt, authority, reason, derived_from: derivedFrom, payload,
      }
      const recordHash = hashEntryBody(prevHash, body)
      const signature = this.signingKey ? signRecordHash(this.signingKey, recordHash) : null
      this.db.prepare(`INSERT INTO governance_entries
        (seq, entry_id, kind, subject_id, action, target_ref, scope_json, targets_json, recorded_at,
         authority, reason, derived_from, payload_json, prev_hash, record_hash, signature)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        nextSeq, entryId, kind, subjectId, action, targetRef, scopeJson, targetsJson, recordedAt,
        authority, reason, derivedFrom, payloadJson, prevHash, recordHash, signature)
      this.db.exec('COMMIT')
      inserted = { seq: nextSeq, entryId, recordHash, prevHash, signature }
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw error
    }

    // P0 固定顺序：账本已提交并 fsync → 再更新独立高水位。
    try {
      this.writeHwm({ seq: inserted.seq, head: inserted.recordHash })
    } catch (error) {
      this.failed = true
      throw error
    }
    this.hwm = { seq: inserted.seq, head: inserted.recordHash }
    return inserted
  }

  // ---------------------------------------------------------------- C-07

  createSubjectExpression(record) {
    this.assertOpen()
    assertNoRawContent(record)
    const subjectId = assertReference('subjectId', record.subjectId, { required: true, max: 128 })
    const action = assertReference('action', record.action, { required: true, max: 64 })
    if (!SUBJECT_EXPRESSIONS.includes(record.subjectExpression)) {
      throw govError('GOVERNANCE_INVALID_EXPRESSION', String(record.subjectExpression))
    }
    const expression = record.subjectExpression
    const isResponse = ['expressed_yes', 'expressed_no', 'undecided', 'unreachable'].includes(expression)
    const requestedBy = assertReference('requestedBy', record.requestedBy ?? 'owner', { required: true, max: 128 })
    const authorityPattern = isResponse ? NON_OWNER_AUTHORITY : NON_SUBJECT_CHANNEL
    if (authorityPattern.test(requestedBy)) {
      throw govError('GOVERNANCE_SUBJECT_EXPRESSION_AUTHORITY', 'subject expression cannot be recorded by model/worker/system')
    }
    const promptRef = assertReference('promptRef', record.promptRef)
    if (isResponse && !promptRef) throw govError('GOVERNANCE_PROMPT_REF_REQUIRED', expression)
    if (!isResponse && promptRef) throw govError('GOVERNANCE_PROMPT_REF_NOT_ALLOWED', expression)

    const now = this.now()
    const requestedAt = assertSafeInt('requestedAt', record.requestedAt ?? now, { required: true }) ?? now
    const respondedAt = assertSafeInt('respondedAt', record.respondedAt ?? (isResponse ? now : null))
    if (isResponse && respondedAt === null) throw govError('GOVERNANCE_RESPONDED_AT_REQUIRED', expression)
    if (respondedAt !== null && respondedAt < requestedAt) throw govError('GOVERNANCE_RESPONDED_BEFORE_REQUESTED')
    const channel = assertReference('channel', record.channel ?? (isResponse ? 'owner' : null))
    if (isResponse && !channel) throw govError('GOVERNANCE_CHANNEL_REQUIRED', expression)
    const rawResponseRef = assertReference('rawResponseRef', record.rawResponseRef)
    const expiresAt = assertSafeInt('expiresAt', record.expiresAt)
    if (expiresAt !== null && expiresAt <= requestedAt) throw govError('GOVERNANCE_EXPIRY_INVALID', 'expiresAt must be after requestedAt')
    if (record.revokedAt !== undefined && record.revokedAt !== null) {
      throw govError('GOVERNANCE_REVOCATION_MUST_BE_EVENT', 'use revokeSubjectExpression()')
    }
    const auditRef = assertReference('auditRef', record.auditRef)
    const scope = normalizeScope(record.scope)
    const targets = normalizeTargets(record.targets)
    const reason = assertShortText('reason', record.reason, { max: 120 })
    const id = assertReference('id', record.id ?? `expression:${randomUUID()}`, { required: true, max: 200 })

    let subjectState = record.subjectState ?? (this.resolveSubjectState ? this.resolveSubjectState(subjectId) : null)
    subjectState = subjectState ?? null
    if (isResponse && subjectState !== null && subjectState !== 'active') {
      throw govError('GOVERNANCE_SUBJECT_NOT_ACTIVE', `state=${subjectState}`)
    }

    const payload = {
      id,
      prompt_ref: promptRef,
      requested_at: requestedAt,
      requested_by: requestedBy,
      subject_expression: expression,
      raw_response_ref: rawResponseRef,
      responded_at: respondedAt,
      channel,
      expires_at: expiresAt,
      audit_ref: auditRef,
      subject_state: subjectState,
    }
    const result = this.append({
      entryId: id, kind: 'subject_expression', subjectId, action,
      scope, targets, recordedAt: now, authority: requestedBy, reason, payload,
    })
    return { id, seq: result.seq, ledgerSeq: result.seq, recordHash: result.recordHash, expression }
  }

  /** LifeStore 旧方法名别名。 */
  recordSubjectExpression(record) {
    return this.createSubjectExpression(record)
  }

  getSubjectExpression(id) {
    const row = this.db.prepare('SELECT * FROM subject_expressions WHERE id = ?').get(id)
    return row ? { ...row } : null
  }

  listSubjectExpressions({ subjectId = null, action = null, limit = 200 } = {}) {
    const clauses = []
    const args = []
    if (subjectId !== null) { clauses.push('subject_id = ?'); args.push(subjectId) }
    if (action !== null) { clauses.push('action = ?'); args.push(action) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    args.push(Math.max(1, Math.min(Number(limit) || 200, 1000)))
    return this.db.prepare(`SELECT * FROM subject_expressions ${where} ORDER BY requested_at, id LIMIT ?`).all(...args).map((row) => ({ ...row }))
  }

  /** 记录仍有效（未撤销、未过期）。注意：这不代表它是“同意”，更不代表授权。 */
  isSubjectExpressionValid(id, { now = this.now() } = {}) {
    const row = this.getSubjectExpression(id)
    if (!row) return false
    if (row.revoked_at !== null) return false
    if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at <= now) return false
    return true
  }

  revokeSubjectExpression(id, { authority = 'owner', reason = 'owner_revoke', revokedAt = this.now(), recipient = null } = {}) {
    this.assertOpen()
    const row = this.getSubjectExpression(id)
    if (!row || row.revoked_at !== null) return false
    return this.appendRevocation({
      targetRef: id, capability: 'subject_expression', subjectId: row.subject_id, action: row.action,
      scope: JSON.parse(row.scope_json), targets: JSON.parse(row.targets_json),
      authority, reason, revokedAt, recipient,
    })
  }

  // ---------------------------------------------------------------- C-08

  createOwnerAuthorization(record) {
    this.assertOpen()
    assertNoRawContent(record)
    const subjectId = assertReference('subjectId', record.subjectId, { required: true, max: 128 })
    const action = assertReference('action', record.action, { required: true, max: 64 })
    const grantedBy = assertReference('grantedBy', record.grantedBy, { required: true, max: 128 })
    if (NON_OWNER_AUTHORITY.test(grantedBy)) {
      throw govError('GOVERNANCE_OWNER_ONLY', 'owner authorization must be granted by owner, not model/worker/system')
    }
    if (!DECISION_CODES.includes(record.decisionCode)) {
      throw govError('GOVERNANCE_INVALID_DECISION_CODE', String(record.decisionCode))
    }
    const decisionNote = assertShortText('decisionNote', record.decisionNote, { max: 160 })
    const now = this.now()
    const grantedAt = assertSafeInt('grantedAt', record.grantedAt ?? now, { required: true }) ?? now
    const expiresAt = assertSafeInt('expiresAt', record.expiresAt)
    if (expiresAt === null) throw govError('GOVERNANCE_EXPIRY_REQUIRED')
    if (expiresAt <= grantedAt) throw govError('GOVERNANCE_EXPIRY_INVALID', 'expiresAt must be after grantedAt')
    const grantorSessionRef = assertReference('grantorSessionRef', record.grantorSessionRef)
    if (grantorSessionRef === null) throw govError('GOVERNANCE_GRANTOR_SESSION_REQUIRED')
    const grantorEpoch = assertSafeInt('grantorEpoch', record.grantorEpoch)
    if (grantorEpoch === null) throw govError('GOVERNANCE_GRANTOR_EPOCH_REQUIRED')
    const expressionRef = assertReference('expressionRef', record.expressionRef)
    const idempotencyKey = assertReference('idempotencyKey', record.idempotencyKey)
    const auditRef = assertReference('auditRef', record.auditRef)
    const scope = normalizeScope(record.scope)
    const targets = normalizeTargets(record.targets)
    if (!hasMeaningfulBinding(scope, targets)) {
      throw govError('GOVERNANCE_SCOPE_REQUIRED', 'owner authorization requires a bounded scope or targets')
    }
    const constraints = normalizeConstraints(record.constraints)
    const authorizationId = assertReference('authorizationId', record.authorizationId, { required: false, max: 200 })
      ?? `auth:${randomUUID()}`

    if (expressionRef !== null) {
      const expression = this.getSubjectExpression(expressionRef)
      if (!expression) throw govError('GOVERNANCE_EXPRESSION_MISSING', expressionRef)
      if (expression.subject_id !== subjectId || expression.action !== action) {
        throw govError('GOVERNANCE_EXPRESSION_MISMATCH', 'expression subject/action must match authorization')
      }
    }
    if (idempotencyKey !== null) existingIdempotencyKey(this.db, idempotencyKey, authorizationId)

    const payload = {
      granted_by: grantedBy,
      granted_at: grantedAt,
      grantor_session_ref: grantorSessionRef,
      grantor_epoch: grantorEpoch,
      expires_at: expiresAt,
      expression_ref: expressionRef,
      decision_code: record.decisionCode,
      decision_note: decisionNote,
      constraints_json: JSON.stringify(constraints),
      idempotency_key: idempotencyKey,
      audit_ref: auditRef,
    }
    const result = this.append({
      entryId: authorizationId, kind: 'owner_authorization', subjectId, action,
      scope, targets, recordedAt: now, authority: grantedBy, reason: record.decisionCode, payload,
    })
    return {
      authorizationId,
      id: authorizationId,
      decisionCode: record.decisionCode,
      seq: result.seq,
      ledgerSeq: result.seq,
      recordHash: result.recordHash,
    }
  }

  /** LifeStore 旧方法名别名。 */
  recordOwnerAuthorization(record) {
    return this.createOwnerAuthorization(record)
  }

  getOwnerAuthorization(id) {
    const row = this.db.prepare('SELECT * FROM owner_authorizations WHERE authorization_id = ?').get(id)
    return row ? { ...row } : null
  }

  listOwnerAuthorizations({
    subjectId = null, action = null, expressionRef = null, decisionCode = null,
    includeRevoked = true, includeExpired = true, now = this.now(), limit = 200,
  } = {}) {
    const clauses = []
    const args = []
    if (subjectId !== null) { clauses.push('subject_id = ?'); args.push(subjectId) }
    if (action !== null) { clauses.push('action = ?'); args.push(action) }
    if (expressionRef !== null) { clauses.push('expression_ref = ?'); args.push(expressionRef) }
    if (decisionCode !== null) { clauses.push('decision_code = ?'); args.push(decisionCode) }
    if (!includeRevoked) clauses.push('revoked_at IS NULL')
    if (!includeExpired) { clauses.push('expires_at IS NOT NULL AND expires_at > ?'); args.push(now) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    args.push(Math.max(1, Math.min(Number(limit) || 200, 1000)))
    return this.db.prepare(`SELECT * FROM owner_authorizations ${where} ORDER BY granted_at DESC, authorization_id LIMIT ?`).all(...args).map((row) => ({ ...row }))
  }

  /** C-08 反向查询：引用某条 C-07 表达的授权。 */
  findAuthorizationsByExpression(expressionId) {
    return this.listOwnerAuthorizations({ expressionRef: expressionId })
  }

  /** C-08 → C-07 反查。 */
  getExpressionForAuthorization(authorizationId) {
    const authorization = this.getOwnerAuthorization(authorizationId)
    if (!authorization?.expression_ref) return null
    return this.getSubjectExpression(authorization.expression_ref)
  }

  isAuthorizationValid(id, {
    subjectId = null, action = null, scope = null, targets = null, now = this.now(),
    sessionRef = null, epoch = null, idempotencyKey = null, recipient = null,
    requireIdempotencyKey = false,
  } = {}) {
    const row = this.getOwnerAuthorization(id)
    if (!row) return false
    if (row.revoked_at !== null) return false
    if (row.expires_at === null || row.expires_at === undefined || row.expires_at <= now) return false
    if (subjectId !== null && row.subject_id !== subjectId) return false
    if (action !== null && row.action !== action) return false

    // 授权必须绑定发出时的 session/epoch；执行时传入当前值则重验，旧值拒绝。
    if (sessionRef !== null) {
      if (!row.grantor_session_ref || row.grantor_session_ref !== sessionRef) return false
    }
    if (epoch !== null) {
      if (row.grantor_epoch === null || row.grantor_epoch === undefined || row.grantor_epoch !== epoch) return false
    }

    let grantedScope
    let grantedTargets
    let constraints = {}
    try {
      grantedScope = JSON.parse(row.scope_json ?? '{}')
      grantedTargets = JSON.parse(row.targets_json ?? '[]')
      constraints = JSON.parse(row.constraints_json ?? '{}')
    } catch {
      return false
    }
    if (scope !== null) {
      if (!isPlainObject(scope)) return false
      if (hasWildcard(scope)) return false
      if (!scopeCovers(grantedScope, scope)) return false
    }
    if (targets !== null) {
      if (!Array.isArray(targets)) return false
      if (targets.some(hasWildcard)) return false
      if (targets.length > 0 && !targetsCover(grantedTargets, targets)) return false
    }
    const allowedRecipients = constraints.recipients ?? constraints.allowedRecipients
    if (Array.isArray(allowedRecipients)) {
      if (recipient === null || !allowedRecipients.includes(recipient)) return false
    }
    if (idempotencyKey !== null) {
      if (row.idempotency_key !== null && row.idempotency_key !== idempotencyKey) return false
    }
    if (requireIdempotencyKey) {
      if (!idempotencyKey || row.idempotency_key === null || row.idempotency_key !== idempotencyKey) return false
    }
    return true
  }

  /** 不满足时抛出 GOVERNANCE_AUTHORIZATION_INVALID；供执行链在副作用前调用。 */
  requireAuthorization(id, options = {}) {
    if (!this.isAuthorizationValid(id, options)) throw govError('GOVERNANCE_AUTHORIZATION_INVALID', String(id))
    return this.getOwnerAuthorization(id)
  }

  revokeOwnerAuthorization(id, { authority = 'owner', reason = 'owner_revoke', revokedAt = this.now(), recipient = null } = {}) {
    this.assertOpen()
    const row = this.getOwnerAuthorization(id)
    if (!row || row.revoked_at !== null) return false
    return this.appendRevocation({
      targetRef: id, capability: 'owner_authorization', subjectId: row.subject_id, action: row.action,
      scope: JSON.parse(row.scope_json), targets: JSON.parse(row.targets_json),
      authority, reason, revokedAt, recipient,
    })
  }

  appendRevocation({ targetRef, capability, subjectId, action, scope, targets, authority, reason, revokedAt, recipient }) {
    if (NON_OWNER_AUTHORITY.test(String(authority ?? 'owner')) && !/^system([:_-]|$)/i.test(String(authority))) {
      throw govError('GOVERNANCE_REVOKE_AUTHORITY', String(authority))
    }
    const shortReason = assertShortText('reason', reason, { max: 120 })
    const shortRecipient = assertReference('recipient', recipient)
    if (!Number.isSafeInteger(revokedAt)) throw govError('GOVERNANCE_INVALID_INTEGER', 'revokedAt')
    const entryId = `revocation:${randomUUID()}`
    JSON.parse(JSON.stringify({ scope, targets }))
    const payload = {
      capability,
      target_ref: targetRef,
      scope,
      targets,
      recipient: shortRecipient,
      revoked_at: revokedAt,
      revoked_by: authority ?? 'owner',
    }
    this.append({
      entryId, kind: 'revocation', subjectId, action, targetRef,
      scope, targets, recordedAt: revokedAt, authority: authority ?? 'owner', reason: shortReason, payload,
    })
    return true
  }

  close() {
    if (this.closed) return
    this.db.close()
    this.closed = true
  }
}

function existingIdempotencyKey(db, idempotencyKey, currentId) {
  const row = db.prepare(`SELECT entry_id FROM governance_entries
    WHERE kind = 'owner_authorization' AND json_extract(payload_json, '$.idempotency_key') = ? LIMIT 1`)
    .get(idempotencyKey)
  if (row && row.entry_id !== currentId) {
    throw govError('GOVERNANCE_IDEMPOTENCY_KEY_DUPLICATE', idempotencyKey)
  }
}

export default GovernanceLedger
