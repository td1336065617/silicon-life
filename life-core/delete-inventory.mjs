/**
 * FR-10 全副本删除清单与回执模块（本地）。
 *
 * 覆盖范围（见需求 v0.7 FR-10 / NFR-07、实现文档 5.5、P0 C-04）：
 *   - life.db 及其 WAL / SHM / rollback journal 文件；
 *   - 库内数据范围：FTS5（episodes_fts 及影子表）、recall_traces、日记/反思、沙箱（sandbox_items）；
 *   - 备份/恢复副本（备份目录、.db/.enc/.life/.sha256/.manifest.json）；
 *   - 日志（*.log / *.ndjson / *.jsonl 或显式文件）；
 *   - 实验 clone 目录、可触达的 DSH 会话目录；
 *   - 不可控副本（provider、DSH telemetry、未登记外部备份、宿主快照）——只登记、不声称已清理。
 *
 * 硬规则：
 *   1. 先墓碑后清理：独立墓碑账本（Ledger）里成功持久化 tombstone 之前，不删除任何东西；
 *      账本不可读 / HWM 不一致 / 墓碑写不进去 → 直接失败（fail-closed），原件原样保留。
 *   2. 物理清理顺序固定：tombstone → physical_cleanup(pending) → 删除并逐项核验 → physical_cleanup(done|failed)
 *      → delete_receipt；任何一步失败都不更新旧事件，只追加新状态。
 *   3. 每项删除后都重新 lstat 核验“确实不存在”；有剩余项时回执 status=partial/failed、ok=false，
 *      绝不写“已彻底删除”（claims.fullyErased 恒为 false）。
 *   4. 账本只写 ID / 哈希 / 计数 / 短原因码，不写记忆原文、长文本或密钥；路径不进入账本。
 *   5. 拒绝危险目标：/、$HOME、cwd、账本/HWM 自身及其祖先、包含 life.db 的目录、越出 guard root 的路径。
 *
 * 只做本地文件/账本操作；不发起任何网络调用，不改动其它模块。
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Ledger } from './ledger.mjs'

export const DELETE_RECEIPT_SCHEMA = 'life.delete.receipt.v1'
export const DELETE_INVENTORY_SCHEMA = 'life.delete.inventory.v1'
export const DELETE_EVENT_SCHEMA = 'life.delete.event.v1'
export const DELETION_LEDGER_KINDS = Object.freeze(['tombstone', 'physical_cleanup', 'delete_receipt'])

export const INVENTORY_CATEGORIES = Object.freeze([
  'life.db', 'life.db-wal', 'life.db-shm', 'life.db-journal',
  'fts5', 'recall_traces', 'diary_reflections', 'sandbox', 'process', 'affect_markers', 'relationship_evidence',
  'backup', 'restore_copy', 'log', 'experiment_clone', 'dsh_session',
  'kept', 'uncontrolled',
])

/** 不可控副本：本机无法触达或无法核验，回执照实写明，不宣称已清理。 */
export const DEFAULT_UNCONTROLLED = Object.freeze([
  { id: 'provider-side-copies', reason: 'PROVIDER_RETENTION_NOT_REACHABLE', label: '模型/云服务提供方侧留存副本' },
  { id: 'dsh-default-telemetry', reason: 'HOST_TELEMETRY_NOT_CONTROLLED', label: 'DSH 宿主/telemetry 留存' },
  { id: 'untracked-external-backups', reason: 'BACKUP_LOCATION_UNKNOWN', label: '未登记的外部备份/拷贝' },
  { id: 'os-or-host-snapshots', reason: 'OS_SNAPSHOT_NOT_CONTROLLED', label: '操作系统/宿主快照与缓存' },
])

export const NO_FULL_ERASE_STATEMENT =
  '本地登记副本已清理并核验；provider、DSH telemetry、未登记外部备份与系统快照不可控，不能宣称已彻底删除。'

const REASON_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/
const BACKUP_FILE_PATTERN = /\.(db|db-wal|db-shm|enc|life|bak|sha256)$|\.manifest\.json$/i
const LOG_FILE_PATTERN = /\.(log|ndjson|jsonl)$/i
const GOVERNANCE_FILE_PATTERN = /(^|[._-])governance[-_.]?ledger([._-]|$)|\.(govledger|govhwm)$/i
export const DB_COUNT_TABLES = Object.freeze([
  'subjects', 'source_envelopes', 'episodes', 'encoding_candidates', 'diary_entries', 'reflections',
  'self_state_versions', 'relationships', 'open_decisions', 'prospective_items', 'recall_traces',
  'wake_events', 'audit_log', 'genesis_records', 'identity_contracts', 'lifecycle_states',
  'lifecycle_transitions', 'subject_expressions', 'owner_authorizations', 'sandbox_items',
  'habit_patterns', 'episode_corrections', 'state_versions', 'wake_queue',
  // v0.8 (FR-20/FR-21/FR-22): long-term layer, vectors, quiet-organize receipts.
  'memory_entries', 'embeddings', 'embedding_meta', 'sleep_runs', 'sleep_preimages', 'sleep_watermarks',
  // v0.9 (FR-29/FR-30/FR-31): process runner, affect markers, relationship evidence.
  'process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence',
  // v1.0 (NFR-19/NFR-23): context, documents, graph.
  'context_tags', 'context_vocab', 'groups', 'item_groups', 'recall_guards',
  'documents', 'document_versions', 'documents_fts', 'document_proposals',
  'entities', 'entity_aliases', 'relations', 'relation_evidence',
  'graph_extraction_candidates', 'graph_extraction_runs',
  // v2.5.0: initiatives (主动性 v1).
  'initiatives',
  // v2.9.0: identity proposals (身份契约自提议).
  'identity_proposals',
  // v2.35.0: people (人物档案).
  'people',
  // v2.40.0: mood_states (心情 core/scene 分层).
  'mood_states',
  // v2.41.0: relationship_events (D4 关系事件账本).
  'relationship_events',
  // v2.50.0: episode_gists (回忆分层：原文之外的总结/经验层).
  'episode_gists',
  // v2.58.0: session_memory_modes (会话级记忆档位：long/work/all).
  'session_memory_modes',
  // v2.69.0: people_interaction_states (短期互动状态 + 边界罚分).
  'people_interaction_states',
])

/**
 * v1.0 (NFR-23): object-level tombstone target kinds covered by the deletion
 * ledger. `document` / `entity` / `relation` / `guard` are the v6 additions;
 * a tombstone naming one of them must stop restore/import from resurrecting it.
 */
export const TOMBSTONE_TARGET_KINDS = Object.freeze([
  'subject', 'episode', 'memory_entry', 'document', 'entity', 'relation', 'guard',
])

export class DeleteInventoryError extends Error {
  constructor(code, message = '', receipt = null) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'DeleteInventoryError'
    this.code = code
    if (receipt) this.receipt = receipt
  }
}

function fail(code, message = '') {
  throw new DeleteInventoryError(code, message)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asStringArray(value, name) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new DeleteInventoryError('INVALID_ARGS', `${name} must be an array`)
  return value.filter((entry) => typeof entry === 'string' && entry.length > 0)
}

function lstatOrNull(path) {
  if (typeof path !== 'string' || path.length === 0) return null
  try { return lstatSync(path) } catch { return null }
}

