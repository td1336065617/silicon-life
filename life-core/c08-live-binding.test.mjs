/**
 * C-08 live-binding regression tests (independent audit round, 2026-12-25).
 *
 * These tests pin the four audit reproductions as fixtures (no /tmp scripts):
 *   S1  a request epoch (with a matching stale grant) must not authorize a
 *       delete/restore after the live lifecycle epoch advanced;
 *   S2  /api/restore-package validates the authorization ONLY against the live
 *       governance ledger, requires restore epoch > live epoch, and supersedes
 *       the previous instance (write authority rotated);
 *   S3  plaintext `cli restore` is disaster-recovery only (explicit switch,
 *       no tombstones);
 *   G1  paused/archived/retired deletion is allowed ONLY because the owner
 *       explicitly authorized it (FR-14), bound to the live epoch;
 *   G2  a target-bound authorization cannot pass by omitting targets;
 *   G3  library delete/restore fail closed without a governance validator;
 *   R2  maintenance.deleteLocalData requires the internal gate.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { HwmAnchorStore, buildLedgerChain, createLifePackage } from './backup-hwm.mjs'
import { restoreLifePackage } from './restore-package.mjs'
import { DeleteInventoryError, deleteWithInventory, readLedgerEntries } from './delete-inventory.mjs'
import { deleteLocalData } from './maintenance.mjs'
import { createLifeUiServer } from './ui.mjs'
import { WriterLease } from './writer-lease.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const TOKEN = 'c08-live-binding-token-2026'
const HOUR = 3_600_000
const SUBJECT = 'default'

function tempDir(t, prefix = 'c08-live') {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runCli(args, env = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env },
  })
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

async function bootUi(t, {
  store, dbPath = ':memory:', backupDir, ledgerPath = null, hwmPath = null, governance = null,
  writerLeaseWaitMs = undefined,
}) {
  const server = createLifeUiServer({
    store, dbPath, backupDir, token: TOKEN, ledgerPath, hwmPath, governance, writerLeaseWaitMs,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${server.address().port}`
  async function call(path, payload) {
    const init = { method: payload === undefined ? 'GET' : 'POST', headers: { origin: base, 'x-life-ui-token': TOKEN } }
    if (payload !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(payload)
    }
    const res = await fetch(`${base}${path}`, init)
    const text = await res.text()
    let body = text
    try { body = JSON.parse(text) } catch {}
    return { status: res.status, body }
  }
  return { server, base, call }
}

/**
 * Build a target/subject database at lifecycle epoch 2 (active or paused).
 * archived -> active is the only transition that bumps the epoch, so this uses
 * a real C-08 bound transition rather than editing lifecycle_states by hand.
 */
function makeLifecycleDb(dbPath, subject, { state = 'active', epoch = 2 } = {}) {
  const store = new LifeStore(dbPath)
  store.addSubject(subject, 'test')
  store.appendEpisode({ id: `ep-${randomUUID()}`, subjectId: subject, content: 'orchid memory' })
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  store.ensureLifecycle(subject) // active@1
  if (epoch === 1) {
    if (state === 'paused') store.transitionLifecycle(subject, 'paused', { by: 'owner' })
    return { store, gov }
  }
  store.transitionLifecycle(subject, 'archived', { by: 'owner' })
  const resume = store.createOwnerAuthorization({
    authorizationId: `resume-${randomUUID()}`, subjectId: subject, action: 'active',
    grantedBy: 'owner', decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:setup', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
  })
  store.transitionLifecycle(subject, 'active', {
    by: 'owner', authorizationRef: resume.authorizationId, sessionRef: 'session:setup',
    epoch: 1, scope: { action: 'active' }, targets: [],
  })
  if (state === 'paused') store.transitionLifecycle(subject, 'paused', { by: 'owner' })
  return { store, gov }
}

function makeUiStore(governance) {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.ensureLifecycle('s1')
  store.attachGovernance(governance)
  return store
}

function staleDeleteAuth(store, id, overrides = {}) {
  return store.createOwnerAuthorization({
    authorizationId: id, subjectId: 's1', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + HOUR, grantorSessionRef: 'session:s', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: [], ...overrides,
  }).authorizationId
}

/* -------------------------------------------------------------------------- */
/* S1: delete binds to the live lifecycle epoch                               */
/* -------------------------------------------------------------------------- */

