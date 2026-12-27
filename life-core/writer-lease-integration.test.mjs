/**
 * FR-02 / task-57: WriterLease wired into the cross-process write entry points.
 *
 * Covers:
 *  - UI WriteGate writes: fenced by the DB lease/epoch, blocked while another
 *    writer holds the lease (reads stay available), released after each write,
 *    and an expired lease is taken over while the stale writer's commit is
 *    rejected with OLD_EPOCH.
 *  - Lease expiry/release semantics at the commit boundary (LEASE_EXPIRED,
 *    NOT_HELD after release).
 *  - capture: turn writes need the lease; a held lease degrades the write and
 *    logs it without breaking pre-step/reads; release lets the next turn commit
 *    under a new epoch.
 *  - CLI delete/restore-package: refused while another writer holds the lease,
 *    succeeded after release; restore sidecar lease is cleaned up.
 *
 * All fixtures are temp dirs; the real life.db is never touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import { HwmAnchorStore, buildLedgerChain, createLifePackage } from './backup-hwm.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { WriterLease } from './writer-lease.mjs'
import { createLifeUiServer } from './ui.mjs'
import { apply as applyCapture } from '../dsh-life-bundle/capture.js'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const UI_TOKEN = 'writer-lease-integration-token-2026'
const SUBJECT = 'default'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, { timeoutMs = 4000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value
    try { value = check() } catch { value = false }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(intervalMs)
  }
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runCli(args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...extraEnv },
  })
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/* -------------------------------------------------------------------------- */
/* UI: WriteGate under the cross-process lease                                 */
/* -------------------------------------------------------------------------- */

