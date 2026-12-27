import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  BackupHwmError,
  GENESIS_HASH,
  HwmAnchorStore,
  buildLedgerChain,
  canonicalJson,
  createLifePackage,
  createTombstoneCheckpoint,
  evaluateHwm,
  isAntiRollbackGuaranteed,
  manualRebuildHwm,
  preRestoreCheck,
  reconcileHwm,
  restoreLifePackage,
  signManifest,
  verifyLedgerChain,
  verifyLifePackage,
} from './backup-hwm.mjs'

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `life-${prefix}-`))
}

function makeKeys() {
  return { encryptionKey: randomBytes(32), signingKey: randomBytes(32) }
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof BackupHwmError, `expected BackupHwmError, got ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`)
    return true
  })
}

function sampleEvents() {
  return [
    { kind: 'tombstone', target_ref: 'mem-1', scope: 'memory', reason: 'user_delete', recorded_at: 100 },
    { kind: 'tombstone', target_ref: 'mem-2', scope: 'memory', reason: 'user_delete', recorded_at: 200 },
    { kind: 'revocation', capability: 'cap-x', target_ref: 'auth-1', scope: 'capability', reason: 'user_revoke', recorded_at: 300 },
  ]
}

function signedManifest(overrides, signingKey) {
  const manifest = {
    format_version: 1,
    excluded: ['keys', 'model-weights'],
    tombstone_checkpoint: null,
    ...overrides,
  }
  delete manifest.signature
  manifest.signature = { algorithm: 'hmac-sha256', value: signManifest(manifest, signingKey) }
  return manifest
}

test('canonical JSON and guarantee policy', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')
  assert.equal(isAntiRollbackGuaranteed('hardware-monotonic'), true)
  assert.equal(isAntiRollbackGuaranteed('tpm-nv'), true)
  assert.equal(isAntiRollbackGuaranteed('os-secure-store'), true)
  assert.equal(isAntiRollbackGuaranteed('file'), false)
  assert.equal(isAntiRollbackGuaranteed('keychain'), false)
  assert.equal(isAntiRollbackGuaranteed(undefined), false)
})

