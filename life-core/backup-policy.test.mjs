import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  BackupPolicy,
  BackupPolicyError,
  DEFAULT_INTERVAL_MS,
  DEFAULT_KEEP_COUNT,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_RPO_TARGET_MS,
  DEFAULT_RTO_TARGET_MS,
  POLICY_ID,
  computeBackoffMs,
  createBackupPolicy,
  createJsonStateStore,
  createMemoryStateStore,
  loadBackupKeys,
  nextBackupDelay,
  verifyBackupFile,
} from './backup-policy.mjs'
import { createLifePackage as createLifePackagePrimitive, verifyLifePackage } from './backup-hwm.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const START = 1_800_000_000_000

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function tempDir(t, prefix = 'life-backup-policy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeClock(start = START) {
  let value = start
  return {
    now: () => value,
    get value() { return value },
    set(next) { value = next },
    advance(ms) { value += ms },
  }
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof BackupPolicyError, `expected BackupPolicyError, got ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`)
    return true
  })
}

function createSnapshot(initialContent = 'SQLITE-SNAPSHOT-PAYLOAD-v1') {
  const state = { fail: false, failCode: 'SNAPSHOT_FAILED', failMessage: 'snapshot failed', calls: [], content: initialContent }
  const fn = (tmpPath) => {
    state.calls.push(tmpPath)
    if (state.fail) {
      const error = new Error(state.failMessage)
      error.code = state.failCode
      throw error
    }
    writeFileSync(tmpPath, Buffer.from(state.content))
    return { path: tmpPath }
  }
  fn.state = state
  return fn
}

function createHarness(t, overrides = {}) {
  const dir = tempDir(t)
  const backupDir = join(dir, 'backups')
  const clock = makeClock()
  const encryptionKey = randomBytes(32)
  const signingKey = randomBytes(32)
  const snapshot = createSnapshot()
  const policy = new BackupPolicy({
    backupDir,
    encryptionKey,
    signingKey,
    snapshot,
    clock: clock.now,
    autoPrune: false,
    ...overrides,
  })
  t.after(() => policy.stop())
  return { dir, backupDir, clock, encryptionKey, signingKey, snapshot, policy }
}

function createFakeTimers() {
  let nextId = 1
  const pending = new Map()
  return {
    calls: [],
    setTimeout(fn, ms) {
      const id = nextId
      nextId += 1
      pending.set(id, { fn, ms })
      this.calls.push({ id, ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    pendingCount() {
      return pending.size
    },
    next() {
      const entry = pending.entries().next().value
      if (!entry) return null
      return { id: entry[0], fn: entry[1].fn, ms: entry[1].ms }
    },
    async fire() {
      const entry = this.next()
      if (!entry) throw new Error('no pending timer to fire')
      pending.delete(entry.id)
      return await entry.fn()
    },
  }
}

function listBackupFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.endsWith('.life') || name.endsWith('.db')).sort()
}

/* -------------------------------------------------------------------------- */
/* 1. Defaults, validation, pure delay                                        */
/* -------------------------------------------------------------------------- */

test('policy defaults target RPO<=5min / RTO<=15min and encrypt by default', async (t) => {
  const dir = tempDir(t)
  const clock = makeClock()
  const policy = new BackupPolicy({
    backupDir: join(dir, 'backups'),
    snapshot: () => {},
    clock: clock.now,
  })
  const status = await policy.getStatus()
  assert.equal(DEFAULT_INTERVAL_MS, 5 * 60 * 1000)
  assert.equal(DEFAULT_RPO_TARGET_MS, 5 * 60 * 1000)
  assert.equal(DEFAULT_RTO_TARGET_MS, 15 * 60 * 1000)
  assert.equal(DEFAULT_RETENTION_DAYS, 14)
  assert.equal(DEFAULT_KEEP_COUNT, 1)
  assert.equal(status.policy.intervalMs, DEFAULT_INTERVAL_MS)
  assert.equal(status.policy.rpoTargetMs, DEFAULT_RPO_TARGET_MS)
  assert.equal(status.policy.rtoTargetMs, DEFAULT_RTO_TARGET_MS)
  assert.equal(status.policy.retentionDays, 14)
  assert.equal(status.policy.keepCount, 1)
  assert.equal(status.policy.maxBackups, 0)
  assert.equal(status.policy.encrypt, true)
  assert.equal(status.policy.autoPrune, true)
  assert.equal(status.policy.cadenceWithinRpoTarget, true)
  assert.equal(status.policy.subjectId, 'default')
  assert.equal(status.policy.reason, 'periodic')
  assert.equal(status.policy.started, false)
  assert.equal(status.policy.running, false)
  assert.equal(status.rpo.state, 'no_backup')
  assert.equal(status.rpo.observedMs, null)
  assert.equal(status.rpo.withinTarget, false)
  assert.equal(status.rto.observedMs, null)
  assert.equal(status.rto.withinTarget, null)
  assert.equal(status.rto.drillDue, true)
  assert.equal(status.ok, false)
  assert.deepEqual(status.pendingTodos, [])

  // interval is configurable; a cadence above RPO target is allowed but flagged
  const slow = createBackupPolicy({
    backupDir: join(dir, 'backups-slow'),
    snapshot: () => {},
    clock: clock.now,
    intervalMs: 10 * 60 * 1000,
  })
  const slowStatus = await slow.getStatus()
  assert.equal(slowStatus.policy.intervalMs, 10 * 60 * 1000)
  assert.equal(slowStatus.policy.cadenceWithinRpoTarget, false)
  assert.equal(slowStatus.rpo.cadenceWithinTarget, false)

  // store.backupTo(tmpPath) is accepted as the snapshot provider
  const fromStore = new BackupPolicy({
    backupDir: join(dir, 'backups-store'),
    store: { backupTo: (tmpPath) => { writeFileSync(tmpPath, 'db'); return { destination: tmpPath, hash: 'x' } } },
    encryptionKey: randomBytes(32),
    signingKey: randomBytes(32),
    clock: clock.now,
  })
  assert.equal((await fromStore.getStatus()).policy.encrypt, true)
})

test('invalid policy options fail closed before touching the filesystem', (t) => {
  const dir = tempDir(t)
  const base = { backupDir: join(dir, 'backups'), snapshot: () => {} }
  assertCode(() => new BackupPolicy({ snapshot: () => {} }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, intervalMs: 500 }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, intervalMs: 2 * 24 * 3600 * 1000 }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, retentionDays: 0 }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, keepCount: 0 }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, maxBackups: -1 }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, retryBaseMs: 5000, retryMaxMs: 1000 }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, reason: 'seed' }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, reason: 'active_first_memory' }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ backupDir: join(dir, 'x') }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, getKeys: 'nope' }), 'INVALID_POLICY')
  assertCode(() => new BackupPolicy({ ...base, stateStore: {} }), 'INVALID_POLICY')
  assertCode(
    () => new BackupPolicy({ ...base, manifest: { reason: 'override-attempt' } }),
    'INVALID_POLICY',
  )
  assertCode(
    () => new BackupPolicy({ ...base, manifest: { signing_key: 'do-not-accept' } }),
    'INVALID_POLICY',
  )
  // plaintext must be an explicit opt-in, never a silent fallback
  assertCode(() => new BackupPolicy({ ...base, encrypt: false }), 'PLAINTEXT_BACKUP_REFUSED')
  assert.equal(existsSync(join(dir, 'backups')), false)
})

