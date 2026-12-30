/**
 * GovernanceLedger → backup-hwm 哈希链导出（task-40）。
 *
 * 目标：把独立治理账本（C-07/C-08，`governance_entries`）的 append-only 记录导出为
 * `restore-package.mjs` / `cli.mjs restore-package` 需要的 `buildLedgerChain` 形状
 * （`seq` / `prev_hash` / `record_hash` / HMAC `signature`），并生成与导出链匹配的
 * backup-hwm HWM anchor（`--hwm` 参数）。这样 CLI 恢复不再直接吃 GovernanceLedger SQLite。
 *
 * 设计要点
 * - 只读打开**治理账本专用库**（只接受含 `governance_entries` 的独立库），绝不打开/读取
 *   `life.db`，也不创建任何文件；任何失败都在写盘前抛出（fail-closed）。打开前检查文件头：
 *   非 SQLite 或 WAL 模式库直接拒绝（治理账本由 GovernanceLedger 固定为 DELETE 模式；
 *   只读打开 WAL 库会在目录里生成 `-shm`/`-wal` 侧文件，故不尝试）。
 * - 两种哈希链不同，不能直接复用治理记录哈希：
 *     治理账本：`sha256(prev_hash + "\n" + canonical(body))`，HMAC 覆盖
 *       `governance-entry:v1:<record_hash>`；
 *     backup-hwm：`sha256(canonicalJson(entry 去掉 record_hash/signature))`，HMAC 覆盖
 *       `record_hash` 原始 hex。
 *   因此先按治理算法完整复核源链与源 HWM，再把记录映射成事件，交给
 *   `buildLedgerChain(events, { signingKey })` 重新建链，并用 `signAnchor` 生成
 *   `seq === entries.length`、`head_hash/head_signature` 与导出链头一致的 anchor。
 * - 与源 HWM 的对应关系是强制的：源 HWM 缺失/损坏/MAC 不符、源链损坏、`seq` 断层、
 *   源 HWM 与源链 seq/head 不一致、空账本，一律拒绝导出。源 HWM 的 `head` 是治理原生
 *   哈希，不会等于导出链头（算法不同），所以“对应”落在 `seq` 与已验证的源链头上：
 *   导出只覆盖已被独立 HWM 确认到的高水位；anchor 的 `seq` 即源 HWM 的 `seq`。
 * - 源治理账本可以不带 MAC（宿主当前生产构造即 `new GovernanceLedger(dbPath)` 无 key）。
 *   此时完整性边界是治理哈希链 + 导出链的 `signingKey`（新授权边界），导出结果会明确标记
 *   `source.integrity = 'hash-chain-only'`；一旦源记录带签名或 HWM 带 MAC，则必须提供
 *   `sourceSigningKey` 并全部复核，否则拒绝（`GOVERNANCE_SOURCE_UNVERIFIED` /
 *   `GOVERNANCE_HWM_MAC_MISMATCH` / `GOVERNANCE_SIGNATURE_INVALID` 等）。
 * - 事件映射：治理记录的结构字段 + `payload` 原样保留；恢复路径需要的字段提升到 entry
 *   顶层（`backup-hwm.extractTombstones` 只读顶层，不合并 `payload`）：
 *     owner_authorization：granted_by / granted_at / grantor_session_ref / grantor_epoch /
 *       expires_at / expression_ref / decision_code / decision_note / constraints_json /
 *       idempotency_key / audit_ref；
 *     revocation：capability / recipient / revoked_at / revoked_by / expires_at（以及
 *       target_ref / scope / targets，由结构字段给出）；
 *     subject_expression：id / prompt_ref / ... / subject_expression / expires_at 等。
 *   顶层结构字段最后写入，`payload` 里的同名键不能覆盖链结构（`seq`/`prev_hash`/
 *   `record_hash`/`signature` 只由 `buildLedgerChain` 生成）。
 * - 边界（重要）：
 *   1. GovernanceLedger 的 `GOVERNANCE_KINDS` 只有 `subject_expression` /
 *      `owner_authorization` / `revocation`，**没有 `tombstone`**。删除墓碑由独立的删除
 *      账本（`delete-inventory.mjs` / `ledger.mjs`）记录，不在本模块导出范围内；因此仅靠
 *      本导出，`check.tombstones` 为空、`blockedIds` 只来自撤销记录。需要墓碑过滤的恢复
 *      必须另行合并删除账本的 tombstone 事件（本模块不伪造墓碑，也不把“已表达同意”当授权）。
 *   2. `restore-package` 的 C-08 校验要求授权记录 `action` 为 `restore` 或 `active`、
 *      `grantor_epoch` 等于快照 epoch、且未过期；导出只如实映射，不修改这些语义。
 *   3. 导出产物不是删除/授权的授权来源，只是账本的可验证投影。
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { buildLedgerChain, signAnchor, verifyAnchorObject, verifyLedgerChain } from './backup-hwm.mjs'
import { GENESIS_HASH as GOVERNANCE_GENESIS_HASH, GOVERNANCE_KINDS } from './governance-ledger.mjs'

export const GOVERNANCE_CHAIN_EXPORT_VERSION = 1
export const GOVERNANCE_CHAIN_EXPORT_FORMAT = 'governance-chain-export/v1'

const HEX64 = /^[0-9a-f]{64}$/

/** life.db / LifeStore 的表名：治理账本导出遇到任一即拒绝，确保“不从 life.db 读治理”。 */
export const LIFE_DB_TABLES = Object.freeze([
  'affect_markers', 'audit_log', 'diary_entries', 'encoding_candidates', 'episode_corrections', 'episodes',
  'genesis_records', 'habit_patterns', 'identity_contracts', 'lifecycle_states',
  'lifecycle_transitions', 'open_decisions', 'owner_authorizations', 'process_queue', 'process_runs',
  'process_state', 'prospective_items', 'recall_traces', 'reflections', 'relationship_evidence',
  'relationships', 'sandbox_items', 'schema_migrations',
  'self_state_versions', 'source_envelopes', 'state_versions', 'subject_expressions',
  'subjects', 'wake_events', 'wake_queue',
  // v1.0 (NFR-19): context, documents, graph tables also live in life.db.
  'context_tags', 'context_vocab', 'groups', 'item_groups', 'recall_guards',
  'documents', 'document_versions', 'documents_fts', 'document_proposals',
  'entities', 'entity_aliases', 'relations', 'relation_evidence',
  'graph_extraction_candidates', 'graph_extraction_runs',
  'initiatives',
  'identity_proposals',
  'people',
  'mood_states',
  'relationship_events',
  'episode_gists',
  'session_memory_modes',
  'people_interaction_states',
])

