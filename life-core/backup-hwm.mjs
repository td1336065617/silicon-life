/**
 * Backup encryption/signature + ledger high-water-mark (HWM) anti-rollback.
 *
 * Implements C-03 (LifePackage manifest), C-04 (T03 HWM/anti-rollback),
 * implementation doc 5.5 and NFR-05/NFR-07.
 *
 * This module is additive: it does NOT change the existing LifeStore.backupTo()
 * or Ledger implementation. Callers can wrap those with the helpers below.
 *
 * Security posture: every check fails closed by throwing BackupHwmError with a
 * stable `code`. Errors never include secret material.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { decryptBackup, encryptBackup } from './encryption.mjs'

export const GENESIS_HASH = '0'.repeat(64)
export const DEFAULT_CHECKPOINT_MAX_AGE_MS = 14 * 24 * 3600 * 1000
export const HWM_VERSION = 1
export const TRUSTED_ANCHOR_GUARANTEES = Object.freeze(['hardware-monotonic', 'tpm-nv', 'os-secure-store'])

const TRUSTED = new Set(TRUSTED_ANCHOR_GUARANTEES)
const HEX64 = /^[0-9a-f]{64}$/i

export class BackupHwmError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'BackupHwmError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details) {
  throw new BackupHwmError(code, message, details)
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function normalizeSecretKey(key, name) {
  if (!Buffer.isBuffer(key) && typeof key !== 'string') fail('INVALID_KEY', `${name} must be a Buffer or string`)
  const buffer = Buffer.isBuffer(key) ? key : Buffer.from(key, 'utf8')
  if (buffer.length < 32) fail('INVALID_KEY', `${name} must be at least 32 bytes`)
  return buffer
}

function hmacHex(data, key) {
  return createHmac('sha256', key).update(data).digest('hex')
}

function timingSafeEqualHex(expectedHex, actualHex) {
  if (typeof actualHex !== 'string' || !/^[0-9a-f]+$/i.test(actualHex)) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(actualHex, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

/** Deterministic JSON (sorted object keys), used for all signed/hashed payloads. */
function normalizeValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(normalizeValue)
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    out[key] = normalizeValue(value[key])
  }
  return out
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeValue(value))
}

export function isAntiRollbackGuaranteed(guarantee) {
  return typeof guarantee === 'string' && TRUSTED.has(guarantee)
}

/* -------------------------------------------------------------------------- */
/* Manifest signing                                                           */
/* -------------------------------------------------------------------------- */

function manifestSigningPayload(manifest) {
  const { signature: _signature, ...rest } = manifest
  return canonicalJson(rest)
}

export function signManifest(manifest, signingKey) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  return hmacHex(manifestSigningPayload(manifest), key)
}

export function verifyManifestSignature(manifest, signingKey) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!manifest || typeof manifest !== 'object') fail('MANIFEST_INVALID', 'manifest is not an object')
  const sig = manifest.signature
  if (!sig || sig.algorithm !== 'hmac-sha256' || typeof sig.value !== 'string') {
    fail('MANIFEST_SIGNATURE_INVALID', 'manifest signature missing or unsupported')
  }
  const expected = signManifest(manifest, key)
  if (!timingSafeEqualHex(expected, sig.value)) fail('MANIFEST_SIGNATURE_INVALID', 'manifest signature mismatch')
  return true
}

/* -------------------------------------------------------------------------- */
/* Tombstone checkpoint                                                       */
/* -------------------------------------------------------------------------- */

function checkpointSigningPayload(checkpoint) {
  const body = { ledger_seq: checkpoint.ledger_seq, taken_at: checkpoint.taken_at }
  if (checkpoint.ledger_head_hash !== undefined && checkpoint.ledger_head_hash !== null) {
    body.ledger_head_hash = checkpoint.ledger_head_hash
  }
  return canonicalJson(body)
}

/**
 * Create a signed tombstone checkpoint. The checkpoint is a merge/verification
 * hint only; it is never the deletion authority (C-03).
 */
export function createTombstoneCheckpoint({ ledgerSeq, ledgerHeadHash = null, takenAt = Date.now(), signingKey } = {}) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!Number.isSafeInteger(ledgerSeq) || ledgerSeq < 0) fail('CHECKPOINT_INVALID', 'ledgerSeq must be a non-negative integer')
  if (!Number.isFinite(takenAt)) fail('CHECKPOINT_INVALID', 'takenAt must be a finite number')
  if (ledgerHeadHash !== null && (typeof ledgerHeadHash !== 'string' || !HEX64.test(ledgerHeadHash))) {
    fail('CHECKPOINT_INVALID', 'ledgerHeadHash must be a 64-char hex string or null')
  }
  const checkpoint = {
    ledger_seq: ledgerSeq,
    taken_at: takenAt,
    ...(ledgerHeadHash ? { ledger_head_hash: ledgerHeadHash } : {}),
  }
  checkpoint.signature = hmacHex(checkpointSigningPayload(checkpoint), key)
  return checkpoint
}

