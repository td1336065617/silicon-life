#!/usr/bin/env node
/**
 * 恢复演练（只读真实数据；所有写入都在 /tmp 的临时目录里，结束后默认删除）。
 *
 * 用法：
 *   node life-core/scripts/restore-drill.mjs [--life-dir <dir>] [--keep]
 *
 * 真实路径默认 ~/.dsh/life。脚本对真实目录**只读**：
 *   1. 以只读连接对 life.db 执行 VACUUM INTO，生成一致快照到临时目录；
 *      （只读连接不支持时退化为：把 life.db(+wal/shm) 复制到临时目录，再对副本 VACUUM INTO）
 *   2. verifyBackup 校验快照（integrity + schema_migrations）；
 *   3. 打开快照（只读）核对表计数、subjects、lifecycle epoch；
 *   4. 复制 ledger.db/ledger.hwm 到临时目录，用 Ledger 校验 HWM 与最大 seq 一致；
 *   5. 复制 governance.db/.hwm 到临时目录，用 GovernanceLedger 校验链与 HWM；
 *   6. 验证 backups/ 下最新的 .life 包（verifyLifePackage，使用 keys/backup.key），
 *      并核对包内 tombstone_checkpoint.ledger_seq ≤ ledger HWM；
 *   7. 删除临时目录（--keep 时保留并打印路径）。
 *
 * 不调用 restore-package（那需要 owner C-08 授权与账本链，会真的建恢复目标库）；
 * 本脚本只做“快照可恢复性”的只读演练。退出码 0 表示全部检查通过。
 */
import { createHash, createHmac } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { verifyBackup } from '../maintenance.mjs'
import { Ledger } from '../ledger.mjs'
import { GovernanceLedger } from '../governance-ledger.mjs'
import { verifyLifePackage } from '../backup-hwm.mjs'

const argv = process.argv.slice(2)
const argValue = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null
}
const keep = argv.includes('--keep')
const lifeDir = resolve(argValue('--life-dir') ?? join(homedir(), '.dsh', 'life'))
const dbPath = join(lifeDir, 'life.db')

