import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, statfsSync, statSync,
  writeFileSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import {
  DEFAULT_THRESHOLDS, EXIT_CODES, GUARD_SCHEMA, formatGuardReport, guardAllowsWrites, readGuardState, runStartupGuard,
} from './startup-guard.mjs'

const GUARD_PATH = fileURLToPath(new URL('./startup-guard.mjs', import.meta.url))
const UNIT_DIR = fileURLToPath(new URL('./systemd/', import.meta.url))
const MiB = 1024 * 1024

// Small thresholds keep tests independent of the machine's real disk size.
const T = Object.freeze({
  walWarnBytes: 1 * MiB, walCriticalBytes: 2 * MiB,
  diskWarnBytes: 1024, diskCriticalBytes: 512, busyTimeoutMs: 500,
})

function tempDir(t, prefix = 'life-guard-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeDb(dir, { episodes = 20, padded = false } = {}) {
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'default')
  for (let i = 0; i < episodes; i += 1) {
    store.appendEpisode({
      id: `e${i}`, subjectId: 'default', kind: 'message', role: 'user',
      content: `hello memory ${i} alpha beta gamma delta epsilon${padded ? ` ${'lorem ipsum dolor sit amet '.repeat(10)}` : ''}`,
    })
  }
  store.close()
  return dbPath
}

function sha(path) {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
}

function alertCodes(report) {
  return report.alerts.map((alert) => alert.code)
}

function spawnGuard(args) {
  return spawnSync(process.execPath, [GUARD_PATH, ...args], { encoding: 'utf8' })
}

/** Create a WAL of several MiB: autocheckpoint off, bulk filler rows, idle reader. */
function makeLargeWal(dir) {
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'default')
  store.appendEpisode({ id: 'w0', subjectId: 'default', kind: 'message', role: 'user', content: 'wal seed' })
  store.db.exec('PRAGMA wal_autocheckpoint=0')
  store.db.exec('CREATE TABLE _guard_filler (id INTEGER PRIMARY KEY, blob BLOB)')
  const insert = store.db.prepare('INSERT INTO _guard_filler(blob) VALUES (?)')
  for (let i = 0; i < 300; i += 1) insert.run(Buffer.alloc(8192, i % 251))
  // An idle reader connection prevents the auto-checkpoint on last writer close.
  const reader = new DatabaseSync(dbPath, { readOnly: true })
  reader.prepare('SELECT COUNT(*) AS n FROM _guard_filler').get()
  store.close()
  return { dbPath, reader }
}

test('defaults, exit codes and argument validation are stable', () => {
  assert.equal(GUARD_SCHEMA, 'life.startup-guard.v1')
  assert.equal(DEFAULT_THRESHOLDS.walWarnBytes, 64 * MiB)
  assert.equal(DEFAULT_THRESHOLDS.walCriticalBytes, 512 * MiB)
  assert.equal(DEFAULT_THRESHOLDS.diskWarnBytes, 1024 * MiB)
  assert.equal(DEFAULT_THRESHOLDS.diskCriticalBytes, 256 * MiB)
  assert.equal(EXIT_CODES.OK, 0)
  assert.equal(EXIT_CODES.READ_ONLY, 10)
  assert.equal(EXIT_CODES.BLOCKED, 20)
  assert.equal(EXIT_CODES.USAGE, 2)
  assert.throws(() => runStartupGuard(), /dbPath is required/)
  assert.throws(() => runStartupGuard({ dbPath: ':memory:' }), /:memory:/)
  assert.throws(() => runStartupGuard({ dbPath: '/tmp/x.db', ftsTable: 'bad name' }), /invalid ftsTable/)
  assert.throws(() => runStartupGuard({ dbPath: '/tmp/x.db', thresholds: { walWarnBytes: 10, walCriticalBytes: 5 } }), /walCriticalBytes/)
  assert.throws(() => runStartupGuard({ dbPath: '/tmp/x.db', thresholds: { diskWarnBytes: 5, diskCriticalBytes: 10 } }), /diskCriticalBytes/)
  assert.throws(() => runStartupGuard({ dbPath: '/tmp/x.db', thresholds: { walWarnBytes: -1 } }), /non-negative/)
})