export function verifyTombstoneCheckpoint(checkpoint, {
  signingKey,
  now = Date.now(),
  maxAgeMs = DEFAULT_CHECKPOINT_MAX_AGE_MS,
} = {}) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!checkpoint || typeof checkpoint !== 'object') fail('CHECKPOINT_MISSING', 'tombstone_checkpoint is missing')
  if (!Number.isSafeInteger(checkpoint.ledger_seq) || checkpoint.ledger_seq < 0) {
    fail('CHECKPOINT_INVALID', 'tombstone_checkpoint.ledger_seq is invalid')
  }
  if (!Number.isFinite(checkpoint.taken_at)) fail('CHECKPOINT_INVALID', 'tombstone_checkpoint.taken_at is invalid')
  if (typeof checkpoint.signature !== 'string') {
    fail('CHECKPOINT_SIGNATURE_INVALID', 'tombstone_checkpoint signature is missing')
  }
  const expected = hmacHex(checkpointSigningPayload(checkpoint), key)
  if (!timingSafeEqualHex(expected, checkpoint.signature)) {
    fail('CHECKPOINT_SIGNATURE_INVALID', 'tombstone_checkpoint signature mismatch')
  }
  if (maxAgeMs !== null && maxAgeMs !== Infinity) {
    if (now - checkpoint.taken_at > maxAgeMs) {
      fail('CHECKPOINT_EXPIRED', 'tombstone_checkpoint is older than the allowed maximum age', {
        ageMs: now - checkpoint.taken_at,
        maxAgeMs,
      })
    }
  }
  return checkpoint
}

/* -------------------------------------------------------------------------- */
/* Ledger hash chain                                                          */
/* -------------------------------------------------------------------------- */

function entryCore(entry) {
  const { record_hash: _recordHash, signature: _signature, ...core } = entry
  return core
}

export function computeLedgerEntryHash(entry) {
  return sha256Hex(canonicalJson(entryCore(entry)))
}

/**
 * Build a hash-chained ledger from raw events. Intended for tests/adapters;
 * the existing ledger.mjs is not modified.
 */
export function buildLedgerChain(events, { signingKey, startSeq = 1, prevHash = GENESIS_HASH } = {}) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!Array.isArray(events)) fail('LEDGER_UNREADABLE', 'events must be an array')
  if (!Number.isSafeInteger(startSeq) || startSeq < 1) fail('CHAIN_INVALID_SEQ', 'startSeq must be a positive integer')
  if (typeof prevHash !== 'string' || !HEX64.test(prevHash)) fail('CHAIN_INVALID_LINK', 'prevHash must be a 64-char hex string')
  let prev = prevHash
  return events.map((event, index) => {
    const seq = startSeq + index
    const core = {
      ...event,
      seq,
      prev_hash: prev,
    }
    delete core.record_hash
    delete core.signature
    const recordHash = computeLedgerEntryHash(core)
    const entry = {
      ...core,
      record_hash: recordHash,
      signature: hmacHex(recordHash, key),
    }
    prev = recordHash
    return entry
  })
}

/**
 * Verify seq continuity, prev_hash linkage, record_hash and signature.
 * Throws fail-closed on any mismatch.
 */
export function verifyLedgerChain(entries, { signingKey, startSeq = 1, prevHash = GENESIS_HASH } = {}) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!Array.isArray(entries)) fail('LEDGER_UNREADABLE', 'ledger entries are not readable')
  if (!Number.isSafeInteger(startSeq) || startSeq < 1) fail('CHAIN_INVALID_SEQ', 'startSeq must be a positive integer')
  if (typeof prevHash !== 'string' || !HEX64.test(prevHash)) fail('CHAIN_INVALID_LINK', 'prevHash must be a 64-char hex string')

  let expectedSeq = startSeq
  let expectedPrev = prevHash
  let lastSignature = null
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') fail('CHAIN_INVALID_ENTRY', 'ledger entry is not an object')
    if (entry.seq !== expectedSeq) {
      fail('CHAIN_INVALID_SEQ', `ledger seq gap: expected ${expectedSeq}, got ${entry.seq}`, { expectedSeq, actualSeq: entry.seq })
    }
    if (entry.prev_hash !== expectedPrev) {
      fail('CHAIN_INVALID_LINK', `ledger link mismatch at seq ${entry.seq}`, { seq: entry.seq })
    }
    const recomputed = computeLedgerEntryHash(entry)
    if (typeof entry.record_hash !== 'string' || entry.record_hash !== recomputed) {
      fail('CHAIN_HASH_MISMATCH', `ledger record_hash mismatch at seq ${entry.seq}`, { seq: entry.seq })
    }
    if (typeof entry.signature !== 'string' || !timingSafeEqualHex(hmacHex(recomputed, key), entry.signature)) {
      fail('CHAIN_SIGNATURE_INVALID', `ledger signature invalid at seq ${entry.seq}`, { seq: entry.seq })
    }
    expectedPrev = recomputed
    lastSignature = entry.signature
    expectedSeq += 1
  }
  return {
    ok: true,
    count: entries.length,
    seq: expectedSeq - 1,
    headHash: expectedPrev,
    headSignature: lastSignature,
  }
}

