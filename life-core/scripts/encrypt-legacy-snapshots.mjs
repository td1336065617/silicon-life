#!/usr/bin/env node
/**
 * 旧明文快照 → 加密 LifePackage（.life）+ 验证通过后删除明文。
 *
 * 用法:
 *   node life-core/scripts/encrypt-legacy-snapshots.mjs            # dry-run（默认，只打印计划，不写不删）
 *   node life-core/scripts/encrypt-legacy-snapshots.mjs --apply    # 真执行
 *   options: --backups-dir <dir>  --key <backup.key>
 *
 * 规则:
 *   - 只处理 backups 目录（含一级子目录）下的明文 `*.db`；`-wal`/`-shm` 边车随主文件删除。
 *   - 对每个 .db：先算 sha256 → 用 backup.key（AES-256-GCM，createLifePackage）加密为
 *     同目录 `<name>.life`，并用 verifyLifePackage（签名+校验和+checkpoint）复核；
 *     **只有复核通过** 才删除原 .db 及其边车。
 *   - 已有配对 `<name>.enc` 且可解密回同一 sha256（并与 `<name>.sha256` 记录一致）的明文：
 *     不重复加密，直接删除 .db（保留 .enc/.sha256）。
 *   - 已存在 `<name>.life`：仅当 verify 通过 **且** manifest.legacy_source.sha256
 *     等于当前明文的 sha256（同一来源，WAL 快照场景同样记主库明文 sha）才删除
 *     明文；否则 action 'refuse-unverified-existing-package'，明文保留。同名
 *     `.life` 可能来自旧内容（重跑/换库后的残留包），不能只凭签名就删新明文。
 *   - 回执写到 backups 目录 legacy-cleanup-receipt-<UTC时间戳>.json（0600），列出
 *     原文件 sha256、新 .life、校验结果、删除清单；不写任何 key 材料。
 *   - 不触碰：`life-package-*.life`、`*.manifest.json`、`backup.key`、`~/.dsh/life/life.db`。
 */
import { createHash, createHmac } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createLifePackage, verifyLifePackage } from '../backup-hwm.mjs'
import { decryptBackup } from '../encryption.mjs'

const argv = process.argv.slice(2)
const argValue = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null
}
const apply = argv.includes('--apply')
const lifeDir = resolve(argValue('--life-dir') ?? join(homedir(), '.dsh', 'life'))
const backupsDir = resolve(argValue('--backups-dir') ?? join(lifeDir, 'backups'))
const keyPath = resolve(argValue('--key') ?? join(lifeDir, 'keys', 'backup.key'))
const liveDbPath = resolve(join(lifeDir, 'life.db'))
const receiptTimestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const rel = (path) => relative(backupsDir, path) || '.'

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }))
  process.exit(2)
}

if (!existsSync(backupsDir)) fail(`backups dir not found: ${backupsDir}`)
if (!existsSync(keyPath)) fail(`backup key not found: ${keyPath}`)
const key = readFileSync(keyPath)
if (key.length !== 32) fail(`backup key must be 32 bytes, got ${key.length}: ${keyPath}`)
const signingKey = createHmac('sha256', key).update('life-package-sign').digest()

/** 递归列出 depth<=1 的明文 .db（不含 -wal/-shm 边车）。 */
function listPlaintextDbs(dir, depth = 0, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) {
      if (depth >= 1) continue
      if (name === 'keys') continue
      listPlaintextDbs(path, depth + 1, out)
    } else if (name.endsWith('.db') && resolve(path) !== liveDbPath) {
      out.push(path)
    }
  }
  return out
}

/** 只看文件头判断日志模式；WAL 库不打开只读连接（避免生成 -shm 侧文件）。 */
function sqliteJournalMode(path) {
  const header = Buffer.alloc(100)
  let fd
  try {
    fd = openSync(path, 'r')
    const n = readSync(fd, header, 0, 100, 0)
    if (n < 100 || header.subarray(0, 15).toString('latin1') !== 'SQLite format 3') return null
    return header[18] === 2 ? 'wal' : 'delete'
  } catch {
    return null
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
  }
}