test('S1 UI delete: live@2 + grantorEpoch=1 + request epoch=1 is refused and nothing is deleted', async (t) => {
  const dir = tempDir(t, 'c08-ui-stale-delete')
  const targetPath = join(dir, 'target.db')
  const { store: target, gov: targetGov } = makeLifecycleDb(targetPath, 's1')
  assert.equal(Number(target.getLifecycle('s1').epoch), 2)
  target.close()
  targetGov.close()
  const backupCopy = join(dir, 'backup-copy.db')
  writeFileSync(backupCopy, 'backup-copy')

  const gov = new GovernanceLedger(':memory:')
  const uiStore = makeUiStore(gov)
  const auth = staleDeleteAuth(uiStore, 'auth-del-stale')
  const ledgerPath = join(dir, 'del-ledger.db')
  const hwmPath = join(dir, 'del-ledger.hwm')
  const { call } = await bootUi(t, {
    store: uiStore, backupDir: join(dir, 'backups'), ledgerPath, hwmPath, governance: gov,
  })
  t.after(() => { try { uiStore.close() } catch {}; try { gov.close() } catch {} })

  const base = {
    confirm: 'DELETE', db: targetPath, backupDirs: [], subjectId: 's1',
    authorizationRef: auth, sessionRef: 'session:s', epoch: 1, scope: { action: 'deleted' },
  }
  // Audit repro: request claims the OLD epoch while live is 2.
  const stale = await call('/api/delete-inventory', base)
  assert.equal(stale.status, 403, JSON.stringify(stale.body))
  assert.equal(stale.body.code, 'DELETE_AUTHORIZATION_EPOCH_MISMATCH')
  assert.equal(stale.body.details.liveEpoch, 2)
  assert.equal(existsSync(targetPath), true, 'stale-epoch delete must not remove the target')
  assert.equal(existsSync(backupCopy), true)
  assert.equal(existsSync(ledgerPath), false, 'no tombstone ledger may be created on refusal')

  // Claiming the live epoch with the epoch-1 grant is also refused (grantor epoch).
  const claimed = await call('/api/delete-inventory', { ...base, epoch: 2 })
  assert.equal(claimed.status, 403, JSON.stringify(claimed.body))
  assert.equal(claimed.body.code, 'DELETE_AUTHORIZATION_EPOCH_MISMATCH')
  assert.equal(existsSync(targetPath), true)
})

test('G1 UI delete in paused lifecycle: allowed only by a valid owner C-08 authorization bound to the live epoch (FR-14)', async (t) => {
  const dir = tempDir(t, 'c08-paused-delete')
  const targetPath = join(dir, 'target.db')
  const { store: target, gov: targetGov } = makeLifecycleDb(targetPath, 's1', { state: 'paused', epoch: 1 })
  assert.equal(target.getLifecycle('s1').state, 'paused')
  target.close()
  targetGov.close()

  const gov = new GovernanceLedger(':memory:')
  const uiStore = makeUiStore(gov)
  const auth = staleDeleteAuth(uiStore, 'auth-del-paused')
  const ledgerPath = join(dir, 'del-ledger.db')
  const hwmPath = join(dir, 'del-ledger.hwm')
  const { call } = await bootUi(t, {
    store: uiStore, backupDir: join(dir, 'backups'), ledgerPath, hwmPath, governance: gov,
  })
  t.after(() => { try { uiStore.close() } catch {}; try { gov.close() } catch {} })

  const base = {
    confirm: 'DELETE', db: targetPath, backupDirs: [], subjectId: 's1',
    authorizationRef: auth, sessionRef: 'session:s', epoch: 1, scope: { action: 'deleted' },
  }
  // No valid authorization -> refused (non-active state does not soften C-08).
  const unknownAuth = await call('/api/delete-inventory', { ...base, authorizationRef: 'auth-missing' })
  assert.equal(unknownAuth.status, 403, JSON.stringify(unknownAuth.body))
  assert.equal(unknownAuth.body.code, 'DELETE_AUTHORIZATION_NOT_FOUND')
  assert.equal(existsSync(targetPath), true)

  // Wrong epoch -> refused.
  const wrongEpoch = await call('/api/delete-inventory', { ...base, epoch: 2 })
  assert.equal(wrongEpoch.status, 403, JSON.stringify(wrongEpoch.body))
  assert.equal(wrongEpoch.body.code, 'DELETE_AUTHORIZATION_EPOCH_MISMATCH')
  assert.equal(existsSync(targetPath), true)

  // Owner explicitly authorized the exit at the live epoch: deletion proceeds
  // even though the subject is paused. 非 active 删除仅因 owner 明确授权而允许。
  const ok = await call('/api/delete-inventory', base)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.authorization.liveState, 'paused')
  assert.equal(ok.body.authorization.liveEpoch, 1)
  assert.equal(existsSync(targetPath), false)
})

test('G2 UI delete: a target-bound authorization cannot be used by omitting targets', async (t) => {
  const dir = tempDir(t, 'c08-targets')
  const targetPath = join(dir, 'target.db')
  const { store: target, gov: targetGov } = makeLifecycleDb(targetPath, 's1', { epoch: 1 })
  target.close()
  targetGov.close()

  const gov = new GovernanceLedger(':memory:')
  const uiStore = makeUiStore(gov)
  const auth = staleDeleteAuth(uiStore, 'auth-targeted', { targets: ['target-a'] })
  const { call } = await bootUi(t, {
    store: uiStore, backupDir: join(dir, 'backups'),
    ledgerPath: join(dir, 'del-ledger.db'), hwmPath: join(dir, 'del-ledger.hwm'), governance: gov,
  })
  t.after(() => { try { uiStore.close() } catch {}; try { gov.close() } catch {} })

  const base = {
    confirm: 'DELETE', db: targetPath, backupDirs: [], subjectId: 's1',
    authorizationRef: auth, sessionRef: 'session:s', epoch: 1, scope: { action: 'deleted' },
  }
  const omitted = await call('/api/delete-inventory', base)
  assert.equal(omitted.status, 403, JSON.stringify(omitted.body))
  assert.equal(omitted.body.code, 'DELETE_AUTHORIZATION_TARGETS_REQUIRED')
  assert.equal(existsSync(targetPath), true)

  const mismatch = await call('/api/delete-inventory', { ...base, targets: ['target-b'] })
  assert.equal(mismatch.status, 403, JSON.stringify(mismatch.body))
  assert.equal(mismatch.body.code, 'DELETE_AUTHORIZATION_TARGETS_MISMATCH')
  assert.equal(existsSync(targetPath), true)

  const ok = await call('/api/delete-inventory', { ...base, targets: ['target-a'] })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(existsSync(targetPath), false)
})