/* -------------------------------------------------------------------------- */
/* HWM anchor store                                                           */
/* -------------------------------------------------------------------------- */

/** Sign/verify an anchor object in isolation (used by store + pure checks). */
export function signAnchor({ seq, headHash = GENESIS_HASH, headSignature = null, updatedAt = Date.now() } = {}, signingKey) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!Number.isSafeInteger(seq) || seq < 0) fail('HWM_INVALID', 'anchor seq must be a non-negative integer')
  if (typeof headHash !== 'string' || !HEX64.test(headHash)) fail('HWM_INVALID', 'anchor headHash is invalid')
  if (seq > 0 && (typeof headSignature !== 'string' || !HEX64.test(headSignature))) {
    fail('HWM_INVALID', 'anchor headSignature is required for seq > 0')
  }
  const body = {
    version: HWM_VERSION,
    seq,
    head_hash: headHash,
    head_signature: seq > 0 ? headSignature : null,
    updated_at: updatedAt,
  }
  return { ...body, signature: hmacHex(canonicalJson(body), key) }
}

export function verifyAnchorObject(anchor, signingKey) {
  const key = normalizeSecretKey(signingKey, 'signingKey')
  if (!anchor || typeof anchor !== 'object') fail('HWM_CORRUPT', 'high-water anchor is missing or unreadable')
  if (anchor.version !== HWM_VERSION) fail('HWM_CORRUPT', `unsupported HWM anchor version: ${anchor.version}`)
  if (!Number.isSafeInteger(anchor.seq) || anchor.seq < 0) fail('HWM_CORRUPT', 'HWM anchor seq is invalid')
  if (typeof anchor.head_hash !== 'string' || !HEX64.test(anchor.head_hash)) fail('HWM_CORRUPT', 'HWM anchor head_hash is invalid')
  if (anchor.seq > 0 && (typeof anchor.head_signature !== 'string' || !HEX64.test(anchor.head_signature))) {
    fail('HWM_CORRUPT', 'HWM anchor head_signature is invalid')
  }
  if (typeof anchor.signature !== 'string') fail('HWM_SIGNATURE_INVALID', 'HWM anchor signature missing')
  const body = {
    version: anchor.version,
    seq: anchor.seq,
    head_hash: anchor.head_hash,
    head_signature: anchor.head_signature ?? null,
    updated_at: anchor.updated_at,
  }
  const expected = hmacHex(canonicalJson(body), key)
  if (!timingSafeEqualHex(expected, anchor.signature)) {
    fail('HWM_SIGNATURE_INVALID', 'HWM anchor signature mismatch')
  }
  return anchor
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

/**
 * Independent high-water anchor. Callers supply `guarantee` from the runtime
 * (not from the file) so an attacker cannot downgrade/upgrade it by editing
 * the anchor payload. Only trusted guarantees allow automatic backfill when
 * the ledger is ahead.
 */
export class HwmAnchorStore {
  constructor(path, { signingKey, guarantee = 'file', now = () => Date.now() } = {}) {
    if (typeof path !== 'string' || path.length === 0) fail('HWM_INVALID', 'anchor path is required')
    this.path = path
    this.signingKey = normalizeSecretKey(signingKey, 'signingKey')
    this.guarantee = guarantee
    this.now = now
  }

  exists() {
    return existsSync(this.path)
  }

  /** Create the initial seq=0 anchor. Refuses to clobber an existing anchor. */
  initialize() {
    if (existsSync(this.path)) return this.read()
    const anchor = signAnchor({ seq: 0, headHash: GENESIS_HASH, headSignature: null, updatedAt: this.now() }, this.signingKey)
    writeFileAtomic0600(this.path, JSON.stringify(anchor))
    return anchor
  }

  read() {
    if (!existsSync(this.path)) fail('HWM_MISSING', `high-water anchor missing: ${this.path}`)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      fail('HWM_CORRUPT', 'high-water anchor is not valid JSON')
    }
    return verifyAnchorObject(parsed, this.signingKey)
  }

  /**
   * Atomically advance the anchor (tmp -> fsync -> rename). Never decreases the
   * seq unless an explicitly supervised manual rebuild passes allowRollback.
   */
  write({ seq, headHash = GENESIS_HASH, headSignature = null, allowRollback = false, allowReplaceUnreadable = false } = {}) {
    let current = null
    if (existsSync(this.path)) {
      try {
        current = this.read() // corrupt/bad signature -> fail-closed unless an audited rebuild says otherwise
      } catch (error) {
        const unreadable = error instanceof BackupHwmError
          && ['HWM_CORRUPT', 'HWM_SIGNATURE_INVALID'].includes(error.code)
        if (!(allowReplaceUnreadable && unreadable)) throw error
      }
    }
    if (current) {
      if (seq < current.seq && !allowRollback) {
        fail('HWM_ROLLBACK_WRITE', `refusing to lower high-water from ${current.seq} to ${seq}`)
      }
      if (seq === current.seq) {
        if (headHash === current.head_hash && (headSignature ?? null) === (current.head_signature ?? null)) return current
        fail('HWM_CONFLICT', `conflicting anchor update at seq ${seq}`)
      }
    } else if (seq !== 0 && !allowRollback && !allowReplaceUnreadable) {
      fail('HWM_MISSING', 'high-water anchor missing; initialization alone may create seq 0')
    }
    const anchor = signAnchor({ seq, headHash, headSignature, updatedAt: this.now() }, this.signingKey)
    writeFileAtomic0600(this.path, JSON.stringify(anchor))
    return anchor
  }

  reconcile(entries) {
    return reconcileHwm({
      entries,
      anchor: this.read(),
      anchorGuarantee: this.guarantee,
      signingKey: this.signingKey,
      anchorStore: this,
      now: this.now(),
    })
  }
}