const GOVERNANCE_COLUMNS = Object.freeze([
  'seq', 'entry_id', 'kind', 'subject_id', 'action', 'target_ref', 'scope_json', 'targets_json',
  'recorded_at', 'authority', 'reason', 'derived_from', 'payload_json', 'prev_hash',
  'record_hash', 'signature',
])

/**
 * 允许提升到 entry 顶层的 payload 字段（按 kind）。其余 payload 字段只保留在 `payload`
 * 嵌套对象里；顶层结构字段（entry_id/kind/subject_id/action/target_ref/scope/targets/
 * recorded_at/authority/reason/derived_from/payload）始终由行本身给出，最后写入。
 */
const PAYLOAD_TOP_LEVEL = Object.freeze({
  owner_authorization: Object.freeze([
    'granted_by', 'granted_at', 'grantor_session_ref', 'grantor_epoch', 'expires_at',
    'expression_ref', 'decision_code', 'decision_note', 'constraints_json', 'idempotency_key',
    'audit_ref',
  ]),
  revocation: Object.freeze([
    'capability', 'recipient', 'revoked_at', 'revoked_by', 'expires_at',
  ]),
  subject_expression: Object.freeze([
    'id', 'prompt_ref', 'requested_at', 'requested_by', 'subject_expression',
    'raw_response_ref', 'responded_at', 'channel', 'expires_at', 'audit_ref', 'subject_state',
  ]),
})

