/**
 * 真实治理旧表迁移/废弃执行器（governance-legacy-apply）。
 *
 * 目的：把「life.db 旧表 + 独立 GovernanceLedger」的双真相按 governance-legacy.mjs
 * 的迁移计划真正落账，同时把风险压到最低：
 *   1. 只读检测 life.db 旧表 + 只读检查治理账本/清单（默认即 dry-run，不写任何文件）；
 *   2. 显式 apply 时，先对 life.db、governance.db(+hwm) 做可校验备份（VACUUM INTO 快照，
 *      自动包含 WAL 中已提交的内容；不会复制 -wal/-shm 半写文件），备份含 sha256 与
 *      backup-manifest.json，放在 `<life.db 所在目录>/backups/governance-legacy-<ts>/`；
 *   3. 备份校验通过后，重新打开并校验账本，再做一次 dry-run 计划（与真实 apply 同一 now），
 *      确认没有意外迁移（默认 mode=deprecate 只允许废弃/撤销）；
 *   4. 调用 governance-legacy.mjs 的 `migrateLegacyGovernance`（apply:true, manifestWrite:true）：
 *      只向 GovernanceLedger 追加旧行的 revocation，并写 sidecar 废弃清单
 *      `<governance.db 目录>/governance-legacy.deprecation.json`；
 *   5. apply 后复核：账本链/高水位健康、清单 hash 与账本一致、每条 deprecated 旧行都有
 *      revocation 覆盖、life.db 旧表行指纹与行数完全不变（证明不改旧行、不删原文）、
 *      startupGovernanceCheck 通过；输出含哈希与逐行 disposition 的回执。
 *
 * 安全边界：
 * - 本模块对 life.db 只做只读打开（readOnly:true）；没有任何对 life.db 的写语句。
 * - 不修改、不删除 life.db 的旧治理行；不删除任何原文；旧行快照只写入 sidecar 清单。
 * - 不修改其他源码模块；只使用 governance-legacy / governance-ledger 的公开接口。
 * - 所有前置校验失败、备份不一致、账本不健康、清单损坏/与账本不一致、并发写冲突
 *   （GOVERNANCE_CONCURRENT_WRITE）一律 fail-closed：不追加、不写清单、回执 ok=false。
 * - apply 必须显式 `apply:true` 且 `confirm:true`；否则拒绝。
 * - 幂等：重复 apply 不重复追加 revocation（由 governance-legacy 的幂等逻辑保证，
 *   本模块只复核回执与账本/清单一致）。
 *
 * CLI：
 *   node life-core/governance-legacy-apply.mjs                       # 只读检测 + dry-run（默认）
 *   node life-core/governance-legacy-apply.mjs --backup-only         # 只做检测 + 校验备份
 *   node life-core/governance-legacy-apply.mjs --apply --confirm     # 备份 + dry-run + apply
 *   选项：--life-db --governance-db --governance-hwm --manifest --backup-dir
 *         --receipt <path> --mode deprecate|migrate-valid --now <ms> --json
 *   默认路径：life-db=<home>/.dsh/life/life.db，governance-db=<home>/.dsh/life/governance.db
 *   默认 sidecar 清单：<governance.db 目录>/governance-legacy.deprecation.json
 *
 * 退出码：0=成功；1=参数/拒绝（用法错误、缺少 --confirm、路径非法）；2=执行失败（fail-closed）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { GovernanceLedger, isGovernanceLedgerPath } from './governance-ledger.mjs'
import {
  LEGACY_GOVERNANCE_TABLES,
  LEGACY_MIGRATION_MODES,
  detectLegacyGovernance,
  migrateLegacyGovernance,
  planLegacyGovernanceMigration,
  readLegacyDeprecationManifest,
  startupGovernanceCheck,
} from './governance-legacy.mjs'

export const LEGACY_APPLY_SCHEMA = 'life.governance-legacy-apply.v1'
export const LEGACY_BACKUP_KIND = 'life-core/governance-legacy-backup-manifest'
export const LEGACY_RECEIPT_KIND = 'life-core/governance-legacy-apply-receipt'
export const DEFAULT_BACKUP_ROOT_NAME = 'backups'
export const MAX_APPLY_ATTEMPTS = 3

class LegacyGovernanceApplyError extends Error {
  constructor(code, message = code, details = {}, refusal = false) {
    super(message)
    this.name = 'LegacyGovernanceApplyError'
    this.code = code
    this.details = details
    this.refusal = refusal === true
  }
}

function fail(code, message = code, details = {}, refusal = false) {
  throw new LegacyGovernanceApplyError(code, message, details, refusal)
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

function fileSha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 统一把当前固定 now 格式化成文件名片段（UTC）。 */
function runStamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

function defaultLifeDbPath() {
  return join(homedir(), '.dsh', 'life', 'life.db')
}

function defaultGovernanceDbPath() {
  return join(homedir(), '.dsh', 'life', 'governance.db')
}

function defaultManifestPathFor(governanceDbPath) {
  return join(dirname(governanceDbPath), 'governance-legacy.deprecation.json')
}

function writeTextAtomic(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, text, { mode })
  try { chmodSync(tmp, mode) } catch {}
  renameSync(tmp, path)
  return sha256Hex(text)
}

function writeJsonAtomic(path, value, mode = 0o600) {
  return writeTextAtomic(path, JSON.stringify(value, null, 2), mode)
}

function readHwmFile(hwmPath) {
  const parsed = JSON.parse(readFileSync(hwmPath, 'utf8'))
  if (!isPlainObject(parsed) || !Number.isSafeInteger(parsed.seq) || typeof parsed.head !== 'string') {
    fail('LEGACY_APPLY_HWM_INVALID', `governance hwm is malformed: ${hwmPath}`)
  }
  return parsed
}

/* -------------------------------------------------------------------------- */
/* 参数 / 路径校验                                                             */
/* -------------------------------------------------------------------------- */

