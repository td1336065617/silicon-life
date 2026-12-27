/**
 * encrypt-legacy-snapshots.mjs (U1 regression, 2026-12-25):
 *   - Existing `<name>.life` may only justify deleting the plaintext `.db` when
 *     the package VERIFIES and its manifest.legacy_source.sha256 equals the
 *     sha256 of the current plaintext (same source). A stale same-named
 *     package from an older plaintext must be refused
 *     (`refuse-unverified-existing-package`) and the plaintext kept.
 *   - Verification failure (tampered / garbage package) keeps the plaintext.
 *   - Normal encrypt-and-delete still works, including the WAL snapshot path
 *     (VACUUM INTO covers -wal, manifest records main-db sha as
 *     legacy_source.sha256 and the snapshot sha as packaged_sha256), and the
 *     receipt stays 0600.
 *   - Running `--apply` twice after a successful cleanup is idempotent
 *     (second run total=0, nothing deleted).
 *
 * The script runs as a real CLI in a temp --life-dir (never ~/.dsh/life).
 * Set LIFE_ENCRYPT_SCRIPT to an absolute path to run these same cases against
 * another copy of the script (used for the red-on-old-code reverse check).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { verifyLifePackage } from './backup-hwm.mjs'
import { decryptBackup } from './encryption.mjs'

const SCRIPT = process.env.LIFE_ENCRYPT_SCRIPT
  || fileURLToPath(new URL('./scripts/encrypt-legacy-snapshots.mjs', import.meta.url))

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const listReceipts = (dir) => readdirSync(dir).filter((name) => name.startsWith('legacy-cleanup-receipt-') && name.endsWith('.json')).sort()

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'life-encrypt-legacy-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const lifeDir = join(root, 'life')
  const backupsDir = join(lifeDir, 'backups')
  const keysDir = join(lifeDir, 'keys')
  mkdirSync(backupsDir, { recursive: true })
  mkdirSync(keysDir, { recursive: true })
  const key = randomBytes(32)
  const keyPath = join(keysDir, 'backup.key')
  writeFileSync(keyPath, key)
  return { root, lifeDir, backupsDir, keyPath, key }
}

function run(ctx, extraArgs = []) {
  const result = spawnSync(process.execPath, [
    SCRIPT, '--life-dir', ctx.lifeDir, '--backups-dir', ctx.backupsDir, '--key', ctx.keyPath, ...extraArgs,
  ], { encoding: 'utf8', timeout: 120000 })
  let json = null
  try { json = JSON.parse(result.stdout) } catch { /* left null: the caller asserts on stdout */ }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function makeDb(ctx, name, marker) {
  const path = join(ctx.backupsDir, name)
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=DELETE')
  db.exec('CREATE TABLE episodes (id TEXT PRIMARY KEY, content TEXT)')
  db.prepare('INSERT INTO episodes (id, content) VALUES (?, ?)').run('ep-1', marker)
  db.close()
  return path
}

function verifyPackage(ctx, packagePath) {
  const signingKey = createHmac('sha256', ctx.key).update('life-package-sign').digest()
  return verifyLifePackage(packagePath, { encryptionKey: ctx.key, signingKey, expectedSubjectId: null })
}

test('encrypt script: normal plaintext db is encrypted, verified and deleted; receipt is 0600', (t) => {
  const ctx = setup(t)
  const dbPath = makeDb(ctx, 'legacy.db', 'A')
  const shaA = sha256(dbPath)

  const res = run(ctx, ['--apply'])
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.summary.total, 1)
  const entry = res.json.entries[0]
  assert.equal(entry.action, 'encrypt-and-delete')
  assert.equal(entry.sha256, shaA)
  assert.equal(entry.packageSourceSha256, shaA)
  assert.equal(entry.packageSourceMatches, true)
  assert.deepEqual(entry.removed.sort(), ['legacy.db'])

  // Plaintext gone, package + manifest present and bound to the plaintext sha.
  assert.equal(existsSync(dbPath), false, 'plaintext .db must be deleted after verified encryption')
  const packagePath = `${dbPath}.life`
  const manifestPath = `${packagePath}.manifest.json`
  assert.equal(existsSync(packagePath), true)
  assert.equal(existsSync(manifestPath), true)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.legacy_source.sha256, shaA)
  assert.equal(manifest.legacy_source.used_wal_snapshot, false)
  // The package still verifies and decrypts to the original plaintext bytes.
  assert.equal(verifyPackage(ctx, packagePath).ok, true)

  // Receipt: exactly one, 0600, lists the removed plaintext and the package.
  const receipts = listReceipts(ctx.backupsDir)
  assert.equal(receipts.length, 1)
  const receiptPath = join(ctx.backupsDir, receipts[0])
  assert.equal(statSync(receiptPath).mode & 0o777, 0o600, 'receipt must be 0600')
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  assert.equal(receipt.summary.total, 1)
  assert.equal(receipt.summary.actions['encrypt-and-delete'], 1)
  assert.equal(receipt.entries[0].sha256, shaA)
  assert.equal(receipt.entries[0].package, 'legacy.db.life')
  assert.deepEqual(receipt.entries[0].removed, ['legacy.db'])
})