test('nextBackupDelay and retry backoff are pure and deterministic', () => {
  const t0 = 10_000_000
  assert.equal(nextBackupDelay({ now: t0 }), 0)
  assert.equal(nextBackupDelay({ now: t0 + 60_000, lastSuccessAt: t0, intervalMs: 300_000 }), 240_000)
  assert.equal(nextBackupDelay({ now: t0 + 300_000, lastSuccessAt: t0, intervalMs: 300_000 }), 0)
  assert.equal(nextBackupDelay({ now: t0 + 999_000, lastSuccessAt: t0, intervalMs: 300_000 }), 0)
  // a retry is brought forward: failure at t0+10s, base 30s -> due at t0+40s
  assert.equal(nextBackupDelay({
    now: t0 + 20_000, lastSuccessAt: t0, lastFailureAt: t0 + 10_000, consecutiveFailures: 1,
    intervalMs: 300_000, retryBaseMs: 30_000,
  }), 20_000)
  assert.equal(nextBackupDelay({
    now: t0 + 50_000, lastSuccessAt: t0, lastFailureAt: t0 + 10_000, consecutiveFailures: 1,
    intervalMs: 300_000, retryBaseMs: 30_000,
  }), 0)
  // never shorten a healthy cadence: a stale failure older than the last success is ignored
  assert.equal(nextBackupDelay({
    now: t0 + 100_000, lastSuccessAt: t0 + 90_000, lastFailureAt: t0, consecutiveFailures: 1,
    intervalMs: 300_000, retryBaseMs: 30_000,
  }), 290_000)
  // failure before any success: due at lastFailureAt + backoff, capped
  assert.equal(nextBackupDelay({
    now: t0 + 1_000, lastSuccessAt: null, lastFailureAt: t0, consecutiveFailures: 3,
    retryBaseMs: 30_000, retryMaxMs: 100_000,
  }), 99_000)
  assert.equal(computeBackoffMs(1, { retryBaseMs: 30_000, retryMaxMs: 100_000 }), 30_000)
  assert.equal(computeBackoffMs(2, { retryBaseMs: 30_000, retryMaxMs: 100_000 }), 60_000)
  assert.equal(computeBackoffMs(3, { retryBaseMs: 30_000, retryMaxMs: 100_000 }), 100_000)
  assert.equal(computeBackoffMs(50, { retryBaseMs: 30_000, retryMaxMs: 100_000 }), 100_000)
})

/* -------------------------------------------------------------------------- */
/* 2. Encrypted package creation                                              */
/* -------------------------------------------------------------------------- */

test('runOnce creates an encrypted LifePackage by default and verifies its manifest', async (t) => {
  const h = createHarness(t)
  const start = h.clock.value

  const result = await h.policy.runOnce()
  assert.equal(result.ok, true)
  assert.equal(result.encrypted, true)
  assert.equal(result.trigger, 'manual')
  assert.equal(result.backupPath, join(h.backupDir, `life-package-${start}.life`))
  assert.equal(result.manifestPath, `${result.backupPath}.manifest.json`)
  assert.equal(result.startedAt, start)
  assert.ok(result.checksum)

  const names = readdirSync(h.backupDir).sort()
  assert.deepEqual(names, [`life-package-${start}.life`, `life-package-${start}.life.manifest.json`])
  assert.equal(statSync(result.backupPath).mode & 0o777, 0o600)
  assert.equal(statSync(result.manifestPath).mode & 0o777, 0o600)

  const payload = readFileSync(result.backupPath)
  assert.equal(payload.subarray(0, 8).toString(), 'LIFEENC1')
  assert.equal(payload.includes(Buffer.from('SQLITE-SNAPSHOT-PAYLOAD-v1')), false, 'plaintext snapshot must not be inside the package')

  const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'))
  assert.equal(manifest.policy, POLICY_ID)
  assert.equal(manifest.reason, 'periodic')
  assert.equal(manifest.subject_id, 'default')
  assert.equal(manifest.created_at, start)
  assert.equal(manifest.retention_days, 14)
  assert.equal(manifest.envelope, undefined)
  assert.equal(manifest.encryption.algorithm, 'aes-256-gcm')
  assert.equal(manifest.excluded.includes('keys'), true)
  assert.equal(manifest.checksum.algorithm, 'sha256')
  assert.equal(manifest.checksum.value, result.checksum)
  assert.equal(manifest.signature.algorithm, 'hmac-sha256')

  const verified = verifyLifePackage(result.backupPath, {
    encryptionKey: h.encryptionKey,
    signingKey: h.signingKey,
    now: start,
    expectedSubjectId: 'default',
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.checksum, result.checksum)

  // the temporary plaintext snapshot is gone
  assert.equal(h.snapshot.state.calls.length, 1)
  const tmpPath = h.snapshot.state.calls[0]
  assert.equal(join(h.backupDir, tmpPath.split('/').pop()), tmpPath)
  assert.equal(existsSync(tmpPath), false)
  assert.equal(listBackupFiles(h.backupDir).some((name) => name.endsWith('.db')), false)

  const status = await h.policy.getStatus()
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.rpo.observedMs, 0)
  assert.equal(status.rpo.withinTarget, true)
  assert.equal(status.ok, true)
  assert.equal(status.lastBackup.path, result.backupPath)
  assert.equal(status.lastBackup.checksum, result.checksum)
  assert.equal(status.health.consecutiveFailures, 0)
  assert.deepEqual(status.pendingTodos, [])

  // no key material in manifest or status
  const keyHaystack = JSON.stringify({ manifest, status })
  for (const key of [h.encryptionKey, h.signingKey]) {
    assert.equal(keyHaystack.includes(key.toString('hex')), false)
    assert.equal(keyHaystack.includes(key.toString('base64')), false)
  }

  // same-clock second run gets a unique name
  const second = await h.policy.runOnce()
  assert.equal(second.ok, true)
  assert.equal(second.backupPath, join(h.backupDir, `life-package-${start}-1.life`))
  assert.equal(existsSync(second.backupPath), true)
  assert.equal(existsSync(second.manifestPath), true)
})