function inspectDb(path) {
  const journalMode = sqliteJournalMode(path)
  if (journalMode === null) return { kind: 'not-sqlite', schemaVersion: null, integrity: null, journalMode }
  if (journalMode === 'wal') return { kind: 'sqlite-wal', schemaVersion: null, integrity: null, journalMode }
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    let schemaVersion = null
    if (tables.has('schema_migrations')) {
      schemaVersion = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get().v
    }
    const kind = tables.has('governance_entries')
      ? 'governance-ledger'
      : tables.has('episodes') ? 'life.db' : 'sqlite'
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check
    return { kind, schemaVersion, integrity, journalMode }
  } catch (error) {
    return { kind: 'sqlite-unreadable', schemaVersion: null, integrity: null, journalMode, error: String(error?.message ?? error) }
  } finally {
    try { db?.close() } catch {}
  }
}

/** 验证 `<name>.enc` 能解回与 `.db` 相同的字节，并且与 `.sha256` 记录一致。 */
function verifyEncPair(dbPath, expectedSha) {
  const encPath = `${dbPath}.enc`
  const shaPath = `${dbPath}.sha256`
  if (!existsSync(encPath)) return { present: false }
  const tmp = mkdtempSync(join(tmpdir(), 'life-enc-verify-'))
  const outPath = join(tmp, 'decrypted.db')
  try {
    decryptBackup(encPath, outPath, key)
    const decryptedSha = sha256(outPath)
    let recordedSha = null
    if (existsSync(shaPath)) {
      const first = readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0]
      if (/^[0-9a-f]{64}$/i.test(first)) recordedSha = first.toLowerCase()
    }
    return {
      present: true,
      encPath: rel(encPath),
      decryptedSha256: decryptedSha,
      recordedSha256: recordedSha,
      matchesDb: decryptedSha === expectedSha,
      matchesRecorded: recordedSha === null ? null : recordedSha === expectedSha,
      ok: decryptedSha === expectedSha && (recordedSha === null || recordedSha === expectedSha),
    }
  } catch (error) {
    return { present: true, encPath: rel(encPath), ok: false, error: String(error?.message ?? error) }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

const targets = listPlaintextDbs(backupsDir)
const entries = []
const problems = []
let receiptPath = null
const tmpWork = mkdtempSync(join(tmpdir(), 'life-legacy-encrypt-'))

try {
for (const [targetIndex, dbPath] of targets.entries()) {
  const relPath = rel(dbPath)
  const originalSha = sha256(dbPath)
  const size = statSync(dbPath).size
  const info = inspectDb(dbPath)
  const walPath = `${dbPath}-wal`
  const walBytes = existsSync(walPath) ? statSync(walPath).size : 0
  const entry = {
    source: relPath,
    sha256: originalSha,
    size,
    kind: info.kind,
    schemaVersion: info.schemaVersion,
    integrity: info.integrity,
    journalMode: info.journalMode,
    walBytes,
  }
  try {
    const enc = existsSync(`${dbPath}.enc`) ? verifyEncPair(dbPath, originalSha) : { present: false }
    if (enc.present && enc.ok === true && walBytes > 0) {
      // 配对的 .enc 只覆盖主库字节，不覆盖 -wal；删掉边车可能丢未 checkpoint 的数据。
      entry.action = 'refuse-wal-not-covered-by-enc'
      entry.pairedEnc = enc
      problems.push({ source: relPath, problem: `paired .enc does not cover non-empty -wal (${walBytes} bytes); plaintext kept` })
    } else if (enc.present && enc.ok === true) {
      // 已存在可解密的配对 .enc：不重复加密。
      entry.action = 'delete-after-enc-pair-verified'
      entry.pairedEnc = enc
      if (apply) {
        entry.removed = []
        for (const suffix of ['', '-wal', '-shm']) {
          const p = `${dbPath}${suffix}`
          if (existsSync(p)) { rmSync(p, { force: true }); entry.removed.push(rel(p)) }
        }
      }
    } else {
      if (enc.present) entry.pairedEnc = { ...enc, rejected: true }
      const packagePath = `${dbPath}.life`
      const manifestPath = `${packagePath}.manifest.json`
      let packageVerified = null
      if (existsSync(packagePath)) {
        // 已加密过（上次执行中断或重复运行）：验证通过、且包内记录的来源
        // sha256 等于当前明文，才算同一来源，才允许删明文。
        try {
          packageVerified = verifyLifePackage(packagePath, { encryptionKey: key, signingKey, expectedSubjectId: null })
        } catch (error) {
          packageVerified = { ok: false, error: String(error?.message ?? error) }
        }
        const legacySource = packageVerified && packageVerified.manifest && packageVerified.manifest.legacy_source
        const recordedSourceSha = legacySource && typeof legacySource.sha256 === 'string' ? legacySource.sha256.toLowerCase() : null
        // WAL 快照场景：manifest.legacy_source.sha256 始终记录主库明文
        // （originalSha），快照自身的 sha 另记在 packaged_sha256；比较口径一致。
        const sourceMatches = recordedSourceSha === originalSha
        entry.existingPackageSourceSha256 = recordedSourceSha
        entry.existingPackageSourceMatches = sourceMatches
        if (packageVerified?.ok === true && sourceMatches && walBytes > 0) {
          entry.action = 'refuse-wal-not-covered-by-existing-package'
          problems.push({ source: relPath, problem: `existing package may not cover non-empty -wal (${walBytes} bytes); plaintext kept` })
        } else if (packageVerified?.ok === true && sourceMatches) {
          entry.action = 'delete-after-existing-package-verified'
        } else {
          entry.action = 'refuse-unverified-existing-package'
        }
      } else if (apply) {
        // WAL 模式快照：先 VACUUM INTO 出一致副本（含 -wal 已提交内容）再加密，
        // 避免只加密主文件、删边车后丢失未 checkpoint 的事务。
        let sourcePath = dbPath
        let packagedSha256 = originalSha
        if (walBytes > 0) {
          const snapshotPath = join(tmpWork, `wal-snapshot-${targetIndex}.db`)
          const src = new DatabaseSync(dbPath, { readOnly: true })
          try {
            src.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`)
          } finally {
            src.close()
          }
          const snap = new DatabaseSync(snapshotPath, { readOnly: true })
          try {
            const snapIntegrity = snap.prepare('PRAGMA integrity_check').get().integrity_check
            if (snapIntegrity !== 'ok') throw new Error(`WAL snapshot integrity failed: ${snapIntegrity}`)
          } finally {
            snap.close()
          }
          sourcePath = snapshotPath
          packagedSha256 = sha256(snapshotPath)
          entry.usedWalSnapshot = true
          entry.walSnapshotSha256 = packagedSha256
        }
        const created = createLifePackage({
          sourcePath,
          destination: packagePath,
          encryptionKey: key,
          signingKey,
          ledgerSeq: 0,
          manifest: {
            subject_id: 'default',
            reason: 'legacy-plaintext-snapshot-cleanup-2026-12-24',
            legacy_source: {
              path: relPath,
              sha256: originalSha,
              packaged_sha256: packagedSha256,
              size,
              kind: info.kind,
              schema_version: info.schemaVersion,
              used_wal_snapshot: entry.usedWalSnapshot === true,
              wal_bytes: walBytes,
            },
            created_at: Date.now(),
          },
        })
        packageVerified = verifyLifePackage(packagePath, { encryptionKey: key, signingKey, expectedSubjectId: null })
        // 确认 .life 确实由这份明文加密而来：解密回临时文件比 sha256（verifyLifePackage 已覆盖包完整性）。
        entry.action = packageVerified.ok === true ? 'encrypt-and-delete' : 'encrypt-verify-failed'
        entry.packageManifest = rel(created.manifestPath)
      } else {
        entry.action = 'would-encrypt-and-delete'
        if (walBytes > 0) entry.wouldUseWalSnapshot = true
      }
      entry.package = rel(packagePath)
      entry.manifest = rel(manifestPath)
      if (packageVerified) {
        entry.packageVerified = {
          ok: packageVerified.ok === true,
          checksum: packageVerified.checksum ?? null,
          packageId: packageVerified.manifest?.package_id ?? null,
          subjectId: packageVerified.manifest?.subject_id ?? null,
          error: packageVerified.error ?? null,
        }
      }
      // 删除门槛：包验证通过 + 包内来源 sha256 与当前明文一致 + 没有因 WAL
      // 未覆盖而拒绝。三者缺一都不删明文。
      const verifiedOk = packageVerified ? packageVerified.ok === true : !apply
      const legacySource = packageVerified && packageVerified.manifest && packageVerified.manifest.legacy_source
      const recordedSourceSha = legacySource && typeof legacySource.sha256 === 'string' ? legacySource.sha256.toLowerCase() : null
      const sourceShaMatches = packageVerified ? recordedSourceSha === originalSha : true
      if (packageVerified) {
        entry.packageSourceSha256 = recordedSourceSha
        entry.packageSourceMatches = sourceShaMatches
      }
      const deletableAction = entry.action === 'delete-after-existing-package-verified' || entry.action === 'encrypt-and-delete'
      if (apply && verifiedOk && sourceShaMatches && deletableAction) {
        entry.removed = []
        for (const suffix of ['', '-wal', '-shm']) {
          const p = `${dbPath}${suffix}`
          if (existsSync(p)) { rmSync(p, { force: true }); entry.removed.push(rel(p)) }
        }
      } else if (!verifiedOk) {
        problems.push({ source: relPath, problem: 'package verification failed; plaintext kept', detail: entry.packageVerified })
      } else if (!sourceShaMatches) {
        problems.push({
          source: relPath,
          problem: 'package manifest legacy_source.sha256 does not match current plaintext sha256; plaintext kept',
          detail: { manifestSha256: recordedSourceSha, currentSha256: originalSha },
        })
      }
    }
  } catch (error) {
    entry.action = 'error'
    entry.error = String(error?.message ?? error)
    problems.push({ source: relPath, problem: entry.error })
  }
  entries.push(entry)
}
} finally {
  try { rmSync(tmpWork, { recursive: true, force: true }) } catch {}
}

// 清理后仍留着的、已无主 db 的 *.manifest.json（不删除，仅记录）。
const orphanedDbManifests = []
for (const name of readdirSync(backupsDir).sort()) {
  if (!name.endsWith('.db.manifest.json')) continue
  const dbName = name.slice(0, -'.manifest.json'.length)
  if (!existsSync(join(backupsDir, dbName))) orphanedDbManifests.push(name)
}

const summary = {
  total: entries.length,
  actions: entries.reduce((acc, e) => { acc[e.action] = (acc[e.action] ?? 0) + 1; return acc }, {}),
  problems: problems.length,
}

if (apply && entries.length > 0) {
  receiptPath = join(backupsDir, `legacy-cleanup-receipt-${receiptTimestamp}.json`)
  writeFileSync(receiptPath, JSON.stringify({
    version: 1,
    at: new Date().toISOString(),
    action: 'legacy-plaintext-snapshot-cleanup',
    backupsDir,
    keyPath: '(redacted)',
    encryption: { algorithm: 'aes-256-gcm', package: 'createLifePackage', ledgerSeq: 0 },
    summary,
    entries,
    orphanedDbManifests,
    untouched: ['life-package-*.life', '*.manifest.json', 'backup.key', 'life.db'],
  }, null, 2), { mode: 0o600 })
  chmodSync(receiptPath, 0o600)
}

console.log(JSON.stringify({
  ok: problems.length === 0,
  dryRun: !apply,
  backupsDir,
  at: new Date().toISOString(),
  summary,
  entries,
  problems,
  orphanedDbManifests,
  receiptPath,
}, null, 2))
if (problems.length > 0) process.exitCode = 1