function resolveOptions(options) {
  if (!isPlainObject(options)) fail('LEGACY_APPLY_INVALID_OPTIONS', 'options object is required', {}, true)
  const now = options.now ?? Date.now()
  if (!Number.isSafeInteger(now)) fail('LEGACY_APPLY_INVALID_NOW', 'now must be a safe integer', {}, true)
  const mode = options.mode ?? 'deprecate'
  if (!LEGACY_MIGRATION_MODES.includes(mode)) {
    fail('LEGACY_APPLY_INVALID_MODE', `mode must be one of ${LEGACY_MIGRATION_MODES.join(', ')}`, {}, true)
  }
  const apply = options.apply === true
  const backupOnly = options.backupOnly === true
  if (apply && backupOnly) fail('LEGACY_APPLY_FLAG_CONFLICT', 'apply and backupOnly cannot be combined', {}, true)
  if (apply && options.confirm !== true) {
    fail('LEGACY_APPLY_CONFIRM_REQUIRED', 'refusing to write: apply requires confirm:true (without it only dry-run/backup-only is allowed)', {}, true)
  }

  const lifeDbPath = resolve(options.lifeDbPath ?? defaultLifeDbPath())
  const governanceDbPath = resolve(options.governanceDbPath ?? defaultGovernanceDbPath())
  const hwmPath = resolve(options.governanceHwmPath ?? `${governanceDbPath}.hwm`)
  const manifestPath = resolve(options.manifestPath ?? defaultManifestPathFor(governanceDbPath))
  const backupDir = resolve(options.backupDir ?? join(dirname(lifeDbPath), DEFAULT_BACKUP_ROOT_NAME))
  const receiptPath = options.receiptPath ? resolve(options.receiptPath) : null

  if (!existsSync(lifeDbPath)) fail('LEGACY_APPLY_LIFE_DB_MISSING', `life.db not found: ${lifeDbPath}`, {}, true)
  if (!existsSync(governanceDbPath)) fail('LEGACY_APPLY_GOVERNANCE_DB_MISSING', `governance.db not found: ${governanceDbPath}`, {}, true)
  if (!statSync(lifeDbPath).isFile()) fail('LEGACY_APPLY_LIFE_DB_NOT_FILE', `not a file: ${lifeDbPath}`, {}, true)
  if (!statSync(governanceDbPath).isFile()) fail('LEGACY_APPLY_GOVERNANCE_DB_NOT_FILE', `not a file: ${governanceDbPath}`, {}, true)

  if (lifeDbPath === governanceDbPath) fail('LEGACY_APPLY_SAME_DATABASE', 'life.db and governance.db must be different files', {}, true)
  const lifeStat = statSync(lifeDbPath)
  const govStat = statSync(governanceDbPath)
  if (lifeStat.dev === govStat.dev && lifeStat.ino === govStat.ino) {
    fail('LEGACY_APPLY_SAME_DATABASE', 'life.db and governance.db resolve to the same file (hard link/symlink)', {}, true)
  }
  if (isGovernanceLedgerPath(lifeDbPath, { dbPath: governanceDbPath, hwmPath })) {
    fail('LEGACY_APPLY_LIFEDB_IS_LEDGER', `life-db path looks like a governance ledger: ${lifeDbPath}`, {}, true)
  }
  for (const [name, target] of [['manifest', manifestPath], ['receipt', receiptPath], ['hwm', hwmPath]]) {
    if (target && (target === lifeDbPath || target === governanceDbPath)) {
      fail('LEGACY_APPLY_PATH_CONFLICT', `${name} path must not equal a database path: ${target}`, {}, true)
    }
  }
  if (!existsSync(hwmPath)) {
    fail('LEGACY_APPLY_LEDGER_HWM_MISSING', `governance hwm not found: ${hwmPath}`, {}, true)
  }

  // 只读确认 governance.db 是已初始化的独立治理账本，而不是 life.db 或普通库。
  const probe = new DatabaseSync(governanceDbPath, { readOnly: true })
  let tableNames
  try {
    tableNames = probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
  } finally {
    probe.close()
  }
  if (tableNames.includes('owner_authorizations') || tableNames.includes('subject_expressions') || tableNames.includes('episodes')) {
    fail('LEGACY_APPLY_GOVERNANCE_DB_CONFLICT', `governance.db contains life.db tables; refusing: ${governanceDbPath}`, {}, true)
  }
  if (!tableNames.includes('governance_entries')) {
    fail('LEGACY_APPLY_GOVERNANCE_DB_UNINITIALIZED', `governance.db has no governance_entries table: ${governanceDbPath}`, {}, true)
  }

  return {
    now,
    mode,
    apply,
    backupOnly,
    confirm: options.confirm === true,
    lifeDbPath,
    governanceDbPath,
    hwmPath,
    manifestPath,
    backupDir,
    receiptPath,
    signingKey: options.signingKey ?? null,
  }
}

/* -------------------------------------------------------------------------- */
/* 检测与账本辅助                                                              */
/* -------------------------------------------------------------------------- */

function summarizeLegacy(detection) {
  const rows = []
  for (const table of LEGACY_GOVERNANCE_TABLES) {
    for (const row of detection.rows?.[table] ?? []) rows.push({ table, rowHash: rowHash(row) })
  }
  rows.sort((a, b) => (a.table === b.table ? a.rowHash.localeCompare(b.rowHash) : a.table.localeCompare(b.table)))
  return {
    present: detection.present,
    totalRows: detection.totalRows,
    activeRows: detection.activeRows,
    tables: detection.tables,
    rowsSha256: sha256Hex(canonical(rows)),
  }
}

function openVerifiedLedger(ctx) {
  let ledger = null
  try {
    ledger = new GovernanceLedger(ctx.governanceDbPath, ctx.hwmPath, { signingKey: ctx.signingKey })
  } catch (error) {
    fail(error.code ?? 'LEGACY_APPLY_LEDGER_OPEN_FAILED', `failed to open governance ledger: ${error.message}`, { cause: error.code ?? null })
  }
  const health = ledger.verify()
  if (!health?.ok) {
    try { ledger.close() } catch {}
    fail('LEGACY_APPLY_LEDGER_UNHEALTHY', `governance ledger is not healthy: ${health?.error ?? 'unknown'}`, { health })
  }
  return { ledger, health }
}

