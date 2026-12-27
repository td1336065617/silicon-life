/**
 * P4 close-out (second audit round) regression tests.
 *
 * Covers:
 *   A. /api/delete-inventory + CLI delete require a C-08 owner authorization
 *      bound to session/epoch; scope/targets/idempotencyKey are passed through
 *      and validated; idempotent replay never deletes twice; the tombstone and
 *      receipt carry the authorization; refusals leave every file untouched.
 *   B. /api/restore-package + restoreLifePackage require sessionRef/epoch and
 *      bind the authorization's grantor_session_ref/grantor_epoch to the
 *      caller; wrong session/epoch/targets, expired and revoked are refused;
 *      a successful restore bumps epoch to caller+1 and the old authorization
 *      cannot be replayed under the new epoch.
 *   C. HWM "file" guarantee is not an anti-rollback guarantee: restore is
 *      refused by default (RESTORE_ANCHOR_UNTRUSTED) and only proceeds with an
 *      explicit manual-audit acknowledgement, which is recorded in the
 *      result; a trusted guarantee still restores without the acknowledgement.
 *   D. /api/backup writes an encrypted, signed LifePackage (.life), never a
 *      plaintext .db; the maintenance page has no plaintext backup button.
 *   E. Legacy governance startup check: an active legacy authorization row
 *      without ledger coverage refuses UI/capture startup; a row covered by a
 *      newer ledger revocation starts with a warning.
 *
 * Every fixture lives under a fresh mkdtemp directory: the real ~/.dsh/life
 * database, guard state, logs and backups are never touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import {
  HwmAnchorStore, buildLedgerChain, createLifePackage, verifyLifePackage,
} from './backup-hwm.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { RestorePackageError, restoreLifePackage } from './restore-package.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import { createLifeUiServer } from './ui.mjs'
import { apply as captureApply } from '../dsh-life-bundle/capture.js'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const UI_TOKEN = 'p4-close-test-token-2026'
const HOUR = 3_600_000
const SUBJECT = 'default'

function tempDir(t, prefix = 'p4-close') {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function assertCode(error, code) {
  assert.ok(error instanceof RestorePackageError, `expected RestorePackageError, got ${error?.name}: ${error?.message}`)
  assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`)
  return true
}

function baseAuthEvent(overrides = {}) {
  const now = Date.now()
  return {
    kind: 'owner_authorization',
    entry_id: 'auth-restore-p4',
    subject_id: 's1',
    action: 'active',
    granted_by: 'owner',
    decision_code: 'owner_request',
    granted_at: now - 60_000,
    expires_at: now + HOUR,
    grantor_epoch: 1,
    grantor_session_ref: 'session:A',
    scope: { action: 'active' },
    targets: [],
    ...overrides,
  }
}

/** Build a real snapshot DB, hash-chained ledger export, HWM anchor and .life package. */
function buildRestoreFixture(t, {
  subject = 's1',
  events = null,
  anchorGuarantee = 'file',
} = {}) {
  const dir = tempDir(t, 'p4-restore')
  const now = Date.now()
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')
  const key = randomBytes(32)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, key)

  const store = new LifeStore(dbPath)
  store.addSubject(subject, 'test')
  store.createGenesis({ subjectId: subject, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.createIdentityContract({ subjectId: subject })
  store.ensureLifecycle(subject)
  store.appendEpisode({
    id: 'ep-keep', subjectId: subject, kind: 'message', role: 'user',
    content: 'kept memory about orchid', sourceId: 'src-keep', createdAt: now - 10_000,
  })
  store.appendEpisode({
    id: 'ep-del', subjectId: subject, kind: 'message', role: 'user',
    content: 'deleted memory zebra', sourceId: 'src-del', createdAt: now - 9_000,
  })
  store.backupTo(snapshotPath)
  store.close()

  const ledgerEvents = events ?? [
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'episode', recorded_at: now - 5000 },
    baseAuthEvent({ subject_id: subject }),
  ]
  const entries = buildLedgerChain(ledgerEvents, { signingKey })
  const last = entries.at(-1)
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify(entries, null, 2))

  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: anchorGuarantee })
  anchorStore.initialize()
  anchorStore.write({ seq: entries.length, headHash: last.record_hash, headSignature: last.signature })

  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotPath,
    destination: packagePath,
    encryptionKey: key,
    signingKey,
    manifest: {
      subject_id: subject,
      epoch: 1,
      lifecycle: { state: 'active', epoch: 1 },
      created_at: now - HOUR,
      reason: 'p4-close-fixture',
    },
    ledgerSeq: entries.length,
    ledgerHeadHash: last.record_hash,
    now,
  })

  return {
    dir, dbPath, keyPath, encryptionKey: key, signingKey, packagePath, entriesPath, anchorPath, anchorStore, entries,
    targetPath: join(dir, 'restored.db'),
  }
}