export class GovernanceChainExportError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'GovernanceChainExportError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details = {}) {
  throw new GovernanceChainExportError(code, message, details)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeKey(key, name, minimum) {
  if (!Buffer.isBuffer(key) && typeof key !== 'string') fail('INVALID_KEY', `${name} must be a Buffer or string`)
  const buffer = Buffer.isBuffer(key) ? key : Buffer.from(key, 'utf8')
  if (buffer.length < minimum) fail('INVALID_KEY', `${name} must be at least ${minimum} bytes`)
  return buffer
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hmacHex(data, key) {
  return createHmac('sha256', key).update(data).digest('hex')
}

function timingSafeEqualHex(expectedHex, actualHex) {
  if (typeof actualHex !== 'string' || !/^[0-9a-f]+$/i.test(actualHex)) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(actualHex, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

/* -------------------------------------------------------------------------- */
/* 治理原生链算法（与 governance-ledger.mjs 保持一致；只读复核，不写任何东西）  */
/* -------------------------------------------------------------------------- */

function governanceCanonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(governanceCanonical).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${governanceCanonical(value[key])}`).join(',')}}`
}

function governanceBodyFromRow(row) {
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

function governanceRecordHash(prevHash, body) {
  return sha256Hex(`${prevHash}\n${governanceCanonical(body)}`)
}

function governanceRecordSigningPayload(recordHash) {
  return `governance-entry:v1:${recordHash}`
}

function governanceHwmSigningPayload(seq, head) {
  return `governance-hwm:v1:${seq}:${head}`
}

/** 只解析源 HWM 文件结构；MAC 校验单独做，便于在缺 key 时给出明确错误。 */
function readSourceHwm(hwmPath) {
  if (!existsSync(hwmPath)) fail('GOVERNANCE_HWM_MISSING', `governance high-water file missing: ${hwmPath}`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(hwmPath, 'utf8'))
  } catch {
    fail('GOVERNANCE_HWM_INVALID', 'governance high-water file is not valid JSON')
  }
  if (!isPlainObject(parsed) || parsed.version !== 1) fail('GOVERNANCE_HWM_INVALID', 'governance high-water version is invalid')
  if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 0) fail('GOVERNANCE_HWM_INVALID', 'governance high-water seq is invalid')
  if (typeof parsed.head !== 'string' || !HEX64.test(parsed.head)) fail('GOVERNANCE_HWM_INVALID', 'governance high-water head is invalid')
  const macPresent = parsed.mac !== undefined && parsed.mac !== null
  if (macPresent && typeof parsed.mac !== 'string') fail('GOVERNANCE_HWM_INVALID', 'governance high-water mac is invalid')
  return { seq: parsed.seq, head: parsed.head, mac: macPresent ? parsed.mac : null, macPresent }
}

function verifySourceHwmMac(hwm, sourceKey) {
  const expected = hmacHex(governanceHwmSigningPayload(hwm.seq, hwm.head), sourceKey)
  if (typeof hwm.mac !== 'string' || !timingSafeEqualHex(expected, hwm.mac)) {
    fail('GOVERNANCE_HWM_MAC_MISMATCH', 'governance high-water mac does not match sourceSigningKey', { seq: hwm.seq })
  }
}

function openGovernanceDatabase(dbPath) {
  if (basename(dbPath).toLowerCase() === 'life.db') {
    fail('GOVERNANCE_DB_CONFLICT', 'refusing to read governance from life.db; export only reads the dedicated governance ledger database', { dbPath })
  }
  if (!existsSync(dbPath)) fail('GOVERNANCE_DB_MISSING', `governance ledger database missing: ${dbPath}`)
  // 打开前先看文件头：非 SQLite 或 WAL 模式库直接拒绝，避免只读连接在生活库目录
  // 里生成 `-shm`/`-wal` 侧文件。治理账本由 GovernanceLedger 固定为 DELETE 模式。
  let fd
  try {
    fd = openSync(dbPath, 'r')
    const header = Buffer.alloc(100)
    const bytes = readSync(fd, header, 0, 100, 0)
    if (bytes < 100 || header.toString('latin1', 0, 16) !== 'SQLite format 3\u0000') {
      fail('GOVERNANCE_DB_CONFLICT', 'file is not a SQLite database; refusing to read governance from it')
    }
    if (header[18] === 2 || header[19] === 2) {
      fail('GOVERNANCE_DB_CONFLICT', 'refusing WAL-mode database; the dedicated governance ledger uses DELETE journal mode')
    }
  } catch (error) {
    if (error instanceof GovernanceChainExportError) throw error
    fail('GOVERNANCE_DB_UNREADABLE', `cannot read governance ledger header: ${error?.message ?? error}`)
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
  }
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    fail('GOVERNANCE_DB_UNREADABLE', `cannot open governance ledger database read-only: ${error?.message ?? error}`)
  }
  try {
    const objects = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')").all()
    const tables = new Set(objects.filter((row) => row.type === 'table').map((row) => row.name))
    if (!tables.has('governance_entries')) {
      fail('GOVERNANCE_DB_CONFLICT', 'database is not a dedicated governance ledger (governance_entries table missing)')
    }
    for (const name of LIFE_DB_TABLES) {
      if (tables.has(name)) fail('GOVERNANCE_DB_CONFLICT', `refusing database that contains life.db table "${name}"`)
    }
    const columns = new Set(db.prepare('PRAGMA table_info(governance_entries)').all().map((row) => row.name))
    for (const column of GOVERNANCE_COLUMNS) {
      if (!columns.has(column)) fail('GOVERNANCE_DB_CONFLICT', `governance_entries is missing required column "${column}"`)
    }
    return db
  } catch (error) {
    try { db.close() } catch {}
    if (error instanceof GovernanceChainExportError) throw error
    fail('GOVERNANCE_DB_UNREADABLE', `cannot inspect governance ledger schema: ${error?.message ?? error}`)
  }
}