test('missing keys fail closed: no plaintext fallback, todo created', async (t) => {
  const h = createHarness(t, { encryptionKey: undefined, signingKey: undefined })
  const start = h.clock.value
  const result = await h.policy.runOnce()
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'BACKUP_KEYS_MISSING')
  assert.equal(result.attempts, 1)
  assert.equal(result.retryAt, start + DEFAULT_RETRY_BASE_MS)
  assert.equal(listBackupFiles(h.backupDir).length, 0)
  assert.equal(existsSync(h.backupDir), false)

  const todos = await h.policy.listTodos()
  assert.equal(todos.length, 1)
  assert.equal(todos[0].kind, 'backup_failed')
  assert.equal(todos[0].status, 'pending')
  assert.equal(todos[0].attempts, 1)
  assert.equal(todos[0].lastErrorCode, 'BACKUP_KEYS_MISSING')
  assert.equal(todos[0].retryAt, start + DEFAULT_RETRY_BASE_MS)

  const status = await h.policy.getStatus()
  assert.equal(status.rpo.state, 'no_backup')
  assert.equal(status.health.consecutiveFailures, 1)
  assert.equal(status.health.lastErrorCode, 'BACKUP_KEYS_MISSING')
  assert.equal(status.pendingTodos.length, 1)
  assert.equal(status.ok, false)
})

test('partial or malformed key material is rejected without leaking secrets', async (t) => {
  const h = createHarness(t, { encryptionKey: undefined, signingKey: randomBytes(32) })
  const result = await h.policy.runOnce()
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'BACKUP_KEYS_INVALID')
  assert.equal(listBackupFiles(h.backupDir).length, 0)

  const encryptionKey = randomBytes(32)
  const signingKey = randomBytes(32)
  const leaky = new BackupPolicy({
    backupDir: join(h.dir, 'leaky'),
    encryptionKey,
    signingKey,
    clock: h.clock.now,
    snapshot: () => { throw new Error(`snapshot failed with ${encryptionKey.toString('hex')}`) },
  })
  const failed = await leaky.runOnce()
  assert.equal(failed.ok, false)
  assert.equal(failed.errorCode, 'BACKUP_FAILED')
  assert.equal(failed.errorMessage.includes(encryptionKey.toString('hex')), false)
  assert.equal(failed.errorMessage.includes('[redacted]'), true)
  const status = await leaky.getStatus()
  assert.equal(status.health.lastErrorMessage.includes(encryptionKey.toString('hex')), false)
  assert.equal(JSON.stringify(status).includes(encryptionKey.toString('hex')), false)
})

/* -------------------------------------------------------------------------- */
/* 3. Failure, retry, todo                                                    */
/* -------------------------------------------------------------------------- */

test('snapshot failure creates a retry todo and a later success resolves it', async (t) => {
  const h = createHarness(t, { retryBaseMs: 30_000, retryMaxMs: 60_000 })
  const start = h.clock.value
  h.snapshot.state.fail = true

  const first = await h.policy.runOnce()
  assert.equal(first.ok, false)
  assert.equal(first.errorCode, 'SNAPSHOT_FAILED')
  assert.equal(first.attempts, 1)
  assert.equal(first.retryAt, start + 30_000)
  assert.equal(first.todo.status, 'pending')
  assert.equal(listBackupFiles(h.backupDir).length, 0)
  assert.equal(h.snapshot.state.calls.every((path) => !existsSync(path)), true, 'temp snapshots are cleaned up')

  // second failure: same todo is updated, backoff doubles (capped at 60s)
  const second = await h.policy.runOnce()
  assert.equal(second.ok, false)
  assert.equal(second.attempts, 2)
  assert.equal(second.retryAt, start + 60_000)
  let todos = await h.policy.listTodos()
  assert.equal(todos.length, 1)
  assert.equal(todos[0].attempts, 2)
  assert.equal(todos[0].lastErrorCode, 'SNAPSHOT_FAILED')

  // not due before retryAt
  h.clock.advance(30_000)
  const early = await h.policy.tick()
  assert.equal(early.ran, false)
  assert.equal(early.nextDelayMs, 30_000)
  assert.equal(h.snapshot.state.calls.length, 2)

  // retry succeeds at retryAt
  h.snapshot.state.fail = false
  h.clock.advance(30_000)
  assert.equal(h.clock.value, start + 60_000)
  const retried = await h.policy.tick()
  assert.equal(retried.ran, true)
  assert.equal(retried.result.ok, true)
  assert.equal(retried.result.startedAt, start + 60_000)

  todos = await h.policy.listTodos()
  assert.deepEqual(todos, [])
  const all = await h.policy.listTodos({ status: 'all' })
  assert.equal(all.length, 1)
  assert.equal(all[0].kind, 'backup_failed')
  assert.equal(all[0].status, 'resolved')
  assert.equal(all[0].resolution, 'backup_succeeded')
  assert.equal(all[0].resolvedAt, start + 60_000)

  const status = await h.policy.getStatus()
  assert.equal(status.health.consecutiveFailures, 0)
  assert.equal(status.health.lastErrorCode, null)
  assert.equal(status.health.lastErrorMessage, null)
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.rpo.nextRetryAt, null)
  assert.equal(status.pendingTodos.length, 0)
})