/* -------------------------------------------------------------------------- */
/* HWM anti-rollback evaluation                                               */
/* -------------------------------------------------------------------------- */

/**
 * Evaluate ledger against an independent high-water anchor.
 *
 * Returns status:
 *  - OK: ledger seq/head matches the anchor.
 *  - LEDGER_AHEAD_BACKFILL_REQUIRED: ledger ahead and anchor guarantee is
 *    trusted + chain verified; caller may reconcile/backfill atomically.
 * Every other state throws fail-closed.
 */
export function evaluateHwm({ entries, anchor, anchorGuarantee = 'file', signingKey, now = Date.now() } = {}) {
  void now
  if (!Array.isArray(entries)) fail('LEDGER_UNREADABLE', 'ledger entries are not readable')
  if (anchor === null || anchor === undefined) fail('HWM_MISSING', 'high-water anchor missing')
  verifyAnchorObject(anchor, signingKey)
  const chain = verifyLedgerChain(entries, { signingKey })

  if (chain.seq < anchor.seq) {
    fail('HWM_ROLLBACK', `ledger rollback rejected: ledger ${chain.seq} < high-water ${anchor.seq}`, {
      ledgerSeq: chain.seq,
      anchorSeq: anchor.seq,
    })
  }

  if (chain.seq === anchor.seq) {
    if (chain.headHash !== anchor.head_hash) {
      fail('HWM_HEAD_MISMATCH', 'ledger head hash does not match high-water anchor', {
        seq: chain.seq,
        expected: anchor.head_hash,
        actual: chain.headHash,
      })
    }
    if ((chain.headSignature ?? null) !== (anchor.head_signature ?? null)) {
      fail('HWM_HEAD_SIGNATURE_MISMATCH', 'ledger head signature does not match high-water anchor')
    }
    return {
      ok: true,
      status: 'OK',
      seq: chain.seq,
      headHash: chain.headHash,
      headSignature: chain.headSignature,
    }
  }

  // ledger is ahead of the anchor: prove the anchor commits to an entry that
  // is actually part of this ledger before considering a backfill.
  if (anchor.seq === 0) {
    if (anchor.head_hash !== GENESIS_HASH) fail('HWM_HEAD_MISMATCH', 'seq 0 anchor must use the genesis hash')
  } else {
    const anchorEntry = entries[anchor.seq - 1]
    if (!anchorEntry || anchorEntry.seq !== anchor.seq) {
      fail('HWM_HEAD_MISMATCH', 'high-water anchor has no matching ledger entry')
    }
    if (anchorEntry.record_hash !== anchor.head_hash || (anchorEntry.signature ?? null) !== (anchor.head_signature ?? null)) {
      fail('HWM_HEAD_MISMATCH', 'high-water anchor head does not match ledger entry')
    }
  }

  if (!isAntiRollbackGuaranteed(anchorGuarantee)) {
    fail(
      'HWM_AHEAD_UNTRUSTED_ANCHOR',
      `ledger (${chain.seq}) is ahead of high-water (${anchor.seq}) and anchor guarantee "${anchorGuarantee}" cannot distinguish crash lag from anchor rollback; fail-closed for manual audit`,
      { ledgerSeq: chain.seq, anchorSeq: anchor.seq, guarantee: anchorGuarantee },
    )
  }

  // Explicitly verify the suffix from anchorSeq+1 to the ledger head.
  verifyLedgerChain(entries.slice(anchor.seq), {
    signingKey,
    startSeq: anchor.seq + 1,
    prevHash: anchor.head_hash,
  })

  return {
    ok: true,
    status: 'LEDGER_AHEAD_BACKFILL_REQUIRED',
    seq: chain.seq,
    headHash: chain.headHash,
    headSignature: chain.headSignature,
    anchorSeq: anchor.seq,
    canAutoBackfill: true,
  }
}

/**
 * Reconcile HWM: backfill only when ledger is ahead, the anchor has an
 * anti-rollback guarantee, and the chain/signature verifies. Writes the anchor
 * with tmp+fsync+rename. A crash leaves either the old or new anchor; both are
 * re-evaluated safely on retry.
 */