function ledgerEntriesDigest(ledger) {
  const all = []
  let afterSeq = 0
  for (;;) {
    const page = ledger.listEntries({ afterSeq, limit: 500 })
    if (!Array.isArray(page) || page.length === 0) break
    all.push(...page)
    afterSeq = page[page.length - 1].seq
    if (page.length < 500) break
  }
  const digest = sha256Hex(canonical(all.map((row) => ({
    seq: row.seq,
    entry_id: row.entry_id,
    kind: row.kind,
    subject_id: row.subject_id,
    action: row.action,
    target_ref: row.target_ref,
    record_hash: row.record_hash,
  }))))
  return { count: all.length, seq: all.length === 0 ? 0 : all[all.length - 1].seq, digest }
}

function ledgerState(ledger, health) {
  const entries = ledgerEntriesDigest(ledger)
  return {
    seq: health?.seq ?? entries.seq,
    head: health?.head ?? null,
    verified: health?.ok === true,
    entries: entries.count,
    entriesDigest: entries.digest,
    hwmSha256: existsSync(ledger.hwmPath) ? fileSha256(ledger.hwmPath) : null,
  }
}

function checkManifestAgainstLedger(manifestPath, ledger) {
  if (!existsSync(manifestPath)) return { ok: true, exists: false }
  const read = readLegacyDeprecationManifest(manifestPath)
  if (!read.ok) {
    return { ok: false, exists: true, code: read.code, error: read.error ?? null }
  }
  const mismatches = []
  for (const row of read.manifest.rows) {
    if (row.deprecated !== true) continue
    const revocations = ledger.listEntries({ kind: 'revocation', targetRef: row.id, limit: 20 })
    if (!Array.isArray(revocations) || revocations.length === 0) {
      mismatches.push({ table: row.table, id: row.id })
    }
  }
  if (mismatches.length > 0) {
    return {
      ok: false,
      exists: true,
      code: 'LEGACY_APPLY_MANIFEST_LEDGER_MISMATCH',
      mismatches,
      hash: read.hash,
    }
  }
  return {
    ok: true,
    exists: true,
    hash: read.hash,
    rows: read.manifest.rows.length,
    deprecated: read.manifest.rows.filter((row) => row.deprecated === true).length,
  }
}

function summarizeMigration(receipt) {
  if (!receipt) return null
  return {
    ok: receipt.ok,
    kind: receipt.kind,
    version: receipt.version,
    mode: receipt.mode,
    dryRun: receipt.dryRun,
    generatedAt: receipt.generatedAt,
    lifeDbPath: receipt.lifeDbPath,
    source: receipt.source,
    ledger: receipt.ledger,
    totals: receipt.totals,
    lossless: receipt.lossless,
    conflicts: receipt.conflicts,
    rows: (receipt.rows ?? []).map((row) => ({
      table: row.table,
      id: row.id,
      lifecycle: row.lifecycle,
      disposition: row.disposition,
      action: row.action,
      migratable: row.migratable,
      applied: row.applied,
      fallback: row.fallback,
      ledgerSeq: row.ledgerSeq,
      rowHash: row.rowHash,
      issues: row.issues,
    })),
    manifest: receipt.manifest,
  }
}

function summarizeStartup(report) {
  return {
    ok: report.ok,
    blocked: report.blocked,
    codes: report.codes,
    warnings: report.warnings,
    legacyPresent: report.legacyPresent,
    totalRows: report.totalRows,
    activeRows: report.activeRows,
    coveredByRevocation: report.coveredByRevocation,
    uncovered: report.uncovered,
    shadowed: report.shadowed,
    manifest: report.manifest ?? null,
    manifestMismatches: report.manifestMismatches ?? [],
    ledger: report.ledger,
  }
}

/* -------------------------------------------------------------------------- */
/* 备份                                                                        */
/* -------------------------------------------------------------------------- */

function snapshotDatabase(sourcePath, destPath) {
  rmSync(destPath, { force: true })
  const db = new DatabaseSync(sourcePath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
  } finally {
    try { db.close() } catch {}
  }
  chmodSync(destPath, 0o600)
}

function lifeBackupIntegrity(destPath) {
  const db = new DatabaseSync(destPath, { readOnly: true })
  try {
    const rows = db.prepare('PRAGMA integrity_check').all()
    const value = rows.length === 1 ? rows[0].integrity_check : null
    return { ok: value === 'ok', value }
  } finally {
    try { db.close() } catch {}
  }
}

function describeSourceFile(path) {
  try {
    const stat = statSync(path)
    return { path, present: true, bytes: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return { path, present: false, bytes: null, mtimeMs: null }
  }
}

function snapshotGovernance({ ctx, destDb, destHwm }) {
  let lastError = null
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const before = readHwmFile(ctx.hwmPath)
    rmSync(destDb, { force: true })
    rmSync(destHwm, { force: true })
    snapshotDatabase(ctx.governanceDbPath, destDb)
    copyFileSync(ctx.hwmPath, destHwm)
    chmodSync(destHwm, 0o600)
    const after = readHwmFile(ctx.hwmPath)
    let health = null
    let ledger = null
    try {
      ledger = new GovernanceLedger(destDb, destHwm, { signingKey: ctx.signingKey })
      health = ledger.verify()
    } catch (error) {
      lastError = error
    } finally {
      try { ledger?.close() } catch {}
    }
    if (!health?.ok) {
      lastError = lastError ?? new Error(`backup ledger unhealthy: ${health?.error ?? 'unknown'}`)
      continue
    }
    const same = before.seq === after.seq && before.head === after.head
    if (same && health.seq === before.seq && health.head === before.head) {
      return { seq: health.seq, head: health.head, entries: health.seq }
    }
    lastError = lastError ?? new Error('governance hwm changed during snapshot')
  }
  fail('LEGACY_APPLY_BACKUP_GOVERNANCE_MISMATCH', `governance backup could not be verified consistently: ${lastError?.message ?? 'unknown'}`)
}