test('snapshot validation failure is recorded and nothing is left behind', async (t) => {
  const h = createHarness(t, {
    validateSnapshot: () => { const error = new Error('integrity_check failed'); error.code = 'SNAPSHOT_INTEGRITY'; throw error },
  })
  const result = await h.policy.runOnce()
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'SNAPSHOT_INTEGRITY')
  assert.equal(listBackupFiles(h.backupDir).length, 0)
  assert.equal(readdirSync(h.backupDir).some((name) => name.startsWith('.snapshot-')), false)
  assert.equal((await h.policy.listTodos()).length, 1)

  // a provider returning false is rejected too
  const h2 = createHarness(t, { validateSnapshot: () => false })
  const second = await h2.policy.runOnce()
  assert.equal(second.ok, false)
  assert.equal(second.errorCode, 'SNAPSHOT_INVALID')
  assert.equal(listBackupFiles(h2.backupDir).length, 0)
})

test('manual runOnce ignores cadence; tick only runs when due', async (t) => {
  const h = createHarness(t)
  const start = h.clock.value
  const first = await h.policy.runOnce()
  assert.equal(first.ok, true)

  h.clock.advance(60_000)
  const notDue = await h.policy.tick()
  assert.equal(notDue.ran, false)
  assert.equal(notDue.nextDelayMs, 240_000)

  const manual = await h.policy.runOnce()
  assert.equal(manual.ok, true)
  assert.equal(manual.startedAt, start + 60_000)

  h.clock.advance(300_000)
  const due = await h.policy.tick()
  assert.equal(due.ran, true)
  assert.equal(due.result.ok, true)
  assert.equal(due.result.startedAt, start + 360_000)
})

test('a concurrent runOnce is skipped instead of double-writing', async (t) => {
  const dir = tempDir(t)
  const clock = makeClock()
  const encryptionKey = randomBytes(32)
  const signingKey = randomBytes(32)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const snapshot = (tmpPath) => {
    writeFileSync(tmpPath, 'snapshot-bytes')
    return gate
  }
  const policy = new BackupPolicy({ backupDir: join(dir, 'backups'), encryptionKey, signingKey, snapshot, clock: clock.now })
  const first = policy.runOnce()
  await new Promise((resolve) => setImmediate(resolve))
  const second = await policy.runOnce()
  assert.equal(second.ok, false)
  assert.equal(second.skipped, true)
  assert.equal(second.errorCode, 'BACKUP_IN_PROGRESS')
  const ticked = await policy.tick()
  assert.equal(ticked.ran, false)
  assert.equal(ticked.skipped, true)
  release()
  const done = await first
  assert.equal(done.ok, true)
  assert.equal(listBackupFiles(join(dir, 'backups')).length, 1)
})

/* -------------------------------------------------------------------------- */
/* 4. Retention / auto prune                                                  */
/* -------------------------------------------------------------------------- */

test('auto prune removes expired policy backups but keeps seed/foreign backups and the newest', async (t) => {
  const h = createHarness(t, { autoPrune: true, retentionDays: 14, keepCount: 1 })
  const t0 = h.clock.value

  const a = await h.policy.runOnce() // t0
  assert.equal(a.ok, true)

  // foreign seed backup (unsigned legacy manifest) and foreign encrypted package
  const seedPath = join(h.backupDir, 'seed.db')
  const seedBytes = Buffer.from('seed-snapshot')
  writeFileSync(seedPath, seedBytes)
  writeFileSync(`${seedPath}.manifest.json`, JSON.stringify({
    format_version: 1,
    reason: 'seed',
    excluded: ['keys', 'model-weights'],
    checksum: { algorithm: 'sha256', value: sha256Hex(seedBytes) },
  }))
  const uiSource = join(h.dir, 'ui-source.db')
  writeFileSync(uiSource, 'ui-export-source')
  const uiPkg = createLifePackagePrimitive({
    sourcePath: uiSource,
    destination: join(h.backupDir, 'ui-export.life'),
    encryptionKey: h.encryptionKey,
    signingKey: h.signingKey,
    ledgerSeq: 0,
    now: t0,
    manifest: { subject_id: 'default', reason: 'ui-life-package' },
  })

  h.clock.advance(5 * DAY_MS)
  const b = await h.policy.runOnce() // t0 + 5d
  assert.equal(b.ok, true)
  assert.deepEqual(b.prune.removed, [])
  h.clock.advance(10 * DAY_MS)
  const c = await h.policy.runOnce() // t0 + 15d, cutoff = t0 + 1d
  assert.equal(c.ok, true)
  assert.equal(c.prune.ok, true)
  assert.deepEqual(c.prune.removed, [a.backupPath])
  assert.ok(c.prune.removedBytes > 0)
  assert.equal(c.prune.ignored.some((item) => item.path === seedPath), true)
  assert.equal(c.prune.ignored.some((item) => item.path === uiPkg.destination), true)

  assert.equal(existsSync(a.backupPath), false)
  assert.equal(existsSync(a.manifestPath), false)
  assert.equal(existsSync(b.backupPath), true)
  assert.equal(existsSync(b.manifestPath), true)
  assert.equal(existsSync(c.backupPath), true)
  assert.equal(existsSync(seedPath), true)
  assert.equal(existsSync(`${seedPath}.manifest.json`), true)
  assert.equal(existsSync(uiPkg.destination), true)
  assert.equal(existsSync(uiPkg.manifestPath), true)

  const scan = await h.policy.verifyBackups()
  assert.equal(scan.ok, true)
  assert.equal(scan.valid, scan.total)
  assert.equal(scan.files.find((file) => file.backupPath === uiPkg.destination).policyOwned, false)
  assert.equal(scan.files.find((file) => file.backupPath === b.backupPath).policyOwned, true)
  assert.equal(scan.files.find((file) => file.backupPath === seedPath).signed, false)

  // explicit dry-run far in the future: B is expired, C is kept as newest
  const far = h.clock.value + 30 * DAY_MS
  const dry = await h.policy.prune({ now: far, dryRun: true })
  assert.deepEqual(dry.removed, [b.backupPath])
  assert.equal(existsSync(b.backupPath), true)
  assert.equal(existsSync(c.backupPath), true)

  const real = await h.policy.prune({ now: far })
  assert.deepEqual(real.removed, [b.backupPath])
  assert.equal(existsSync(b.backupPath), false)
  assert.equal(existsSync(b.manifestPath), false)
  assert.equal(existsSync(c.backupPath), true)
  assert.equal(existsSync(c.manifestPath), true)
  assert.equal(existsSync(seedPath), true)
  assert.equal(existsSync(uiPkg.destination), true)
})