function isInsideOrEqual(parent, child) {
  const p = resolve(parent)
  const c = resolve(child)
  if (p === c) return true
  const rel = relative(p, c)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 递归累加字节数（不跟随符号链接，设条目上限避免拖死）。 */
export function measurePath(path, { maxEntries = 20000 } = {}) {
  const st = lstatOrNull(path)
  if (!st) return { exists: false, kind: null, bytes: 0, truncated: false }
  if (st.isSymbolicLink()) return { exists: true, kind: 'symlink', bytes: 0, truncated: false }
  if (!st.isDirectory()) return { exists: true, kind: st.isFile() ? 'file' : 'other', bytes: st.size ?? 0, truncated: false }
  let bytes = 0
  let entries = 0
  let truncated = false
  const stack = [path]
  while (stack.length > 0) {
    const dir = stack.pop()
    let children
    try { children = readdirSync(dir, { withFileTypes: true }) } catch { truncated = true; continue }
    for (const child of children) {
      entries += 1
      if (entries > maxEntries) { truncated = true; break }
      const childPath = join(dir, child.name)
      const cst = lstatOrNull(childPath)
      if (!cst || cst.isSymbolicLink()) continue
      if (cst.isDirectory()) stack.push(childPath)
      else if (cst.isFile()) bytes += cst.size
    }
    if (truncated) break
  }
  return { exists: true, kind: 'dir', bytes, truncated }
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function isGovernanceFileName(name) {
  const base = String(name ?? '').toLowerCase()
  return GOVERNANCE_FILE_PATTERN.test(base) || base.endsWith('.hwm') || base === 'backup.key'
}

/**
 * 读取 life.db 的只读盘点（不写库、不 checkpoint、不改动任何字节）。
 * 打不开时返回 readable=false 而不是抛错：数据库损坏时仍应允许按墓碑删除文件。
 */
export function inspectLifeDb(dbPath) {
  const zero = Object.fromEntries(DB_COUNT_TABLES.map((t) => [t, 0]))
  const base = {
    exists: false,
    readable: false,
    error: null,
    counts: { ...zero, fts_rows: 0 },
    tables: Object.fromEntries(DB_COUNT_TABLES.map((t) => [t, false])),
    fts5: { rows: 0, shadowTables: [] },
  }
  if (typeof dbPath !== 'string' || dbPath.length === 0 || !existsSync(dbPath)) return base
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    return { ...base, exists: true, readable: false, error: `open:${error.message}` }
  }
  try {
    const tableNames = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((row) => row.name),
    )
    const counts = {}
    const tables = {}
    for (const table of DB_COUNT_TABLES) {
      tables[table] = tableNames.has(table)
      counts[table] = tables[table] ? db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n : 0
    }
    let ftsRows = 0
    let shadowTables = []
    if (tableNames.has('episodes_fts')) {
      try { ftsRows = db.prepare('SELECT COUNT(*) AS n FROM episodes_fts').get().n } catch { ftsRows = null }
      shadowTables = [...tableNames].filter((name) => name.startsWith('episodes_fts_')).sort()
    }
    // v0.8 lexical/entry FTS tables (derived; must disappear with the DB).
    let tokensRows = 0
    if (tableNames.has('episodes_fts_tokens')) {
      try { tokensRows = db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n } catch { tokensRows = null }
    }
    let entryFtsRows = 0
    if (tableNames.has('memory_entries_fts')) {
      try { entryFtsRows = db.prepare('SELECT COUNT(*) AS n FROM memory_entries_fts').get().n } catch { entryFtsRows = null }
    }
    const entryShadowTables = [...tableNames].filter((name) => name.startsWith('memory_entries_fts')).sort()
    counts.fts_rows = ftsRows ?? 0
    return {
      exists: true,
      readable: true,
      error: null,
      counts,
      tables,
      fts5: {
        rows: ftsRows, shadowTables,
        tokensRows: tokensRows ?? 0, entryFtsRows: entryFtsRows ?? 0, entryShadowTables,
      },
    }
  } catch (error) {
    return { ...base, exists: true, readable: false, error: `inspect:${error.message}` }
  } finally {
    try { db.close() } catch {}
  }
}

function assertSafeTarget(target, { dbPath = null, guardRoot = null, role = 'target' } = {}) {
  if (typeof target !== 'string' || target.length === 0) fail('INVALID_ARGS', `${role} path is required`)
  const abs = resolve(target)
  const forbidden = (reason) => fail('UNSAFE_PATH', `${role}:${reason}:${abs}`)
  if (abs === resolve(sep)) forbidden('ROOT_PATH')
  if (abs === resolve(homedir())) forbidden('HOME_PATH')
  if (abs === resolve(process.cwd())) forbidden('CWD_PATH')
  if (dbPath && abs !== resolve(dbPath) && isInsideOrEqual(abs, resolve(dbPath))) forbidden('CONTAINS_LIFE_DB')
  if (guardRoot !== null && guardRoot !== undefined) {
    const root = resolve(guardRoot)
    if (abs === root) forbidden('GUARD_ROOT_ITSELF')
    if (!isInsideOrEqual(root, abs)) forbidden('OUTSIDE_ROOT')
  }
  return abs
}

/** 路径是否属于必须保留的账本/HWM/治理账本/密钥（不允许被清单吞掉）。 */
function isProtectedPath(abs, { ledgerPath = null, hwmPath = null, dbPath = null, keepPaths = [] } = {}) {
  const target = resolve(abs)
  if (ledgerPath && target === resolve(ledgerPath)) return true
  if (hwmPath && target === resolve(hwmPath)) return true
  if (ledgerPath && isInsideOrEqual(target, resolve(ledgerPath))) return true
  if (hwmPath && isInsideOrEqual(target, resolve(hwmPath))) return true
  if (dbPath && target === resolve(dbPath)) return true
  for (const keep of keepPaths) {
    if (target === resolve(keep) || isInsideOrEqual(resolve(keep), target)) return true
  }
  return false
}

function listFiles(dir, matcher) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (!matcher(entry.name)) continue
    files.push(join(dir, entry.name))
  }
  return files.sort()
}

/** 在 sessionRoot 下按 session id 找会话目录（<root>/<scope>/<session-id>/ 或 <root>/<session-id>/）。 */
export function discoverDshSessionPaths({ root, sessionIds = [] } = {}) {
  const ids = new Set(asStringArray(sessionIds, 'sessionIds'))
  if (!root || ids.size === 0) return []
  const rootAbs = resolve(root)
  if (!existsSync(rootAbs)) return [...ids].map((id) => ({ id, path: null }))
  const found = new Map()
  const walk = (dir, depth) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = join(dir, entry.name)
      if (ids.has(entry.name) && !found.has(entry.name)) found.set(entry.name, child)
      if (depth < 1) walk(child, depth + 1)
    }
  }
  walk(rootAbs, 0)
  return [...ids].map((id) => ({ id, path: found.get(id) ?? null }))
}

/**
 * 生成删除清单（只读，不删除、不写账本）。
 * 返回的 items 每项带 copyClass='local' 或 'uncontrolled'，本地项带 path/plan/state。
 */