test('healthy database: ok, no alerts, no writes to the database', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const before = sha(dbPath)
  const report = runStartupGuard({ dbPath, thresholds: T, unit: 'test-unit' })

  assert.equal(report.schema, GUARD_SCHEMA)
  assert.equal(report.unit, 'test-unit')
  assert.equal(report.status, 'ok')
  assert.equal(report.readOnly, false)
  assert.equal(report.canStart, true)
  assert.equal(report.exitCode, 0)
  assert.deepEqual(report.alerts, [])
  assert.deepEqual(report.errors, [])
  assert.equal(report.checks.integrity.status, 'ok')
  assert.equal(report.checks.integrity.result, 'ok')
  assert.equal(report.checks.schema.status, 'ok')
  assert.equal(report.checks.schema.version, 11)
  assert.equal(report.checks.fts5.available, true)
  assert.equal(report.checks.fts5.tablePresent, true)
  assert.equal(report.checks.fts5.count, 20)
  assert.equal(report.checks.fts5.episodesCount, 20)
  assert.equal(report.checks.fts5.countMatches, true)
  assert.equal(report.checks.fts5.integrity, 'ok')
  assert.equal(report.checks.wal.status, 'ok')
  assert.equal(report.checks.disk.status, 'ok')
  assert.equal(sha(dbPath), before, 'guard must not modify life.db')
  assert.match(formatGuardReport(report), /startup-guard: ok/)
  assert.match(formatGuardReport(report), /integrity=ok/)
})

test('missing database is a warning, not a block', (t) => {
  const dir = tempDir(t)
  const report = runStartupGuard({ dbPath: join(dir, 'life.db'), thresholds: T })
  assert.equal(report.status, 'degraded')
  assert.equal(report.readOnly, false)
  assert.equal(report.canStart, true)
  assert.equal(report.exitCode, 0)
  assert.equal(report.checks.db.exists, false)
  assert.equal(report.checks.integrity.status, 'skipped')
  assert.equal(report.checks.fts5.status, 'skipped')
  assert.equal(report.checks.fts5.available, true)
  assert.ok(alertCodes(report).includes('db_missing'))
  assert.equal(report.alerts.find((alert) => alert.code === 'db_missing').level, 'warning')
})

test('missing database with allowMissingDb=false is blocked', (t) => {
  const dir = tempDir(t)
  const report = runStartupGuard({ dbPath: join(dir, 'life.db'), thresholds: T, allowMissingDb: false })
  assert.equal(report.status, 'blocked')
  assert.equal(report.readOnly, true)
  assert.equal(report.canStart, false)
  assert.equal(report.exitCode, EXIT_CODES.BLOCKED)
  assert.ok(alertCodes(report).includes('db_missing'))
})

test('corrupt b-tree page: integrity_check error rows degrade to read-only', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir, { episodes: 40, padded: true })
  // Target a real leaf page of the episodes table so corruption is detectable.
  const inspect = new DatabaseSync(dbPath, { readOnly: true })
  const pageSize = inspect.prepare('PRAGMA page_size').get().page_size
  const page = inspect.prepare("SELECT pageno FROM dbstat WHERE name = 'episodes' AND pagetype = 'leaf' ORDER BY pageno DESC LIMIT 1").get().pageno
  inspect.close()
  const fd = openSync(dbPath, 'r+')
  writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, (page - 1) * pageSize)
  closeSync(fd)

  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.checks.integrity.status, 'failed')
  assert.notEqual(report.checks.integrity.result, 'ok')
  assert.equal(report.status, 'degraded')
  assert.equal(report.readOnly, true)
  assert.equal(report.canStart, true)
  assert.equal(report.exitCode, EXIT_CODES.READ_ONLY)
  assert.ok(alertCodes(report).includes('integrity_failed'))
  assert.equal(report.alerts.find((alert) => alert.code === 'integrity_failed').level, 'critical')
  // The deep FTS transaction is never attempted on an integrity failure.
  assert.equal(report.checks.fts5.integrity, null)
})