function restoreOptions(f, overrides = {}) {
  return {
    packagePath: f.packagePath,
    targetPath: f.targetPath,
    encryptionKey: f.encryptionKey,
    signingKey: f.signingKey,
    entries: f.entries,
    anchorStore: f.anchorStore,
    anchorGuarantee: 'file',
    allowUntrustedAnchor: true,
    authorizationRef: 'auth-restore-p4',
    sessionRef: 'session:A',
    epoch: 1,
    // Library-level mechanics test (no live governance ledger); UI/CLI never
    // pass this internal flag.
    allowUnauthenticated: true,
    now: Date.now(),
    ...overrides,
  }
}

async function bootUi(t, options = {}) {
  const store = options.store ?? new LifeStore(':memory:')
  if (!options.store) {
    store.addSubject(SUBJECT, 'test')
    store.ensureLifecycle(SUBJECT)
  }
  const server = createLifeUiServer({
    store,
    dbPath: options.dbPath ?? ':memory:',
    backupDir: options.backupDir ?? join(tempDir(t, 'p4-ui-backup'), 'backups'),
    token: UI_TOKEN,
    keyPath: options.keyPath ?? null,
    ledgerPath: options.ledgerPath ?? null,
    hwmPath: options.hwmPath ?? null,
    governanceDbPath: options.governanceDbPath ?? null,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, payload = undefined) => {
    const headers = { origin: base, 'x-life-ui-token': UI_TOKEN }
    const init = { method: payload === undefined ? 'GET' : 'POST', headers }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(payload)
    }
    const res = await fetch(`${base}${path}`, init)
    const text = await res.text()
    let body = text
    try { body = JSON.parse(text) } catch {}
    return { status: res.status, body, text, headers: res.headers }
  }
  return { store, server, base, call }
}

/* -------------------------------------------------------------------------- */
/* A. delete-inventory + CLI delete require C-08 authorization                */
/* -------------------------------------------------------------------------- */

