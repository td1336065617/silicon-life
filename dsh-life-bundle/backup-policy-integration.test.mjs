import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { loadBackupKeys, verifyBackupFile } from '../life-core/backup-policy.mjs'
import {
  BACKUP_POLICY_STATE_FILE,
  apply,
  createCaptureBackupPolicy,
  readBackupLedgerSeq,
} from './capture.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value
    try {
      value = check()
    } catch {
      value = false
    }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(intervalMs)
  }
}

function prepareRoot(t, { key = true, ledgerSeq = '3' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-backup-policy-integration-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (key) {
    mkdirSync(join(dir, 'keys'), { recursive: true, mode: 0o700 })
    const keyPath = join(dir, 'keys', 'backup.key')
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 })
    chmodSync(keyPath, 0o600)
  }
  if (ledgerSeq !== null) writeFileSync(join(dir, 'ledger.hwm'), String(ledgerSeq))
  return dir
}

function listPackages(root) {
  const dir = join(root, 'backups')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.startsWith('life-package-') && name.endsWith('.life'))
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const commands = []
  const provided = {}
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => {
        const index = this.exclusions.indexOf(fn)
        if (index >= 0) this.exclusions.splice(index, 1)
      }
    },
  }
  const ctx = {
    listeners,
    effects,
    commands: { register(definition) { commands.push(definition); return () => {} } },
    llm: { stream: async function* () {} },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    provide(name, value) {
      provided[name] = value
    },
    get(name) {
      if (name === 'sessionLogDeepSeek') return sessionLog
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
    agents: { get: () => undefined },
    sessionPersistence: {},
    logger: { warn() {} },
  }
  return { ctx, listeners, effects, commands, provided, sessionLog }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try {
      await dispose()
    } catch {}
  }
}

function authorizeActive(store, subjectId) {
  const lifecycle = store.getLifecycle(subjectId)
  const scope = { action: 'active' }
  const targets = [subjectId]
  const auth = store.createOwnerAuthorization({
    subjectId,
    action: 'active',
    grantedBy: 'owner',
    decisionCode: 'owner_request',
    expiresAt: Date.now() + 60_000,
    grantorSessionRef: 'session:test',
    grantorEpoch: lifecycle.epoch,
    scope,
    targets,
  })
  return store.transitionLifecycle(subjectId, 'active', {
    by: 'owner',
    authorizationRef: auth.authorizationId,
    reason: 'test-resume',
    sessionRef: 'session:test',
    epoch: lifecycle.epoch,
    scope,
    targets,
  })
}

test('readBackupLedgerSeq prefers ledger.hwm, then governance hwm, then 0', (t) => {
  const root = prepareRoot(t, { key: false, ledgerSeq: null })
  assert.equal(readBackupLedgerSeq(root), 0)

  const governanceHwm = join(root, 'governance.db.hwm')
  writeFileSync(governanceHwm, JSON.stringify({ version: 1, seq: 4, head: '0'.repeat(64) }))
  assert.equal(readBackupLedgerSeq(root), 4)

  writeFileSync(join(root, 'ledger.hwm'), '2\n')
  assert.equal(readBackupLedgerSeq(root), 2, 'ledger.hwm wins over governance hwm')

  writeFileSync(join(root, 'ledger.hwm'), 'not-a-number')
  assert.equal(readBackupLedgerSeq(root), 4, 'invalid ledger.hwm falls back to governance hwm')

  rmSync(governanceHwm)
  assert.equal(
    readBackupLedgerSeq(root, { hwmPath: join(root, 'missing.hwm'), hwm: { seq: 9, head: '0'.repeat(64) } }),
    9,
    'in-memory governance hwm is the last fallback',
  )
})

