import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Ledger } from './ledger.mjs'

export function verifyBackup(backupPath) {
  if (!existsSync(backupPath)) throw new Error(`backup missing: ${backupPath}`)
  const db = new DatabaseSync(backupPath, { readOnly: true })
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check
    if (integrity !== 'ok') throw new Error(`backup integrity failed: ${integrity}`)
    const version = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get().v
    if (version < 1) throw new Error('backup schema version missing')
    return { ok: true, schemaVersion: version }
  } finally {
    db.close()
  }
}

export function verifyBackupManifest(backupPath) {
  const manifestPath = `${backupPath}.manifest.json`
  if (!existsSync(manifestPath)) throw new Error(`backup manifest missing: ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const checksum = createHash('sha256').update(readFileSync(backupPath)).digest('hex')
  if (manifest.checksum?.value !== checksum) throw new Error('backup manifest checksum mismatch')
  if (!Array.isArray(manifest.excluded) || !manifest.excluded.includes('keys')) throw new Error('backup manifest missing excluded keys')
  return { ok: true, formatVersion: manifest.format_version, lifecycle: manifest.lifecycle ?? null }
}

export function restoreBackup(backupPath, targetPath) {
  if (existsSync(targetPath)) throw new Error(`restore target exists: ${targetPath}`)
  verifyBackup(backupPath)
  copyFileSync(backupPath, targetPath)
  chmodSync(targetPath, 0o600)
  const hash = createHash('sha256').update(readFileSync(targetPath)).digest('hex')
  return { targetPath, hash }
}

export function deleteLocalData({ dbPath, ledgerPath, hwmPath, backupPaths = [], reason = 'user_delete', internal = false }) {
  // R2: this helper has no writer lease, no C-08 authorization and no delete
  // receipt. It is kept only for explicit internal tests/fixtures and refuses
  // to run unless the caller opts in with `{ internal: true }`. Real deletion
  // must go through delete-inventory (tombstone + lease + receipt + C-08).
  if (internal !== true) {
    const error = new Error(
      'maintenance.deleteLocalData is an internal test-only helper (no lease/authorization); pass { internal: true } explicitly. Use delete-inventory for real deletion.',
    )
    error.code = 'DELETE_AUTHORIZATION_REQUIRED'
    throw error
  }
  const ids = []
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      for (const table of ['subjects', 'episodes', 'diary_entries', 'reflections', 'prospective_items']) {
        const rows = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
        ids.push(`${table}:${rows.n}`)
      }
    } finally { db.close() }
  }
  const ledger = new Ledger(ledgerPath, hwmPath)
  const seq = ledger.append(JSON.stringify({ kind: 'tombstone', reason, db: dbPath, at: Date.now(), counts: ids }))
  ledger.close()

  const removed = []
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, ...backupPaths]) {
    if (existsSync(path)) { rmSync(path, { force: true }); removed.push(path) }
  }
  return {
    ledgerSeq: seq, removed, reason, counts: ids,
    uncontrolled: ['dsh-default-telemetry', 'provider-side-copies', 'untracked-external-backups'],
  }
}

/**
 * Prune backup artifacts older than `retentionDays`.
 *
 * Default: only policy products are eligible — `*.life` packages together with
 * their `*.life.manifest.json` (and orphaned `*.life.manifest.json` whose
 * package is already gone). Plaintext legacy snapshots (`*.db`, `*.enc`,
 * `*.sha256`) are NEVER deleted implicitly: they are not produced by the
 * backup policy and may be the only readable copy of an old export.
 * Opt in to the legacy behaviour with `{ includePlaintext: true }`
 * (CLI: `prune <dir> [days] --include-plaintext`), which prunes `*.db`
 * (plus its `*.sha256`) by mtime exactly as before.
 */
export function pruneBackups(backupDir, { retentionDays = 14, now = Date.now(), includePlaintext = false } = {}) {
  if (!existsSync(backupDir)) return []
  const cutoff = now - retentionDays * 24 * 3600 * 1000
  const removed = []
  for (const name of readdirSync(backupDir).sort()) {
    const path = join(backupDir, name)
    if (!existsSync(path)) continue // already removed together with its package in this pass
    const mtime = statSync(path).mtimeMs
    if (mtime >= cutoff) continue
    if (name.endsWith('.life')) {
      rmSync(path, { force: true })
      removed.push(path)
      const manifestPath = `${path}.manifest.json`
      if (existsSync(manifestPath)) {
        rmSync(manifestPath, { force: true })
        removed.push(manifestPath)
      }
      continue
    }
    if (name.endsWith('.life.manifest.json')) {
      // Package is already gone (or was removed above): drop the orphan manifest.
      if (!existsSync(path.slice(0, -'.manifest.json'.length))) {
        rmSync(path, { force: true })
        removed.push(path)
      }
      continue
    }
    if (!includePlaintext) continue
    if (!name.endsWith('.db')) continue
    rmSync(path, { force: true })
    rmSync(`${path}.sha256`, { force: true })
    removed.push(path)
  }
  return removed
}
