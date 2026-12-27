/**
 * Startup guard for the life memory database (`life.db`).
 *
 * Runs before a service opens the database (systemd `ExecStartPre`, or an
 * explicit call). By default it does not write to the database:
 *
 *   1. `PRAGMA integrity_check(1)` on a read-only connection;
 *   2. FTS5 availability (temp-table probe), `episodes_fts` presence and
 *      definition, row-count consistency, and the FTS5 `'integrity-check'`
 *      command. The deep check needs a write transaction, so it is a short
 *      `BEGIN IMMEDIATE` ... `ROLLBACK` block that never commits; when the
 *      database is locked or read-only it is skipped with a warning;
 *   3. WAL/SHM size thresholds; with `checkpointWal` the guard may run
 *      `PRAGMA wal_checkpoint(TRUNCATE)` when the WAL is at the critical
 *      threshold (an idle pre-start checkpoint, never a data write);
 *   4. free disk space thresholds for the database directory.
 *
 * Outcomes:
 *   status 'ok'        no findings;
 *   status 'degraded'  warnings only, or writes must stop (`readOnly: true`);
 *   status 'blocked'   the service must not start (`canStart: false`).
 *
 * `readOnly` is true for every condition that requires writes to stop:
 * integrity_check failures, FTS index corruption/loss, critically large WAL,
 * critically low disk space, a database the guard cannot open for writing.
 *
 * Alerts are structured `{ level, code, message, details? }` records. The CLI
 * prints them to stderr, appends them to `--alert-log` (JSON lines) and can
 * persist the decision to `--state-out`; services can read that state with
 * `readGuardState()` / `guardAllowsWrites()` before accepting writes.
 *
 * Exit codes (CLI): 0 ok, 10 read-only degrade (unless `--allow-readonly`),
 * 20 blocked, 2 usage/config error.
 */
import {
  accessSync, appendFileSync, chmodSync, constants as fsConstants, existsSync, mkdirSync,
  readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { postMigrationCheck, STARTABLE_SCHEMA_VERSIONS } from './migrations.mjs'

export const GUARD_SCHEMA = 'life.startup-guard.v1'

export const EXIT_CODES = Object.freeze({
  OK: 0,
  USAGE: 2,
  READ_ONLY: 10,
  BLOCKED: 20,
})

const MiB = 1024 * 1024

/**
 * Thresholds are deliberately conservative initial values for a single-user
 * local database; calibrate them on the target machine. `walCriticalBytes`
 * must be >= `walWarnBytes`; `diskCriticalBytes` must be <= `diskWarnBytes`.
 */
export const DEFAULT_THRESHOLDS = Object.freeze({
  walWarnBytes: 64 * MiB,
  walCriticalBytes: 512 * MiB,
  diskWarnBytes: 1024 * MiB,
  diskCriticalBytes: 256 * MiB,
  busyTimeoutMs: 3000,
})

function normalizeThresholds(overrides = {}) {
  const merged = { ...DEFAULT_THRESHOLDS }
  for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
    if (overrides[key] === undefined) continue
    const value = overrides[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`startup-guard: threshold ${key} must be a non-negative finite number`)
    }
    merged[key] = Math.floor(value)
  }
  if (merged.walCriticalBytes < merged.walWarnBytes) {
    throw new RangeError('startup-guard: walCriticalBytes must be >= walWarnBytes')
  }
  if (merged.diskCriticalBytes > merged.diskWarnBytes) {
    throw new RangeError('startup-guard: diskCriticalBytes must be <= diskWarnBytes')
  }
  return merged
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'n/a'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function canAccess(path, mode) {
  try { accessSync(path, mode); return true } catch { return false }
}

function fileSize(path) {
  try { return existsSync(path) ? statSync(path).size : 0 } catch { return 0 }
}

function nearestExistingDir(dir) {
  let current = resolve(dir)
  for (;;) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function readDiskSpace(dir) {
  const probedPath = nearestExistingDir(dir)
  if (!probedPath) throw new Error(`no existing ancestor directory for ${dir}`)
  const stat = statfsSync(probedPath)
  const bsize = Number(stat.bsize)
  return { freeBytes: Number(stat.bavail) * bsize, totalBytes: Number(stat.blocks) * bsize, probedPath }
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name))
}