test('A: /api/delete-inventory requires C-08 authorization and refuses before touching files', async (t) => {
  const dir = tempDir(t, 'p4-delete')
  const dataDir = join(dir, 'data')
  const backups = join(dir, 'backups')
  const ledgerDir = join(dir, 'ledger')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(backups, { recursive: true })
  mkdirSync(ledgerDir, { recursive: true })
  const dbPath = join(dataDir, 'life.db')
  const backupCopy = join(backups, 'life-1.db')
  writeFileSync(backupCopy, 'backup-copy')
  const store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')
  store.ensureLifecycle('s1')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'secret memory' })
  store.close()
  const ledgerPath = join(ledgerDir, 'ledger.db')
  const hwmPath = join(ledgerDir, 'ledger.hwm')

  const { store: uiStore, call } = await bootUi(t, {
    ledgerPath,
    hwmPath,
    backupDir: backups,
    governanceDbPath: join(dir, 'governance.db'),
  })
  const auth = uiStore.createOwnerAuthorization({
    authorizationId: 'auth-del-p4',
    subjectId: 's1',
    action: 'deleted',
    grantedBy: 'owner',
    decisionCode: 'owner_exit',
    expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:del',
    grantorEpoch: 1,
    scope: { action: 'deleted', note: 'p4' },
    targets: ['target-a'],
    idempotencyKey: 'idem-del-1',
  }).authorizationId
  assert.equal(auth, 'auth-del-p4')
  const base = {
    confirm: 'DELETE',
    db: dbPath,
    ledger: ledgerPath,
    hwm: hwmPath,
    backupDirs: [backups],
    subjectId: 's1',
    authorizationRef: auth,
    sessionRef: 'session:del',
    epoch: 1,
    scope: { action: 'deleted' },
    targets: ['target-a'],
    idempotencyKey: 'idem-del-1',
  }
  const assertNothingTouched = () => {
    assert.equal(existsSync(dbPath), true, 'target db must still exist')
    assert.equal(existsSync(backupCopy), true, 'backup must still exist')
    assert.equal(existsSync(ledgerPath), false, 'tombstone ledger must not be created')
    assert.equal(existsSync(hwmPath), false, 'tombstone hwm must not be created')
  }

  // Missing binding fields -> 400 before any file/store operation.
  for (const field of ['authorizationRef', 'sessionRef', 'epoch']) {
    const payload = { ...base }
    delete payload[field]
    const res = await call('/api/delete-inventory', payload)
    assert.equal(res.status, 400, `${field}: ${JSON.stringify(res.body)}`)
    assert.equal(res.body.code, 'DELETE_AUTHORIZATION_REQUIRED')
    assertNothingTouched()
  }
  // Wrong session / epoch / targets / idempotency -> 403 with stable code.
  for (const [override, code] of [
    [{ sessionRef: 'session:other' }, 'DELETE_AUTHORIZATION_SESSION_MISMATCH'],
    [{ epoch: 2 }, 'DELETE_AUTHORIZATION_EPOCH_MISMATCH'],
    [{ targets: ['target-b'] }, 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'],
    [{ idempotencyKey: 'idem-other' }, 'DELETE_AUTHORIZATION_IDEMPOTENCY_MISMATCH'],
    [{ authorizationRef: 'auth-unknown' }, 'DELETE_AUTHORIZATION_NOT_FOUND'],
  ]) {
    const res = await call('/api/delete-inventory', { ...base, ...override })
    assert.equal(res.status, 403, `${code}: ${JSON.stringify(res.body)}`)
    assert.equal(res.body.code, code)
    assertNothingTouched()
  }
  // Revoked authorization is refused too.
  uiStore.governance.revokeOwnerAuthorization(auth)
  {
    const res = await call('/api/delete-inventory', { ...base, idempotencyKey: undefined, targets: undefined })
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'DELETE_AUTHORIZATION_REVOKED')
    assertNothingTouched()
  }
  // Re-grant a fresh authorization bound to this execution context.
  const auth2 = uiStore.createOwnerAuthorization({
    authorizationId: 'auth-del-p4-2',
    subjectId: 's1', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + HOUR, grantorSessionRef: 'session:del', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: ['target-a'], idempotencyKey: 'idem-del-2',
  }).authorizationId
  const okPayload = {
    ...base, authorizationRef: auth2, idempotencyKey: 'idem-del-2', targets: ['target-a'],
  }
  const ok = await call('/api/delete-inventory', okPayload)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.status, 'complete')
  assert.equal(ok.body.authorizationRef, auth2)
  assert.equal(ok.body.authorization.ref, auth2)
  assert.equal(ok.body.authorization.sessionRef, 'session:del')
  assert.equal(ok.body.authorization.epoch, 1)
  assert.equal(ok.body.authorization.verified, true)
  assert.equal(existsSync(dbPath), false)
  assert.equal(existsSync(backupCopy), false)

  // Tombstone and receipt events carry the authorization binding + idempotency.
  const events = readLedgerEntries({ ledgerPath, hwmPath })
  const tombstone = events.find((event) => event.kind === 'tombstone')
  assert.ok(tombstone, 'tombstone must be written')
  assert.equal(tombstone.authority, 'owner')
  assert.equal(tombstone.authorization_ref, auth2)
  assert.equal(tombstone.authorization_session_ref, 'session:del')
  assert.equal(tombstone.authorization_epoch, 1)
  assert.equal(tombstone.idempotency_key, 'idem-del-2')
  const receiptEvent = events.find((event) => event.kind === 'delete_receipt')
  assert.equal(receiptEvent.authorization_ref, auth2)
  assert.equal(receiptEvent.idempotency_key, 'idem-del-2')
  const rowsBefore = events.length

  // Same idempotencyKey replay: explicit duplicate, no new ledger rows, no repeated delete.
  const replay = await call('/api/delete-inventory', okPayload)
  assert.equal(replay.status, 200, JSON.stringify(replay.body))
  assert.equal(replay.body.ok, true)
  assert.equal(replay.body.duplicate, true)
  assert.equal(replay.body.idempotentReplay, true)
  assert.equal(replay.body.status, 'duplicate')
  assert.ok(['tombstone', 'delete_receipt'].includes(replay.body.duplicateOf.kind))
  assert.equal(readLedgerEntries({ ledgerPath, hwmPath }).length, rowsBefore, 'replay must not append to the ledger')
})