test('truncated database: integrity_check throws -> blocked', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir, { episodes: 40, padded: true })
  const fd = openSync(dbPath, 'r+')
  ftruncateSync(fd, Math.floor(statSync(dbPath).size / 2))
  closeSync(fd)

  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.status, 'blocked')
  assert.equal(report.canStart, false)
  assert.equal(report.exitCode, EXIT_CODES.BLOCKED)
  assert.match(report.checks.integrity.status, /^(error|skipped)$/)
  assert.ok(alertCodes(report).some((code) => ['integrity_check_error', 'db_open_failed'].includes(code)), alertCodes(report).join(','))
})

test('a file that is not a database is blocked', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'garbage.db')
  writeFileSync(dbPath, Buffer.alloc(4096, 0x41))
  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.status, 'blocked')
  assert.equal(report.exitCode, EXIT_CODES.BLOCKED)
  assert.equal(report.canStart, false)
  assert.ok(alertCodes(report).some((code) => ['integrity_check_error', 'db_open_failed'].includes(code)), alertCodes(report).join(','))
})

test('missing FTS table: read-only degrade, FTS table reported', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const rw = new DatabaseSync(dbPath)
  rw.exec('DROP TABLE episodes_fts')
  rw.close()

  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.checks.integrity.status, 'ok')
  assert.equal(report.checks.fts5.available, true)
  assert.equal(report.checks.fts5.tablePresent, false)
  assert.equal(report.checks.fts5.status, 'failed')
  assert.equal(report.readOnly, true)
  assert.equal(report.status, 'degraded')
  assert.equal(report.exitCode, EXIT_CODES.READ_ONLY)
  assert.ok(alertCodes(report).includes('fts_table_missing'))
})

test('FTS row count mismatch: warning only, writes remain allowed', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const rw = new DatabaseSync(dbPath)
  rw.prepare('DELETE FROM episodes_fts WHERE episode_id = ?').run('e0')
  rw.close()

  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.checks.integrity.status, 'ok')
  assert.equal(report.checks.fts5.count, 19)
  assert.equal(report.checks.fts5.episodesCount, 20)
  assert.equal(report.checks.fts5.countMatches, false)
  assert.equal(report.checks.fts5.status, 'warn')
  assert.equal(report.checks.fts5.integrity, 'ok')
  assert.equal(report.readOnly, false)
  assert.equal(report.status, 'degraded')
  assert.equal(report.exitCode, 0)
  const alert = report.alerts.find((item) => item.code === 'fts_count_mismatch')
  assert.equal(alert.level, 'warning')
  assert.deepEqual(alert.details, { ftsCount: 19, episodesCount: 20 })
})

test('FTS5 module unavailable blocks startup', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const report = runStartupGuard({ dbPath, thresholds: T, probes: { probeFts5: () => false } })
  assert.equal(report.checks.fts5.available, false)
  assert.equal(report.checks.fts5.status, 'unavailable')
  assert.equal(report.status, 'blocked')
  assert.equal(report.readOnly, true)
  assert.equal(report.canStart, false)
  assert.equal(report.exitCode, EXIT_CODES.BLOCKED)
  assert.ok(alertCodes(report).includes('fts5_unavailable'))
})

test('deep FTS5 check failure degrades to read-only; skipped is a warning', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)

  const failed = runStartupGuard({
    dbPath, thresholds: T, probes: { checkFtsIntegrity: () => ({ status: 'failed', reason: 'fts5: synthetic corruption' }) },
  })
  assert.equal(failed.checks.fts5.integrity, 'failed')
  assert.equal(failed.checks.fts5.status, 'failed')
  assert.equal(failed.readOnly, true)
  assert.equal(failed.status, 'degraded')
  assert.equal(failed.exitCode, EXIT_CODES.READ_ONLY)
  assert.ok(alertCodes(failed).includes('fts_integrity_failed'))

  const skipped = runStartupGuard({
    dbPath, thresholds: T, probes: { checkFtsIntegrity: () => ({ status: 'skipped', reason: 'database is locked' }) },
  })
  assert.equal(skipped.checks.fts5.integrity, 'skipped')
  assert.equal(skipped.checks.fts5.integrityReason, 'database is locked')
  assert.equal(skipped.readOnly, false)
  assert.equal(skipped.status, 'degraded')
  assert.equal(skipped.exitCode, 0)
  assert.ok(alertCodes(skipped).includes('fts_deep_check_skipped'))
})