export function buildDeleteInventory(options = {}) {
  if (!isPlainObject(options)) fail('INVALID_ARGS', 'options must be an object')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const generatedAt = now()
  const subjectId = options.subjectId ?? 'default'
  const { dbPath } = options
  if (typeof dbPath !== 'string' || dbPath.length === 0) fail('INVALID_ARGS', 'dbPath is required')
  const dbAbs = resolve(dbPath)
  const ledgerPath = options.ledgerPath ? resolve(options.ledgerPath) : null
  const hwmPath = options.hwmPath ? resolve(options.hwmPath) : null
  const keepPaths = asStringArray(options.keepPaths, 'keepPaths').map((p) => resolve(p))
  const guardCtx = { ledgerPath, hwmPath, dbPath: dbAbs, keepPaths }

  const inspection = inspectLifeDb(dbAbs)
  const items = []
  const uncontrolled = []
  const seenPaths = new Set()
  const seenUncontrolled = new Set()

  const addUncontrolled = (id, reason, label) => {
    if (seenUncontrolled.has(id)) return
    seenUncontrolled.add(id)
    uncontrolled.push({ id, category: 'uncontrolled', copyClass: 'uncontrolled', label, reason, reachable: false })
  }

  // ---- life.db / WAL / SHM / journal 文件 ----
  const dbFiles = [
    ['life.db', dbAbs, '主数据库'],
    ['life.db-wal', `${dbAbs}-wal`, 'SQLite WAL'],
    ['life.db-shm', `${dbAbs}-shm`, 'SQLite SHM'],
    ['life.db-journal', `${dbAbs}-journal`, 'SQLite rollback journal'],
  ]
  for (const [category, path, label] of dbFiles) {
    if (ledgerPath && resolve(path) === ledgerPath) fail('UNSAFE_PATH', `ledger collides with ${category}`)
    if (hwmPath && resolve(path) === hwmPath) fail('UNSAFE_PATH', `hwm collides with ${category}`)
    const abs = assertSafeTarget(path, { dbPath: dbAbs, role: category })
    // db-* 文件都是 db 的兄弟文件；assertSafeTarget 的 CONTAINS_LIFE_DB 只拦目录祖先，不会误伤。
    const measured = measurePath(abs)
    seenPaths.add(abs)
    items.push({
      id: `file:${category}`, category, copyClass: 'local', kind: measured.kind ?? 'file', label,
      path: abs, exists: measured.exists, bytes: measured.bytes, checked: false,
      plan: 'delete', state: measured.exists ? 'planned' : 'absent',
    })
  }

  // ---- 库内数据范围（随 life.db 文件清理，逐项核验）----
  const ftsRows = inspection.readable ? (inspection.fts5.rows ?? 0) : null
  const scopeDefs = [
    { id: 'fts5', category: 'fts5', label: 'FTS5 索引（episodes_fts 及影子表）', rows: ftsRows },
    {
      id: 'episodes_fts_tokens', category: 'episodes_fts_tokens',
      label: '片段词法索引（episodes_fts_tokens 及影子表）', rows: inspection.fts5.tokensRows ?? 0,
    },
    {
      id: 'memory_entries', category: 'memory_entries',
      label: '长期语义层（memory_entries 及 memory_entries_fts）',
      rows: (inspection.counts.memory_entries ?? 0) + (inspection.fts5.entryFtsRows ?? 0),
      detail: {
        memory_entries: inspection.counts.memory_entries ?? 0,
        memory_entries_fts: inspection.fts5.entryFtsRows ?? 0,
      },
    },
    {
      id: 'embeddings', category: 'embeddings',
      label: '本地向量与元数据（embeddings/embedding_meta）',
      rows: (inspection.counts.embeddings ?? 0) + (inspection.counts.embedding_meta ?? 0),
      detail: {
        embeddings: inspection.counts.embeddings ?? 0,
        embedding_meta: inspection.counts.embedding_meta ?? 0,
      },
    },
    {
      id: 'sleep', category: 'sleep',
      label: '安静整理回执/镜像/水位（sleep_runs/sleep_preimages/sleep_watermarks）',
      rows: (inspection.counts.sleep_runs ?? 0) + (inspection.counts.sleep_preimages ?? 0) + (inspection.counts.sleep_watermarks ?? 0),
      detail: {
        sleep_runs: inspection.counts.sleep_runs ?? 0,
        sleep_preimages: inspection.counts.sleep_preimages ?? 0,
        sleep_watermarks: inspection.counts.sleep_watermarks ?? 0,
      },
    },
    {
      id: 'process', category: 'process',
      label: '过程运行回执/队列/状态（process_runs/process_queue/process_state）',
      rows: (inspection.counts.process_runs ?? 0) + (inspection.counts.process_queue ?? 0) + (inspection.counts.process_state ?? 0),
      detail: {
        process_runs: inspection.counts.process_runs ?? 0,
        process_queue: inspection.counts.process_queue ?? 0,
        process_state: inspection.counts.process_state ?? 0,
      },
    },
    { id: 'affect_markers', category: 'affect_markers', label: '情绪标记（affect_markers）', rows: inspection.counts.affect_markers ?? 0 },
    {
      id: 'relationship_evidence', category: 'relationship_evidence',
      label: '关系证据（relationship_evidence）', rows: inspection.counts.relationship_evidence ?? 0,
    },
    { id: 'recall_traces', category: 'recall_traces', label: 'recall_traces', rows: inspection.counts.recall_traces ?? 0 },
    {
      id: 'diary_reflections', category: 'diary_reflections', label: '日记/反思（diary_entries/reflections）',
      rows: (inspection.counts.diary_entries ?? 0) + (inspection.counts.reflections ?? 0),
      detail: { diary_entries: inspection.counts.diary_entries ?? 0, reflections: inspection.counts.reflections ?? 0 },
    },
    { id: 'sandbox', category: 'sandbox', label: '沙箱（sandbox_items 注记/待办/提醒）', rows: inspection.counts.sandbox_items ?? 0 },
    { id: 'initiatives', category: 'initiatives', label: '主动性（initiatives）', rows: inspection.counts.initiatives ?? 0 },
    { id: 'identity_proposals', category: 'identity_proposals', label: '身份提案（identity_proposals）', rows: inspection.counts.identity_proposals ?? 0 },
    { id: 'people', category: 'people', label: '人物（people）', rows: inspection.counts.people ?? 0 },
    { id: 'mood_states', category: 'mood_states', label: '心情（mood_states）', rows: inspection.counts.mood_states ?? 0 },
    { id: 'relationship_events', category: 'relationship_events', label: '关系事件（relationship_events）', rows: inspection.counts.relationship_events ?? 0 },
    { id: 'people_interaction_states', category: 'people_interaction_states', label: '互动状态（people_interaction_states）', rows: inspection.counts.people_interaction_states ?? 0 },
  ]
  for (const def of scopeDefs) {
    items.push({
      id: `scope:${def.id}`, category: def.category, copyClass: 'local', kind: 'db_scope', label: def.label,
      storage: dbAbs, exists: inspection.exists, rows: def.rows, ...(def.detail ? { detail: def.detail } : {}),
      plan: 'delete_with_db', state: inspection.exists ? 'planned' : 'absent',
    })
  }

  // ---- 本地文件分组 ----
  const addFileGroup = (category, paths, label) => {
    const sorted = [...new Set(paths.map((p) => resolve(p)))].sort()
    let index = 0
    for (const abs of sorted) {
      if (seenPaths.has(abs) || isProtectedPath(abs, guardCtx)) continue
      seenPaths.add(abs)
      const measured = measurePath(abs)
      items.push({
        id: `${category}:${index++}`, category, copyClass: 'local', kind: measured.kind ?? 'file', label,
        path: abs, exists: measured.exists, bytes: measured.bytes, checked: false,
        plan: 'delete', state: measured.exists ? 'planned' : 'absent',
      })
    }
  }

  // 显式备份 + 备份目录扫描
  const backupCandidates = []
  for (const path of asStringArray(options.backupPaths, 'backupPaths')) {
    const abs = assertSafeTarget(path, { dbPath: dbAbs, role: 'backup' })
    if (abs === dbAbs) continue // 主库已单独列出
    if (isProtectedPath(abs, guardCtx)) fail('UNSAFE_PATH', `backup:PROTECTED_PATH:${abs}`)
    backupCandidates.push(abs)
  }
  for (const dir of asStringArray(options.backupDirs, 'backupDirs')) {
    const abs = assertSafeTarget(dir, { dbPath: dbAbs, role: 'backupDir' })
    if (ledgerPath && isInsideOrEqual(abs, ledgerPath)) fail('UNSAFE_PATH', `backupDir contains ledger: ${abs}`)
    if (hwmPath && isInsideOrEqual(abs, hwmPath)) fail('UNSAFE_PATH', `backupDir contains hwm: ${abs}`)
    for (const file of listFiles(abs, (name) => BACKUP_FILE_PATTERN.test(name) && !isGovernanceFileName(name))) {
      if (isProtectedPath(file, guardCtx)) continue
      backupCandidates.push(assertSafeTarget(file, { dbPath: dbAbs, role: 'backupFile' }))
    }
  }
  addFileGroup('backup', backupCandidates, '备份副本')

  // 恢复副本
  const restoreCandidates = asStringArray(options.restorePaths, 'restorePaths')
    .map((path) => assertSafeTarget(path, { dbPath: dbAbs, role: 'restorePath' }))
    .filter((abs) => abs !== dbAbs)
  for (const abs of restoreCandidates) {
    if (isProtectedPath(abs, guardCtx)) fail('UNSAFE_PATH', `restorePath:PROTECTED_PATH:${abs}`)
  }
  addFileGroup('restore_copy', restoreCandidates, '恢复副本')

  // 日志：显式文件 + 日志目录扫描
  const logCandidates = []
  for (const path of asStringArray(options.logPaths, 'logPaths')) {
    const abs = assertSafeTarget(path, { dbPath: dbAbs, role: 'logPath' })
    if (isProtectedPath(abs, guardCtx)) fail('UNSAFE_PATH', `logPath:PROTECTED_PATH:${abs}`)
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      for (const file of listFiles(abs, (name) => LOG_FILE_PATTERN.test(name) && !isGovernanceFileName(name))) {
        logCandidates.push(assertSafeTarget(file, { dbPath: dbAbs, role: 'logFile' }))
      }
    } else {
      logCandidates.push(abs)
    }
  }
  for (const dir of asStringArray(options.logDirs, 'logDirs')) {
    const abs = assertSafeTarget(dir, { dbPath: dbAbs, role: 'logDir' })
    if (ledgerPath && isInsideOrEqual(abs, ledgerPath)) fail('UNSAFE_PATH', `logDir contains ledger: ${abs}`)
    if (hwmPath && isInsideOrEqual(abs, hwmPath)) fail('UNSAFE_PATH', `logDir contains hwm: ${abs}`)
    for (const file of listFiles(abs, (name) => LOG_FILE_PATTERN.test(name) && !isGovernanceFileName(name))) {
      if (isProtectedPath(file, guardCtx)) continue
      logCandidates.push(assertSafeTarget(file, { dbPath: dbAbs, role: 'logFile' }))
    }
  }
  addFileGroup('log', logCandidates, '日志')

  // 实验 clone（目录或文件）
  const cloneRoot = options.cloneRoot ?? null
  const cloneCandidates = asStringArray(options.clonePaths, 'clonePaths')
    .map((path) => assertSafeTarget(path, { dbPath: dbAbs, guardRoot: cloneRoot, role: 'clonePath' }))
  for (const abs of cloneCandidates) {
    if (isProtectedPath(abs, guardCtx)) fail('UNSAFE_PATH', `clonePath:PROTECTED_PATH:${abs}`)
  }
  addFileGroup('experiment_clone', cloneCandidates, '实验 clone')

  // 可触达的 DSH 会话
  const sessionRoot = options.sessionRoot ?? null
  const activeSessionIds = new Set(asStringArray(options.activeSessionIds, 'activeSessionIds'))
  const sessionEntries = []
  for (const path of asStringArray(options.sessionPaths, 'sessionPaths')) {
    const abs = assertSafeTarget(path, { dbPath: dbAbs, guardRoot: sessionRoot, role: 'sessionPath' })
    if (isProtectedPath(abs, guardCtx)) fail('UNSAFE_PATH', `sessionPath:PROTECTED_PATH:${abs}`)
    const sessionId = options.sessionIdByPath?.[path] ?? abs.split(sep).pop()
    sessionEntries.push({ sessionId, path: abs })
  }
  for (const found of discoverDshSessionPaths({ root: sessionRoot, sessionIds: options.sessionIds })) {
    if (!found.path) {
      sessionEntries.push({ sessionId: found.id, path: null })
      continue
    }
    const abs = assertSafeTarget(found.path, { dbPath: dbAbs, guardRoot: sessionRoot, role: 'sessionPath' })
    sessionEntries.push({ sessionId: found.id, path: abs })
  }
  {
    const sorted = [...sessionEntries].sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)) || String(a.path).localeCompare(String(b.path)))
    let index = 0
    for (const entry of sorted) {
      const id = entry.sessionId ?? `session-${index}`
      const dedupeKey = entry.path ?? `absent:${id}`
      if (seenPaths.has(dedupeKey)) continue
      if (entry.path) {
        if (isProtectedPath(entry.path, guardCtx)) continue
        seenPaths.add(dedupeKey)
        const measured = measurePath(entry.path)
        items.push({
          id: `dsh_session:${id}`, category: 'dsh_session', copyClass: 'local', kind: measured.kind ?? 'dir',
          label: 'DSH 会话', sessionId: id, active: activeSessionIds.has(id),
          path: entry.path, exists: measured.exists, bytes: measured.bytes, checked: false,
          plan: 'delete', state: measured.exists ? 'planned' : 'absent',
        })
      } else {
        seenPaths.add(dedupeKey)
        items.push({
          id: `dsh_session:${id}`, category: 'dsh_session', copyClass: 'local', kind: 'dir',
          label: 'DSH 会话（未找到/不可触达）', sessionId: id, active: false,
          path: null, exists: false, bytes: 0, checked: false,
          plan: 'delete', state: 'absent',
        })
      }
      index += 1
    }
  }

  // 明确保留项（例如密钥、用户指定保留文件）
  let keepIndex = 0
  for (const path of keepPaths) {
    const abs = resolve(path)
    const measured = measurePath(abs)
    items.push({
      id: `kept:${keepIndex++}`, category: 'kept', copyClass: 'local', kind: measured.kind ?? 'file',
      label: '保留（不删除）', path: abs, exists: measured.exists, bytes: measured.bytes,
      checked: true, plan: 'keep', state: 'kept', reason: 'KEPT_BY_DESIGN',
    })
  }

  // 不可控副本
  for (const entry of DEFAULT_UNCONTROLLED) addUncontrolled(entry.id, entry.reason, entry.label)
  const sessionsEnumerated = options.dshSessionsEnumerated ?? (
    asStringArray(options.sessionPaths, 'sessionPaths').length > 0 || asStringArray(options.sessionIds, 'sessionIds').length > 0
  )
  if (!sessionsEnumerated) addUncontrolled('dsh-reachable-sessions', 'NOT_ENUMERATED', '未登记/未枚举的 DSH 会话')
  const backupFilesEnumerated = backupCandidates.length > 0
  if (!backupFilesEnumerated) addUncontrolled('backups-not-enumerated', 'NOT_ENUMERATED', '未登记位置的备份/生命包')
  for (const extra of Array.isArray(options.uncontrolled) ? options.uncontrolled : []) {
    if (typeof extra === 'string') addUncontrolled(extra, 'CALLER_REPORTED', extra)
    else if (isPlainObject(extra) && typeof extra.id === 'string') {
      addUncontrolled(extra.id, typeof extra.reason === 'string' ? extra.reason : 'CALLER_REPORTED', typeof extra.label === 'string' ? extra.label : extra.id)
    }
  }

  const localItems = items.filter((item) => item.copyClass === 'local')
  const digest = sha256Hex(JSON.stringify({
    subjectId,
    items: localItems.map((item) => ({
      id: item.id, category: item.category, kind: item.kind, plan: item.plan,
      ref: sha256Hex(item.path ?? item.storage ?? ''),
      bytes: item.bytes ?? null, rows: item.rows ?? null,
    })).sort((a, b) => a.id.localeCompare(b.id)),
    uncontrolled: uncontrolled.map((entry) => entry.id).sort(),
  }))

  const planned = localItems.filter((item) => item.plan !== 'keep' && item.exists)
  return {
    schema: DELETE_INVENTORY_SCHEMA,
    generatedAt,
    subjectId,
    dbPath: dbAbs,
    dbExists: inspection.exists,
    dbReadable: inspection.readable,
    dbError: inspection.error,
    counts: inspection.counts,
    fts5: inspection.fts5,
    tables: inspection.tables,
    items,
    local: localItems,
    uncontrolled,
    digest,
    totals: {
      items: items.length,
      local: localItems.length,
      deletableExisting: planned.length,
      deletableBytes: planned.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
      uncontrolled: uncontrolled.length,
    },
  }
}