function readGovernanceRows(db) {
  try {
    return db.prepare(`SELECT seq, entry_id, kind, subject_id, action, target_ref, scope_json, targets_json,
      recorded_at, authority, reason, derived_from, payload_json, prev_hash, record_hash, signature
      FROM governance_entries ORDER BY seq`).all()
  } catch (error) {
    fail('GOVERNANCE_DB_UNREADABLE', `cannot read governance_entries: ${error?.message ?? error}`)
  }
}

/** 完整复核源治理链；`sourceKey` 提供时同时复核每条记录的 HMAC 签名。 */
function verifySourceChain(rows, { sourceKey }) {
  let expectedPrev = GOVERNANCE_GENESIS_HASH
  let lastSeq = 0
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.seq !== index + 1) {
      fail('GOVERNANCE_CHAIN_INVALID', `governance seq gap: expected ${index + 1}, got ${row.seq}`, { seq: row.seq })
    }
    if (!GOVERNANCE_KINDS.includes(row.kind)) {
      fail('GOVERNANCE_CHAIN_INVALID', `governance record has unknown kind at seq ${row.seq}`, { seq: row.seq })
    }
    if (row.prev_hash !== expectedPrev) {
      fail('GOVERNANCE_CHAIN_INVALID', `governance prev_hash mismatch at seq ${row.seq}`, { seq: row.seq })
    }
    let body
    try {
      body = governanceBodyFromRow(row)
    } catch {
      fail('GOVERNANCE_CHAIN_INVALID', `governance record has invalid json at seq ${row.seq}`, { seq: row.seq })
    }
    if (!isPlainObject(body.payload) || !isPlainObject(body.scope) || !Array.isArray(body.targets)) {
      fail('GOVERNANCE_RECORD_INVALID', `governance record cannot be mapped to a restore event at seq ${row.seq}`, { seq: row.seq })
    }
    const recomputed = governanceRecordHash(row.prev_hash, body)
    if (typeof row.record_hash !== 'string' || row.record_hash !== recomputed) {
      fail('GOVERNANCE_CHAIN_INVALID', `governance record_hash mismatch at seq ${row.seq}`, { seq: row.seq })
    }
    if (sourceKey) {
      if (typeof row.signature !== 'string' || !timingSafeEqualHex(hmacHex(governanceRecordSigningPayload(row.record_hash), sourceKey), row.signature)) {
        fail('GOVERNANCE_SIGNATURE_INVALID', `governance signature mismatch at seq ${row.seq}`, { seq: row.seq })
      }
    }
    expectedPrev = row.record_hash
    lastSeq = row.seq
  }
  return { seq: lastSeq, head: expectedPrev }
}