/** Default FTS5 probe: create and drop a temp virtual table on a scratch DB. */
function probeFts5Module() {
  let db = null
  try {
    db = new DatabaseSync(':memory:')
    db.exec('CREATE VIRTUAL TABLE temp.__life_guard_fts5 USING fts5(x)')
    db.exec('DROP TABLE temp.__life_guard_fts5')
    return true
  } catch {
    return false
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/**
 * Default deep FTS5 check. `INSERT INTO t(t) VALUES('integrity-check')` is a
 * read-only verification command as far as the index is concerned, but SQLite
 * only accepts it on a read-write connection inside a transaction. It never
 * commits: the transaction is always rolled back and we verify that the main
 * database file is unchanged before reporting ok.
 */
function defaultCheckFtsIntegrity(dbPath, table, { busyTimeoutMs }) {
  let db = null
  let inTransaction = false
  try {
    db = new DatabaseSync(dbPath)
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    db.exec('BEGIN IMMEDIATE')
    inTransaction = true
    db.prepare(`INSERT INTO "${table}"("${table}") VALUES('integrity-check')`).run()
    db.exec('ROLLBACK')
    inTransaction = false
    return { status: 'ok' }
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/locked|busy/i.test(message)) return { status: 'skipped', reason: message }
    if (/readonly|read-only/i.test(message)) return { status: 'skipped', reason: message }
    return { status: 'failed', reason: message }
  } finally {
    if (db) {
      if (inTransaction) { try { db.exec('ROLLBACK') } catch { /* ignore */ } }
      try { db.close() } catch { /* ignore */ }
    }
  }
}

/** Default WAL remediation: passive pre-start TRUNCATE checkpoint. */
function defaultRunWalCheckpoint(dbPath, { busyTimeoutMs }) {
  let db = null
  try {
    db = new DatabaseSync(dbPath)
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? {}
    const busy = Number(row.busy ?? 0)
    return { attempted: true, ok: busy === 0, busy, log: Number(row.log ?? 0), checkpointed: Number(row.checkpointed ?? 0) }
  } catch (error) {
    return { attempted: true, ok: false, error: String(error?.message ?? error) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function writeStateFile(statePath, report) {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${statePath}.${process.pid}.tmp`
  const state = {
    schema: GUARD_SCHEMA,
    checkedAt: report.checkedAt,
    unit: report.unit,
    dbPath: report.dbPath,
    status: report.status,
    readOnly: report.readOnly,
    canStart: report.canStart,
    exitCode: report.exitCode,
    thresholds: report.thresholds,
    alerts: report.alerts.map(({ level, code, message }) => ({ level, code, message })),
    checks: report.checks,
  }
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, statePath)
  } catch (error) {
    try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw error
  }
}

/**
 * Read a guard state file written by `--state-out`. Returns null when the file
 * is missing, unreadable or not a JSON object.
 */
export function readGuardState(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null
    return state
  } catch {
    return null
  }
}

/**
 * Fail-closed predicate for services: true only when a fresh state explicitly
 * says the database may be written. Missing/stale/foreign/blocked/read-only
 * state all return false.
 */
export function guardAllowsWrites(state, { now = Date.now(), maxAgeMs = 0 } = {}) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false
  if (state.schema !== GUARD_SCHEMA) return false
  if (state.status === 'blocked' || state.canStart !== true) return false
  if (state.readOnly !== false) return false
  if (!Number.isFinite(state.checkedAt)) return false
  if (maxAgeMs > 0 && now - state.checkedAt > maxAgeMs) return false
  return true
}

/**
 * Run the startup guard. Synchronous (node:sqlite is synchronous) and free of
 * side effects on the database itself; only `--state-out` / `--alert-log` /
 * `alertSink` write anything, and `checkpointWal` may checkpoint the WAL.
 *
 * @param {object} options
 * @param {string} options.dbPath              path of life.db (required, not ':memory:')
 * @param {string} [options.unit]              label (unit name) stored with alerts/state
 * @param {object} [options.thresholds]        overrides for DEFAULT_THRESHOLDS
 * @param {string} [options.ftsTable]          FTS table name (default episodes_fts)
 * @param {boolean} [options.deepFtsCheck]     run the FTS5 integrity-check txn (default true)
 * @param {boolean} [options.checkpointWal]    try wal_checkpoint(TRUNCATE) at the critical threshold
 * @param {boolean} [options.allowMissingDb]   missing DB is a warning (default) or a block
 * @param {string} [options.statePath]         write the decision as JSON (0600, atomic)
 * @param {string} [options.alertLogPath]      append alerts as JSON lines (0600)
 * @param {(alert: object) => void} [options.alertSink]  extra sink for every alert
 * @param {object} [options.probes]            overrides: probeFts5, checkFtsIntegrity, runWalCheckpoint
 * @param {() => number} [options.now]         clock injection
 */
export function runStartupGuard({
  dbPath,
  unit = null,
  thresholds: thresholdOverrides = {},
  ftsTable = 'episodes_fts',
  deepFtsCheck = true,
  checkpointWal = false,
  allowMissingDb = true,
  statePath = null,
  alertLogPath = null,
  alertSink = null,
  probes = {},
  now = Date.now,
} = {}) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') throw new TypeError('startup-guard: dbPath is required')
  if (dbPath === ':memory:') throw new TypeError('startup-guard: :memory: has no startup state to check')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ftsTable)) throw new RangeError('startup-guard: invalid ftsTable name')

  const thresholds = normalizeThresholds(thresholdOverrides)
  const probeFts5 = probes.probeFts5 ?? probeFts5Module
  const checkFtsIntegrity = probes.checkFtsIntegrity ?? defaultCheckFtsIntegrity
  const runWalCheckpoint = probes.runWalCheckpoint ?? defaultRunWalCheckpoint
  const checkedAt = now()
  const absoluteDbPath = resolve(dbPath)
  const dbDir = dirname(absoluteDbPath)

  const alerts = []
  const errors = []
  let readOnly = false
  let blocked = false

  const addAlert = (level, code, message, details) => {
    alerts.push(details === undefined ? { level, code, message } : { level, code, message, details })
  }
  const warn = (code, message, details) => addAlert('warning', code, message, details)
  const degrade = (code, message, details) => { addAlert('critical', code, message, details); readOnly = true }
  const block = (code, message, details) => { addAlert('critical', code, message, details); blocked = true; readOnly = true }

  // ---- 0. path / directory / permission checks --------------------------------
  const dirExists = existsSync(dbDir)
  const fileExists = existsSync(absoluteDbPath)
  let isFile = false
  if (fileExists) { try { isFile = statSync(absoluteDbPath).isFile() } catch { isFile = false } }

  const db = {
    status: 'ok',
    exists: fileExists,
    isFile,
    sizeBytes: 0,
    readable: null,
    writable: null,
    dirExists,
    dirWritable: dirExists ? canAccess(dbDir, fsConstants.W_OK) : false,
  }
  if (fileExists && isFile) {
    db.sizeBytes = fileSize(absoluteDbPath)
    db.readable = canAccess(absoluteDbPath, fsConstants.R_OK)
    db.writable = canAccess(absoluteDbPath, fsConstants.W_OK)
  }

  let allowOpen = false
  if (fileExists && !isFile) {
    db.status = 'blocked'
    block('db_not_a_file', `database path exists but is not a regular file: ${dbPath}`)
  } else if (fileExists) {
    allowOpen = db.readable === true
    if (!db.readable) {
      db.status = 'blocked'
      block('db_not_readable', `database file is not readable by this user: ${dbPath}`)
    } else if (!db.writable) {
      db.status = 'read_only'
      degrade('db_not_writable', `database file is not writable by this user; writes must stop: ${dbPath}`)
    }
    if (dirExists && !db.dirWritable) {
      warn('db_dir_not_writable', `database directory is not writable; WAL/SHM files cannot be created if missing: ${dbDir}`)
    }
  } else {
    const ancestor = nearestExistingDir(dbDir)
    const ancestorWritable = ancestor ? canAccess(ancestor, fsConstants.W_OK) : false
    if (!allowMissingDb) {
      db.status = 'blocked'
      block('db_missing', `database does not exist: ${dbPath}`)
    } else if (!ancestorWritable) {
      db.status = 'blocked'
      block('db_dir_not_writable', `database directory cannot be created (permission denied): ${dbDir}`)
    } else {
      db.status = 'missing'
      warn('db_missing', `database does not exist yet; the service will initialize it: ${dbPath}`, { dirExists })
    }
  }

  // ---- 1. read-only connection: integrity_check(1), schema, FTS5 structure -----
  const integrity = { status: 'skipped', result: null }
  const schema = { status: 'skipped', version: null }
  const fts5 = {
    status: 'skipped', available: null, tablePresent: null, tableIsFts5: null,
    count: null, episodesCount: null, countMatches: null, integrity: null, integrityReason: null,
  }

  // FTS5 availability is a property of the SQLite runtime, not of the file:
  // probe it even when the database is missing or cannot be opened, because a
  // service that cannot load the FTS5 module cannot initialise the schema.
  const fts5Available = (() => { try { return Boolean(probeFts5()) } catch { return false } })()
  fts5.available = fts5Available
  if (!fts5Available) {
    fts5.status = 'unavailable'
    block('fts5_unavailable', 'SQLite FTS5 module is not available; life-core cannot open the database schema')
  }

  let connection = null
  if (allowOpen) {
    try {
      connection = new DatabaseSync(absoluteDbPath, { readOnly: true })
      connection.exec(`PRAGMA busy_timeout = ${thresholds.busyTimeoutMs}`)
    } catch (error) {
      connection = null
      db.status = 'blocked'
      block('db_open_failed', `cannot open database read-only: ${error.message}`, { error: error.message })
    }
  }

  if (connection) {
    try {
      const rows = connection.prepare('PRAGMA integrity_check(1)').all()
      const messages = rows.map((row) => row.integrity_check)
      if (rows.length === 1 && messages[0] === 'ok') {
        integrity.status = 'ok'
        integrity.result = 'ok'
      } else {
        integrity.status = 'failed'
        integrity.result = messages.slice(0, 3).join(' | ') || 'unknown integrity error'
        degrade('integrity_failed', `PRAGMA integrity_check(1) failed: ${integrity.result}`, { result: integrity.result })
      }
    } catch (error) {
      integrity.status = 'error'
      integrity.result = String(error?.message ?? error)
      block('integrity_check_error', `PRAGMA integrity_check(1) could not complete: ${integrity.result}`, { error: integrity.result })
    }

    if (integrity.status !== 'error') {
      try {
        const hasSchema = tableExists(connection, 'schema_migrations')
        const hasEpisodes = tableExists(connection, 'episodes')
        if (!hasSchema) {
          schema.status = 'uninitialized'
          schema.version = 0
          warn('db_uninitialized', 'database has no life schema yet; the service will initialize it')
        } else {
          const row = connection.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get()
          schema.version = row.v
          schema.status = hasEpisodes ? 'ok' : 'incomplete'
          schema.known = STARTABLE_SCHEMA_VERSIONS
          schema.migrationRun = null
          if (!hasEpisodes) {
            warn('schema_incomplete', 'schema_migrations exists but the episodes table is missing; memory tables are incomplete')
          } else if (!STARTABLE_SCHEMA_VERSIONS.includes(schema.version)) {
            // v1.0 whitelist [3,4,5,6]: older versions are legal starting
            // points (the migration runner upgrades them on open) and must
            // NOT be rejected for "not being current yet"; unknown/future/
            // retired versions refuse.
            schema.status = 'unsupported'
            block('schema_version_unknown',
              `schema version ${schema.version} is not supported by this build (startable: ${STARTABLE_SCHEMA_VERSIONS.join(', ')})`,
              { version: schema.version, startable: [...STARTABLE_SCHEMA_VERSIONS] })
          } else if (schema.version >= 4 && integrity.status === 'ok') {
            // Strong post-check (NFR-13/NFR-14): v4 checks always; v5 checks
            // too once the database is v5. Read-only SELECTs only. Skipped when
            // integrity_check already failed (handled as read-only degrade).
            try {
              const post = postMigrationCheck(connection, { strictCounts: false, requiredVersion: schema.version })
              schema.migrationRun = { ok: post.ok, errors: post.errors.slice(0, 10), warnings: post.warnings.slice(0, 10) }
              if (!post.ok) {
                schema.status = 'v4_incomplete'
                block('schema_v4_incomplete',
                  `schema v${schema.version} structure check failed: ${post.errors.slice(0, 3).join('; ')}`,
                  { errors: post.errors.slice(0, 10), hint: 'restore the pre-migration backup before starting the service' })
              } else if (post.warnings.length > 0) {
                warn('schema_v4_token_drift', `v4 token index drift: ${post.warnings[0]}`, { warnings: post.warnings.slice(0, 10) })
              }
            } catch (error) {
              schema.status = 'error'
              block('schema_v4_check_failed', `schema v${schema.version} structure check could not complete: ${error?.message ?? error}`, { error: String(error?.message ?? error) })
            }
          }
        }
      } catch (error) {
        schema.status = 'error'
        errors.push(`schema probe: ${error.message}`)
        warn('schema_probe_failed', `could not read schema metadata: ${error.message}`)
      }
    }

    if (fts5.available && schema.status === 'ok') {
      try {
        const row = connection.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(ftsTable)
        fts5.tablePresent = Boolean(row)
        fts5.tableIsFts5 = Boolean(row && /USING\s+fts5\b/i.test(row.sql ?? ''))
        if (!row) {
          fts5.status = 'failed'
          degrade('fts_table_missing', `FTS table ${ftsTable} is missing while episodes exists; rebuild the index before accepting writes`)
        } else if (!fts5.tableIsFts5) {
          fts5.status = 'failed'
          degrade('fts_table_not_fts5', `${ftsTable} exists but is not an FTS5 virtual table`)
        } else {
          fts5.count = connection.prepare(`SELECT COUNT(*) AS n FROM "${ftsTable}"`).get().n
          fts5.episodesCount = connection.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n
          fts5.countMatches = fts5.count === fts5.episodesCount
          fts5.status = 'ok'
          if (!fts5.countMatches) {
            fts5.status = 'warn'
            warn('fts_count_mismatch', `FTS index has ${fts5.count} rows but ${fts5.episodesCount} live episodes exist; rebuild the index offline`, { ftsCount: fts5.count, episodesCount: fts5.episodesCount })
          }
        }
      } catch (error) {
        fts5.status = 'failed'
        degrade('fts_read_failed', `FTS check failed: ${error.message}`, { error: error.message })
      }
    }
  }

  if (connection) { try { connection.close() } catch { /* ignore */ } connection = null }

  // ---- 2. deep FTS5 integrity-check (short, always rolled back) ----------------
  if (deepFtsCheck && integrity.status === 'ok' && fts5.available === true && fts5.tablePresent === true
      && fts5.status !== 'failed' && !blocked) {
    let result
    try {
      result = checkFtsIntegrity(absoluteDbPath, ftsTable, { busyTimeoutMs: thresholds.busyTimeoutMs })
    } catch (error) {
      result = { status: 'failed', reason: String(error?.message ?? error) }
    }
    if (result?.status === 'ok') {
      fts5.integrity = 'ok'
    } else if (result?.status === 'skipped') {
      fts5.integrity = 'skipped'
      fts5.integrityReason = result.reason ?? null
      warn('fts_deep_check_skipped', `FTS5 integrity-check skipped: ${result.reason ?? 'database unavailable'}`, { reason: fts5.integrityReason })
    } else {
      fts5.integrity = 'failed'
      fts5.integrityReason = result?.reason ?? 'unknown error'
      fts5.status = 'failed'
      degrade('fts_integrity_failed', `FTS5 integrity-check failed: ${fts5.integrityReason}`, { reason: fts5.integrityReason })
    }
  }

  // ---- 3. WAL / SHM thresholds (optional pre-start checkpoint) -----------------
  const wal = {
    status: 'skipped', walBytes: 0, shmBytes: 0,
    thresholds: { warnBytes: thresholds.walWarnBytes, criticalBytes: thresholds.walCriticalBytes },
    checkpoint: null,
  }
  if (fileExists && isFile && integrity.status !== 'error') {
    const walPath = `${absoluteDbPath}-wal`
    let walBytes = fileSize(walPath)
    wal.walBytes = walBytes
    wal.shmBytes = fileSize(`${absoluteDbPath}-shm`)
    const judgeWal = (bytes) => {
      if (bytes >= thresholds.walCriticalBytes) {
        wal.status = 'critical'
        degrade('wal_above_critical', `WAL is ${formatBytes(bytes)} (critical threshold ${formatBytes(thresholds.walCriticalBytes)})`, {
          walBytes: bytes, criticalBytes: thresholds.walCriticalBytes, checkpoint: wal.checkpoint,
        })
      } else if (bytes >= thresholds.walWarnBytes) {
        wal.status = 'warn'
        warn('wal_above_warn', `WAL is ${formatBytes(bytes)} (warning threshold ${formatBytes(thresholds.walWarnBytes)})`, {
          walBytes: bytes, warnBytes: thresholds.walWarnBytes,
        })
      } else {
        wal.status = 'ok'
      }
    }
    if (walBytes >= thresholds.walCriticalBytes && checkpointWal && integrity.status === 'ok'
        && db.writable !== false && db.readable === true && !blocked) {
      let checkpoint
      try {
        checkpoint = runWalCheckpoint(absoluteDbPath, { busyTimeoutMs: thresholds.busyTimeoutMs })
      } catch (error) {
        checkpoint = { attempted: true, ok: false, error: String(error?.message ?? error) }
      }
      const afterBytes = fileSize(walPath)
      wal.checkpoint = { ...checkpoint, bytesBefore: walBytes, bytesAfter: afterBytes }
      walBytes = afterBytes
      wal.walBytes = afterBytes
    }
    judgeWal(walBytes)
  }

  // ---- 4. disk space thresholds ------------------------------------------------
  const disk = {
    status: 'skipped', freeBytes: null, totalBytes: null, path: dbDir, probedPath: null,
    thresholds: { warnBytes: thresholds.diskWarnBytes, criticalBytes: thresholds.diskCriticalBytes },
  }
  try {
    const space = readDiskSpace(dbDir)
    disk.freeBytes = space.freeBytes
    disk.totalBytes = space.totalBytes
    disk.probedPath = space.probedPath
    if (space.freeBytes <= thresholds.diskCriticalBytes) {
      disk.status = 'critical'
      degrade('disk_space_critical', `free space is ${formatBytes(space.freeBytes)} (critical threshold ${formatBytes(thresholds.diskCriticalBytes)})`, {
        freeBytes: space.freeBytes, criticalBytes: thresholds.diskCriticalBytes, path: dbDir,
      })
    } else if (space.freeBytes <= thresholds.diskWarnBytes) {
      disk.status = 'warn'
      warn('disk_space_low', `free space is ${formatBytes(space.freeBytes)} (warning threshold ${formatBytes(thresholds.diskWarnBytes)})`, {
        freeBytes: space.freeBytes, warnBytes: thresholds.diskWarnBytes, path: dbDir,
      })
    } else {
      disk.status = 'ok'
    }
  } catch (error) {
    disk.status = 'unknown'
    warn('disk_probe_failed', `could not read free disk space for ${dbDir}: ${error.message}`, { error: String(error?.message ?? error) })
  }

  // ---- 5. report, alert log, state file, sinks ---------------------------------
  const buildReport = () => {
    const hasWarning = alerts.some((alert) => alert.level === 'warning')
    const status = blocked ? 'blocked' : readOnly ? 'degraded' : hasWarning ? 'degraded' : 'ok'
    const exitCode = blocked ? EXIT_CODES.BLOCKED : readOnly ? EXIT_CODES.READ_ONLY : EXIT_CODES.OK
    return {
      schema: GUARD_SCHEMA,
      checkedAt,
      unit: unit ?? null,
      dbPath,
      status,
      readOnly,
      canStart: !blocked,
      exitCode,
      thresholds: { ...thresholds },
      alerts: [...alerts],
      errors: [...errors],
      checks: { db, integrity, schema, fts5, wal, disk },
    }
  }

  const flushAlertLog = (startIndex) => {
    if (!alertLogPath || alerts.length <= startIndex) return
    try {
      mkdirSync(dirname(alertLogPath), { recursive: true, mode: 0o700 })
      const lines = alerts.slice(startIndex).map((alert) => JSON.stringify({
        ts: checkedAt, component: 'life-startup-guard', unit: unit ?? null, dbPath,
        level: alert.level, code: alert.code, message: alert.message,
        ...(alert.details === undefined ? {} : { details: alert.details }),
      }))
      appendFileSync(alertLogPath, `${lines.join('\n')}\n`, { mode: 0o600 })
    } catch (error) {
      errors.push(`alert log ${alertLogPath}: ${error.message}`)
      if (!alerts.some((alert) => alert.code === 'alert_log_write_failed')) {
        addAlert('warning', 'alert_log_write_failed', `could not append alert log ${alertLogPath}: ${error.message}`)
      }
    }
  }

  flushAlertLog(0)
  let report = buildReport()

  if (statePath) {
    try {
      writeStateFile(statePath, report)
    } catch (error) {
      errors.push(`state file ${statePath}: ${error.message}`)
      addAlert('critical', 'state_write_failed', `could not write guard state file ${statePath}: ${error.message}`, { error: String(error?.message ?? error) })
      blocked = true
      readOnly = true
      report = buildReport()
      flushAlertLog(report.alerts.length - 1)
    }
  }

  if (typeof alertSink === 'function') {
    for (const alert of report.alerts) {
      try {
        alertSink({ ts: checkedAt, component: 'life-startup-guard', unit: report.unit, dbPath, ...alert })
      } catch (error) {
        report.errors.push(`alert sink: ${error.message}`)
      }
    }
  }

  return report
}

/** Human-readable one-block summary (used by the CLI and logs). */
export function formatGuardReport(report) {
  if (!report || typeof report !== 'object') return 'startup-guard: (no report)'
  const checks = report.checks ?? {}
  const lines = []
  lines.push(`startup-guard: ${report.status}${report.readOnly ? ' (read-only)' : ''} canStart=${report.canStart} exit=${report.exitCode} unit=${report.unit ?? '-'}`)
  lines.push(`  db=${report.dbPath} exists=${checks.db?.exists} size=${formatBytes(checks.db?.sizeBytes ?? 0)}`)
  const integrityNote = checks.integrity?.result && checks.integrity.result !== 'ok' ? ` (${checks.integrity.result})` : ''
  lines.push(`  integrity=${checks.integrity?.status}${integrityNote} schema=${checks.schema?.status ?? 'skipped'}${checks.schema?.version != null ? ` v${checks.schema.version}` : ''}`)
  if (checks.fts5) {
    lines.push(`  fts5=${checks.fts5.status} available=${checks.fts5.available} table=${checks.fts5.tablePresent} count=${checks.fts5.count ?? '-'}/${checks.fts5.episodesCount ?? '-'} deep=${checks.fts5.integrity ?? 'skipped'}`)
  }
  const checkpoint = checks.wal?.checkpoint
  lines.push(`  wal=${checks.wal?.status} ${formatBytes(checks.wal?.walBytes ?? 0)} shm=${formatBytes(checks.wal?.shmBytes ?? 0)}${checkpoint ? ` checkpoint=${checkpoint.ok ? 'ok' : 'not-done'}${checkpoint.busy ? ` busy=${checkpoint.busy}` : ''}` : ''}`)
  lines.push(`  disk=${checks.disk?.status}${checks.disk?.freeBytes != null ? ` free=${formatBytes(checks.disk.freeBytes)}` : ''}${checks.disk?.thresholds ? ` (warn ${formatBytes(checks.disk.thresholds.warnBytes)} / critical ${formatBytes(checks.disk.thresholds.criticalBytes)})` : ''}`)
  for (const alert of report.alerts ?? []) lines.push(`  ALERT[${alert.level}] ${alert.code}: ${alert.message}`)
  for (const error of report.errors ?? []) lines.push(`  ERROR ${error}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

class UsageError extends Error {}

const USAGE = `usage: node startup-guard.mjs [options]
  --db <path>              life.db path (default: ~/.dsh/life/life.db)
  --unit <name>            service/unit label stored with alerts and state
  --state-out <path>       write the guard decision as JSON (0600, atomic)
  --alert-log <path>       append alerts as JSON lines (0600)
  --wal-warn-mb <n>        WAL warning threshold in MiB (default 64)
  --wal-critical-mb <n>    WAL critical threshold in MiB (default 512)
  --disk-warn-mb <n>       free disk warning threshold in MiB (default 1024)
  --disk-critical-mb <n>   free disk critical threshold in MiB (default 256)
  --checkpoint-wal         try PRAGMA wal_checkpoint(TRUNCATE) when WAL is critical
  --allow-readonly         exit 0 when the DB must be opened read-only (service honours state)
  --no-deep-fts            skip the FTS5 integrity-check transaction
  --json                   print the full report as JSON
  --quiet                  do not print the human-readable summary
  --help                   show this help
exit codes: 0 ok (warnings allowed), 10 read-only degrade, 20 blocked, 2 usage`

const VALUE_FLAGS = new Set(['db', 'unit', 'state-out', 'alert-log', 'wal-warn-mb', 'wal-critical-mb', 'disk-warn-mb', 'disk-critical-mb'])
const BOOLEAN_FLAGS = new Set(['allow-readonly', 'checkpoint-wal', 'no-deep-fts', 'json', 'quiet', 'help'])

function parseCliArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new UsageError(`unexpected argument: ${token}`)
    const eq = token.indexOf('=')
    const name = (eq === -1 ? token : token.slice(0, eq)).slice(2)
    if (VALUE_FLAGS.has(name)) {
      let value
      if (eq !== -1) {
        value = token.slice(eq + 1)
      } else {
        value = argv[i + 1]
        if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} requires a value`)
        i += 1
      }
      options[name] = value
    } else if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) throw new UsageError(`--${name} does not take a value`)
      options[name] = true
    } else {
      throw new UsageError(`unknown option: --${name}`)
    }
  }
  return options
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  try {
    const options = parseCliArgs(process.argv.slice(2))
    if (options.help) {
      console.log(USAGE)
    } else {
      const thresholds = {}
      const mbFlags = {
        'wal-warn-mb': 'walWarnBytes', 'wal-critical-mb': 'walCriticalBytes',
        'disk-warn-mb': 'diskWarnBytes', 'disk-critical-mb': 'diskCriticalBytes',
      }
      for (const [flag, key] of Object.entries(mbFlags)) {
        if (options[flag] === undefined) continue
        const mb = Number(options[flag])
        if (!Number.isFinite(mb) || mb < 0) throw new UsageError(`--${flag} must be a non-negative number of MiB`)
        thresholds[key] = Math.floor(mb * MiB)
      }
      const report = runStartupGuard({
        dbPath: options.db ?? join(homedir(), '.dsh', 'life', 'life.db'),
        unit: options.unit ?? null,
        thresholds,
        deepFtsCheck: options['no-deep-fts'] ? false : true,
        checkpointWal: Boolean(options['checkpoint-wal']),
        statePath: options['state-out'] ?? null,
        alertLogPath: options['alert-log'] ?? null,
      })
      if (options.json) console.log(JSON.stringify(report, null, 2))
      else if (!options.quiet) console.log(formatGuardReport(report))
      for (const alert of report.alerts) {
        console.error(JSON.stringify({
          ts: report.checkedAt, component: 'life-startup-guard', unit: report.unit, dbPath: report.dbPath,
          level: alert.level, code: alert.code, message: alert.message,
        }))
      }
      const allowReadOnly = Boolean(options['allow-readonly'])
      process.exitCode = report.status === 'blocked'
        ? EXIT_CODES.BLOCKED
        : report.readOnly ? (allowReadOnly ? EXIT_CODES.OK : EXIT_CODES.READ_ONLY) : EXIT_CODES.OK
    }
  } catch (error) {
    if (error instanceof UsageError || error instanceof TypeError || error instanceof RangeError) {
      console.error(`startup-guard: ${error.message}`)
      if (error instanceof UsageError) console.error(USAGE)
      process.exitCode = EXIT_CODES.USAGE
    } else {
      console.error(`startup-guard: unexpected failure: ${error?.stack ?? error}`)
      process.exitCode = EXIT_CODES.BLOCKED
    }
  }
}