test('uninitialized empty file: integrity ok, schema skipped with warning', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'life.db')
  writeFileSync(dbPath, '')
  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.checks.integrity.status, 'ok')
  assert.equal(report.checks.schema.status, 'uninitialized')
  assert.equal(report.checks.fts5.status, 'skipped')
  assert.equal(report.readOnly, false)
  assert.equal(report.status, 'degraded')
  assert.equal(report.exitCode, 0)
  assert.ok(alertCodes(report).includes('db_uninitialized'))
})

test('reads-only database file: read-only degrade, deep FTS skipped, no checkpoint', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  chmodSync(dbPath, 0o444)
  try {
    const report = runStartupGuard({ dbPath, thresholds: T, checkpointWal: true })
    assert.equal(report.checks.db.writable, false)
    assert.equal(report.readOnly, true)
    assert.equal(report.status, 'degraded')
    assert.equal(report.exitCode, EXIT_CODES.READ_ONLY)
    assert.ok(alertCodes(report).includes('db_not_writable'))
    assert.equal(report.checks.fts5.integrity, 'skipped')
    assert.equal(report.checks.wal.checkpoint, null)
  } finally {
    chmodSync(dbPath, 0o600)
  }
})

test('large WAL: warning below critical, critical degrades to read-only', (t) => {
  const dir = tempDir(t)
  const { dbPath, reader } = makeLargeWal(dir)
  try {
    const walBytes = statSync(`${dbPath}-wal`).size
    assert.ok(walBytes > 2 * MiB, `expected a large WAL, got ${walBytes}`)

    const warn = runStartupGuard({ dbPath, thresholds: { ...T, walWarnBytes: 1 * MiB, walCriticalBytes: 100 * MiB } })
    assert.equal(warn.checks.wal.status, 'warn')
    assert.equal(warn.readOnly, false)
    assert.equal(warn.status, 'degraded')
    assert.equal(warn.exitCode, 0)
    assert.ok(alertCodes(warn).includes('wal_above_warn'))
    assert.ok(!alertCodes(warn).includes('wal_above_critical'))

    const critical = runStartupGuard({ dbPath, thresholds: { ...T, walWarnBytes: 1 * MiB, walCriticalBytes: 2 * MiB } })
    assert.equal(critical.checks.wal.status, 'critical')
    assert.equal(critical.readOnly, true)
    assert.equal(critical.status, 'degraded')
    assert.equal(critical.exitCode, EXIT_CODES.READ_ONLY)
    assert.ok(alertCodes(critical).includes('wal_above_critical'))
  } finally {
    reader.close()
  }
})

test('checkpointWal truncates a critical WAL before judging', (t) => {
  const dir = tempDir(t)
  const { dbPath, reader } = makeLargeWal(dir)
  try {
    const report = runStartupGuard({ dbPath, thresholds: { ...T, walWarnBytes: 1 * MiB, walCriticalBytes: 2 * MiB }, checkpointWal: true })
    assert.equal(report.checks.wal.checkpoint?.attempted, true)
    assert.equal(report.checks.wal.checkpoint?.ok, true)
    assert.equal(report.checks.wal.checkpoint?.busy, 0)
    assert.ok(report.checks.wal.checkpoint.bytesBefore > 2 * MiB)
    assert.equal(report.checks.wal.walBytes, 0)
    assert.equal(report.checks.wal.status, 'ok')
    assert.ok(!alertCodes(report).includes('wal_above_critical'))
    assert.equal(report.readOnly, false)
    assert.equal(report.status, 'ok')
    assert.equal(report.exitCode, 0)
  } finally {
    reader.close()
  }
})