/* -------------------------------------------------------------------------- */
/* 记录 → 事件 → backup-hwm 链                                                 */
/* -------------------------------------------------------------------------- */

function governanceRowHasTopLevelCapability(row, payload) {
  const capability = payload.capability
  const target = row.target_ref ?? payload.target_ref ?? null
  const hasTarget = typeof target === 'string' && target.length > 0
  const hasCapability = typeof capability === 'string' && capability.length > 0
  return hasTarget || hasCapability
}

/** 把一条治理记录映射成 restore-package 能识别的扁平事件。 */
function governanceRowToEvent(row) {
  let payload
  let scope
  let targets
  try {
    payload = JSON.parse(row.payload_json)
    scope = JSON.parse(row.scope_json)
    targets = JSON.parse(row.targets_json)
  } catch {
    fail('GOVERNANCE_CHAIN_INVALID', `governance record has invalid json at seq ${row.seq}`, { seq: row.seq })
  }
  if (row.kind === 'revocation' && !governanceRowHasTopLevelCapability(row, payload)) {
    fail('GOVERNANCE_REVOCATION_UNMAPPABLE', `revocation at seq ${row.seq} has neither target_ref nor capability`, { seq: row.seq })
  }
  const flat = {}
  for (const key of PAYLOAD_TOP_LEVEL[row.kind] ?? []) {
    if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) flat[key] = payload[key]
  }
  // 撤销的 target_ref 若只存在于 payload，也提升到顶层供 extractTombstones 使用。
  const targetRef = row.target_ref ?? (typeof payload.target_ref === 'string' ? payload.target_ref : null)
  // 结构字段最后写入：payload 中同名键不能覆盖链结构或事件语义。
  return {
    ...flat,
    entry_id: row.entry_id,
    kind: row.kind,
    subject_id: row.subject_id,
    action: row.action,
    target_ref: targetRef,
    scope,
    targets,
    recorded_at: row.recorded_at,
    authority: row.authority,
    reason: row.reason,
    derived_from: row.derived_from,
    payload,
  }
}

function countKinds(entries) {
  const counts = { total: entries.length }
  for (const kind of GOVERNANCE_KINDS) counts[kind] = 0
  for (const entry of entries) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1
  return counts
}

/* -------------------------------------------------------------------------- */
/* 公开 API                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 导出治理账本为 backup-hwm 哈希链 entries + 匹配的 anchor。
 *
 * @param {object} options
 * @param {string} options.dbPath 治理账本专用 SQLite（`governance-ledger.db` / `governance.db`）。
 * @param {string} [options.hwmPath] 源高水位文件；默认 `${dbPath}.hwm`（与 GovernanceLedger 一致）。
 * @param {Buffer|string} options.signingKey 导出链 HMAC key（≥32 字节，backup signingKey）。
 * @param {Buffer|string} [options.sourceSigningKey] 源治理账本签名 key；源带签名/MAC 时必需。
 * @param {number} [options.now] anchor 的 updated_at（测试可注入）。
 * @returns {{ok: true, format: string, version: number, entries: object[], anchor: object, source: object, counts: object, generatedAt: number}}
 */