function compactCounts(counts = {}) {
  const keys = [
    'subjects', 'episodes', 'fts_rows', 'encoding_candidates', 'diary_entries', 'reflections',
    'self_state_versions', 'recall_traces', 'sandbox_items', 'habit_patterns', 'audit_log', 'state_versions',
    'memory_entries', 'embeddings', 'sleep_runs', 'process_runs', 'process_queue', 'process_state',
    'affect_markers', 'relationship_evidence',
  ]
  return Object.fromEntries(keys.map((key) => [key, counts[key] ?? 0]))
}

/**
 * 只读读取墓碑账本（fail-closed：缺失、损坏、HWM 不一致、序号断档都抛错）。
 * 返回按 seq 升序的对象数组 [{ seq, ...body }]。
 */
export function readLedgerEntries({ ledgerPath, hwmPath } = {}) {
  if (typeof ledgerPath !== 'string' || typeof hwmPath !== 'string') fail('INVALID_ARGS', 'ledgerPath and hwmPath are required')
  if (!existsSync(ledgerPath)) fail('LEDGER_UNREADABLE', `ledger missing: ${ledgerPath}`)
  if (!existsSync(hwmPath)) fail('LEDGER_UNREADABLE', `hwm missing: ${hwmPath}`)
  const hwmRaw = readFileSync(hwmPath, 'utf8').trim()
  const hwm = Number(hwmRaw)
  if (!Number.isSafeInteger(hwm) || hwm < 0) fail('LEDGER_UNREADABLE', `hwm invalid: ${hwmRaw}`)
  let db
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
  } catch (error) {
    fail('LEDGER_UNREADABLE', `cannot open ledger: ${error.message}`)
  }
  try {
    let rows
    try {
      rows = db.prepare('SELECT seq, body FROM ledger ORDER BY seq').all()
    } catch (error) {
      fail('LEDGER_UNREADABLE', `cannot read ledger: ${error.message}`)
    }
    if (rows.length !== hwm) fail('LEDGER_INCONSISTENT', `ledger rows=${rows.length} hwm=${hwm}`)
    for (let index = 0; index < rows.length; index += 1) {
      if (rows[index].seq !== index + 1) fail('LEDGER_INCONSISTENT', `ledger gap at row ${index + 1} (seq=${rows[index].seq})`)
    }
    return rows.map((row) => {
      let body
      try { body = JSON.parse(row.body) } catch { body = { kind: 'unparsed', raw_unavailable: true } }
      return isPlainObject(body) ? { seq: row.seq, ...body } : { seq: row.seq, kind: 'unparsed', value: body }
    })
  } finally {
    try { db.close() } catch {}
  }
}