test('maxBackups bounds the number of policy backups and keepCount protects the newest', async (t) => {
  const h = createHarness(t, { autoPrune: true, retentionDays: 365, maxBackups: 2, keepCount: 1 })
  const runs = []
  for (let i = 0; i < 4; i += 1) {
    h.clock.advance(1000)
    const result = await h.policy.runOnce()
    assert.equal(result.ok, true)
    runs.push(result)
  }
  assert.equal(existsSync(runs[0].backupPath), false)
  assert.equal(existsSync(runs[1].backupPath), false)
  assert.equal(existsSync(runs[2].backupPath), true)
  assert.equal(existsSync(runs[3].backupPath), true)
  assert.equal(listBackupFiles(h.backupDir).length, 2)

  // retention alone would remove everything, but the newest is always kept
  const far = h.clock.value + 1000 * DAY_MS
  const pruned = await h.policy.prune({ now: far })
  assert.equal(existsSync(runs[3].backupPath), true)
  assert.equal(listBackupFiles(h.backupDir).length, 1)
  assert.deepEqual(pruned.removed, [runs[2].backupPath])
})

test('autoPrune:false leaves old policy backups in place', async (t) => {
  const h = createHarness(t, { autoPrune: false, retentionDays: 1 })
  const first = await h.policy.runOnce()
  h.clock.advance(3 * DAY_MS)
  const second = await h.policy.runOnce()
  assert.equal(second.prune, null)
  assert.equal(existsSync(first.backupPath), true)
  assert.equal(existsSync(second.backupPath), true)
})

/* -------------------------------------------------------------------------- */
/* 5. Plaintext migration mode (explicit opt-in only)                         */
/* -------------------------------------------------------------------------- */

test('plaintext backups require explicit opt-in and are signed + verified', async (t) => {
  const h = createHarness(t, { encrypt: false, allowPlaintext: true })
  const start = h.clock.value
  const result = await h.policy.runOnce()
  assert.equal(result.ok, true)
  assert.equal(result.encrypted, false)
  assert.equal(result.backupPath, join(h.backupDir, `life-policy-${start}.db`))
  assert.equal(result.manifestPath, `${result.backupPath}.manifest.json`)
  assert.equal(readFileSync(result.backupPath, 'utf8'), 'SQLITE-SNAPSHOT-PAYLOAD-v1')

  const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'))
  assert.equal(manifest.policy, POLICY_ID)
  assert.equal(manifest.encryption, null)
  assert.equal(manifest.checksum.covers, 'plaintext')
  assert.equal(manifest.signature.algorithm, 'hmac-sha256')

  const verified = verifyBackupFile(result.backupPath, {
    signingKey: h.signingKey,
    now: start,
    expectedSubjectId: 'default',
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.kind, 'plaintext')
  assert.equal(verified.signed, true)
  assert.equal(verified.policyOwned, true)

  // tampered plaintext bytes are rejected
  writeFileSync(result.backupPath, Buffer.from('TAMPERED'))
  const tampered = verifyBackupFile(result.backupPath, { signingKey: h.signingKey, now: start })
  assert.equal(tampered.ok, false)
  assert.equal(tampered.errorCode, 'CHECKSUM_MISMATCH')

  // an unsigned manifest claiming policy ownership is rejected
  writeFileSync(result.backupPath, Buffer.from('SQLITE-SNAPSHOT-PAYLOAD-v1'))
  delete manifest.signature
  writeFileSync(result.manifestPath, JSON.stringify(manifest))
  const unsigned = verifyBackupFile(result.backupPath, { signingKey: h.signingKey, now: start })
  assert.equal(unsigned.ok, false)
  assert.equal(unsigned.errorCode, 'MANIFEST_SIGNATURE_INVALID')

  // legacy unsigned backups (no policy claim, no signature) still verify by checksum
  const legacyPath = join(h.backupDir, 'legacy-manual.db')
  const legacyBytes = Buffer.from('legacy-bytes')
  writeFileSync(legacyPath, legacyBytes)
  writeFileSync(`${legacyPath}.manifest.json`, JSON.stringify({
    format_version: 1, reason: 'manual', excluded: ['keys'],
    checksum: { algorithm: 'sha256', value: sha256Hex(legacyBytes) },
  }))
  const legacy = verifyBackupFile(legacyPath, { signingKey: h.signingKey, now: start })
  assert.equal(legacy.ok, true)
  assert.equal(legacy.signed, false)
  assert.equal(legacy.policyOwned, false)

  // plaintext mode with only a signing key (no encryption key) also works
  const dir = tempDir(t)
  const signingKey = randomBytes(32)
  const policy = new BackupPolicy({
    backupDir: join(dir, 'backups'),
    encrypt: false,
    allowPlaintext: true,
    signingKey,
    snapshot: (tmpPath) => writeFileSync(tmpPath, 'plain-only'),
    clock: h.clock.now,
  })
  const res = await policy.runOnce()
  assert.equal(res.ok, true)
  assert.equal(res.encrypted, false)
  assert.equal((await policy.getStatus()).policy.encrypt, false)
})

/* -------------------------------------------------------------------------- */
/* 6. Manifest / backup verification                                          */
/* -------------------------------------------------------------------------- */

test('verifyBackups reports tampering, bad signatures and missing manifests', async (t) => {
  const h = createHarness(t)
  const a = await h.policy.runOnce()
  h.clock.advance(1000)
  const b = await h.policy.runOnce()
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)

  let scan = await h.policy.verifyBackups()
  assert.equal(scan.ok, true)
  assert.equal(scan.total, 2)
  assert.equal(scan.valid, 2)
  assert.equal(scan.invalid, 0)
  assert.equal(scan.files.every((file) => file.policyOwned && file.ok), true)

  // flip ciphertext bytes -> checksum mismatch
  const bytes = readFileSync(a.backupPath)
  bytes[bytes.length - 5] ^= 0xff
  writeFileSync(a.backupPath, bytes)
  scan = await h.policy.verifyBackups()
  assert.equal(scan.ok, false)
  assert.equal(scan.valid, 1)
  assert.equal(scan.invalid, 1)
  const aEntry = scan.files.find((file) => file.backupPath === a.backupPath)
  assert.equal(aEntry.ok, false)
  assert.equal(aEntry.errorCode, 'CHECKSUM_MISMATCH')

  // tamper manifest without re-signing -> signature mismatch
  const tampered = JSON.parse(readFileSync(b.manifestPath, 'utf8'))
  tampered.reason = 'tampered'
  writeFileSync(b.manifestPath, JSON.stringify(tampered))
  scan = await h.policy.verifyBackups()
  const bEntry = scan.files.find((file) => file.backupPath === b.backupPath)
  assert.equal(bEntry.ok, false)
  assert.equal(bEntry.errorCode, 'MANIFEST_SIGNATURE_INVALID')

  // missing manifest -> fail closed
  rmSync(b.manifestPath)
  scan = await h.policy.verifyBackups()
  const missing = scan.files.find((file) => file.backupPath === b.backupPath)
  assert.equal(missing.ok, false)
  assert.equal(missing.errorCode, 'MANIFEST_MISSING')
  assert.equal(scan.ok, false)

  const absent = verifyBackupFile(join(h.backupDir, 'nope.life'), { encryptionKey: h.encryptionKey, signingKey: h.signingKey })
  assert.equal(absent.ok, false)
  assert.equal(absent.errorCode, 'PACKAGE_MISSING')
  const wrongSubject = verifyBackupFile(a.backupPath, { encryptionKey: h.encryptionKey, signingKey: h.signingKey, expectedSubjectId: 'other' })
  assert.equal(wrongSubject.ok, false)
  assert.equal(wrongSubject.errorCode, 'MANIFEST_SUBJECT_MISMATCH')
})