test('checkpointWal with an active reader: checkpoint busy -> read-only degrade', (t) => {
  const dir = tempDir(t)
  const { dbPath, reader } = makeLargeWal(dir)
  reader.exec('BEGIN')
  reader.prepare('SELECT COUNT(*) AS n FROM _guard_filler').get()
  try {
    const report = runStartupGuard({ dbPath, thresholds: { ...T, walWarnBytes: 1 * MiB, walCriticalBytes: 2 * MiB }, checkpointWal: true })
    assert.equal(report.checks.wal.checkpoint?.attempted, true)
    assert.equal(report.checks.wal.checkpoint?.ok, false)
    assert.equal(report.checks.wal.checkpoint?.busy, 1)
    assert.equal(report.checks.wal.status, 'critical')
    assert.equal(report.readOnly, true)
    assert.equal(report.exitCode, EXIT_CODES.READ_ONLY)
    const alert = report.alerts.find((item) => item.code === 'wal_above_critical')
    assert.equal(alert.level, 'critical')
    assert.equal(alert.details.checkpoint.busy, 1)
  } finally {
    try { reader.exec('COMMIT') } catch { /* ignore */ }
    reader.close()
  }
})

test('disk thresholds: warning is advisory, critical degrades to read-only', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const space = statfsSync(dir)
  const free = Number(space.bavail) * Number(space.bsize)
  const margin = 256 * MiB

  const warn = runStartupGuard({ dbPath, thresholds: { ...T, diskWarnBytes: free + margin, diskCriticalBytes: 1 } })
  assert.equal(warn.checks.disk.status, 'warn')
  assert.equal(warn.readOnly, false)
  assert.equal(warn.status, 'degraded')
  assert.equal(warn.exitCode, 0)
  assert.ok(alertCodes(warn).includes('disk_space_low'))
  assert.ok(!alertCodes(warn).includes('disk_space_critical'))

  const critical = runStartupGuard({ dbPath, thresholds: { ...T, diskWarnBytes: free + margin, diskCriticalBytes: free + margin } })
  assert.equal(critical.checks.disk.status, 'critical')
  assert.equal(critical.readOnly, true)
  assert.equal(critical.status, 'degraded')
  assert.equal(critical.exitCode, EXIT_CODES.READ_ONLY)
  assert.ok(alertCodes(critical).includes('disk_space_critical'))
})

test('state file records the decision; guardAllowsWrites is fail-closed', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const statePath = join(dir, 'guard', 'state.json')
  const report = runStartupGuard({ dbPath, thresholds: T, unit: 'state-test', statePath })
  assert.equal(report.status, 'ok')
  assert.equal(statSync(statePath).mode & 0o777, 0o600)
  const state = readGuardState(statePath)
  assert.equal(state.schema, GUARD_SCHEMA)
  assert.equal(state.unit, 'state-test')
  assert.equal(state.status, 'ok')
  assert.equal(state.readOnly, false)
  assert.equal(state.canStart, true)
  assert.equal(guardAllowsWrites(state), true)
  assert.equal(guardAllowsWrites(state, { now: state.checkedAt + 60_000, maxAgeMs: 30_000 }), false)
  assert.equal(guardAllowsWrites(state, { now: state.checkedAt + 1, maxAgeMs: 30_000 }), true)
  assert.equal(guardAllowsWrites(null), false)
  assert.equal(guardAllowsWrites({ ...state, schema: 'other' }), false)
  assert.equal(guardAllowsWrites({ ...state, readOnly: true }), false)
  assert.equal(guardAllowsWrites({ ...state, canStart: 'yes' }), false)
  assert.equal(guardAllowsWrites({ ...state, status: 'blocked' }), false)
  assert.equal(readGuardState(join(dir, 'missing.json')), null)

  const rw = new DatabaseSync(dbPath)
  rw.exec('DROP TABLE episodes_fts')
  rw.close()
  const degradedPath = join(dir, 'guard', 'degraded.json')
  const degraded = runStartupGuard({ dbPath, thresholds: T, statePath: degradedPath })
  assert.equal(degraded.readOnly, true)
  const degradedState = readGuardState(degradedPath)
  assert.equal(degradedState.readOnly, true)
  assert.equal(degradedState.status, 'degraded')
  assert.equal(guardAllowsWrites(degradedState), false)
  assert.ok(degradedState.alerts.some((alert) => alert.code === 'fts_table_missing'))
})

