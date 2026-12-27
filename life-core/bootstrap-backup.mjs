/**
 * FR-01 bootstrap backup sequence.
 *
 * Required order (实现文档 5.5):
 *   genesis + seed -> seed backup -> seed→active -> first memory -> active backup
 *
 * `ensureActiveBackup` takes the second (active) backup, once, after the first
 * memory exists. It is idempotent and injectable: the store, clock, id factory,
 * filesystem view and backup verifiers can all be supplied by the caller, so
 * the module is testable without a real LifeStore or real SQLite files.
 *
 * `verifyBootstrapSequence` checks the whole order from persisted evidence
 * (genesis record, lifecycle transition, episode row, backup manifests and the
 * backup files themselves). It never repairs or hides a violation.
 *
 * This module does not modify LifeStore/index/capture; it only calls their
 * public methods: getGenesis, getLifecycle, listEpisodes, listLifecycleTransitions
 * (optional), backupTo, writeBackupManifest, recordAudit (optional).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { verifyBackup, verifyBackupManifest } from './maintenance.mjs'

export const SEED_BACKUP_REASON = 'seed'
export const ACTIVE_BACKUP_REASON = 'active_first_memory'

const DEFAULT_FILES = Object.freeze({ existsSync, readdirSync, readFileSync })

function resolveNow(now) {
  const value = typeof now === 'function' ? now() : now
  if (!Number.isFinite(value)) throw new TypeError('now must resolve to a finite timestamp')
  return value
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function wrapError(code, message, cause = null, extra = {}) {
  const error = new Error(cause ? `${message}: ${errorMessage(cause)}` : message)
  error.code = code
  if (cause) error.cause = cause
  Object.assign(error, extra)
  return error
}

function safeSubject(subjectId) {
  return String(subjectId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'subject'
}

function manifestPathFor(backupPath) {
  return `${backupPath}.manifest.json`
}

function readManifestAt(backupPath, files) {
  return JSON.parse(files.readFileSync(manifestPathFor(backupPath), 'utf8'))
}

/** Read every `*.db.manifest.json` in a directory; malformed manifests are reported, never ignored silently. */
function listManifestEntries(backupDir, files) {
  if (!files.existsSync(backupDir)) return { entries: [], invalid: [] }
  let names
  try {
    names = files.readdirSync(backupDir)
  } catch (error) {
    return { entries: [], invalid: [{ manifestPath: backupDir, error: errorMessage(error) }] }
  }
  const entries = []
  const invalid = []
  for (const name of [...names].filter((entry) => entry.endsWith('.manifest.json')).sort()) {
    const manifestPath = join(backupDir, name)
    const backupPath = manifestPath.slice(0, -'.manifest.json'.length)
    try {
      const manifest = JSON.parse(files.readFileSync(manifestPath, 'utf8'))
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest is not an object')
      entries.push({ backupPath, manifestPath, manifest })
    } catch (error) {
      invalid.push({ manifestPath, error: errorMessage(error) })
    }
  }
  return { entries, invalid }
}

/** Structural + checksum validation of a single backup entry. Never throws; returns {ok,error}. */
function validateEntry(entry, { subjectId, reason, lifecycleState, files, verifyBackupFile, verifyManifestFile }) {
  try {
    if (!files.existsSync(entry.backupPath)) return { ok: false, error: 'backup file missing' }
    const manifest = entry.manifest
    if (manifest.subject_id !== subjectId) return { ok: false, error: `subject mismatch: ${manifest.subject_id}` }
    if (manifest.reason !== reason) return { ok: false, error: `reason mismatch: ${manifest.reason}` }
    if (lifecycleState && manifest.lifecycle?.state !== lifecycleState) {
      return { ok: false, error: `lifecycle state mismatch: ${manifest.lifecycle?.state} != ${lifecycleState}` }
    }
    if (!Number.isFinite(manifest.created_at)) return { ok: false, error: 'manifest created_at missing' }
    verifyBackupFile?.(entry.backupPath)
    verifyManifestFile?.(entry.backupPath)
    return { ok: true, manifest }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/** Valid backups for one subject/reason/state, oldest first, plus rejected and unreadable entries. */
function scanBackups(backupDir, subjectId, reason, lifecycleState, options) {
  const { files, verifyBackupFile, verifyManifestFile } = options
  const listed = listManifestEntries(backupDir, files)
  const valid = []
  const rejected = []
  for (const entry of listed.entries) {
    if (entry.manifest.subject_id !== subjectId || entry.manifest.reason !== reason) continue
    const check = validateEntry(entry, { subjectId, reason, lifecycleState, files, verifyBackupFile, verifyManifestFile })
    if (check.ok) {
      valid.push({ backupPath: entry.backupPath, manifestPath: entry.manifestPath, manifest: check.manifest })
    } else {
      rejected.push({ backupPath: entry.backupPath, error: check.error })
    }
  }
  valid.sort((a, b) => a.manifest.created_at - b.manifest.created_at || a.backupPath.localeCompare(b.backupPath))
  return { valid, rejected, invalid: listed.invalid }
}

function readTransitions(store, subjectId) {
  if (typeof store.listLifecycleTransitions === 'function') return store.listLifecycleTransitions(subjectId) ?? []
  if (store.db && typeof store.db.prepare === 'function') {
    try {
      return store.db.prepare('SELECT * FROM lifecycle_transitions WHERE subject_id = ? ORDER BY at ASC, rowid ASC').all(subjectId) ?? []
    } catch {
      return []
    }
  }
  return []
}

/** The seed→active transition: {at, epoch} or null when it never happened. */
function findActivation(store, subjectId) {
  const row = readTransitions(store, subjectId)
    .filter((transition) => transition.from_state === 'seed' && transition.to_state === 'active')
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))[0]
  return row ? { at: row.at ?? null, epoch: row.epoch ?? null } : null
}

