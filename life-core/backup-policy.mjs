/**
 * Periodic backup policy for life-core (NFR-01 / NFR-05 / NFR-07, P4 S3).
 *
 * This module is a self-contained scheduler + policy layer around
 * `backup-hwm.mjs` (`createLifePackage` / `verifyLifePackage`). It does NOT
 * import capture, LifeStore or any real data directory, and it does not open
 * a database: the caller injects
 *   - `snapshot(tmpPath)`: produce a consistent plaintext snapshot (for example
 *     `store.backupTo(tmpPath)`, which uses SQLite `VACUUM INTO`), and
 *   - `getKeys()` / `encryptionKey` + `signingKey`: backup key material.
 *
 * What it adds on top of the primitives:
 *   1. Periodic scheduling, default every 5 minutes (`intervalMs`, also
 *      configurable), with startup catch-up and drift-free single timer.
 *   2. Encrypted LifePackage by default. Every produced package is verified
 *      (manifest signature, ciphertext checksum, checkpoint) before it is
 *      counted as a success; the temporary plaintext snapshot is removed.
 *      Plaintext backups are refused unless `encrypt:false` is combined with
 *      an explicit `allowPlaintext:true` (migration only).
 *   3. Automatic prune of policy-owned backups past `retentionDays` (default
 *      14 days) or beyond `maxBackups`, always keeping at least `keepCount`
 *      newest copies, never touching seed/active/foreign backups.
 *   4. Failure handling: every failure is recorded with a stable error code,
 *      `consecutiveFailures`, exponential retry backoff and a durable pending
 *      todo. A later success resolves the todo.
 *   5. RPO/RTO observability: observed RPO (`now - lastSuccessAt`), observed
 *      RTO from recorded restore drills, target comparison and due flags.
 *   6. Manifest verification for every backup in the backup directory
 *      (`verifyBackups()`), reporting tampered/corrupt files without deleting
 *      them.
 *
 * State (totals, todos, recent runs/drills) is kept in memory by default and
 * can be persisted through `statePath` (atomic 0600 JSON) or a custom
 * `stateStore`. State never contains key material. No method writes to the
 * real life.db; the only filesystem writes are the backups, their manifests,
 * temporary snapshot files inside `backupDir`, and the optional state file.
 *
 * Wiring sketch (done by a later task, not here):
 *
 *   const policy = createBackupPolicy({
 *     backupDir: join(dataDir, 'backups'),
 *     statePath: join(dataDir, 'backup-policy.state.json'),
 *     subjectId: 'default',
 *     getKeys: () => loadBackupKeys(join(dataDir, 'keys', 'backup.key')),
 *     snapshot: (tmpPath) => store.backupTo(tmpPath),
 *     getLedgerSeq: () => readCurrentLedgerSeq(),
 *     validateSnapshot: (tmpPath) => verifyBackup(tmpPath),
 *   })
 *   await policy.start()          // immediate catch-up when overdue, then timer
 *   ...
 *   await policy.getStatus()      // RPO/RTO + pending todos
 *   await policy.stop()
 *
 * Errors are fail-closed and carry a stable `code`; messages and state never
 * include secret material.
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createLifePackage,
  signManifest,
  verifyLifePackage,
  verifyManifestSignature,
} from './backup-hwm.mjs'

export const POLICY_ID = 'life-backup-policy'
export const STATE_VERSION = 1

/** NFR-01 target: RPO <= 5 minutes. Default interval therefore is 5 minutes. */
export const DEFAULT_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_RPO_TARGET_MS = 5 * 60 * 1000
/** NFR-01 target: RTO <= 15 minutes. */
export const DEFAULT_RTO_TARGET_MS = 15 * 60 * 1000
/** MVP rolling retention (NFR-07). User deletion always wins (FR-10). */
export const DEFAULT_RETENTION_DAYS = 14
export const DEFAULT_KEEP_COUNT = 1
export const DEFAULT_RETRY_BASE_MS = 30 * 1000
export const DEFAULT_DRILL_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_TEMP_MAX_AGE_MS = 60 * 60 * 1000
export const MIN_INTERVAL_MS = 1000
export const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000
export const MAX_RUN_HISTORY = 50
export const MAX_TODO_HISTORY = 20
export const MAX_DRILL_HISTORY = 20

export const DEFAULT_BACKUP_POLICY = Object.freeze({
  intervalMs: DEFAULT_INTERVAL_MS,
  rpoTargetMs: DEFAULT_RPO_TARGET_MS,
  rtoTargetMs: DEFAULT_RTO_TARGET_MS,
  retentionDays: DEFAULT_RETENTION_DAYS,
  keepCount: DEFAULT_KEEP_COUNT,
  maxBackups: 0,
  retryBaseMs: DEFAULT_RETRY_BASE_MS,
  retryMaxMs: DEFAULT_INTERVAL_MS,
  drillIntervalMs: DEFAULT_DRILL_INTERVAL_MS,
  encrypt: true,
  allowPlaintext: false,
  autoPrune: true,
  runOnStart: true,
  subjectId: 'default',
  reason: 'periodic',
})

const DAY_MS = 24 * 60 * 60 * 1000
const PACKAGE_EXT = '.life'
const PLAINTEXT_EXT = '.db'
const MANIFEST_SUFFIX = '.manifest.json'
const HEX64 = /^[0-9a-f]{64}$/i
const SNAPSHOT_PREFIX = '.snapshot-'
const RESERVED_MANIFEST_FIELDS = new Set([
  'format_version', 'schema_version', 'package_id', 'subject_id', 'snapshot_id',
  'created_at', 'reason', 'scope', 'excluded', 'checksum', 'encryption',
  'tombstone_checkpoint', 'retention_until', 'signature', 'policy',
  'policy_interval_ms', 'retention_days', 'encrypted', 'lifecycle',
])
const FORBIDDEN_MANIFEST_FIELDS = new Set([
  'key', 'secret', 'private_key', 'privateKey', 'signing_key', 'encryption_key',
  'backup_key', 'encryptionKey', 'signingKey',
])
const PROTECTED_REASONS = new Set(['seed', 'active_first_memory'])