async function bootUi(t, { dbPath, store, writerLeaseWaitMs = 150, writerLeaseTtlMs = 5000 } = {}) {
  const server = createLifeUiServer({
    store,
    dbPath,
    backupDir: join(dirname(dbPath), 'backups'),
    token: UI_TOKEN,
    writerLeaseWaitMs,
    writerLeaseTtlMs,
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, payload) => {
    const res = await fetch(`${base}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-life-ui-token': UI_TOKEN, origin: base },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
    return { status: res.status, body: await res.json() }
  }
  return { call, base }
}

async function bootUiWithStore(t, options = {}) {
  const dir = tempDir(t, 'wl-ui')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  t.after(() => { try { store.close() } catch {} })
  store.addSubject(SUBJECT, 'test-default')
  store.ensureLifecycle(SUBJECT)
  const { call } = await bootUi(t, { dbPath, store, ...options })
  return { dir, dbPath, store, call }
}

test('UI: a held lease blocks writes (409 WRITER_LEASE_BUSY) but not reads; release lets the write commit and release the lease', async (t) => {
  const { dbPath, store, call } = await bootUiWithStore(t)

  const external = new WriterLease(dbPath, { holder: 'external-writer' })
  t.after(() => external.close())
  const acquired = await external.acquire({ ttlMs: 5000 })
  assert.equal(acquired.epoch, 1)

  const blocked = await call('/api/sandbox/add', { kind: 'note', content: 'blocked' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.ok, false)
  assert.equal(blocked.body.code, 'WRITER_LEASE_BUSY')
  assert.equal(blocked.body.details.leaseCode, 'LEASE_HELD')
  assert.equal(store.listSandboxItems(SUBJECT).length, 0, 'a rejected write must not mutate the store')

  // Reads never take the lease.
  const status = await call('/api/status')
  assert.equal(status.status, 200)
  const memories = await call('/api/memories')
  assert.equal(memories.status, 200)
  assert.equal((await call('/api/lifecycle')).status, 200)

  external.release()

  const written = await call('/api/sandbox/add', { kind: 'note', content: 'leased' })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  assert.equal(written.body.ok, true)
  assert.ok(written.body.writerLease, 'response must name the lease epoch that committed')
  assert.ok(written.body.writerLease.epoch > acquired.epoch)
  assert.equal(store.listSandboxItems(SUBJECT).length, 1)

  // The mutation committed inside lease.commit (writer_commits row) and the
  // lease was released afterwards so the next writer can acquire immediately.
  const row = store.db.prepare('SELECT epoch, lease_id, holder, commit_seq FROM writer_lease WHERE slot = 1').get()
  assert.equal(row.lease_id, '')
  assert.equal(Number(row.epoch), written.body.writerLease.epoch)
  assert.ok(Number(row.commit_seq) >= 1)
  const commit = store.db.prepare('SELECT epoch, lease_id FROM writer_commits WHERE commit_key = ?')
    .get(written.body.writerLease.commitKey)
  assert.ok(commit, 'the fenced UI write must leave a writer_commits record')
  assert.equal(Number(commit.epoch), written.body.writerLease.epoch)

  // A second writer can acquire right away (release semantics) with a new epoch.
  const next = new WriterLease(dbPath, { holder: 'next-writer' })
  t.after(() => next.close())
  const nextLease = await next.acquire({ ttlMs: 5000 })
  assert.equal(nextLease.epoch, written.body.writerLease.epoch + 1)
  next.release()
})

test('UI: an expired lease is taken over; the stale writer is rejected with OLD_EPOCH and lands nothing', async (t) => {
  const { dbPath, store, call } = await bootUiWithStore(t, { writerLeaseWaitMs: 1500 })

  const stale = new WriterLease(dbPath, { holder: 'stale-writer' })
  t.after(() => stale.close())
  const acquired = await stale.acquire({ ttlMs: 120 })
  assert.equal(acquired.epoch, 1)
  await sleep(220) // lease expires without renewal

  // The UI write waits for the expired lease, takes over with a new epoch and commits.
  const written = await call('/api/sandbox/add', { kind: 'note', content: 'after-expiry' })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  assert.ok(written.body.writerLease.epoch > acquired.epoch)
  assert.equal(store.listSandboxItems(SUBJECT).length, 1)

  // While a newer writer holds the lease, the old writer's commit must be
  // rejected as OLD_EPOCH before running fn.
  const newer = new WriterLease(dbPath, { holder: 'newer-writer' })
  t.after(() => newer.close())
  const newerLease = await newer.acquire({ ttlMs: 5000 })
  assert.ok(newerLease.epoch > written.body.writerLease.epoch)

  let ran = false
  assert.throws(
    () => stale.commit('stale-commit-key', () => { ran = true }),
    (error) => error.code === 'OLD_EPOCH',
  )
  assert.equal(ran, false, 'a stale-epoch commit must not execute its mutation')
  assert.equal(store.db.prepare('SELECT 1 AS x FROM writer_commits WHERE commit_key = ?').get('stale-commit-key'), undefined)
  assert.throws(() => stale.assertHeld(), (error) => error.code === 'OLD_EPOCH')
  newer.release()
})

/* -------------------------------------------------------------------------- */
/* Lease expiry / release semantics at the commit boundary                     */
/* -------------------------------------------------------------------------- */

test('writer lease: commit refuses an expired lease (LEASE_EXPIRED) and a released writer (NOT_HELD)', async (t) => {
  const dir = tempDir(t, 'wl-semantics')
  const dbPath = join(dir, 'life.db')
  const seed = new LifeStore(dbPath)
  seed.close()

  const a = new WriterLease(dbPath, { holder: 'writer-a' })
  t.after(() => a.close())
  const leaseA = await a.acquire({ ttlMs: 100 })
  assert.equal(leaseA.epoch, 1)
  await sleep(180) // expired, nobody took over yet

  let ran = false
  assert.throws(
    () => a.commit('expired-key', () => { ran = true }),
    (error) => error.code === 'LEASE_EXPIRED',
  )
  assert.equal(ran, false)
  assert.equal(a.db.prepare('SELECT 1 AS x FROM writer_commits WHERE commit_key = ?').get('expired-key'), undefined)

  // Release is local + conditional: the next writer takes over with epoch+1,
  // and the released instance can never commit again.
  a.release()
  const b = new WriterLease(dbPath, { holder: 'writer-b' })
  t.after(() => b.close())
  const leaseB = await b.acquire({ ttlMs: 5000 })
  assert.equal(leaseB.epoch, 2)
  assert.throws(
    () => a.commit('after-release-key', () => { ran = true }),
    (error) => error.code === 'NOT_HELD',
  )
  assert.equal(ran, false)
  b.release()
})

/* -------------------------------------------------------------------------- */
/* capture: turn writes + failure degradation                                  */
/* -------------------------------------------------------------------------- */

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const commands = []
  const sessionLog = { exclusions: [], registerExclusion(fn) { this.exclusions.push(fn); return () => {} } }
  const ctx = {
    listeners,
    effects,
    commands: { register(definition) { commands.push(definition); return () => {} } },
    llm: { stream: async function* () {} },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    provide() {},
    get(name) {
      if (name === 'sessionLogDeepSeek') return sessionLog
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
    agents: { get: () => undefined },
    sessionPersistence: {},
    logger: { warn() {} },
  }
  return { ctx, listeners, effects }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

function emitTurn(listeners, sessionId, turn, userText, assistantText = 'ok') {
  const emit = (event) => {
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
  }
  const ts = Date.now()
  emit({ type: 'turn/start', seq: 1, ts, data: { turn } })
  emit({
    type: 'user/message', seq: 2, ts,
    data: { turn, content: [{ type: 'text', text: userText }] },
  })
  emit({
    type: 'assistant/message', seq: 3, ts,
    data: { turn, message: { content: [{ type: 'text', text: assistantText }] } },
  })
  emit({ type: 'turn/end', seq: 4, ts, data: { turn } })
}

test('capture: a held lease degrades turn writes without breaking pre-step; release lets the next turn commit under a new epoch', async (t) => {
  const dir = tempDir(t, 'wl-capture')
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  const { ctx, listeners, effects } = fakeHostCtx()
  try {
    applyCapture(ctx, {
      root: dir,
      subjectId: SUBJECT,
      logPath,
      writerLeaseWaitMs: 100,
      writerLeaseTtlMs: 5000,
      writerLeasePreStepWaitMs: 0,
    })
    const preStep = listeners.get('agent/pre-step')?.[0]
    assert.equal(typeof preStep, 'function')

    // First pre-step waits for the leased bootstrap writes and injects.
    const first = await preStep({ agent: { session: { id: 'sess-1' } }, turn: 1 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(first.kind, 'enter')
    assert.ok((first.messages ?? []).some((m) => m.content?.[0]?.text?.includes('<life-first-day>')))

    // Another process holds the writer lease.
    const holder = new WriterLease(dbPath, { holder: 'external-writer' })
    t.after(() => holder.close())
    const acquired = await holder.acquire({ ttlMs: 5000 })

    // Turn 1: the turn-unit write cannot get the lease → degraded, no episodes.
    emitTurn(listeners, 'sess-1', 1, 'turn one must not land')
    await sleep(350)
    let probe = new LifeStore(dbPath)
    try {
      assert.equal(probe.count('episodes'), 0, 'no episode may be written without the lease')
    } finally { probe.close() }
    let logs = readLog(logPath)
    assert.ok(logs.some((e) => e.kind === 'capture/writer-lease-unavailable' && e.label === 'capture.turn.units'))
    assert.ok(logs.some((e) => e.kind === 'capture/turn-units-skipped'))

    // Pre-step still returns its decision while the lease is held (reads are
    // never gated; optional writes are skipped and logged).
    const during = await preStep({ agent: { session: { id: 'sess-1' } }, turn: 2 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(during.kind, 'enter')
    logs = readLog(logPath)
    assert.ok(logs.some((e) => e.kind === 'capture/writer-lease-unavailable' && e.label === 'capture.wake-run'))

    holder.release()

    // Turn 2 lands under a new lease epoch and leaves a fenced commit record.
    emitTurn(listeners, 'sess-1', 2, 'turn two lands')
    const commit = await waitFor(() => {
      const s = new LifeStore(dbPath)
      try {
        if (s.count('episodes') < 2) return null
        return s.db.prepare("SELECT epoch, lease_id FROM writer_commits WHERE commit_key LIKE 'capture:turn:sess-1:2:%'").get() ?? null
      } finally { s.close() }
    }, { label: 'turn 2 fenced commit' })
    assert.ok(Number(commit.epoch) > acquired.epoch, 'the turn must commit under a newer lease epoch')

    // The turn write releases the lease when it finishes (a background encode
    // job may briefly re-acquire, so poll until it settles).
    await waitFor(() => {
      const s = new LifeStore(dbPath)
      try {
        const row = s.db.prepare('SELECT lease_id FROM writer_lease WHERE slot = 1').get()
        return row && row.lease_id === ''
      } finally { s.close() }
    }, { label: 'lease released after capture writes' })
  } finally {
    await disposeAll(effects)
  }
})

/* -------------------------------------------------------------------------- */
/* CLI: delete / restore-package fenced by the writer lease                    */
/* -------------------------------------------------------------------------- */

function writeDeleteFixture(t) {
  const dir = tempDir(t, 'wl-cli-delete')
  const dbPath = join(dir, 'life.db')
  const backupPath = join(dir, 'life-backup.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  store.addSource({ id: 'src-1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  store.appendEpisode({ id: 'ep-1', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'delete me orchid', sourceId: 'src-1' })
  store.backupTo(backupPath)
  store.close()
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const ledger = new Ledger(ledgerPath, hwmPath)
  ledger.close()
  const governance = new GovernanceLedger(join(dir, 'governance.db'))
  governance.createOwnerAuthorization({
    authorizationId: 'auth-wl-delete',
    subjectId: SUBJECT, action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:wl', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: [],
  })
  governance.close()
  return { dir, dbPath, backupPath, ledgerPath, hwmPath }
}

test('CLI delete: refused while another writer holds the lease (files intact), succeeds after release', async (t) => {
  const f = writeDeleteFixture(t)
  const holder = new WriterLease(f.dbPath, { holder: 'external-writer' })
  t.after(() => holder.close())
  const acquired = await holder.acquire({ ttlMs: 5000 })

  const deleteArgs = [
    'delete', f.dbPath, f.ledgerPath, f.hwmPath, f.backupPath,
    '--authorization-ref', 'auth-wl-delete', '--session', 'session:wl', '--epoch', '1',
  ]
  const blocked = runCli(deleteArgs, { LIFE_CLI_LEASE_WAIT_MS: '150' })
  assert.equal(blocked.code, 1, blocked.stderr)
  assert.match(blocked.stderr, /WRITER_LEASE_BUSY/)
  assert.equal(existsSync(f.dbPath), true, 'refused delete must not touch the database')
  assert.equal(existsSync(f.backupPath), true, 'refused delete must not touch backup copies')

  holder.release()
  const ok = runCli(deleteArgs, { LIFE_CLI_LEASE_WAIT_MS: '150' })
  assert.equal(ok.code, 0, ok.stderr)
  const receipt = JSON.parse(ok.stdout)
  assert.equal(receipt.ok, true)
  assert.equal(existsSync(f.dbPath), false)
  assert.equal(existsSync(f.backupPath), false)

  // The lease row is gone with the database; no orphan WAL/SHM from the lease
  // connection survives the delete.
  assert.equal(existsSync(`${f.dbPath}-wal`), false)
  assert.equal(existsSync(`${f.dbPath}-shm`), false)

  const after = new WriterLease(f.dbPath, { holder: 'next-writer' })
  t.after(() => after.close())
  const next = await after.acquire({ ttlMs: 5000 })
  assert.ok(next.epoch >= acquired.epoch)
  after.release()
})

function buildRestoreFixture(t) {
  const dir = tempDir(t, 'wl-cli-restore')
  const key = randomBytes(32)
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, key)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const now = Date.now()
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.createGenesis({ subjectId: SUBJECT, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.createIdentityContract({ subjectId: SUBJECT })
  store.ensureLifecycle(SUBJECT)
  store.appendEpisode({ id: 'ep-keep', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'kept memory orchid', sourceId: 'src-keep', createdAt: now - 10_000 })
  store.backupTo(snapshotPath)
  store.close()

  // S2: live governance ledger holding the restore authorization.
  const governancePath = join(dir, 'governance.db')
  const gov = new GovernanceLedger(governancePath)
  gov.createOwnerAuthorization({
    authorizationId: 'auth-restore', subjectId: SUBJECT, action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: now + 3_600_000, grantorSessionRef: 'session:wl',
    grantorEpoch: 1, scope: { action: 'active' }, targets: [],
  })
  gov.close()

  const events = [
    {
      kind: 'owner_authorization', entry_id: 'auth-restore', subject_id: SUBJECT, action: 'active',
      granted_by: 'owner', decision_code: 'owner_request', granted_at: now - 60_000,
      expires_at: now + 3_600_000, grantor_epoch: 1, grantor_session_ref: 'session:wl',
      scope: { action: 'active' }, targets: [],
    },
  ]
  const entries = buildLedgerChain(events, { signingKey })
  const last = entries.at(-1)
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify(entries, null, 2))
  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({ seq: entries.length, headHash: last.record_hash, headSignature: last.signature })
  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotPath,
    destination: packagePath,
    encryptionKey: key,
    signingKey,
    manifest: { subject_id: SUBJECT, epoch: 1, lifecycle: { state: 'active', epoch: 1 }, created_at: now - 3_600_000, reason: 'wl-test' },
    ledgerSeq: entries.length,
    ledgerHeadHash: last.record_hash,
    now,
  })
  return {
    dir, keyPath, packagePath, entriesPath, anchorPath, targetPath: join(dir, 'restored.db'),
    livePath: dbPath, governancePath,
  }
}

test('CLI restore-package: sidecar lease blocks concurrent restores and is cleaned up after success', async (t) => {
  const f = buildRestoreFixture(t)
  const sidecar = `${f.targetPath}.writer-lease.db`
  const holder = new WriterLease(sidecar, { holder: 'other-restore' })
  t.after(() => holder.close())
  await holder.acquire({ ttlMs: 5000 })
  const args = [
    'restore-package', f.packagePath, f.targetPath,
    '--ledger', f.entriesPath, '--hwm', f.anchorPath,
    '--authorization', 'auth-restore', '--key', f.keyPath, '--subject', SUBJECT,
    '--live', f.livePath, '--governance', f.governancePath,
    '--session', 'session:wl', '--epoch', '1', '--allow-untrusted-anchor',
  ]

  const blocked = runCli(args, { LIFE_CLI_LEASE_WAIT_MS: '150' })
  assert.equal(blocked.code, 1, blocked.stderr)
  assert.match(blocked.stderr, /WRITER_LEASE_BUSY/)
  assert.equal(existsSync(f.targetPath), false, 'refused restore must not create the target')
  assert.equal(existsSync(sidecar), true, 'a refused restore must not delete the holder sidecar lease DB')

  holder.release()
  holder.close()
  const ok = runCli(args, { LIFE_CLI_LEASE_WAIT_MS: '150' })
  assert.equal(ok.code, 0, ok.stderr)
  const result = JSON.parse(ok.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.epoch.restored, 2)
  assert.equal(existsSync(f.targetPath), true)
  assert.equal(existsSync(sidecar), false, 'the restore sidecar lease DB must be removed after success')
  assert.equal(existsSync(`${sidecar}-wal`), false)
  assert.equal(existsSync(`${sidecar}-shm`), false)
})