test('alerts are appended as JSON lines and fanned out to alertSink', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const rw = new DatabaseSync(dbPath)
  rw.exec('DROP TABLE episodes_fts')
  rw.close()
  const alertLogPath = join(dir, 'alerts.jsonl')
  const seen = []
  runStartupGuard({ dbPath, thresholds: T, alertLogPath, alertSink: (alert) => seen.push(alert) })
  runStartupGuard({ dbPath, thresholds: T, alertLogPath })
  const lines = readFileSync(alertLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].code, 'fts_table_missing')
  assert.equal(lines[0].level, 'critical')
  assert.equal(lines[0].component, 'life-startup-guard')
  assert.ok(Number.isFinite(lines[0].ts))
  assert.equal(statSync(alertLogPath).mode & 0o777, 0o600)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].code, 'fts_table_missing')
  assert.equal(seen[0].unit, null)
})

test('CLI: exit codes 0/10/20/2, state file and alert log', (t) => {
  const dir = tempDir(t)
  const healthyDb = makeDb(join(dir, 'healthy'))
  const healthyState = join(dir, 'state-ok.json')
  const healthyAlerts = join(dir, 'alerts-ok.jsonl')
  const ok = spawnGuard(['--db', healthyDb, '--unit', 'cli-test', '--state-out', healthyState, '--alert-log', healthyAlerts, '--json', '--disk-warn-mb', '0', '--disk-critical-mb', '0'])
  assert.equal(ok.status, 0, ok.stderr)
  const okReport = JSON.parse(ok.stdout)
  assert.equal(okReport.status, 'ok')
  assert.equal(okReport.exitCode, 0)
  assert.equal(okReport.unit, 'cli-test')
  assert.equal(guardAllowsWrites(readGuardState(healthyState)), true)
  assert.equal(existsSync(healthyAlerts), false)

  const brokenDb = makeDb(join(dir, 'broken'))
  const rw = new DatabaseSync(brokenDb)
  rw.exec('DROP TABLE episodes_fts')
  rw.close()
  const brokenState = join(dir, 'state-degraded.json')
  const alertLog = join(dir, 'alerts.jsonl')
  const degraded = spawnGuard(['--db', brokenDb, '--state-out', brokenState, '--alert-log', alertLog, '--json', '--disk-warn-mb', '0', '--disk-critical-mb', '0'])
  assert.equal(degraded.status, 10, degraded.stderr)
  const degradedReport = JSON.parse(degraded.stdout)
  assert.equal(degradedReport.status, 'degraded')
  assert.equal(degradedReport.readOnly, true)
  assert.equal(degradedReport.exitCode, 10)
  assert.equal(guardAllowsWrites(readGuardState(brokenState)), false)
  const lines = readFileSync(alertLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(lines.some((line) => line.code === 'fts_table_missing' && line.level === 'critical'))
  assert.match(degraded.stderr, /fts_table_missing/)

  // A service that honours the state file may opt into a read-only start.
  const allowed = spawnGuard(['--db', brokenDb, '--allow-readonly', '--json', '--disk-warn-mb', '0', '--disk-critical-mb', '0'])
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(JSON.parse(allowed.stdout).readOnly, true)

  const garbageDb = join(dir, 'garbage.db')
  writeFileSync(garbageDb, Buffer.alloc(4096, 0x41))
  const blocked = spawnGuard(['--db', garbageDb, '--json', '--disk-warn-mb', '0', '--disk-critical-mb', '0'])
  assert.equal(blocked.status, 20, blocked.stderr)
  assert.equal(JSON.parse(blocked.stdout).status, 'blocked')
  assert.match(blocked.stderr, /integrity_check_error|db_open_failed/)

  const bogus = spawnGuard(['--nope'])
  assert.equal(bogus.status, 2)
  assert.match(bogus.stderr, /unknown option/)
  const missingValue = spawnGuard(['--db'])
  assert.equal(missingValue.status, 2)
  assert.match(missingValue.stderr, /requires a value/)
  const badThresholds = spawnGuard(['--db', healthyDb, '--wal-warn-mb', '100', '--wal-critical-mb', '1'])
  assert.equal(badThresholds.status, 2)
  assert.match(badThresholds.stderr, /walCriticalBytes/)
  const help = spawnGuard(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /exit codes: 0 ok/)
})

function unitEntries(name) {
  const text = readFileSync(join(UNIT_DIR, name), 'utf8')
  const entries = []
  let section = null
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1)
      entries.push({ section, key: null, value: null })
      continue
    }
    const eq = line.indexOf('=')
    entries.push({ section, key: line.slice(0, eq).trim(), value: line.slice(eq + 1).trim() })
  }
  return entries
}