test('LifePackage: encrypted payload + signed manifest roundtrip, no key leakage', () => {
  const dir = tempDir('pkg')
  const { encryptionKey, signingKey } = makeKeys()
  const sourcePath = join(dir, 'life.db')
  const destination = join(dir, 'life.db.enc')
  const now = Date.now()
  const entries = buildLedgerChain(sampleEvents(), { signingKey })
  const checkpoint = createTombstoneCheckpoint({
    ledgerSeq: entries.length,
    ledgerHeadHash: entries.at(-1).record_hash,
    takenAt: now,
    signingKey,
  })
  writeFileSync(sourcePath, 'sqlite-snapshot-orchid-7')
  const created = createLifePackage({
    sourcePath,
    destination,
    ...{ encryptionKey, signingKey },
    manifest: { subject_id: 's1', reason: 'seed', scope: ['life.db'] },
    checkpoint,
    now,
  })

  assert.equal(statSync(destination).mode & 0o777, 0o600)
  assert.equal(statSync(created.manifestPath).mode & 0o777, 0o600)
  assert.notEqual(readFileSync(destination, 'utf8'), 'sqlite-snapshot-orchid-7')
  const manifest = JSON.parse(readFileSync(created.manifestPath, 'utf8'))
  assert.equal(manifest.format_version, 1)
  assert.equal(manifest.subject_id, 's1')
  assert.equal(manifest.checksum.algorithm, 'sha256')
  assert.equal(manifest.checksum.covers, 'ciphertext')
  assert.equal(manifest.encryption.algorithm, 'aes-256-gcm')
  assert.deepEqual(manifest.excluded, ['keys', 'model-weights'])
  assert.ok(manifest.signature && manifest.signature.algorithm === 'hmac-sha256')
  assert.equal(manifest.tombstone_checkpoint.signature, checkpoint.signature)
  const text = readFileSync(created.manifestPath, 'utf8')
  assert.equal(text.includes(encryptionKey.toString('hex')), false)
  assert.equal(text.includes(signingKey.toString('hex')), false)
  assert.equal(text.includes(encryptionKey.toString('base64')), false)

  const verified = verifyLifePackage(destination, { ...{ encryptionKey, signingKey }, now, expectedSubjectId: 's1' })
  assert.equal(verified.ok, true)
  assert.equal(verified.manifest.package_id, manifest.package_id)

  // Restore gate + decryption.
  const anchorStore = new HwmAnchorStore(join(dir, 'ledger.hwm'), { signingKey, guarantee: 'tpm-nv' })
  anchorStore.initialize()
  const targetPath = join(dir, 'restored.db')
  const restored = restoreLifePackage({
    packagePath: destination,
    targetPath,
    ...{ encryptionKey, signingKey },
    entries,
    anchorStore,
    anchorGuarantee: 'tpm-nv',
    now,
  })
  assert.equal(readFileSync(targetPath, 'utf8'), 'sqlite-snapshot-orchid-7')
  assert.equal(restored.ok, true)
  assert.equal(restored.hash.length, 64)
  assert.equal(restored.check.hwm.status, 'BACKFILLED')
  assert.equal(anchorStore.read().seq, entries.length)

  // Wrong encryption key: GCM auth fails, target is not created.
  const badTarget = join(dir, 'bad-restored.db')
  assert.throws(() => restoreLifePackage({
    packagePath: destination,
    targetPath: badTarget,
    encryptionKey: randomBytes(32),
    signingKey,
    entries,
    anchorStore,
    anchorGuarantee: 'tpm-nv',
    now,
  }))
  assert.equal(existsSync(badTarget), false)

  rmSync(dir, { recursive: true, force: true })
})