/* -------------------------------------------------------------------------- */
/* 7. RPO / RTO observability                                                 */
/* -------------------------------------------------------------------------- */

test('RPO observes time since the last verified snapshot and flags breaches', async (t) => {
  const h = createHarness(t, { intervalMs: 60_000, rpoTargetMs: 120_000 })
  let status = await h.policy.getStatus()
  assert.equal(status.rpo.state, 'no_backup')
  assert.equal(status.rpo.observedMs, null)
  assert.equal(status.rpo.withinTarget, false)
  assert.equal(status.ok, false)

  await h.policy.runOnce()
  status = await h.policy.getStatus()
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.rpo.observedMs, 0)
  assert.equal(status.rpo.withinTarget, true)
  assert.equal(status.rpo.nextRunInMs, 60_000)
  assert.equal(status.ok, true)

  h.clock.advance(120_000)
  status = await h.policy.getStatus()
  assert.equal(status.rpo.observedMs, 120_000)
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.rpo.withinTarget, true)
  assert.equal(status.rpo.nextRunInMs, 0)

  h.clock.advance(1)
  status = await h.policy.getStatus()
  assert.equal(status.rpo.observedMs, 120_001)
  assert.equal(status.rpo.state, 'breached')
  assert.equal(status.rpo.withinTarget, false)
  assert.equal(status.ok, false)

  const recovered = await h.policy.runOnce()
  assert.equal(recovered.ok, true)
  status = await h.policy.getStatus()
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.rpo.observedMs, 0)
  assert.equal(status.ok, true)

  // cadence above the RPO target is flagged even before a breach
  const slow = createHarness(t, { intervalMs: 600_000, rpoTargetMs: 300_000 })
  await slow.policy.runOnce()
  const slowStatus = await slow.policy.getStatus()
  assert.equal(slowStatus.policy.cadenceWithinRpoTarget, false)
  assert.equal(slowStatus.rpo.cadenceWithinTarget, false)
})

test('RTO is observed from recorded restore drills with target comparison', async (t) => {
  const h = createHarness(t, { rtoTargetMs: 15 * 60 * 1000, drillIntervalMs: 7 * DAY_MS })
  const t0 = h.clock.value
  let status = await h.policy.getStatus()
  assert.equal(status.rto.observedMs, null)
  assert.equal(status.rto.withinTarget, null)
  assert.equal(status.rto.drillDue, true)
  assert.equal(status.rto.drillsRecorded, 0)

  const fast = await h.policy.recordRestoreDrill({
    backupPath: '/tmp/fake.life',
    startedAt: t0,
    completedAt: t0 + 120_000,
    ok: true,
    verified: true,
  })
  assert.equal(fast.durationMs, 120_000)
  status = await h.policy.getStatus()
  assert.equal(status.rto.observedMs, 120_000)
  assert.equal(status.rto.withinTarget, true)
  assert.equal(status.rto.drillDue, false)
  assert.equal(status.rto.drillsRecorded, 1)
  assert.equal(status.rto.lastDrill.backupPath, '/tmp/fake.life')
  assert.equal(status.rto.lastDrill.verified, true)

  await h.policy.recordRestoreDrill({ startedAt: t0, completedAt: t0 + 20 * 60_000, ok: true, verified: true })
  status = await h.policy.getStatus()
  assert.equal(status.rto.observedMs, 20 * 60_000)
  assert.equal(status.rto.withinTarget, false)

  // a failed drill is history, not a valid RTO measurement
  await h.policy.recordRestoreDrill({ startedAt: t0, completedAt: t0 + 5000, ok: false, verified: false })
  status = await h.policy.getStatus()
  assert.equal(status.rto.observedMs, null)
  assert.equal(status.rto.withinTarget, null)
  assert.equal(status.rto.drillDue, true)
  assert.equal(status.rto.lastDrill.ok, false)

  await assert.rejects(
    () => h.policy.recordRestoreDrill({ startedAt: t0 + 10, completedAt: t0 }),
    (error) => error instanceof BackupPolicyError && error.code === 'RESTORE_DRILL_INVALID',
  )

  // after a successful drill, the drill is due again only after drillIntervalMs
  await h.policy.recordRestoreDrill({ startedAt: t0 + 20 * 60_000, completedAt: t0 + 20 * 60_000 + 1000, ok: true, verified: true })
  status = await h.policy.getStatus()
  assert.equal(status.rto.drillDue, false)
  h.clock.set(t0 + 20 * 60_000 + 1000)
  h.clock.advance(7 * DAY_MS + 1)
  status = await h.policy.getStatus()
  assert.equal(status.rto.drillDue, true)

  // drill history is bounded
  for (let i = 0; i < 25; i += 1) {
    await h.policy.recordRestoreDrill({ startedAt: t0, completedAt: t0 + 1000 + i, ok: true, verified: true })
  }
  status = await h.policy.getStatus()
  assert.equal(status.rto.drillsRecorded, 20)
})