export function exportGovernanceChain({
  dbPath,
  hwmPath = null,
  signingKey,
  sourceSigningKey = null,
  now = Date.now(),
} = {}) {
  const exportKey = normalizeKey(signingKey, 'signingKey', 32)
  const sourceKey = sourceSigningKey === null || sourceSigningKey === undefined
    ? null
    : normalizeKey(sourceSigningKey, 'sourceSigningKey', 1)
  if (typeof dbPath !== 'string' || dbPath.length === 0) fail('GOVERNANCE_DB_REQUIRED', 'dbPath is required')
  if (typeof hwmPath !== 'string' && hwmPath !== null && hwmPath !== undefined) fail('INVALID_ARGS', 'hwmPath must be a string')
  if (!Number.isFinite(now)) fail('INVALID_ARGS', 'now must be a finite number')

  const resolvedHwmPath = hwmPath ?? `${dbPath}.hwm`
  if (resolvedHwmPath.length === 0) fail('INVALID_ARGS', 'hwmPath must be a non-empty string')

  // 任何解析/校验失败都在返回或写盘之前抛出。先确认打开的是治理账本专用库，
  // 再读源 HWM：life.db / 非治理库在被识别时直接拒绝，连 `<life.db>.hwm` 都不去碰。
  const db = openGovernanceDatabase(dbPath)
  let rows
  try {
    rows = readGovernanceRows(db)
  } finally {
    try { db.close() } catch {}
  }
  const hwm = readSourceHwm(resolvedHwmPath)
  const hasRowSignatures = rows.some((row) => typeof row.signature === 'string' && row.signature.length > 0)

  if (!sourceKey && (hwm.macPresent || hasRowSignatures)) {
    fail('GOVERNANCE_SOURCE_UNVERIFIED', 'source ledger carries signatures/mac but sourceSigningKey was not supplied; refusing to export unverified source', {
      hwmMacPresent: hwm.macPresent,
      signedRows: rows.filter((row) => typeof row.signature === 'string' && row.signature.length > 0).length,
    })
  }
  if (sourceKey) {
    if (!hwm.macPresent) fail('GOVERNANCE_HWM_MAC_MISSING', 'sourceSigningKey was supplied but the governance high-water file has no mac')
    if (rows.some((row) => typeof row.signature !== 'string' || row.signature.length === 0)) {
      fail('GOVERNANCE_SIGNATURE_MISSING', 'sourceSigningKey was supplied but the governance ledger contains unsigned records')
    }
    verifySourceHwmMac(hwm, sourceKey)
  }

  const chain = verifySourceChain(rows, { sourceKey })
  if (chain.seq !== hwm.seq) {
    const code = hwm.seq > chain.seq ? 'GOVERNANCE_HWM_AHEAD' : 'GOVERNANCE_HWM_BEHIND'
    fail(code, `governance high-water (${hwm.seq}) does not match verified ledger chain (${chain.seq}); refusing to export`, {
      hwmSeq: hwm.seq,
      ledgerSeq: chain.seq,
    })
  }
  if (chain.head !== hwm.head) {
    fail('GOVERNANCE_HWM_HEAD_MISMATCH', 'governance high-water head does not match the verified ledger chain head', {
      hwmHead: hwm.head,
      ledgerHead: chain.head,
    })
  }
  if (chain.seq === 0) {
    fail('GOVERNANCE_LEDGER_EMPTY', 'governance ledger has no records; an empty export cannot authorize restore')
  }

  const events = rows.map(governanceRowToEvent)
  const entries = buildLedgerChain(events, { signingKey: exportKey })
  if (entries.length !== hwm.seq) {
    fail('GOVERNANCE_CHAIN_LENGTH_MISMATCH', 'exported chain length does not match the governance high-water seq', {
      entries: entries.length,
      hwmSeq: hwm.seq,
    })
  }
  const last = entries[entries.length - 1]
  const anchor = signAnchor({
    seq: entries.length,
    headHash: last.record_hash,
    headSignature: last.signature,
    updatedAt: now,
  }, exportKey)

  // 自检：导出结果必须能被 backup-hwm 的校验路径原样接受，否则不返回。
  const selfCheck = verifyLedgerChain(entries, { signingKey: exportKey })
  if (selfCheck.seq !== anchor.seq || selfCheck.headHash !== anchor.head_hash || selfCheck.headSignature !== anchor.head_signature) {
    fail('EXPORT_SELF_CHECK_FAILED', 'exported chain does not match its generated anchor')
  }
  verifyAnchorObject(anchor, exportKey)

  return {
    ok: true,
    format: GOVERNANCE_CHAIN_EXPORT_FORMAT,
    version: GOVERNANCE_CHAIN_EXPORT_VERSION,
    entries,
    anchor,
    source: {
      ledgerSeq: chain.seq,
      ledgerHeadHash: chain.head,
      hwmSeq: hwm.seq,
      hwmHead: hwm.head,
      integrity: sourceKey ? 'hmac-verified' : 'hash-chain-only',
      signatureVerified: Boolean(sourceKey),
    },
    counts: countKinds(entries),
    generatedAt: now,
  }
}