export class BackupPolicyError extends Error {
  constructor(code, message, details = {}, options = {}) {
    super(message, options)
    this.name = 'BackupPolicyError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details) {
  throw new BackupPolicyError(code, message, details)
}

function codeOf(error, fallback = 'BACKUP_FAILED') {
  if (error && typeof error.code === 'string' && error.code.length > 0) return error.code
  return fallback
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function sha256HexFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function sanitizeErrorMessage(message, keys = null) {
  let text = String(message ?? '')
  if (keys) {
    for (const key of [keys.encryptionKey, keys.signingKey]) {
      if (Buffer.isBuffer(key) && key.length > 0) {
        text = text.split(key.toString('hex')).join('[redacted]')
        text = text.split(key.toString('base64')).join('[redacted]')
      } else if (typeof key === 'string' && key.length >= 16) {
        text = text.split(key).join('[redacted]')
      }
    }
  }
  return text.slice(0, 300)
}

function fsyncDirectory(path) {
  try {
    const fd = openSync(dirname(path), 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch {
    // Directory fsync is best-effort on platforms that do not allow it.
  }
}

function writeFileAtomic0600(path, content) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tmp, content, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    const fd = openSync(tmp, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, path)
    fsyncDirectory(path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/* -------------------------------------------------------------------------- */
/* Derived keys                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Derive the LifePackage manifest signing key from the raw 32-byte backup key.
 * This is the exact derivation used by cli.mjs and ui.mjs
 * (`HMAC-SHA256(key, 'life-package-sign')`), so packages created here verify
 * with the existing CLI/UI helpers.
 */
export function deriveSigningKey(backupKey) {
  if (!Buffer.isBuffer(backupKey) || backupKey.length !== 32) {
    fail('KEY_INVALID', 'backup key must be a 32-byte Buffer')
  }
  return createHmac('sha256', backupKey).update('life-package-sign').digest()
}

/**
 * Load the backup key from a 0600 key file and derive package keys. The key
 * file must not be group/world accessible; the key is never logged or
 * serialized by this module.
 */
export function loadBackupKeys(keyPath) {
  if (typeof keyPath !== 'string' || keyPath.length === 0) fail('KEY_MISSING', 'backup key path is required')
  if (!existsSync(keyPath)) fail('KEY_MISSING', `backup key not found: ${keyPath}`)
  const stats = statSync(keyPath)
  if (!stats.isFile()) fail('KEY_INVALID', `backup key is not a regular file: ${keyPath}`)
  if ((stats.mode & 0o077) !== 0) {
    fail('KEY_PERMISSIONS', `backup key file must not be group/world accessible (chmod 600): ${keyPath}`)
  }
  const encryptionKey = readFileSync(keyPath)
  if (encryptionKey.length !== 32) fail('KEY_INVALID', 'backup key must be exactly 32 bytes')
  return { keyPath, encryptionKey, signingKey: deriveSigningKey(encryptionKey) }
}

/* -------------------------------------------------------------------------- */
/* Pure scheduling helper                                                     */
/* -------------------------------------------------------------------------- */

/** Exponential retry backoff: base * 2^(attempts-1), capped at max. */
export function computeBackoffMs(attempts, { retryBaseMs = DEFAULT_RETRY_BASE_MS, retryMaxMs = DEFAULT_INTERVAL_MS } = {}) {
  const n = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1
  const exp = Math.min(n - 1, 30)
  return Math.min(retryMaxMs, retryBaseMs * 2 ** exp)
}

/**
 * Milliseconds until the next backup attempt (0 = due now).
 * Pure: no I/O, no clock of its own.
 *
 * A healthy policy is due at `lastSuccessAt + intervalMs`. After a failure the
 * next attempt is brought forward to `lastFailureAt + backoff`, so a transient
 * error is retried before the regular cadence. With no successful backup yet
 * the policy is due immediately (or at the retry time if it has failures).
 */
export function nextBackupDelay({
  now = Date.now(),
  lastSuccessAt = null,
  consecutiveFailures = 0,
  lastFailureAt = null,
  intervalMs = DEFAULT_INTERVAL_MS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = intervalMs,
} = {}) {
  if (!Number.isFinite(now)) fail('INVALID_ARGS', 'now must be a finite number')
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) fail('INVALID_ARGS', 'intervalMs must be a positive finite number')
  const failures = Number.isSafeInteger(consecutiveFailures) && consecutiveFailures > 0 ? consecutiveFailures : 0
  const hasSuccess = typeof lastSuccessAt === 'number' && Number.isFinite(lastSuccessAt)
  let dueAt = hasSuccess ? lastSuccessAt + intervalMs : now
  const hasFailure = typeof lastFailureAt === 'number' && Number.isFinite(lastFailureAt)
  if (failures > 0 && hasFailure && (!hasSuccess || lastFailureAt >= lastSuccessAt)) {
    const retryAt = lastFailureAt + computeBackoffMs(failures, { retryBaseMs, retryMaxMs })
    // With no successful backup yet, the retry time is the only deadline
    // (otherwise "due now" would win and the backoff would be ignored).
    dueAt = hasSuccess ? Math.min(dueAt, retryAt) : retryAt
  }
  return Math.max(0, Math.round(dueAt - now))
}

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

export function createEmptyState() {
  return {
    version: STATE_VERSION,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastCompletedAt: null,
    lastFailureAt: null,
    lastDurationMs: null,
    lastBackupPath: null,
    lastChecksum: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    consecutiveFailures: 0,
    nextRetryAt: null,
    todos: [],
    runs: [],
    restoreDrills: [],
    lastRestoreDrill: null,
  }
}

function normalizeState(raw) {
  const base = createEmptyState()
  if (!isPlainObject(raw)) return base
  const state = { ...base, ...raw, version: STATE_VERSION }
  state.runs = Array.isArray(raw.runs) ? raw.runs.filter(isPlainObject).slice(0, MAX_RUN_HISTORY) : []
  state.todos = Array.isArray(raw.todos) ? raw.todos.filter(isPlainObject).slice(0, MAX_TODO_HISTORY * 4) : []
  state.restoreDrills = Array.isArray(raw.restoreDrills) ? raw.restoreDrills.filter(isPlainObject).slice(0, MAX_DRILL_HISTORY) : []
  state.consecutiveFailures = Number.isSafeInteger(raw.consecutiveFailures) && raw.consecutiveFailures >= 0
    ? raw.consecutiveFailures
    : 0
  return state
}

function trimTodos(state) {
  const pending = state.todos.filter((todo) => todo.status === 'pending')
  const resolved = state.todos.filter((todo) => todo.status !== 'pending').slice(0, MAX_TODO_HISTORY)
  state.todos = [...pending, ...resolved]
}

function upsertTodo(state, kind, { now, attempts = 1, lastErrorCode = null, message = null, retryAt = null }) {
  let todo = state.todos.find((item) => item.kind === kind && item.status === 'pending')
  if (!todo) {
    todo = {
      id: `${kind}:${now}`,
      kind,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      lastErrorCode: null,
      message: null,
      retryAt: null,
      resolvedAt: null,
      resolution: null,
    }
    state.todos.unshift(todo)
  }
  todo.attempts = attempts
  todo.lastErrorCode = lastErrorCode
  todo.message = message
  todo.retryAt = retryAt
  todo.updatedAt = now
  trimTodos(state)
  return todo
}

function resolvePendingTodos(state, kind, now, resolution) {
  for (const todo of state.todos) {
    if (todo.kind === kind && todo.status === 'pending') {
      todo.status = 'resolved'
      todo.resolvedAt = now
      todo.resolution = resolution
      todo.retryAt = null
      todo.updatedAt = now
    }
  }
  trimTodos(state)
}

function pushRun(state, run) {
  state.runs.unshift(run)
  if (state.runs.length > MAX_RUN_HISTORY) state.runs.length = MAX_RUN_HISTORY
}

/** In-memory state store (default). Useful for tests and read-only eval. */
export function createMemoryStateStore(initial = null) {
  let snapshot = initial === null || initial === undefined ? null : JSON.parse(JSON.stringify(initial))
  return {
    kind: 'memory',
    load() {
      return snapshot === null ? null : JSON.parse(JSON.stringify(snapshot))
    },
    save(state) {
      snapshot = JSON.parse(JSON.stringify(state))
    },
  }
}

/**
 * Durable JSON state store (atomic tmp -> fsync -> rename, 0600). Corrupt
 * state fails closed with STATE_CORRUPT so a silent reset cannot hide a
 * pending retry or a rolled-back RPO baseline.
 */
export function createJsonStateStore(path) {
  if (typeof path !== 'string' || path.length === 0) fail('INVALID_POLICY', 'statePath must be a non-empty string')
  return {
    kind: 'json',
    path,
    load() {
      if (!existsSync(path)) return null
      let parsed
      try {
        parsed = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        fail('STATE_CORRUPT', `backup policy state is not valid JSON: ${path}`)
      }
      if (!isPlainObject(parsed)) fail('STATE_CORRUPT', `backup policy state must be a JSON object: ${path}`)
      return parsed
    },
    save(state) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileAtomic0600(path, JSON.stringify(state, null, 2))
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Policy configuration                                                       */
/* -------------------------------------------------------------------------- */

function requireNumber(value, name, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (
    typeof value !== 'number' || !Number.isFinite(value)
    || (integer && !Number.isSafeInteger(value))
    || value < min || value > max
  ) {
    fail('INVALID_POLICY', `${name} must be ${integer ? 'an integer' : 'a finite number'} in [${min}, ${max}]`, { field: name })
  }
  return value
}

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) fail('INVALID_POLICY', `${name} must be a non-empty string`, { field: name })
  return value
}

function prepareManifestExtras(extra, keys) {
  if (extra === undefined || extra === null) return {}
  if (!isPlainObject(extra)) fail('INVALID_POLICY', 'manifest extras must be a plain object')
  const clean = {}
  for (const [name, value] of Object.entries(extra)) {
    if (RESERVED_MANIFEST_FIELDS.has(name)) {
      fail('INVALID_POLICY', `manifest extra field "${name}" is reserved by the backup policy`)
    }
    if (FORBIDDEN_MANIFEST_FIELDS.has(name)) {
      fail('INVALID_POLICY', `manifest extra field "${name}" may not contain secrets`)
    }
    clean[name] = value
  }
  const text = JSON.stringify(clean)
  if (keys) {
    for (const key of [keys.encryptionKey, keys.signingKey]) {
      if (Buffer.isBuffer(key) && key.length > 0) {
        if (text.includes(key.toString('hex')) || text.includes(key.toString('base64'))) {
          fail('MANIFEST_SECRET_LEAK', 'manifest extras contain raw key material')
        }
      }
    }
  }
  return clean
}

/**
 * Validate and normalize policy options. Throws BackupPolicyError with code
 * INVALID_POLICY (or PLAINTEXT_BACKUP_REFUSED) before any file is touched.
 */
export function resolveBackupPolicyConfig(options = {}) {
  if (!isPlainObject(options)) fail('INVALID_POLICY', 'options object is required')

  const backupDir = requireNonEmptyString(options.backupDir, 'backupDir')
  const intervalMs = requireNumber(options.intervalMs ?? DEFAULT_INTERVAL_MS, 'intervalMs', {
    min: MIN_INTERVAL_MS, max: MAX_INTERVAL_MS, integer: true,
  })
  const rpoTargetMs = requireNumber(options.rpoTargetMs ?? DEFAULT_RPO_TARGET_MS, 'rpoTargetMs', {
    min: 1000, max: MAX_INTERVAL_MS, integer: true,
  })
  const rtoTargetMs = requireNumber(options.rtoTargetMs ?? DEFAULT_RTO_TARGET_MS, 'rtoTargetMs', {
    min: 1000, max: 7 * DAY_MS, integer: true,
  })
  const retentionDays = requireNumber(options.retentionDays ?? DEFAULT_RETENTION_DAYS, 'retentionDays', {
    min: 1 / (24 * 60), max: 3650,
  })
  const keepCount = requireNumber(options.keepCount ?? DEFAULT_KEEP_COUNT, 'keepCount', {
    min: 1, max: 1000, integer: true,
  })
  const maxBackups = requireNumber(options.maxBackups ?? 0, 'maxBackups', {
    min: 0, max: 100000, integer: true,
  })
  const retryBaseMs = requireNumber(options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS, 'retryBaseMs', {
    min: 1000, max: MAX_INTERVAL_MS, integer: true,
  })
  const retryMaxMs = requireNumber(options.retryMaxMs ?? Math.max(intervalMs, retryBaseMs), 'retryMaxMs', {
    min: retryBaseMs, max: MAX_INTERVAL_MS, integer: true,
  })
  const drillIntervalMs = requireNumber(options.drillIntervalMs ?? DEFAULT_DRILL_INTERVAL_MS, 'drillIntervalMs', {
    min: 1000, max: 365 * DAY_MS, integer: true,
  })
  const tempMaxAgeMs = requireNumber(options.tempMaxAgeMs ?? DEFAULT_TEMP_MAX_AGE_MS, 'tempMaxAgeMs', {
    min: 1000, max: 30 * DAY_MS, integer: true,
  })

  const encrypt = options.encrypt !== false
  const allowPlaintext = options.allowPlaintext === true
  if (!encrypt && !allowPlaintext) {
    fail(
      'PLAINTEXT_BACKUP_REFUSED',
      'backup policy creates encrypted LifePackage by default; pass encrypt:false together with allowPlaintext:true only for an explicit legacy plaintext migration',
    )
  }

  const subjectId = requireNonEmptyString(options.subjectId ?? DEFAULT_BACKUP_POLICY.subjectId, 'subjectId')
  const reason = requireNonEmptyString(options.reason ?? DEFAULT_BACKUP_POLICY.reason, 'reason')
  if (PROTECTED_REASONS.has(reason)) {
    fail('INVALID_POLICY', `reason "${reason}" is reserved for bootstrap backups; periodic backups may not reuse it`)
  }

  const pruneReasonsInput = options.pruneReasons ?? [reason]
  if (!Array.isArray(pruneReasonsInput) || pruneReasonsInput.some((item) => typeof item !== 'string' || item.length === 0)) {
    fail('INVALID_POLICY', 'pruneReasons must be an array of non-empty strings')
  }
  // Seed/active bootstrap backups are never prune targets, even if a caller
  // accidentally lists their reasons.
  const pruneReasons = [...new Set([reason, ...pruneReasonsInput])]
    .filter((item) => !PROTECTED_REASONS.has(item))

  let snapshot = options.snapshot
  if (snapshot === undefined && options.store && typeof options.store.backupTo === 'function') {
    snapshot = (tmpPath) => options.store.backupTo(tmpPath)
  }
  if (typeof snapshot !== 'function') {
    fail('INVALID_POLICY', 'snapshot(tmpPath) is required (or pass a store with backupTo(tmpPath))')
  }

  const hasStaticKeys = options.encryptionKey !== undefined || options.signingKey !== undefined
  if (hasStaticKeys && options.getKeys !== undefined) {
    fail('INVALID_POLICY', 'pass either encryptionKey/signingKey or getKeys(), not both')
  }
  if (options.getKeys !== undefined && typeof options.getKeys !== 'function') {
    fail('INVALID_POLICY', 'getKeys must be a function returning { encryptionKey, signingKey }')
  }

  const getLedgerSeq = options.getLedgerSeq ?? 0
  if (typeof getLedgerSeq !== 'function' && !(Number.isSafeInteger(getLedgerSeq) && getLedgerSeq >= 0)) {
    fail('INVALID_POLICY', 'getLedgerSeq must be a function or a non-negative integer')
  }
  const getLedgerHeadHash = options.getLedgerHeadHash ?? null
  if (
    typeof getLedgerHeadHash !== 'function'
    && getLedgerHeadHash !== null
    && (typeof getLedgerHeadHash !== 'string' || !HEX64.test(getLedgerHeadHash))
  ) {
    fail('INVALID_POLICY', 'getLedgerHeadHash must be a function, a 64-char hex string, or null')
  }

  const validateSnapshot = options.validateSnapshot ?? null
  if (validateSnapshot !== null && typeof validateSnapshot !== 'function') {
    fail('INVALID_POLICY', 'validateSnapshot must be a function when provided')
  }

  const clock = options.clock ?? (() => Date.now())
  if (typeof clock !== 'function') fail('INVALID_POLICY', 'clock must be a function returning epoch milliseconds')

  const timers = options.timers ?? { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
  if (!timers || typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') {
    fail('INVALID_POLICY', 'timers must provide setTimeout and clearTimeout')
  }

  let stateStore
  if (options.stateStore !== undefined) {
    if (options.statePath !== undefined) fail('INVALID_POLICY', 'pass either stateStore or statePath, not both')
    const store = options.stateStore
    if (!store || typeof store.load !== 'function' || typeof store.save !== 'function') {
      fail('INVALID_POLICY', 'stateStore must implement load() and save(state)')
    }
    stateStore = store
  } else if (options.statePath !== undefined) {
    stateStore = createJsonStateStore(requireNonEmptyString(options.statePath, 'statePath'))
  } else {
    stateStore = createMemoryStateStore()
  }

  const manifestExtras = prepareManifestExtras(options.manifest, hasStaticKeys
    ? { encryptionKey: options.encryptionKey, signingKey: options.signingKey }
    : null)

  const config = {
    policyId: POLICY_ID,
    backupDir,
    intervalMs,
    rpoTargetMs,
    rtoTargetMs,
    retentionDays,
    keepCount,
    maxBackups,
    retryBaseMs,
    retryMaxMs,
    drillIntervalMs,
    tempMaxAgeMs,
    encrypt,
    allowPlaintext,
    subjectId,
    reason,
    pruneReasons,
    autoPrune: options.autoPrune !== false,
    runOnStart: options.runOnStart !== false,
    manifestExtras,
    snapshot,
    getKeys: options.getKeys ?? null,
    getLedgerSeq,
    getLedgerHeadHash,
    validateSnapshot,
    stateStore,
    clock,
    timers,
  }
  if (hasStaticKeys) {
    Object.defineProperty(config, 'staticKeys', {
      value: Object.freeze({ encryptionKey: options.encryptionKey, signingKey: options.signingKey }),
      enumerable: false,
    })
  }
  return config
}

/* -------------------------------------------------------------------------- */
/* Backup manifest verification                                               */
/* -------------------------------------------------------------------------- */

function verifyPlaintextBackup(backupPath, { signingKey, now, expectedSubjectId }) {
  if (!existsSync(backupPath)) fail('PACKAGE_MISSING', `backup missing: ${backupPath}`)
  const manifestPath = `${backupPath}${MANIFEST_SUFFIX}`
  if (!existsSync(manifestPath)) fail('MANIFEST_MISSING', `manifest missing: ${manifestPath}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    fail('MANIFEST_CORRUPT', 'manifest is not valid JSON')
  }
  if (!isPlainObject(manifest)) fail('MANIFEST_INVALID', 'manifest is not an object')
  const policyOwned = manifest.policy === POLICY_ID
  if (policyOwned) {
    // Policy-created plaintext packages must be signed; an unsigned manifest
    // claiming to be policy-owned is treated as tampered.
    verifyManifestSignature(manifest, signingKey)
  } else if (manifest.signature) {
    verifyManifestSignature(manifest, signingKey)
  }
  if (!Array.isArray(manifest.excluded) || !manifest.excluded.includes('keys')) {
    fail('MANIFEST_INVALID', 'manifest excluded scope must list keys')
  }
  if (manifest.encryption !== null && manifest.encryption !== undefined) {
    fail('MANIFEST_INVALID', 'plaintext backup manifest must not claim encryption')
  }
  if (manifest.checksum?.algorithm !== 'sha256' || typeof manifest.checksum?.value !== 'string') {
    fail('MANIFEST_INVALID', 'manifest checksum is missing or unsupported')
  }
  if (manifest.retention_until !== null && manifest.retention_until !== undefined && now > manifest.retention_until) {
    fail('PACKAGE_RETENTION_EXPIRED', 'backup package retention has expired')
  }
  if (
    expectedSubjectId !== null && expectedSubjectId !== undefined
    && manifest.subject_id !== null && manifest.subject_id !== undefined
    && manifest.subject_id !== expectedSubjectId
  ) {
    fail('MANIFEST_SUBJECT_MISMATCH', 'backup package subject does not match expected subject')
  }
  const actualChecksum = sha256HexFile(backupPath)
  if (actualChecksum !== manifest.checksum.value) {
    fail('CHECKSUM_MISMATCH', 'plaintext backup checksum mismatch (tampered or corrupt)')
  }
  return { ok: true, manifest, manifestPath, checksum: actualChecksum, signed: Boolean(manifest.signature) }
}

/**
 * Verify one backup file and its manifest.
 *  - `.life`  -> encrypted LifePackage via verifyLifePackage (signature,
 *                ciphertext checksum, excluded scope, checkpoint).
 *  - `.db`    -> plaintext backup + JSON manifest (signature when present or
 *                policy-owned, checksum, excluded scope).
 * Never throws for an invalid backup: returns `{ ok:false, errorCode }`.
 */
export function verifyBackupFile(backupPath, {
  encryptionKey,
  signingKey,
  now = Date.now(),
  expectedSubjectId = null,
  maxCheckpointAgeMs = null,
} = {}) {
  const kind = typeof backupPath === 'string' && backupPath.endsWith(PACKAGE_EXT)
    ? 'life-package'
    : (typeof backupPath === 'string' && backupPath.endsWith(PLAINTEXT_EXT) ? 'plaintext' : 'unknown')
  try {
    if (typeof backupPath !== 'string' || backupPath.length === 0) fail('INVALID_ARGS', 'backupPath is required')
    if (kind === 'life-package') {
      if (!existsSync(backupPath)) fail('PACKAGE_MISSING', `package missing: ${backupPath}`)
      const result = verifyLifePackage(backupPath, {
        encryptionKey,
        signingKey,
        now,
        maxCheckpointAgeMs,
        expectedSubjectId,
      })
      return {
        ok: true,
        kind,
        backupPath,
        manifestPath: result.manifestPath,
        manifest: result.manifest,
        checksum: result.checksum,
        createdAt: result.manifest.created_at ?? null,
        policyOwned: result.manifest.policy === POLICY_ID,
        signed: true,
      }
    }
    if (kind === 'plaintext') {
      const result = verifyPlaintextBackup(backupPath, { signingKey, now, expectedSubjectId })
      return {
        ok: true,
        kind,
        backupPath,
        manifestPath: result.manifestPath,
        manifest: result.manifest,
        checksum: result.checksum,
        createdAt: result.manifest.created_at ?? null,
        policyOwned: result.manifest.policy === POLICY_ID,
        signed: result.signed,
      }
    }
    fail('UNSUPPORTED_BACKUP_TYPE', `unsupported backup file type: ${backupPath}`)
  } catch (error) {
    return {
      ok: false,
      kind,
      backupPath,
      errorCode: codeOf(error, 'VERIFY_FAILED'),
      errorMessage: sanitizeErrorMessage(error?.message ?? String(error)),
    }
  }
}

/* -------------------------------------------------------------------------- */
/* BackupPolicy                                                               */
/* -------------------------------------------------------------------------- */

export class BackupPolicy {
  constructor(options = {}) {
    const config = resolveBackupPolicyConfig(options)
    this._staticKeys = config.staticKeys ?? null
    this.config = { ...config }
    delete this.config.staticKeys
    this.backupDir = this.config.backupDir
    this.state = createEmptyState()
    this._initPromise = null
    this._initialized = false
    this._started = false
    this._timer = null
    this._inFlight = null
    this._lock = Promise.resolve()
    this._schedulerError = null
    this._lastTick = null
  }

  /* ------------------------------ lifecycle ------------------------------ */

  async init() {
    if (!this._initPromise) {
      this._initPromise = (async () => {
        const loaded = await this.config.stateStore.load()
        this.state = normalizeState(loaded)
        this._initialized = true
        return this.state
      })().catch((error) => {
        this._initPromise = null
        throw error
      })
    }
    await this._initPromise
    return this.state
  }

  _withLock(task) {
    const run = this._lock.then(task, task)
    this._lock = run.then(() => undefined, () => undefined)
    return run
  }

  async _save() {
    await this.config.stateStore.save(this.state)
  }

  _nextDelay(now) {
    return nextBackupDelay({
      now,
      lastSuccessAt: this.state.lastSuccessAt,
      consecutiveFailures: this.state.consecutiveFailures,
      lastFailureAt: this.state.lastFailureAt,
      intervalMs: this.config.intervalMs,
      retryBaseMs: this.config.retryBaseMs,
      retryMaxMs: this.config.retryMaxMs,
    })
  }

  _clearTimer() {
    if (this._timer !== null && this._timer !== undefined) {
      this.config.timers.clearTimeout(this._timer)
      this._timer = null
    }
  }

  _schedule(delayMs) {
    this._clearTimer()
    const delay = Math.max(0, Math.round(delayMs))
    const handle = this.config.timers.setTimeout(() => {
      this._timer = null
      return this.tick().catch((error) => {
        this._schedulerError = {
          code: codeOf(error, 'SCHEDULER_ERROR'),
          message: sanitizeErrorMessage(error?.message ?? String(error)),
          at: this.clockNow(),
        }
        // A scheduler tick must not silently die on a transient error (state
        // I/O, clock, ...): retry after the base backoff while still started.
        if (this._started) {
          this._schedule(Math.min(this.config.retryBaseMs, this.config.intervalMs))
        }
      })
    }, delay)
    if (handle && typeof handle.unref === 'function') handle.unref()
    this._timer = handle
  }

  _scheduleNext() {
    if (!this._started) return
    this._schedule(this._nextDelay(this.clockNow()))
  }

  clockNow() {
    const now = this.config.clock()
    if (!Number.isFinite(now)) fail('CLOCK_INVALID', 'clock() must return a finite epoch millisecond value')
    return now
  }

  /** Start the background schedule. Overdue policies catch up immediately. */
  async start({ runOnStart = this.config.runOnStart } = {}) {
    await this.init()
    if (this._started) return { started: true, alreadyStarted: true, nextRunInMs: this._nextDelay(this.clockNow()) }
    this._started = true
    if (runOnStart) {
      await this.tick()
    } else {
      this._scheduleNext()
    }
    return { started: true, alreadyStarted: false, nextRunInMs: this._nextDelay(this.clockNow()) }
  }

  /** Stop the timer. An in-flight backup is allowed to finish. */
  stop() {
    this._started = false
    this._clearTimer()
    return { stopped: true }
  }

  /**
   * One scheduler tick: run a backup only when due (cadence or retry time).
   * Returns `{ ran, nextDelayMs }`; never throws for backup failures (they are
   * recorded in state + todo and returned in `result`).
   */
  async tick() {
    await this.init()
    if (this._inFlight) return { ran: false, skipped: true, errorCode: 'BACKUP_IN_PROGRESS' }
    const now = this.clockNow()
    const delay = this._nextDelay(now)
    if (delay > 0) {
      if (this._started) this._schedule(delay)
      return { ran: false, nextDelayMs: delay, now }
    }
    const result = await this.runOnce({ trigger: 'scheduled', now })
    return { ran: !result.skipped, nextDelayMs: this._nextDelay(this.clockNow()), result }
  }

  /* ------------------------------ key handling --------------------------- */

  async _resolveKeys() {
    let keys = null
    if (typeof this.config.getKeys === 'function') {
      keys = await this.config.getKeys()
    } else if (this._staticKeys) {
      keys = this._staticKeys
    }
    if (!isPlainObject(keys)) fail('BACKUP_KEYS_MISSING', 'backup keys are not configured')
    const encryptionKey = keys.encryptionKey ?? null
    const signingKey = keys.signingKey ?? null
    const wantsEncryption = this.config.encrypt
    if (wantsEncryption) {
      if (encryptionKey === null && signingKey === null) {
        fail('BACKUP_KEYS_MISSING', 'encrypted LifePackage requires encryptionKey and signingKey')
      }
      if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) {
        fail('BACKUP_KEYS_INVALID', 'encryptionKey must be a 32-byte Buffer')
      }
    } else if (signingKey === null) {
      fail('BACKUP_KEYS_MISSING', 'plaintext migration backups still require a signingKey for the manifest')
    }
    if (
      !(Buffer.isBuffer(signingKey) && signingKey.length >= 32)
      && !(typeof signingKey === 'string' && Buffer.byteLength(signingKey, 'utf8') >= 32)
    ) {
      fail('BACKUP_KEYS_INVALID', 'signingKey must be a Buffer or string of at least 32 bytes')
    }
    return { encryptionKey, signingKey }
  }

  async _resolveCheckpoint() {
    const seqSource = this.config.getLedgerSeq
    const rawSeq = typeof seqSource === 'function' ? await seqSource() : seqSource
    const ledgerSeq = Number(rawSeq ?? 0)
    if (!Number.isSafeInteger(ledgerSeq) || ledgerSeq < 0) {
      fail('LEDGER_SEQ_INVALID', 'ledger seq must be a non-negative integer')
    }
    const hashSource = this.config.getLedgerHeadHash
    let ledgerHeadHash = typeof hashSource === 'function' ? await hashSource() : hashSource
    if (ledgerHeadHash === undefined || ledgerHeadHash === null || ledgerHeadHash === '') ledgerHeadHash = null
    if (ledgerHeadHash !== null && (typeof ledgerHeadHash !== 'string' || !HEX64.test(ledgerHeadHash))) {
      fail('LEDGER_HEAD_HASH_INVALID', 'ledger head hash must be a 64-char hex string or null')
    }
    return { ledgerSeq, ledgerHeadHash }
  }

  /* ------------------------------ run ------------------------------------ */

  _nextDestination(timestamp) {
    const prefix = this.config.encrypt ? 'life-package' : 'life-policy'
    const ext = this.config.encrypt ? PACKAGE_EXT : PLAINTEXT_EXT
    const ts = Math.trunc(timestamp)
    for (let n = 0; n < 10000; n += 1) {
      const name = n === 0 ? `${prefix}-${ts}${ext}` : `${prefix}-${ts}-${n}${ext}`
      const path = join(this.backupDir, name)
      if (!existsSync(path) && !existsSync(`${path}${MANIFEST_SUFFIX}`)) return path
    }
    fail('BACKUP_NAME_EXHAUSTED', 'could not allocate a unique backup destination name')
  }

  async _takeSnapshot(tmpPath, now) {
    const result = await this.config.snapshot(tmpPath, { now, subjectId: this.config.subjectId })
    if (!existsSync(tmpPath)) fail('SNAPSHOT_MISSING', 'snapshot provider did not create the snapshot file')
    const stats = statSync(tmpPath)
    if (!stats.isFile() || stats.size === 0) fail('SNAPSHOT_EMPTY', 'snapshot file is empty')
    if (this.config.validateSnapshot) {
      const verdict = await this.config.validateSnapshot(tmpPath, { size: stats.size, now })
      if (verdict === false) fail('SNAPSHOT_INVALID', 'snapshot validation rejected the snapshot')
    }
    return { size: stats.size, result: result ?? null }
  }

  _manifestFields(now) {
    return {
      ...this.config.manifestExtras,
      subject_id: this.config.subjectId,
      reason: this.config.reason,
      created_at: now,
      retention_days: this.config.retentionDays,
      policy: POLICY_ID,
      policy_interval_ms: this.config.intervalMs,
      lifecycle: null,
    }
  }

  _writePlaintextManifest(destination, manifestFields, signingKey) {
    const checksum = sha256HexFile(destination)
    const manifest = {
      format_version: 1,
      schema_version: 1,
      package_id: `life-package:${randomUUID()}`,
      snapshot_id: checksum.slice(0, 16),
      ...manifestFields,
      scope: ['life.db', 'backups'],
      excluded: ['keys', 'model-weights', 'DSH-session-external-copies'],
      checksum: { algorithm: 'sha256', value: checksum, covers: 'plaintext' },
      encryption: null,
      tombstone_checkpoint: null,
      retention_until: null,
    }
    manifest.signature = { algorithm: 'hmac-sha256', value: signManifest(manifest, signingKey) }
    const manifestPath = `${destination}${MANIFEST_SUFFIX}`
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 })
    chmodSync(manifestPath, 0o600)
    return { manifestPath, manifest, checksum }
  }

  _removeArtifacts(destination) {
    if (!destination) return
    try { rmSync(destination, { force: true }) } catch {}
    try { rmSync(`${destination}${MANIFEST_SUFFIX}`, { force: true }) } catch {}
  }

  async _runLocked({ trigger, now }) {
    const startedAt = Number.isFinite(now) ? now : this.clockNow()
    const state = this.state
    state.lastAttemptAt = startedAt
    let keys = null
    let tmpPath = null
    let destination = null
    let committed = false
    try {
      keys = await this._resolveKeys()
      if (Object.keys(this.config.manifestExtras).length > 0) {
        const extrasText = JSON.stringify(this.config.manifestExtras)
        for (const key of [keys.encryptionKey, keys.signingKey]) {
          if (!Buffer.isBuffer(key) || key.length === 0) continue
          if (extrasText.includes(key.toString('hex')) || extrasText.includes(key.toString('base64'))) {
            fail('MANIFEST_SECRET_LEAK', 'manifest extras contain raw key material')
          }
        }
      }
      mkdirSync(this.backupDir, { recursive: true, mode: 0o700 })
      tmpPath = join(
        this.backupDir,
        `${SNAPSHOT_PREFIX}${Math.trunc(startedAt)}-${process.pid}-${randomBytes(4).toString('hex')}${PLAINTEXT_EXT}`,
      )
      const snapshotInfo = await this._takeSnapshot(tmpPath, startedAt)
      const checkpoint = await this._resolveCheckpoint()
      destination = this._nextDestination(startedAt)
      const manifestFields = this._manifestFields(startedAt)
      let manifestPath
      let encrypted
      if (this.config.encrypt) {
        encrypted = true
        const pkg = createLifePackage({
          sourcePath: tmpPath,
          destination,
          encryptionKey: keys.encryptionKey,
          signingKey: keys.signingKey,
          ledgerSeq: checkpoint.ledgerSeq,
          ledgerHeadHash: checkpoint.ledgerHeadHash,
          now: startedAt,
          manifest: manifestFields,
        })
        manifestPath = pkg.manifestPath
      } else {
        encrypted = false
        copyFileSync(tmpPath, destination)
        chmodSync(destination, 0o600)
        const written = this._writePlaintextManifest(destination, manifestFields, keys.signingKey)
        manifestPath = written.manifestPath
      }

      // Manifest verification is mandatory: a package is only counted as a
      // success after signature, checksum and checkpoint all verify.
      const verified = verifyBackupFile(destination, {
        encryptionKey: keys.encryptionKey,
        signingKey: keys.signingKey,
        now: this.clockNow(),
        expectedSubjectId: this.config.subjectId,
        maxCheckpointAgeMs: null,
      })
      if (!verified.ok) fail(verified.errorCode, verified.errorMessage)
      if (verified.manifest?.policy !== POLICY_ID || verified.manifest?.reason !== this.config.reason) {
        fail('MANIFEST_INVALID', 'created backup manifest does not carry the policy id/reason')
      }
      committed = true

      const finishedAt = this.clockNow()
      const durationMs = Math.max(0, finishedAt - startedAt)
      const bytes = statSync(destination).size
      state.lastSuccessAt = startedAt
      state.lastCompletedAt = finishedAt
      state.lastDurationMs = durationMs
      state.lastBackupPath = destination
      state.lastChecksum = verified.checksum
      state.lastErrorCode = null
      state.lastErrorMessage = null
      state.consecutiveFailures = 0
      state.nextRetryAt = null
      pushRun(state, {
        at: startedAt,
        trigger,
        ok: true,
        durationMs,
        backupPath: destination,
        checksum: verified.checksum,
        bytes,
        encrypted,
        errorCode: null,
      })
      resolvePendingTodos(state, 'backup_failed', finishedAt, 'backup_succeeded')

      let prune = null
      if (this.config.autoPrune) {
        try {
          prune = this._pruneSync({ now: finishedAt })
          resolvePendingTodos(state, 'prune_failed', finishedAt, 'prune_succeeded')
        } catch (error) {
          const code = codeOf(error, 'PRUNE_FAILED')
          const message = sanitizeErrorMessage(error?.message ?? String(error), keys)
          prune = { ok: false, errorCode: code, errorMessage: message }
          upsertTodo(state, 'prune_failed', { now: finishedAt, lastErrorCode: code, message, retryAt: null })
        }
      }

      await this._save()
      return {
        ok: true,
        trigger,
        backupPath: destination,
        manifestPath,
        checksum: verified.checksum,
        bytes,
        encrypted,
        startedAt,
        finishedAt,
        durationMs,
        snapshotBytes: snapshotInfo.size,
        prune,
        todo: null,
      }
    } catch (error) {
      const finishedAt = this.clockNow()
      if (!committed) this._removeArtifacts(destination)
      const code = codeOf(error, 'BACKUP_FAILED')
      const message = sanitizeErrorMessage(error?.message ?? String(error), keys)
      const attempts = (Number.isSafeInteger(state.consecutiveFailures) ? state.consecutiveFailures : 0) + 1
      const retryAt = finishedAt + computeBackoffMs(attempts, {
        retryBaseMs: this.config.retryBaseMs,
        retryMaxMs: this.config.retryMaxMs,
      })
      state.lastFailureAt = finishedAt
      state.lastErrorCode = code
      state.lastErrorMessage = message
      state.consecutiveFailures = attempts
      state.nextRetryAt = retryAt
      state.lastDurationMs = Math.max(0, finishedAt - startedAt)
      pushRun(state, {
        at: startedAt,
        trigger,
        ok: false,
        durationMs: state.lastDurationMs,
        backupPath: destination,
        checksum: null,
        bytes: null,
        encrypted: this.config.encrypt,
        errorCode: code,
      })
      const todo = upsertTodo(state, 'backup_failed', {
        now: finishedAt,
        attempts,
        lastErrorCode: code,
        message,
        retryAt,
      })
      try {
        await this._save()
      } catch {
        // Keep the in-memory failure state; the next run will retry and save.
      }
      return {
        ok: false,
        trigger,
        errorCode: code,
        errorMessage: message,
        attempts,
        retryAt,
        startedAt,
        finishedAt,
        durationMs: state.lastDurationMs,
        todo: { ...todo },
      }
    } finally {
      if (tmpPath && existsSync(tmpPath)) {
        try { rmSync(tmpPath, { force: true }) } catch {}
      }
    }
  }

  /**
   * Run one backup immediately (manual trigger ignores cadence). Never throws
   * for operational failures: returns `{ ok:false, errorCode, todo, ... }` and
   * records a pending retry todo. A concurrent call is skipped.
   */
  async runOnce({ trigger = 'manual', now } = {}) {
    await this.init()
    if (this._inFlight) return { ok: false, skipped: true, errorCode: 'BACKUP_IN_PROGRESS' }
    const run = this._withLock(() => this._runLocked({ trigger, now }))
    this._inFlight = run
    try {
      return await run
    } finally {
      this._inFlight = null
      if (this._started) this._scheduleNext()
    }
  }

  /* ------------------------------ prune ---------------------------------- */

  _pruneSync({ now = this.clockNow(), dryRun = false } = {}) {
    const dir = this.backupDir
    const result = { ok: true, dryRun, now, cutoff: now - this.config.retentionDays * DAY_MS, removed: [], kept: [], ignored: [], skipped: [], removedTemps: [], removedBytes: 0 }
    if (!existsSync(dir)) return result

    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const name = entry.name
      const full = join(dir, name)
      if (name.startsWith(SNAPSHOT_PREFIX)) {
        // Leftover plaintext temp snapshot from a crashed run: never a backup.
        try {
          const stats = statSync(full)
          if (now - stats.mtimeMs > this.config.tempMaxAgeMs) {
            if (!dryRun) rmSync(full, { force: true })
            result.removedTemps.push(full)
          }
        } catch {
          // File disappeared concurrently; nothing to do.
        }
        continue
      }
      if (name.startsWith('.')) continue
      if (name.endsWith(MANIFEST_SUFFIX) || name.endsWith('.sha256')) continue
      if (!name.endsWith(PACKAGE_EXT) && !name.endsWith(PLAINTEXT_EXT)) continue

      const manifestPath = `${full}${MANIFEST_SUFFIX}`
      let manifest
      if (!existsSync(manifestPath)) {
        result.skipped.push({ path: full, reason: 'manifest_missing' })
        continue
      }
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      } catch {
        result.skipped.push({ path: full, reason: 'manifest_corrupt' })
        continue
      }
      const owned = isPlainObject(manifest)
        && manifest.policy === POLICY_ID
        && this.config.pruneReasons.includes(manifest.reason)
      if (!owned) {
        result.ignored.push({ path: full, reason: manifest?.reason ?? null })
        continue
      }
      const createdAt = Number(manifest.created_at)
      if (!Number.isFinite(createdAt)) {
        result.skipped.push({ path: full, reason: 'created_at_invalid' })
        continue
      }
      let bytes = 0
      try { bytes = statSync(full).size } catch {}
      result._files = result._files ?? []
      result._files.push({ path: full, manifestPath, createdAt, bytes })
    }

    const files = (result._files ?? []).sort((a, b) => b.createdAt - a.createdAt || b.path.localeCompare(a.path))
    delete result._files
    const { keepCount, maxBackups } = this.config
    files.forEach((file, index) => {
      const protectedByCount = index < keepCount
      const withinRetention = file.createdAt >= result.cutoff
      const withinMax = maxBackups === 0 || index < maxBackups
      if (protectedByCount || (withinRetention && withinMax)) {
        result.kept.push(file.path)
        return
      }
      if (!dryRun) {
        try {
          rmSync(file.path, { force: true })
          rmSync(file.manifestPath, { force: true })
        } catch {
          result.skipped.push({ path: file.path, reason: 'remove_failed' })
          return
        }
      }
      result.removed.push(file.path)
      result.removedBytes += file.bytes
    })
    return result
  }

  /** Prune policy-owned backups now (retention + count). Never prunes seed/foreign. */
  async prune({ now = this.clockNow(), dryRun = false } = {}) {
    await this.init()
    if (!Number.isFinite(now)) fail('INVALID_ARGS', 'prune now must be a finite number')
    return this._pruneSync({ now, dryRun })
  }

  /* ------------------------------ verification --------------------------- */

  /**
   * Verify every backup in backupDir (both encrypted packages and plaintext
   * backups with manifests). Read-only: invalid backups are reported, never
   * deleted. `policyOwned` marks files created by this policy/reason.
   */
  async verifyBackups({ includeForeign = true, now = this.clockNow(), maxCheckpointAgeMs = null } = {}) {
    await this.init()
    const keys = await this._resolveKeys()
    const dir = this.backupDir
    const files = []
    if (!existsSync(dir)) return { ok: true, now, total: 0, valid: 0, invalid: 0, files }
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()
    for (const name of names) {
      if (name.startsWith('.')) continue
      if (name.endsWith(MANIFEST_SUFFIX) || name.endsWith('.sha256')) continue
      if (!name.endsWith(PACKAGE_EXT) && !name.endsWith(PLAINTEXT_EXT)) continue
      const full = join(dir, name)
      const result = verifyBackupFile(full, {
        encryptionKey: keys.encryptionKey,
        signingKey: keys.signingKey,
        now,
        expectedSubjectId: this.config.subjectId,
        maxCheckpointAgeMs,
      })
      const policyOwned = result.ok === true
        && result.manifest?.policy === POLICY_ID
        && result.manifest?.reason === this.config.reason
      if (!includeForeign && !policyOwned) continue
      files.push({ ...result, policyOwned, foreign: !policyOwned })
    }
    const valid = files.filter((file) => file.ok).length
    return { ok: valid === files.length, now, total: files.length, valid, invalid: files.length - valid, files }
  }

  /* ------------------------------ RTO drills ----------------------------- */

  /**
   * Record a restore drill for RTO observability. The caller performs the
   * restore/verify (for example via restoreLifePackage into a throwaway path)
   * and reports timings here; this module never restores by itself.
   */
  async recordRestoreDrill({
    backupPath = null,
    startedAt,
    completedAt = this.clockNow(),
    ok = true,
    verified = false,
    note = null,
  } = {}) {
    await this.init()
    return this._withLock(async () => {
      if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
        fail('RESTORE_DRILL_INVALID', 'startedAt must be a finite epoch millisecond value')
      }
      if (typeof completedAt !== 'number' || !Number.isFinite(completedAt)) {
        fail('RESTORE_DRILL_INVALID', 'completedAt must be a finite epoch millisecond value')
      }
      if (completedAt < startedAt) fail('RESTORE_DRILL_INVALID', 'completedAt must not be before startedAt')
      const record = {
        backupPath: typeof backupPath === 'string' ? backupPath : null,
        startedAt,
        completedAt,
        durationMs: Math.round(completedAt - startedAt),
        ok: Boolean(ok),
        verified: Boolean(verified),
        note: typeof note === 'string' ? note.slice(0, 200) : null,
        recordedAt: this.clockNow(),
      }
      this.state.restoreDrills.unshift(record)
      if (this.state.restoreDrills.length > MAX_DRILL_HISTORY) this.state.restoreDrills.length = MAX_DRILL_HISTORY
      this.state.lastRestoreDrill = record
      if (record.ok && record.verified) resolvePendingTodos(this.state, 'restore_drill_required', record.recordedAt, 'restore_drill_verified')
      await this._save()
      return { ...record }
    })
  }

  /* ------------------------------ observability -------------------------- */

  /** RPO/RTO + health snapshot. Read-only, no key material. */
  async getStatus(now = this.clockNow()) {
    await this.init()
    if (!Number.isFinite(now)) fail('INVALID_ARGS', 'status now must be a finite number')
    const state = this.state
    const observedRpoMs = state.lastSuccessAt === null || state.lastSuccessAt === undefined
      ? null
      : Math.max(0, now - state.lastSuccessAt)
    let rpoState = 'no_backup'
    if (observedRpoMs !== null) rpoState = observedRpoMs <= this.config.rpoTargetMs ? 'ok' : 'breached'
    const nextDelayMs = this._nextDelay(now)
    const lastDrill = state.lastRestoreDrill ?? null
    const rtoObservedMs = lastDrill && lastDrill.ok === true ? lastDrill.durationMs : null
    const drillDue = !lastDrill || lastDrill.ok !== true || now - lastDrill.completedAt > this.config.drillIntervalMs
    const pendingTodos = state.todos.filter((todo) => todo.status === 'pending')
    return {
      ok: rpoState === 'ok' && state.consecutiveFailures === 0,
      now,
      policy: {
        id: POLICY_ID,
        version: STATE_VERSION,
        intervalMs: this.config.intervalMs,
        rpoTargetMs: this.config.rpoTargetMs,
        rtoTargetMs: this.config.rtoTargetMs,
        cadenceWithinRpoTarget: this.config.intervalMs <= this.config.rpoTargetMs,
        retentionDays: this.config.retentionDays,
        keepCount: this.config.keepCount,
        maxBackups: this.config.maxBackups,
        retryBaseMs: this.config.retryBaseMs,
        retryMaxMs: this.config.retryMaxMs,
        drillIntervalMs: this.config.drillIntervalMs,
        encrypt: this.config.encrypt,
        subjectId: this.config.subjectId,
        reason: this.config.reason,
        autoPrune: this.config.autoPrune,
        backupDir: this.config.backupDir,
        started: this._started,
        running: Boolean(this._inFlight),
      },
      rpo: {
        state: rpoState,
        targetMs: this.config.rpoTargetMs,
        observedMs: observedRpoMs,
        withinTarget: rpoState === 'ok',
        cadenceWithinTarget: this.config.intervalMs <= this.config.rpoTargetMs,
        lastSuccessAt: state.lastSuccessAt,
        lastCompletedAt: state.lastCompletedAt,
        nextRunInMs: nextDelayMs,
        nextRetryAt: state.nextRetryAt,
      },
      rto: {
        targetMs: this.config.rtoTargetMs,
        observedMs: rtoObservedMs,
        withinTarget: rtoObservedMs === null ? null : rtoObservedMs <= this.config.rtoTargetMs,
        lastDrill: lastDrill ? { ...lastDrill } : null,
        drillDue,
        drillIntervalMs: this.config.drillIntervalMs,
        drillsRecorded: state.restoreDrills.length,
      },
      health: {
        consecutiveFailures: state.consecutiveFailures,
        lastAttemptAt: state.lastAttemptAt,
        lastFailureAt: state.lastFailureAt,
        lastErrorCode: state.lastErrorCode,
        lastErrorMessage: state.lastErrorMessage,
        schedulerError: this._schedulerError ? { ...this._schedulerError } : null,
      },
      lastBackup: {
        path: state.lastBackupPath,
        checksum: state.lastChecksum,
        createdAt: state.lastSuccessAt,
        completedAt: state.lastCompletedAt,
        durationMs: state.lastDurationMs,
      },
      pendingTodos: pendingTodos.map((todo) => ({ ...todo })),
      recentRuns: state.runs.slice(0, 10).map((run) => ({ ...run })),
    }
  }

  /** List todos. `status`: 'pending' (default) | 'resolved' | 'all'. */
  async listTodos({ status = 'pending' } = {}) {
    await this.init()
    if (!['pending', 'resolved', 'all'].includes(status)) fail('INVALID_ARGS', 'status must be pending, resolved or all')
    return this.state.todos
      .filter((todo) => status === 'all' || todo.status === status)
      .map((todo) => ({ ...todo }))
  }
}

/** Factory mirroring the class constructor (kept for wiring ergonomics). */
export function createBackupPolicy(options = {}) {
  return new BackupPolicy(options)
}