if (!existsSync(dbPath)) {
  console.error(JSON.stringify({ ok: false, error: `life.db not found: ${dbPath}` }))
  process.exit(2)
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`

function safeCount(db, table) {
  try { return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { return null }
}

/** 只读快照；失败时退化为临时副本（真实目录始终不被写）。 */
function makeSnapshot(tmpRoot, snapshotPath) {
  try {
    const source = new DatabaseSync(dbPath, { readOnly: true })
    try {
      source.exec(`VACUUM INTO ${sqlString(snapshotPath)}`)
      return { method: 'readonly-vacuum-into' }
    } finally {
      source.close()
    }
  } catch (error) {
    const copyDb = join(tmpRoot, 'source-copy.db')
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) copyFileSync(`${dbPath}${suffix}`, `${copyDb}${suffix}`)
    }
    const copy = new DatabaseSync(copyDb)
    try {
      copy.exec(`VACUUM INTO ${sqlString(snapshotPath)}`)
    } finally {
      copy.close()
    }
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(`${copyDb}${suffix}`)) rmSync(`${copyDb}${suffix}`, { force: true })
    }
    return { method: 'temp-copy-vacuum-into', fallbackReason: String(error?.message ?? error) }
  }
}

function copySidecars(pairs, tmpRoot) {
  for (const [from, to] of pairs) {
    if (existsSync(from)) copyFileSync(from, join(tmpRoot, to))
  }
}

let report
const tmpRoot = mkdtempSync(join(tmpdir(), 'life-restore-drill-'))
let exitCode = 0
try {
  const snapshotPath = join(tmpRoot, 'life-snapshot.db')
  const snapInfo = makeSnapshot(tmpRoot, snapshotPath)
  const verify = verifyBackup(snapshotPath)
  const snapshotSize = statSync(snapshotPath).size
  const snapshotSha256 = sha256(snapshotPath)

  const snap = new DatabaseSync(snapshotPath, { readOnly: true })
  let snapshot
  try {
    const integrity = snap.prepare('PRAGMA integrity_check').get().integrity_check
    const versions = snap.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version)
    const tables = snap.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
    const counts = {}
    for (const table of ['subjects', 'episodes', 'encoding_candidates', 'diary_entries', 'reflections',
      'open_decisions', 'prospective_items', 'audit_log', 'episodes_fts']) {
      counts[table] = safeCount(snap, table)
    }
    let episodesActive = null
    try { episodesActive = snap.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n } catch {}
    const lifecycle = snap.prepare('SELECT subject_id, state, epoch, write_authority, last_transition_at FROM lifecycle_states').all()
    const subjects = snap.prepare('SELECT id, name FROM subjects').all()
    let lastAudit = null
    try {
      const row = snap.prepare('SELECT event, created_at FROM audit_log ORDER BY created_at DESC LIMIT 1').get()
      if (row) lastAudit = { event: row.event, at: row.created_at }
    } catch {}
    snapshot = { integrity, versions, counts, episodesActive, lifecycle, subjects, lastAudit, tableCount: tables.length }
  } finally {
    snap.close()
  }

  // ledger.db / ledger.hwm（复制到临时目录，只在副本上构造 Ledger 校验 HWM == max(seq)）
  let ledger = null
  const ledgerPath = join(lifeDir, 'ledger.db')
  const ledgerHwmPath = join(lifeDir, 'ledger.hwm')
  if (existsSync(ledgerPath)) {
    copySidecars([[ledgerPath, 'ledger.db'], [ledgerHwmPath, 'ledger.hwm']], tmpRoot)
    try {
      const opened = new Ledger(join(tmpRoot, 'ledger.db'), join(tmpRoot, 'ledger.hwm'))
      ledger = { ok: true, seq: opened.hwm, hwmFile: readFileSync(ledgerHwmPath, 'utf8').trim() }
      opened.close()
    } catch (error) {
      ledger = { ok: false, error: String(error?.message ?? error) }
    }
  }

  // governance.db + governance.db.hwm（副本上构造 GovernanceLedger：校验链 + HWM）
  let governance = null
  const govPath = join(lifeDir, 'governance.db')
  const govHwmPath = join(lifeDir, 'governance.db.hwm')
  if (existsSync(govPath)) {
    copySidecars([[govPath, 'governance.db'], [govHwmPath, 'governance.db.hwm']], tmpRoot)
    try {
      const opened = new GovernanceLedger(join(tmpRoot, 'governance.db'), join(tmpRoot, 'governance.db.hwm'))
      governance = { ok: true, hwm: opened.hwm }
      opened.close()
    } catch (error) {
      governance = { ok: false, error: String(error?.message ?? error) }
    }
  }

  // 最新 .life 包：只读校验（签名、校验和、checkpoint、subject）
  let packageCheck = null
  const backupsDir = join(lifeDir, 'backups')
  const keyPath = join(lifeDir, 'keys', 'backup.key')
  if (existsSync(backupsDir) && existsSync(keyPath)) {
    const packages = readdirSync(backupsDir)
      .filter((name) => name.endsWith('.life'))
      .map((name) => ({ name, path: join(backupsDir, name), mtime: statSync(join(backupsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    if (packages.length > 0) {
      const latest = packages[0]
      try {
        const key = readFileSync(keyPath)
        const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
        const verified = verifyLifePackage(latest.path, { encryptionKey: key, signingKey, expectedSubjectId: 'default' })
        const manifest = verified.manifest
        const checkpointSeq = manifest.tombstone_checkpoint?.ledger_seq ?? null
        packageCheck = {
          ok: verified.ok === true,
          file: latest.name,
          verifiedAt: new Date().toISOString(),
          checkpointLedgerSeq: checkpointSeq,
          withinLedger: ledger?.seq !== undefined && ledger?.seq !== null
            ? Number(checkpointSeq) <= Number(ledger.seq)
            : null,
          lifecycle: manifest.lifecycle ?? null,
          schemaVersion: manifest.schema_version ?? null,
          checksum: verified.checksum,
        }
      } catch (error) {
        packageCheck = { ok: false, file: latest.name, error: String(error?.message ?? error) }
      }
    }
  }

  const checks = {
    snapshotIntegrity: snapshot.integrity === 'ok' && verify.ok === true,
    schemaVersion: verify.schemaVersion,
    schemaIsV3: verify.schemaVersion >= 3,
    dataPresent: (snapshot.counts.episodes ?? 0) > 0 && (snapshot.counts.subjects ?? 0) > 0,
    lifecyclePresent: Array.isArray(snapshot.lifecycle) && snapshot.lifecycle.length > 0,
    ledgerHwmMatch: ledger ? ledger.ok === true : null,
    governanceChainOk: governance ? governance.ok === true : null,
    latestPackageVerified: packageCheck ? packageCheck.ok === true : null,
    packageWithinLedger: packageCheck ? packageCheck.withinLedger !== false : null,
  }
  report = {
    ok: Object.values(checks).every((value) => value !== false),
    at: new Date().toISOString(),
    mode: 'read-only drill (writes only under /tmp)',
    lifeDir,
    tempDir: tmpRoot,
    snapshot: {
      path: keep ? snapshotPath : '(removed after drill)',
      size: snapshotSize,
      sha256: snapshotSha256,
      method: snapInfo.method,
      fallbackReason: snapInfo.fallbackReason ?? null,
      verify,
      ...snapshot,
    },
    ledger,
    governance,
    latestPackage: packageCheck,
    checks,
    notes: [
      '未调用 restore-package（需要 owner C-08 授权与账本链，且会真的创建目标库）',
      '未对真实 life.db/ledger.db/governance.db 做任何写操作',
      '快照在临时目录生成，演练结束即删除（--keep 例外）',
    ],
  }
  if (!report.ok) exitCode = 1
} catch (error) {
  report = {
    ok: false,
    at: new Date().toISOString(),
    lifeDir,
    tempDir: tmpRoot,
    error: String(error?.stack ?? error),
  }
  exitCode = 1
} finally {
  if (!keep) {
    try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
  }
}

console.log(JSON.stringify(report, null, 2))
process.exitCode = exitCode