function takeBackup(ctx, beforeLegacy) {
  const dir = join(ctx.backupDir, `governance-legacy-${runStamp(ctx.now)}-${randomUUID().slice(0, 8)}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}

  const lifeCopy = join(dir, 'life.db')
  const govCopy = join(dir, 'governance.db')
  const hwmCopy = join(dir, 'governance.db.hwm')
  const manifestCopy = join(dir, 'backup-manifest.json')

  const sourceState = {
    lifeDb: describeSourceFile(ctx.lifeDbPath),
    lifeWal: describeSourceFile(`${ctx.lifeDbPath}-wal`),
    lifeShm: describeSourceFile(`${ctx.lifeDbPath}-shm`),
    governanceDb: describeSourceFile(ctx.governanceDbPath),
    governanceJournal: describeSourceFile(`${ctx.governanceDbPath}-journal`),
    governanceHwm: describeSourceFile(ctx.hwmPath),
    sidecarManifest: describeSourceFile(ctx.manifestPath),
  }

  // 1) life.db：只读连接 VACUUM INTO 快照（WAL 中已提交内容自动包含在快照里）。
  snapshotDatabase(ctx.lifeDbPath, lifeCopy)
  const lifeIntegrity = lifeBackupIntegrity(lifeCopy)
  if (!lifeIntegrity.ok) {
    fail('LEGACY_APPLY_BACKUP_LIFE_INVALID', `life.db backup integrity_check failed: ${lifeIntegrity.value}`, { backupPath: lifeCopy })
  }
  const backupDetect = detectLegacyGovernance({ lifeDbPath: lifeCopy, now: ctx.now, includeRows: true })
  const backupLegacy = summarizeLegacy(backupDetect)
  if (backupLegacy.rowsSha256 !== beforeLegacy.rowsSha256 || backupLegacy.totalRows !== beforeLegacy.totalRows) {
    fail('LEGACY_APPLY_BACKUP_LIFE_MISMATCH', 'life.db backup legacy rows differ from live detection', {
      backupRows: backupLegacy.totalRows,
      liveRows: beforeLegacy.totalRows,
    })
  }

  // 2) governance.db + hwm：快照后校验链与高水位一致。
  const govSnapshot = snapshotGovernance({ ctx, destDb: govCopy, destHwm: hwmCopy })

  // 3) 备份文件哈希 + 清单。
  const files = [
    { role: 'life-db', path: lifeCopy },
    { role: 'governance-db', path: govCopy },
    { role: 'governance-hwm', path: hwmCopy },
  ].map((item) => {
    const stat = statSync(item.path)
    return { role: item.role, path: item.path, bytes: stat.size, sha256: fileSha256(item.path) }
  })

  const manifest = {
    version: 1,
    kind: LEGACY_BACKUP_KIND,
    createdAt: ctx.now,
    reason: ctx.apply ? 'pre-apply' : 'backup-only',
    mode: ctx.mode,
    source: {
      lifeDbPath: ctx.lifeDbPath,
      governanceDbPath: ctx.governanceDbPath,
      governanceHwmPath: ctx.hwmPath,
      sidecarManifestPath: ctx.manifestPath,
    },
    sourceState,
    consistency: {
      method: 'VACUUM INTO on read-only connection',
      walIncluded: true,
      note: 'snapshot is self-contained and includes committed WAL content; live -wal/-shm were not copied',
    },
    legacy: beforeLegacy,
    ledger: { seq: govSnapshot.seq, head: govSnapshot.head },
    files,
    verified: {
      lifeIntegrity: lifeIntegrity.value,
      legacyRowsMatch: true,
      governanceLedger: { seq: govSnapshot.seq, head: govSnapshot.head },
    },
  }
  const manifestSha256 = writeJsonAtomic(manifestCopy, manifest)

  return {
    dir,
    lifeCopy,
    govCopy,
    hwmCopy,
    manifestCopy,
    manifestSha256,
    ledger: govSnapshot,
    summary: {
      dir,
      sourceState,
      files: files.map((file) => ({ role: file.role, path: file.path, bytes: file.bytes, sha256: file.sha256 })),
      manifest: { path: manifestCopy, sha256: manifestSha256, bytes: statSync(manifestCopy).size },
      ledger: { seq: govSnapshot.seq, head: govSnapshot.head },
      verified: true,
    },
  }
}

/* -------------------------------------------------------------------------- */
/* 主流程                                                                      */
/* -------------------------------------------------------------------------- */

function baseReceipt(ctx, now) {
  return {
    ok: false,
    kind: LEGACY_RECEIPT_KIND,
    schema: LEGACY_APPLY_SCHEMA,
    version: 1,
    generatedAt: now,
    mode: ctx.mode,
    dryRun: !(ctx.apply || ctx.backupOnly),
    apply: ctx.apply === true,
    backupOnly: ctx.backupOnly === true,
    paths: {
      lifeDbPath: ctx.lifeDbPath,
      governanceDbPath: ctx.governanceDbPath,
      governanceHwmPath: ctx.hwmPath,
      manifestPath: ctx.manifestPath,
      backupDir: ctx.backupDir,
      receiptPath: ctx.receiptPath,
    },
    before: null,
    plan: null,
    backup: null,
    migration: null,
    after: null,
    ledger: { before: null, after: null, revocations: [], concurrentWriteRetries: 0 },
    checks: null,
    error: null,
  }
}

function finalizeReceipt(receipt, ctx) {
  if (!ctx.receiptPath) return receipt
  try {
    const text = JSON.stringify(receipt, null, 2)
    const hash = sha256Hex(text)
    writeTextAtomic(ctx.receiptPath, text)
    const shaFile = `${ctx.receiptPath}.sha256`
    writeTextAtomic(shaFile, `${hash}  ${basename(ctx.receiptPath)}\n`)
    receipt.receipt = { path: ctx.receiptPath, sha256: hash, sha256File: shaFile }
  } catch (error) {
    receipt.ok = false
    receipt.error = receipt.error ?? {
      code: 'LEGACY_APPLY_RECEIPT_WRITE_FAILED',
      message: error.message ?? String(error),
      stage: 'receipt',
    }
  }
  return receipt
}

function isConcurrentLedgerError(error) {
  if (!error) return false
  if (error.code === 'GOVERNANCE_CONCURRENT_WRITE') return true
  if (error.details?.cause === 'GOVERNANCE_CONCURRENT_WRITE') return true
  return /GOVERNANCE_CONCURRENT_WRITE/.test(String(error.message ?? ''))
}

/**
 * 执行治理旧表检测/备份/dry-run/apply。
 *
 * @param {object} options
 *   - lifeDbPath, governanceDbPath, governanceHwmPath, manifestPath, backupDir, receiptPath
 *   - mode: 'deprecate'（默认）| 'migrate-valid'
 *   - apply: 默认 false；true 时必须 confirm:true
 *   - backupOnly: 只做检测 + 校验备份（不写账本/清单）
 *   - now: 固定时间（测试/回执可复现）
 *   - signingKey: 若账本启用 HMAC 签名则传入
 * @returns {object} 回执（永不因预期失败抛异常；ok=false + error 表示 fail-closed）
 */
export function runLegacyGovernanceApply(options = {}) {
  const fallbackNow = isPlainObject(options) && Number.isSafeInteger(options.now) ? options.now : Date.now()
  let ctx
  try {
    ctx = resolveOptions(options)
  } catch (error) {
    return {
      ok: false,
      kind: LEGACY_RECEIPT_KIND,
      schema: LEGACY_APPLY_SCHEMA,
      version: 1,
      generatedAt: fallbackNow,
      dryRun: options?.apply !== true,
      apply: options?.apply === true,
      backupOnly: options?.backupOnly === true,
      mode: options?.mode ?? 'deprecate',
      paths: {
        lifeDbPath: options?.lifeDbPath ?? null,
        governanceDbPath: options?.governanceDbPath ?? null,
        manifestPath: options?.manifestPath ?? null,
        backupDir: options?.backupDir ?? null,
      },
      error: { code: error.code ?? 'LEGACY_APPLY_INVALID_OPTIONS', message: error.message ?? String(error), stage: 'validate' },
      refusal: error.refusal === true,
    }
  }

  const receipt = baseReceipt(ctx, ctx.now)
  let ledgerHandle = null
  let stage = 'detect'
  const closeLedger = () => {
    try { ledgerHandle?.close() } catch {}
    ledgerHandle = null
  }

  try {
    // ---- 1. 只读检测（life.db 以 readOnly 打开） -----------------------------
    const beforeDetect = detectLegacyGovernance({ lifeDbPath: ctx.lifeDbPath, now: ctx.now, includeRows: true })
    const beforeLegacy = summarizeLegacy(beforeDetect)
    receipt.before = { legacy: beforeLegacy }

    if (beforeLegacy.totalRows === 0) {
      stage = 'ledger'
      const opened = openVerifiedLedger(ctx)
      ledgerHandle = opened.ledger
      receipt.ledger.before = ledgerState(opened.ledger, opened.health)
      stage = 'manifest'
      const manifestPre = checkManifestAgainstLedger(ctx.manifestPath, opened.ledger)
      if (!manifestPre.ok) fail(manifestPre.code, 'existing sidecar manifest is invalid or not covered by the ledger', manifestPre)
      receipt.after = { legacy: beforeLegacy, ledger: receipt.ledger.before }
      receipt.checks = { legacyRowsUnchanged: true, ledgerVerified: true, manifestOk: true }
      receipt.ok = true
      receipt.noop = true
      closeLedger()
      return finalizeReceipt(receipt, ctx)
    }

    // ---- 2. 只读预检：账本健康 + 既有清单与账本一致 -------------------------
    stage = 'ledger'
    let opened = openVerifiedLedger(ctx)
    ledgerHandle = opened.ledger
    receipt.ledger.before = ledgerState(opened.ledger, opened.health)
    stage = 'manifest'
    const manifestPre = checkManifestAgainstLedger(ctx.manifestPath, opened.ledger)
    if (!manifestPre.ok) fail(manifestPre.code, 'existing sidecar manifest is invalid or not covered by the ledger', manifestPre)

    // ---- 3. dry-run 计划 ---------------------------------------------------
    stage = 'dry-run'
    const ledgerDigestBefore = ledgerEntriesDigest(opened.ledger)
    const plan = planLegacyGovernanceMigration({ lifeDbPath: ctx.lifeDbPath, ledger: opened.ledger, mode: ctx.mode, now: ctx.now })
    if (!plan?.ok || !plan.lossless?.ok) {
      fail('LEGACY_APPLY_PLAN_FAILED', 'dry-run plan failed; refusing to continue', { plan: summarizeMigration(plan) })
    }
    if (plan.totals?.failed > 0) {
      fail('LEGACY_APPLY_PLAN_FAILED', `dry-run plan has ${plan.totals.failed} failed rows`, { plan: summarizeMigration(plan) })
    }
    if (ctx.mode === 'deprecate' && plan.rows.some((row) => row.disposition === 'migrated' || row.action === 'migrate')) {
      fail('LEGACY_APPLY_UNEXPECTED_MIGRATION', 'mode=deprecate must not migrate any legacy row', { plan: summarizeMigration(plan) })
    }
    receipt.plan = summarizeMigration(plan)
    receipt.ledger.before = {
      ...receipt.ledger.before,
      ...ledgerState(opened.ledger, opened.ledger.verify()),
    }
    const ledgerDigestAfter = ledgerEntriesDigest(opened.ledger)
    if (ledgerDigestAfter.digest !== ledgerDigestBefore.digest || ledgerDigestAfter.seq !== ledgerDigestBefore.seq) {
      fail('LEGACY_APPLY_DRYRUN_MUTATED_LEDGER', 'dry-run changed the governance ledger; refusing to continue')
    }

    // ---- 4. backup-only：只备份并校验，不写账本/清单 ------------------------
    if (ctx.backupOnly) {
      stage = 'backup'
      closeLedger()
      const backup = takeBackup(ctx, beforeLegacy)
      receipt.backup = backup.summary
      ctx.receiptPath = ctx.receiptPath ?? join(backup.dir, 'backup-receipt.json')
      receipt.paths.receiptPath = ctx.receiptPath
      const afterDetect = detectLegacyGovernance({ lifeDbPath: ctx.lifeDbPath, now: ctx.now, includeRows: true })
      const afterLegacy = summarizeLegacy(afterDetect)
      receipt.after = { legacy: afterLegacy }
      receipt.checks = {
        lifeDbUntouched: afterLegacy.rowsSha256 === beforeLegacy.rowsSha256 && afterLegacy.totalRows === beforeLegacy.totalRows,
        backupVerified: true,
        ledgerUnchanged: true,
      }
      if (!receipt.checks.lifeDbUntouched) fail('LEGACY_APPLY_LIFEDB_CHANGED', 'life.db legacy rows changed during backup (concurrent writer?)')
      receipt.ok = true
      return finalizeReceipt(receipt, ctx)
    }

    // ---- 5. dry-run（默认）：不写任何东西，复核账本/旧行未变 ----------------
    if (!ctx.apply) {
      stage = 'verify-dry-run'
      closeLedger()
      const reopened = openVerifiedLedger(ctx)
      const afterState = ledgerState(reopened.ledger, reopened.health)
      const afterDetect = detectLegacyGovernance({ lifeDbPath: ctx.lifeDbPath, now: ctx.now, includeRows: true })
      const afterLegacy = summarizeLegacy(afterDetect)
      const manifestAfter = existsSync(ctx.manifestPath)
        ? (() => {
            const read = readLegacyDeprecationManifest(ctx.manifestPath)
            return { exists: true, ok: read.ok, hash: read.hash ?? null }
          })()
        : { exists: false, ok: true, hash: null }
      closeLedger()
      receipt.after = { legacy: afterLegacy, ledger: afterState, manifest: manifestAfter }
      receipt.checks = {
        lifeDbUntouched: afterLegacy.rowsSha256 === beforeLegacy.rowsSha256 && afterLegacy.totalRows === beforeLegacy.totalRows,
        ledgerUnchanged: afterState.entriesDigest === receipt.ledger.before.entriesDigest && afterState.seq === receipt.ledger.before.seq,
        manifestUnchanged: manifestAfter.exists === manifestPre.exists && manifestAfter.hash === (manifestPre.hash ?? null),
        ledgerVerified: afterState.verified === true,
      }
      if (!receipt.checks.ledgerUnchanged) fail('LEGACY_APPLY_DRYRUN_MUTATED_LEDGER', 'governance ledger changed during dry-run (concurrent writer?)')
      if (!receipt.checks.lifeDbUntouched) fail('LEGACY_APPLY_LIFEDB_CHANGED', 'life.db legacy rows changed during dry-run (concurrent writer?)')
      if (!receipt.checks.manifestUnchanged) fail('LEGACY_APPLY_MANIFEST_CHANGED', 'sidecar manifest changed during dry-run (concurrent writer?)')
      receipt.ok = true
      return finalizeReceipt(receipt, ctx)
    }

    // ---- 6. apply：先备份（校验通过后才能写），再重开账本做最终 dry-run -----
    stage = 'backup'
    closeLedger()
    const backup = takeBackup(ctx, beforeLegacy)
    receipt.backup = backup.summary
    ctx.receiptPath = ctx.receiptPath ?? join(backup.dir, 'governance-legacy-apply.receipt.json')
    receipt.paths.receiptPath = ctx.receiptPath

    stage = 'pre-apply'
    opened = openVerifiedLedger(ctx)
    ledgerHandle = opened.ledger
    if (opened.health.seq !== backup.ledger.seq || opened.health.head !== backup.ledger.head) {
      fail('LEGACY_APPLY_LEDGER_CHANGED_DURING_BACKUP', 'governance ledger changed after backup; refusing to apply (re-run apply)', {
        backup: { seq: backup.ledger.seq, head: backup.ledger.head },
        current: { seq: opened.health.seq, head: opened.health.head },
      })
    }
    receipt.ledger.before = ledgerState(opened.ledger, opened.health)
    stage = 'dry-run'
    const finalPlan = planLegacyGovernanceMigration({ lifeDbPath: ctx.lifeDbPath, ledger: opened.ledger, mode: ctx.mode, now: ctx.now })
    if (!finalPlan?.ok || !finalPlan.lossless?.ok || finalPlan.totals?.failed > 0) {
      fail('LEGACY_APPLY_PLAN_FAILED', 'pre-apply dry-run plan failed; refusing to apply', { plan: summarizeMigration(finalPlan) })
    }
    if (ctx.mode === 'deprecate' && finalPlan.rows.some((row) => row.disposition === 'migrated' || row.action === 'migrate')) {
      fail('LEGACY_APPLY_UNEXPECTED_MIGRATION', 'mode=deprecate must not migrate any legacy row', { plan: summarizeMigration(finalPlan) })
    }
    receipt.plan = summarizeMigration(finalPlan)

    // ---- 7. apply（并发写冲突时有限重试；幂等） -----------------------------
    stage = 'apply'
    let migration = null
    let attempts = 0
    for (let attempt = 1; attempt <= MAX_APPLY_ATTEMPTS; attempt += 1) {
      attempts = attempt
      if (attempt > 1) {
        closeLedger()
        sleepSync(120 * attempt)
        opened = openVerifiedLedger(ctx)
        ledgerHandle = opened.ledger
        const retryPlan = planLegacyGovernanceMigration({ lifeDbPath: ctx.lifeDbPath, ledger: opened.ledger, mode: ctx.mode, now: ctx.now })
        if (!retryPlan?.ok || !retryPlan.lossless?.ok || retryPlan.totals?.failed > 0) {
          fail('LEGACY_APPLY_PLAN_FAILED', 'retry dry-run plan failed; refusing to apply', { plan: summarizeMigration(retryPlan) })
        }
        receipt.plan = summarizeMigration(retryPlan)
      }
      try {
        migration = migrateLegacyGovernance({
          lifeDbPath: ctx.lifeDbPath,
          ledger: opened.ledger,
          mode: ctx.mode,
          now: ctx.now,
          apply: true,
          manifestWrite: true,
          manifestPath: ctx.manifestPath,
        })
      } catch (error) {
        if (isConcurrentLedgerError(error) && attempt < MAX_APPLY_ATTEMPTS) {
          receipt.ledger.concurrentWriteRetries += 1
          continue
        }
        throw error
      }
      if (migration?.ok) break
      break
    }
    receipt.attempts = attempts
    if (!migration?.ok) {
      fail('LEGACY_APPLY_MIGRATION_FAILED', 'governance-legacy migration did not succeed', {
        migration: summarizeMigration(migration),
        concurrentWriteRetries: receipt.ledger.concurrentWriteRetries,
      })
    }
    receipt.migration = summarizeMigration(migration)

    // ---- 8. apply 后复核（fail-closed） ------------------------------------
    stage = 'verify-apply'
    const healthAfter = opened.ledger.verify()
    if (!healthAfter?.ok) {
      fail('LEGACY_APPLY_LEDGER_UNHEALTHY_AFTER', `governance ledger unhealthy after apply: ${healthAfter?.error ?? 'unknown'}`, { health: healthAfter })
    }
    receipt.ledger.after = ledgerState(opened.ledger, healthAfter)

    const manifestRead = readLegacyDeprecationManifest(ctx.manifestPath)
    if (!manifestRead.ok) {
      fail(manifestRead.code, `sidecar manifest unreadable after apply: ${manifestRead.error ?? manifestRead.code}`)
    }
    if (!migration.manifest || manifestRead.hash !== migration.manifest.hash) {
      fail('LEGACY_APPLY_MANIFEST_HASH_MISMATCH', 'sidecar manifest hash does not match migration receipt', {
        manifestHash: manifestRead.hash,
        receiptHash: migration.manifest?.hash ?? null,
      })
    }
    const revocations = []
    for (const row of manifestRead.manifest.rows) {
      if (row.deprecated !== true) continue
      const entries = opened.ledger.listEntries({ kind: 'revocation', targetRef: row.id, limit: 20 })
      if (!Array.isArray(entries) || entries.length === 0) {
        fail('LEGACY_APPLY_REVOCATION_MISSING', `no ledger revocation targets deprecated row ${row.table}:${row.id}`, { table: row.table, id: row.id })
      }
      revocations.push({
        table: row.table,
        id: row.id,
        rowHash: row.rowHash,
        ledgerSeq: row.ledgerSeq ?? null,
        revocations: entries.map((entry) => {
          let capability = null
          try { capability = JSON.parse(entry.payload_json ?? '{}').capability ?? null } catch {}
          return {
            seq: entry.seq,
            entryId: entry.entry_id,
            authority: entry.authority,
            reason: entry.reason,
            capability,
            targetRef: entry.target_ref,
          }
        }),
      })
    }
    receipt.ledger.revocations = revocations

    const afterDetect = detectLegacyGovernance({ lifeDbPath: ctx.lifeDbPath, now: ctx.now, includeRows: true })
    const afterLegacy = summarizeLegacy(afterDetect)
    if (afterLegacy.rowsSha256 !== beforeLegacy.rowsSha256 || afterLegacy.totalRows !== beforeLegacy.totalRows) {
      fail('LEGACY_APPLY_LIFEDB_CHANGED', 'life.db legacy rows changed during apply; old rows must remain untouched', {
        before: beforeLegacy,
        after: afterLegacy,
      })
    }

    const startup = startupGovernanceCheck({
      lifeDbPath: ctx.lifeDbPath,
      ledger: opened.ledger,
      manifestPath: ctx.manifestPath,
      now: ctx.now,
    })
    if (!startup.ok) {
      fail('LEGACY_APPLY_STARTUP_CHECK_FAILED', `startup governance check failed after apply: ${(startup.codes ?? []).join(', ')}`, {
        startup: summarizeStartup(startup),
      })
    }

    receipt.after = {
      legacy: afterLegacy,
      ledger: receipt.ledger.after,
      manifest: {
        path: ctx.manifestPath,
        sha256: manifestRead.hash,
        bytes: statSync(ctx.manifestPath).size,
        rows: manifestRead.manifest.rows.length,
        totals: manifestRead.manifest.totals,
      },
      startup: summarizeStartup(startup),
    }
    receipt.checks = {
      backupVerified: true,
      dryRunOk: true,
      migrationOk: true,
      ledgerVerified: healthAfter.ok === true,
      manifestVerified: manifestRead.hash === migration.manifest.hash,
      revocationsCoverAllDeprecated: revocations.length === manifestRead.manifest.rows.filter((row) => row.deprecated === true).length,
      lifeDbUntouched: afterLegacy.rowsSha256 === beforeLegacy.rowsSha256 && afterLegacy.totalRows === beforeLegacy.totalRows,
      startupOk: startup.ok === true,
      oldRowsRetained: afterLegacy.totalRows === beforeLegacy.totalRows,
    }
    receipt.ok = Object.values(receipt.checks).every((value) => value === true)
    if (!receipt.ok) fail('LEGACY_APPLY_RECHECK_FAILED', 'post-apply verification checks failed')
    closeLedger()
    return finalizeReceipt(receipt, ctx)
  } catch (error) {
    closeLedger()
    receipt.ok = false
    receipt.error = {
      code: error.code ?? 'LEGACY_APPLY_ERROR',
      message: error.message ?? String(error),
      stage,
      ...(error.details && Object.keys(error.details).length > 0 ? { details: error.details } : {}),
    }
    receipt.refusal = error.refusal === true
    // 失败后尽量给出只读的当前状态，便于人工核对（绝不伪报成功）。
    try {
      const afterDetect = detectLegacyGovernance({ lifeDbPath: ctx.lifeDbPath, now: ctx.now, includeRows: true })
      receipt.after = { legacy: summarizeLegacy(afterDetect) }
      if (existsSync(ctx.manifestPath)) {
        const read = readLegacyDeprecationManifest(ctx.manifestPath)
        receipt.after.manifest = { path: ctx.manifestPath, ok: read.ok, hash: read.hash ?? null }
      }
      const probe = new DatabaseSync(ctx.governanceDbPath, { readOnly: true })
      try {
        const row = probe.prepare('SELECT COALESCE(MAX(seq), 0) AS seq, COUNT(*) AS entries FROM governance_entries').get()
        receipt.after.ledger = { seq: row.seq, entries: row.entries }
      } finally {
        probe.close()
      }
    } catch {}
    return finalizeReceipt(receipt, ctx)
  }
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

const USAGE = `usage: node life-core/governance-legacy-apply.mjs [options]

  --life-db <path>         life.db（默认 ~/.dsh/life/life.db）
  --governance-db <path>   governance.db（默认 ~/.dsh/life/governance.db）
  --governance-hwm <path>  hwm（默认 <governance-db>.hwm）
  --manifest <path>        sidecar 清单（默认 <governance-db 同目录>/governance-legacy.deprecation.json）
  --backup-dir <dir>       备份根目录（默认 <life.db 同目录>/backups）
  --receipt <path>         回执 JSON 输出路径（apply/backup-only 默认写入备份运行目录）
  --mode <mode>            deprecate（默认）| migrate-valid
  --dry-run                只读检测 + dry-run（默认）
  --backup-only            只做检测 + 校验备份（不写账本/清单）
  --apply                  执行废弃（必须同时 --confirm）
  --confirm                确认写入
  --now <ms>               固定时间戳（可复现）
  --json                   输出 JSON 回执（默认）
  --help                   显示帮助`

function parseArgs(argv) {
  const opts = {
    lifeDbPath: undefined,
    governanceDbPath: undefined,
    governanceHwmPath: undefined,
    manifestPath: undefined,
    backupDir: undefined,
    receiptPath: undefined,
    mode: 'deprecate',
    apply: false,
    confirm: false,
    backupOnly: false,
    dryRun: false,
    now: undefined,
  }
  const valueFlags = new Map([
    ['--life-db', 'lifeDbPath'],
    ['--governance-db', 'governanceDbPath'],
    ['--governance-hwm', 'governanceHwmPath'],
    ['--manifest', 'manifestPath'],
    ['--backup-dir', 'backupDir'],
    ['--receipt', 'receiptPath'],
    ['--mode', 'mode'],
    ['--now', 'now'],
  ])
  for (let index = 0; index < argv.length; index += 1) {
    let arg = argv[index]
    let inline = null
    if (arg.startsWith('--') && arg.includes('=')) {
      const at = arg.indexOf('=')
      inline = arg.slice(at + 1)
      arg = arg.slice(0, at)
    }
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--apply') { opts.apply = true; continue }
    if (arg === '--confirm') { opts.confirm = true; continue }
    if (arg === '--backup-only') { opts.backupOnly = true; continue }
    if (arg === '--dry-run') { opts.dryRun = true; continue }
    if (arg === '--json') continue
    if (valueFlags.has(arg)) {
      const value = inline ?? argv[index + 1]
      if (value === undefined || (inline === null && value.startsWith('--'))) {
        throw new LegacyGovernanceApplyError('LEGACY_APPLY_USAGE', `missing value for ${arg}`, {}, true)
      }
      if (inline === null) index += 1
      if (arg === '--now') {
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed)) throw new LegacyGovernanceApplyError('LEGACY_APPLY_USAGE', '--now must be an integer (ms)', {}, true)
        opts.now = parsed
      } else {
        opts[valueFlags.get(arg)] = value
      }
      continue
    }
    throw new LegacyGovernanceApplyError('LEGACY_APPLY_USAGE', `unknown argument: ${arg}`, {}, true)
  }
  if (opts.apply && opts.dryRun) throw new LegacyGovernanceApplyError('LEGACY_APPLY_USAGE', '--apply and --dry-run cannot be combined', {}, true)
  if (opts.apply && opts.backupOnly) throw new LegacyGovernanceApplyError('LEGACY_APPLY_USAGE', '--apply and --backup-only cannot be combined', {}, true)
  if (opts.apply && !opts.confirm) throw new LegacyGovernanceApplyError('LEGACY_APPLY_CONFIRM_REQUIRED', 'refusing to write: --apply requires --confirm (without it only dry-run is allowed)', {}, true)
  return opts
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      console.log(USAGE)
    } else {
      const receipt = runLegacyGovernanceApply(opts)
      console.log(JSON.stringify(receipt, null, 2))
      if (receipt.ok) process.exitCode = 0
      else if (receipt.refusal === true || receipt.error?.stage === 'validate') process.exitCode = 1
      else process.exitCode = 2
    }
  } catch (error) {
    console.error(`${error.code ?? 'LEGACY_APPLY_USAGE'}: ${error.message}`)
    if (error.code === 'LEGACY_APPLY_USAGE' || error.code === 'LEGACY_APPLY_CONFIRM_REQUIRED') console.error(USAGE)
    process.exitCode = 1
  }
}

export default { runLegacyGovernanceApply, LEGACY_APPLY_SCHEMA, LEGACY_BACKUP_KIND, LEGACY_RECEIPT_KIND }