export function reconcileHwm({
  entries,
  anchor,
  anchorGuarantee = 'file',
  signingKey,
  anchorStore = null,
  now = Date.now(),
} = {}) {
  const currentAnchor = anchor ?? (anchorStore ? anchorStore.read() : null)
  const result = evaluateHwm({ entries, anchor: currentAnchor, anchorGuarantee, signingKey, now })
  if (result.status === 'OK') return { ...result, backfilled: false, anchor: currentAnchor }
  if (!anchorStore) fail('HWM_BACKFILL_NOT_PERFORMED', 'ledger ahead and no anchor store supplied for backfill')
  const updated = anchorStore.write({ seq: result.seq, headHash: result.headHash, headSignature: result.headSignature })
  return { ...result, status: 'BACKFILLED', backfilled: true, previousSeq: currentAnchor.seq, anchor: updated }
}

/**
 * Human-supervised HWM rebuild. Never called automatically. Requires a durable
 * audit event and a documented basis. Refuses to lower a readable anchor
 * unless user_confirmed + authorizedRollback are explicitly supplied.
 */
export function manualRebuildHwm({
  anchorStore,
  entries,
  signingKey,
  evidence = {},
  now = Date.now(),
} = {}) {
  if (!anchorStore) fail('HWM_INVALID', 'anchorStore is required')
  if (!Array.isArray(entries)) fail('LEDGER_UNREADABLE', 'ledger entries are not readable')
  const chain = verifyLedgerChain(entries, { signingKey })

  const validBases = ['verified_backup', 'dual_anchor', 'user_confirmed']
  const bases = Array.isArray(evidence.bases) ? evidence.bases.filter((base) => validBases.includes(base)) : []
  if (bases.length === 0) {
    fail('HWM_REBUILD_EVIDENCE_REQUIRED', 'manual rebuild requires at least one recorded basis (verified_backup/dual_anchor/user_confirmed)')
  }
  if (typeof evidence.scope !== 'string' || evidence.scope.length === 0) {
    fail('HWM_REBUILD_EVIDENCE_REQUIRED', 'manual rebuild requires an explicit scope')
  }
  const hasAudit = Boolean(evidence.auditEventId || evidence.auditEvent)
  if (!hasAudit && typeof evidence.recordAudit !== 'function') {
    fail('HWM_REBUILD_AUDIT_REQUIRED', 'manual rebuild requires a recorded audit event')
  }

  let current = null
  let currentUnreadable = false
  try {
    current = anchorStore.read()
  } catch (error) {
    if (error instanceof BackupHwmError && ['HWM_MISSING', 'HWM_CORRUPT', 'HWM_SIGNATURE_INVALID'].includes(error.code)) {
      currentUnreadable = true
    } else {
      throw error
    }
  }
  const lowering = current && chain.seq < current.seq
  const conflicting = current && chain.seq === current.seq && chain.headHash !== current.head_hash
  if ((lowering || conflicting) && !(bases.includes('user_confirmed') && evidence.authorizedRollback === true)) {
    fail('HWM_REBUILD_REFUSED', 'refusing to lower or replace a readable high-water anchor without explicit user_confirmed rollback authorization')
  }

  const audit = {
    event: 'hwm_manual_rebuild',
    at: now,
    fromSeq: current ? current.seq : null,
    fromHead: current ? current.head_hash : null,
    toSeq: chain.seq,
    toHead: chain.headHash,
    previousAnchorUnreadable: currentUnreadable,
    bases,
    scope: evidence.scope,
    auditEventId: evidence.auditEventId ?? evidence.auditEvent?.id ?? null,
    authorizedBy: evidence.authorizedBy ?? null,
  }
  if (typeof evidence.recordAudit === 'function') {
    evidence.recordAudit(audit)
  }

  const anchor = anchorStore.write({
    seq: chain.seq,
    headHash: chain.headHash,
    headSignature: chain.headSignature,
    allowRollback: currentUnreadable || Boolean(lowering || conflicting),
    allowReplaceUnreadable: currentUnreadable,
  })
  return { status: 'REBUILT', audit, anchor }
}

/* -------------------------------------------------------------------------- */
/* LifePackage (encrypted + signed manifest)                                  */
/* -------------------------------------------------------------------------- */

function assertNoSecretMaterial(manifest, keys) {
  const forbiddenNames = new Set(['key', 'secret', 'private_key', 'privateKey', 'signing_key', 'encryption_key', 'backup_key'])
  const stack = [manifest]
  while (stack.length) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    for (const [name, child] of Object.entries(value)) {
      if (forbiddenNames.has(name)) fail('MANIFEST_SECRET_LEAK', `manifest must not contain secret field "${name}"`)
      stack.push(child)
    }
  }
  const text = JSON.stringify(manifest)
  for (const key of keys) {
    if (!Buffer.isBuffer(key)) continue
    if (text.includes(key.toString('hex')) || text.includes(key.toString('base64'))) {
      fail('MANIFEST_SECRET_LEAK', 'manifest contains raw key material')
    }
  }
}

function requireEncryptionKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) fail('INVALID_KEY', 'encryptionKey must be a 32-byte Buffer')
  return key
}

function manifestPathFor(packagePath) {
  return `${packagePath}.manifest.json`
}

/**
 * Create an encrypted LifePackage plus a signed manifest.
 * `checkpoint` is required (or pass ledgerSeq/ledgerHeadHash/takenAt to build).
 */
export function createLifePackage({
  sourcePath,
  destination,
  encryptionKey,
  signingKey,
  manifest = {},
  checkpoint,
  ledgerSeq,
  ledgerHeadHash = null,
  now = Date.now(),
} = {}) {
  const encKey = requireEncryptionKey(encryptionKey)
  const signKey = normalizeSecretKey(signingKey, 'signingKey')
  if (typeof sourcePath !== 'string' || typeof destination !== 'string') fail('INVALID_ARGS', 'sourcePath and destination are required')
  if (!existsSync(sourcePath)) fail('PACKAGE_SOURCE_MISSING', `source missing: ${sourcePath}`)
  if (existsSync(destination)) fail('PACKAGE_EXISTS', `destination already exists: ${destination}`)

  let cp = checkpoint
  if (!cp) {
    if (!Number.isSafeInteger(ledgerSeq)) fail('CHECKPOINT_MISSING', 'checkpoint (or ledgerSeq) is required')
    cp = createTombstoneCheckpoint({ ledgerSeq, ledgerHeadHash, takenAt: now, signingKey: signKey })
  } else {
    // A checkpoint in a new package must be authentic too; otherwise the
    // package could carry a forged checkpoint.
    verifyTombstoneCheckpoint(cp, { signingKey: signKey, now, maxAgeMs: null })
  }

  const encrypted = encryptBackup(sourcePath, destination, encKey)
  const ciphertext = readFileSync(destination)
  const checksum = sha256Hex(ciphertext)

  const excluded = Array.from(new Set([...(Array.isArray(manifest.excluded) ? manifest.excluded : []), 'keys', 'model-weights']))
  const built = {
    format_version: manifest.format_version ?? 1,
    schema_version: manifest.schema_version ?? 1,
    package_id: manifest.package_id ?? `life-package:${randomUUID()}`,
    subject_id: manifest.subject_id ?? 'default',
    snapshot_id: manifest.snapshot_id ?? checksum.slice(0, 16),
    created_at: manifest.created_at ?? now,
    reason: manifest.reason ?? 'manual',
    lineage: manifest.lineage ?? null,
    model_provider: manifest.model_provider ?? null,
    model_id: manifest.model_id ?? null,
    model_version: manifest.model_version ?? null,
    runtime_version: manifest.runtime_version ?? null,
    seed_version: manifest.seed_version ?? null,
    seed_hash: manifest.seed_hash ?? null,
    epoch: manifest.epoch ?? null,
    scope: manifest.scope ?? ['life.db', 'backups'],
    excluded,
    checksum: { algorithm: 'sha256', value: checksum, covers: 'ciphertext' },
    encryption: {
      algorithm: 'aes-256-gcm',
      format: 'LIFEENC1',
      key_id: manifest.encryption?.key_id ?? null,
    },
    tombstone_checkpoint: cp,
    retention_until: manifest.retention_until ?? null,
  }
  // Keep any extra caller-provided manifest fields (but never signature).
  for (const [name, value] of Object.entries(manifest)) {
    if (name === 'signature' || name in built) continue
    built[name] = value
  }
  assertNoSecretMaterial(built, [encKey, signKey])
  built.signature = { algorithm: 'hmac-sha256', value: signManifest(built, signKey) }

  const manifestPath = manifestPathFor(destination)
  writeFileSync(manifestPath, JSON.stringify(built, null, 2), { mode: 0o600 })
  chmodSync(manifestPath, 0o600)
  return { destination, manifestPath, manifest: built, encrypted }
}

/**
 * Verify a LifePackage and its signed manifest. Fail-closed on missing
 * manifest/package, bad signature, checksum mismatch, unknown encryption,
 * missing/expired/invalid tombstone checkpoint, or leaked key material.
 */