/* -------------------------------------------------------------------------- */
/* 8. Scheduler                                                               */
/* -------------------------------------------------------------------------- */

test('scheduler catches up on start, schedules the next cadence, and stops cleanly', async (t) => {
  const timers = createFakeTimers()
  const h = createHarness(t, { intervalMs: 60_000, timers })
  const t0 = h.clock.value

  const started = await h.policy.start()
  assert.equal(started.started, true)
  assert.equal(started.alreadyStarted, false)
  assert.equal(existsSync(h.backupDir) && listBackupFiles(h.backupDir).length === 1, true, 'startup catch-up runs when there is no backup yet')
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.next().ms, 60_000)

  // not due at +30s: the timer re-arms for the remaining time
  h.clock.advance(30_000)
  const early = await timers.fire()
  assert.equal(early.ran, false)
  assert.equal(early.nextDelayMs, 30_000)
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.next().ms, 30_000)
  assert.equal(listBackupFiles(h.backupDir).length, 1)

  // due at +60s: runs, reschedules the full interval
  h.clock.advance(30_000)
  const ran = await timers.fire()
  assert.equal(ran.ran, true)
  assert.equal(ran.result.ok, true)
  assert.equal(ran.result.startedAt, t0 + 60_000)
  assert.equal(listBackupFiles(h.backupDir).length, 2)
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.next().ms, 60_000)

  // stop clears the timer; manual ticks are still allowed but do not reschedule
  h.policy.stop()
  assert.equal(timers.pendingCount(), 0)
  let status = await h.policy.getStatus()
  assert.equal(status.policy.started, false)
  h.clock.advance(60_000)
  const manualTick = await h.policy.tick()
  assert.equal(manualTick.ran, true)
  assert.equal(timers.pendingCount(), 0)
})

test('scheduler with runOnStart:false waits for the first timer instead of running', async (t) => {
  const timers = createFakeTimers()
  const h = createHarness(t, { intervalMs: 1000, timers, runOnStart: false })
  await h.policy.start()
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.next().ms, 0)
  assert.equal(existsSync(h.backupDir), false)

  const fired = await timers.fire()
  assert.equal(fired.ran, true)
  assert.equal(fired.result.ok, true)
  assert.equal(listBackupFiles(h.backupDir).length, 1)
  h.policy.stop()
})

test('scheduler failure schedules a retry before the normal cadence', async (t) => {
  const timers = createFakeTimers()
  const h = createHarness(t, { intervalMs: 300_000, retryBaseMs: 30_000, retryMaxMs: 300_000, timers })
  h.snapshot.state.fail = true
  await h.policy.start()
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.next().ms, 30_000)
  let status = await h.policy.getStatus()
  assert.equal(status.pendingTodos.length, 1)
  assert.equal(status.rpo.state, 'no_backup')

  h.snapshot.state.fail = false
  h.clock.advance(30_000)
  const retried = await timers.fire()
  assert.equal(retried.ran, true)
  assert.equal(retried.result.ok, true)
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.next().ms, 300_000)
  status = await h.policy.getStatus()
  assert.equal(status.pendingTodos.length, 0)
  assert.equal(status.rpo.state, 'ok')
  h.policy.stop()
})

/* -------------------------------------------------------------------------- */
/* 9. State persistence                                                       */
/* -------------------------------------------------------------------------- */