test('LifePackage: tampering, missing manifest/checkpoint, expiry and key scope are fail-closed', () => {
  const dir = tempDir('pkgfail')
  const { encryptionKey, signingKey } = makeKeys()
  const sourcePath = join(dir, 'life.db')
  writeFileSync(sourcePath, 'snapshot-bytes')
  const now = Date.now()
  const entries = buildLedgerChain(sampleEvents(), { signingKey })

  function makePackage(name, { takenAt = now, checkpoint = null, extraCheckpoint = {} } = {}) {
    const destination = join(dir, name)
    const cp = checkpoint ?? createTombstoneCheckpoint({
      ledgerSeq: entries.length,
      ledgerHeadHash: entries.at(-1).record_hash,
      takenAt,
      signingKey,
      ...extraCheckpoint,
    })
    return createLifePackage({
      sourcePath,
      destination,
      encryptionKey,
      signingKey,
      manifest: { subject_id: 's1' },
      checkpoint: cp,
      now,
    })
  }

  const pkg = makePackage('a.enc')
  const manifestPath = `${pkg.destination}.manifest.json`

  // Tampered ciphertext.
  const originalManifest = readFileSync(manifestPath, 'utf8')
  const tamperedPackage = join(dir, 'tampered.enc')
  const bytes = Buffer.from(readFileSync(pkg.destination))
  bytes[bytes.length - 1] ^= 0xff
  writeFileSync(tamperedPackage, bytes)
  writeFileSync(`${tamperedPackage}.manifest.json`, originalManifest)
  assertCode(() => verifyLifePackage(tamperedPackage, { encryptionKey, signingKey, now }), 'CHECKSUM_MISMATCH')

  // Tampered manifest signature.
  const manifest = JSON.parse(originalManifest)
  manifest.reason = 'forged'
  writeFileSync(manifestPath, JSON.stringify(manifest))
  assertCode(() => verifyLifePackage(pkg.destination, { encryptionKey, signingKey, now }), 'MANIFEST_SIGNATURE_INVALID')

  // Missing manifest.
  const pkg2 = makePackage('b.enc')
  unlinkSync(`${pkg2.destination}.manifest.json`)
  assertCode(() => verifyLifePackage(pkg2.destination, { encryptionKey, signingKey, now }), 'MANIFEST_MISSING')
  assertCode(() => verifyLifePackage(join(dir, 'nope.enc'), { encryptionKey, signingKey, now }), 'PACKAGE_MISSING')

  // Missing checkpoint (attacker with sign key must still be rejected).
  const pkg3 = makePackage('c.enc')
  const m3Path = `${pkg3.destination}.manifest.json`
  const m3 = JSON.parse(readFileSync(m3Path, 'utf8'))
  delete m3.tombstone_checkpoint
  m3.signature = { algorithm: 'hmac-sha256', value: signManifest(m3, signingKey) }
  writeFileSync(m3Path, JSON.stringify(m3))
  assertCode(() => verifyLifePackage(pkg3.destination, { encryptionKey, signingKey, now }), 'CHECKPOINT_MISSING')

  // Checkpoint without valid signature.
  const pkg4 = makePackage('d.enc')
  const m4Path = `${pkg4.destination}.manifest.json`
  const m4 = JSON.parse(readFileSync(m4Path, 'utf8'))
  m4.tombstone_checkpoint.signature = '00'.repeat(32)
  m4.signature = { algorithm: 'hmac-sha256', value: signManifest(m4, signingKey) }
  writeFileSync(m4Path, JSON.stringify(m4))
  assertCode(() => verifyLifePackage(pkg4.destination, { encryptionKey, signingKey, now }), 'CHECKPOINT_SIGNATURE_INVALID')

  // Missing "keys" in excluded scope.
  const pkg5 = makePackage('e.enc')
  const m5Path = `${pkg5.destination}.manifest.json`
  const m5 = JSON.parse(readFileSync(m5Path, 'utf8'))
  m5.excluded = ['model-weights']
  m5.signature = { algorithm: 'hmac-sha256', value: signManifest(m5, signingKey) }
  writeFileSync(m5Path, JSON.stringify(m5))
  assertCode(() => verifyLifePackage(pkg5.destination, { encryptionKey, signingKey, now }), 'MANIFEST_INVALID')

  // Expired checkpoint.
  const old = now - 20 * 24 * 3600 * 1000
  const pkg6 = makePackage('f.enc', { takenAt: old })
  assertCode(() => verifyLifePackage(pkg6.destination, { encryptionKey, signingKey, now }), 'CHECKPOINT_EXPIRED')
  assert.equal(
    verifyLifePackage(pkg6.destination, { encryptionKey, signingKey, now, maxCheckpointAgeMs: Infinity }).ok,
    true,
  )

  // Manifest must not contain raw key material.
  const pkg7 = makePackage('g.enc')
  const m7Path = `${pkg7.destination}.manifest.json`
  const m7 = JSON.parse(readFileSync(m7Path, 'utf8'))
  m7.note = signingKey.toString('hex')
  m7.signature = { algorithm: 'hmac-sha256', value: signManifest(m7, signingKey) }
  writeFileSync(m7Path, JSON.stringify(m7))
  assertCode(() => verifyLifePackage(pkg7.destination, { encryptionKey, signingKey, now }), 'MANIFEST_SECRET_LEAK')

  rmSync(dir, { recursive: true, force: true })
})