test('S1 CLI delete: stale epoch/old grant is refused, targets are required, live epoch+targets succeeds', (t) => {
  const dir = tempDir(t, 'c08-cli-delete')
  const dbPath = join(dir, 'life.db')
  const { store, gov: targetGov } = makeLifecycleDb(dbPath, SUBJECT)
  assert.equal(Number(store.getLifecycle(SUBJECT).epoch), 2)
  store.close()
  targetGov.close()

  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const ledger = new Ledger(ledgerPath, hwmPath)
  ledger.close()

  const govPath = join(dir, 'governance.db')
  const gov = new GovernanceLedger(govPath)
  gov.createOwnerAuthorization({
    authorizationId: 'auth-del-stale', subjectId: SUBJECT, action: 'deleted', grantedBy: 'owner',
    decisionCode: 'owner_exit', expiresAt: Date.now() + HOUR, grantorSessionRef: 'session:cli',
    grantorEpoch: 1, scope: { action: 'deleted' }, targets: ['target-a'],
  })
  gov.createOwnerAuthorization({
    authorizationId: 'auth-del-ok', subjectId: SUBJECT, action: 'deleted', grantedBy: 'owner',
    decisionCode: 'owner_exit', expiresAt: Date.now() + HOUR, grantorSessionRef: 'session:cli',
    grantorEpoch: 2, scope: { action: 'deleted' }, targets: ['target-a'],
  })
  gov.close()

  const stale = runCli([
    'delete', dbPath, ledgerPath, hwmPath,
    '--authorization-ref', 'auth-del-stale', '--session', 'session:cli', '--epoch', '1', '--targets', 'target-a',
  ])
  assert.equal(stale.code, 1, stale.stderr)
  assert.match(stale.stderr, /DELETE_AUTHORIZATION_EPOCH_MISMATCH/)
  assert.equal(existsSync(dbPath), true)
  assert.equal(readLedgerEntries({ ledgerPath, hwmPath }).length, 0)

  const omitted = runCli([
    'delete', dbPath, ledgerPath, hwmPath,
    '--authorization-ref', 'auth-del-ok', '--session', 'session:cli', '--epoch', '2',
  ])
  assert.equal(omitted.code, 1, omitted.stderr)
  assert.match(omitted.stderr, /DELETE_AUTHORIZATION_TARGETS_REQUIRED/)
  assert.equal(existsSync(dbPath), true)
  assert.equal(readLedgerEntries({ ledgerPath, hwmPath }).length, 0)

  const ok = runCli([
    'delete', dbPath, ledgerPath, hwmPath,
    '--authorization-ref', 'auth-del-ok', '--session', 'session:cli', '--epoch', '2', '--targets', 'target-a',
  ])
  assert.equal(ok.code, 0, ok.stderr)
  const receipt = JSON.parse(ok.stdout)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.authorization.liveEpoch, 2)
  assert.equal(existsSync(dbPath), false)
})

/* -------------------------------------------------------------------------- */
/* S2: restore binds live epoch + live governance + supersedes previous        */
/* -------------------------------------------------------------------------- */

function buildRestoreEnv(dir, { subject = 's1' } = {}) {
  const now = Date.now()
  const key = randomBytes(32)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, key)

  const snapshotPath = join(dir, 'snapshot.db')
  const snap = new LifeStore(snapshotPath)
  snap.addSubject(subject, 'test')
  snap.createGenesis({ subjectId: subject, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  snap.createIdentityContract({ subjectId: subject })
  snap.ensureLifecycle(subject)
  snap.appendEpisode({
    id: 'ep-keep', subjectId: subject, kind: 'message', role: 'user',
    content: 'kept memory orchid', sourceId: 'src-keep', createdAt: now - 10_000,
  })
  const snapshotCopy = join(dir, 'snapshot-copy.db')
  snap.backupTo(snapshotCopy)
  snap.close()

  const authEvent = (entryId, session, grantorEpoch) => ({
    kind: 'owner_authorization', entry_id: entryId, subject_id: subject, action: 'active',
    granted_by: 'owner', decision_code: 'owner_request', granted_at: now - 60_000,
    expires_at: now + HOUR, grantor_epoch: grantorEpoch, grantor_session_ref: session,
    scope: { action: 'active' }, targets: [],
  })
  const events = [
    { kind: 'tombstone', target_ref: 'ep-deleted', scope: 'episode', recorded_at: now - 5000 },
    // Both self-signed by the request's key; neither may authorize a restore
    // once the live governance validator is attached.
    authEvent('auth-fake', 'session:fake', 2),
    authEvent('auth-stale', 'session:old', 1),
  ]
  const entries = buildLedgerChain(events, { signingKey })
  const last = entries.at(-1)
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify(entries))
  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({ seq: entries.length, headHash: last.record_hash, headSignature: last.signature })
  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotCopy, destination: packagePath, encryptionKey: key, signingKey,
    manifest: {
      subject_id: subject, epoch: 1, lifecycle: { state: 'active', epoch: 1 },
      created_at: now - HOUR, reason: 'c08-live-binding',
    },
    ledgerSeq: entries.length, ledgerHeadHash: last.record_hash, now,
  })
  return { keyPath, packagePath, entriesPath, anchorPath }
}