/** Earliest non-deleted episode (the "first memory"), or null. */
function readFirstMemory(store, subjectId) {
  if (typeof store.listEpisodes !== 'function') throw new TypeError('store.listEpisodes required')
  const live = (store.listEpisodes(subjectId) ?? []).filter((episode) => episode && episode.id != null && !episode.deleted)
  if (live.length === 0) return null
  const sorted = [...live].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || String(a.id).localeCompare(String(b.id)))
  return { id: sorted[0].id, createdAt: sorted[0].created_at ?? null, kind: sorted[0].kind ?? null }
}

function scanOptions(options) {
  return {
    files: options.files ?? DEFAULT_FILES,
    verifyBackupFile: options.verifyBackupFile ?? verifyBackup,
    verifyManifestFile: options.verifyManifestFile ?? verifyBackupManifest,
  }
}

/**
 * Ensure the FR-01 second (active) backup exists after the first memory.
 *
 * Returns {ok, backedUp, skipped, reason, ...}:
 *   - lifecycle not active → skipped (reason 'lifecycle-seed' / 'lifecycle-not-active')
 *   - a valid active backup already exists → skipped (reason 'already-backed-up')
 *   - no non-deleted episode yet → skipped (reason 'no-first-memory')
 *   - first memory predates seed→active → skipped (reason 'first-memory-before-activation')
 *   - seed backup missing/invalid (requireSeedBackup) → throws SEED_BACKUP_MISSING
 *   - backup/manifest/verification failure → throws, never returns success
 */