function fsyncDirectory(path) {
  try {
    const fd = openSync(dirname(path), 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch {
    // Directory fsync is best-effort on platforms that do not allow it.
  }
}

function stageAtomic0600(targetPath, content) {
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tmp, content, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    const fd = openSync(tmp, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    return tmp
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    fail('EXPORT_WRITE_FAILED', `cannot stage export file ${targetPath}: ${error?.message ?? error}`)
  }
}

/**
 * 写出 CLI restore-package 需要的两个文件：
 *  - `entriesPath`：`{version, format, source, counts, generated_at, entries: [...]}`（CLI 读 `.entries`）；
 *  - `anchorPath`：backup-hwm anchor（`HwmAnchorStore` / `verifyAnchorObject` 形状）。
 *
 * 目标已存在默认拒绝（`overwrite: true` 才覆盖）；目标不得是治理账本库或源 HWM；
 * 全部校验在写盘前完成；两文件先各自落临时文件、fsync，再 rename。
 */
export function writeGovernanceChainExport({
  dbPath,
  hwmPath = null,
  signingKey,
  sourceSigningKey = null,
  now = Date.now(),
  entriesPath,
  anchorPath,
  overwrite = false,
} = {}) {
  if (typeof entriesPath !== 'string' || entriesPath.length === 0) fail('INVALID_ARGS', 'entriesPath is required')
  if (typeof anchorPath !== 'string' || anchorPath.length === 0) fail('INVALID_ARGS', 'anchorPath is required')
  if (typeof dbPath !== 'string' || dbPath.length === 0) fail('GOVERNANCE_DB_REQUIRED', 'dbPath is required')
  const resolvedEntries = resolve(entriesPath)
  const resolvedAnchor = resolve(anchorPath)
  if (resolvedEntries === resolvedAnchor) fail('INVALID_ARGS', 'entriesPath and anchorPath must be different files')
  const resolvedDb = resolve(dbPath)
  const resolvedHwm = resolve(hwmPath ?? `${dbPath}.hwm`)
  for (const [name, target] of [['entriesPath', resolvedEntries], ['anchorPath', resolvedAnchor]]) {
    if (target === resolvedDb || target === resolvedHwm) {
      fail('EXPORT_TARGET_CONFLICT', `${name} must not overwrite the governance ledger or its high-water file`, { target })
    }
  }
  if (!overwrite) {
    if (existsSync(entriesPath)) fail('EXPORT_TARGET_EXISTS', `export target already exists: ${entriesPath}`)
    if (existsSync(anchorPath)) fail('EXPORT_TARGET_EXISTS', `export target already exists: ${anchorPath}`)
  }

  const exported = exportGovernanceChain({ dbPath, hwmPath, signingKey, sourceSigningKey, now })
  const envelope = {
    version: GOVERNANCE_CHAIN_EXPORT_VERSION,
    format: GOVERNANCE_CHAIN_EXPORT_FORMAT,
    source: {
      ledger_seq: exported.source.ledgerSeq,
      ledger_head_hash: exported.source.ledgerHeadHash,
      hwm_seq: exported.source.hwmSeq,
      hwm_head: exported.source.hwmHead,
      integrity: exported.source.integrity,
    },
    counts: exported.counts,
    generated_at: now,
    entries: exported.entries,
  }
  const entriesText = JSON.stringify(envelope, null, 2)
  const anchorText = JSON.stringify(exported.anchor, null, 2)

  const entriesExisted = existsSync(entriesPath)
  const tmpEntries = stageAtomic0600(entriesPath, entriesText)
  let tmpAnchor
  try {
    tmpAnchor = stageAtomic0600(anchorPath, anchorText)
  } catch (error) {
    try { rmSync(tmpEntries, { force: true }) } catch {}
    throw error
  }
  try {
    renameSync(tmpEntries, entriesPath)
    fsyncDirectory(entriesPath)
    renameSync(tmpAnchor, anchorPath)
    fsyncDirectory(anchorPath)
  } catch (error) {
    try { rmSync(tmpEntries, { force: true }) } catch {}
    try { rmSync(tmpAnchor, { force: true }) } catch {}
    if (!entriesExisted) { try { rmSync(entriesPath, { force: true }) } catch {} }
    fail('EXPORT_WRITE_FAILED', `cannot commit export files: ${error?.message ?? error}`)
  }

  return {
    ok: true,
    entriesPath,
    anchorPath,
    entries: exported.entries.length,
    ledgerSeq: exported.source.ledgerSeq,
    sourceIntegrity: exported.source.integrity,
    anchorSeq: exported.anchor.seq,
    anchorHeadHash: exported.anchor.head_hash,
  }
}

/**
 * 独立复核一份导出（entries + anchor）能否被 backup-hwm 恢复路径接受：
 *  - entries 通过 `verifyLedgerChain`（seq 连续、prev_hash/record_hash/HMAC）；
 *  - anchor 通过 `verifyAnchorObject`（签名有效）；
 *  - anchor.seq / head_hash / head_signature 与链头完全一致。
 */
export function verifyGovernanceChainExport({ entries, anchor, signingKey } = {}) {
  const key = normalizeKey(signingKey, 'signingKey', 32)
  if (!Array.isArray(entries) || entries.length === 0) fail('EXPORT_INVALID', 'entries must be a non-empty array')
  let chain
  try {
    chain = verifyLedgerChain(entries, { signingKey: key })
  } catch (error) {
    fail('EXPORT_CHAIN_INVALID', `exported chain failed backup-hwm verification: ${error?.message ?? error}`, {
      causeCode: error?.code ?? null,
    })
  }
  let verifiedAnchor
  try {
    verifiedAnchor = verifyAnchorObject(anchor, key)
  } catch (error) {
    fail('EXPORT_ANCHOR_INVALID', `exported anchor failed backup-hwm verification: ${error?.message ?? error}`, {
      causeCode: error?.code ?? null,
    })
  }
  if (verifiedAnchor.seq !== chain.seq
    || verifiedAnchor.head_hash !== chain.headHash
    || (verifiedAnchor.head_signature ?? null) !== (chain.headSignature ?? null)) {
    fail('EXPORT_ANCHOR_MISMATCH', 'exported anchor does not match the exported chain head')
  }
  return { ok: true, seq: chain.seq, headHash: chain.headHash, headSignature: chain.headSignature }
}

export default exportGovernanceChain