test('JSON state persists RPO/todos/backoff across restarts and fails closed when corrupt', async (t) => {
  const h = createHarness(t)
  const statePath = join(h.dir, 'backup-policy.state.json')
  const encryptionKey = h.encryptionKey
  const signingKey = h.signingKey
  const clock = h.clock
  const snapshot = h.snapshot
  const options = {
    backupDir: h.backupDir,
    statePath,
    encryptionKey,
    signingKey,
    snapshot,
    clock: clock.now,
    autoPrune: false,
  }
  const first = new BackupPolicy(options)
  const ok = await first.runOnce()
  assert.equal(ok.ok, true)

  clock.advance(10_000)
  snapshot.state.fail = true
  const failed = await first.runOnce()
  assert.equal(failed.ok, false)

  const stateText = readFileSync(statePath, 'utf8')
  const saved = JSON.parse(stateText)
  assert.equal(saved.lastSuccessAt, ok.startedAt)
  assert.equal(saved.consecutiveFailures, 1)
  assert.equal(saved.todos.filter((todo) => todo.status === 'pending').length, 1)
  assert.equal(saved.todos.find((todo) => todo.status === 'pending').kind, 'backup_failed')
  assert.equal(statSync(statePath).mode & 0o777, 0o600)
  for (const key of [encryptionKey, signingKey]) {
    assert.equal(stateText.includes(key.toString('hex')), false)
    assert.equal(stateText.includes(key.toString('base64')), false)
  }

  // restart: pending todo and last success are restored
  const second = new BackupPolicy(options)
  const restored = await second.init()
  assert.equal(restored.lastSuccessAt, ok.startedAt)
  assert.equal(restored.consecutiveFailures, 1)
  let status = await second.getStatus()
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.pendingTodos.length, 1)
  assert.equal(status.health.consecutiveFailures, 1)

  // downtime past the cadence: start() catches up immediately, retry succeeds
  snapshot.state.fail = false
  clock.advance(6 * 60_000)
  await second.start()
  second.stop()
  status = await second.getStatus()
  assert.equal(status.rpo.state, 'ok')
  assert.equal(status.pendingTodos.length, 0)
  assert.equal(status.health.consecutiveFailures, 0)
  const resolved = await second.listTodos({ status: 'all' })
  assert.equal(resolved.some((todo) => todo.kind === 'backup_failed' && todo.status === 'resolved'), true)
  // first backup is still present because autoPrune is off
  assert.equal(existsSync(ok.backupPath), true)

  // corrupt state fails closed instead of silently resetting the baseline
  writeFileSync(statePath, '{not json')
  const third = new BackupPolicy(options)
  await assert.rejects(() => third.init(), (error) => error instanceof BackupPolicyError && error.code === 'STATE_CORRUPT')

  // minimal store contracts
  const memory = createMemoryStateStore({ lastSuccessAt: 123 })
  assert.equal(memory.load().lastSuccessAt, 123)
  memory.save({ lastSuccessAt: 456 })
  assert.equal(memory.load().lastSuccessAt, 456)
  const jsonStore = createJsonStateStore(join(h.dir, 'nested', 'state.json'))
  assert.equal(jsonStore.load(), null)
  jsonStore.save({ lastSuccessAt: 789 })
  assert.equal(jsonStore.load().lastSuccessAt, 789)
})

/* -------------------------------------------------------------------------- */
/* 10. Key loading + getKeys wiring                                           */
/* -------------------------------------------------------------------------- */

test('loadBackupKeys enforces key shape/permissions and getKeys wires into the policy', async (t) => {
  const dir = tempDir(t)
  const keyPath = join(dir, 'backup.key')
  const rawKey = randomBytes(32)
  writeFileSync(keyPath, rawKey, { mode: 0o600 })
  chmodSync(keyPath, 0o600)

  const loaded = loadBackupKeys(keyPath)
  assert.deepEqual(loaded.encryptionKey, rawKey)
  assert.deepEqual(loaded.signingKey, createHmac('sha256', rawKey).update('life-package-sign').digest())
  assert.equal(loaded.keyPath, keyPath)

  const shortPath = join(dir, 'short.key')
  writeFileSync(shortPath, randomBytes(16), { mode: 0o600 })
  chmodSync(shortPath, 0o600)
  assertCode(() => loadBackupKeys(shortPath), 'KEY_INVALID')

  const loosePath = join(dir, 'loose.key')
  writeFileSync(loosePath, randomBytes(32))
  chmodSync(loosePath, 0o644)
  assertCode(() => loadBackupKeys(loosePath), 'KEY_PERMISSIONS')
  assertCode(() => loadBackupKeys(join(dir, 'missing.key')), 'KEY_MISSING')

  const clock = makeClock()
  const policy = new BackupPolicy({
    backupDir: join(dir, 'backups'),
    getKeys: () => loadBackupKeys(keyPath),
    snapshot: (tmpPath) => writeFileSync(tmpPath, 'snapshot-with-key-provider'),
    clock: clock.now,
    manifest: { model_provider: 'local-test', model_id: 'test-model' },
  })
  const result = await policy.runOnce()
  assert.equal(result.ok, true)
  assert.equal(result.encrypted, true)
  const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'))
  assert.equal(manifest.model_provider, 'local-test')
  assert.equal(manifest.model_id, 'test-model')
  assert.equal(manifest.policy, POLICY_ID)
  const verified = verifyLifePackage(result.backupPath, {
    encryptionKey: loaded.encryptionKey,
    signingKey: loaded.signingKey,
    now: clock.value,
    expectedSubjectId: 'default',
  })
  assert.equal(verified.ok, true)

  // getKeys is consulted on every run, so key rotation is picked up without restart
  const rotatedPath = join(dir, 'rotated.key')
  const rotatedRaw = randomBytes(32)
  writeFileSync(rotatedPath, rotatedRaw, { mode: 0o600 })
  chmodSync(rotatedPath, 0o600)
  let currentKeyPath = keyPath
  const rotating = new BackupPolicy({
    backupDir: join(dir, 'backups-rotating'),
    getKeys: () => loadBackupKeys(currentKeyPath),
    snapshot: (tmpPath) => writeFileSync(tmpPath, 'rotation-snapshot'),
    clock: clock.now,
  })
  const before = await rotating.runOnce()
  assert.equal(before.ok, true)
  currentKeyPath = rotatedPath
  clock.advance(1000)
  const after = await rotating.runOnce()
  assert.equal(after.ok, true)
  const rotatedKeys = loadBackupKeys(rotatedPath)
  const verifiedAfter = verifyLifePackage(after.backupPath, {
    encryptionKey: rotatedKeys.encryptionKey,
    signingKey: rotatedKeys.signingKey,
    now: clock.value,
    expectedSubjectId: 'default',
  })
  assert.equal(verifiedAfter.ok, true)
  assert.throws(
    () => verifyLifePackage(after.backupPath, {
      encryptionKey: loaded.encryptionKey,
      signingKey: loaded.signingKey,
      now: clock.value,
    }),
    (error) => error?.code === 'MANIFEST_SIGNATURE_INVALID',
  )
})

test('createBackupPolicy factory returns a runnable policy', async (t) => {
  const dir = tempDir(t)
  const clock = makeClock()
  const policy = createBackupPolicy({
    backupDir: join(dir, 'backups'),
    encryptionKey: randomBytes(32),
    signingKey: randomBytes(32),
    snapshot: (tmpPath) => writeFileSync(tmpPath, 'factory-snapshot'),
    clock: clock.now,
  })
  assert.ok(policy instanceof BackupPolicy)
  const result = await policy.runOnce()
  assert.equal(result.ok, true)
  assert.equal(result.encrypted, true)
})