function writeReceiptFile(receiptPath, receipt) {
  const dir = dirname(receiptPath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${receiptPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`)
  chmodSync(tmp, 0o600)
  const fd = openSync(tmp, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, receiptPath)
}

function summarizeLocal(items) {
  const local = items.filter((item) => item.copyClass === 'local')
  const deletable = local.filter((item) => item.plan !== 'keep')
  return {
    planned: deletable.filter((item) => item.exists).length,
    deleted: deletable.filter((item) => item.state === 'deleted').map((item) => item.id),
    absent: deletable.filter((item) => item.state === 'absent').map((item) => item.id),
    failed: deletable.filter((item) => item.state === 'failed' || item.state === 'blocked').map((item) => item.id),
    kept: local.filter((item) => item.plan === 'keep').map((item) => ({ id: item.id, path: item.path, reason: item.reason ?? 'KEPT_BY_DESIGN' })),
  }
}

const DELETE_AUTHORIZATION_ACTION = 'deleted'

/**
 * S1 (C-08 live binding): read the live lifecycle (state/epoch) for the subject
 * from the database that is about to be deleted. Read-only: never creates the
 * database, never writes, never defaults the epoch.
 */
export function readLifecycleSnapshot(dbPath, subjectId = 'default') {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    throw new DeleteInventoryError('DELETE_LIFECYCLE_UNAVAILABLE', 'dbPath is required to read the live lifecycle')
  }
  if (typeof subjectId !== 'string' || subjectId.trim().length === 0) {
    throw new DeleteInventoryError('DELETE_LIFECYCLE_UNAVAILABLE', 'subjectId is required to read the live lifecycle')
  }
  if (!existsSync(dbPath)) {
    throw new DeleteInventoryError('DELETE_LIFECYCLE_UNAVAILABLE', `database not found: ${dbPath}`)
  }
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    throw new DeleteInventoryError('DELETE_LIFECYCLE_UNAVAILABLE', `cannot open database for live lifecycle check: ${error.message}`)
  }
  try {
    let row
    try {
      row = db.prepare('SELECT subject_id, state, epoch FROM lifecycle_states WHERE subject_id = ?').get(subjectId)
    } catch (error) {
      throw new DeleteInventoryError('DELETE_LIFECYCLE_UNAVAILABLE', `cannot read live lifecycle: ${error.message}`)
    }
    if (!row) {
      throw new DeleteInventoryError(
        'DELETE_LIFECYCLE_MISSING',
        `no lifecycle row for subject ${subjectId}; C-08 delete requires the live lifecycle epoch`,
      )
    }
    const epoch = Number(row.epoch)
    if (!Number.isSafeInteger(epoch) || epoch < 0) {
      throw new DeleteInventoryError('DELETE_LIFECYCLE_INVALID', `live lifecycle epoch is invalid: ${row.epoch}`)
    }
    return { subjectId, state: String(row.state), epoch }
  } finally {
    try { db.close() } catch {}
  }
}

function grantedTargetsOf(row) {
  if (!row) return []
  let parsed = []
  if (Array.isArray(row.targets)) parsed = row.targets
  else if (typeof row.targets_json === 'string') {
    try { parsed = JSON.parse(row.targets_json) } catch { parsed = [] }
  }
  return Array.isArray(parsed) ? parsed.filter((target) => typeof target === 'string' && target.length > 0) : []
}

/**
 * C-08 execution binding for destructive deletion. The caller must name the
 * owner authorization AND the execution session/epoch it was bound to; every
 * check runs before inventory/ledger/file work starts.
 */
function resolveDeleteAuthorization(options, subjectId, now) {
  const validator = options.authorizationValidator ?? options.governance ?? null
  const authorizationRef = typeof options.authorizationRef === 'string' && options.authorizationRef.trim().length > 0
    ? options.authorizationRef.trim() : null
  const sessionRef = typeof options.sessionRef === 'string' && options.sessionRef.trim().length > 0
    ? options.sessionRef.trim() : null
  const epoch = Number.isSafeInteger(options.epoch) ? options.epoch : null
  const scope = isPlainObject(options.scope) ? options.scope : { action: DELETE_AUTHORIZATION_ACTION }
  const targets = Array.isArray(options.targets) ? options.targets : null
  const idempotencyKey = typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim().length > 0
    ? options.idempotencyKey.trim() : null

  // G3: the library is fail-closed. Without a governance validator nothing can
  // verify a C-08 owner authorization, so deletion is refused; the explicit
  // `allowUnauthenticated: true` escape hatch exists only for internal tests
  // that exercise the tombstone/inventory mechanics (never for the UI/CLI).
  if (validator === null && options.allowUnauthenticated !== true) {
    throw new DeleteInventoryError(
      'DELETE_AUTHORIZATION_REQUIRED',
      'no governance authorization validator was supplied; deletion refused (allowUnauthenticated:true is reserved for explicit internal tests)',
    )
  }

  let liveEpoch = null
  let liveState = null

  if (validator !== null) {
    const missing = []
    if (!authorizationRef) missing.push('authorizationRef')
    if (!sessionRef) missing.push('sessionRef')
    if (epoch === null || epoch < 0) missing.push('epoch')
    if (missing.length > 0) {
      throw new DeleteInventoryError(
        'DELETE_AUTHORIZATION_REQUIRED',
        `C-08 owner authorization requires explicit execution binding: ${missing.join(', ')}`,
      )
    }
    if (typeof validator.isAuthorizationValid !== 'function') {
      throw new DeleteInventoryError(
        'DELETE_AUTHORIZATION_UNAVAILABLE',
        'governance authorization validator is unavailable; deletion refused',
      )
    }

    // S1: bind the execution epoch to the live lifecycle. A caller-chosen old
    // epoch (with a matching old grant) must never authorize a delete after the
    // lifecycle advanced, and the grantor epoch must equal the live epoch too.
    // `allowLifecycleUnavailable` exists only for idempotent replay detection
    // after the target db is already gone (no deletion happens on replay).
    //
    // N1 (TOCTOU): `options.liveLifecycle` is what the UI/CLI read BEFORE
    // acquiring the writer lease; the delete itself runs while the caller holds
    // that lease, so the live lifecycle must be re-read here from the database.
    // A supplied snapshot is only a claim: if it no longer matches the current
    // state/epoch (another writer advanced the lifecycle in between), the
    // deletion is refused. The request epoch is then checked against the
    // freshly read live epoch, never against the stale snapshot.
    let lifecycleVerified = true
    let live = null
    try {
      live = readLifecycleSnapshot(options.dbPath, subjectId)
    } catch (error) {
      if (options.allowLifecycleUnavailable === true && error?.code === 'DELETE_LIFECYCLE_UNAVAILABLE') {
        lifecycleVerified = false
      } else {
        throw error
      }
    }
    if (lifecycleVerified) {
      liveEpoch = Number(live?.epoch)
      liveState = typeof live?.state === 'string' ? live.state : null
      if (liveState === null || !Number.isSafeInteger(liveEpoch) || liveEpoch < 0) {
        throw new DeleteInventoryError('DELETE_LIFECYCLE_INVALID', 'live lifecycle is missing a valid state/epoch; deletion refused')
      }
      const supplied = options.liveLifecycle
      if (supplied !== undefined && supplied !== null) {
        const suppliedEpoch = Number(supplied?.epoch)
        const suppliedState = typeof supplied?.state === 'string' ? supplied.state : null
        if (suppliedEpoch !== liveEpoch || suppliedState !== liveState) {
          throw new DeleteInventoryError(
            'DELETE_AUTHORIZATION_EPOCH_MISMATCH',
            `lifecycle snapshot supplied by the caller (${suppliedState ?? 'missing'}@${supplied?.epoch ?? 'missing'}) does not match the current live lifecycle (${liveState}@${liveEpoch}); deletion refused`,
          )
        }
      }
      if (liveState === 'deleted') {
        throw new DeleteInventoryError('DELETE_LIFECYCLE_STATE_REFUSED', 'the subject lifecycle is already deleted; nothing to delete')
      }
      if (epoch !== liveEpoch) {
        throw new DeleteInventoryError(
          'DELETE_AUTHORIZATION_EPOCH_MISMATCH',
          `execution epoch ${epoch} does not match the live lifecycle epoch ${liveEpoch}; deletion refused`,
        )
      }
    }

    let row = null
    if (typeof validator.getOwnerAuthorization === 'function') {
      try { row = validator.getOwnerAuthorization(authorizationRef) } catch { row = null }
    }
    // G2: a target-bound authorization must not be usable by omitting targets.
    // `isAuthorizationValid(..., targets: null)` skips the target check, so the
    // binding is enforced here (aligned with restore-package).
    let targetFailure = null
    if (row !== null) {
      const grantedTargets = grantedTargetsOf(row)
      if (grantedTargets.length > 0) {
        if (!Array.isArray(targets) || targets.length === 0) {
          targetFailure = 'DELETE_AUTHORIZATION_TARGETS_REQUIRED'
        } else if (!targets.every((target) => grantedTargets.includes(target))) {
          targetFailure = 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'
        }
      } else if (Array.isArray(targets) && targets.length > 0) {
        targetFailure = 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'
      }
    }
    const idempotencyFailure = row !== null && idempotencyKey !== null
      && row.idempotency_key !== null && row.idempotency_key !== undefined
      && row.idempotency_key !== idempotencyKey
    let valid = false
    try {
      valid = validator.isAuthorizationValid(authorizationRef, {
        subjectId,
        action: DELETE_AUTHORIZATION_ACTION,
        now,
        sessionRef,
        epoch,
        scope,
        targets,
        idempotencyKey,
      }) === true
    } catch {
      valid = false
    }
    if (valid && targetFailure !== null) valid = false
    if (valid && idempotencyFailure) valid = false
    if (!valid) {
      let code = 'DELETE_AUTHORIZATION_INVALID'
      let reason = 'owner authorization is missing, expired, revoked or out of scope'
      if (row !== null) {
        if (row.revoked_at !== null && row.revoked_at !== undefined) {
          code = 'DELETE_AUTHORIZATION_REVOKED'
          reason = 'owner authorization was revoked'
        } else if (row.expires_at === null || row.expires_at === undefined || row.expires_at <= now) {
          code = 'DELETE_AUTHORIZATION_EXPIRED'
          reason = 'owner authorization has expired'
        } else if (row.grantor_session_ref !== sessionRef) {
          code = 'DELETE_AUTHORIZATION_SESSION_MISMATCH'
          reason = 'owner authorization was granted for a different execution session'
        } else if (row.grantor_epoch !== epoch) {
          code = 'DELETE_AUTHORIZATION_EPOCH_MISMATCH'
          reason = 'owner authorization was granted for a different execution epoch'
        } else if (row.subject_id !== subjectId || row.action !== DELETE_AUTHORIZATION_ACTION) {
          code = 'DELETE_AUTHORIZATION_INVALID'
          reason = 'owner authorization does not cover this subject/action'
        } else if (targetFailure !== null) {
          code = targetFailure
          reason = targetFailure === 'DELETE_AUTHORIZATION_TARGETS_REQUIRED'
            ? 'owner authorization is bound to targets; deletion must name the execution targets'
            : 'owner authorization targets do not cover the deletion targets'
        } else if (idempotencyFailure) {
          code = 'DELETE_AUTHORIZATION_IDEMPOTENCY_MISMATCH'
          reason = 'owner authorization is bound to a different idempotency key'
        }
      } else if (typeof validator.getOwnerAuthorization === 'function') {
        code = 'DELETE_AUTHORIZATION_NOT_FOUND'
        reason = 'authorization_ref is not present in the governance ledger'
      }
      throw new DeleteInventoryError(code, `${reason}; deletion refused`, null)
    }
  }

  return {
    ref: authorizationRef,
    sessionRef,
    epoch,
    scope,
    targets,
    idempotencyKey,
    verified: validator !== null && authorizationRef !== null,
    source: validator !== null ? 'governance-ledger' : 'caller-supplied',
    unauthenticated: validator === null,
    liveEpoch,
    liveState,
  }
}

function duplicateReceipt({ subjectId, reason, now, authorization, prior, ledgerAbs, hwmAbs }) {
  const receipt = {
    schema: DELETE_RECEIPT_SCHEMA,
    receiptId: `delete-receipt:duplicate:${prior.receipt_id ?? prior.entry_id ?? randomUUID()}`,
    action: 'delete',
    subjectId,
    reason,
    startedAt: prior.at ?? now(),
    completedAt: now(),
    status: 'duplicate',
    ok: true,
    duplicate: true,
    idempotentReplay: true,
    idempotencyKey: authorization.idempotencyKey,
    duplicateOf: {
      kind: prior.kind ?? null,
      seq: prior.seq ?? null,
      entryId: prior.entry_id ?? null,
      receiptId: prior.receipt_id ?? null,
      status: prior.status ?? null,
      at: prior.at ?? null,
    },
    ledger: {
      ledgerPath: ledgerAbs, hwmPath: hwmAbs,
      tombstoneSeq: prior.kind === 'tombstone' ? prior.seq ?? null : null,
      pendingSeq: null, doneSeq: null, receiptSeq: prior.kind === 'delete_receipt' ? prior.seq ?? null : null,
      finalized: true, duplicate: true,
    },
    local: null,
    physical: null,
    uncontrolled: [],
    verification: null,
    claims: { fullyErased: false, statement: NO_FULL_ERASE_STATEMENT },
    failures: [],
    warnings: [{ code: 'IDEMPOTENT_REPLAY', message: 'same idempotencyKey already executed; no deletion was repeated' }],
  }
  attachReceiptAuthorization(receipt, authorization)
  return receipt
}

function attachReceiptAuthorization(receipt, authorization) {
  const { ref, sessionRef, epoch, scope, targets, idempotencyKey, verified, source, unauthenticated, liveEpoch, liveState } = authorization
  receipt.authorizationRef = ref ?? null
  receipt.authorization = {
    ref: ref ?? null,
    sessionRef: sessionRef ?? null,
    epoch: epoch ?? null,
    scope: scope ?? null,
    targets: targets ?? null,
    idempotencyKey: idempotencyKey ?? null,
    verified: verified === true,
    source,
    unauthenticated: unauthenticated === true,
    liveEpoch: liveEpoch ?? null,
    liveState: liveState ?? null,
  }
}

/**
 * Validate only the C-08 delete authorization (no file/ledger operation).
 * Exported so the CLI can fail closed before acquiring the writer lease.
 */
export function assertDeleteAuthorization(options = {}) {
  if (!isPlainObject(options)) fail('INVALID_ARGS', 'options must be an object')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  return resolveDeleteAuthorization(options, options.subjectId ?? 'default', now())
}

/**
 * 执行删除：先墓碑，再物理清理，最后回执。返回完整回执（失败不抛出，ok=false）。
 * 只有“墓碑还没写下 / 账本不可用 / 路径不安全”才抛错（此时没有任何文件被删）。
 */
export function executeDeleteInventory(options = {}) {
  if (!isPlainObject(options)) fail('INVALID_ARGS', 'options must be an object')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const subjectId = options.subjectId ?? 'default'
  const reason = options.reason ?? 'user_delete'
  if (!REASON_PATTERN.test(reason)) fail('INVALID_ARGS', 'reason must be a short code (<=64 chars, [A-Za-z0-9_.:-])')
  const { ledgerPath, hwmPath } = options
  if (typeof ledgerPath !== 'string' || typeof hwmPath !== 'string') fail('INVALID_ARGS', 'ledgerPath and hwmPath are required')
  const ledgerAbs = resolve(ledgerPath)
  const hwmAbs = resolve(hwmPath)
  const receiptPath = options.receiptPath ? resolve(options.receiptPath) : null

  // 0a. Idempotent replay after the target database is already gone: the live
  //     lifecycle no longer exists, but a replay deletes nothing. It is allowed
  //     ONLY when (i) the append-only deletion ledger already holds the
  //     idempotencyKey's tombstone/receipt and (ii) the authorizer still
  //     validates the authorization row for this request context. No file or
  //     ledger write happens on this path.
  if (typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim().length > 0) {
    let prior = null
    try {
      const events = readLedgerEntries({ ledgerPath: ledgerAbs, hwmPath: hwmAbs })
      prior = events.find((event) => event && event.idempotency_key === options.idempotencyKey.trim()
        && (event.kind === 'tombstone' || event.kind === 'delete_receipt')) ?? null
    } catch {
      prior = null
    }
    if (prior) {
      const replayAuthorization = resolveDeleteAuthorization(
        { ...options, allowLifecycleUnavailable: true },
        subjectId,
        now(),
      )
      return duplicateReceipt({ subjectId, reason, now, authorization: replayAuthorization, prior, ledgerAbs, hwmAbs })
    }
  }

  // 0. C-08 owner authorization (when a governance validator is supplied).
  //    Runs before inventory, ledger open or any file operation: a refusal
  //    leaves the database, backups and tombstone ledger untouched.
  const authorization = resolveDeleteAuthorization(options, subjectId, now())

  // 0b. Idempotent replay: the same idempotencyKey must never delete twice.
  //     Look only at the append-only deletion ledger (read-only).
  if (authorization.idempotencyKey) {
    let prior = null
    try {
      const events = readLedgerEntries({ ledgerPath: ledgerAbs, hwmPath: hwmAbs })
      prior = events.find((event) => event && event.idempotency_key === authorization.idempotencyKey
        && (event.kind === 'tombstone' || event.kind === 'delete_receipt')) ?? null
    } catch {
      prior = null
    }
    if (prior) return duplicateReceipt({ subjectId, reason, now, authorization, prior, ledgerAbs, hwmAbs })
  }

  // 1. 只读盘点 + 路径校验（失败则什么都没删）
  const inventory = buildDeleteInventory({ ...options, subjectId, ledgerPath: ledgerAbs, hwmPath: hwmAbs, now })
  const localItems = inventory.items.filter((item) => item.copyClass === 'local')
  if (receiptPath) {
    for (const item of localItems) {
      if (item.kind === 'dir' && item.plan === 'delete' && item.path && isInsideOrEqual(item.path, receiptPath)) {
        fail('INVALID_ARGS', `receiptPath must not be inside a directory scheduled for deletion: ${item.path}`)
      }
    }
  }

  // 2. 打开账本（不可读 / HWM 不一致 → fail-closed，不删任何东西）
  let ledger
  try {
    ledger = new Ledger(ledgerAbs, hwmAbs)
  } catch (error) {
    throw new DeleteInventoryError('LEDGER_UNREADABLE', `tombstone ledger unavailable, deletion refused: ${error.message}`)
  }

  const startedAt = now()
  const countsForLedger = compactCounts(inventory.counts)
  const plannedItems = localItems.filter((item) => item.plan !== 'keep' && item.kind !== 'db_scope' && item.exists)
  const plannedBytes = localItems.reduce((sum, item) => sum + (item.plan === 'keep' ? 0 : item.bytes ?? 0), 0)

  // 3. 先墓碑：成功持久化之前绝不清理任何东西
  const tombstoneEvent = {
    kind: 'tombstone',
    schema: DELETE_EVENT_SCHEMA,
    entry_id: randomUUID(),
    target_ref: `subject:${subjectId}`,
    target_kinds: [...TOMBSTONE_TARGET_KINDS],
    scope: 'all_local_copies',
    subject_id: subjectId,
    reason,
    at: startedAt,
    db: inventory.dbPath,
    counts: countsForLedger,
    inventory_digest: inventory.digest,
    inventory_count: inventory.local.filter((item) => item.plan !== 'keep').length,
    authority: 'owner',
    derived_from: [],
    ...(authorization.ref ? {
      authorization_ref: authorization.ref,
      authorization_session_ref: authorization.sessionRef,
      authorization_epoch: authorization.epoch,
      authorization_source: authorization.source,
      authorization_live_epoch: authorization.liveEpoch ?? null,
    } : {}),
    ...(authorization.idempotencyKey ? { idempotency_key: authorization.idempotencyKey } : {}),
  }
  let tombstoneSeq
  try {
    tombstoneSeq = ledger.append(JSON.stringify(tombstoneEvent))
  } catch (error) {
    try { ledger.close() } catch {}
    throw new DeleteInventoryError('TOMBSTONE_FAILED', `cannot persist tombstone, deletion refused: ${error.message}`)
  }

  const receipt = {
    schema: DELETE_RECEIPT_SCHEMA,
    receiptId: `delete-receipt:${randomUUID()}`,
    action: 'delete',
    subjectId,
    reason,
    startedAt,
    completedAt: null,
    status: 'in_progress',
    ok: false,
    ledger: {
      ledgerPath: ledgerAbs, hwmPath: hwmAbs,
      tombstoneSeq, pendingSeq: null, doneSeq: null, receiptSeq: null, finalized: false,
    },
    logical: {
      kind: 'tombstone', seq: tombstoneSeq, targetRef: `subject:${subjectId}`,
      at: startedAt, inventoryDigest: inventory.digest,
    },
    inventory: {
      schema: inventory.schema, generatedAt: inventory.generatedAt, digest: inventory.digest,
      dbPath: inventory.dbPath, dbReadable: inventory.dbReadable,
      counts: countsForLedger, items: inventory.items, totals: inventory.totals,
    },
    local: null,
    physical: null,
    uncontrolled: inventory.uncontrolled,
    verification: null,
    claims: { fullyErased: false, statement: NO_FULL_ERASE_STATEMENT },
    failures: [],
    warnings: [],
  }
  attachReceiptAuthorization(receipt, authorization)
  const recordFailure = (entry) => {
    receipt.failures.push({ at: now(), ...entry })
  }

  if (typeof options.onTombstoned === 'function') {
    try { options.onTombstoned({ seq: tombstoneSeq, inventory, receipt }) } catch {}
  }

  // 4. 记录 physical_cleanup pending；写不进去则停止清理（fail-closed）
  const pendingEvent = {
    kind: 'physical_cleanup',
    schema: DELETE_EVENT_SCHEMA,
    entry_id: randomUUID(),
    status: 'pending',
    target_ref: `subject:${subjectId}`,
    subject_id: subjectId,
    reason,
    at: now(),
    db: inventory.dbPath,
    inventory_digest: inventory.digest,
    planned: { items: plannedItems.length, bytes: plannedBytes },
    tombstone_seq: tombstoneSeq,
    ...(authorization.ref ? { authorization_ref: authorization.ref } : {}),
    ...(authorization.idempotencyKey ? { idempotency_key: authorization.idempotencyKey } : {}),
  }
  try {
    receipt.ledger.pendingSeq = ledger.append(JSON.stringify(pendingEvent))
  } catch (error) {
    try { ledger.close() } catch {}
    recordFailure({ stage: 'ledger_physical_pending', code: 'PHYSICAL_CLEANUP_NOT_RECORDED', message: error.message })
    receipt.status = 'failed'
    receipt.completedAt = now()
    receipt.local = summarizeLocal(inventory.items)
    receipt.physical = { kind: 'physical_cleanup', state: 'pending', started: false, bytesReclaimed: 0, removed: [], remaining: plannedItems.map((item) => item.id) }
    receipt.verification = { checkedAt: now(), dbAbsent: !inventory.dbExists, verifiedAbsent: [], remaining: plannedItems.map((item) => item.id) }
    throw new DeleteInventoryError('PHYSICAL_CLEANUP_NOT_RECORDED', 'tombstone persisted but cleanup was not started', receipt)
  }

  // 5. 物理清理（逐项执行 + 逐项核验）
  let bytesReclaimed = 0
  for (const item of localItems) {
    if (item.plan === 'keep' || item.kind === 'db_scope') continue
    if (!item.exists) { item.state = 'absent'; continue }
    if (item.active) {
      item.state = 'blocked'
      item.error = 'ACTIVE_SESSION'
      recordFailure({ id: item.id, category: item.category, path: item.path, code: 'ACTIVE_SESSION', message: 'active DSH session must not be physically removed' })
      continue
    }
    try {
      rmSync(item.path, { recursive: true, force: true })
      if (lstatOrNull(item.path) !== null) throw new Error('path still exists after rmSync')
      item.state = 'deleted'
      item.verifiedAbsent = true
      bytesReclaimed += item.bytes ?? 0
    } catch (error) {
      item.state = 'failed'
      item.error = 'DELETE_FAILED'
      recordFailure({ id: item.id, category: item.category, path: item.path, code: 'DELETE_FAILED', message: error.message })
    }
  }

  // 6. 库内数据范围：以 life.db 文件是否真的消失为准
  const dbAbsent = lstatOrNull(inventory.dbPath) === null
  for (const item of localItems.filter((entry) => entry.kind === 'db_scope')) {
    if (dbAbsent) {
      if (item.state !== 'absent') { item.state = 'deleted'; item.verifiedAbsent = true }
    } else if (!inventory.dbExists) {
      item.state = 'absent'
    } else {
      item.state = 'failed'
      item.error = 'DB_FILE_REMAINS'
      recordFailure({ id: item.id, category: item.category, path: inventory.dbPath, code: 'DB_FILE_REMAINS', message: 'life.db still present; scoped data not physically removed' })
    }
  }

  // 7. 复核：所有原本存在的本地目标是否真的不见了
  const remaining = []
  for (const item of localItems) {
    if (item.plan === 'keep') continue
    if (item.kind === 'db_scope') continue
    if (!item.exists) continue
    if (lstatOrNull(item.path) !== null) {
      remaining.push(item.id)
      if (item.state === 'deleted') {
        item.state = 'failed'
        item.error = 'STILL_PRESENT'
        recordFailure({ id: item.id, category: item.category, path: item.path, code: 'STILL_PRESENT', message: 'path reappeared/remained after cleanup' })
      }
    } else if (item.state !== 'deleted' && item.state !== 'blocked') {
      item.state = 'deleted'
      item.verifiedAbsent = true
    }
  }
  if (!dbAbsent) {
    for (const scope of localItems.filter((entry) => entry.kind === 'db_scope')) remaining.push(scope.id)
  }

  const after = dbAbsent ? null : inspectLifeDb(inventory.dbPath)
  const dbCountsAfter = after && after.readable ? compactCounts(after.counts) : null
  const afterCounts = after && after.readable ? after.counts : null
  const v4Tables = ['memory_entries', 'embeddings', 'embedding_meta', 'sleep_runs', 'sleep_preimages', 'sleep_watermarks']
  const v4TablesAbsent = dbAbsent
    ? { ...Object.fromEntries(v4Tables.map((table) => [table, true])), episodes_fts_tokens: true, memory_entries_fts: true }
    : {
      ...Object.fromEntries(v4Tables.map((table) => [table, afterCounts ? (afterCounts[table] ?? 0) === 0 : null])),
      episodes_fts_tokens: after?.readable ? (after.fts5.tokensRows ?? 0) === 0 : null,
      memory_entries_fts: after?.readable ? (after.fts5.entryFtsRows ?? 0) === 0 : null,
    }
  const v5Tables = ['process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence']
  const v5TablesAbsent = dbAbsent
    ? Object.fromEntries(v5Tables.map((table) => [table, true]))
    : Object.fromEntries(v5Tables.map((table) => [table, afterCounts ? (afterCounts[table] ?? 0) === 0 : null]))
  const verification = {
    checkedAt: now(),
    dbAbsent,
    walAbsent: lstatOrNull(`${inventory.dbPath}-wal`) === null,
    shmAbsent: lstatOrNull(`${inventory.dbPath}-shm`) === null,
    journalAbsent: lstatOrNull(`${inventory.dbPath}-journal`) === null,
    fts5Absent: dbAbsent ? true : (dbCountsAfter ? (after.fts5.rows ?? 0) === 0 : null),
    // v0.8 derived/entry indexes: the same physical-delete verification as the
    // legacy FTS table, plus the v4 tables (none may survive a completed delete).
    fts5TokensAbsent: dbAbsent ? true : (after?.readable ? (after.fts5.tokensRows ?? 0) === 0 : null),
    entriesFtsAbsent: dbAbsent ? true : (after?.readable ? (after.fts5.entryFtsRows ?? 0) === 0 : null),
    v4TablesAbsent,
    v5TablesAbsent,
    tablesAbsent: dbAbsent ? { recall_traces: true, diary_entries: true, reflections: true, sandbox_items: true } : {
      recall_traces: dbCountsAfter ? dbCountsAfter.recall_traces === 0 : null,
      diary_entries: dbCountsAfter ? dbCountsAfter.diary_entries === 0 : null,
      reflections: dbCountsAfter ? dbCountsAfter.reflections === 0 : null,
      sandbox_items: dbCountsAfter ? dbCountsAfter.sandbox_items === 0 : null,
    },
    remaining,
    remainingDbCounts: dbCountsAfter,
    verifiedAbsent: localItems.filter((item) => item.state === 'deleted' || item.state === 'absent').map((item) => item.id),
  }

  const localSummary = summarizeLocal(inventory.items)
  const failureIds = new Set(receipt.failures.map((entry) => entry.id).filter(Boolean))
  const failedItems = localItems.filter((item) => item.state === 'failed' || item.state === 'blocked' || failureIds.has(item.id) || item.error)
  const physicalState = failedItems.length === 0 && remaining.length === 0 ? 'done' : 'failed'
  let status
  if (failedItems.length === 0 && remaining.length === 0) status = 'complete'
  else if (localSummary.deleted.length > 0) status = 'partial'
  else status = 'failed'
  const ok = status === 'complete'

  receipt.local = localSummary
  receipt.physical = {
    kind: 'physical_cleanup',
    state: physicalState,
    removed: localSummary.deleted,
    remaining,
    bytesReclaimed,
    failureCount: failedItems.length,
  }
  receipt.verification = verification
  receipt.status = status
  receipt.ok = ok
  receipt.completedAt = now()

  // 8. 追加 done/failed 与 delete_receipt；写不进账本就不算成功（fail-closed）
  const removedIds = [...localSummary.deleted].slice(0, 200)
  let finalizeError = null
  if (status === 'complete' || status === 'partial' || status === 'failed') {
    try {
      receipt.ledger.doneSeq = ledger.append(JSON.stringify({
        kind: 'physical_cleanup',
        schema: DELETE_EVENT_SCHEMA,
        entry_id: randomUUID(),
        status: physicalState,
        target_ref: `subject:${subjectId}`,
        subject_id: subjectId,
        reason,
        at: now(),
        db: inventory.dbPath,
        tombstone_seq: tombstoneSeq,
        pending_seq: receipt.ledger.pendingSeq,
        removed: removedIds,
        removed_total: localSummary.deleted.length,
        failed: failedItems.length,
        remaining: remaining.length,
        bytes: bytesReclaimed,
        verified_absent: verification.verifiedAbsent.length,
        ...(authorization.ref ? { authorization_ref: authorization.ref } : {}),
        ...(authorization.idempotencyKey ? { idempotency_key: authorization.idempotencyKey } : {}),
      }))
    } catch (error) { finalizeError = error }
  }
  if (!finalizeError) {
    try {
      receipt.ledger.receiptSeq = ledger.append(JSON.stringify({
        kind: 'delete_receipt',
        schema: DELETE_EVENT_SCHEMA,
        entry_id: randomUUID(),
        receipt_id: receipt.receiptId,
        target_ref: `subject:${subjectId}`,
        subject_id: subjectId,
        reason,
        at: now(),
        db: inventory.dbPath,
        status,
        ok,
        counts: countsForLedger,
        removed: removedIds,
        removed_total: localSummary.deleted.length,
        absent: localSummary.absent.length,
        failed: failedItems.length,
        remaining: remaining.length,
        uncontrolled: inventory.uncontrolled.map((entry) => entry.id),
        physical: { state: physicalState, verified_absent: verification.verifiedAbsent.length, remaining: remaining.length },
        claims: { fullyErased: false },
        inventory_digest: inventory.digest,
        ledger_seq: { tombstone: tombstoneSeq, pending: receipt.ledger.pendingSeq, done: receipt.ledger.doneSeq },
        ...(authorization.ref ? { authorization_ref: authorization.ref } : {}),
        ...(authorization.idempotencyKey ? { idempotency_key: authorization.idempotencyKey } : {}),
      }))
    } catch (error) { finalizeError = error }
  }
  try { ledger.close() } catch {}

  if (finalizeError) {
    receipt.ledger.finalized = false
    recordFailure({ stage: 'ledger_finalize', code: 'RECEIPT_NOT_RECORDED', message: finalizeError.message })
    receipt.status = 'failed'
    receipt.ok = false
  } else {
    receipt.ledger.finalized = true
  }

  if (receiptPath) {
    try {
      writeReceiptFile(receiptPath, receipt)
      receipt.receiptFile = { path: receiptPath, written: true }
    } catch (error) {
      receipt.warnings.push({ code: 'RECEIPT_FILE_WRITE_FAILED', message: error.message, path: receiptPath })
      receipt.receiptFile = { path: receiptPath, written: false, error: error.message }
    }
  }
  return receipt
}

/**
 * 严格入口：回执 ok=false 时抛错（fail-closed），错误对象上带 receipt 供调用方留档。
 */
export function deleteWithInventory(options = {}) {
  const receipt = executeDeleteInventory(options)
  if (!receipt.ok) {
    throw new DeleteInventoryError('PHYSICAL_CLEANUP_INCOMPLETE', `deletion receipt is not complete: status=${receipt.status}`, receipt)
  }
  return receipt
}

export default {
  buildDeleteInventory, executeDeleteInventory, deleteWithInventory, inspectLifeDb, readLedgerEntries,
  assertDeleteAuthorization, readLifecycleSnapshot,
}