test('S2 UI restore: live@2 refuses grantorEpoch=1/request epoch=1, refuses self-signed entries, and a valid live restore advances epoch+supersedes', async (t) => {
  const dir = tempDir(t, 'c08-ui-restore')
  const fx = buildRestoreEnv(dir)

  // Live instance advanced to active@2 (archived -> active bumps the epoch).
  const livePath = join(dir, 'live.db')
  const live = new LifeStore(livePath)
  live.addSubject('s1', 'test')
  const gov = new GovernanceLedger(join(dir, 'governance.db'))
  live.attachGovernance(gov)
  live.ensureLifecycle('s1') // active@1
  live.transitionLifecycle('s1', 'archived', { by: 'owner' })
  const resume = live.createOwnerAuthorization({
    authorizationId: 'live-resume', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:live', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
  })
  live.transitionLifecycle('s1', 'active', {
    by: 'owner', authorizationRef: resume.authorizationId, sessionRef: 'session:live',
    epoch: 1, scope: { action: 'active' }, targets: [],
  })
  // Stale grant (epoch 1) and a valid grant for the live epoch 2.
  live.createOwnerAuthorization({
    authorizationId: 'auth-stale', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:old', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
  })
  live.createOwnerAuthorization({
    authorizationId: 'auth-valid', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:new', grantorEpoch: 2, scope: { action: 'active' }, targets: [],
  })
  assert.equal(Number(live.getLifecycle('s1').epoch), 2)
  const authorityBefore = live.getLifecycle('s1').write_authority

  const { call } = await bootUi(t, {
    store: live, dbPath: livePath, backupDir: join(dir, 'backups'), governance: gov,
  })
  t.after(() => { try { live.close() } catch {}; try { gov.close() } catch {} })

  const base = {
    package: fx.packagePath, ledger: fx.entriesPath, hwm: fx.anchorPath, key: fx.keyPath,
    subject: 's1', ackManualAnchorAudit: true,
  }
  // Audit repro: request epoch 1 while live is 2 (with a matching epoch-1 grant).
  const stale = await call('/api/restore-package', {
    ...base, target: join(dir, 'r-stale.db'), authorizationRef: 'auth-stale', sessionRef: 'session:old', epoch: 1,
  })
  assert.equal(stale.status, 403, JSON.stringify(stale.body))
  assert.equal(stale.body.code, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH')
  assert.equal(existsSync(join(dir, 'r-stale.db')), false)
  assert.equal(Number(live.getLifecycle('s1').epoch), 2)
  assert.equal(live.getLifecycle('s1').state, 'active')
  assert.equal(live.getLifecycle('s1').write_authority, authorityBefore)

  // Request entries self-signed with the request's key cannot authorize when
  // the live governance ledger has no such authorization.
  const fake = await call('/api/restore-package', {
    ...base, target: join(dir, 'r-fake.db'), authorizationRef: 'auth-fake', sessionRef: 'session:fake', epoch: 2,
  })
  assert.equal(fake.status, 403, JSON.stringify(fake.body))
  assert.equal(fake.body.code, 'RESTORE_AUTHORIZATION_INVALID')
  assert.equal(existsSync(join(dir, 'r-fake.db')), false)

  // The epoch-1 grant cannot be replayed at the live epoch 2 either.
  const staleGrant = await call('/api/restore-package', {
    ...base, target: join(dir, 'r-stale-grant.db'), authorizationRef: 'auth-stale', sessionRef: 'session:old', epoch: 2,
  })
  assert.equal(staleGrant.status, 403, JSON.stringify(staleGrant.body))
  assert.equal(staleGrant.body.code, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH')
  assert.equal(existsSync(join(dir, 'r-stale-grant.db')), false)

  // Valid live governance grant bound to live epoch 2: restore advances to 3
  // and supersedes the previous instance (state archived, write authority rotated).
  const okTarget = join(dir, 'r-ok.db')
  const ok = await call('/api/restore-package', {
    ...base, target: okTarget, authorizationRef: 'auth-valid', sessionRef: 'session:new', epoch: 2,
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.epoch.restored, 3)
  assert.ok(ok.body.epoch.restored > 2, 'restored epoch must be strictly greater than live epoch')
  assert.equal(existsSync(okTarget), true)

  const superseded = live.getLifecycle('s1')
  assert.equal(superseded.state, 'archived')
  assert.equal(superseded.superseded_by, 's1')
  assert.notEqual(superseded.write_authority, authorityBefore)
  assert.equal(live.hasWriteAuthority('s1', authorityBefore), false)

  const restored = new LifeStore(okTarget)
  try {
    assert.equal(Number(restored.getLifecycle('s1').epoch), 3)
  } finally {
    restored.close()
  }
})

/* -------------------------------------------------------------------------- */
/* S3: plaintext CLI restore is disaster-recovery only                        */
/* -------------------------------------------------------------------------- */

test('S3 CLI plaintext restore requires --disaster-recovery and refuses tombstones', (t) => {
  const dir = tempDir(t, 'c08-cli-restore')
  const dbPath = join(dir, 'life.db')
  const backupPath = join(dir, 'backup.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  store.appendEpisode({ id: 'ep-1', subjectId: SUBJECT, content: 'disaster memory' })
  store.backupTo(backupPath)
  store.writeBackupManifest(backupPath, { subjectId: SUBJECT })
  store.close()

  const noFlag = runCli(['restore', backupPath, join(dir, 't-noflag.db')])
  assert.equal(noFlag.code, 2, noFlag.stderr)
  assert.match(noFlag.stderr, /CLI_DISASTER_RECOVERY_REQUIRED/)
  assert.equal(existsSync(join(dir, 't-noflag.db')), false)

  const noLedger = runCli(['restore', backupPath, join(dir, 't-noledger.db'), '--disaster-recovery'])
  assert.equal(noLedger.code, 1, noLedger.stderr)
  assert.match(noLedger.stderr, /RESTORE_TOMBSTONE_LEDGER_REQUIRED/)
  assert.equal(existsSync(join(dir, 't-noledger.db')), false)

  const okTarget = join(dir, 't-ok.db')
  const ok = runCli(['restore', backupPath, okTarget, '--disaster-recovery', '--tombstone-ledger-lost'])
  assert.equal(ok.code, 0, ok.stderr)
  assert.match(ok.stderr, /DISASTER RECOVERY/)
  assert.equal(existsSync(okTarget), true)

  // A tombstone ledger with any deletion event refuses the plaintext restore.
  const tombLedger = join(dir, 'tomb-ledger.db')
  const tombHwm = join(dir, 'tomb-ledger.hwm')
  const ledger = new Ledger(tombLedger, tombHwm)
  ledger.append(JSON.stringify({ kind: 'tombstone', target_ref: 'subject:default', reason: 'owner_delete', at: Date.now() }))
  ledger.close()
  const withTomb = runCli([
    'restore', backupPath, join(dir, 't-tomb.db'), '--disaster-recovery',
    '--tombstone-ledger', tombLedger, '--tombstone-hwm', tombHwm,
  ])
  assert.equal(withTomb.code, 1, withTomb.stderr)
  assert.match(withTomb.stderr, /RESTORE_TOMBSTONES_PRESENT/)
  assert.equal(existsSync(join(dir, 't-tomb.db')), false)

  // A backup manifest that records a tombstone checkpoint refuses too.
  const manifestPath = `${backupPath}.manifest.json`
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.tombstone_checkpoint = { ledger_seq: 3, taken_at: Date.now(), signature: null }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const withCheckpoint = runCli([
    'restore', backupPath, join(dir, 't-checkpoint.db'), '--disaster-recovery', '--tombstone-ledger-lost',
  ])
  assert.equal(withCheckpoint.code, 1, withCheckpoint.stderr)
  assert.match(withCheckpoint.stderr, /RESTORE_TOMBSTONES_PRESENT/)
  assert.equal(existsSync(join(dir, 't-checkpoint.db')), false)
})

/* -------------------------------------------------------------------------- */
/* G3 / R2: library gates                                                      */
/* -------------------------------------------------------------------------- */

test('G3 library delete fails closed without a governance validator; allowUnauthenticated is explicit and marked', (t) => {
  const dir = tempDir(t, 'c08-g3-delete')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  store.close()
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')

  assert.throws(
    () => deleteWithInventory({ dbPath, ledgerPath, hwmPath, backupDirs: [] }),
    (error) => error instanceof DeleteInventoryError && error.code === 'DELETE_AUTHORIZATION_REQUIRED',
  )
  assert.equal(existsSync(dbPath), true)
  assert.equal(existsSync(ledgerPath), false)

  const receipt = deleteWithInventory({
    dbPath, ledgerPath, hwmPath, backupDirs: [], allowUnauthenticated: true,
  })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.authorization.verified, false)
  assert.equal(receipt.authorization.unauthenticated, true)
  assert.equal(receipt.authorization.liveEpoch, null)
})

test('S1/G3 library delete requires the request epoch to equal the LIVE lifecycle epoch even when the grant matches the request', (t) => {
  const dir = tempDir(t, 'c08-g3-live')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  store.ensureLifecycle(SUBJECT)
  const auth = store.createOwnerAuthorization({
    authorizationId: 'auth-lib-del', subjectId: SUBJECT, action: 'deleted', grantedBy: 'owner',
    decisionCode: 'owner_exit', expiresAt: Date.now() + HOUR,
    // Granted for epoch 2, matching the request epoch 2, while the live
    // lifecycle is still epoch 1. Only the live-lifecycle read catches this.
    grantorSessionRef: 'session:lib', grantorEpoch: 2, scope: { action: 'deleted' }, targets: [],
  })
  assert.throws(
    () => deleteWithInventory({
      dbPath, ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm'),
      backupDirs: [], subjectId: SUBJECT, authorizationValidator: gov,
      authorizationRef: auth.authorizationId, sessionRef: 'session:lib', epoch: 2,
      scope: { action: 'deleted' },
    }),
    (error) => error instanceof DeleteInventoryError && error.code === 'DELETE_AUTHORIZATION_EPOCH_MISMATCH',
  )
  assert.equal(existsSync(dbPath), true)
  store.close()
  gov.close()
})

test('G3 library restore fails closed without a governance validator', async (t) => {
  const dir = tempDir(t, 'c08-g3-restore')
  const targetPath = join(dir, 'never.db')
  await assert.rejects(
    restoreLifePackage({
      packagePath: join(dir, 'never.life'),
      targetPath,
      signingKey: randomBytes(32),
      encryptionKey: randomBytes(32),
      authorizationRef: 'auth-x',
      sessionRef: 'session:x',
      epoch: 1,
    }),
    (error) => error.code === 'RESTORE_AUTHORIZATION_VALIDATOR_REQUIRED',
  )
  assert.equal(existsSync(targetPath), false)
})

test('R2 maintenance.deleteLocalData requires the internal gate', (t) => {
  const dir = tempDir(t, 'c08-r2')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.close()
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')

  assert.throws(
    () => deleteLocalData({ dbPath, ledgerPath, hwmPath }),
    (error) => error.code === 'DELETE_AUTHORIZATION_REQUIRED',
  )
  assert.equal(existsSync(dbPath), true)
  assert.equal(existsSync(ledgerPath), false)

  const receipt = deleteLocalData({ dbPath, ledgerPath, hwmPath, internal: true })
  assert.ok(Array.isArray(receipt.removed))
  assert.equal(existsSync(dbPath), false)
})

/* -------------------------------------------------------------------------- */
/* A2: the page never defaults an empty delete/restore epoch to 0              */
/* -------------------------------------------------------------------------- */

test('A2 UI page uses parseEpochInput for delete/restore and refuses empty auth/session locally', async (t) => {
  const dir = tempDir(t, 'c08-a2-page')
  const gov = new GovernanceLedger(':memory:')
  const store = new LifeStore(':memory:')
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  store.attachGovernance(gov)
  const { base } = await bootUi(t, { store, backupDir: join(dir, 'backups'), governance: gov })
  t.after(() => { try { store.close() } catch {}; try { gov.close() } catch {} })

  const res = await fetch(`${base}/`)
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes("parseEpochInput('rEpoch')"), 'restore epoch must be parsed without defaulting empty to 0')
  assert.ok(html.includes("parseEpochInput('dEpoch')"), 'delete epoch must be parsed without defaulting empty to 0')
  assert.ok(!html.includes("Number(value('rEpoch'))"))
  assert.ok(!html.includes("Number(value('dEpoch'))"))
  assert.ok(html.includes('恢复需要显式执行会话 sessionRef'))
  assert.ok(html.includes('删除需要显式执行会话 sessionRef'))
})

/* -------------------------------------------------------------------------- */
/* N1 / N2: TOCTOU between the live epoch read and the writer lease            */
/* -------------------------------------------------------------------------- */

/**
 * Advance an attached-governance store's lifecycle one epoch at a time until
 * it reaches targetEpoch (archived -> active is the epoch-bumping transition).
 */
function advanceToEpoch(store, subject, targetEpoch) {
  let current = Number(store.getLifecycle(subject).epoch)
  while (current < targetEpoch) {
    store.transitionLifecycle(subject, 'archived', { by: 'owner' })
    const resume = store.createOwnerAuthorization({
      authorizationId: `resume-${randomUUID()}`, subjectId: subject, action: 'active',
      grantedBy: 'owner', decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
      grantorSessionRef: 'session:advance', grantorEpoch: current,
      scope: { action: 'active' }, targets: [],
    })
    store.transitionLifecycle(subject, 'active', {
      by: 'owner', authorizationRef: resume.authorizationId, sessionRef: 'session:advance',
      epoch: current, scope: { action: 'active' }, targets: [],
    })
    current = Number(store.getLifecycle(subject).epoch)
  }
  return current
}

test('N1 library delete: a stale caller lifecycle snapshot (epoch 2 while live is 3) is refused with no state change', (t) => {
  const dir = tempDir(t, 'n1-stale-delete')
  const dbPath = join(dir, 'life.db')
  const { store, gov } = makeLifecycleDb(dbPath, 's1') // active@2
  assert.equal(advanceToEpoch(store, 's1', 3), 3)
  // Authorization matches the STALE snapshot (grantor/request epoch 2), so
  // only a fresh live-lifecycle read can catch that the live epoch is now 3.
  const auth = staleDeleteAuth(store, 'auth-n1-stale', { grantorEpoch: 2 })
  store.close()
  t.after(() => { try { gov.close() } catch {} })

  const ledgerPath = join(dir, 'del-ledger.db')
  const hwmPath = join(dir, 'del-ledger.hwm')
  assert.throws(
    () => deleteWithInventory({
      dbPath, ledgerPath, hwmPath, backupDirs: [], subjectId: 's1',
      authorizationRef: auth, sessionRef: 'session:s', epoch: 2,
      scope: { action: 'deleted' }, targets: [],
      authorizationValidator: gov,
      liveLifecycle: { subjectId: 's1', state: 'active', epoch: 2 },
    }),
    (error) => error instanceof DeleteInventoryError && error.code === 'DELETE_AUTHORIZATION_EPOCH_MISMATCH',
  )
  assert.equal(existsSync(dbPath), true, 'stale snapshot must not remove the database')
  assert.equal(existsSync(ledgerPath), false, 'no tombstone ledger may be created on refusal')
  assert.equal(existsSync(hwmPath), false)

  const reopened = new LifeStore(dbPath)
  try {
    const lifecycle = reopened.getLifecycle('s1')
    assert.equal(lifecycle.state, 'active')
    assert.equal(Number(lifecycle.epoch), 3)
  } finally {
    reopened.close()
  }
})

test('N1 library delete: a caller lifecycle snapshot matching the live lifecycle still succeeds', (t) => {
  const dir = tempDir(t, 'n1-fresh-delete')
  const dbPath = join(dir, 'life.db')
  const { store, gov } = makeLifecycleDb(dbPath, 's1')
  assert.equal(advanceToEpoch(store, 's1', 3), 3)
  const auth = staleDeleteAuth(store, 'auth-n1-fresh', { grantorEpoch: 3 })
  store.close()
  t.after(() => { try { gov.close() } catch {} })

  const receipt = deleteWithInventory({
    dbPath,
    ledgerPath: join(dir, 'del-ledger.db'),
    hwmPath: join(dir, 'del-ledger.hwm'),
    backupDirs: [],
    subjectId: 's1',
    authorizationRef: auth,
    sessionRef: 'session:s',
    epoch: 3,
    scope: { action: 'deleted' },
    targets: [],
    authorizationValidator: gov,
    liveLifecycle: { subjectId: 's1', state: 'active', epoch: 3 },
  })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.authorization.liveEpoch, 3)
  assert.equal(receipt.authorization.liveState, 'active')
  assert.equal(existsSync(dbPath), false)
})

test('N2 library restore: a stale live epoch (2 while the previous instance is 3) is refused and never lands at the live epoch', async (t) => {
  const dir = tempDir(t, 'n2-lib-restore')
  const fx = buildRestoreEnv(dir)
  const livePath = join(dir, 'live.db')
  const live = new LifeStore(livePath)
  live.addSubject('s1', 'test')
  const gov = new GovernanceLedger(join(dir, 'governance.db'))
  live.attachGovernance(gov)
  live.ensureLifecycle('s1') // active@1
  assert.equal(advanceToEpoch(live, 's1', 3), 3)
  live.createOwnerAuthorization({
    authorizationId: 'auth-n2-lib', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:n2', grantorEpoch: 2, scope: { action: 'active' }, targets: [],
  })
  const authorityBefore = live.getLifecycle('s1').write_authority
  t.after(() => { try { live.close() } catch {}; try { gov.close() } catch {} })

  const key = readFileSync(fx.keyPath)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const entries = JSON.parse(readFileSync(fx.entriesPath, 'utf8'))
  const anchorStore = new HwmAnchorStore(fx.anchorPath, { signingKey, guarantee: 'file' })
  const targetPath = join(dir, 'n2-restored.db')

  // Caller snapshot says active@2 while the previous instance is already at 3;
  // an unrestrained restore would compute epoch 3 and collide with live@3.
  await assert.rejects(
    restoreLifePackage({
      packagePath: fx.packagePath,
      targetPath,
      encryptionKey: key,
      signingKey,
      entries,
      anchorStore,
      anchorGuarantee: 'file',
      expectedSubjectId: 's1',
      authorizationRef: 'auth-n2-lib',
      sessionRef: 'session:n2',
      epoch: 2,
      authorizationValidator: gov,
      liveEpoch: 2,
      liveState: 'active',
      previousInstanceStore: live,
      allowUntrustedAnchor: true,
    }),
    (error) => error instanceof Error && error.code === 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH',
  )
  assert.equal(existsSync(targetPath), false, 'refused restore must not create the target')
  const afterRefusal = live.getLifecycle('s1')
  assert.equal(afterRefusal.state, 'active')
  assert.equal(Number(afterRefusal.epoch), 3)
  assert.equal(afterRefusal.write_authority, authorityBefore, 'refused restore must not supersede the live instance')
})

test('N2 UI restore: a live read of 2 that is really 3 by lease time is refused; a valid live epoch 3 restore advances to 4', async (t) => {
  const dir = tempDir(t, 'n2-ui-restore')
  const fx = buildRestoreEnv(dir)
  const livePath = join(dir, 'live.db')
  const live = new LifeStore(livePath)
  live.addSubject('s1', 'test')
  const gov = new GovernanceLedger(join(dir, 'governance.db'))
  live.attachGovernance(gov)
  live.ensureLifecycle('s1') // active@1
  assert.equal(advanceToEpoch(live, 's1', 3), 3)
  // Grants for the stale epoch 2 (what the first read claims) and live epoch 3.
  live.createOwnerAuthorization({
    authorizationId: 'auth-n2-stale', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:n2', grantorEpoch: 2, scope: { action: 'active' }, targets: [],
  })
  live.createOwnerAuthorization({
    authorizationId: 'auth-n2-fresh', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:n2f', grantorEpoch: 3, scope: { action: 'active' }, targets: [],
  })
  const authorityBefore = live.getLifecycle('s1').write_authority
  // Simulate "read live=2, then the DB becomes 3": the first read returns a
  // stale snapshot, every later read returns the real active@3.
  const realGetLifecycle = live.getLifecycle.bind(live)
  let lifecycleReads = 0
  live.getLifecycle = (subjectId) => {
    lifecycleReads += 1
    const current = realGetLifecycle(subjectId)
    if (lifecycleReads === 1 && current) return { ...current, state: 'active', epoch: 2 }
    return current
  }

  const { call } = await bootUi(t, {
    store: live, dbPath: livePath, backupDir: join(dir, 'backups'), governance: gov,
  })
  t.after(() => { try { live.close() } catch {}; try { gov.close() } catch {} })

  const base = {
    package: fx.packagePath, ledger: fx.entriesPath, hwm: fx.anchorPath, key: fx.keyPath,
    subject: 's1', ackManualAnchorAudit: true,
  }
  const staleTarget = join(dir, 'n2-stale-target.db')
  const stale = await call('/api/restore-package', {
    ...base, target: staleTarget, authorizationRef: 'auth-n2-stale', sessionRef: 'session:n2', epoch: 2,
  })
  assert.equal(stale.status, 403, JSON.stringify(stale.body))
  assert.equal(stale.body.code, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH')
  assert.equal(existsSync(staleTarget), false, 'stale live epoch must not create the restored target')
  const afterRefusal = realGetLifecycle('s1')
  assert.equal(afterRefusal.state, 'active')
  assert.equal(Number(afterRefusal.epoch), 3)
  assert.equal(afterRefusal.write_authority, authorityBefore)

  // The re-read live epoch (3) still restores normally and strictly advances.
  const okTarget = join(dir, 'n2-ok-target.db')
  const ok = await call('/api/restore-package', {
    ...base, target: okTarget, authorizationRef: 'auth-n2-fresh', sessionRef: 'session:n2f', epoch: 3,
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.ok, true)
  assert.ok(ok.body.epoch.restored > 3, `restored epoch must be strictly greater than live, got ${ok.body.epoch.restored}`)
  assert.equal(existsSync(okTarget), true)
  const restored = new LifeStore(okTarget)
  try {
    assert.equal(Number(restored.getLifecycle('s1').epoch), ok.body.epoch.restored)
  } finally {
    restored.close()
  }
})

test('N2 UI restore: the restore supersede runs under the live writer lease (a busy live lease refuses before writing)', async (t) => {
  const dir = tempDir(t, 'n2-ui-lease')
  const fx = buildRestoreEnv(dir)
  const livePath = join(dir, 'live.db')
  const live = new LifeStore(livePath)
  live.addSubject('s1', 'test')
  const gov = new GovernanceLedger(join(dir, 'governance.db'))
  live.attachGovernance(gov)
  live.ensureLifecycle('s1') // active@1
  live.createOwnerAuthorization({
    authorizationId: 'auth-n2-lease', subjectId: 's1', action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'session:n2l', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
  })
  const authorityBefore = live.getLifecycle('s1').write_authority
  const { call } = await bootUi(t, {
    store: live, dbPath: livePath, backupDir: join(dir, 'backups'), governance: gov,
    writerLeaseWaitMs: 150,
  })
  t.after(() => { try { live.close() } catch {}; try { gov.close() } catch {} })

  // Another writer (capture / CLI) holds the live instance's writer lease while
  // the UI restore is requested. Superseding the live instance must be refused.
  const external = new WriterLease(livePath, { holder: 'other-process', ttlMs: 10_000 })
  await external.acquire({ waitMs: 1000, ttlMs: 10_000 })
  try {
    const blockedTarget = join(dir, 'n2-lease-blocked.db')
    const blocked = await call('/api/restore-package', {
      package: fx.packagePath, ledger: fx.entriesPath, hwm: fx.anchorPath, key: fx.keyPath,
      subject: 's1', ackManualAnchorAudit: true, target: blockedTarget,
      authorizationRef: 'auth-n2-lease', sessionRef: 'session:n2l', epoch: 1,
    })
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body))
    assert.match(String(blocked.body.code), /^WRITER_LEASE_/, JSON.stringify(blocked.body))
    assert.equal(existsSync(blockedTarget), false, 'restore must not create a target while the live lease is held elsewhere')
    const lifecycle = live.getLifecycle('s1')
    assert.equal(lifecycle.state, 'active')
    assert.equal(Number(lifecycle.epoch), 1)
    assert.equal(lifecycle.write_authority, authorityBefore)
  } finally {
    external.release()
    external.close()
  }

  // Once the live writer lease is free, the same request succeeds normally.
  const okTarget = join(dir, 'n2-lease-ok.db')
  const ok = await call('/api/restore-package', {
    package: fx.packagePath, ledger: fx.entriesPath, hwm: fx.anchorPath, key: fx.keyPath,
    subject: 's1', ackManualAnchorAudit: true, target: okTarget,
    authorizationRef: 'auth-n2-lease', sessionRef: 'session:n2l', epoch: 1,
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.epoch.restored, 2)
  assert.equal(existsSync(okTarget), true)
})
