import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import {
  HwmAnchorStore,
  buildLedgerChain,
  createLifePackage,
} from './backup-hwm.mjs'
import {
  RestorePackageError,
  preRestoreCheck,
  restoreLifePackage,
} from './restore-package.mjs'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const SUBJECT = 's1'
const AUTH_ID = 'auth-restore'

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeKeys() {
  return { encryptionKey: randomBytes(32), signingKey: randomBytes(32) }
}

function assertCode(error, code) {
  assert.ok(error instanceof RestorePackageError, `expected RestorePackageError, got ${error?.name}: ${error?.message}`)
  assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`)
  return true
}

function baseAuthorizationEvent(overrides = {}) {
  return {
    kind: 'owner_authorization',
    entry_id: AUTH_ID,
    subject_id: SUBJECT,
    action: 'active',
    granted_by: 'owner',
    decision_code: 'owner_request',
    granted_at: NOW - 60_000,
    expires_at: NOW + HOUR,
    grantor_epoch: 1,
    grantor_session_ref: 'session:restore',
    scope: { action: 'active' },
    targets: [],
    ...overrides,
  }
}

function defaultEvents(overrides = {}) {
  return [
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'episode', recorded_at: NOW - 5000 },
    // Revoke legacy snapshot authorization/expression from the independent ledger.
    { kind: 'revocation', capability: 'owner_authorization', target_ref: 'auth-legacy', subject_id: SUBJECT, recorded_at: NOW - 4500 },
    { kind: 'revocation', capability: 'subject_expression', target_ref: 'expr-legacy', subject_id: SUBJECT, recorded_at: NOW - 4400 },
    { kind: 'tombstone', target_ref: 'cand-del', scope: 'candidate', recorded_at: NOW - 4000 },
    { kind: 'tombstone', target_ref: 'pro-del', scope: 'prospective', recorded_at: NOW - 3500 },
    { kind: 'tombstone', target_ref: 'wake-del', scope: 'wake', recorded_at: NOW - 3000 },
    baseAuthorizationEvent(),
    ...(overrides.extraEvents ?? []),
  ]
}

/**
 * Build a real life.db snapshot with both kept and tombstoned content, a
 * governance ledger chain, a signed LifePackage, and an independent HWM anchor.
 */
function buildFixture(t, {
  subjectId = SUBJECT,
  epoch = 1,
  state = 'active',
  events = defaultEvents(),
  packageSubjectId = subjectId,
  ledgerSeq = null,
  ledgerHeadHash = undefined,
  anchorSeq = null,
} = {}) {
  const dir = tempDir(t, 'restore')
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')
  const { encryptionKey, signingKey } = makeKeys()

  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.createGenesis({ subjectId: SUBJECT, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.createIdentityContract({ subjectId: SUBJECT })
  if (state === 'active') {
    store.ensureLifecycle(SUBJECT)
  } else {
    store.initLifecycle(SUBJECT)
    if (state === 'archived') {
      store.transitionLifecycle(SUBJECT, 'active', { by: 'system:seed', reason: 'initial activation' })
      store.transitionLifecycle(SUBJECT, 'archived', { by: 'owner', reason: 'user archive' })
    } else if (state === 'deleted') {
      store.transitionLifecycle(SUBJECT, 'active', { by: 'system:seed', reason: 'initial activation' })
      const deleteAuth = store.createOwnerAuthorization({
        subjectId: SUBJECT, action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
        expiresAt: NOW + HOUR,
      }).authorizationId
      store.transitionLifecycle(SUBJECT, 'deleted', { by: 'owner', authorizationRef: deleteAuth, reason: 'user delete' })
    }
  }

  store.appendEpisode({ id: 'ep-keep', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'kept memory about orchid', sourceId: 'src-keep', createdAt: NOW - 10_000 })
  store.appendEpisode({ id: 'ep-del', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'secret deleted memory zebra', sourceId: 'src-del', createdAt: NOW - 9000 })
  store.addCandidate({ id: 'cand-keep', subjectId: SUBJECT, kind: 'fact', content: 'kept candidate', sourceRef: 'ep-keep', confidence: 0.9, createdAt: NOW - 8000 })
  store.addCandidate({ id: 'cand-del', subjectId: SUBJECT, kind: 'fact', content: 'deleted candidate', sourceRef: 'ep-del', confidence: 0.9, createdAt: NOW - 7000 })
  store.addDiary({ id: 'diary:keep', subjectId: SUBJECT, day: '2026-12-01', text: 'kept diary', sourceRefs: ['ep-keep'], createdAt: NOW - 6500 })
  store.addDiary({ id: 'diary:del', subjectId: SUBJECT, day: '2026-12-02', text: 'deleted diary', sourceRefs: ['ep-del'], createdAt: NOW - 6400 })
  store.addReflection({ id: 'reflection:s1:2026-12-01', subjectId: SUBJECT, day: '2026-12-01', text: 'kept reflection', createdAt: NOW - 6300 })
  store.addProspective({ id: 'pro-overdue', subjectId: SUBJECT, content: 'overdue promise', trigger: { type: 'time', args: { at: NOW - 1000 } }, dueAt: NOW - 1000, status: 'active', createdAt: NOW - 6000 })
  store.addProspective({ id: 'pro-future', subjectId: SUBJECT, content: 'future promise', trigger: { type: 'time', args: { at: NOW + HOUR } }, dueAt: NOW + HOUR, status: 'active', createdAt: NOW - 5900 })
  store.addProspective({ id: 'pro-del', subjectId: SUBJECT, content: 'deleted promise', trigger: { type: 'time', args: { at: NOW + HOUR } }, dueAt: NOW + HOUR, status: 'active', createdAt: NOW - 5800 })
  store.enqueueWake({ id: 'wake-1', subjectId: SUBJECT, wakeId: 'w1', dueAt: NOW + 60_000 })
  store.enqueueWake({ id: 'wake-del', subjectId: SUBJECT, wakeId: 'wake-del', dueAt: NOW + 60_000 })
  const legacyAuthId = store.createOwnerAuthorization({
    authorizationId: 'auth-legacy', subjectId: SUBJECT, action: 'active', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: NOW + HOUR, grantorEpoch: 1,
  }).authorizationId
  store.createSubjectExpression({
    id: 'expr-legacy', subjectId: SUBJECT, action: 'active', subjectExpression: 'expressed_yes',
    requestedBy: 'owner', promptRef: 'prompt-1', rawResponseRef: 'hash-1',
  })
  const snapshotWriteAuthority = store.getLifecycle(SUBJECT).write_authority
  store.backupTo(snapshotPath)
  store.close()

  const entries = buildLedgerChain(events, { signingKey })
  const last = entries.at(-1)

  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({
    seq: anchorSeq ?? entries.length,
    headHash: last.record_hash,
    headSignature: last.signature,
  })

  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotPath,
    destination: packagePath,
    encryptionKey,
    signingKey,
    manifest: {
      subject_id: packageSubjectId,
      epoch,
      lifecycle: { state, epoch },
      created_at: NOW - HOUR,
      reason: 'test-fixture',
    },
    ledgerSeq: ledgerSeq ?? entries.length,
    ledgerHeadHash: ledgerHeadHash !== undefined ? ledgerHeadHash : last.record_hash,
    now: NOW,
  })

  return {
    dir,
    dbPath,
    snapshotPath,
    packagePath,
    targetPath: join(dir, 'restored.db'),
    encryptionKey,
    signingKey,
    entries,
    anchorStore,
    legacyAuthId,
    snapshotWriteAuthority,
  }
}

function restoreOptions(fixture, overrides = {}) {
  return {
    packagePath: fixture.packagePath,
    targetPath: fixture.targetPath,
    encryptionKey: fixture.encryptionKey,
    signingKey: fixture.signingKey,
    entries: fixture.entries,
    anchorStore: fixture.anchorStore,
    anchorGuarantee: 'file',
    allowUntrustedAnchor: true,
    now: NOW,
    authorizationRef: AUTH_ID,
    sessionRef: 'session:restore',
    epoch: 1,
    // These tests exercise the entries/HWM/tombstone mechanics of the library
    // (no live governance ledger). The UI/CLI never pass this flag.
    allowUnauthenticated: true,
    ...overrides,
  }
}

test('preRestoreCheck validates ledger/HWM, merges tombstones/revocations and plans epoch+1', (t) => {
  const fixture = buildFixture(t)
  const check = preRestoreCheck({
    packagePath: fixture.packagePath,
    encryptionKey: fixture.encryptionKey,
    signingKey: fixture.signingKey,
    entries: fixture.entries,
    anchorStore: fixture.anchorStore,
    anchorGuarantee: 'file',
    now: NOW,
  })
  assert.equal(check.ok, true)
  assert.equal(check.subjectId, SUBJECT)
  assert.equal(check.packageId.startsWith('life-package:'), true)
  assert.equal(check.ledger.seq, fixture.entries.length)
  assert.equal(check.ledger.headHash, fixture.entries.at(-1).record_hash)
  assert.equal(check.epoch.snapshot, 1)
  assert.equal(check.epoch.planned, 2)
  assert.equal(check.checkpoint.ledger_seq, fixture.entries.length)
  assert.equal(check.hwm.ok, true)

  const tombstoneIds = check.governance.tombstoneByTarget.map((item) => item.id)
  for (const id of ['ep-del', 'cand-del', 'pro-del', 'wake-del']) assert.ok(tombstoneIds.includes(id), `missing tombstone ${id}`)
  assert.ok(check.governance.revokedCapabilities.includes('owner_authorization'))
  assert.ok(check.governance.revokedTargets.includes('auth-legacy'))
  assert.ok(check.governance.revokedTargets.includes('expr-legacy'))

  // Tombstones/revocations filter by id and derived source.
  assert.equal(check.isFiltered({ id: 'ep-del' }), true)
  assert.equal(check.isFiltered({ id: 'derived-row', derived_from: ['ep-del'] }), true)
  assert.equal(check.isFiltered({ id: 'ep-keep' }), false)

  const segment = check.missingSegment.value
  assert.equal(segment.from, NOW - HOUR)
  assert.equal(segment.to, NOW)
  assert.equal(segment.snapshot_at, NOW - HOUR)
  assert.equal(existsSync(fixture.targetPath), false)

  // Wrong expected subject is rejected before any restore.
  assert.throws(
    () => preRestoreCheck({
      packagePath: fixture.packagePath, encryptionKey: fixture.encryptionKey, signingKey: fixture.signingKey,
      entries: fixture.entries, anchorStore: fixture.anchorStore, now: NOW, expectedSubjectId: 'other',
    }),
    (error) => assertCode(error, 'MANIFEST_SUBJECT_MISMATCH'),
  )
})

test('latest tombstone wins and expired revocations are ignored', (t) => {
  const events = [
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'first', recorded_at: NOW - 9000 },
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'second', recorded_at: NOW - 1000 },
    { kind: 'revocation', capability: 'restore', target_ref: 'auth-legacy', subject_id: SUBJECT, recorded_at: NOW - 5000, expires_at: NOW - 1 },
    baseAuthorizationEvent(),
  ]
  const fixture = buildFixture(t, { events })
  const check = preRestoreCheck({
    manifest: JSON.parse(readFileSync(`${fixture.packagePath}.manifest.json`, 'utf8')),
    signingKey: fixture.signingKey,
    entries: fixture.entries,
    anchorStore: fixture.anchorStore,
    now: NOW,
  })
  assert.equal(check.governance.tombstoneByTarget.length, 1)
  assert.equal(check.governance.tombstoneByTarget[0].scope, 'second')
  assert.equal(check.governance.activeRevocations.length, 0)

  // An expired revocation does not invalidate the restore authorization.
  return restoreLifePackage(restoreOptions(fixture)).then((result) => {
    assert.equal(result.ok, true)
    assert.equal(result.merge.revokedAuthorizations.length, 0)
  })
})

test('restore keeps the same subject id, bumps epoch, rotates write authority and merges tombstones', async (t) => {
  const fixture = buildFixture(t, { state: 'archived' })
  const result = await restoreLifePackage(restoreOptions(fixture))

  assert.equal(result.ok, true)
  assert.equal(result.subjectId, SUBJECT)
  assert.equal(result.sameId, true)
  assert.equal(result.epoch.previous, 1)
  assert.equal(result.epoch.restored, 2)
  assert.equal(result.epoch.manifest, 1)
  assert.notEqual(result.writeAuthority, fixture.snapshotWriteAuthority)
  assert.equal(result.previousWriteAuthorityRevoked, true)
  assert.equal(statSync(fixture.targetPath).mode & 0o777, 0o600)

  const restored = new LifeStore(fixture.targetPath)
  try {
    const lifecycle = restored.getLifecycle(SUBJECT)
    assert.equal(lifecycle.state, 'active')
    assert.equal(lifecycle.epoch, 2)
    assert.equal(lifecycle.write_authority, result.writeAuthority)
    assert.equal(lifecycle.authorization_ref, AUTH_ID)
    assert.equal(lifecycle.last_transition_by, 'restore')
    assert.equal(restored.hasWriteAuthority(SUBJECT, result.writeAuthority), true)
    assert.equal(restored.hasWriteAuthority(SUBJECT, fixture.snapshotWriteAuthority), false)
    assert.equal(restored.count('subjects'), 1)

    const segment = JSON.parse(lifecycle.missing_segment)
    assert.equal(segment.from, NOW - HOUR)
    assert.equal(segment.to, NOW)
    assert.equal(segment.snapshot_at, NOW - HOUR)
    assert.match(lifecycle.interruption_notice, /缺失段/)
    assert.match(lifecycle.interruption_notice, /epoch=2/)
    assert.match(lifecycle.interruption_notice, /旧实例写权限已失效/)
    assert.match(lifecycle.interruption_notice, /不要假装缺失区间/)

    const transitions = restored.db.prepare('SELECT * FROM lifecycle_transitions WHERE subject_id = ? ORDER BY at').all(SUBJECT)
    const lastTransition = transitions.at(-1)
    assert.equal(lastTransition.from_state, 'archived')
    assert.equal(lastTransition.to_state, 'active')
    assert.equal(lastTransition.epoch, 2)
    assert.equal(lastTransition.by, 'restore')
    assert.equal(lastTransition.authorization_ref, AUTH_ID)

    // Tombstoned content and rows derived from it are physically gone.
    assert.equal(restored.getEpisode('ep-del'), undefined)
    assert.notEqual(restored.getEpisode('ep-keep'), undefined)
    assert.deepEqual(restored.searchEpisodes('zebra'), [])
    assert.equal(restored.searchEpisodes('orchid').length, 1)
    assert.equal(restored.db.prepare('SELECT 1 AS found FROM encoding_candidates WHERE id = ?').get('cand-del'), undefined)
    assert.ok(restored.db.prepare('SELECT 1 AS found FROM encoding_candidates WHERE id = ?').get('cand-keep'))
    assert.equal(restored.db.prepare('SELECT 1 AS found FROM diary_entries WHERE id = ?').get('diary:del'), undefined)
    assert.equal(restored.listDiaries(SUBJECT).some((row) => row.id === 'diary:del'), false)
    assert.equal(restored.listDiaries(SUBJECT).some((row) => row.id === 'diary:keep'), true)
    assert.equal(restored.db.prepare('SELECT 1 AS found FROM prospective_items WHERE id = ?').get('pro-del'), undefined)
    assert.equal(restored.db.prepare('SELECT status FROM prospective_items WHERE id = ?').get('pro-overdue').status, 'needs_review')
    assert.equal(restored.db.prepare('SELECT status FROM prospective_items WHERE id = ?').get('pro-future').status, 'active')
    assert.equal(restored.db.prepare('SELECT 1 AS found FROM wake_queue WHERE id = ?').get('wake-del'), undefined)
    assert.equal(restored.db.prepare('SELECT status FROM wake_queue WHERE id = ?').get('wake-1').status, 'superseded_restore')
    assert.equal(restored.getOwnerAuthorization('auth-legacy').revoked_at, NOW)
    assert.equal(restored.db.prepare('SELECT revoked_at FROM subject_expressions WHERE id = ?').get('expr-legacy').revoked_at, NOW)

    // Audit trail records the restore without exposing the new write token.
    const audit = restored.db.prepare("SELECT * FROM audit_log WHERE event = 'life_package_restored'").all()
    assert.equal(audit.length, 1)
    const payload = JSON.parse(audit[0].payload_json)
    assert.equal(payload.epoch, 2)
    assert.equal(payload.previousEpoch, 1)
    assert.equal(payload.authorizationRef, AUTH_ID)
    assert.equal(payload.ledgerSeq, fixture.entries.length)
    assert.equal(payload.writeAuthorityRotated, true)
    assert.equal(JSON.stringify(payload).includes(result.writeAuthority), false)
    assert.ok(payload.filteredCounts.episodes >= 1)
    assert.ok(payload.revokedAuthorizations.includes('auth-legacy'))
  } finally {
    restored.close()
  }
})

test('restore supersedes the previous live instance and revokes its write authority', async (t) => {
  const fixture = buildFixture(t, { state: 'archived' })
  const previous = new LifeStore(':memory:')
  previous.addSubject(SUBJECT, 'live')
  previous.ensureLifecycle(SUBJECT)
  const previousAuthority = previous.getLifecycle(SUBJECT).write_authority

  const result = await restoreLifePackage(restoreOptions(fixture, { previousInstanceStore: previous }))
  assert.equal(result.previousInstance.writeAuthorityRevoked, true)
  assert.equal(result.previousInstance.previousState, 'active')
  assert.equal(result.previousInstance.state, 'archived')
  const live = previous.getLifecycle(SUBJECT)
  assert.equal(live.state, 'archived')
  assert.equal(live.superseded_by, SUBJECT)
  assert.notEqual(live.write_authority, previousAuthority)
  assert.equal(previous.hasWriteAuthority(SUBJECT, previousAuthority), false)
  assert.equal(previous.hasWriteAuthority(SUBJECT, result.previousInstance.writeAuthority), true)
  const revokedAudit = previous.db.prepare("SELECT 1 AS found FROM audit_log WHERE event = 'previous_instance_write_authority_revoked'").get()
  assert.ok(revokedAudit)
  previous.close()
})

test('authorization must come from the latest ledger, be valid, and match the epoch', async (t) => {
  // Missing authorization ref.
  {
    const fixture = buildFixture(t)
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture, { authorizationRef: null })),
      (error) => assertCode(error, 'RESTORE_AUTHORIZATION_REQUIRED'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Expired authorization.
  {
    const events = defaultEvents()
    events[events.length - 1] = baseAuthorizationEvent({ expires_at: NOW - 1 })
    const fixture = buildFixture(t, { events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_AUTHORIZATION_EXPIRED'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Revoked after grant.
  {
    const events = defaultEvents()
    events.push({ kind: 'revocation', capability: 'owner_authorization', target_ref: AUTH_ID, subject_id: SUBJECT, recorded_at: NOW - 10 })
    const fixture = buildFixture(t, { events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_AUTHORIZATION_REVOKED'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Granted for an older epoch.
  {
    const events = defaultEvents()
    events[events.length - 1] = baseAuthorizationEvent({ grantor_epoch: 0 })
    const fixture = buildFixture(t, { events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Authorization for a different subject.
  {
    const events = defaultEvents()
    events[events.length - 1] = baseAuthorizationEvent({ subject_id: 'other' })
    const fixture = buildFixture(t, { events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_AUTHORIZATION_SUBJECT_MISMATCH'),
    )
  }
  // Model/worker cannot grant a restore.
  {
    const events = defaultEvents()
    events[events.length - 1] = baseAuthorizationEvent({ granted_by: 'model:worker' })
    const fixture = buildFixture(t, { events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_AUTHORIZATION_GRANTOR_INVALID'),
    )
  }
  // A caller-supplied validator can validate an authorization kept outside the
  // chain entries (e.g. an open GovernanceLedger).
  {
    const events = defaultEvents().filter((event) => event.kind !== 'owner_authorization')
    const fixture = buildFixture(t, { events })
    const seen = []
    const result = await restoreLifePackage(restoreOptions(fixture, {
      authorizationRef: 'auth:external',
      liveEpoch: 1,
      authorizationValidator: async (ref, options) => {
        seen.push({ ref, options })
        return ref === 'auth:external' && options.subjectId === SUBJECT && options.action === 'active'
      },
    }))
    assert.equal(result.ok, true)
    assert.equal(result.authorization.source, 'validator')
    assert.equal(seen[0].options.snapshotEpoch, 1)
  }
})

test('HWM rollback, stale ledger, missing anchor and tampered package fail closed', async (t) => {
  // Anchor is ahead of the ledger => rollback.
  {
    const fixture = buildFixture(t, { anchorSeq: defaultEvents().length + 1 })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'HWM_ROLLBACK'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Checkpoint is ahead of the ledger.
  {
    const fixture = buildFixture(t, { ledgerSeq: defaultEvents().length + 1, ledgerHeadHash: null })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'LEDGER_BEHIND_SNAPSHOT'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // No independent anchor at all.
  {
    const fixture = buildFixture(t)
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture, { anchorStore: null })),
      (error) => assertCode(error, 'HWM_MISSING'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Ciphertext tampering.
  {
    const fixture = buildFixture(t)
    const bytes = readFileSync(fixture.packagePath)
    bytes[bytes.length - 1] ^= 0xff
    writeFileSync(fixture.packagePath, bytes)
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'CHECKSUM_MISMATCH'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Ledger chain tampering (resign not possible without key; edit an entry).
  {
    const fixture = buildFixture(t)
    const tampered = structuredClone(fixture.entries)
    tampered[1].reason = 'tampered'
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture, { entries: tampered })),
      (error) => assertCode(error, 'CHAIN_HASH_MISMATCH'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
})

test('restore refuses tombstoned or deleted subjects and cleans up the target on post-check failure', async (t) => {
  // Subject tombstoned in the latest ledger.
  {
    const events = defaultEvents()
    events.push({ kind: 'tombstone', target_ref: SUBJECT, scope: 'subject', recorded_at: NOW - 100 })
    const fixture = buildFixture(t, { events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_SUBJECT_TOMBSTONED'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Deleted in the snapshot lifecycle itself.
  {
    const fixture = buildFixture(t, { state: 'deleted' })
    // The fixture's delete authorization is only in the snapshot; the ledger
    // still carries the restore authorization for epoch 1.
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_SUBJECT_DELETED'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
  // Manifest subject does not exist in the snapshot: no silent fork/new id.
  {
    const events = defaultEvents().map((event) => (
      event.kind === 'owner_authorization' ? { ...event, subject_id: 'ghost' } : event
    ))
    const fixture = buildFixture(t, { packageSubjectId: 'ghost', events })
    await assert.rejects(
      restoreLifePackage(restoreOptions(fixture)),
      (error) => assertCode(error, 'RESTORE_SUBJECT_NOT_FOUND'),
    )
    assert.equal(existsSync(fixture.targetPath), false)
  }
})

test('existing target is never overwritten', async (t) => {
  const fixture = buildFixture(t)
  writeFileSync(fixture.targetPath, 'existing-target')
  await assert.rejects(
    restoreLifePackage(restoreOptions(fixture)),
    (error) => assertCode(error, 'RESTORE_TARGET_EXISTS'),
  )
  assert.equal(readFileSync(fixture.targetPath, 'utf8'), 'existing-target')
})

test('restore is idempotent only to a fresh target: a second restore refuses the existing target', async (t) => {
  const fixture = buildFixture(t)
  const first = await restoreLifePackage(restoreOptions(fixture))
  assert.equal(first.ok, true)
  await assert.rejects(
    restoreLifePackage(restoreOptions(fixture)),
    (error) => assertCode(error, 'RESTORE_TARGET_EXISTS'),
  )
})