test('createCaptureBackupPolicy snapshots via store.backupTo and refuses non-active lifecycle', async (t) => {
  const root = prepareRoot(t, { ledgerSeq: '3' })
  let snapshotCalls = 0
  const store = {
    lifecycle: { state: 'paused' },
    getLifecycle() {
      return this.lifecycle
    },
    backupTo(destination) {
      snapshotCalls += 1
      writeFileSync(destination, Buffer.from('capture-snapshot-payload'))
      return { destination, hash: 'test' }
    },
  }
  const policy = createCaptureBackupPolicy({ store, root, subjectId: 'default', options: { intervalMs: 60_000 } })
  assert.equal(policy.backupDir, join(root, 'backups'))
  assert.equal(policy.config.stateStore.path, join(root, 'backups', BACKUP_POLICY_STATE_FILE))

  const refused = await policy.runOnce({ trigger: 'test' })
  assert.equal(refused.ok, false)
  assert.equal(refused.errorCode, 'LIFECYCLE_NOT_ACTIVE')
  assert.equal(snapshotCalls, 0, 'no snapshot may be taken while paused')

  store.lifecycle = { state: 'active' }
  const ok = await policy.runOnce({ trigger: 'test' })
  assert.equal(ok.ok, true)
  assert.equal(snapshotCalls, 1)
  assert.ok(ok.backupPath.startsWith(join(root, 'backups')))
  assert.ok(ok.backupPath.endsWith('.life'))

  const keys = loadBackupKeys(join(root, 'keys', 'backup.key'))
  const verified = verifyBackupFile(ok.backupPath, {
    encryptionKey: keys.encryptionKey,
    signingKey: keys.signingKey,
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.manifest.subject_id, 'default')
  assert.equal(verified.manifest.reason, 'periodic')
  assert.equal(verified.manifest.tombstone_checkpoint.ledger_seq, 3)

  const statePath = join(root, 'backups', BACKUP_POLICY_STATE_FILE)
  assert.ok(existsSync(statePath))
  assert.equal(statSync(statePath).mode & 0o077, 0, 'policy state must not be group/world accessible')
})

test('capture.apply catches up on startup and stops/resumes the backup scheduler with lifecycle', async (t) => {
  const root = prepareRoot(t, { ledgerSeq: '5' })
  const logPath = join(root, 'events.ndjson')
  const statePath = join(root, 'backups', BACKUP_POLICY_STATE_FILE)
  const { ctx, effects, provided } = fakeHostCtx()
  try {
    apply(ctx, {
      root,
      subjectId: 'default',
      logPath,
      backupPolicyIntervalMs: 1000,
      backupLifecyclePollMs: 100,
    })
    const store = await waitFor(() => provided.lifeStore, { label: 'lifeStore provide' })

    const state0 = await waitFor(() => {
      if (!existsSync(statePath)) return null
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      return parsed.lastSuccessAt ? parsed : null
    }, { label: 'startup catch-up backup' })
    assert.equal(state0.lastErrorCode, null)
    assert.equal(state0.consecutiveFailures, 0)
    assert.ok(listPackages(root).length >= 1)

    const startupLog = readLog(logPath).find((entry) => entry.kind === 'capture/backup-policy-start')
    assert.ok(startupLog, 'policy start must be logged')
    assert.equal(startupLog.reason, 'startup')
    assert.equal(startupLog.intervalMs, 1000)

    // paused stops the timer: no package may appear while paused.
    store.transitionLifecycle('default', 'paused', { by: 'owner' })
    await waitFor(
      () => readLog(logPath).some((entry) => entry.kind === 'capture/backup-policy-stop'),
      { label: 'policy stop log' },
    )
    await sleep(250)
    const frozen = listPackages(root).length
    await sleep(1400)
    assert.equal(listPackages(root).length, frozen, 'no scheduled backup may run while lifecycle is paused')

    // returning to active restarts scheduling and catches up (interval elapsed).
    authorizeActive(store, 'default')
    await waitFor(() => listPackages(root).length > frozen, { label: 'backup resumes after lifecycle active' })
    const startLogs = readLog(logPath).filter((entry) => entry.kind === 'capture/backup-policy-start')
    assert.ok(startLogs.length >= 2, 'resume must call policy.start() again')
    assert.ok(startLogs.some((entry) => entry.reason === 'poll'))
  } finally {
    await disposeAll(effects)
  }

  await sleep(250)
  const afterDispose = listPackages(root).length
  await sleep(1300)
  assert.equal(listPackages(root).length, afterDispose, 'disposing capture must stop the backup timer')
})

test('a paused lifecycle at startup does not start the backup scheduler until active', async (t) => {
  const root = prepareRoot(t, { ledgerSeq: '2' })
  const dbPath = join(root, 'life.db')
  const logPath = join(root, 'events.ndjson')
  const statePath = join(root, 'backups', BACKUP_POLICY_STATE_FILE)
  const seed = new LifeStore(dbPath)
  try {
    seed.addSubject('default', 'test')
    seed.ensureLifecycle('default')
    seed.transitionLifecycle('default', 'paused', { by: 'owner' })
  } finally {
    seed.close()
  }

  const { ctx, effects, provided } = fakeHostCtx()
  try {
    apply(ctx, {
      root,
      subjectId: 'default',
      logPath,
      backupPolicyIntervalMs: 60_000,
      backupLifecyclePollMs: 100,
    })
    const store = await waitFor(() => provided.lifeStore, { label: 'lifeStore provide' })
    await sleep(350)
    assert.equal(existsSync(statePath), false, 'no policy state before the subject becomes active')
    assert.equal(listPackages(root).length, 0)
    assert.equal(readLog(logPath).some((entry) => entry.kind === 'capture/backup-policy-start'), false)

    authorizeActive(store, 'default')
    await waitFor(
      () => existsSync(statePath) && JSON.parse(readFileSync(statePath, 'utf8')).lastSuccessAt,
      { label: 'catch-up after restoring active' },
    )
    assert.equal(listPackages(root).length, 1)
    const startLog = readLog(logPath).find((entry) => entry.kind === 'capture/backup-policy-start')
    assert.equal(startLog.reason, 'poll')
  } finally {
    await disposeAll(effects)
  }
})

test('missing backup key only warns: capture keeps working and the failure is recorded', async (t) => {
  const root = prepareRoot(t, { key: false, ledgerSeq: '1' })
  const logPath = join(root, 'events.ndjson')
  const statePath = join(root, 'backups', BACKUP_POLICY_STATE_FILE)
  const { ctx, effects, commands } = fakeHostCtx()
  try {
    assert.doesNotThrow(() => apply(ctx, {
      root,
      subjectId: 'default',
      logPath,
      backupPolicyIntervalMs: 60_000,
      backupLifecyclePollMs: 100,
    }))
    const state = await waitFor(() => {
      if (!existsSync(statePath)) return null
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      return parsed.lastFailureAt ? parsed : null
    }, { label: 'backup failure state' })
    assert.equal(state.lastErrorCode, 'KEY_MISSING')
    assert.ok(state.consecutiveFailures >= 1)
    assert.equal(listPackages(root).length, 0)

    const failure = await waitFor(
      () => readLog(logPath).find((entry) => entry.kind === 'capture/backup-policy-error' && entry.code === 'KEY_MISSING'),
      { label: 'failure warning log' },
    )
    assert.equal(failure.phase, 'startup')

    // Capture still works: its command surface is registered and answers.
    const status = commands.find((command) => command.name === 'life-status')
    assert.ok(status)
    assert.equal(status.handler().kind, 'success')
  } finally {
    await disposeAll(effects)
  }
})