export function ensureActiveBackup(store, subjectId, options = {}) {
  if (!store || typeof store !== 'object') throw new TypeError('store required')
  if (!subjectId) throw new TypeError('subjectId required')
  const { backupDir, seedBackupDir = backupDir, requireSeedBackup = true, now = () => Date.now(), idFactory = () => randomUUID() } = options
  if (!backupDir) throw new TypeError('backupDir required')
  if (typeof store.getLifecycle !== 'function') throw new TypeError('store.getLifecycle required')
  if (typeof store.backupTo !== 'function' || typeof store.writeBackupManifest !== 'function') {
    throw new TypeError('store.backupTo and store.writeBackupManifest required')
  }
  const scan = scanOptions(options)

  const lifecycle = store.getLifecycle(subjectId)
  if (!lifecycle) {
    return { ok: true, backedUp: false, skipped: true, reason: 'lifecycle-missing', backupPath: null, manifest: null, lifecycle: null }
  }
  if (lifecycle.state !== 'active') {
    return {
      ok: true, backedUp: false, skipped: true,
      reason: lifecycle.state === 'seed' ? 'lifecycle-seed' : 'lifecycle-not-active',
      backupPath: null, manifest: null, lifecycle,
    }
  }

  const existing = scanBackups(backupDir, subjectId, ACTIVE_BACKUP_REASON, 'active', scan)
  if (existing.valid.length > 0) {
    const found = existing.valid[0]
    return {
      ok: true, backedUp: false, skipped: true, reason: 'already-backed-up',
      backupPath: found.backupPath, manifest: found.manifest, lifecycle,
    }
  }

  const firstMemory = readFirstMemory(store, subjectId)
  if (!firstMemory) {
    return { ok: true, backedUp: false, skipped: true, reason: 'no-first-memory', backupPath: null, manifest: null, lifecycle, firstMemory: null }
  }
  const activation = findActivation(store, subjectId)
  if (activation && activation.at != null && (firstMemory.createdAt == null || firstMemory.createdAt < activation.at)) {
    return {
      ok: true, backedUp: false, skipped: true, reason: 'first-memory-before-activation',
      backupPath: null, manifest: null, lifecycle, firstMemory, activation,
    }
  }

  let seedBackup = null
  if (requireSeedBackup) {
    const seeds = scanBackups(seedBackupDir, subjectId, SEED_BACKUP_REASON, 'seed', scan)
    seedBackup = seeds.valid[0] ?? null
    if (!seedBackup) {
      throw wrapError('SEED_BACKUP_MISSING', `seed backup missing or invalid under ${seedBackupDir}; refusing active backup before seed backup`)
    }
  }

  const at = resolveNow(now)
  const token = String(idFactory()).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || '00000000'
  const backupPath = join(backupDir, `active-first-memory-${safeSubject(subjectId)}-${at}-${token}.db`)
  if (scan.files.existsSync(backupPath)) {
    throw wrapError('ACTIVE_BACKUP_TARGET_EXISTS', `active backup target already exists: ${backupPath}`)
  }

  try {
    store.backupTo(backupPath)
    store.writeBackupManifest(backupPath, { subjectId, reason: ACTIVE_BACKUP_REASON })
  } catch (error) {
    throw wrapError('ACTIVE_BACKUP_FAILED', 'active backup failed', error, { backupPath })
  }

  let manifest
  try {
    manifest = readManifestAt(backupPath, scan.files)
  } catch (error) {
    throw wrapError('ACTIVE_BACKUP_VERIFY_FAILED', `active backup manifest unreadable: ${backupPath}`, error, { backupPath })
  }
  const check = validateEntry(
    { backupPath, manifestPath: manifestPathFor(backupPath), manifest },
    { subjectId, reason: ACTIVE_BACKUP_REASON, lifecycleState: 'active', ...scan },
  )
  if (!check.ok) {
    throw wrapError('ACTIVE_BACKUP_VERIFY_FAILED', `active backup verification failed: ${check.error}`, null, { backupPath })
  }

  let auditId = null
  if (typeof store.recordAudit === 'function') {
    auditId = store.recordAudit(subjectId, 'active_backup_created', {
      backupPath,
      manifestPath: manifestPathFor(backupPath),
      checksum: manifest.checksum?.value ?? null,
      reason: ACTIVE_BACKUP_REASON,
      lifecycleState: lifecycle.state,
      lifecycleEpoch: lifecycle.epoch ?? null,
      firstEpisodeId: firstMemory.id,
      firstEpisodeCreatedAt: firstMemory.createdAt ?? null,
      seedBackupPath: seedBackup?.backupPath ?? null,
      at,
    })
  }

  return {
    ok: true, backedUp: true, skipped: false, reason: 'created',
    backupPath, manifest, auditId, lifecycle, firstMemory, activation, seedBackup,
  }
}

/**
 * Verify the complete FR-01 order from persisted evidence.
 *
 * Returns {ok, subjectId, verifiedAt, lifecycle, activation, firstMemory,
 *          seedBackup, activeBackup, steps, violations, ...}.
 * `ok` is true only when every check passes; `violations` is an array of
 * `{code, detail}` with stable codes.
 */