test('A: CLI delete fails closed without explicit authorization/session/epoch and with an invalid authorization', (t) => {
  const dir = tempDir(t, 'p4-cli-delete')
  const dbPath = join(dir, 'life.db')
  writeFileSync(dbPath, 'sentinel')
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const ledger = new Ledger(ledgerPath, hwmPath)
  ledger.close()

  const missing = spawnSync(process.execPath, [CLI, 'delete', dbPath, ledgerPath, hwmPath], { encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /CLI_MISSING_ARGS/)
  for (const flag of ['--authorization-ref', '--session', '--epoch']) {
    assert.ok(missing.stderr.includes(flag), `error should name missing ${flag}`)
  }
  assert.equal(readFileSync(dbPath, 'utf8'), 'sentinel')
  assert.equal(readLedgerEntries({ ledgerPath, hwmPath }).length, 0)

  // Invalid authorization (no such ref) -> non-zero, files untouched.
  const gov = new GovernanceLedger(join(dir, 'governance.db'))
  gov.close()
  // S1: CLI delete now reads the live lifecycle first, so the target must be a
  // real life.db with a lifecycle row (a sentinel text file is refused).
  const realDbPath = join(dir, 'life-real.db')
  const realStore = new LifeStore(realDbPath)
  realStore.addSubject('default', 'test')
  realStore.ensureLifecycle('default')
  realStore.close()
  const invalid = spawnSync(process.execPath, [
    CLI, 'delete', realDbPath, ledgerPath, hwmPath,
    '--authorization-ref', 'auth-nope', '--session', 'session:cli', '--epoch', '1',
  ], { encoding: 'utf8' })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /DELETE_AUTHORIZATION_NOT_FOUND/)
  assert.equal(existsSync(realDbPath), true)
  assert.equal(readFileSync(dbPath, 'utf8'), 'sentinel')
  assert.equal(readLedgerEntries({ ledgerPath, hwmPath }).length, 0)
})

/* -------------------------------------------------------------------------- */
/* B. restore C-08 session/epoch binding                                      */
/* -------------------------------------------------------------------------- */