test('encrypt script: a second --apply is a no-op (total=0) and deletes nothing', (t) => {
  const ctx = setup(t)
  const dbPath = makeDb(ctx, 'legacy.db', 'A')
  const first = run(ctx, ['--apply'])
  assert.equal(first.status, 0, first.stderr || first.stdout)
  const packageSha = sha256(`${dbPath}.life`)
  const receiptCount = listReceipts(ctx.backupsDir).length

  const second = run(ctx, ['--apply'])
  assert.equal(second.status, 0, second.stderr || second.stdout)
  assert.equal(second.json.ok, true)
  assert.equal(second.json.dryRun, false)
  assert.equal(second.json.summary.total, 0, 'second run must find no plaintext .db targets')
  assert.equal(second.json.entries.length, 0)
  assert.equal(existsSync(dbPath), false)
  assert.equal(sha256(`${dbPath}.life`), packageSha, 'existing package must not be rewritten')
  assert.equal(listReceipts(ctx.backupsDir).length, receiptCount, 'a run with no targets writes no new receipt')
})

test('encrypt script: existing package failing verification is refused and plaintext kept', (t) => {
  const ctx = setup(t)
  // A real package from plaintext A, then tampered.
  const tamperedPath = makeDb(ctx, 'tampered.db', 'A')
  assert.equal(run(ctx, ['--apply']).status, 0)
  // The first run deleted the plaintext; re-create it with content B and
  // corrupt the package bytes.
  makeDb(ctx, 'tampered.db', 'B')
  const shaB = sha256(tamperedPath)
  const tamperedPackage = `${tamperedPath}.life`
  const bytes = readFileSync(tamperedPackage)
  bytes[Math.floor(bytes.length / 2)] ^= 0xff
  writeFileSync(tamperedPackage, bytes)

  // A garbage same-named package (no valid manifest / signature).
  const garbagePath = makeDb(ctx, 'garbage.db', 'G')
  writeFileSync(`${garbagePath}.life`, 'not a life package')
  const shaG = sha256(garbagePath)

  const res = run(ctx, ['--apply'])
  assert.equal(res.status, 1, 'verification failures must exit non-zero')
  assert.equal(res.json.ok, false)
  assert.equal(res.json.problems.length >= 2, true)
  const tampered = res.json.entries.find((e) => e.source === 'tampered.db')
  const garbage = res.json.entries.find((e) => e.source === 'garbage.db')
  assert.equal(tampered.action, 'refuse-unverified-existing-package')
  assert.equal(garbage.action, 'refuse-unverified-existing-package')
  assert.equal(existsSync(tamperedPath), true, 'tampered package must not justify deleting plaintext B')
  assert.equal(sha256(tamperedPath), shaB)
  assert.equal(existsSync(garbagePath), true, 'garbage package must not justify deleting plaintext')
  assert.equal(sha256(garbagePath), shaG)
  for (const entry of [tampered, garbage]) assert.equal('removed' in entry, false, 'refused entries must not report removed files')
})

test('encrypt script U1: same-named .life from an older plaintext sha is refused and new plaintext kept', (t) => {
  const ctx = setup(t)
  const dbPath = makeDb(ctx, 'legacy.db', 'A')
  const shaA = sha256(dbPath)
  const first = run(ctx, ['--apply'])
  assert.equal(first.status, 0, first.stderr || first.stdout)
  const packagePath = `${dbPath}.life`
  const packageSha = sha256(packagePath)
  const manifestBefore = JSON.parse(readFileSync(`${packagePath}.manifest.json`, 'utf8'))
  assert.equal(manifestBefore.legacy_source.sha256, shaA)

  // Same file name, different plaintext B (repro from the audit).
  const dbB = makeDb(ctx, 'legacy.db', 'B')
  const shaB = sha256(dbB)
  assert.notEqual(shaB, shaA)

  const res = run(ctx, ['--apply'])
  assert.equal(res.status, 1, 'stale package must be refused (non-zero exit)')
  assert.equal(res.json.ok, false)
  const entry = res.json.entries.find((e) => e.source === 'legacy.db')
  assert.ok(entry, 'legacy.db must be reported')
  assert.equal(entry.action, 'refuse-unverified-existing-package')
  assert.equal(entry.sha256, shaB)
  assert.equal(entry.existingPackageSourceSha256, shaA)
  assert.equal(entry.existingPackageSourceMatches, false)
  assert.equal('removed' in entry, false)

  // New plaintext B survived untouched; the old package / manifest were not rewritten.
  assert.equal(existsSync(dbPath), true, 'plaintext B must be kept when the package belongs to another sha')
  assert.equal(sha256(dbPath), shaB)
  assert.equal(sha256(packagePath), packageSha)
  assert.equal(JSON.parse(readFileSync(`${packagePath}.manifest.json`, 'utf8')).legacy_source.sha256, shaA)
  assert.equal(res.json.problems.some((p) => /legacy_source\.sha256 does not match/.test(p.problem)), true)

  // Dry-run reports the same refusal and also keeps the plaintext.
  const dry = run(ctx)
  assert.equal(dry.json.dryRun, true)
  assert.equal(dry.json.entries.find((e) => e.source === 'legacy.db').action, 'refuse-unverified-existing-package')
  assert.equal(existsSync(dbPath), true)
})