function values(entries, key) {
  return entries.filter((entry) => entry.key === key).map((entry) => entry.value)
}

test('systemd templates: guard preflight, restart limits and independent lifecycles', () => {
  const units = { 'dsh-web-life.service': 'dsh-web-life', 'life-ui.service': 'life-ui' }
  for (const [name, label] of Object.entries(units)) {
    const entries = unitEntries(name)
    const sections = entries.filter((entry) => entry.key === null).map((entry) => entry.section)
    assert.deepEqual(sections, ['Unit', 'Service', 'Install'], name)

    assert.deepEqual(values(entries, 'Restart'), ['on-failure'], name)
    assert.equal(values(entries, 'Type')[0], 'simple', name)
    assert.equal(values(entries, 'KillMode')[0], 'mixed', name)
    assert.deepEqual(values(entries, 'KillSignal'), ['SIGTERM'], name)
    assert.ok(Number(values(entries, 'TimeoutStopSec')[0]) > 0, name)
    assert.ok(Number(values(entries, 'RestartSec')[0]) > 0, name)
    assert.ok(Number(values(entries, 'StartLimitBurst')[0]) >= 1, name)
    assert.ok(Number(values(entries, 'StartLimitIntervalSec')[0]) >= 60, name)
    assert.deepEqual(values(entries, 'WantedBy'), ['default.target'], name)
    assert.deepEqual(values(entries, 'UMask'), ['0077'], name)

    const pre = values(entries, 'ExecStartPre').join('\n')
    assert.match(pre, /startup-guard\.mjs/, name)
    assert.match(pre, new RegExp(`--db \\$\\{LIFE_DB\\}.*--unit ${label}\\b`), name)
    assert.match(pre, /--state-out \$\{LIFE_GUARD_STATE\}/, name)
    assert.match(pre, /--alert-log \$\{LIFE_GUARD_ALERTS\}/, name)
    // Only pass --allow-readonly once capture/ui actually honour guard-state.
    assert.doesNotMatch(pre, /--allow-readonly/, name)
    assert.equal(values(entries, 'ExecStart').length, 1, name)
    assert.equal(values(entries, 'EnvironmentFile')[0], '-%h/.config/life/life.env', name)

    // Guard runs before the service process, both in the same unit.
    const phases = entries.filter((entry) => entry.key === 'ExecStartPre' || entry.key === 'ExecStart').map((entry) => entry.key)
    assert.deepEqual(phases, ['ExecStartPre', 'ExecStart'], name)

    // No cross-unit coupling in either direction.
    for (const key of ['Requires', 'Requisite', 'BindsTo', 'PartOf']) {
      assert.deepEqual(values(entries, key), [], `${name} must not use ${key}`)
    }
    // User units have no network targets; ordering is against basic.target only.
    assert.deepEqual(values(entries, 'After'), ['basic.target'], name)
    assert.deepEqual(values(entries, 'Wants'), [], name)
    const after = values(entries, 'After').join(' ')
    assert.doesNotMatch(after, /life-ui|dsh-web-life/, `${name} must not order itself after the other life unit`)
  }
})