test('B: restore binds authorization to caller session/epoch and refuses replay after epoch bump', async (t) => {
  const events = [
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'episode', recorded_at: Date.now() - 5000 },
    baseAuthEvent({ targets: ['target-a'] }),
  ]
  const f = buildRestoreFixture(t, { events })
  const opts = (overrides = {}) => restoreOptions(f, {
    targets: ['target-a'],
    targetPath: join(f.dir, `restored-${Math.random().toString(36).slice(2)}.db`),
    ...overrides,
  })

  // Missing execution binding -> stable fail-closed codes, no target.
  await assert.rejects(restoreLifePackage(opts({ sessionRef: null })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_SESSION_REQUIRED'))
  await assert.rejects(restoreLifePackage(opts({ epoch: null })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_EPOCH_REQUIRED'))
  assert.equal(existsSync(f.targetPath), false)

  // Session B cannot use session A's authorization.
  await assert.rejects(restoreLifePackage(opts({ sessionRef: 'session:B' })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_SESSION_MISMATCH'))
  // Wrong epoch (0 or 2) cannot use an epoch-1 authorization.
  await assert.rejects(restoreLifePackage(opts({ epoch: 0 })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH'))
  await assert.rejects(restoreLifePackage(opts({ epoch: 2 })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH'))
  // Targets mismatch / missing targets for a target-bound authorization.
  await assert.rejects(restoreLifePackage(opts({ targets: ['target-b'] })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_TARGETS_MISMATCH'))
  await assert.rejects(restoreLifePackage(opts({ targets: null })), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_TARGETS_REQUIRED'))
  assert.equal(existsSync(f.targetPath), false, 'no refusal may create the target')

  // Correct session+epoch+targets -> restore succeeds, epoch becomes caller+1.
  const okTarget = join(f.dir, 'restored-ok.db')
  const ok = await restoreLifePackage(opts({ targetPath: okTarget }))
  assert.equal(ok.ok, true)
  assert.equal(ok.epoch.previous, 1)
  assert.equal(ok.epoch.caller, 1)
  assert.equal(ok.epoch.restored, 2)
  assert.equal(ok.authorization.sessionRef, 'session:A')
  assert.equal(ok.authorization.epoch, 1)
  assert.equal(ok.sessionRef, 'session:A')
  const restored = new LifeStore(okTarget)
  try {
    assert.equal(restored.getLifecycle('s1').epoch, 2)
  } finally {
    restored.close()
  }

  // The old authorization (granted for epoch 1) cannot be replayed under the
  // restored epoch 2, even for a fresh target.
  await assert.rejects(
    restoreLifePackage(opts({ targetPath: join(f.dir, 'restored-replay.db'), epoch: 2 })),
    (e) => assertCode(e, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH'),
  )
  assert.equal(existsSync(join(f.dir, 'restored-replay.db')), false)
})

test('B: expired and revoked restore authorizations are still refused', async (t) => {
  // Expired authorization.
  {
    const f = buildRestoreFixture(t, {
      events: [baseAuthEvent({ expires_at: Date.now() - 1 })],
    })
    await assert.rejects(restoreLifePackage(restoreOptions(f)), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_EXPIRED'))
    assert.equal(existsSync(f.targetPath), false)
  }
  // Revoked after grant.
  {
    const revokedEvents = [
      baseAuthEvent(),
      { kind: 'revocation', capability: 'owner_authorization', target_ref: 'auth-restore-p4', subject_id: 's1', recorded_at: Date.now() - 10 },
    ]
    const f = buildRestoreFixture(t, { events: revokedEvents })
    await assert.rejects(restoreLifePackage(restoreOptions(f)), (e) => assertCode(e, 'RESTORE_AUTHORIZATION_REVOKED'))
    assert.equal(existsSync(f.targetPath), false)
  }
})

test('B/C: /api/restore-package enforces session/epoch binding and manual anchor audit acknowledgement', async (t) => {
  const f = buildRestoreFixture(t, { events: [baseAuthEvent()] })
  // S2: the UI route binds restores to the live subject lifecycle, so the
  // live store must hold the subject at epoch 1.
  const liveStore = new LifeStore(':memory:')
  t.after(() => { try { liveStore.close() } catch {} })
  liveStore.addSubject('s1', 'test')
  liveStore.ensureLifecycle('s1')
  const { call, store: uiStore } = await bootUi(t, { store: liveStore })
  // The C-08 authorization must exist in the LIVE governance ledger (S2); the
  // request's entries are no longer an authorization source for the UI route.
  // Created after boot so it lands in the attached GovernanceLedger (not the
  // legacy life.db owner_authorizations table).
  uiStore.createOwnerAuthorization({
    authorizationId: 'auth-restore-p4',
    subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
    expiresAt: Date.now() + HOUR, grantorSessionRef: 'session:A', grantorEpoch: 1,
    scope: { action: 'active' }, targets: [],
  })
  const base = {
    package: f.packagePath,
    target: join(f.dir, 'ui-restored.db'),
    ledger: f.entriesPath,
    hwm: f.anchorPath,
    key: f.keyPath,
    authorizationRef: 'auth-restore-p4',
    subject: 's1',
  }
  // Missing sessionRef / epoch -> 400 before reading any file.
  for (const field of ['sessionRef', 'epoch']) {
    const payload = { ...base, sessionRef: 'session:A', epoch: 1, ackManualAnchorAudit: true }
    delete payload[field]
    const res = await call('/api/restore-package', payload)
    assert.equal(res.status, 400, `${field}: ${JSON.stringify(res.body)}`)
    assert.equal(res.body.code, 'RESTORE_AUTHORIZATION_REQUIRED')
    assert.deepEqual(res.body.details.missing, [field])
    assert.equal(existsSync(base.target), false)
  }
  // Wrong session -> 403 stable code, no target.
  {
    const res = await call('/api/restore-package', {
      ...base, sessionRef: 'session:B', epoch: 1, ackManualAnchorAudit: true,
    })
    assert.equal(res.status, 403, JSON.stringify(res.body))
    assert.equal(res.body.code, 'RESTORE_AUTHORIZATION_SESSION_MISMATCH')
    assert.equal(existsSync(base.target), false)
  }
  // Wrong epoch -> 403 stable code, no target.
  {
    const res = await call('/api/restore-package', {
      ...base, sessionRef: 'session:A', epoch: 2, ackManualAnchorAudit: true,
    })
    assert.equal(res.status, 403, JSON.stringify(res.body))
    assert.equal(res.body.code, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH')
    assert.equal(existsSync(base.target), false)
  }
  // file guarantee without ackManualAnchorAudit -> refused, no target.
  {
    const res = await call('/api/restore-package', { ...base, sessionRef: 'session:A', epoch: 1 })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(res.body.code, 'RESTORE_ANCHOR_UNTRUSTED')
    assert.equal(existsSync(base.target), false)
  }
  // Correct binding + explicit manual audit ack -> restore succeeds with marker.
  const ok = await call('/api/restore-package', {
    ...base, sessionRef: 'session:A', epoch: 1, ackManualAnchorAudit: true,
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.epoch.restored, 2)
  assert.equal(ok.body.antiRollback, 'unverified-manual-audit')
  assert.equal(ok.body.antiRollback === 'unverified-manual-audit', true)
  assert.equal(existsSync(base.target), true)
})

/* -------------------------------------------------------------------------- */
/* C. untrusted HWM anchor is fail-closed by default                          */
/* -------------------------------------------------------------------------- */

test('C: file guarantee is refused by default; explicit manual audit allows and is marked; trusted guarantee works', async (t) => {
  // Default (file) guarantee, no acknowledgement -> refuse, no target.
  {
    const f = buildRestoreFixture(t)
    await assert.rejects(
      restoreLifePackage(restoreOptions(f, { allowUntrustedAnchor: false })),
      (e) => assertCode(e, 'RESTORE_ANCHOR_UNTRUSTED'),
    )
    assert.equal(existsSync(f.targetPath), false, 'refused untrusted restore must not create the target')
  }
  // Explicit acknowledgement -> allowed, result carries the audit marker.
  {
    const f = buildRestoreFixture(t)
    const ok = await restoreLifePackage(restoreOptions(f, { allowUntrustedAnchor: true }))
    assert.equal(ok.ok, true)
    assert.equal(ok.antiRollback, 'unverified-manual-audit')
    assert.equal(ok.anchorGuarantee, 'file')
    assert.equal(existsSync(f.targetPath), true)
  }
  // Trusted monotonic guarantee -> allowed without acknowledgement, marker trusted.
  {
    const f = buildRestoreFixture(t, { anchorGuarantee: 'hardware-monotonic' })
    const ok = await restoreLifePackage(restoreOptions(f, {
      anchorGuarantee: 'hardware-monotonic',
      allowUntrustedAnchor: false,
    }))
    assert.equal(ok.ok, true)
    assert.equal(ok.antiRollback, 'trusted')
    assert.equal(ok.anchorGuarantee, 'hardware-monotonic')
  }
})

test('C: CLI restore-package requires --allow-untrusted-anchor for a file anchor', (t) => {
  const f = buildRestoreFixture(t)
  // S2: the CLI validates the authorization against the live governance ledger
  // and binds to the live lifecycle epoch (f.dbPath is the live instance).
  const gov = new GovernanceLedger(join(f.dir, 'governance.db'))
  gov.createOwnerAuthorization({
    authorizationId: 'auth-restore-p4', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:A', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
  })
  gov.close()
  const baseArgs = [
    'restore-package', f.packagePath, f.targetPath,
    '--ledger', f.entriesPath, '--hwm', f.anchorPath,
    '--authorization', 'auth-restore-p4', '--key', f.keyPath,
    '--session', 'session:A', '--epoch', '1', '--subject', 's1',
    '--live', f.dbPath, '--governance', join(f.dir, 'governance.db'),
  ]
  const refused = spawnSync(process.execPath, [CLI, ...baseArgs], { encoding: 'utf8' })
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /RESTORE_ANCHOR_UNTRUSTED/)
  assert.equal(existsSync(f.targetPath), false)

  const ok = spawnSync(process.execPath, [CLI, ...baseArgs, '--allow-untrusted-anchor'], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  const result = JSON.parse(ok.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.antiRollback, 'unverified-manual-audit')
  assert.equal(existsSync(f.targetPath), true)

  // Missing --session / --epoch fails closed before any work.
  const missingBinding = spawnSync(process.execPath, [
    CLI, 'restore-package', f.packagePath, join(f.dir, 'x.db'),
    '--ledger', f.entriesPath, '--hwm', f.anchorPath, '--authorization', 'auth-restore-p4', '--key', f.keyPath,
  ], { encoding: 'utf8' })
  assert.equal(missingBinding.status, 2)
  assert.match(missingBinding.stderr, /CLI_MISSING_ARGS/)
  assert.ok(missingBinding.stderr.includes('--session'))
  assert.ok(missingBinding.stderr.includes('--epoch'))
  assert.equal(existsSync(join(f.dir, 'x.db')), false)
})

/* -------------------------------------------------------------------------- */
/* D. /api/backup writes encrypted .life, never plaintext .db                 */
/* -------------------------------------------------------------------------- */

test('D: /api/backup produces an encrypted verifiable .life package and no .db', async (t) => {
  const dir = tempDir(t, 'p4-backup')
  const dataDir = join(dir, 'data')
  const backupDir = join(dir, 'backups')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  const dbPath = join(dataDir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  store.appendEpisode({ id: 'ep-1', subjectId: SUBJECT, content: 'backup orchid' })
  const key = randomBytes(32)
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, key)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()

  const { call, base } = await bootUi(t, { store, dbPath, backupDir, keyPath })
  const res = await call('/api/backup', {})
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.ok(typeof res.body.path === 'string' && res.body.path.endsWith('.life'), `path=${res.body.path}`)
  assert.equal(typeof res.body.checksum, 'string')
  assert.match(res.body.checksum, /^[0-9a-f]{64}$/)
  assert.equal(res.body.destination, res.body.path)

  const files = readdirSync(backupDir)
  assert.equal(files.some((name) => name.endsWith('.db')), false, `no plaintext .db may be written: ${files.join(', ')}`)
  assert.ok(files.some((name) => name.endsWith('.life')), 'an encrypted .life package must exist')
  const verified = verifyLifePackage(res.body.path, { encryptionKey: key, signingKey })
  assert.equal(verified.ok, true)
  assert.equal(verified.manifest.reason, 'ui-encrypted-backup')

  // Maintenance page no longer offers a plaintext backup button; it shows the
  // encrypted backup action instead and never calls /api/backup from the page.
  const page = await call('/')
  assert.equal(page.status, 200)
  assert.equal(page.text.includes('onclick="backup()"'), false)
  assert.equal(page.text.includes('function backup()'), false)
  assert.ok(page.text.includes('加密备份'))
})

test('D: CLI backup keeps working but warns that the output is plaintext', (t) => {
  const dir = tempDir(t, 'p4-cli-backup')
  const dbPath = join(dir, 'life.db')
  const outPath = join(dir, 'backup.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.close()
  const res = spawnSync(process.execPath, [CLI, 'backup', dbPath, outPath], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, /WARNING: .*UNENCRYPTED SQLite \.db/)
  assert.equal(existsSync(outPath), true)
})

/* -------------------------------------------------------------------------- */
/* E. legacy governance startup check                                         */
/* -------------------------------------------------------------------------- */

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const provided = {}
  const sessionLog = { exclusions: [], registerExclusion() { return () => {} } }
  const ctx = {
    listeners,
    commands: { register() { return () => {} } },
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
    provide(name, value) { provided[name] = value },
    get(name) {
      if (name === 'sessionLogDeepSeek') return sessionLog
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
    agents: { get: () => undefined },
    sessionPersistence: {},
    logger: { warn() {} },
  }
  return { ctx, effects, provided }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

function seedLegacyAuth(root) {
  const dbPath = join(root, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  const legacy = store.createOwnerAuthorization({
    subjectId: SUBJECT,
    action: 'active',
    grantedBy: 'owner',
    decisionCode: 'owner_request',
    expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:legacy',
    grantorEpoch: 1,
    scope: { action: 'active' },
    targets: [],
  })
  store.close()
  return { dbPath, legacyId: legacy.authorizationId }
}

function revokeLegacy(root, legacyId) {
  const gov = new GovernanceLedger(join(root, 'governance.db'))
  gov.appendRevocation({
    targetRef: legacyId,
    capability: 'owner_authorization',
    subjectId: SUBJECT,
    action: 'active',
    scope: { action: 'active' },
    targets: [],
    authority: 'owner',
    reason: 'legacy_revoked',
    revokedAt: Date.now(),
  })
  gov.close()
}

function readLog(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('E: uncovered active legacy authorization refuses capture and UI startup', (t) => {
  const root = tempDir(t, 'p4-legacy-uncovered')
  const { dbPath } = seedLegacyAuth(root)

  // capture refuses before wiring.
  const logPath = join(root, 'events.ndjson')
  const capture = fakeHostCtx()
  assert.throws(
    () => captureApply(capture.ctx, { root, subjectId: SUBJECT, logPath }),
    /life capture refuses to start: legacy governance startup check failed/,
  )
  assert.equal(capture.effects.length, 0, 'capture must not wire anything after the check fails')
  const failedLog = readLog(logPath).find((entry) => entry.kind === 'capture/governance-startup')
  assert.ok(failedLog, 'failed governance startup check must be logged')
  assert.equal(failedLog.ok, false)

  // UI refuses to create a server for the same uncovered legacy row.
  const store = new LifeStore(dbPath)
  try {
    assert.throws(
      () => createLifeUiServer({
        store,
        dbPath,
        backupDir: join(root, 'backups'),
        token: UI_TOKEN,
      }),
      /life-ui startup refused: legacy governance startup check failed/,
    )
  } finally {
    store.close()
  }
})

test('E: legacy row covered by a ledger revocation starts with a warning and the check passes', async (t) => {
  const root = tempDir(t, 'p4-legacy-covered')
  const { dbPath, legacyId } = seedLegacyAuth(root)
  revokeLegacy(root, legacyId)

  // capture starts and logs ok + warning.
  const logPath = join(root, 'events.ndjson')
  const capture = fakeHostCtx()
  try {
    assert.doesNotThrow(() => captureApply(capture.ctx, { root, subjectId: SUBJECT, logPath }))
    const entry = readLog(logPath).find((line) => line.kind === 'capture/governance-startup')
    assert.ok(entry, 'governance startup check must be logged')
    assert.equal(entry.ok, true)
    assert.ok(entry.warnings.includes('LEGACY_ROW_COVERED_BY_LEDGER_REVOCATION'), JSON.stringify(entry.warnings))
    assert.equal(entry.coveredByRevocation, 1)
  } finally {
    await disposeAll(capture.effects)
  }

  // UI starts and exposes the startup report.
  const store = new LifeStore(dbPath)
  const server = createLifeUiServer({
    store,
    dbPath,
    backupDir: join(root, 'backups'),
    token: UI_TOKEN,
  })
  try {
    assert.equal(server.lifeUiGovernanceStartup.ok, true)
    assert.ok(server.lifeUiGovernanceStartup.warnings.includes('LEGACY_ROW_COVERED_BY_LEDGER_REVOCATION'))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
  }
})