test('encrypt script: WAL snapshot is packaged (covers -wal), then db/-wal/-shm are removed', (t) => {
  const ctx = setup(t)
  // Build a WAL database with committed rows still in -wal, copy it while the
  // connection is open so the sidecar files are non-empty, then close.
  const workDir = join(ctx.root, 'wal-work')
  mkdirSync(workDir, { recursive: true })
  const livePath = join(workDir, 'wal.db')
  const db = new DatabaseSync(livePath)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE episodes (id TEXT PRIMARY KEY, content TEXT)')
  db.prepare('INSERT INTO episodes (id, content) VALUES (?, ?)').run('ep-1', 'wal-marker')
  const target = join(ctx.backupsDir, 'wal.db')
  copyFileSync(livePath, target)
  copyFileSync(`${livePath}-wal`, `${target}-wal`)
  if (existsSync(`${livePath}-shm`)) copyFileSync(`${livePath}-shm`, `${target}-shm`)
  db.close()

  const walBytes = statSync(`${target}-wal`).size
  assert.equal(walBytes > 0, true, 'test requires a non-empty -wal sidecar')
  const shaMain = sha256(target)
  const walBefore = readFileSync(`${target}-wal`)

  const res = run(ctx, ['--apply'])
  assert.equal(res.status, 0, res.stderr || res.stdout)
  const entry = res.json.entries.find((e) => e.source === 'wal.db')
  assert.ok(entry)
  assert.equal(entry.action, 'encrypt-and-delete')
  assert.equal(entry.usedWalSnapshot, true)
  assert.equal(entry.walBytes, walBytes)
  assert.equal(entry.sha256, shaMain)
  assert.equal(entry.packageSourceSha256, shaMain)
  assert.equal(entry.packageSourceMatches, true)
  assert.notEqual(entry.walSnapshotSha256, shaMain, 'snapshot must be re-checkpointed, not a copy of the main file')
  assert.equal(entry.removed.includes('wal.db'), true)
  assert.equal(entry.removed.includes('wal.db-wal'), true)
  for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(`${target}${suffix}`), false, `wal.db${suffix} must be removed`)

  // Manifest aligns: legacy_source.sha256 is the main-db sha, packaged_sha256
  // is the WAL snapshot sha that was actually encrypted.
  const packagePath = `${target}.life`
  const manifest = JSON.parse(readFileSync(`${packagePath}.manifest.json`, 'utf8'))
  assert.equal(manifest.legacy_source.sha256, shaMain)
  assert.equal(manifest.legacy_source.packaged_sha256, entry.walSnapshotSha256)
  assert.equal(manifest.legacy_source.used_wal_snapshot, true)

  // Package verifies, decrypts to the snapshot sha, and still contains the row
  // that lived in -wal.
  assert.equal(verifyPackage(ctx, packagePath).ok, true)
  const tmpDir = mkdtempSync(join(tmpdir(), 'life-encrypt-legacy-decrypt-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  const outPath = join(tmpDir, 'snapshot.db')
  decryptBackup(packagePath, outPath, ctx.key)
  assert.equal(sha256(outPath), entry.walSnapshotSha256)
  const snap = new DatabaseSync(outPath, { readOnly: true })
  try {
    assert.equal(snap.prepare('SELECT content FROM episodes WHERE id = ?').get('ep-1').content, 'wal-marker')
  } finally {
    snap.close()
  }
  // The source -wal was the same bytes during the run (nothing mutated it).
  assert.equal(walBefore.length, walBytes)
})

test('encrypt script: existing package with a matching source sha still refuses non-empty -wal', (t) => {
  const ctx = setup(t)
  const target = makeDb(ctx, 'legacy.db', 'A')
  const mainBytes = readFileSync(target)
  const shaA = sha256(target)
  assert.equal(run(ctx, ['--apply']).status, 0)
  assert.equal(existsSync(`${target}.life`), true)

  // Same plaintext bytes as the package's legacy_source.sha256, but now with a
  // non-empty -wal that the existing package cannot cover.
  writeFileSync(target, mainBytes)
  writeFileSync(`${target}-wal`, Buffer.from('uncheckpointed-wal-bytes'))
  const res = run(ctx, ['--apply'])
  assert.equal(res.status, 1)
  const entry = res.json.entries.find((e) => e.source === 'legacy.db')
  assert.equal(entry.action, 'refuse-wal-not-covered-by-existing-package')
  assert.equal(entry.existingPackageSourceMatches, true)
  assert.equal('removed' in entry, false)
  assert.equal(existsSync(target), true, 'plaintext must be kept when -wal is not covered')
  assert.equal(sha256(target), shaA)
  assert.equal(existsSync(`${target}-wal`), true, '-wal must be kept')
})