test('Ledger chain: continuity, hash and signature verification', () => {
  const { signingKey } = makeKeys()
  const entries = buildLedgerChain(sampleEvents(), { signingKey })
  assert.equal(entries.length, 3)
  assert.equal(entries[0].prev_hash, GENESIS_HASH)
  assert.equal(entries[1].prev_hash, entries[0].record_hash)
  assert.equal(entries[2].prev_hash, entries[1].record_hash)
  const verified = verifyLedgerChain(entries, { signingKey })
  assert.deepEqual(verified, {
    ok: true,
    count: 3,
    seq: 3,
    headHash: entries[2].record_hash,
    headSignature: entries[2].signature,
  })

  // Seq gap.
  const gap = [entries[0], entries[2]]
  assertCode(() => verifyLedgerChain(gap, { signingKey }), 'CHAIN_INVALID_SEQ')

  // Broken link.
  const brokenLink = entries.map((entry) => ({ ...entry }))
  brokenLink[1].prev_hash = '1'.repeat(64)
  assertCode(() => verifyLedgerChain(brokenLink, { signingKey }), 'CHAIN_INVALID_LINK')

  // Body mutation breaks hash.
  const mutated = entries.map((entry) => ({ ...entry }))
  mutated[0].body = 'tampered'
  assertCode(() => verifyLedgerChain(mutated, { signingKey }), 'CHAIN_HASH_MISMATCH')

  // Wrong signing key breaks signatures.
  assertCode(() => verifyLedgerChain(entries, { signingKey: randomBytes(32) }), 'CHAIN_SIGNATURE_INVALID')

  // Empty ledger is valid at seq 0.
  assert.equal(verifyLedgerChain([], { signingKey }).seq, 0)
})

test('HWM: backfill only with trusted anchor; rollback, mismatch, missing and corruption fail-closed', () => {
  const dir = tempDir('hwm')
  const { signingKey } = makeKeys()
  const otherKey = randomBytes(32)
  const entries = buildLedgerChain(sampleEvents(), { signingKey })
  const hwmPath = join(dir, 'ledger.hwm')

  const store = new HwmAnchorStore(hwmPath, { signingKey, guarantee: 'hardware-monotonic' })
  assert.equal(store.exists(), false)
  assertCode(() => store.read(), 'HWM_MISSING')
  assertCode(() => evaluateHwm({ entries, anchor: null, anchorGuarantee: 'hardware-monotonic', signingKey }), 'HWM_MISSING')

  const initial = store.initialize()
  assert.equal(initial.seq, 0)
  assert.equal(initial.head_hash, GENESIS_HASH)
  assert.equal(statSync(hwmPath).mode & 0o777, 0o600)

  // Ledger ahead + trusted guarantee -> allowed backfill.
  const backfilled = store.reconcile(entries)
  assert.equal(backfilled.status, 'BACKFILLED')
  assert.equal(backfilled.seq, 3)
  assert.equal(store.read().seq, 3)
  assert.equal(store.read().head_hash, entries[2].record_hash)
  assert.equal(store.reconcile(entries).status, 'OK')
  assert.equal(store.reconcile(entries).backfilled, false)
  assert.equal(readdirSync(dir).some((name) => name.includes('.tmp-')), false)

  // Ledger rollback (ledger behind HWM).
  assertCode(() => evaluateHwm({ entries: entries.slice(0, 2), anchor: store.read(), anchorGuarantee: 'hardware-monotonic', signingKey }), 'HWM_ROLLBACK')
  assertCode(() => store.reconcile(entries.slice(0, 2)), 'HWM_ROLLBACK')

  // Same seq, different chain head.
  const fork = buildLedgerChain([
    { kind: 'tombstone', target_ref: 'other-1', reason: 'x' },
    { kind: 'tombstone', target_ref: 'other-2', reason: 'x' },
    { kind: 'tombstone', target_ref: 'other-3', reason: 'x' },
  ], { signingKey })
  assertCode(() => evaluateHwm({ entries: fork, anchor: store.read(), anchorGuarantee: 'hardware-monotonic', signingKey }), 'HWM_HEAD_MISMATCH')

  // Refuses to lower HWM in a normal write.
  assertCode(() => store.write({ seq: 2, headHash: entries[1].record_hash, headSignature: entries[1].signature }), 'HWM_ROLLBACK_WRITE')
  // Refuses conflicting same-seq write.
  assertCode(() => store.write({ seq: 3, headHash: fork[2].record_hash, headSignature: fork[2].signature }), 'HWM_CONFLICT')

  // Anchor signature with a different key fails.
  const foreign = new HwmAnchorStore(hwmPath, { signingKey: otherKey, guarantee: 'hardware-monotonic' })
  assertCode(() => foreign.read(), 'HWM_SIGNATURE_INVALID')

  // Anchor tamper: modified payload -> signature fails; non-JSON -> corrupt.
  const saved = readFileSync(hwmPath, 'utf8')
  const tampered = JSON.parse(saved)
  tampered.seq = 1
  writeFileSync(hwmPath, JSON.stringify(tampered))
  assertCode(() => store.read(), 'HWM_SIGNATURE_INVALID')
  writeFileSync(hwmPath, '{not-json')
  assertCode(() => store.read(), 'HWM_CORRUPT')
  // A corrupt anchor is never silently overwritten by reconcile.
  assertCode(() => store.reconcile(entries), 'HWM_CORRUPT')
  writeFileSync(hwmPath, saved)

  // Plain file / reversible keychain cannot justify auto-backfill or even pass
  // when the ledger is ahead; the crash-lag vs anchor-rollback ambiguity fails closed.
  const untrustedPath = join(dir, 'untrusted.hwm')
  const untrusted = new HwmAnchorStore(untrustedPath, { signingKey, guarantee: 'file' })
  untrusted.initialize()
  assertCode(() => untrusted.reconcile(entries), 'HWM_AHEAD_UNTRUSTED_ANCHOR')
  assert.equal(untrusted.read().seq, 0)

  // At equal seq the untrusted anchor is still usable as a match check.
  untrusted.write({ seq: 3, headHash: entries[2].record_hash, headSignature: entries[2].signature })
  const ok = evaluateHwm({ entries, anchor: untrusted.read(), anchorGuarantee: 'file', signingKey })
  assert.equal(ok.status, 'OK')

  // reconcileHwm requires an anchor store when backfill is needed.
  const freshPath = join(dir, 'fresh.hwm')
  const fresh = new HwmAnchorStore(freshPath, { signingKey, guarantee: 'tpm-nv' })
  fresh.initialize()
  assertCode(() => reconcileHwm({ entries, anchor: fresh.read(), anchorGuarantee: 'tpm-nv', signingKey }), 'HWM_BACKFILL_NOT_PERFORMED')

  rmSync(dir, { recursive: true, force: true })
})