export function verifyLifePackage(packagePath, {
  encryptionKey,
  signingKey,
  now = Date.now(),
  maxCheckpointAgeMs = DEFAULT_CHECKPOINT_MAX_AGE_MS,
  expectedSubjectId = null,
} = {}) {
  const encKey = requireEncryptionKey(encryptionKey)
  const signKey = normalizeSecretKey(signingKey, 'signingKey')
  if (typeof packagePath !== 'string') fail('INVALID_ARGS', 'packagePath is required')
  if (!existsSync(packagePath)) fail('PACKAGE_MISSING', `package missing: ${packagePath}`)
  const manifestPath = manifestPathFor(packagePath)
  if (!existsSync(manifestPath)) fail('MANIFEST_MISSING', `manifest missing: ${manifestPath}`)

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    fail('MANIFEST_CORRUPT', 'manifest is not valid JSON')
  }
  verifyManifestSignature(manifest, signKey)
  assertNoSecretMaterial(manifest, [encKey, signKey])

  if (!Array.isArray(manifest.excluded) || !manifest.excluded.includes('keys')) {
    fail('MANIFEST_INVALID', 'manifest excluded scope must list keys')
  }
  if (manifest.encryption?.algorithm !== 'aes-256-gcm') {
    fail('ENCRYPTION_UNSUPPORTED', 'manifest encryption algorithm is missing or unsupported')
  }
  if (manifest.checksum?.algorithm !== 'sha256' || typeof manifest.checksum?.value !== 'string') {
    fail('MANIFEST_INVALID', 'manifest checksum is missing or unsupported')
  }
  if (manifest.retention_until !== null && manifest.retention_until !== undefined && now > manifest.retention_until) {
    fail('PACKAGE_RETENTION_EXPIRED', 'backup package retention has expired')
  }
  if (expectedSubjectId !== null && manifest.subject_id !== expectedSubjectId) {
    fail('MANIFEST_SUBJECT_MISMATCH', 'backup package subject does not match expected subject')
  }

  const actualChecksum = sha256Hex(readFileSync(packagePath))
  if (actualChecksum !== manifest.checksum.value) {
    fail('CHECKSUM_MISMATCH', 'encrypted package checksum mismatch (tampered or corrupt)')
  }
  verifyTombstoneCheckpoint(manifest.tombstone_checkpoint, { signingKey: signKey, now, maxAgeMs: maxCheckpointAgeMs })
  return { ok: true, manifest, packagePath, manifestPath, checksum: actualChecksum }
}

/* -------------------------------------------------------------------------- */
/* Pre-restore tombstone check and restore orchestration                      */
/* -------------------------------------------------------------------------- */

function parseEntryEvent(entry) {
  if (!entry || typeof entry !== 'object') return {}
  if (typeof entry.body === 'string') {
    try {
      const parsed = JSON.parse(entry.body)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ...parsed, ...entry }
    } catch {
      // Non-JSON body is opaque data, not an event description.
    }
  }
  return entry
}

function asArray(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string' && value.length > 0) return [value]
  return []
}

function extractTombstones(entries) {
  const tombstones = []
  const revocations = []
  const blockedIds = new Set()
  for (const entry of entries) {
    const event = parseEntryEvent(entry)
    const kind = event.kind
    const seq = entry.seq
    if (kind === 'tombstone') {
      // v0.9 audit fix: a tombstone may carry its deleted ids only in
      // `targets[]` (process-privacy purge / single deletes and the deletion
      // ledger write `target_ref` as a scope label like `processes:purge`).
      // Without reading `targets[]` those deletions were invisible to the
      // restore merge and an old snapshot could revive purged inferences.
      const ids = [...new Set([
        event.target_ref, event.targetRef, event.id,
        ...asArray(event.targets),
      ].filter((value) => typeof value === 'string' && value.length > 0))]
      const record = {
        seq,
        kind,
        targets: ids,
        scope: event.scope ?? null,
        derived_from: asArray(event.derived_from),
        at: event.recorded_at ?? event.at ?? null,
      }
      tombstones.push(record)
      for (const id of ids) blockedIds.add(id)
    } else if (kind === 'revocation') {
      const target = event.target_ref ?? event.targetRef ?? event.capability ?? null
      const record = {
        seq,
        kind,
        capability: event.capability ?? null,
        target_ref: target,
        scope: event.scope ?? null,
        recipient: event.recipient ?? null,
        expires_at: event.expires_at ?? null,
        at: event.recorded_at ?? event.at ?? null,
      }
      revocations.push(record)
      if (typeof target === 'string' && target.length > 0) blockedIds.add(target)
    }
  }
  return { tombstones, revocations, blockedIds }
}

/**
 * Mandatory pre-restore gate (C-04 step 3 + C-03 tombstone_checkpoint):
 *  - manifest + checkpoint must be present, signed and not expired;
 *  - ledger must be readable, chained, signed, and not behind the checkpoint;
 *  - independent HWM must match (or be safely reconcilable under a trusted
 *    anchor guarantee);
 *  - tombstones/revocations are merged first and exposed as filters.
 *
 * Fail-closed: any failure throws before anything is restored.
 */