export function verifyBootstrapSequence(store, subjectId, options = {}) {
  if (!store || typeof store !== 'object') throw new TypeError('store required')
  if (!subjectId) throw new TypeError('subjectId required')
  const { backupDir, seedBackupDir = backupDir, now = () => Date.now() } = options
  if (!backupDir) throw new TypeError('backupDir required')
  const scan = scanOptions(options)

  const steps = []
  const violations = []
  const fail = (code, detail) => violations.push({ code, detail })
  const addStep = (name, ok, detail) => {
    steps.push({ name, ok, detail })
    return ok
  }

  // 1. genesis record
  if (typeof store.getGenesis !== 'function') {
    addStep('genesis', false, 'store.getGenesis unavailable')
    fail('genesis-unverifiable', 'store.getGenesis unavailable')
  } else {
    const genesis = store.getGenesis(subjectId)
    addStep('genesis', Boolean(genesis), genesis ? `born_at=${genesis.born_at ?? 'unknown'}` : 'genesis record missing')
    if (!genesis) fail('genesis-missing', 'genesis record missing')
  }

  const lifecycle = typeof store.getLifecycle === 'function' ? store.getLifecycle(subjectId) : null
  addStep('lifecycle', Boolean(lifecycle), lifecycle ? `state=${lifecycle.state} epoch=${lifecycle.epoch}` : 'lifecycle record missing')
  if (!lifecycle) fail('lifecycle-missing', 'lifecycle record missing')

  // 2. seed -> active transition
  const activation = lifecycle ? findActivation(store, subjectId) : null
  const activationOk = addStep('seed-to-active', Boolean(activation), activation ? `at=${activation.at} epoch=${activation.epoch}` : 'no seed→active lifecycle transition')
  if (!activationOk) fail('activation-missing', 'no seed→active lifecycle transition')
  else if (activation.at == null) {
    addStep('seed-to-active', false, 'seed→active transition has no timestamp')
    fail('activation-timestamp-missing', 'seed→active transition has no timestamp')
  }

  // 3. seed backup, valid and taken while still in seed
  const seedScan = scanBackups(seedBackupDir, subjectId, SEED_BACKUP_REASON, 'seed', scan)
  const seedBackup = seedScan.valid[0] ?? null
  const seedBackupOk = addStep('seed-backup', Boolean(seedBackup), seedBackup ? `path=${seedBackup.backupPath}` : 'no valid seed backup (absent, invalid, or lifecycle state not seed)')
  if (!seedBackupOk) fail('seed-backup-missing', 'no valid seed backup (absent, invalid, or lifecycle state not seed)')
  if (seedBackupOk && activationOk && activation.at != null) {
    const before = seedBackup.manifest.created_at <= activation.at
    addStep('seed-backup-before-activation', before, `created_at=${seedBackup.manifest.created_at} activation=${activation.at}`)
    if (!before) fail('seed-backup-after-activation', `seed backup created_at=${seedBackup.manifest.created_at} > activation=${activation.at}`)
  }

  // 4. first memory exists and comes after activation
  const firstMemory = readFirstMemory(store, subjectId)
  const firstMemoryOk = addStep('first-memory', Boolean(firstMemory), firstMemory ? `id=${firstMemory.id} created_at=${firstMemory.createdAt}` : 'no non-deleted episode')
  if (!firstMemoryOk) fail('first-memory-missing', 'no non-deleted episode')
  if (firstMemoryOk && activationOk && activation.at != null) {
    const after = firstMemory.createdAt != null && firstMemory.createdAt >= activation.at
    addStep('first-memory-after-activation', after, `created_at=${firstMemory.createdAt} activation=${activation.at}`)
    if (!after) fail('first-memory-before-activation', `first memory created_at=${firstMemory.createdAt} < activation=${activation.at}`)
  }

  // 5. active backup, valid, after activation and after the first memory, distinct from seed
  const activeScan2 = scanBackups(backupDir, subjectId, ACTIVE_BACKUP_REASON, 'active', scan)
  const activeBackup = activeScan2.valid[0] ?? null
  if (!activeBackup) {
    addStep('active-backup', false, 'no valid active_first_memory backup (absent, invalid, or lifecycle state not active)')
    fail('active-backup-missing', 'no valid active_first_memory backup (absent, invalid, or lifecycle state not active)')
  } else {
    const problems = []
    const createdAt = activeBackup.manifest.created_at
    if (activationOk && activation.at != null && createdAt < activation.at) {
      problems.push(`active backup created_at=${createdAt} < activation=${activation.at}`)
      fail('active-backup-before-activation', `active backup created_at=${createdAt} < activation=${activation.at}`)
    }
    if (firstMemory && firstMemory.createdAt != null && createdAt < firstMemory.createdAt) {
      problems.push(`active backup created_at=${createdAt} < first memory=${firstMemory.createdAt}`)
      fail('active-backup-before-first-memory', `active backup created_at=${createdAt} < first memory=${firstMemory.createdAt}`)
    }
    if (seedBackup && activeBackup.backupPath === seedBackup.backupPath) {
      problems.push('active backup is the same file as seed backup')
      fail('active-backup-not-distinct', 'active backup is the same file as seed backup')
    }
    addStep('active-backup', problems.length === 0, `path=${activeBackup.backupPath}${problems.length ? `; ${problems.join('; ')}` : ''}`)
  }

  // 6. every manifest in the two directories must be readable
  const invalidManifests = [...seedScan.invalid, ...activeScan2.invalid]
  const manifestsReadable = addStep('manifests-readable', invalidManifests.length === 0, invalidManifests.length ? `${invalidManifests.length} manifest(s) unreadable: ${invalidManifests.map((item) => item.manifestPath).join(', ')}` : 'all manifests parsed')
  if (!manifestsReadable) {
    fail('manifest-unreadable', `${invalidManifests.length} manifest(s) unreadable: ${invalidManifests.map((item) => item.manifestPath).join(', ')}`)
  }

  return {
    ok: violations.length === 0,
    subjectId,
    verifiedAt: resolveNow(now),
    lifecycle,
    activation,
    firstMemory,
    seedBackup: seedBackup ? { path: seedBackup.backupPath, manifest: seedBackup.manifest } : null,
    activeBackup: activeBackup ? { path: activeBackup.backupPath, manifest: activeBackup.manifest } : null,
    seedBackups: seedScan.valid.map((entry) => entry.backupPath),
    activeBackups: activeScan2.valid.map((entry) => entry.backupPath),
    rejectedBackups: [...seedScan.rejected, ...activeScan2.rejected],
    invalidManifests,
    steps,
    violations,
  }
}