test('pre-restore check: tombstone/revocation merge, checkpoint binding and fail-closed cases', () => {
  const dir = tempDir('pre')
  const { signingKey } = makeKeys()
  const entries = buildLedgerChain(sampleEvents(), { signingKey })
  const now = Date.now()
  const cp = createTombstoneCheckpoint({
    ledgerSeq: 2,
    ledgerHeadHash: entries[1].record_hash,
    takenAt: now,
    signingKey,
  })
  const manifest = signedManifest({ tombstone_checkpoint: cp, subject_id: 's1' }, signingKey)

  const hwmPath = join(dir, 'ledger.hwm')
  const store = new HwmAnchorStore(hwmPath, { signingKey, guarantee: 'tpm-nv' })
  store.initialize()
  store.write({ seq: 3, headHash: entries[2].record_hash, headSignature: entries[2].signature })

  const check = preRestoreCheck({
    manifest,
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  })
  assert.equal(check.ok, true)
  assert.equal(check.ledgerSeq, 3)
  assert.equal(check.tombstones.length, 2)
  assert.equal(check.revocations.length, 1)
  assert.equal(check.hwm.status, 'OK')
  assert.deepEqual([...check.blockedIds].sort(), ['auth-1', 'mem-1', 'mem-2'])
  assert.equal(check.isFiltered({ id: 'mem-1' }), true)
  assert.equal(check.isFiltered({ id: 'mem-2' }), true)
  assert.equal(check.isFiltered({ id: 'derived-1', derived_from: ['mem-1'] }), true)
  assert.equal(check.isFiltered({ id: 'auth-1', capability: 'cap-x' }), true)
  assert.equal(check.isFiltered({ id: 'auth-2', capability: 'other' }), false)
  assert.equal(check.isFiltered({ id: 'mem-3', derived_from: ['mem-3'] }), false)
  assert.equal(check.isFiltered(null), true)
  const filtered = check.filterRecords([{ id: 'mem-1' }, { id: 'mem-3' }])
  assert.deepEqual(filtered.allowed, [{ id: 'mem-3' }])
  assert.deepEqual(filtered.filtered, [{ id: 'mem-1' }])

  // Checkpoint newer than ledger.
  const aheadCp = createTombstoneCheckpoint({ ledgerSeq: 5, takenAt: now, signingKey })
  assertCode(() => preRestoreCheck({
    manifest: signedManifest({ tombstone_checkpoint: aheadCp }, signingKey),
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'LEDGER_BEHIND_SNAPSHOT')

  // Checkpoint head hash does not match the chain entry.
  const badHeadCp = createTombstoneCheckpoint({ ledgerSeq: 2, ledgerHeadHash: 'f'.repeat(64), takenAt: now, signingKey })
  assertCode(() => preRestoreCheck({
    manifest: signedManifest({ tombstone_checkpoint: badHeadCp }, signingKey),
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'CHECKPOINT_HEAD_MISMATCH')

  // Missing/expired/tampered checkpoint.
  assertCode(() => preRestoreCheck({
    manifest: signedManifest({ tombstone_checkpoint: null }, signingKey),
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'CHECKPOINT_MISSING')
  const expiredCp = createTombstoneCheckpoint({ ledgerSeq: 2, ledgerHeadHash: entries[1].record_hash, takenAt: now - 30 * 24 * 3600 * 1000, signingKey })
  assertCode(() => preRestoreCheck({
    manifest: signedManifest({ tombstone_checkpoint: expiredCp }, signingKey),
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'CHECKPOINT_EXPIRED')
  const tamperedCp = { ...cp, ledger_seq: 1 }
  assertCode(() => preRestoreCheck({
    manifest: signedManifest({ tombstone_checkpoint: tamperedCp }, signingKey),
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'CHECKPOINT_SIGNATURE_INVALID')

  // Ledger unreadable.
  assertCode(() => preRestoreCheck({
    manifest,
    entries: null,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'LEDGER_UNREADABLE')

  // Ledger rollback relative to HWM (ledger 2, anchor 3).
  const rollbackEntries = entries.slice(0, 2)
  const rollbackManifest = signedManifest({
    tombstone_checkpoint: createTombstoneCheckpoint({
      ledgerSeq: 2,
      ledgerHeadHash: rollbackEntries[1].record_hash,
      takenAt: now,
      signingKey,
    }),
  }, signingKey)
  assertCode(() => preRestoreCheck({
    manifest: rollbackManifest,
    entries: rollbackEntries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'HWM_ROLLBACK')

  // Missing anchor.
  assertCode(() => preRestoreCheck({
    manifest,
    entries,
    anchor: null,
    anchorStore: null,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'HWM_MISSING')

  // Ledger ahead with untrusted anchor guarantee.
  const behindStore = new HwmAnchorStore(join(dir, 'behind.hwm'), { signingKey, guarantee: 'file' })
  behindStore.initialize()
  behindStore.write({ seq: 2, headHash: entries[1].record_hash, headSignature: entries[1].signature })
  assertCode(() => preRestoreCheck({
    manifest,
    entries,
    anchor: behindStore.read(),
    anchorGuarantee: 'file',
    signingKey,
    now,
  }), 'HWM_AHEAD_UNTRUSTED_ANCHOR')

  // Manifest signature check applies before anything else.
  const badManifest = { ...manifest, subject_id: 's2' }
  assertCode(() => preRestoreCheck({
    manifest: badManifest,
    entries,
    anchorStore: store,
    anchorGuarantee: 'tpm-nv',
    signingKey,
    now,
  }), 'MANIFEST_SIGNATURE_INVALID')

  // Repairable crash lag with trusted guarantee: ledger 3, anchor 2.
  const lagCp = createTombstoneCheckpoint({ ledgerSeq: 2, ledgerHeadHash: entries[1].record_hash, takenAt: now, signingKey })
  const lagCheck = preRestoreCheck({
    manifest: signedManifest({ tombstone_checkpoint: lagCp }, signingKey),
    entries,
    anchor: behindStore.read(),
    anchorGuarantee: 'tpm-nv',
    anchorStore: behindStore,
    signingKey,
    now,
  })
  assert.equal(lagCheck.ok, true)
  assert.equal(lagCheck.hwm.status, 'BACKFILLED')
  assert.equal(behindStore.read().seq, 3)

  rmSync(dir, { recursive: true, force: true })
})

test('restoreLifePackage fails closed before creating target and succeeds when everything verifies', () => {
  const dir = tempDir('restore')
  const { encryptionKey, signingKey } = makeKeys()
  const now = Date.now()
  const entries = buildLedgerChain(sampleEvents(), { signingKey })
  const checkpoint = createTombstoneCheckpoint({
    ledgerSeq: 2,
    ledgerHeadHash: entries[1].record_hash,
    takenAt: now,
    signingKey,
  })
  const sourcePath = join(dir, 'life.db')
  const packagePath = join(dir, 'backup.enc')
  writeFileSync(sourcePath, 'backup-payload')
  createLifePackage({
    sourcePath,
    destination: packagePath,
    encryptionKey,
    signingKey,
    manifest: { subject_id: 's1' },
    checkpoint,
    now,
  })
  const hwmPath = join(dir, 'ledger.hwm')
  const store = new HwmAnchorStore(hwmPath, { signingKey, guarantee: 'tpm-nv' })
  store.initialize()
  store.write({ seq: 3, headHash: entries[2].record_hash, headSignature: entries[2].signature })

  // HWM rollback: target must not be created.
  const deniedTarget = join(dir, 'denied.db')
  assertCode(() => restoreLifePackage({
    packagePath,
    targetPath: deniedTarget,
    encryptionKey,
    signingKey,
    entries: entries.slice(0, 2),
    anchor: store.read(),
    anchorGuarantee: 'tpm-nv',
    now,
  }), 'HWM_ROLLBACK')
  assert.equal(existsSync(deniedTarget), false)

  // Existing target is refused.
  const existingTarget = join(dir, 'exists.db')
  writeFileSync(existingTarget, 'keep')
  assertCode(() => restoreLifePackage({
    packagePath,
    targetPath: existingTarget,
    encryptionKey,
    signingKey,
    entries,
    anchor: store.read(),
    anchorGuarantee: 'tpm-nv',
    now,
  }), 'RESTORE_TARGET_EXISTS')
  assert.equal(readFileSync(existingTarget, 'utf8'), 'keep')

  // Success.
  const targetPath = join(dir, 'restored.db')
  const result = restoreLifePackage({
    packagePath,
    targetPath,
    encryptionKey,
    signingKey,
    entries,
    anchor: store.read(),
    anchorGuarantee: 'tpm-nv',
    now,
  })
  assert.equal(result.ok, true)
  assert.equal(readFileSync(targetPath, 'utf8'), 'backup-payload')
  assert.equal(statSync(targetPath).mode & 0o777, 0o600)
  assert.equal(result.check.tombstones.length, 2)

  rmSync(dir, { recursive: true, force: true })
})

test('manual HWM rebuild requires audit evidence and explicit rollback authorization', () => {
  const dir = tempDir('rebuild')
  const { signingKey } = makeKeys()
  const entries = buildLedgerChain(sampleEvents(), { signingKey })
  const hwmPath = join(dir, 'ledger.hwm')
  const store = new HwmAnchorStore(hwmPath, { signingKey, guarantee: 'tpm-nv' })
  store.initialize()
  store.write({ seq: 3, headHash: entries[2].record_hash, headSignature: entries[2].signature })

  // Simulate a lost/corrupt anchor (device replaced).
  writeFileSync(hwmPath, '{corrupt')
  assertCode(() => manualRebuildHwm({ anchorStore: store, entries, signingKey }), 'HWM_REBUILD_EVIDENCE_REQUIRED')
  assertCode(() => manualRebuildHwm({
    anchorStore: store,
    entries,
    signingKey,
    evidence: { bases: ['verified_backup'], scope: 'ledger' },
  }), 'HWM_REBUILD_AUDIT_REQUIRED')

  const audited = []
  const rebuilt = manualRebuildHwm({
    anchorStore: store,
    entries,
    signingKey,
    evidence: {
      bases: ['verified_backup'],
      scope: 'life/ledger',
      auditEventId: 'audit:hwm-rebuild-1',
      recordAudit(event) { audited.push(event) },
    },
    now: 123456,
  })
  assert.equal(rebuilt.status, 'REBUILT')
  assert.equal(audited.length, 1)
  assert.equal(audited[0].event, 'hwm_manual_rebuild')
  assert.equal(audited[0].toSeq, 3)
  assert.equal(audited[0].previousAnchorUnreadable, true)
  assert.equal(audited[0].auditEventId, 'audit:hwm-rebuild-1')
  assert.equal(store.read().seq, 3)
  assert.equal(store.read().head_hash, entries[2].record_hash)

  // A readable anchor is never lowered without explicit user authorization.
  assertCode(() => manualRebuildHwm({
    anchorStore: store,
    entries: entries.slice(0, 2),
    signingKey,
    evidence: {
      bases: ['verified_backup'],
      scope: 'life/ledger',
      auditEventId: 'audit:hwm-rebuild-2',
      recordAudit() {},
    },
  }), 'HWM_REBUILD_REFUSED')

  const lowered = manualRebuildHwm({
    anchorStore: store,
    entries: entries.slice(0, 2),
    signingKey,
    evidence: {
      bases: ['verified_backup', 'user_confirmed'],
      scope: 'life/ledger',
      authorizedRollback: true,
      authorizedBy: 'owner',
      auditEventId: 'audit:hwm-rebuild-3',
      recordAudit() {},
    },
    now: 123457,
  })
  assert.equal(lowered.status, 'REBUILT')
  assert.equal(lowered.audit.fromSeq, 3)
  assert.equal(lowered.audit.toSeq, 2)
  assert.equal(store.read().seq, 2)

  // A missing anchor can also be rebuilt only with evidence + audit.
  const freshPath = join(dir, 'fresh.hwm')
  const fresh = new HwmAnchorStore(freshPath, { signingKey, guarantee: 'tpm-nv' })
  assertCode(() => manualRebuildHwm({
    anchorStore: fresh,
    entries,
    signingKey,
    evidence: { bases: ['dual_anchor'], scope: 'life/ledger' },
  }), 'HWM_REBUILD_AUDIT_REQUIRED')
  const audited2 = []
  const freshRebuild = manualRebuildHwm({
    anchorStore: fresh,
    entries,
    signingKey,
    evidence: {
      bases: ['dual_anchor'],
      scope: 'life/ledger',
      auditEventId: 'audit:5',
      recordAudit(event) { audited2.push(event) },
    },
  })
  assert.equal(freshRebuild.status, 'REBUILT')
  assert.equal(fresh.read().seq, 3)
  assert.equal(audited2.length, 1)

  rmSync(dir, { recursive: true, force: true })
})