export function preRestoreCheck({
  manifest,
  entries,
  anchor,
  anchorGuarantee = 'file',
  signingKey,
  anchorStore = null,
  now = Date.now(),
  maxCheckpointAgeMs = DEFAULT_CHECKPOINT_MAX_AGE_MS,
} = {}) {
  const signKey = normalizeSecretKey(signingKey, 'signingKey')
  if (!manifest || typeof manifest !== 'object') fail('MANIFEST_MISSING', 'manifest is required for restore')
  verifyManifestSignature(manifest, signKey)
  if (!Array.isArray(manifest.excluded) || !manifest.excluded.includes('keys')) {
    fail('MANIFEST_INVALID', 'manifest excluded scope must list keys')
  }
  const checkpoint = verifyTombstoneCheckpoint(manifest.tombstone_checkpoint, {
    signingKey: signKey,
    now,
    maxAgeMs: maxCheckpointAgeMs,
  })

  if (!Array.isArray(entries)) fail('LEDGER_UNREADABLE', 'governance ledger is not readable; restore refused')
  const chain = verifyLedgerChain(entries, { signingKey: signKey })
  if (chain.seq < checkpoint.ledger_seq) {
    fail('LEDGER_BEHIND_SNAPSHOT', `governance ledger (${chain.seq}) is behind snapshot checkpoint (${checkpoint.ledger_seq})`, {
      ledgerSeq: chain.seq,
      checkpointSeq: checkpoint.ledger_seq,
    })
  }
  if (checkpoint.ledger_head_hash) {
    if (checkpoint.ledger_seq === 0) {
      if (checkpoint.ledger_head_hash !== GENESIS_HASH) fail('CHECKPOINT_HEAD_MISMATCH', 'checkpoint head mismatch at genesis')
    } else {
      const cpEntry = entries[checkpoint.ledger_seq - 1]
      if (!cpEntry || cpEntry.seq !== checkpoint.ledger_seq || cpEntry.record_hash !== checkpoint.ledger_head_hash) {
        fail('CHECKPOINT_HEAD_MISMATCH', 'snapshot checkpoint does not match the governance ledger chain')
      }
    }
  }

  // HWM: require independent anchor; auto-backfill only with trusted guarantee
  // and an explicit anchor store.
  let currentAnchor = anchor
  if (currentAnchor === null || currentAnchor === undefined) {
    if (anchorStore) currentAnchor = anchorStore.read()
    else fail('HWM_MISSING', 'independent high-water anchor missing; restore refused')
  }
  const hwm = reconcileHwm({
    entries,
    anchor: currentAnchor,
    anchorGuarantee,
    signingKey: signKey,
    anchorStore,
    now,
  })

  const { tombstones, revocations, blockedIds } = extractTombstones(entries)
  const revoked = (record) => {
    if (!record || typeof record !== 'object') return false
    for (const rev of revocations) {
      if (rev.expires_at !== null && rev.expires_at !== undefined && now > rev.expires_at) continue
      const matchesCapability = rev.capability && record.capability === rev.capability
      const matchesTarget = rev.target_ref && (record.id === rev.target_ref || record.target_ref === rev.target_ref || record.grant_id === rev.target_ref)
      if (matchesCapability || matchesTarget) return true
    }
    return false
  }
  const isFiltered = (record) => {
    if (!record || typeof record !== 'object') return true // unknown record -> fail-closed filter
    const ids = [record.id, record.target_ref, record.targetRef].filter((value) => typeof value === 'string')
    if (ids.some((id) => blockedIds.has(id))) return true
    const lineage = asArray(record.derived_from)
    if (lineage.some((id) => blockedIds.has(id))) return true
    if (revoked(record)) return true
    return false
  }

  return {
    ok: true,
    checkpoint,
    ledgerSeq: chain.seq,
    ledgerHeadHash: chain.headHash,
    hwm,
    tombstones,
    revocations,
    blockedIds: [...blockedIds],
    isFiltered,
    filterRecords(records) {
      if (!Array.isArray(records)) fail('RESTORE_INPUT_INVALID', 'records must be an array')
      const allowed = []
      const filtered = []
      for (const record of records) (isFiltered(record) ? filtered : allowed).push(record)
      return { allowed, filtered }
    },
  }
}

/**
 * Full fail-closed restore: verify package -> pre-restore ledger/HWM/tombstone
 * gate -> decrypt. Nothing is written to targetPath unless every check passes.
 */
export function restoreLifePackage({
  packagePath,
  targetPath,
  encryptionKey,
  signingKey,
  entries,
  anchor,
  anchorGuarantee = 'file',
  anchorStore = null,
  now = Date.now(),
  maxCheckpointAgeMs = DEFAULT_CHECKPOINT_MAX_AGE_MS,
  expectedSubjectId = null,
} = {}) {
  const encKey = requireEncryptionKey(encryptionKey)
  const signKey = normalizeSecretKey(signingKey, 'signingKey')
  if (typeof targetPath !== 'string') fail('INVALID_ARGS', 'targetPath is required')
  if (existsSync(targetPath)) fail('RESTORE_TARGET_EXISTS', `restore target already exists: ${targetPath}`)

  const verified = verifyLifePackage(packagePath, {
    encryptionKey: encKey,
    signingKey: signKey,
    now,
    maxCheckpointAgeMs,
    expectedSubjectId,
  })
  const check = preRestoreCheck({
    manifest: verified.manifest,
    entries,
    anchor,
    anchorGuarantee,
    signingKey: signKey,
    anchorStore,
    now,
    maxCheckpointAgeMs,
  })
  const decrypted = decryptBackup(packagePath, targetPath, encKey)
  return {
    ok: true,
    targetPath,
    hash: sha256Hex(readFileSync(targetPath)),
    manifest: verified.manifest,
    check,
    decrypted,
  }
}
