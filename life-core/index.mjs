import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

import { runMigrations, normalizeConfidence, normalizeLegacyCandidateConfidence, CONFIDENCE_LEVELS, CURRENT_SCHEMA_VERSION } from './migrations.mjs'
import { buildIndexText, buildFtsQuery, contentHash, normalizeKind } from './text-index.mjs'
import * as documents from './documents.mjs'
import * as graph from './graph.mjs'
import {
  validateMemoryEntry, normalizeEvidenceRefs, dedupeEpisodeIds, MEMORY_ENTRY_KINDS,
  validateSleepConsolidationReceipt, validateSleepPreimage, preimageSha256,
} from './contracts-v08.mjs'
import { collectTombstoneTargets } from './consolidation-conflicts.mjs'
import { mergeGuards, normalizeGuard } from './recall-guard.mjs'
import { assertDeleteAuthorization, DeleteInventoryError } from './delete-inventory.mjs'
import { Ledger } from './ledger.mjs'
import { detachHabitEvidence, parseHabitSidecar } from './habit-strength.mjs'
import { deleteEpisodeGistsForEpisode } from './episode-gists.mjs'
import { listPeople, getPerson, findPersonByExternal, getOwner, upsertPerson, setPersonOwner, deletePerson, resolvePersonBySpeaker, ensurePersonForSpeaker, prunePeople } from './people.mjs'
import { bandForWeight, DEFAULT_WEIGHT } from './people-rules.mjs'
import { getSessionMemoryMode, setSessionMemoryMode, clearSessionMemoryMode, listSessionMemoryModes, isValidSessionMemoryMode } from './session-modes.mjs'

export { normalizeConfidence, CONFIDENCE_LEVELS }

const AUTH_WILDCARD_TOKENS = new Set(['*', 'all', 'any', 'global', 'unbounded', 'everything'])

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasAuthWildcard(value) {
  if (typeof value === 'string') return AUTH_WILDCARD_TOKENS.has(value.trim().toLowerCase())
  if (Array.isArray(value)) return value.some(hasAuthWildcard)
  if (isPlainRecord(value)) {
    return Object.entries(value).some(([key, item]) =>
      (['all', 'any', 'wildcard', 'unlimited', 'everything', 'unbounded'].includes(key.toLowerCase()) && item === true)
      || hasAuthWildcard(item))
  }
  return false
}

function stableAuthJson(value) {
  if (Array.isArray(value)) return value.map(stableAuthJson)
  if (isPlainRecord(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableAuthJson(value[key])
    return out
  }
  return value
}

function authValueMatches(granted, requested) {
  if (Array.isArray(granted)) {
    if (Array.isArray(requested)) {
      return requested.every((item) => granted.some((entry) =>
        JSON.stringify(stableAuthJson(entry)) === JSON.stringify(stableAuthJson(item))))
    }
    return granted.some((entry) => JSON.stringify(stableAuthJson(entry)) === JSON.stringify(stableAuthJson(requested)))
  }
  return JSON.stringify(stableAuthJson(granted)) === JSON.stringify(stableAuthJson(requested))
}

function authScopeCovers(granted, requested) {
  if (!isPlainRecord(granted) || !isPlainRecord(requested)) return false
  for (const [key, value] of Object.entries(requested)) {
    if (!Object.hasOwn(granted, key)) return false
    if (!authValueMatches(granted[key], value)) return false
  }
  return true
}

function jsonText(value, fallback = '[]') {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return fallback
  try { return JSON.stringify(value) } catch { return fallback }
}

function parseJsonArrayField(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch { return [] }
}

/** v0.9 C-18: the four self-state layers, in injection order. */
export const SELF_STATE_LAYERS = Object.freeze(['narrative', 'slow', 'mid', 'fast'])

const MEMORY_ENTRY_COLUMNS = Object.freeze([
  'id', 'subject_id', 'kind', 'content', 'content_hash', 'status', 'tier', 'derivation', 'injectable',
  'confidence', 'importance', 'strength', 'recall_count', 'unique_query_count', 'last_recalled_at',
  'usage_signal_count', 'last_usage_signal_at', 'usage_score',
  'evidence_refs_json', 'source_envelope_id', 'supersedes_json', 'superseded_by', 'merged_into',
  'valid_from', 'valid_to', 'version', 'created_at', 'updated_at',
])

function invalidMemoryEntry(errors) {
  const error = new Error(`INVALID_MEMORY_ENTRY: ${errors.join('; ')}`)
  error.code = 'INVALID_MEMORY_ENTRY'
  error.errors = errors
  return error
}

const EMBEDDING_OWNER_TYPES = new Set(['episode', 'memory_entry'])
const EMBEDDING_META_STATUSES = new Set(['ready', 'rebuild_required', 'rebuilding', 'disabled'])

const SLEEP_RUN_COLUMNS = Object.freeze([
  'run_id', 'subject_id', 'epoch', 'run_key', 'status', 'window_start', 'window_end', 'cursor_json',
  'watermark_before', 'watermark_after', 'old_ids_json', 'new_ids_json', 'model_attempts_json', 'conflicts_json',
  'phases_json', 'input_json', 'gates_json', 'decisions_json', 'rejected_json', 'proposed_merges_json',
  'preimage_id', 'before_count', 'after_count', 'loss_fraction', 'fallback_used', 'lease_epoch', 'budget_json',
  'started_at', 'finished_at', 'error',
])
const SLEEP_PREIMAGE_COLUMNS = Object.freeze([
  'id', 'subject_id', 'run_id', 'scope', 'old_ids_json', 'new_ids_json', 'versions_json', 'watermark_json',
  'cursor_json', 'snapshot_json', 'entry_count', 'sha256', 'created_at', 'expires_at',
])

function embeddingError(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

function embeddingDim(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0 || n > 65536) {
    throw embeddingError('EMBED_BAD_VECTOR', `invalid embedding dim: ${value}`)
  }
  return n
}

/**
 * Encode a vector as float32 little-endian BLOB. Accepts a Float32Array or a
 * plain number array of length `dim`, or a Buffer/Uint8Array already in BLOB
 * form whose byte length must be exactly `dim * 4`.
 */
function vectorToBlob(vector, dim) {
  const size = embeddingDim(dim)
  if (Buffer.isBuffer(vector) || vector instanceof Uint8Array) {
    if (vector.byteLength !== size * 4) {
      throw embeddingError('EMBED_BAD_VECTOR', `BLOB length ${vector.byteLength} != dim*4 (${size * 4})`)
    }
    return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
  }
  if (vector === null || vector === undefined || typeof vector.length !== 'number') {
    throw embeddingError('EMBED_BAD_VECTOR', 'vector must be an array-like of numbers')
  }
  if (vector.length !== size) {
    throw embeddingError('EMBED_BAD_VECTOR', `vector dimension ${vector.length} != ${size}`)
  }
  const blob = Buffer.allocUnsafe(size * 4)
  let sum = 0
  for (let index = 0; index < size; index += 1) {
    const value = vector[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw embeddingError('EMBED_BAD_VECTOR', `vector[${index}] is not a finite number`)
    }
    sum += value * value
    blob.writeFloatLE(value, index * 4)
  }
  if (!(sum > 0)) throw embeddingError('EMBED_BAD_VECTOR', 'vector must not be all-zero')
  return blob
}

/** Decode a float32 LE BLOB; strict byte length check `dim * 4`. */
function blobToVector(blob, dim) {
  const size = embeddingDim(dim)
  if (blob === null || blob === undefined) {
    throw embeddingError('EMBED_BAD_VECTOR', 'stored vector BLOB is missing')
  }
  const bytes = Buffer.isBuffer(blob)
    ? blob
    : (blob instanceof Uint8Array
      ? Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
      : (blob instanceof ArrayBuffer ? Buffer.from(blob) : null))
  if (!bytes) throw embeddingError('EMBED_BAD_VECTOR', 'stored vector is not a BLOB')
  if (bytes.byteLength !== size * 4) {
    throw embeddingError('EMBED_BAD_VECTOR', `stored BLOB length ${bytes.byteLength} != dim*4 (${size * 4})`)
  }
  const out = new Float32Array(size)
  let sum = 0
  for (let index = 0; index < size; index += 1) {
    const value = bytes.readFloatLE(index * 4)
    if (!Number.isFinite(value)) {
      throw embeddingError('EMBED_BAD_VECTOR', `stored vector[${index}] is not finite`)
    }
    out[index] = value
    sum += value * value
  }
  if (!(sum > 0)) throw embeddingError('EMBED_BAD_VECTOR', 'stored vector is all-zero')
  return out
}

/** v1.0 batch 2: stable store-level error for context tags / vocab / guards. */
export class ContextStoreError extends Error {
  constructor(code, message = '', details = {}) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'ContextStoreError'
    this.code = code
    this.details = details
  }
}

const CONTEXT_DIM_VALUES = Object.freeze(['topic', 'entity', 'scene', 'state', 'time_band'])
const CONTEXT_SOURCE_VALUES = Object.freeze(['owner', 'rule', 'process', 'import'])
const CONTEXT_OWNER_KIND_VALUES = Object.freeze(['memory_entry', 'episode', 'entity'])
const GUARD_POLICY_VALUES = Object.freeze(['never_mention', 'private'])
const CONTEXT_MAX_ACTIVE_TAGS = 12
const CONTEXT_VALUE_MAX_CHARS = 40
const CONTEXT_MAX_VOCAB = 500
const CONTEXT_MAX_GROUPS = 100
const CONTEXT_MAX_OWNERS = 25
const GUARD_ID_PREFIX = 'guard:'

function contextTagHash(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, 32)
}

export class LifeStore {
  /**
   * Open a life-core database. Every open goes through the versioned migration
   * runner (NFR-13): pre-check → encrypted backup (when upgrading an existing
   * database) → per-version DDL/backfill in a transaction → v4 post-check.
   *
   * @param {string} [path=':memory:']
   * @param {object} [options]
   * @param {Buffer|string} [options.backupKey] 32-byte pre-migration backup key
   * @param {string} [options.backupDir] default: <db dir>/backups
   * @param {boolean} [options.backup=true] set false to skip the encrypted backup (tests only)
   * @param {{assertHeld:Function}} [options.lease] WriterLease held by the caller
   * @param {object} [options.migration] same options nested under one key
   */
  constructor(path = ':memory:', options = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.path = path
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec('PRAGMA foreign_keys=ON')
    this.db.exec('PRAGMA journal_mode=WAL')
    // A5 (v0.8 audit): when another connection holds the write lock (a CLI
    // maintenance run, a backup, a stale writer), wait briefly instead of
    // failing the very first statement with SQLITE_BUSY.
    try { this.db.exec('PRAGMA busy_timeout = 5000') } catch { /* runtime without busy_timeout */ }
    const migrationOptions = options.migration ?? {}
    this.migration = runMigrations({
      db: this.db,
      dbPath: path === ':memory:' ? null : path,
      targetVersion: options.targetVersion ?? migrationOptions.targetVersion,
      backup: options.backup ?? migrationOptions.backup ?? true,
      backupKey: options.backupKey ?? migrationOptions.backupKey,
      backupDir: options.backupDir ?? migrationOptions.backupDir,
      lease: options.lease ?? migrationOptions.lease,
      assertHeld: options.assertHeld ?? migrationOptions.assertHeld,
      embedModel: options.embedModel ?? migrationOptions.embedModel,
      embedDim: options.embedDim ?? migrationOptions.embedDim,
      now: options.now ?? migrationOptions.now,
    })
    // Runtime backfill kept from the pre-v0.8 constructor: an older process
    // (or an imported legacy row) can still write text confidence values into
    // this database after v3 ran. Idempotent; touches only invalid rows.
    normalizeLegacyCandidateConfidence(this.db)
    // G1 (v0.8 audit): an older v3 writer can still write episodes into a v4
    // database without maintaining `episodes_fts_tokens` (and delete rows
    // without removing their tokens), which would silently hide new memories
    // from searchEpisodes(). Repair the derived lexical indexes on open when —
    // and only when — drift is detected; a clean database performs one cheap
    // COUNT probe and no write.
    this.ftsDriftRepair = null
    try { this.ftsDriftRepair = this.repairFtsDriftIfNeeded() } catch { this.ftsDriftRepair = null }
  }

  transaction(fn) {
    // Nested calls join the caller's transaction (SQLite has no nested
    // BEGIN); this lets helpers such as setEmbeddingMeta declare their own
    // "inside a transaction" guarantee without breaking an atomic switch.
    if ((this._txDepth ?? 0) > 0) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this._txDepth = 1
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
    finally { this._txDepth = 0 }
  }

  addSubject(id, name) {
    this.db.prepare('INSERT OR IGNORE INTO subjects(id, name, created_at) VALUES (?, ?, ?)').run(id, name, Date.now())
  }

  hashRecord(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex')
  }

  recordAudit(subjectId, event, payload = {}) {
    const id = `audit:${randomUUID()}`
    this.db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, subjectId, event, JSON.stringify(payload), Date.now())
    return id
  }

  attachGovernance(ledger) {
    this.governance = ledger
    return this
  }

  listAudit(subjectId, limit = 100) {
    return this.db.prepare('SELECT * FROM audit_log WHERE subject_id = ? ORDER BY created_at DESC LIMIT ?').all(subjectId, limit)
  }

  exportAudit(subjectId, limit = 1000) {
    return this.listAudit(subjectId, limit).map((row) => ({ ...row, payload: JSON.parse(row.payload_json ?? '{}') }))
  }

  getGenesis(subjectId) {
    const row = this.db.prepare('SELECT * FROM genesis_records WHERE subject_id = ?').get(subjectId)
    return row ? { ...row, initial_permissions: JSON.parse(row.initial_permissions_json), backup_policy: JSON.parse(row.backup_policy_json) } : null
  }

  createGenesis(record) {
    if (this.getGenesis(record.subjectId)) throw new Error('genesis record already exists')
    const body = { ...record }
    const hash = this.hashRecord(body)
    this.db.prepare(`INSERT INTO genesis_records
      (subject_id, schema_version, born_at, created_by, host, model_provider, model_id, model_version, runtime_version,
       seed_version, seed_hash, initial_permissions_json, backup_policy_json, parent_id, generation, record_hash, signature)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.subjectId, record.schemaVersion ?? 1, record.bornAt ?? Date.now(), record.createdBy ?? 'owner',
      record.host ?? 'local', record.modelProvider ?? null, record.modelId ?? null, record.modelVersion ?? null,
      record.runtimeVersion ?? null, record.seedVersion ?? 'v1', record.seedHash ?? '', JSON.stringify(record.initialPermissions ?? {}),
      JSON.stringify(record.backupPolicy ?? {}), record.parentId ?? null, record.generation ?? 0, hash, record.signature ?? null)
    return { subjectId: record.subjectId, recordHash: hash }
  }

  ensureGenesis(record) {
    return this.getGenesis(record.subjectId) ?? this.createGenesis(record)
  }

  getIdentityContract(subjectId) {
    const row = this.db.prepare('SELECT * FROM identity_contracts WHERE subject_id = ? ORDER BY version DESC LIMIT 1').get(subjectId)
    if (!row) return null
    return {
      ...row,
      constitution_core: JSON.parse(row.constitution_core_json), must_keep: JSON.parse(row.must_keep_json),
      may_change: JSON.parse(row.may_change_json), voice_and_name: JSON.parse(row.voice_and_name_json),
      change_policy: JSON.parse(row.change_policy_json),
    }
  }

  createIdentityContract(contract) {
    if (!this.getGenesis(contract.subjectId)) throw new Error('genesis required')
    const latest = this.getIdentityContract(contract.subjectId)
    const version = (latest?.version ?? 0) + 1
    const body = {
      contractId: contract.contractId ?? `identity:${contract.subjectId}:v${version}`,
      subjectId: contract.subjectId, version,
      status: contract.status ?? 'active',
      constitutionCore: contract.constitutionCore ?? ['安全', '诚实', '非伤害', '边界'],
      mustKeep: contract.mustKeep ?? [], mayChange: contract.mayChange ?? ['diary', 'selfState'],
      voiceAndName: contract.voiceAndName ?? {}, changePolicy: contract.changePolicy ?? { coreChange: 'owner-approval' },
      approvedBy: contract.approvedBy ?? null, auditRef: contract.auditRef ?? null,
      previousVersionHash: latest?.contract_hash ?? null,
    }
    if (latest) {
      const coreChanged = JSON.stringify(body.constitutionCore) !== JSON.stringify(latest.constitution_core)
      const mustChanged = JSON.stringify(body.mustKeep) !== JSON.stringify(latest.must_keep)
      if (coreChanged || mustChanged) {
        if (!body.approvedBy || /model|worker|system/i.test(body.approvedBy) || !body.auditRef) {
          throw new Error('identity core/must_keep change requires owner approval and audit_ref')
        }
      }
    }
    const hash = this.hashRecord(body)
    this.db.prepare(`INSERT INTO identity_contracts
      (contract_id, subject_id, version, status, constitution_core_json, must_keep_json, may_change_json,
       voice_and_name_json, change_policy_json, previous_version_hash, approved_by, audit_ref, contract_hash, signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      body.contractId, body.subjectId, version, body.status, JSON.stringify(body.constitutionCore),
      JSON.stringify(body.mustKeep), JSON.stringify(body.mayChange), JSON.stringify(body.voiceAndName),
      JSON.stringify(body.changePolicy), body.previousVersionHash, body.approvedBy, body.auditRef,
      hash, contract.signature ?? null, Date.now())
    if (latest && latest.status === 'active') {
      this.db.prepare('UPDATE identity_contracts SET status = ? WHERE contract_id = ?').run('superseded', latest.contract_id)
    }
    return { contractId: body.contractId, version, contractHash: hash }
  }

  ensureIdentityContract(subjectId) {
    const existing = this.getIdentityContract(subjectId)
    if (existing) return existing
    this.createIdentityContract({ subjectId, approvedBy: 'system:seed' })
    return this.getIdentityContract(subjectId)
  }

  /* ---- v2.35.0: people（人物档案；谁在跟它说话）---- */
  listPeople(subjectId = 'default') { return listPeople(this.db, { subjectId }) }
  getPerson(id, subjectId = 'default') { return getPerson(this.db, { id, subjectId }) }
  findPersonByExternal(subjectId, externalId) { return findPersonByExternal(this.db, { subjectId, externalId }) }
  getPersonOwner(subjectId = 'default') { return getOwner(this.db, { subjectId }) }
  upsertPerson(input = {}) { return upsertPerson(this.db, input) }
  setPersonOwner(id, subjectId = 'default') { return setPersonOwner(this.db, { id, subjectId }) }
  deletePerson(id, subjectId = 'default') { return deletePerson(this.db, { id, subjectId }) }
  resolvePersonBySpeaker(subjectId, speakerId) { return resolvePersonBySpeaker(this.db, { subjectId, speakerId }) }
  ensurePersonForSpeaker(input = {}) { return ensurePersonForSpeaker(this.db, input) }
  prunePeople(input = {}) { return prunePeople(this.db, input) }
  /* ---- v2.58.0: session_memory_modes（会话级记忆档位：long/work/all）---- */
  getSessionMemoryMode(sessionId, subjectId = 'default') { return getSessionMemoryMode(this.db, { subjectId, sessionId }) }
  setSessionMemoryMode(input = {}) { return setSessionMemoryMode(this.db, input) }
  clearSessionMemoryMode(sessionId, subjectId = 'default') { return clearSessionMemoryMode(this.db, { subjectId, sessionId }) }
  listSessionMemoryModes(subjectId = 'default', options = {}) { return listSessionMemoryModes(this.db, { subjectId, ...options }) }

  getLifecycle(subjectId) {
    return this.db.prepare('SELECT * FROM lifecycle_states WHERE subject_id = ?').get(subjectId) ?? null
  }

  initLifecycle(subjectId) {
    const existing = this.getLifecycle(subjectId)
    if (existing) return existing
    this.db.prepare(`INSERT INTO lifecycle_states
      (subject_id, state, epoch, last_transition_at, last_transition_by, write_authority)
      VALUES (?, 'seed', 1, ?, 'system:seed', ?)`).run(subjectId, Date.now(), randomUUID())
    return this.getLifecycle(subjectId)
  }

  transitionLifecycle(subjectId, toState, {
    by = 'owner', authorizationRef = null, reason = null, missingSegment = null, interruptionNotice = null, parentId = null,
    sessionRef = null, epoch = null, scope = null, targets = null, idempotencyKey = null,
  } = {}) {
    const current = this.getLifecycle(subjectId) ?? this.initLifecycle(subjectId)
    const allowed = {
      seed: ['active'], active: ['paused', 'archived', 'retired', 'deleted'],
      paused: ['active', 'archived', 'retired', 'deleted'], archived: ['active', 'deleted'],
      retired: ['active', 'deleted'], deleted: [],
    }
    if (!allowed[current.state]?.includes(toState)) throw new Error(`invalid lifecycle transition: ${current.state} -> ${toState}`)
    const highRisk = toState === 'retired' || toState === 'deleted' || (toState === 'active' && current.state !== 'seed')
    if (highRisk) {
      if (!authorizationRef) throw new Error('authorization_ref required for high-risk transition')
      // With an attached governance ledger the authorization is hard-bound to the
      // execution context: session and epoch are mandatory, and every supplied
      // scope/targets/idempotencyKey value is revalidated against the grant.
      if (this.governance) {
        if (typeof sessionRef !== 'string' || sessionRef.trim() === '' || !Number.isSafeInteger(epoch)) {
          throw new Error('authorization_ref requires execution sessionRef and epoch')
        }
        if (epoch !== current.epoch) {
          throw new Error('authorization_ref invalid: execution epoch does not match lifecycle epoch')
        }
      }
      if (!this.isAuthorizationValid(authorizationRef, {
        subjectId, action: toState, now: Date.now(), sessionRef, epoch, scope, targets, idempotencyKey,
      })) {
        throw new Error('authorization_ref invalid, expired or revoked')
      }
    }
    const nextEpoch = (current.state === 'archived' || current.state === 'retired') && toState === 'active' ? current.epoch + 1 : current.epoch
    const authority = randomUUID()
    this.transaction(() => {
      this.db.prepare(`UPDATE lifecycle_states SET state = ?, epoch = ?, last_transition_at = ?, last_transition_by = ?,
        superseded_by = ?, missing_segment = ?, parent_id = ?, write_authority = ?, authorization_ref = ?, interruption_notice = ?
        WHERE subject_id = ?`).run(toState, nextEpoch, Date.now(), by, null, missingSegment, parentId ?? current.parent_id,
        authority, authorizationRef, interruptionNotice, subjectId)
      this.db.prepare(`INSERT INTO lifecycle_transitions (id, subject_id, from_state, to_state, epoch, at, by, authorization_ref, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`lifecycle:${randomUUID()}`, subjectId, current.state, toState, nextEpoch, Date.now(), by, authorizationRef, reason)
    })
    this.appendStateVersion({ subjectId, entityType: 'lifecycle', entityId: subjectId, diff: { from: current.state, to: toState, epoch: nextEpoch }, sourceRef: authorizationRef })
    return { subjectId, from: current.state, to: toState, epoch: nextEpoch, writeAuthority: authority, authorizationRef }
  }

  ensureLifecycle(subjectId) {
    const current = this.getLifecycle(subjectId) ?? this.initLifecycle(subjectId)
    if (current.state === 'seed') {
      this.transitionLifecycle(subjectId, 'active', { by: 'system:seed', reason: 'initial activation' })
      return this.getLifecycle(subjectId)
    }
    return current
  }

  bootstrapLifecycle(subjectId, { seedBackupDir = null } = {}) {
    const current = this.getLifecycle(subjectId) ?? this.initLifecycle(subjectId)
    if (current.state !== 'seed') return { lifecycle: current, seedBackup: null }
    let seedBackup = null
    if (seedBackupDir) {
      seedBackup = join(seedBackupDir, `seed-${Date.now()}.db`)
      this.backupTo(seedBackup)
      this.writeBackupManifest(seedBackup, { subjectId, reason: 'seed' })
    }
    this.transitionLifecycle(subjectId, 'active', { by: 'system:seed', reason: 'seed backup completed' })
    return { lifecycle: this.getLifecycle(subjectId), seedBackup }
  }

  hasFirstDayDisclosure(subjectId) {
    return this.db.prepare("SELECT 1 AS found FROM audit_log WHERE subject_id = ? AND event = 'first_day_disclosure' LIMIT 1").get(subjectId) !== undefined
  }

  markFirstDayDisclosure(subjectId) {
    this.recordAudit(subjectId, 'first_day_disclosure', { at: Date.now() })
  }

  recoverLifecycle(subjectId, {
    authorizationRef, missingSegment = null, interruptionNotice = null,
    sessionRef = null, epoch = null, scope = null, targets = null, idempotencyKey = null,
  } = {}) {
    const current = this.getLifecycle(subjectId)
    if (!current) throw new Error('lifecycle missing')
    if (!authorizationRef) throw new Error('authorization_ref invalid, expired or revoked')
    if (this.governance) {
      if (typeof sessionRef !== 'string' || sessionRef.trim() === '' || !Number.isSafeInteger(epoch)) {
        throw new Error('authorization_ref requires execution sessionRef and epoch')
      }
      if (epoch !== current.epoch) {
        throw new Error('authorization_ref invalid: execution epoch does not match lifecycle epoch')
      }
    }
    if (!this.isAuthorizationValid(authorizationRef, {
      subjectId, action: 'active', now: Date.now(), sessionRef, epoch, scope, targets, idempotencyKey,
    })) {
      throw new Error('authorization_ref invalid, expired or revoked')
    }
    const nextEpoch = current.epoch + 1
    const authority = randomUUID()
    this.transaction(() => {
      this.db.prepare(`UPDATE lifecycle_states SET state = 'active', epoch = ?, last_transition_at = ?, last_transition_by = 'recovery',
        missing_segment = ?, write_authority = ?, authorization_ref = ?, interruption_notice = ? WHERE subject_id = ?`)
        .run(nextEpoch, Date.now(), missingSegment, authority, authorizationRef, interruptionNotice, subjectId)
      this.db.prepare(`INSERT INTO lifecycle_transitions (id, subject_id, from_state, to_state, epoch, at, by, authorization_ref, reason)
        VALUES (?, ?, ?, 'active', ?, ?, 'recovery', ?, 'backup recovery')`)
        .run(`lifecycle:${randomUUID()}`, subjectId, current.state, nextEpoch, Date.now(), authorizationRef)
    })
    this.appendStateVersion({ subjectId, entityType: 'lifecycle', entityId: subjectId, diff: { recovered: true, epoch: nextEpoch, previousEpoch: current.epoch }, sourceRef: authorizationRef })
    return { subjectId, epoch: nextEpoch, writeAuthority: authority, previousWriteAuthority: current.write_authority, missingSegment, interruptionNotice }
  }

  hasWriteAuthority(subjectId, token) {
    const state = this.getLifecycle(subjectId)
    return Boolean(state && token && state.write_authority === token)
  }

  clearInterruptionNotice(subjectId) {
    return this.db.prepare('UPDATE lifecycle_states SET interruption_notice = NULL WHERE subject_id = ?').run(subjectId).changes > 0
  }

  createSubjectExpression(record) {
    if (this.governance) return this.governance.createSubjectExpression(record)
    const allowed = ['expressed_yes', 'expressed_no', 'undecided', 'unreachable', 'not_requested', 'skipped_by_owner']
    if (!allowed.includes(record.subjectExpression)) throw new Error('invalid subject_expression')
    if (!record.action) throw new Error('action required')
    if (['expressed_yes', 'expressed_no', 'undecided', 'unreachable'].includes(record.subjectExpression)
      && /model|worker|system/i.test(record.requestedBy ?? '')) throw new Error('subject expression must be recorded by owner or channel')
    const id = record.id ?? `expression:${randomUUID()}`
    this.db.prepare(`INSERT INTO subject_expressions
      (id, subject_id, action, scope_json, targets_json, prompt_ref, requested_at, requested_by, reason,
       subject_expression, raw_response_ref, responded_at, channel, expires_at, revoked_at, audit_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, record.subjectId, record.action, JSON.stringify(record.scope ?? {}), JSON.stringify(record.targets ?? []),
      record.promptRef ?? null, record.requestedAt ?? Date.now(), record.requestedBy ?? 'owner', record.reason ?? null,
      record.subjectExpression, record.rawResponseRef ?? null, record.respondedAt ?? null, record.channel ?? null,
      record.expiresAt ?? null, record.revokedAt ?? null, record.auditRef ?? null)
    this.recordAudit(record.subjectId, 'subject_expression_recorded', { expressionId: id, action: record.action, expression: record.subjectExpression })
    return { id }
  }

  createOwnerAuthorization(record) {
    if (this.governance) {
      // No execution-binding defaults here: the caller must state every field the
      // governance ledger binds, otherwise the authorization cannot be bound to a
      // concrete session/epoch/scope at execution time.
      if (!isPlainRecord(record)) throw new Error('owner authorization record required')
      if (!Number.isSafeInteger(record.expiresAt)) {
        throw new Error('owner authorization requires explicit expiresAt')
      }
      if (typeof record.grantorSessionRef !== 'string' || record.grantorSessionRef.trim() === '') {
        throw new Error('owner authorization requires explicit grantorSessionRef')
      }
      if (!Number.isSafeInteger(record.grantorEpoch) || record.grantorEpoch < 0) {
        throw new Error('owner authorization requires explicit grantorEpoch')
      }
      if (!isPlainRecord(record.scope)) {
        throw new Error('owner authorization requires explicit scope object')
      }
      if (!Array.isArray(record.targets)) {
        throw new Error('owner authorization requires explicit targets array')
      }
      return this.governance.createOwnerAuthorization(record)
    }
    if (!record.subjectId || !record.action || !record.grantedBy) throw new Error('subject, action and granted_by required')
    if (/model|worker|system/i.test(record.grantedBy)) throw new Error('owner authorization must be granted by owner')
    const codes = ['owner_exit', 'owner_request', 'safety', 'legal', 'other']
    if (!codes.includes(record.decisionCode)) throw new Error('invalid decision_code')
    const id = record.authorizationId ?? `auth:${randomUUID()}`
    this.db.prepare(`INSERT INTO owner_authorizations
      (authorization_id, subject_id, action, scope_json, targets_json, granted_by, granted_at, grantor_session_ref,
       grantor_epoch, expires_at, revoked_at, expression_ref, decision_code, decision_note, constraints_json,
       idempotency_key, audit_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, record.subjectId, record.action, JSON.stringify(record.scope ?? {}), JSON.stringify(record.targets ?? []),
      record.grantedBy, record.grantedAt ?? Date.now(), record.grantorSessionRef ?? null, record.grantorEpoch ?? null,
      record.expiresAt ?? null, record.revokedAt ?? null, record.expressionRef ?? null, record.decisionCode,
      record.decisionNote ?? null, JSON.stringify(record.constraints ?? {}), record.idempotencyKey ?? null,
      record.auditRef ?? null)
    this.recordAudit(record.subjectId, 'owner_authorization_created', { authorizationId: id, action: record.action, decisionCode: record.decisionCode })
    return { authorizationId: id, decisionCode: record.decisionCode }
  }

  getOwnerAuthorization(id) {
    if (this.governance) return this.governance.getOwnerAuthorization(id)
    return this.db.prepare('SELECT * FROM owner_authorizations WHERE authorization_id = ?').get(id) ?? null
  }

  isAuthorizationValid(id, {
    subjectId, action, now = Date.now(), sessionRef = null, epoch = null,
    scope = null, targets = null, idempotencyKey = null,
  } = {}) {
    if (this.governance) {
      return this.governance.isAuthorizationValid(id, {
        subjectId, action, now, sessionRef, epoch, scope, targets, idempotencyKey,
      })
    }
    const row = this.getOwnerAuthorization(id)
    if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= now)) return false
    if (subjectId && row.subject_id !== subjectId) return false
    if (action && row.action !== action) return false
    if (sessionRef !== null) {
      if (!row.grantor_session_ref || row.grantor_session_ref !== sessionRef) return false
    }
    if (epoch !== null) {
      if (row.grantor_epoch === null || row.grantor_epoch === undefined || row.grantor_epoch !== epoch) return false
    }
    let grantedScope
    let grantedTargets
    try {
      grantedScope = JSON.parse(row.scope_json ?? '{}')
      grantedTargets = JSON.parse(row.targets_json ?? '[]')
    } catch {
      return false
    }
    if (scope !== null) {
      if (!isPlainRecord(scope) || hasAuthWildcard(scope)) return false
      if (!authScopeCovers(grantedScope, scope)) return false
    }
    if (targets !== null) {
      if (!Array.isArray(targets) || targets.some(hasAuthWildcard)) return false
      if (targets.length > 0 && !targets.every((target) => grantedTargets.includes(target))) return false
    }
    if (idempotencyKey !== null) {
      if (row.idempotency_key !== null && row.idempotency_key !== idempotencyKey) return false
    }
    return true
  }

  revokeOwnerAuthorization(id) {
    if (this.governance) return this.governance.revokeOwnerAuthorization(id)
    return this.db.prepare('UPDATE owner_authorizations SET revoked_at = ? WHERE authorization_id = ? AND revoked_at IS NULL').run(Date.now(), id).changes > 0
  }

  addSource({ id, sourceKind, trust, sensitivity, scope = 'local', expiresAt = null, meta = {} }) {
    this.db.prepare(`INSERT OR IGNORE INTO source_envelopes
      (id, source_kind, trust, sensitivity, scope, expires_at, created_at, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, sourceKind, trust, sensitivity, scope, expiresAt, Date.now(), JSON.stringify(meta))
  }

  appendEpisode(episode) {
    const existing = this.db.prepare('SELECT id FROM episodes WHERE id = ?').get(episode.id)
    if (existing) return { id: existing.id, inserted: false }
    const now = episode.createdAt ?? Date.now()
    this.transaction(() => {
      this.db.prepare(`INSERT INTO episodes
        (id, subject_id, session_id, turn_id, seq, kind, role, content, source_id, created_at, deleted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
        episode.id, episode.subjectId, episode.sessionId ?? null, episode.turnId ?? null,
        episode.seq ?? null, episode.kind ?? 'message', episode.role ?? null,
        episode.content, episode.sourceId ?? null, now)
      this.insertEpisodeFts(episode.id, episode.content)
    })
    this.appendStateVersion({ subjectId: episode.subjectId, entityType: 'episode', entityId: episode.id, diff: { created: true, kind: episode.kind ?? 'message' }, sourceRef: episode.sourceId ?? null })
    return { id: episode.id, inserted: true }
  }

  /**
   * Dual-write the derived lexical index (v0.8):
   *  - `episodes_fts`   legacy whole-content FTS, kept for one release so a
   *                     rollback to the previous package can still query;
   *  - `episodes_fts_tokens` CJK-bigram token stream used by searchEpisodes().
   * Callers must run inside a transaction (all call sites do).
   */
  insertEpisodeFts(id, content) {
    this.db.prepare('INSERT INTO episodes_fts(episode_id, content) VALUES (?, ?)').run(id, content)
    this.db.prepare('INSERT INTO episodes_fts_tokens(episode_id, content_tokens) VALUES (?, ?)').run(id, buildIndexText(content))
  }

  deleteEpisodeFts(id) {
    this.db.prepare('DELETE FROM episodes_fts WHERE episode_id = ?').run(id)
    this.db.prepare('DELETE FROM episodes_fts_tokens WHERE episode_id = ?').run(id)
  }

  /**
   * Lexical search over live episodes. The query is an OR of quoted CJK
   * bigrams / ASCII words (`text-index.buildFtsQuery`), not one quoted phrase:
   * `苹果` hits `苹果很甜`, a 40-char sentence no longer requires an exact
   * substring, and brackets/quotes stay literal. The legacy `episodes_fts`
   * table is still written but no longer read here.
   */
  searchEpisodes(query, limit = 10) {
    const match = buildFtsQuery(query)
    if (!match) return []
    return this.db.prepare(`SELECT e.id, e.content, e.created_at, e.kind, e.role
      FROM episodes_fts_tokens JOIN episodes e ON e.id = episodes_fts_tokens.episode_id
      WHERE episodes_fts_tokens MATCH ? AND e.deleted = 0 ORDER BY rank LIMIT ?`).all(match, limit)
  }

  /* ---------------------------------------------------------------------- */
  /* Long-term semantic layer: memory_entries (v0.8 batch 2, FR-20)          */
  /* ---------------------------------------------------------------------- */

  /**
   * Resolve the source envelope row. Accepts an EPISODE id (the convention
   * used by capture's recall path: the envelope is the episode's `source_id`
   * row) or a source_envelopes id directly.
   */
  getSourceEnvelope(episodeOrSourceId) {
    const episode = this.getEpisode(episodeOrSourceId)
    if (episode?.source_id) {
      const row = this.db.prepare('SELECT * FROM source_envelopes WHERE id = ?').get(episode.source_id)
      if (row) return row
    }
    return this.db.prepare('SELECT * FROM source_envelopes WHERE id = ?').get(episodeOrSourceId)
  }

  getCandidate(id) {
    return this.db.prepare('SELECT * FROM encoding_candidates WHERE id = ?').get(id)
  }

  /** FTS row for a live entry (delete+insert, callers run in a transaction). */
  insertEntryFts(id, content) {
    this.db.prepare('DELETE FROM memory_entries_fts WHERE entry_id = ?').run(id)
    this.db.prepare('INSERT INTO memory_entries_fts(entry_id, content_tokens) VALUES (?, ?)').run(id, buildIndexText(content))
  }

  deleteEntryFts(id) {
    this.db.prepare('DELETE FROM memory_entries_fts WHERE entry_id = ?').run(id)
  }

  _insertMemoryEntryUnsafe(entry = {}) {
    // A6 (v0.8 audit): a missing/invalid argument is a domain error, not a
    // raw TypeError from reading `entry.content` off null.
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidMemoryEntry(['entry must be a plain object'])
    }
    const now = Date.now()
    const content = String(entry.content ?? '')
    const rawKind = entry.kind
    const kind = MEMORY_ENTRY_KINDS.includes(rawKind) ? rawKind : normalizeKind(rawKind)
    const derivation = entry.derivation === 'derived_summary' ? 'derived_summary' : 'direct'
    const createdAt = Number.isFinite(entry.created_at) ? entry.created_at : now
    const row = {
      id: typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `entry:${randomUUID()}`,
      subject_id: entry.subject_id ?? entry.subjectId ?? 'default',
      kind,
      content,
      content_hash: typeof entry.content_hash === 'string' && entry.content_hash.length > 0
        ? entry.content_hash : contentHash(content),
      status: entry.status ?? 'active',
      tier: entry.tier ?? 'standard',
      derivation,
      injectable: entry.injectable ?? (derivation === 'derived_summary' ? 0 : 1),
      confidence: entry.confidence ?? 0,
      importance: entry.importance ?? 0.5,
      strength: entry.strength ?? 1,
      recall_count: entry.recall_count ?? 0,
      unique_query_count: entry.unique_query_count ?? 0,
      last_recalled_at: entry.last_recalled_at ?? null,
      // v0.9 C-11 increment: FR-36 weak usage signal counters (default 0).
      usage_signal_count: Number.isInteger(Number(entry.usage_signal_count)) ? Number(entry.usage_signal_count) : 0,
      last_usage_signal_at: Number.isFinite(Number(entry.last_usage_signal_at)) ? Number(entry.last_usage_signal_at) : null,
      usage_score: Number.isFinite(Number(entry.usage_score)) ? Number(entry.usage_score) : 0,
      evidence_refs_json: jsonText(entry.evidence_refs_json ?? entry.evidenceRefs, '[]'),
      source_envelope_id: entry.source_envelope_id ?? null,
      supersedes_json: jsonText(entry.supersedes_json ?? entry.supersedes, '[]'),
      superseded_by: entry.superseded_by ?? null,
      merged_into: entry.merged_into ?? null,
      valid_from: entry.valid_from === undefined ? createdAt : entry.valid_from,
      valid_to: entry.valid_to ?? null,
      version: entry.version ?? 1,
      created_at: createdAt,
      updated_at: Number.isFinite(entry.updated_at) ? entry.updated_at : createdAt,
    }
    const validation = validateMemoryEntry(row)
    if (!validation.ok) throw invalidMemoryEntry(validation.errors)
    this.db.prepare(`INSERT INTO memory_entries
      (${MEMORY_ENTRY_COLUMNS.join(', ')})
      VALUES (${MEMORY_ENTRY_COLUMNS.map(() => '?').join(', ')})`)
      .run(...MEMORY_ENTRY_COLUMNS.map((column) => row[column]))
    if (row.status === 'active') this.insertEntryFts(row.id, row.content)
    this.appendStateVersion({
      subjectId: row.subject_id,
      entityType: 'memory_entry',
      entityId: row.id,
      diff: {
        created: true, kind: row.kind, derivation: row.derivation,
        injectable: row.injectable, evidenceCount: dedupeEpisodeIds(row.evidence_refs_json).length,
      },
      sourceRef: row.source_envelope_id,
    })
    this.recordAudit(row.subject_id, 'memory_entry_created', {
      entryId: row.id, kind: row.kind, derivation: row.derivation, injectable: row.injectable,
      contentHash: row.content_hash, evidenceCount: dedupeEpisodeIds(row.evidence_refs_json).length,
    })
    return row
  }

  /** Insert one validated memory entry (+ FTS row, audit, state version). */
  insertMemoryEntry(entry) {
    return this.transaction(() => this._insertMemoryEntryUnsafe(entry))
  }

  /** Same as insertMemoryEntry, for callers that already hold a transaction. */
  insertMemoryEntryUnsafe(entry) {
    return this._insertMemoryEntryUnsafe(entry)
  }

  _updateMemoryEntryUnsafe(id, patch = {}) {
    const existing = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id)
    if (!existing) return null
    const next = { ...existing }
    const changed = []
    for (const key of MEMORY_ENTRY_COLUMNS) {
      if (key === 'id' || key === 'subject_id' || key === 'created_at') continue
      if (patch[key] === undefined) continue
      let value = patch[key]
      if (key === 'evidence_refs_json' || key === 'supersedes_json') value = jsonText(value)
      if (key === 'kind') value = MEMORY_ENTRY_KINDS.includes(value) ? value : normalizeKind(value)
      next[key] = value
      changed.push(key)
    }
    if (patch.content !== undefined && patch.content_hash === undefined) {
      next.content_hash = contentHash(String(next.content))
      changed.push('content_hash')
    }
    if (next.derivation === 'derived_summary') next.injectable = 0
    if (patch.version === undefined) next.version = Number(existing.version ?? 1) + 1
    if (patch.updated_at === undefined) next.updated_at = Date.now()
    if (Number(next.updated_at) < Number(next.created_at)) next.updated_at = next.created_at
    const validation = validateMemoryEntry(next)
    if (!validation.ok) throw invalidMemoryEntry(validation.errors)
    this.db.prepare(`UPDATE memory_entries SET
      ${MEMORY_ENTRY_COLUMNS.filter((column) => column !== 'id').map((column) => `${column} = ?`).join(', ')}
      WHERE id = ?`).run(...MEMORY_ENTRY_COLUMNS.filter((column) => column !== 'id').map((column) => next[column]), id)
    this.deleteEntryFts(id)
    if (next.status === 'active') this.insertEntryFts(id, next.content)
    this.appendStateVersion({
      subjectId: next.subject_id,
      entityType: 'memory_entry',
      entityId: next.id,
      diff: { changed: [...new Set(changed)], status: next.status, version: next.version },
      sourceRef: next.source_envelope_id,
    })
    this.recordAudit(next.subject_id, 'memory_entry_updated', {
      entryId: next.id, changed: [...new Set(changed)], status: next.status, version: next.version,
    })
    return next
  }

  updateMemoryEntry(id, patch) {
    return this.transaction(() => this._updateMemoryEntryUnsafe(id, patch))
  }

  /** Same as updateMemoryEntry, for callers that already hold a transaction. */
  updateMemoryEntryUnsafe(id, patch) {
    return this._updateMemoryEntryUnsafe(id, patch)
  }

  /** Apply several entry patches atomically (merge / supersede). */
  updateMemoryEntries(updates = []) {
    return this.transaction(() => updates.map((update) => this._updateMemoryEntryUnsafe(update.id, update.patch ?? {})))
  }

  getMemoryEntry(id) {
    return this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id)
  }

  /** First non-tombstoned row with this content_hash (active preferred), else a tombstoned row. */
  findMemoryEntryByHash(subjectId, hash) {
    // G2 (v0.8 audit): only an `active` row may dedupe a repeat promote. A
    // superseded / merged / archived row with the same hash must NOT swallow a
    // new promotion (that would leave the content with no active row and
    // unreachable forever). A tombstoned row is still returned (callers refuse
    // to revive it). Other inactive rows are invisible to dedupe.
    const rows = this.db.prepare(`SELECT * FROM memory_entries WHERE subject_id = ? AND content_hash = ?
      ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'tombstoned' THEN 1 ELSE 2 END, created_at, id`).all(subjectId, hash)
    return rows.find((row) => row.status === 'active')
      ?? rows.find((row) => row.status === 'tombstoned')
      ?? null
  }

  findEntrySupersededBy(id) {
    return this.db.prepare(`SELECT * FROM memory_entries WHERE superseded_by = ? AND status = 'superseded'
      ORDER BY updated_at DESC, id LIMIT 1`).get(id) ?? null
  }

  /**
   * FR-20 / batch 5 recall stats: bump recall_count (+1), unique_query_count
   * (+1 only when this query hash differs from the last one recorded for this
   * entry) and last_recalled_at. Durable dedupe uses the audit log, so it
   * survives restarts without a schema change. Only live active entries count.
   */
  recordMemoryEntryRecall(id, { queryHash = null, now = Date.now() } = {}) {
    if (typeof id !== 'string' || id.length === 0) return null
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id)
      if (!row || row.status !== 'active') return null
      let sameQuery = false
      if (queryHash) {
        try {
          const rows = this.db.prepare(`SELECT payload_json FROM audit_log
            WHERE subject_id = ? AND event = 'memory_entry_recalled' ORDER BY created_at DESC, id DESC LIMIT 100`)
            .all(row.subject_id)
          for (const audit of rows) {
            let payload = null
            try { payload = JSON.parse(audit.payload_json ?? 'null') } catch { payload = null }
            if (!payload || payload.entryId !== id) continue
            sameQuery = payload.queryHash === queryHash
            break
          }
        } catch { sameQuery = false }
      }
      const unique = sameQuery ? 0 : 1
      this.db.prepare(`UPDATE memory_entries SET recall_count = recall_count + 1,
        unique_query_count = unique_query_count + ?, last_recalled_at = ? WHERE id = ?`).run(unique, now, id)
      this.recordAudit(row.subject_id, 'memory_entry_recalled', {
        entryId: id, queryHash: queryHash ?? null, unique: unique === 1, at: now,
      })
      return {
        id,
        unique: unique === 1,
        recall_count: Number(row.recall_count ?? 0) + 1,
        unique_query_count: Number(row.unique_query_count ?? 0) + unique,
        last_recalled_at: now,
      }
    })
  }

  /**
   * v0.9 C-11 increment / FR-36: the ONLY writer of the three weak-usage
   * columns. `usage_signal_count+1`, `last_usage_signal_at=now`, and the EMA
   * `usage_score <- 0.9*usage_score + 0.1` (alpha=0.1). Only live active
   * entries count; `strength` is never touched and no version bump happens
   * (counters are not a content change).
   */
  recordMemoryEntryUsageSignal(id, { now = Date.now(), alpha = 0.1 } = {}) {
    if (typeof id !== 'string' || id.length === 0) return null
    const a = Number.isFinite(Number(alpha)) ? Math.min(1, Math.max(0, Number(alpha))) : 0.1
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id)
      if (!row || row.status !== 'active') return null
      const before = Number.isFinite(Number(row.usage_score)) ? Math.min(1, Math.max(0, Number(row.usage_score))) : 0
      const nextScore = (1 - a) * before + a
      const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
      const count = Number(row.usage_signal_count ?? 0) + 1
      this.db.prepare(`UPDATE memory_entries SET usage_signal_count = usage_signal_count + 1,
        last_usage_signal_at = ?, usage_score = ? WHERE id = ?`).run(at, nextScore, id)
      this.recordAudit(row.subject_id, 'memory_entry_usage_signal', {
        entryId: id, at, usageSignalCount: count, usageScore: nextScore,
      })
      return {
        id,
        usage_signal_count: count,
        last_usage_signal_at: at,
        usage_score: nextScore,
        strength: Number(row.strength ?? 0),
      }
    })
  }

  /** Tombstone-liveness check used by every read path (deleted source => dead). */
  _entryEvidenceLive(row, { tombstones = null } = {}) {
    const targets = tombstones instanceof Set ? tombstones
      : new Set(Array.isArray(tombstones) ? tombstones.filter((item) => typeof item === 'string') : [])
    if (targets.has(row.id)) return false
    const refs = normalizeEvidenceRefs(row.evidence_refs_json)
    const episodeIds = dedupeEpisodeIds(refs)
    if (episodeIds.length === 0) return false
    for (const id of episodeIds) {
      if (targets.has(id)) return false
      const episode = this.getEpisode(id)
      if (!episode || Number(episode.deleted) === 1) return false
    }
    for (const ref of refs) {
      if (ref.type !== 'candidate') continue
      if (targets.has(ref.id)) return false
      const candidate = this.getCandidate(ref.id)
      if (candidate && (candidate.status === 'tombstoned' || candidate.status === 'deleted')) return false
    }
    return true
  }

  /**
   * List entries for a subject. Default: live `active` rows only.
   * @returns {{total:number, items:object[]}}
   */
  listMemoryEntries(subjectId, options = {}) {
    const {
      status = 'active', kind = null, tier = null, limit = 100, offset = 0,
      includeTombstoned = false, tombstones = null,
    } = options ?? {}
    const clauses = ['subject_id = ?']
    const args = [subjectId]
    if (includeTombstoned) {
      if (status === 'active') clauses.push("status IN ('active', 'tombstoned')")
      else if (status) { clauses.push('status = ?'); args.push(status) }
    } else if (status) {
      clauses.push('status = ?'); args.push(status)
    }
    if (kind) {
      clauses.push('kind = ?')
      args.push(MEMORY_ENTRY_KINDS.includes(kind) ? kind : normalizeKind(kind))
    }
    if (tier) { clauses.push('tier = ?'); args.push(tier) }
    const rows = this.db.prepare(`SELECT * FROM memory_entries WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, id`).all(...args)
    const live = includeTombstoned ? rows : rows.filter((row) => this._entryEvidenceLive(row, { tombstones }))
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 100
    const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0
    return { total: live.length, items: live.slice(safeOffset, safeOffset + safeLimit) }
  }

  /**
   * Lexical search over live long-term entries (CJK bigram token stream in
   * `memory_entries_fts`, OR-of-tokens query from `buildFtsQuery`). Rows whose
   * source episode was deleted are filtered out.
   */
  searchEntriesFts(query, limit = 10, { subjectId = null, tombstones = null } = {}) {
    const match = buildFtsQuery(query)
    if (!match) return []
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 10
    const args = [match]
    let sql = `SELECT e.* FROM memory_entries_fts JOIN memory_entries e ON e.id = memory_entries_fts.entry_id
      WHERE memory_entries_fts MATCH ? AND e.status = 'active'`
    if (subjectId) { sql += ' AND e.subject_id = ?'; args.push(subjectId) }
    sql += ' ORDER BY rank LIMIT ?'
    args.push(Math.max(safeLimit * 4, safeLimit))
    const rows = this.db.prepare(sql).all(...args)
    return rows.filter((row) => this._entryEvidenceLive(row, { tombstones })).slice(0, safeLimit)
  }

  /* ---------------------------------------------------------------------- */
  /* Embeddings (v0.8 batch 3, FR-22 / C-13): derived, rebuildable index     */
  /* ---------------------------------------------------------------------- */

  /**
   * Atomic upsert of one vector row (PK owner_type+owner_id+model). The vector
   * is stored as float32 little-endian BLOB; its stored `content_hash` binds
   * the row to one version of the canonical text. `dim` may not change for an
   * existing (owner_type, owner_id, model) row unless the caller first clears
   * the old rows (rebuild path) — writing a different dim overwrites the row
   * with the new dim and vector together, never mixing shapes.
   */
  upsertEmbedding({
    owner_type, owner_id, model, dim, normalize = 1, content_hash, vector, created_at = Date.now(),
  } = {}) {
    if (!EMBEDDING_OWNER_TYPES.has(owner_type)) {
      throw embeddingError('EMBED_BAD_OWNER_TYPE', `unsupported owner_type: ${owner_type}`)
    }
    if (typeof owner_id !== 'string' || owner_id.length === 0) {
      throw embeddingError('EMBED_BAD_OWNER_ID', 'owner_id is required')
    }
    if (typeof model !== 'string' || model.length === 0) {
      throw embeddingError('EMBED_BAD_MODEL', 'model is required')
    }
    const size = embeddingDim(dim)
    if (typeof content_hash !== 'string' || content_hash.length === 0) {
      throw embeddingError('EMBED_BAD_CONTENT_HASH', 'content_hash is required')
    }
    const blob = vectorToBlob(vector, size)
    const createdAt = Number.isFinite(Number(created_at)) ? Number(created_at) : Date.now()
    const normalized = normalize === 0 || normalize === false ? 0 : 1
    this.db.prepare(`INSERT INTO embeddings
      (owner_type, owner_id, model, dim, normalize, content_hash, vector, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_type, owner_id, model) DO UPDATE SET
        dim = excluded.dim, normalize = excluded.normalize, content_hash = excluded.content_hash,
        vector = excluded.vector, created_at = excluded.created_at`).run(
      owner_type, owner_id, model, size, normalized, content_hash, blob, createdAt)
    return {
      owner_type, owner_id, model, dim: size, normalize: normalized,
      content_hash, vector: new Float32Array(blob.buffer, blob.byteOffset, size).slice(), created_at: createdAt,
    }
  }

  /**
   * Load embedding rows with decoded Float32Array vectors. Filters are
   * optional; `strict` (default) throws EMBED_BAD_VECTOR on a corrupt BLOB
   * length, while `{skipInvalid:true}` skips corrupt rows for read paths.
   * @param {{ownerType?:string|null, ownerId?:string|null, model?:string|null, dim?:number|null}} [filter]
   * @param {{skipInvalid?:boolean}} [options]
   */
  loadEmbeddings({ ownerType = null, ownerId = null, model = null, dim = null } = {}, { skipInvalid = false } = {}) {
    const clauses = []
    const args = []
    if (ownerType !== null && ownerType !== undefined) { clauses.push('owner_type = ?'); args.push(String(ownerType)) }
    if (ownerId !== null && ownerId !== undefined) { clauses.push('owner_id = ?'); args.push(String(ownerId)) }
    if (model !== null && model !== undefined) { clauses.push('model = ?'); args.push(String(model)) }
    if (dim !== null && dim !== undefined) { clauses.push('dim = ?'); args.push(Number(dim)) }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM embeddings ${where} ORDER BY owner_type, owner_id, model`).all(...args)
    const out = []
    for (const row of rows) {
      try {
        const vector = blobToVector(row.vector, row.dim)
        out.push({
          owner_type: row.owner_type,
          owner_id: row.owner_id,
          model: row.model,
          dim: Number(row.dim),
          normalize: Number(row.normalize),
          content_hash: row.content_hash,
          vector,
          created_at: Number(row.created_at),
        })
      } catch (error) {
        if (!skipInvalid) throw error
      }
    }
    return out
  }

  /** `embedding_meta` singleton row (id=1) or null. */
  getEmbeddingMeta() {
    return this.db.prepare('SELECT * FROM embedding_meta WHERE id = 1').get() ?? null
  }

  /**
   * Atomic UPSERT of the `embedding_meta` singleton (id=1) inside a
   * transaction. Only the fields present in `patch` change; a missing row is
   * created with defaults (model_id/dim required). The multi-statement model
   * switch (clear old rows + meta) is composed by the caller inside
   * `store.transaction()`; calling this there joins that transaction.
   */
  setEmbeddingMeta(patch = {}) {
    const apply = () => {
      const current = this.getEmbeddingMeta()
      const next = {
        model_id: current?.model_id,
        dim: current?.dim,
        metric: current?.metric ?? 'cosine',
        normalize: current?.normalize ?? 1,
        status: current?.status ?? 'ready',
        total_rows: current?.total_rows ?? 0,
        embedded_rows: current?.embedded_rows ?? 0,
        last_error: current?.last_error ?? null,
        updated_at: current?.updated_at ?? Date.now(),
      }
      const source = { ...patch }
      if (source.modelId !== undefined && source.model_id === undefined) source.model_id = source.modelId
      for (const key of Object.keys(next)) {
        if (source[key] !== undefined) next[key] = source[key]
      }
      if (typeof next.model_id !== 'string' || next.model_id.length === 0) {
        throw embeddingError('EMBED_META_INVALID', 'embedding_meta.model_id is required')
      }
      if (!Number.isInteger(Number(next.dim)) || Number(next.dim) <= 0) {
        throw embeddingError('EMBED_META_INVALID', `embedding_meta.dim is invalid: ${next.dim}`)
      }
      if (!EMBEDDING_META_STATUSES.has(next.status)) {
        throw embeddingError('EMBED_META_INVALID', `embedding_meta.status is invalid: ${next.status}`)
      }
      const total = Math.max(0, Math.floor(Number(next.total_rows) || 0))
      const embedded = Math.max(0, Math.floor(Number(next.embedded_rows) || 0))
      const updatedAt = Number.isFinite(Number(next.updated_at)) ? Number(next.updated_at) : Date.now()
      this.db.prepare(`INSERT INTO embedding_meta
        (id, model_id, dim, metric, normalize, status, total_rows, embedded_rows, last_error, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          model_id = excluded.model_id, dim = excluded.dim, metric = excluded.metric,
          normalize = excluded.normalize, status = excluded.status,
          total_rows = excluded.total_rows, embedded_rows = excluded.embedded_rows,
          last_error = excluded.last_error, updated_at = excluded.updated_at`).run(
        next.model_id, Number(next.dim), String(next.metric ?? 'cosine'), next.normalize ? 1 : 0,
        next.status, total, embedded, next.last_error === undefined ? null : next.last_error, updatedAt)
      return this.getEmbeddingMeta()
    }
    return (this._txDepth ?? 0) > 0 ? apply() : this.transaction(apply)
  }

  /**
   * Canonical rows eligible for embedding: non-deleted episodes + active
   * memory_entries with injectable=1 (the coverage denominator).
   */
  listEmbeddableRows() {
    const episodes = this.db.prepare(`SELECT id, subject_id, content, created_at, kind, role
      FROM episodes WHERE deleted = 0 ORDER BY created_at, id`).all()
    const entries = this.db.prepare(`SELECT id, subject_id, content, content_hash, created_at, updated_at,
      importance, last_recalled_at, source_envelope_id, derivation, kind
      FROM memory_entries WHERE status = 'active' AND injectable = 1 ORDER BY created_at, id`).all()
    return [
      ...episodes.map((row) => ({ owner_type: 'episode', owner_id: row.id, ...row })),
      ...entries.map((row) => ({ owner_type: 'memory_entry', owner_id: row.id, ...row })),
    ]
  }

  /**
   * Delete derived embedding rows. Optional filters; `exceptModel`/`exceptDim`
   * keep rows of one identity (used by the atomic model switch). Returns the
   * number of deleted rows.
   */
  clearEmbeddings({ model = null, dim = null, ownerType = null, exceptModel = null, exceptDim = null } = {}) {
    const clauses = []
    const args = []
    if (model !== null && model !== undefined) { clauses.push('model = ?'); args.push(String(model)) }
    if (dim !== null && dim !== undefined) { clauses.push('dim = ?'); args.push(Number(dim)) }
    if (ownerType !== null && ownerType !== undefined) { clauses.push('owner_type = ?'); args.push(String(ownerType)) }
    if (exceptModel !== null && exceptModel !== undefined) { clauses.push('model != ?'); args.push(String(exceptModel)) }
    if (exceptDim !== null && exceptDim !== undefined) { clauses.push('dim != ?'); args.push(Number(exceptDim)) }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`DELETE FROM embeddings ${where}`).run(...args).changes
  }

  /**
   * Rebuild the derived lexical indexes from canonical rows:
   * `episodes_fts` (legacy, kept one release), `episodes_fts_tokens` and
   * `memory_entries_fts`. Rebuildable at any time; tombstones/deleted episodes
   * are never re-indexed (they are excluded by the canonical WHERE clauses).
   */
  rebuildFts() {
    return this.transaction(() => {
      this.db.exec('DELETE FROM episodes_fts')
      this.db.exec('DELETE FROM episodes_fts_tokens')
      this.db.exec('DELETE FROM memory_entries_fts')
      const episodes = this.db.prepare('SELECT id, content FROM episodes WHERE deleted = 0 ORDER BY created_at, id').all()
      const insertLegacy = this.db.prepare('INSERT INTO episodes_fts(episode_id, content) VALUES (?, ?)')
      const insertTokens = this.db.prepare('INSERT INTO episodes_fts_tokens(episode_id, content_tokens) VALUES (?, ?)')
      for (const row of episodes) {
        insertLegacy.run(row.id, row.content)
        insertTokens.run(row.id, buildIndexText(row.content))
      }
      const entries = this.db.prepare("SELECT id, content FROM memory_entries WHERE status = 'active' ORDER BY created_at, id").all()
      const insertEntry = this.db.prepare('INSERT INTO memory_entries_fts(entry_id, content_tokens) VALUES (?, ?)')
      for (const row of entries) insertEntry.run(row.id, buildIndexText(row.content))
      return { episodes: episodes.length, entries: entries.length }
    })
  }

  /**
   * G1: compare canonical rows with the derived lexical indexes. Every field
   * is a drift count (0 = consistent): live episodes/candidates whose token row
   * is missing, token rows whose owner is deleted/absent, and the same for the
   * legacy `episodes_fts` index. Read-only.
   */
  ftsDrift() {
    const liveEpisodes = this.db.prepare(`SELECT COUNT(*) AS n FROM episodes e
      WHERE e.deleted = 0 AND NOT EXISTS (SELECT 1 FROM episodes_fts_tokens t WHERE t.episode_id = e.id)`).get().n
    const episodeOrphans = this.db.prepare(`SELECT COUNT(*) AS n FROM episodes_fts_tokens t
      WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = t.episode_id AND e.deleted = 0)`).get().n
    const liveEntries = this.db.prepare(`SELECT COUNT(*) AS n FROM memory_entries m
      WHERE m.status = 'active' AND NOT EXISTS (SELECT 1 FROM memory_entries_fts f WHERE f.entry_id = m.id)`).get().n
    const entryOrphans = this.db.prepare(`SELECT COUNT(*) AS n FROM memory_entries_fts f
      WHERE NOT EXISTS (SELECT 1 FROM memory_entries m WHERE m.id = f.entry_id AND m.status = 'active')`).get().n
    const legacyMissing = this.db.prepare(`SELECT COUNT(*) AS n FROM episodes e
      WHERE e.deleted = 0 AND NOT EXISTS (SELECT 1 FROM episodes_fts f WHERE f.episode_id = e.id)`).get().n
    const legacyOrphans = this.db.prepare(`SELECT COUNT(*) AS n FROM episodes_fts f
      WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = f.episode_id AND e.deleted = 0)`).get().n
    const drift = liveEpisodes + episodeOrphans + liveEntries + entryOrphans + legacyMissing + legacyOrphans
    return { liveEpisodes, episodeOrphans, liveEntries, entryOrphans, legacyMissing, legacyOrphans, drift }
  }

  /**
   * G1: rebuild the derived lexical indexes only when drift is present. A
   * clean database returns null and performs no write. Returns the drift
   * counts and rebuild totals when a repair happened.
   */
  repairFtsDriftIfNeeded() {
    const drift = this.ftsDrift()
    if (drift.drift === 0) return null
    const rebuilt = this.rebuildFts()
    this.recordAudit('default', 'fts_drift_repaired', { drift, rebuilt })
    return { ...drift, rebuilt }
  }

  /** Soft-delete (tombstone) one entry: status + FTS removal + audit, never a physical delete. */
  softDeleteMemoryEntry(id, { reason = 'owner_delete', now = Date.now() } = {}) {
    const row = this.getMemoryEntry(id)
    if (!row) return false
    if (row.status === 'tombstoned') return false
    this.updateMemoryEntry(id, { status: 'tombstoned', updated_at: now })
    this.recordAudit(row.subject_id, 'memory_entry_tombstoned', { entryId: id, reason })
    return true
  }

  addCandidate(candidate) {
    const now = candidate.createdAt ?? Date.now()
    const confidence = normalizeConfidence(candidate.confidence)
    const result = this.db.prepare(`INSERT OR IGNORE INTO encoding_candidates
      (id, subject_id, kind, content, source_ref, status, confidence, created_at, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      candidate.id, candidate.subjectId, candidate.kind, candidate.content,
      candidate.sourceRef ?? null, candidate.status ?? 'candidate', confidence,
      now, now, JSON.stringify(candidate.payload ?? {}))
    if (result.changes > 0) this.appendStateVersion({ subjectId: candidate.subjectId, entityType: 'candidate', entityId: candidate.id, diff: { created: true, status: candidate.status ?? 'candidate' }, sourceRef: candidate.sourceRef ?? null })
  }

  listCandidates(subjectId, status = 'candidate') {
    return this.db.prepare('SELECT * FROM encoding_candidates WHERE subject_id = ? AND status = ? ORDER BY created_at').all(subjectId, status)
  }

  listCandidatesPage(subjectId, { status = null, limit = 50, offset = 0, sort = 'created' } = {}) {
    const where = status === null ? 'subject_id = ?' : 'subject_id = ? AND status = ?'
    const args = status === null ? [subjectId] : [subjectId, status]
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM encoding_candidates WHERE ${where}`).get(...args).n
    const order = sort === 'confidence' ? 'confidence DESC, created_at DESC, id' : 'created_at DESC, id'
    const items = this.db.prepare(`SELECT id, kind, content, status, confidence, source_ref, created_at, payload_json FROM encoding_candidates
      WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset)
    return { total, items }
  }

  addDiary(entry) {
    const now = entry.createdAt ?? Date.now()
    const result = this.db.prepare(`INSERT OR IGNORE INTO diary_entries
      (id, subject_id, day, text, source_refs_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      entry.id, entry.subjectId, entry.day, entry.text, JSON.stringify(entry.sourceRefs ?? []), now, now)
    if (result.changes > 0) this.appendStateVersion({ subjectId: entry.subjectId, entityType: 'diary', entityId: entry.id, diff: { created: true, day: entry.day } })
  }

  addReflection(entry) {
    const result = this.db.prepare(`INSERT OR IGNORE INTO reflections
      (id, subject_id, day, text, before_state, after_state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      entry.id, entry.subjectId, entry.day, entry.text, entry.beforeState ?? null, entry.afterState ?? null, entry.createdAt ?? Date.now())
    if (result.changes > 0) this.appendStateVersion({ subjectId: entry.subjectId, entityType: 'reflection', entityId: entry.id, diff: { created: true, day: entry.day } })
  }

  addSelfState(entry) {
    const result = this.db.prepare(`INSERT INTO self_state_versions
      (id, subject_id, version, text, diff_json, created_at, layer, source, evidence_refs_json, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      entry.id, entry.subjectId, entry.version, entry.text, JSON.stringify(entry.diff ?? {}), entry.createdAt ?? Date.now(),
      typeof entry.layer === 'string' && entry.layer.length > 0 ? entry.layer : 'narrative',
      entry.source ?? null,
      jsonText(entry.evidenceRefs ?? entry.evidence_refs_json, '[]'),
      entry.expiresAt ?? entry.expires_at ?? null)
    if (result.changes > 0) this.appendStateVersion({ subjectId: entry.subjectId, entityType: 'self_state', entityId: entry.id, diff: { created: true, version: entry.version } })
  }

  /**
   * v0.9 FR-34 / C-18: the single layered self-state write entry.
   *
   * The version is the layer's own `MAX(version)+1`, computed and inserted
   * atomically: inside the caller's transaction when one is open (the
   * process runner's `lease.commit`, `store.transaction`), otherwise under
   * its own `BEGIN IMMEDIATE` so two writers can never mint the same
   * version. Non-narrative layers require at least one evidence ref; `fast`
   * requires `expires_at`. Historical rows are never overwritten.
   */
  writeSelfState(entry = {}) {
    const input = entry && typeof entry === 'object' ? entry : {}
    const subjectId = typeof input.subjectId === 'string' && input.subjectId.length > 0 ? input.subjectId : 'default'
    const layer = typeof input.layer === 'string' && input.layer.length > 0 ? input.layer : 'narrative'
    if (!SELF_STATE_LAYERS.includes(layer)) {
      throw Object.assign(new Error(`invalid self-state layer: ${layer}`), { code: 'SELF_STATE_INVALID_LAYER' })
    }
    const text = typeof input.text === 'string' ? input.text : ''
    if (text.trim().length === 0) {
      throw Object.assign(new Error('self-state text is required'), { code: 'SELF_STATE_TEXT_REQUIRED' })
    }
    const evidence = parseJsonArrayField(input.evidenceRefs ?? input.evidence_refs ?? input.evidence_refs_json)
    if (layer !== 'narrative' && evidence.length === 0) {
      throw Object.assign(new Error('evidence_refs are required for a layered self-state'), { code: 'SELF_STATE_EVIDENCE_REQUIRED' })
    }
    const rawExpires = input.expiresAt ?? input.expires_at ?? null
    const expiresAt = rawExpires === null || rawExpires === undefined || rawExpires === '' ? null : Number(rawExpires)
    if (layer === 'fast' && (expiresAt === null || !Number.isFinite(expiresAt))) {
      throw Object.assign(new Error('fast self-state requires expires_at'), { code: 'SELF_STATE_EXPIRES_REQUIRED' })
    }
    const createdAt = Number.isFinite(Number(input.createdAt)) && Number(input.createdAt) > 0 ? Number(input.createdAt) : Date.now()
    const source = typeof input.source === 'string' && input.source.length > 0 ? input.source : null
    const run = () => {
      const version = this.nextSelfStateVersion(subjectId, layer)
      const generatedId = layer === 'narrative' ? `self:${subjectId}:${version}` : `self:${subjectId}:${layer}:${version}`
      const id = typeof input.id === 'string' && input.id.length > 0 ? input.id : generatedId
      this.addSelfState({
        id, subjectId, version, text,
        diff: input.diff ?? { layer, previous_text: input.previousText ?? input.previous_text ?? null },
        createdAt, layer, source, evidenceRefs: evidence,
        expiresAt: layer === 'fast' ? expiresAt : null,
      })
      return { id, subjectId, layer, version, source, createdAt, evidence_refs: evidence, expires_at: layer === 'fast' ? expiresAt : null }
    }
    if (this.db && this.db.isTransaction === true) return run()
    if (this.db && this.db.isTransaction === false) return this.transaction(run)
    // Older SQLite drivers expose no isTransaction flag: a SAVEPOINT works
    // both inside and outside an open transaction, so the MAX+1 read and the
    // INSERT still land atomically (the caller's lease transaction wins).
    if (this.db && typeof this.db.exec === 'function') {
      this.db.exec('SAVEPOINT self_state_write')
      try {
        const result = run()
        this.db.exec('RELEASE self_state_write')
        return result
      } catch (error) {
        try { this.db.exec('ROLLBACK TO self_state_write'); this.db.exec('RELEASE self_state_write') } catch { /* savepoint already gone */ }
        throw error
      }
    }
    return run()
  }

  addProspective(item) {
    const now = item.createdAt ?? Date.now()
    const trigger = item.trigger ?? { type: 'time', args: { at: item.dueAt ?? null } }
    const triggerType = trigger.type ?? trigger.kind
    if (!['time', 'interval', 'event', 'user_message'].includes(triggerType)) throw new Error('unsupported prospective trigger type')
    const result = this.db.prepare(`INSERT OR IGNORE INTO prospective_items
      (id, subject_id, content, trigger_json, due_at, status, wake_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      item.id, item.subjectId, item.content, JSON.stringify(trigger), item.dueAt ?? null,
      item.status ?? 'active', item.wakeId ?? null, now, now)
    if (result.changes > 0) this.appendStateVersion({ subjectId: item.subjectId, entityType: 'prospective', entityId: item.id, diff: { created: true } })
  }

  recordWake({ id, subjectId, source, payload = {}, prospectiveId = null, createdAt = Date.now() }) {
    this.db.prepare('INSERT OR IGNORE INTO wake_events (id, subject_id, source, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, subjectId, source, JSON.stringify(payload), createdAt)
    if (prospectiveId) this.db.prepare('UPDATE prospective_items SET wake_id = ?, updated_at = ? WHERE id = ? AND wake_id IS NULL').run(id, createdAt, prospectiveId)
    return { id }
  }

  listWakes(subjectId, limit = 50) {
    return this.db.prepare('SELECT * FROM wake_events WHERE subject_id = ? ORDER BY created_at DESC LIMIT ?').all(subjectId, limit)
  }

  enqueueWake({ id, subjectId, wakeId = null, dueAt = Date.now() }) {
    const now = Date.now()
    this.db.prepare(`INSERT OR IGNORE INTO wake_queue (id, subject_id, wake_id, status, attempts, due_at, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`).run(id, subjectId, wakeId, dueAt, now, now)
    return { id }
  }

  drainWakes(now = Date.now(), limit = 20) {
    const rows = this.db.prepare(`SELECT * FROM wake_queue WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT ?`).all(now, limit)
    for (const row of rows) this.db.prepare('UPDATE wake_queue SET attempts = attempts + 1, updated_at = ? WHERE id = ?').run(Date.now(), row.id)
    return rows
  }

  completeWake(id, status = 'done') {
    return this.db.prepare('UPDATE wake_queue SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id).changes > 0
  }

  addRecallTrace(trace) {
    this.db.prepare(`INSERT OR IGNORE INTO recall_traces
      (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      trace.id, trace.sessionId ?? null, trace.turnId ?? null, JSON.stringify(trace.cue ?? []),
      JSON.stringify(trace.candidateIds ?? []), JSON.stringify(trace.selectedIds ?? []),
      JSON.stringify(trace.injectedIds ?? []), trace.reason ?? null, trace.budget ?? null, trace.latencyMs ?? null,
      trace.createdAt ?? Date.now())
  }

  backupTo(destination) {
    if (existsSync(destination)) throw new Error(`backup target exists: ${destination}`)
    mkdirSync(dirname(destination), { recursive: true })
    const tmp = `${destination}.tmp-${process.pid}-${Date.now()}`
    const escaped = tmp.replaceAll("'", "''")
    this.db.exec(`VACUUM INTO '${escaped}'`)
    chmodSync(tmp, 0o600)
    renameSync(tmp, destination)
    const hash = createHash('sha256').update(readFileSync(destination)).digest('hex')
    this.recordAudit('default', 'backup_created', { destination, hash })
    return { destination, hash }
  }

  writeBackupManifest(backupPath, { subjectId = 'default', reason = 'manual' } = {}) {
    if (!existsSync(backupPath)) throw new Error('backup missing')
    const checksum = createHash('sha256').update(readFileSync(backupPath)).digest('hex')
    const lifecycle = this.getLifecycle(subjectId)
    const manifest = {
      format_version: 1, schema_version: 2, package_id: `life-package:${randomUUID()}`,
      subject_id: subjectId, snapshot_id: checksum.slice(0, 16), created_at: Date.now(), reason,
      scope: ['life.db', 'backups'], excluded: ['keys', 'model-weights', 'DSH-session-external-copies'],
      checksum: { algorithm: 'sha256', value: checksum },
      lifecycle: lifecycle ? { state: lifecycle.state, epoch: lifecycle.epoch } : null,
      tombstone_checkpoint: { ledger_seq: 0, taken_at: Date.now(), signature: null },
    }
    writeFileSync(`${backupPath}.manifest.json`, JSON.stringify(manifest, null, 2))
    chmodSync(`${backupPath}.manifest.json`, 0o600)
    return manifest
  }

  verifyIntegrity() {
    return this.db.prepare('PRAGMA integrity_check').get().integrity_check
  }

  getEpisode(id) {
    return this.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id)
  }

  listEpisodes(subjectId, day = null) {
    if (day === null) {
      return this.db.prepare('SELECT * FROM episodes WHERE subject_id = ? AND deleted = 0 ORDER BY created_at').all(subjectId)
    }
    return this.db.prepare(`SELECT * FROM episodes
      WHERE subject_id = ? AND deleted = 0
        AND date(created_at / 1000, 'unixepoch', 'localtime') = ?
      ORDER BY created_at`).all(subjectId, day)
  }

  listEpisodesPage(subjectId, { limit = 50, offset = 0, excludeRoles = [] } = {}) {
    const roles = (Array.isArray(excludeRoles) ? excludeRoles : []).map(String).filter(Boolean)
    const roleFilter = roles.length > 0 ? `AND role NOT IN (${roles.map(() => '?').join(', ')})` : ''
    const args = roles.length > 0 ? [subjectId, ...roles] : [subjectId]
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM episodes WHERE subject_id = ? AND deleted = 0 ${roleFilter}`).get(...args).n
    const items = this.db.prepare(`SELECT id, role, kind, content, source_id, created_at FROM episodes
      WHERE subject_id = ? AND deleted = 0 ${roleFilter} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset)
    return { total, items }
  }

  updateEpisode(id, content) {
    const row = this.getEpisode(id)
    if (!row || row.deleted) return false
    this.transaction(() => {
      this.db.prepare('UPDATE episodes SET content = ? WHERE id = ?').run(content, id)
      this.deleteEpisodeFts(id)
      this.insertEpisodeFts(id, content)
    })
    return true
  }

  deleteEpisode(id) {
    const row = this.getEpisode(id)
    if (!row || row.deleted) return false
    this.transaction(() => {
      this.db.prepare('UPDATE episodes SET deleted = 1 WHERE id = ?').run(id)
      this.deleteEpisodeFts(id)
      // v0.8 (FR-20): long-term entries derive from episodes. Deleting a
      // source episode tombstones every active entry that cites it, so no
      // read path or index rebuild can revive deleted content.
      const now = Date.now()
      const entries = this.db.prepare("SELECT * FROM memory_entries WHERE subject_id = ? AND status = 'active'").all(row.subject_id)
      for (const entry of entries) {
        const refs = normalizeEvidenceRefs(entry.evidence_refs_json)
        if (!refs.some((ref) => ref.type === 'episode' && ref.id === id)) continue
        this._updateMemoryEntryUnsafe(entry.id, { status: 'tombstoned', updated_at: now })
        this.recordAudit(entry.subject_id, 'memory_entry_tombstoned', {
          entryId: entry.id, reason: 'source_episode_deleted', episodeId: id,
        })
      }
      // v0.9 (FR-31 / C-17): relationship evidence derived from this episode
      // is removed and each affected relationship's evidence_count recomputed.
      // Fewer than two independent sources → review_needed=1 + "依据不足";
      // the summary itself is NEVER rolled back automatically (D11).
      try {
        const evidenceRows = this.db.prepare(
          "SELECT id, relationship_id, evidence_ref, source_key FROM relationship_evidence WHERE subject_id = ? AND state = 'active'",
        ).all(row.subject_id)
        const affected = new Set()
        for (const evidence of evidenceRows) {
          const evidenceRef = String(evidence.evidence_ref ?? '')
          const sourceKey = String(evidence.source_key ?? '')
          const derived = evidenceRef === id
            || evidenceRef === `episode:${id}`
            || evidenceRef.startsWith(`episode:${id}#`)
            || sourceKey === `episode:${id}`
            || sourceKey === id
          if (!derived) continue
          this.db.prepare('DELETE FROM relationship_evidence WHERE id = ?').run(evidence.id)
          affected.add(evidence.relationship_id)
        }
        for (const relationshipId of affected) {
          this.recomputeRelationshipEvidence(relationshipId, { now, markReview: true })
        }
      } catch { /* pre-v5 schema: no relationship evidence table to propagate into */ }
      // v1.0 batch 4 (FR-48 / C-24): graph evidence derived from this episode
      // is invalidated; edges left without active evidence become `invalidated`
      // and never come back. Pending extraction candidates citing it are
      // rejected(evidence_deleted). Same transaction as the episode delete.
      try {
        graph.invalidateRelationsForSource(this, { subjectId: row.subject_id, kind: 'episode', sourceId: id, now })
      } catch { /* v6 graph tables absent on a pre-v6 database */ }
      // FR-60 §3.6: habit evidence pointing at a deleted source episode is
      // stripped in the same transaction (<3 valid refs -> insufficient).
      try {
        const detached = detachHabitEvidence(this.db, row.subject_id, id, { guard: false, now })
        if (detached.count > 0) {
          this.recordAudit(row.subject_id, 'habit_evidence_detached', { count: detached.count, state: detached.state })
        }
      } catch { /* habit table absent on an older database */ }
      // v2.52.0 审计 P2-4：episode 的回忆分层 gist 跟着软删一起清掉，
      // 别让已删内容还从 gist 渠道留在库里或被导出。
      try {
        deleteEpisodeGistsForEpisode(this.db, { subjectId: row.subject_id, episodeId: id })
      } catch { /* pre-v15 database has no episode_gists table */ }
    })
    return true
  }

  correctEpisode(id, newContent, { reason = null, correctedBy = 'owner' } = {}) {
    const row = this.getEpisode(id)
    if (!row || row.deleted) return false
    this.transaction(() => {
      this.db.prepare(`INSERT INTO episode_corrections (id, episode_id, old_content, new_content, reason, corrected_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(`correction:${randomUUID()}`, id, row.content, newContent, reason, correctedBy, Date.now())
      this.db.prepare('UPDATE episodes SET content = ? WHERE id = ?').run(newContent, id)
      this.deleteEpisodeFts(id)
      this.insertEpisodeFts(id, newContent)
      // S1 (v0.8 audit): long-term entries derive from this episode. The
      // propagation runs inside the SAME transaction so a reader can never
      // observe the corrected episode next to an uncorrected entry.
      this.propagateEpisodeCorrectionUnsafe(row, newContent, { reason, correctedBy })
      this.db.prepare(`INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(`audit:${randomUUID()}`, row.subject_id, 'episode_correction', JSON.stringify({ episodeId: id, reason, correctedBy }), Date.now())
    })
    this.appendStateVersion({ subjectId: row.subject_id, entityType: 'episode', entityId: id, diff: { before: row.content, after: newContent, reason }, sourceRef: 'correction' })
    return true
  }

  /**
   * S1: propagate one episode correction into every ACTIVE memory entry that
   * cites the episode. Called inside the correction transaction.
   *   - entry content === old episode content → rewrite the entry body through
   *     the normal update path (content_hash, FTS, version bump, audit
   *     `memory_entry_corrected`);
   *   - entry content differs (owner-edited / derived summary) → only bump the
   *     version; the body is never rewritten silently;
   *   - in both cases the stored embedding row for the entry is deleted: it is
   *     bound to the old content hash, and the next backfill must embed the
   *     current text (re-embedding after a correction is the caller's job).
   * Restoring the original value propagates identically.
   */
  propagateEpisodeCorrectionUnsafe(episodeRow, newContent, { reason = null, correctedBy = 'owner', now = Date.now() } = {}) {
    const entries = this.db.prepare("SELECT * FROM memory_entries WHERE subject_id = ? AND status = 'active'").all(episodeRow.subject_id)
    const touched = []
    for (const entry of entries) {
      const refs = normalizeEvidenceRefs(entry.evidence_refs_json)
      if (!refs.some((ref) => ref.type === 'episode' && ref.id === episodeRow.id)) continue
      const textPropagated = String(entry.content) === String(episodeRow.content)
      if (textPropagated) {
        this._updateMemoryEntryUnsafe(entry.id, { content: String(newContent), updated_at: now })
        this.recordAudit(entry.subject_id, 'memory_entry_corrected', {
          entryId: entry.id, episodeId: episodeRow.id, reason, correctedBy,
          oldContentHash: entry.content_hash, newContentHash: contentHash(String(newContent)),
        })
      } else {
        this._updateMemoryEntryUnsafe(entry.id, { updated_at: now })
      }
      try {
        this.db.prepare("DELETE FROM embeddings WHERE owner_type = 'memory_entry' AND owner_id = ?").run(entry.id)
      } catch { /* embeddings table absent on a pre-v4 target */ }
      touched.push({ entryId: entry.id, textPropagated })
    }
    return touched
  }

  listEpisodeCorrections(id) {
    return this.db.prepare('SELECT * FROM episode_corrections WHERE episode_id = ? ORDER BY created_at DESC').all(id)
  }

  appendStateVersion({ subjectId, entityType, entityId, diff = {}, sourceRef = null }) {
    const version = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM state_versions WHERE entity_id = ?').get(entityId).v + 1
    const id = `state:${randomUUID()}`
    this.db.prepare(`INSERT INTO state_versions (id, subject_id, entity_type, entity_id, version, diff_json, source_ref, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, subjectId, entityType, entityId, version, JSON.stringify(diff), sourceRef, Date.now())
    return { id, version }
  }

  listStateVersions(entityId) {
    return this.db.prepare('SELECT * FROM state_versions WHERE entity_id = ? ORDER BY version DESC').all(entityId)
  }

  listDiaries(subjectId, day = null) {
    if (day === null) return this.db.prepare('SELECT * FROM diary_entries WHERE subject_id = ? ORDER BY day').all(subjectId)
    return this.db.prepare('SELECT * FROM diary_entries WHERE subject_id = ? AND day = ? ORDER BY created_at').all(subjectId, day)
  }

  listProspective(subjectId, status = null) {
    if (status === null) return this.db.prepare('SELECT * FROM prospective_items WHERE subject_id = ? ORDER BY created_at').all(subjectId)
    return this.db.prepare('SELECT * FROM prospective_items WHERE subject_id = ? AND status = ? ORDER BY created_at').all(subjectId, status)
  }

  setProspectiveStatus(id, status) {
    return this.db.prepare('UPDATE prospective_items SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id).changes > 0
  }

  setProspectiveDue(id, dueAt, status = 'active') {
    return this.db.prepare('UPDATE prospective_items SET due_at = ?, status = ?, updated_at = ? WHERE id = ?').run(dueAt, status, Date.now(), id).changes > 0
  }

  listReflections(subjectId) {
    return this.db.prepare('SELECT * FROM reflections WHERE subject_id = ? ORDER BY day DESC, created_at DESC').all(subjectId)
  }

  listSelfStates(subjectId, limit = 50) {
    return this.db.prepare('SELECT * FROM self_state_versions WHERE subject_id = ? ORDER BY version DESC LIMIT ?').all(subjectId, limit)
  }

  deleteCandidate(id) {
    return this.db.prepare('DELETE FROM encoding_candidates WHERE id = ?').run(id).changes > 0
  }

  addOpenDecision(decision) {
    const id = decision.id ?? `decision:${randomUUID()}`
    this.db.prepare(`INSERT OR IGNORE INTO open_decisions
      (id, subject_id, question, status, context, created_at, updated_at, options_json, wait_condition_json,
       condition_status, review_at, expected_outcome, action_ref, action_idempotency_key, result_ref, wake_id, provenance, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, decision.subjectId, decision.question, decision.status ?? 'open', decision.context ?? null, Date.now(), Date.now(),
      JSON.stringify(decision.options ?? []), JSON.stringify(decision.waitCondition ?? {}),
      decision.conditionStatus ?? 'pending', decision.reviewAt ?? null, decision.expectedOutcome ?? null,
      decision.actionRef ?? null, decision.actionIdempotencyKey ?? null, decision.resultRef ?? null,
      decision.wakeId ?? null, decision.provenance ?? null, decision.expiresAt ?? null)
    this.recordAudit(decision.subjectId, 'open_decision_created', { decisionId: id })
    return { id }
  }

  listOpenDecisions(subjectId, status = null) {
    if (status === null) return this.db.prepare('SELECT * FROM open_decisions WHERE subject_id = ? ORDER BY created_at DESC').all(subjectId)
    return this.db.prepare('SELECT * FROM open_decisions WHERE subject_id = ? AND status = ? ORDER BY created_at DESC').all(subjectId, status)
  }

  updateOpenDecision(id, { status, context, conditionStatus, resultRef, wakeId }) {
    return this.db.prepare(`UPDATE open_decisions SET status = COALESCE(?, status), context = COALESCE(?, context),
      condition_status = COALESCE(?, condition_status), result_ref = COALESCE(?, result_ref),
      wake_id = COALESCE(?, wake_id), updated_at = ? WHERE id = ?`)
      .run(status ?? null, context ?? null, conditionStatus ?? null, resultRef ?? null, wakeId ?? null, Date.now(), id).changes > 0
  }

  addSandboxItem(item) {
    const id = item.id ?? `sandbox:${randomUUID()}`
    const now = Date.now()
    this.db.prepare(`INSERT OR IGNORE INTO sandbox_items (id, subject_id, kind, content, status, due_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, item.subjectId, item.kind ?? 'note', item.content, item.status ?? 'active', item.dueAt ?? null, now, now)
    this.recordAudit(item.subjectId, 'sandbox_item_added', { itemId: id, kind: item.kind ?? 'note' })
    return { id }
  }

  listSandboxItems(subjectId, status = null) {
    if (status === null) return this.db.prepare('SELECT * FROM sandbox_items WHERE subject_id = ? ORDER BY created_at DESC').all(subjectId)
    return this.db.prepare('SELECT * FROM sandbox_items WHERE subject_id = ? AND status = ? ORDER BY created_at DESC').all(subjectId, status)
  }

  updateSandboxItem(id, { content, status, dueAt }) {
    return this.db.prepare('UPDATE sandbox_items SET content = COALESCE(?, content), status = COALESCE(?, status), due_at = COALESCE(?, due_at), updated_at = ? WHERE id = ?')
      .run(content ?? null, status ?? null, dueAt ?? null, Date.now(), id).changes > 0
  }

  deleteSandboxItem(id) {
    return this.db.prepare('DELETE FROM sandbox_items WHERE id = ?').run(id).changes > 0
  }

  addHabitPattern(pattern) {
    const id = pattern.id ?? `habit:${randomUUID()}`
    const now = Date.now()
    this.db.prepare(`INSERT OR IGNORE INTO habit_patterns
      (id, subject_id, cue, action, result, strength, use_count, last_used_at, created_at,
       success_count, failure_count, corrected_count, last_outcome, last_outcome_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, pattern.subjectId, pattern.cue, pattern.action, pattern.result ?? null, pattern.strength ?? 0.5,
      pattern.useCount ?? 1, pattern.lastUsedAt ?? now, pattern.createdAt ?? now,
      pattern.successCount ?? pattern.success_count ?? 0,
      pattern.failureCount ?? pattern.failure_count ?? 0,
      pattern.correctedCount ?? pattern.corrected_count ?? 0,
      pattern.lastOutcome ?? pattern.last_outcome ?? null,
      pattern.lastOutcomeAt ?? pattern.last_outcome_at ?? null,
      pattern.updatedAt ?? pattern.updated_at ?? now)
    this.recordAudit(pattern.subjectId, 'habit_pattern_added', { habitId: id, cue: pattern.cue, action: pattern.action })
    return { id }
  }

  listHabitPatterns(subjectId) {
    return this.db.prepare('SELECT * FROM habit_patterns WHERE subject_id = ? ORDER BY strength DESC, last_used_at DESC').all(subjectId)
  }

  deleteHabitPattern(id) {
    return this.db.prepare('DELETE FROM habit_patterns WHERE id = ?').run(id).changes > 0
  }

  /* ---- v0.9 batch 5: habit shadow-strength writers (FR-38; C-19) ---- */

  /**
   * INSERT OR IGNORE one shadow habit. The v0.8 `addHabitPattern` above keeps
   * its behavior (including the audit event); this method is the batch-5
   * writer: no audit with raw cue/action text, counters default 0, and it
   * never overwrites an existing row (the shadow strength is only changed by
   * `updateHabitStrength`).
   */
  upsertHabitPattern(pattern = {}) {
    if (typeof pattern.id !== 'string' || pattern.id.length === 0) throw new Error('habit id is required')
    if (typeof pattern.subjectId !== 'string' || pattern.subjectId.length === 0) throw new Error('habit subjectId is required')
    const now = pattern.updatedAt ?? pattern.updated_at ?? Date.now()
    const result = this.db.prepare(`INSERT OR IGNORE INTO habit_patterns
      (id, subject_id, cue, action, result, strength, use_count, last_used_at, created_at,
       success_count, failure_count, corrected_count, last_outcome, last_outcome_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      pattern.id, pattern.subjectId, pattern.cue ?? '', pattern.action ?? '', pattern.result ?? null,
      pattern.strength ?? 0.5,
      pattern.useCount ?? pattern.use_count ?? 0,
      pattern.lastUsedAt ?? pattern.last_used_at ?? now,
      pattern.createdAt ?? pattern.created_at ?? now,
      pattern.successCount ?? pattern.success_count ?? 0,
      pattern.failureCount ?? pattern.failure_count ?? 0,
      pattern.correctedCount ?? pattern.corrected_count ?? 0,
      pattern.lastOutcome ?? pattern.last_outcome ?? null,
      pattern.lastOutcomeAt ?? pattern.last_outcome_at ?? null,
      now)
    return { id: pattern.id, inserted: Number(result.changes) > 0 }
  }

  getHabitPattern(id) {
    return this.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id) ?? null
  }

  /**
   * Update only the shadow-strength fields of one habit, scoped to its
   * subject (never crosses subjects, never deletes, never touches cue/action).
   * Returns true when a row changed.
   */
  updateHabitStrength(id, patch = {}) {
    if (typeof id !== 'string' || id.length === 0) return false
    if (typeof patch.subjectId !== 'string' || patch.subjectId.length === 0) return false
    const now = patch.updatedAt ?? patch.updated_at ?? Date.now()
    const changes = this.db.prepare(`UPDATE habit_patterns SET
      strength = ?, use_count = ?, success_count = ?, failure_count = ?, corrected_count = ?,
      last_outcome = ?, last_outcome_at = ?, last_used_at = ?, updated_at = ?
      WHERE id = ? AND subject_id = ?`).run(
      patch.strength ?? 0.5,
      patch.useCount ?? patch.use_count ?? 0,
      patch.successCount ?? patch.success_count ?? 0,
      patch.failureCount ?? patch.failure_count ?? 0,
      patch.correctedCount ?? patch.corrected_count ?? 0,
      patch.lastOutcome ?? patch.last_outcome ?? null,
      patch.lastOutcomeAt ?? patch.last_outcome_at ?? null,
      patch.lastUsedAt ?? patch.last_used_at ?? now,
      now, id, patch.subjectId).changes
    return Number(changes) > 0
  }

  /**
   * FR-60 §3.1: update only the versioned `result` sidecar of one habit row,
   * scoped to its subject (never touches cue/action/strength fields).
   */
  updateHabitMeta(id, patch = {}) {
    if (typeof id !== 'string' || id.length === 0) return false
    const now = patch.updatedAt ?? patch.updated_at ?? Date.now()
    const changes = this.db.prepare('UPDATE habit_patterns SET result = ?, updated_at = ? WHERE id = ? AND subject_id = ?')
      .run(patch.result ?? null, now, id, patch.subjectId ?? 'default').changes
    return Number(changes) > 0
  }

  /**
   * Read-only cleaning for owner exports: drop evidence refs whose episode is
   * deleted or behind an active guard. Never writes the database.
   */
  _cleanHabitRowForExport(row, subjectId) {
    const sidecar = parseHabitSidecar(row.result)
    if (!sidecar) return row
    let dropped = new Set()
    try {
      for (const episode of this.db.prepare('SELECT id FROM episodes WHERE subject_id = ? AND deleted = 1').all(subjectId)) {
        dropped.add(`episode:${episode.id}`)
      }
      for (const guard of this.db.prepare(`SELECT target_id FROM recall_guards
        WHERE subject_id = ? AND target_kind = 'episode' AND revoked_at IS NULL`).all(subjectId)) {
        dropped.add(`episode:${guard.target_id}`)
      }
    } catch { dropped = new Set() }
    if (dropped.size === 0) return row
    const evidenceRefs = sidecar.evidenceRefs.filter((ref) => !dropped.has(ref))
    return { ...row, result: JSON.stringify({ ...sidecar, evidenceRefs }) }
  }

  /* ---- v0.9 batch 5: wake checkpoint accessors (FR-37) ---- */

  /** Persisted wake tick checkpoint (wake_scheduler_meta), null when unset. */
  getLastTickAt(subjectId = 'default') {
    try {
      const row = this.db.prepare('SELECT last_tick_at FROM wake_scheduler_meta WHERE subject_id = ?').get(subjectId)
      const at = Number(row?.last_tick_at)
      return Number.isFinite(at) && at > 0 ? at : null
    } catch { return null }
  }

  /** Persist the wake tick checkpoint; the wake_scheduler_* tables stay lazy-created. */
  setLastTickAt(subjectId = 'default', at = Date.now(), outcome = 'manual') {
    try {
      this.db.prepare(`INSERT INTO wake_scheduler_meta (subject_id, last_tick_at, last_wake_id, last_tick_outcome, updated_at)
        VALUES (?, ?, NULL, ?, ?)
        ON CONFLICT(subject_id) DO UPDATE SET last_tick_at = excluded.last_tick_at,
          last_tick_outcome = excluded.last_tick_outcome, updated_at = excluded.updated_at`)
        .run(subjectId, at, outcome, Date.now())
      return true
    } catch { return false }
  }

  /* ---- v0.9 batch 1: process runner / affect / relationship evidence ---- */

  enqueueProcessItem({ process: processName, subjectId = 'default', itemKey, payload = {}, dueAt = Date.now(), now = Date.now(), id = null } = {}) {
    if (typeof processName !== 'string' || processName.length === 0) throw new Error('process is required')
    if (typeof itemKey !== 'string' || itemKey.length === 0) throw new Error('itemKey is required')
    const rowId = typeof id === 'string' && id.length > 0 ? id : `pq:${randomUUID()}`
    const result = this.db.prepare(`INSERT OR IGNORE INTO process_queue
      (id, process, subject_id, item_key, payload_json, due_at, status, attempts, claimed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)`).run(
      rowId, processName, subjectId, itemKey, jsonText(payload, '{}'), dueAt, now, now)
    return { inserted: result.changes === 1, id: rowId }
  }

  listProcessQueue(processName, subjectId = 'default', { status = null, limit = 100 } = {}) {
    if (status === null) {
      return this.db.prepare('SELECT * FROM process_queue WHERE process = ? AND subject_id = ? ORDER BY due_at, id LIMIT ?')
        .all(processName, subjectId, limit)
    }
    return this.db.prepare('SELECT * FROM process_queue WHERE process = ? AND subject_id = ? AND status = ? ORDER BY due_at, id LIMIT ?')
      .all(processName, subjectId, status, limit)
  }

  getProcessRun(runKey) {
    return this.db.prepare('SELECT * FROM process_runs WHERE run_key = ?').get(runKey) ?? null
  }

  listProcessRuns(subjectId = 'default', { process: processName = null, limit = 50, offset = 0 } = {}) {
    const cols = 'id, run_key, process, subject_id, trigger, epoch, status, window_start, window_end, input_count, output_count, lease_epoch, attempts, started_at, finished_at, error'
    if (processName === null) {
      const total = this.db.prepare('SELECT COUNT(*) AS n FROM process_runs WHERE subject_id = ?').get(subjectId).n
      const items = this.db.prepare(`SELECT ${cols} FROM process_runs WHERE subject_id = ? ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`)
        .all(subjectId, limit, offset)
      return { total, items }
    }
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM process_runs WHERE subject_id = ? AND process = ?').get(subjectId, processName).n
    const items = this.db.prepare(`SELECT ${cols} FROM process_runs WHERE subject_id = ? AND process = ? ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(subjectId, processName, limit, offset)
    return { total, items }
  }

  getProcessState(processName, subjectId = 'default') {
    return this.db.prepare('SELECT * FROM process_state WHERE process = ? AND subject_id = ?').get(processName, subjectId) ?? null
  }

  listProcessStates(subjectId = 'default') {
    return this.db.prepare('SELECT * FROM process_state WHERE subject_id = ? ORDER BY process').all(subjectId)
  }

  addAffectMarker(marker) {
    const id = marker.id ?? `affect:${randomUUID()}`
    const now = marker.createdAt ?? marker.created_at ?? Date.now()
    const expiresAt = marker.expiresAt ?? marker.expires_at ?? (now + 24 * 60 * 60 * 1000)
    const target = marker.target ?? null
    let result
    try {
      // v2.41.0：target（bot|self|other，可空）— 情绪归因。
      result = this.db.prepare(`INSERT OR IGNORE INTO affect_markers
        (id, subject_id, kind, intensity, half_life_hours, cause_summary, evidence_refs_json, state, created_at, expires_at, target)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, marker.subjectId ?? marker.subject_id ?? 'default', marker.kind, Number(marker.intensity) || 0,
        Number(marker.halfLifeHours ?? marker.half_life_hours) || 12,
        String(marker.causeSummary ?? marker.cause_summary ?? '').slice(0, 200),
        jsonText(marker.evidenceRefs ?? marker.evidence_refs_json, '[]'),
        marker.state ?? 'active', now, expiresAt, target === null || target === undefined ? null : String(target))
    } catch {
      // 老 schema（无 target 列）→ 退回旧插入。
      result = this.db.prepare(`INSERT OR IGNORE INTO affect_markers
        (id, subject_id, kind, intensity, half_life_hours, cause_summary, evidence_refs_json, state, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, marker.subjectId ?? marker.subject_id ?? 'default', marker.kind, Number(marker.intensity) || 0,
        Number(marker.halfLifeHours ?? marker.half_life_hours) || 12,
        String(marker.causeSummary ?? marker.cause_summary ?? '').slice(0, 200),
        jsonText(marker.evidenceRefs ?? marker.evidence_refs_json, '[]'),
        marker.state ?? 'active', now, expiresAt)
    }
    return { id, inserted: result.changes === 1 }
  }

  listAffectMarkers(subjectId = 'default', { activeOnly = false, now = null, limit = 100 } = {}) {
    if (activeOnly) {
      const at = now ?? Date.now()
      return this.db.prepare("SELECT * FROM affect_markers WHERE subject_id = ? AND state = 'active' AND expires_at > ? ORDER BY created_at DESC LIMIT ?")
        .all(subjectId, at, limit)
    }
    return this.db.prepare('SELECT * FROM affect_markers WHERE subject_id = ? ORDER BY created_at DESC LIMIT ?').all(subjectId, limit)
  }

  addRelationshipEvidence(item) {
    const id = item.id ?? `relev:${randomUUID()}`
    const now = item.createdAt ?? item.created_at ?? Date.now()
    const result = this.db.prepare(`INSERT OR IGNORE INTO relationship_evidence
      (id, subject_id, relationship_id, evidence_kind, evidence_ref, source_key, polarity, excerpt_hash, observed_at, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, item.subjectId ?? item.subject_id ?? 'default', item.relationshipId ?? item.relationship_id,
      item.evidenceKind ?? item.evidence_kind, item.evidenceRef ?? item.evidence_ref,
      item.sourceKey ?? item.source_key, item.polarity ?? 'support', item.excerptHash ?? item.excerpt_hash ?? null,
      item.observedAt ?? item.observed_at ?? now, item.state ?? 'active', now)
    return { id, inserted: result.changes === 1 }
  }

  listRelationshipEvidence(relationshipId, { state = null, limit = 200 } = {}) {
    if (state === null) {
      return this.db.prepare('SELECT * FROM relationship_evidence WHERE relationship_id = ? ORDER BY observed_at, id LIMIT ?')
        .all(relationshipId, limit)
    }
    return this.db.prepare('SELECT * FROM relationship_evidence WHERE relationship_id = ? AND state = ? ORDER BY observed_at, id LIMIT ?')
      .all(relationshipId, state, limit)
  }

  /* ---- v0.9 batch 2: relationship/evidence/affect read-write helpers ---- */

  listRelationships(subjectId = 'default') {
    return this.db.prepare('SELECT * FROM relationships WHERE subject_id = ? ORDER BY updated_at, id').all(subjectId)
  }

  getRelationship(id) {
    return this.db.prepare('SELECT * FROM relationships WHERE id = ?').get(id) ?? null
  }

  findRelationshipByTarget(subjectId, target) {
    return this.db.prepare('SELECT * FROM relationships WHERE subject_id = ? AND target = ? ORDER BY updated_at, id LIMIT 1')
      .get(subjectId, target) ?? null
  }

  /**
   * Whitelisted relationship field update (review flags / version / counts).
   * `summary` is deliberately NOT writable here: relationship-service.mjs is
   * the single write entry point for a relationship conclusion.
   */
  updateRelationship(id, patch = {}) {
    const columns = {
      evidenceRefs: 'evidence_refs_json',
      evidenceCount: 'evidence_count', reviewNeeded: 'review_needed',
      reviewNote: 'review_note', version: 'version', updatedAt: 'updated_at',
    }
    const fields = []
    const args = []
    for (const [key, column] of Object.entries(columns)) {
      if (!Object.hasOwn(patch ?? {}, key) || patch[key] === undefined) continue
      let value = patch[key]
      if (key === 'evidenceRefs') value = JSON.stringify(Array.isArray(value) ? value : [])
      fields.push(`${column} = ?`)
      args.push(value)
    }
    if (fields.length === 0) return false
    args.push(id)
    return this.db.prepare(`UPDATE relationships SET ${fields.join(', ')} WHERE id = ?`).run(...args).changes > 0
  }

  /** Mark expired affect markers (state='expired'); rows are kept, not deleted. */
  expireAffectMarkers(subjectId = 'default', now = Date.now()) {
    return this.db.prepare("UPDATE affect_markers SET state = 'expired' WHERE subject_id = ? AND state = 'active' AND expires_at <= ?")
      .run(subjectId, now).changes
  }

  /** Next version for a self-state layer: per-layer MAX(version)+1. */
  nextSelfStateVersion(subjectId = 'default', layer = 'narrative') {
    const row = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM self_state_versions WHERE subject_id = ? AND layer = ?')
      .get(subjectId, layer)
    return (Number(row?.v) || 0) + 1
  }

  /**
   * Recompute `evidence_count` (distinct active source keys) and review flags
   * from `relationship_evidence`. Never touches the summary. `markReview`
   * marks `< 2` sources as `review_needed=1` + `依据不足` (delete propagation).
   */
  recomputeRelationshipEvidence(relationshipId, { now = Date.now(), markReview = true } = {}) {
    const row = this.getRelationship(relationshipId)
    if (!row) return null
    const rows = this.db.prepare("SELECT * FROM relationship_evidence WHERE relationship_id = ? AND state = 'active'").all(relationshipId)
    const keys = new Set()
    const conflictKeys = new Set()
    for (const evidence of rows) {
      const key = typeof evidence.source_key === 'string' && evidence.source_key.length > 0
        ? evidence.source_key : `ref:${evidence.evidence_ref}`
      keys.add(key)
      if (evidence.polarity === 'conflict') conflictKeys.add(key)
    }
    let reviewNeeded = Number(row.review_needed) || 0
    let reviewNote = row.review_note ?? null
    if (conflictKeys.size >= 2) { reviewNeeded = 1; reviewNote = '存在不同说法，待确认' }
    else if (markReview && keys.size < 2) { reviewNeeded = 1; reviewNote = '依据不足' }
    this.db.prepare('UPDATE relationships SET evidence_count = ?, review_needed = ?, review_note = ?, updated_at = ? WHERE id = ?')
      .run(keys.size, reviewNeeded, reviewNote, now, relationshipId)
    return {
      evidenceCount: keys.size, reviewNeeded, reviewNote,
      rows: rows.length, conflictCount: conflictKeys.size,
    }
  }

  exportSubject(subjectId, options = {}) {
    const safeAll = (sql, ...args) => { try { return this.db.prepare(sql).all(...args) } catch { return [] } }
    const out = {
      version: 1,
      exportedAt: Date.now(),
      subjectId,
      episodes: this.db.prepare('SELECT * FROM episodes WHERE subject_id = ? AND deleted = 0 ORDER BY created_at').all(subjectId),
      candidates: this.db.prepare('SELECT * FROM encoding_candidates WHERE subject_id = ? ORDER BY created_at').all(subjectId),
      diary: this.listDiaries(subjectId),
      reflections: this.listReflections(subjectId),
      selfStates: this.listSelfStates(subjectId),
      // v0.8 long-term semantic layer: exported so a restore keeps the
      // entries. Derived FTS/vector rows are rebuilt on import; tombstoned
      // entries are exported for the ledger trail but skipped on import.
      memoryEntries: this.db.prepare('SELECT * FROM memory_entries WHERE subject_id = ? ORDER BY created_at').all(subjectId),
      // v0.9 batch 1: relationships + evidence, affect markers, habit columns,
      // self-state layer columns and process receipts (text-free projections).
      relationships: this.db.prepare('SELECT * FROM relationships WHERE subject_id = ? ORDER BY updated_at, id').all(subjectId),
      relationshipEvidence: this.db.prepare(`SELECT id, subject_id, relationship_id, evidence_kind, evidence_ref, source_key,
        polarity, excerpt_hash, observed_at, state, created_at FROM relationship_evidence WHERE subject_id = ? ORDER BY created_at`).all(subjectId),
      affectMarkers: this.db.prepare(`SELECT id, subject_id, kind, intensity, half_life_hours, evidence_refs_json, state,
        created_at, expires_at, target FROM affect_markers WHERE subject_id = ? ORDER BY created_at`).all(subjectId),
      // v2.42.0 审计 P1-1: people / mood_states 也进导出面（导入与恢复同步覆盖）。
      people: safeAll('SELECT * FROM people WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      moodStates: safeAll('SELECT * FROM mood_states WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      // v2.44.0 审计 P1-3: relationship_events（D4 关系事件账本）也进导出面。
      relationshipEvents: safeAll('SELECT * FROM relationship_events WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      // v2.69.0：people_interaction_states（短期互动状态 + 边界罚分）也进导出面。
      peopleInteractionStates: safeAll('SELECT * FROM people_interaction_states WHERE subject_id = ? ORDER BY person_id', subjectId),
      // v2.50.0 回忆分层：episode_gists（原文之外的总结/经验层）也进导出面。
      // v2.52.0 审计 P2-4：只导出属于未删 episode 的 gist。
      episodeGists: safeAll(`SELECT g.* FROM episode_gists g
        JOIN episodes e ON e.id = g.episode_id AND e.subject_id = g.subject_id
        WHERE g.subject_id = ? AND (e.deleted IS NULL OR e.deleted = 0)
        ORDER BY g.created_at, g.id`, subjectId),
      // v2.58.0 会话级记忆档位（long/work/all）：跟 subject 走，导出/导入/恢复一起带。
      sessionMemoryModes: safeAll('SELECT * FROM session_memory_modes WHERE subject_id = ? ORDER BY session_id', subjectId),
      habitPatterns: this.db.prepare('SELECT * FROM habit_patterns WHERE subject_id = ? ORDER BY created_at').all(subjectId)
        .map((row) => this._cleanHabitRowForExport(row, subjectId)),
      processRuns: this.db.prepare(`SELECT id, run_key, process, subject_id, trigger, epoch, status, window_start, window_end,
        input_count, output_count, lease_epoch, attempts, started_at, finished_at FROM process_runs WHERE subject_id = ? ORDER BY started_at`).all(subjectId),
      processQueue: this.db.prepare(`SELECT id, process, subject_id, item_key, due_at, status, attempts, claimed_at,
        created_at, updated_at FROM process_queue WHERE subject_id = ? ORDER BY created_at`).all(subjectId),
      processState: this.db.prepare(`SELECT process, subject_id, cursor_json, last_run_at, last_status, consecutive_failures,
        paused, paused_reason, updated_at FROM process_state WHERE subject_id = ? ORDER BY process`).all(subjectId),
      // v1.0 (NFR-23): the 15 v6 tables. Document versions/FTS follow their
      // parent document; item groups follow their group; the rest are keyed
      // by subject_id.
      contextTags: safeAll('SELECT * FROM context_tags WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      contextVocab: safeAll('SELECT * FROM context_vocab WHERE subject_id = ? ORDER BY dim, value', subjectId),
      groups: safeAll('SELECT * FROM groups WHERE subject_id = ? ORDER BY sort_order, id', subjectId),
      itemGroups: safeAll(`SELECT ig.* FROM item_groups ig JOIN groups g ON g.id = ig.group_id
        WHERE g.subject_id = ? ORDER BY ig.created_at, ig.group_id, ig.owner_kind, ig.owner_id`, subjectId),
      recallGuards: safeAll('SELECT * FROM recall_guards WHERE subject_id = ? ORDER BY updated_at, id', subjectId),
      documents: safeAll('SELECT * FROM documents WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      documentVersions: safeAll(`SELECT dv.* FROM document_versions dv JOIN documents d ON d.id = dv.document_id
        WHERE d.subject_id = ? ORDER BY dv.document_id, dv.version`, subjectId),
      documentsFts: safeAll(`SELECT f.document_id, f.content_tokens FROM documents_fts f
        JOIN documents d ON d.id = f.document_id WHERE d.subject_id = ? ORDER BY f.document_id`, subjectId),
      documentProposals: safeAll('SELECT * FROM document_proposals WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      entities: safeAll('SELECT * FROM entities WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      entityAliases: safeAll('SELECT * FROM entity_aliases WHERE subject_id = ? ORDER BY alias, entity_id', subjectId),
      relations: safeAll('SELECT * FROM relations WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      relationEvidence: safeAll('SELECT * FROM relation_evidence WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      graphExtractionCandidates: safeAll('SELECT * FROM graph_extraction_candidates WHERE subject_id = ? ORDER BY created_at, id', subjectId),
      graphExtractionRuns: safeAll('SELECT * FROM graph_extraction_runs WHERE subject_id = ? ORDER BY started_at, id', subjectId),
    }
    // FR-46 / C-20: an export can be scoped to one group. The package then
    // carries only that group's members (memory entries, episodes, entities),
    // their tags/guards and the dependency rows belonging to those members;
    // subject-wide rows that are not members (diaries, reflections, process
    // receipts, documents, inferences, vocab, graph runs) stay out. The group
    // row and its membership travel with the package so a restore keeps the
    // grouping. `groups` has no `active` field: a group is a scope, not a gate.
    const exportGroupId = typeof options.group === 'string' && options.group.trim().length > 0
      ? options.group.trim()
      : (typeof options.groupId === 'string' && options.groupId.trim().length > 0 ? options.groupId.trim() : null)
    if (exportGroupId) {
      const group = this.db.prepare('SELECT * FROM groups WHERE id = ? AND subject_id = ?').get(exportGroupId, subjectId)
      if (!group) throw new ContextStoreError('GROUP_NOT_FOUND', `group not found: ${exportGroupId}`)
      const memberIds = { memory_entry: new Set(), episode: new Set(), entity: new Set() }
      for (const row of this.db.prepare('SELECT owner_kind, owner_id FROM item_groups WHERE group_id = ?').all(exportGroupId)) {
        if (memberIds[row.owner_kind]) memberIds[row.owner_kind].add(row.owner_id)
      }
      out.groups = [group]
      out.itemGroups = out.itemGroups.filter((row) => row.group_id === exportGroupId)
      out.memoryEntries = out.memoryEntries.filter((row) => memberIds.memory_entry.has(row.id))
      out.episodes = out.episodes.filter((row) => memberIds.episode.has(row.id))
      out.entities = out.entities.filter((row) => memberIds.entity.has(row.id))
      const entityIds = new Set(out.entities.map((row) => row.id))
      out.entityAliases = out.entityAliases.filter((row) => entityIds.has(row.entity_id))
      out.relations = out.relations.filter((row) => entityIds.has(row.from_entity_id) && entityIds.has(row.to_entity_id))
      const relationIds = new Set(out.relations.map((row) => row.id))
      out.relationEvidence = out.relationEvidence.filter((row) => relationIds.has(row.relation_id))
      const memberKeys = new Set([
        ...[...memberIds.memory_entry].map((id) => `memory_entry:${id}`),
        ...[...memberIds.episode].map((id) => `episode:${id}`),
        ...[...memberIds.entity].map((id) => `entity:${id}`),
      ])
      out.contextTags = out.contextTags.filter((row) => memberKeys.has(`${row.owner_kind}:${row.owner_id}`))
      out.recallGuards = out.recallGuards.filter((row) => memberKeys.has(`${row.target_kind}:${row.target_id}`))
      out.candidates = []
      out.diary = []
      out.reflections = []
      out.selfStates = []
      out.relationships = []
      out.relationshipEvidence = []
      out.affectMarkers = []
      out.people = []
      out.moodStates = []
      out.relationshipEvents = []
      out.peopleInteractionStates = []
      out.episodeGists = []
      out.sessionMemoryModes = []
      out.habitPatterns = []
      out.processRuns = []
      out.processQueue = []
      out.processState = []
      out.contextVocab = []
      out.documents = []
      out.documentVersions = []
      out.documentsFts = []
      out.documentProposals = []
      out.graphExtractionCandidates = []
      out.graphExtractionRuns = []
      out.group = { id: group.id, name: group.name }
    }
    // v1.0 batch 5 (FR-49; C-25): `private` guarded content leaves the package
    // only with an explicit C-08 authorization (checked by the caller). Without
    // it, drop the content, every row that points at it as evidence and every
    // derived copy. `never_mention` guards stay in the package as normal
    // guard rows (the guard travels with the export).
    const includePrivate = options.includePrivate === true
    const guards = Array.isArray(out.recallGuards) ? out.recallGuards : []
    const privateIds = new Set()
    for (const guard of guards) {
      if (guard && guard.policy === 'private' && (guard.revoked_at === null || guard.revoked_at === undefined)
        && typeof guard.target_id === 'string') {
        privateIds.add(guard.target_id)
      }
    }
    const refsPrivate = (value) => {
      let refs = value
      if (typeof value === 'string') {
        try { refs = JSON.parse(value) } catch { refs = [] }
      }
      if (!Array.isArray(refs)) return false
      return refs.some((ref) => {
        const id = typeof ref === 'string' ? ref.split('#')[0] : (ref && typeof ref === 'object' ? ref.id : null)
        return typeof id === 'string' && (privateIds.has(id) || (id.startsWith('episode:') && privateIds.has(id.slice('episode:'.length))))
      })
    }
    let skippedPrivate = 0
    if (!includePrivate && privateIds.size > 0) {
      const keep = (key, predicate) => {
        const rows = Array.isArray(out[key]) ? out[key] : []
        const kept = rows.filter(predicate)
        skippedPrivate += rows.length - kept.length
        out[key] = kept
      }
      const isPriv = (id) => typeof id === 'string' && privateIds.has(id)
      keep('episodes', (row) => !isPriv(row.id))
      keep('candidates', (row) => !isPriv(row.id) && !isPriv(row.source_ref))
      keep('diary', (row) => !isPriv(row.id) && !refsPrivate(row.source_refs_json ?? row.source_refs))
      keep('reflections', (row) => !isPriv(row.id))
      keep('selfStates', (row) => !isPriv(row.id))
      keep('memoryEntries', (row) => !isPriv(row.id) && !refsPrivate(row.evidence_refs_json ?? row.evidence_refs)
        && !refsPrivate(row.supersedes_json ?? row.supersedes) && !isPriv(row.superseded_by) && !isPriv(row.merged_into))
      keep('relationships', (row) => !isPriv(row.id) && !isPriv(row.target)
        && !refsPrivate(row.evidence_refs_json ?? row.evidence_refs))
      keep('relationshipEvidence', (row) => !isPriv(row.id) && !isPriv(String(row.evidence_ref ?? '').split('#')[0]))
      keep('affectMarkers', (row) => !isPriv(row.id) && !refsPrivate(row.evidence_refs_json ?? row.evidence_refs))
      keep('people', (row) => !isPriv(row.id))
      keep('moodStates', (row) => !isPriv(row.id) && !refsPrivate(row.evidence_refs_json ?? row.evidence_refs))
      keep('relationshipEvents', (row) => !isPriv(row.id) && !isPriv(String(row.evidence_ref ?? '').split('#')[0]))
      keep('peopleInteractionStates', (row) => !isPriv(row.person_id) && !isPriv(row.subject_id))
      keep('episodeGists', (row) => !isPriv(row.id) && !isPriv(row.episode_id))
      keep('habitPatterns', (row) => !isPriv(row.id))
      keep('contextTags', (row) => !isPriv(row.id) && !isPriv(row.owner_id))
      keep('groups', (row) => !isPriv(row.id))
      keep('itemGroups', (row) => !isPriv(row.group_id) && !isPriv(row.owner_id))
      keep('documents', (row) => !isPriv(row.id))
      keep('documentVersions', (row) => !isPriv(row.document_id))
      keep('documentsFts', (row) => !isPriv(row.document_id))
      keep('documentProposals', (row) => !isPriv(row.id) && !isPriv(row.document_id))
      keep('entities', (row) => !isPriv(row.id) && !isPriv(row.merged_into))
      keep('entityAliases', (row) => !isPriv(row.entity_id))
      keep('relations', (row) => !isPriv(row.id) && !isPriv(row.from_entity_id) && !isPriv(row.to_entity_id)
        && !refsPrivate(row.evidence_refs_json ?? row.evidence_refs))
      keep('relationEvidence', (row) => !isPriv(row.id) && !isPriv(row.relation_id)
        && !isPriv(String(row.evidence_ref ?? '').split('#')[0]))
      keep('graphExtractionCandidates', (row) => !isPriv(row.id) && !refsPrivate(row.evidence_refs_json ?? row.evidence_refs))
    }
    const neverMention = guards.filter((guard) => guard && guard.policy === 'never_mention'
      && (guard.revoked_at === null || guard.revoked_at === undefined)).length
    const privateGuardCount = guards.filter((guard) => guard && guard.policy === 'private'
      && (guard.revoked_at === null || guard.revoked_at === undefined)).length
    out.schemaVersion = CURRENT_SCHEMA_VERSION
    out.guardsCount = guards.length
    out.neverMentionCount = neverMention
    out.skipped_private = skippedPrivate
    out.private_authorized = includePrivate
    out.private_targets = privateIds.size
    return out
  }

  importSubject(data, options = {}) {
    const subjectId = data?.subjectId ?? 'default'
    // FR-39 (v0.9 batch 6): a package exported before an owner purge must not
    // resurrect the cleared inferences. Callers pass the purge watermark
    // (`purgeBefore`, from the latest `inferences_purged` audit row / the
    // `process_purge` tombstone); rows at or before it are skipped.
    const purgeBeforeRaw = options.purgeBefore ?? data?.purgeBefore ?? null
    const purgeBefore = Number.isFinite(Number(purgeBeforeRaw)) && Number(purgeBeforeRaw) > 0
      ? Number(purgeBeforeRaw)
      : null
    const purgedAtOrBefore = (createdAt) => purgeBefore !== null && Number(createdAt) <= purgeBefore
    const skippedPurged = {
      relationships: 0, relationshipEvidence: 0, affectMarkers: 0, habitPatterns: 0,
      processRuns: 0, processQueue: 0, processStates: 0, selfStates: 0,
    }
    // G5 (v0.8 audit): an import from an old export must not revive ids that
    // the live tombstone ledger already deleted (cross-database or fresh
    // instance). Callers pass the ledger targets (the UI reads the live
    // governance ledger); collectTombstoneTargets accepts plain ids, ledger
    // records (`{kind:'tombstone', targets:[...]}`) or an id map.
    const tombstones = collectTombstoneTargets(options.tombstones ?? options.tombstoneTargets ?? data?.tombstones ?? [])
    // G5: what THIS database already tombstoned stays dead too (same-store
    // re-import after deleteEpisode / softDeleteMemoryEntry).
    try {
      for (const row of this.db.prepare('SELECT id FROM episodes WHERE deleted = 1').all()) tombstones.add(row.id)
      for (const row of this.db.prepare("SELECT id FROM memory_entries WHERE status = 'tombstoned'").all()) tombstones.add(row.id)
      for (const row of this.db.prepare("SELECT id FROM encoding_candidates WHERE status IN ('tombstoned', 'deleted')").all()) tombstones.add(row.id)
    } catch { /* partial schema: nothing to add */ }
    const skippedTombstoned = { episodes: 0, candidates: 0, memoryEntries: 0 }
    const skippedV5 = {
      relationships: 0, relationshipEvidence: 0, affectMarkers: 0, habitPatterns: 0,
      processRuns: 0, processQueue: 0, processStates: 0,
    }
    // v2.42.0 审计 P1-1: people / mood_states 的跳过计数。
    const skippedV11 = { people: 0, moodStates: 0, relationshipEvents: 0, peopleInteractionStates: 0, episodeGists: 0, sessionMemoryModes: 0, peopleConflict: 0 }
    // v1.0 (NFR-23): the 15 v6 tables, in the same export key names.
    const V6_KEYS = ['contextTags', 'contextVocab', 'groups', 'itemGroups', 'recallGuards',
      'documents', 'documentVersions', 'documentsFts', 'documentProposals',
      'entities', 'entityAliases', 'relations', 'relationEvidence',
      'graphExtractionCandidates', 'graphExtractionRuns']
    const skippedV6 = Object.fromEntries(V6_KEYS.map((key) => [key, 0]))
    const skippedPurgedV6 = Object.fromEntries(V6_KEYS.map((key) => [key, 0]))
    const subjectTombstoned = tombstones.has(subjectId) || tombstones.has(`subject:${subjectId}`)
    const refTombstoned = (ref) => {
      if (typeof ref !== 'string' || ref.length === 0) return false
      const bare = ref.split('#')[0]
      return tombstones.has(ref) || tombstones.has(bare)
        || (bare.startsWith('episode:') && tombstones.has(bare.slice('episode:'.length)))
    }
    this.addSubject(subjectId, 'imported')
    let episodes = 0, candidates = 0, diary = 0, reflections = 0, selfStates = 0, memoryEntries = 0
    let relationships = 0, relationshipEvidence = 0, affectMarkers = 0, habitPatterns = 0
    let people = 0, moodStates = 0
    let relationshipEvents = 0
    let peopleInteractionStates = 0
    let episodeGists = 0
    let sessionMemoryModes = 0
    let processRuns = 0, processQueue = 0, processStates = 0
    let contextTags = 0, contextVocab = 0, groups = 0, itemGroups = 0, recallGuards = 0
    let documents = 0, documentVersions = 0, documentsFts = 0, documentProposals = 0
    let entities = 0, entityAliases = 0, relations = 0, relationEvidence = 0
    let graphExtractionCandidates = 0, graphExtractionRuns = 0
    for (const row of data?.episodes ?? []) {
      if (row && tombstones.has(row.id)) { skippedTombstoned.episodes += 1; continue }
      if (this.appendEpisode({ ...row, subjectId, createdAt: row.created_at }).inserted) episodes += 1
    }
    for (const row of data?.candidates ?? []) {
      if (row && (tombstones.has(row.id) || (typeof row.source_ref === 'string' && tombstones.has(row.source_ref)))) {
        skippedTombstoned.candidates += 1
        continue
      }
      const before = this.db.prepare('SELECT 1 AS found FROM encoding_candidates WHERE id = ?').get(row.id)
      this.addCandidate({ ...row, subjectId, createdAt: row.created_at, payload: JSON.parse(row.payload_json ?? '{}') })
      if (!before) candidates += 1
    }
    for (const row of data?.diary ?? []) {
      const before = this.db.prepare('SELECT 1 AS found FROM diary_entries WHERE id = ?').get(row.id)
      this.addDiary({ ...row, subjectId, createdAt: row.created_at, sourceRefs: JSON.parse(row.source_refs_json ?? '[]') })
      if (!before) diary += 1
    }
    for (const row of data?.reflections ?? []) {
      const before = this.db.prepare('SELECT 1 AS found FROM reflections WHERE id = ?').get(row.id)
      this.addReflection({ ...row, subjectId, createdAt: row.created_at })
      if (!before) reflections += 1
    }
    for (const row of data?.selfStates ?? []) {
      const before = this.db.prepare('SELECT 1 AS found FROM self_state_versions WHERE id = ?').get(row.id)
      const layer = row?.layer ?? 'narrative'
      if (layer !== 'narrative' && purgedAtOrBefore(row.created_at)) {
        skippedPurged.selfStates += 1
        continue
      }
      if (!before) { this.addSelfState({ ...row, subjectId, createdAt: row.created_at, diff: JSON.parse(row.diff_json ?? '{}') }); selfStates += 1 }
    }
    // Tombstone filter: a tombstoned entry is never imported; an entry whose
    // evidence episode/candidate is missing or deleted in the imported set is
    // skipped too (deleted sources must not resurrect as long-term memories).
    for (const row of data?.memoryEntries ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (row.status === 'tombstoned') continue
      if (tombstones.has(row.id)) { skippedTombstoned.memoryEntries += 1; continue }
      if (this.db.prepare('SELECT 1 AS found FROM memory_entries WHERE id = ?').get(row.id)) continue
      const refs = normalizeEvidenceRefs(row.evidence_refs_json)
      if (refs.some((ref) => tombstones.has(ref.id))) { skippedTombstoned.memoryEntries += 1; continue }
      const episodeIds = dedupeEpisodeIds(refs)
      if (episodeIds.length === 0) continue
      const episodesLive = episodeIds.every((id) => {
        const episode = this.getEpisode(id)
        return episode && Number(episode.deleted) !== 1
      })
      if (!episodesLive) continue
      const candidatesLive = refs.filter((ref) => ref.type === 'candidate').every((ref) => {
        const candidate = this.getCandidate(ref.id)
        return candidate && candidate.status !== 'tombstoned' && candidate.status !== 'deleted'
      })
      if (!candidatesLive) continue
      try {
        this._insertMemoryEntryUnsafe({
          ...row,
          subject_id: subjectId,
          evidence_refs_json: jsonText(row.evidence_refs_json, '[]'),
          supersedes_json: jsonText(row.supersedes_json, '[]'),
        })
        memoryEntries += 1
      } catch {
        // A malformed legacy row is skipped rather than failing the whole import.
      }
    }
    // v0.9 batch 1: relationships/evidence/affect/habit columns/process rows.
    // Tombstoned subjects or tombstoned evidence refs never resurrect.
    for (const row of data?.relationships ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (purgedAtOrBefore(row.updated_at)) { skippedPurged.relationships += 1; continue }
      if (tombstones.has(row.id) || (typeof row.target === 'string' && tombstones.has(row.target))) { skippedV5.relationships += 1; continue }
      if (this.db.prepare('SELECT 1 AS found FROM relationships WHERE id = ?').get(row.id)) continue
      this.db.prepare(`INSERT OR IGNORE INTO relationships
        (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, subjectId, row.target ?? '', row.summary ?? '', jsonText(row.evidence_refs_json, '[]'),
        Number(row.updated_at) || Date.now(), Number(row.evidence_count) || 0, Number(row.review_needed) || 0,
        row.review_note ?? null, Number(row.version) || 1)
      relationships += 1
    }
    for (const row of data?.relationshipEvidence ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (purgedAtOrBefore(row.created_at)) { skippedPurged.relationshipEvidence += 1; continue }
      if (subjectTombstoned || tombstones.has(row.id) || refTombstoned(row.evidence_ref)) { skippedV5.relationshipEvidence += 1; continue }
      const result = this.addRelationshipEvidence({
        id: row.id, subjectId, relationshipId: row.relationship_id, evidenceKind: row.evidence_kind,
        evidenceRef: row.evidence_ref, sourceKey: row.source_key, polarity: row.polarity,
        excerptHash: row.excerpt_hash, observedAt: row.observed_at, state: row.state, createdAt: row.created_at,
      })
      if (result.inserted) relationshipEvidence += 1
    }
    for (const row of data?.affectMarkers ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (purgedAtOrBefore(row.created_at)) { skippedPurged.affectMarkers += 1; continue }
      const refs = parseJsonArrayField(row.evidence_refs_json)
      if (subjectTombstoned || tombstones.has(row.id) || refs.some(refTombstoned)) { skippedV5.affectMarkers += 1; continue }
      const result = this.addAffectMarker({
        id: row.id, subjectId, kind: row.kind, intensity: row.intensity, halfLifeHours: row.half_life_hours,
        causeSummary: row.cause_summary ?? '', evidenceRefs: row.evidence_refs_json, state: row.state,
        createdAt: row.created_at, expiresAt: row.expires_at, target: row.target ?? null,
      })
      if (result.inserted) affectMarkers += 1
    }
    // v2.42.0 审计 P1-1: people（人物卡：owner/称呼/关系/分量/两段备注）与 mood_states（心情分层）。
    for (const row of data?.people ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      // v2.63.0：额外外部 ID（QQ 号 + openid 并存）也接受墓碑过滤；坏值当 '[]'。
      const extraIds = (() => {
        if (typeof row.external_ids_json !== 'string') return []
        try {
          const parsed = JSON.parse(row.external_ids_json)
          return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()) : []
        } catch { return [] }
      })()
      if (subjectTombstoned || tombstones.has(row.id) || (typeof row.external_id === 'string' && tombstones.has(row.external_id))
        || extraIds.some((id) => tombstones.has(id))) {
        skippedV11.people += 1
        continue
      }
      const result = this.db.prepare(`INSERT OR IGNORE INTO people
        (id, subject_id, external_id, external_ids_json, display_name, alias, relation, weight, note, is_owner, created_at, updated_at,
         static_note, dynamic_note, weight_source, weight_parts_json, weight_updated_at, last_seen_at, band_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, subjectId, row.external_id ?? null, JSON.stringify(extraIds), row.display_name ?? '', row.alias ?? null, row.relation ?? null,
        row.weight === null || row.weight === undefined ? null : Number(row.weight), row.note ?? null,
        Number(row.is_owner) || 0, Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now(),
        row.static_note ?? null, row.dynamic_note ?? null, row.weight_source ?? null,
        row.weight_parts_json ?? null, row.weight_updated_at ?? null,
        row.last_seen_at === null || row.last_seen_at === undefined ? null : Number(row.last_seen_at),
        // v2.68.0 (v18)：band_key 账本；旧备份没有这一列 → 按 weight 补落档。
        typeof row.band_key === 'string' && row.band_key
          ? row.band_key
          : bandForWeight(row.weight === null || row.weight === undefined ? DEFAULT_WEIGHT : Number(row.weight)).id)
      if (result.changes === 1) people += 1
      else if (Number(row.is_owner) === 1 && !this.db.prepare('SELECT 1 AS found FROM people WHERE id = ?').get(row.id)) {
        // v2.44.0 审计 P2-6: 撞 idx_people_owner（目标已有别的 owner）被 INSERT OR IGNORE
        // 静默丢掉 → 计数，不假装导入成功。
        skippedV11.peopleConflict += 1
      }
    }
    for (const row of data?.moodStates ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      const refs = parseJsonArrayField(row.evidence_refs_json)
      if (subjectTombstoned || tombstones.has(row.id) || refs.some(refTombstoned)) { skippedV11.moodStates += 1; continue }
      const result = this.db.prepare(`INSERT OR IGNORE INTO mood_states
        (id, subject_id, layer, kind, intensity, half_life_min, session_id, evidence_refs_json, created_at, updated_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, subjectId, row.layer === 'core' ? 'core' : 'scene', row.kind ?? '', Number(row.intensity) || 0,
        Number(row.half_life_min) || 0, row.session_id ?? null,
        jsonText(row.evidence_refs_json, '[]'), Number(row.created_at) || Date.now(),
        Number(row.updated_at) || Date.now(), row.expires_at ?? null)
      if (result.changes === 1) moodStates += 1
    }
    // v2.44.0 审计 P1-3: relationship_events（D4 关系事件账本）。
    for (const row of data?.relationshipEvents ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (subjectTombstoned || tombstones.has(row.id)
        || (typeof row.person_id === 'string' && tombstones.has(row.person_id))
        || refTombstoned(row.evidence_ref)) {
        skippedV11.relationshipEvents += 1
        continue
      }
      const result = this.db.prepare(`INSERT OR IGNORE INTO relationship_events
        (id, subject_id, person_id, kind, delta, evidence_ref, day, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, subjectId, row.person_id ?? '', row.kind ?? '', Number(row.delta) || 0,
        row.evidence_ref ?? '', row.day ?? '', row.source ?? 'import',
        Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
      if (result.changes === 1) relationshipEvents += 1
    }
    // v2.69.0：people_interaction_states（短期互动状态 + 边界罚分），跟着 person 走墓碑。
    for (const row of data?.peopleInteractionStates ?? []) {
      if (!row || typeof row !== 'object' || typeof row.person_id !== 'string' || !row.person_id) continue
      if (subjectTombstoned || tombstones.has(row.person_id)) { skippedV11.peopleInteractionStates += 1; continue }
      // v2.69.0 复审（审计 P2-4）：预览把已存在行算 update → 导入端改成 upsert，语义一致。
      const result = this.db.prepare(`INSERT INTO people_interaction_states
        (subject_id, person_id, band, load, peak_intensity, polarity, half_life_min, decay_started_at, updated_at,
         boundary_points, boundary_level, boundary_cold_until, boundary_last_at, boundary_apology_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(subject_id, person_id) DO UPDATE SET
          band = excluded.band, load = excluded.load, peak_intensity = excluded.peak_intensity,
          polarity = excluded.polarity, half_life_min = excluded.half_life_min,
          decay_started_at = excluded.decay_started_at, updated_at = excluded.updated_at,
          boundary_points = excluded.boundary_points, boundary_level = excluded.boundary_level,
          boundary_cold_until = excluded.boundary_cold_until, boundary_last_at = excluded.boundary_last_at,
          boundary_apology_count = excluded.boundary_apology_count`).run(
        subjectId, row.person_id, typeof row.band === 'string' && row.band ? row.band : 'relaxed',
        Number(row.load) || 0, Number(row.peak_intensity) || 0,
        Math.max(-1, Math.min(1, Math.round(Number(row.polarity) || 0))),
        Number(row.half_life_min) > 0 ? Number(row.half_life_min) : 60,
        Number(row.decay_started_at) || 0, Number(row.updated_at) || Date.now(),
        Math.max(0, Number(row.boundary_points) || 0), typeof row.boundary_level === 'string' ? row.boundary_level : '',
        Number(row.boundary_cold_until) || 0, Number(row.boundary_last_at) || 0,
        Math.max(0, Math.round(Number(row.boundary_apology_count) || 0)),
      )
      if (result.changes === 1) peopleInteractionStates += 1
    }
    // v2.50.0 回忆分层：episode_gists（原文之外的总结/经验层），跟着 episode 走墓碑。
    for (const row of data?.episodeGists ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string' || typeof row.episode_id !== 'string') continue
      if (subjectTombstoned || tombstones.has(row.id) || tombstones.has(row.episode_id)
        || refTombstoned(`episode:${row.episode_id}`)) {
        skippedV11.episodeGists += 1
        continue
      }
      const result = this.db.prepare(`INSERT OR IGNORE INTO episode_gists
        (id, subject_id, episode_id, kind, text, confidence, evidence_refs_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, subjectId, row.episode_id, ['summary', 'lesson', 'other'].includes(row.kind) ? row.kind : 'summary',
        String(row.text ?? ''), Number(row.confidence) || 0.5,
        jsonText(row.evidence_refs_json, '[]'), row.status === 'retired' ? 'retired' : 'active',
        Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
      if (result.changes === 1) episodeGists += 1
    }
    // v2.58.0 会话级记忆档位（long/work/all）：跟 subject 走；同一会话以包里的值为准。
    for (const row of data?.sessionMemoryModes ?? []) {
      if (!row || typeof row !== 'object' || typeof row.session_id !== 'string' || row.session_id.length === 0) continue
      if (subjectTombstoned) { skippedV11.sessionMemoryModes += 1; continue }
      const mode = isValidSessionMemoryMode(row.mode) ? row.mode : null
      if (!mode) { skippedV11.sessionMemoryModes += 1; continue }
      const source = row.source === 'default' ? 'default' : 'manual'
      const result = this.db.prepare(`INSERT INTO session_memory_modes
        (id, subject_id, session_id, mode, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(subject_id, session_id) DO UPDATE SET mode = excluded.mode, source = excluded.source, updated_at = excluded.updated_at`).run(
        typeof row.id === 'string' && row.id.length > 0 ? row.id : randomUUID(), subjectId, row.session_id,
        mode, source, Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
      if (result.changes >= 1) sessionMemoryModes += 1
    }
    for (const row of data?.habitPatterns ?? []) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (purgedAtOrBefore(row.created_at)) { skippedPurged.habitPatterns += 1; continue }
      if (subjectTombstoned || tombstones.has(row.id)) { skippedV5.habitPatterns += 1; continue }
      if (this.db.prepare('SELECT 1 AS found FROM habit_patterns WHERE id = ?').get(row.id)) continue
      this.db.prepare(`INSERT OR IGNORE INTO habit_patterns
        (id, subject_id, cue, action, result, strength, use_count, last_used_at, created_at,
         success_count, failure_count, corrected_count, last_outcome, last_outcome_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, subjectId, row.cue ?? '', row.action ?? '', row.result ?? null, Number(row.strength ?? 0.5),
        Number(row.use_count ?? 1), Number(row.last_used_at) || Date.now(), Number(row.created_at) || Date.now(),
        Number(row.success_count) || 0, Number(row.failure_count) || 0, Number(row.corrected_count) || 0,
        row.last_outcome ?? null, row.last_outcome_at ?? null, row.updated_at ?? null)
      habitPatterns += 1
    }
    if (subjectTombstoned) {
      skippedV5.processRuns += (data?.processRuns ?? []).length
      skippedV5.processQueue += (data?.processQueue ?? []).length
      skippedV5.processStates += (data?.processState ?? []).length
    } else {
      for (const row of data?.processRuns ?? []) {
        if (!row || typeof row !== 'object' || typeof row.run_key !== 'string' || typeof row.process !== 'string') continue
        if (purgedAtOrBefore(row.started_at)) { skippedPurged.processRuns += 1; continue }
        const result = this.db.prepare(`INSERT OR IGNORE INTO process_runs
          (id, run_key, process, subject_id, trigger, epoch, status, window_start, window_end, input_count,
           output_count, lease_epoch, attempts, started_at, finished_at, error)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id ?? `process_run:${row.run_key}`, row.run_key, row.process, subjectId, row.trigger ?? 'timer',
          Number(row.epoch) || 1, row.status ?? 'failed', row.window_start ?? null, row.window_end ?? null,
          Number(row.input_count) || 0, Number(row.output_count) || 0, Number(row.lease_epoch) || 0,
          Number(row.attempts) || 1, Number(row.started_at) || Date.now(), row.finished_at ?? null, row.error ?? null)
        if (result.changes === 1) processRuns += 1
      }
      for (const row of data?.processQueue ?? []) {
        if (!row || typeof row !== 'object' || typeof row.item_key !== 'string' || typeof row.process !== 'string') continue
        if (purgedAtOrBefore(row.created_at)) { skippedPurged.processQueue += 1; continue }
        const result = this.db.prepare(`INSERT OR IGNORE INTO process_queue
          (id, process, subject_id, item_key, payload_json, due_at, status, attempts, claimed_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?)`).run(
          row.id ?? `pq:${randomUUID()}`, row.process, subjectId, row.item_key, Number(row.due_at) || Date.now(),
          row.status ?? 'pending', Number(row.attempts) || 0, row.claimed_at ?? null,
          Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
        if (result.changes === 1) processQueue += 1
      }
      for (const row of data?.processState ?? []) {
        if (!row || typeof row !== 'object' || typeof row.process !== 'string') continue
        if (purgedAtOrBefore(row.updated_at)) { skippedPurged.processStates += 1; continue }
        const result = this.db.prepare(`INSERT OR IGNORE INTO process_state
          (process, subject_id, cursor_json, last_run_at, last_status, consecutive_failures, paused, paused_reason, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.process, subjectId, jsonText(row.cursor_json, '{}'), row.last_run_at ?? null, row.last_status ?? null,
          Number(row.consecutive_failures) || 0, Number(row.paused) || 0, row.paused_reason ?? null,
          Number(row.updated_at) || Date.now())
        if (result.changes === 1) processStates += 1
      }
    }
    // v1.0 (NFR-23): 15 v6 tables. Tombstoned targets and purged inferences
    // never resurrect. Guards merge by (target_kind,target_id): the row with
    // the newer updated_at wins and a tombstoned target's guard is dropped.
    const kindTombstoned = (kind, id) => typeof id === 'string' && id.length > 0
      && (tombstones.has(id) || (typeof kind === 'string' && tombstones.has(`${kind}:${id}`)))
    const v6Purged = (row) => purgeBefore !== null && Number(row?.created_at ?? 0) <= purgeBefore
    if (subjectTombstoned) {
      for (const key of V6_KEYS) skippedV6[key] += (data?.[key] ?? []).length
    } else {
      for (const row of data?.contextTags ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (kindTombstoned(row.owner_kind, row.owner_id)) { skippedV6.contextTags += 1; continue }
        if (row.source === 'process' && v6Purged(row)) {
          skippedV6.contextTags += 1
          skippedPurgedV6.contextTags += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO context_tags
          (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.owner_kind, row.owner_id, row.dim, row.value, row.source,
          Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 1,
          row.state ?? 'active', Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
        if (result.changes === 1) contextTags += 1
      }
      for (const row of data?.contextVocab ?? []) {
        if (!row || typeof row !== 'object' || typeof row.value !== 'string') continue
        const multiplier = Number(row.weight_multiplier ?? 1)
        const result = this.db.prepare(`INSERT OR IGNORE INTO context_vocab
          (subject_id, dim, value, aliases_json, weight_multiplier, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          subjectId, row.dim, row.value, jsonText(row.aliases_json, '[]'),
          Number.isFinite(multiplier) ? Math.min(1, Math.max(0, multiplier)) : 1,
          Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
        if (result.changes === 1) contextVocab += 1
      }
      for (const row of data?.groups ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (tombstones.has(row.id) || tombstones.has(`group:${row.id}`)) { skippedV6.groups += 1; continue }
        const result = this.db.prepare(`INSERT OR IGNORE INTO groups (id, subject_id, name, sort_order, created_at)
          VALUES (?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.name ?? '', Number(row.sort_order) || 0, Number(row.created_at) || Date.now())
        if (result.changes === 1) groups += 1
      }
      for (const row of data?.itemGroups ?? []) {
        if (!row || typeof row !== 'object' || typeof row.group_id !== 'string') continue
        if (tombstones.has(row.group_id) || kindTombstoned(row.owner_kind, row.owner_id)
          || !this.db.prepare('SELECT 1 AS found FROM groups WHERE id = ?').get(row.group_id)) {
          skippedV6.itemGroups += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO item_groups (group_id, owner_kind, owner_id, created_at)
          VALUES (?, ?, ?, ?)`).run(row.group_id, row.owner_kind, row.owner_id, Number(row.created_at) || Date.now())
        if (result.changes === 1) itemGroups += 1
      }
      for (const row of data?.recallGuards ?? []) {
        if (!row || typeof row !== 'object' || typeof row.target_kind !== 'string' || typeof row.target_id !== 'string') continue
        if (kindTombstoned(row.target_kind, row.target_id)
          || (typeof row.id === 'string' && (tombstones.has(row.id) || tombstones.has(`guard:${row.id}`)))) {
          skippedV6.recallGuards += 1
          continue
        }
        const existing = this.db.prepare(`SELECT * FROM recall_guards
          WHERE subject_id = ? AND target_kind = ? AND target_id = ? ORDER BY updated_at DESC LIMIT 1`)
          .get(subjectId, row.target_kind, row.target_id)
        // C-22: one shared merge rule (key = target_kind/target_id; newer
        // updated_at wins; an older or equal snapshot guard never overwrites
        // the current decision).
        const incoming = normalizeGuard({ ...row, subject_id: subjectId })
        if (!incoming) { skippedV6.recallGuards += 1; continue }
        const [winner] = mergeGuards(existing ? [existing] : [], [incoming])
        const existingUpdated = existing ? Number(existing.updated_at ?? existing.created_at ?? 0) : -1
        const winnerUpdated = Number(winner?.updated_at ?? winner?.created_at ?? 0)
        if (existing && winnerUpdated <= existingUpdated) { skippedV6.recallGuards += 1; continue }
        const incomingUpdated = Number(incoming.updated_at ?? incoming.created_at ?? 0) || Date.now()
        if (existing) {
          this.db.prepare('DELETE FROM recall_guards WHERE subject_id = ? AND target_kind = ? AND target_id = ?')
            .run(subjectId, row.target_kind, row.target_id)
        }
        const result = this.db.prepare(`INSERT OR REPLACE INTO recall_guards
          (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          typeof winner.id === 'string' && winner.id.length > 0 ? winner.id : `guard:${randomUUID()}`,
          subjectId, winner.target_kind, winner.target_id, winner.policy, winner.reason ?? null, winner.authorization_ref ?? null,
          Number(winner.created_at) || Date.now(), incomingUpdated, winner.revoked_at ?? null)
        if (result.changes === 1) recallGuards += 1
      }
      for (const row of data?.documents ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (kindTombstoned('document', row.id) || (typeof row.group_id === 'string' && tombstones.has(row.group_id))) {
          skippedV6.documents += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO documents
          (id, subject_id, group_id, title, slug, status, current_version, content_hash, origin_type,
           created_at, updated_at, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.group_id ?? null, row.title ?? '', row.slug ?? row.id,
          row.status ?? 'draft', Number(row.current_version) || 0, row.content_hash ?? null,
          row.origin_type ?? 'external_untrusted', Number(row.created_at) || Date.now(),
          Number(row.updated_at) || Date.now(), row.archived_at ?? null)
        if (result.changes === 1) documents += 1
      }
      for (const row of data?.documentVersions ?? []) {
        if (!row || typeof row !== 'object' || typeof row.document_id !== 'string') continue
        if (kindTombstoned('document', row.document_id)
          || !this.db.prepare('SELECT 1 AS found FROM documents WHERE id = ?').get(row.document_id)) {
          skippedV6.documentVersions += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO document_versions
          (document_id, version, content_md, author, origin_type, source_envelope_id, reason, content_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.document_id, Number(row.version) || 1, row.content_md ?? '', row.author ?? 'import',
          row.origin_type ?? 'external_untrusted', row.source_envelope_id ?? null, row.reason ?? null,
          row.content_hash ?? '', Number(row.created_at) || Date.now())
        if (result.changes === 1) documentVersions += 1
      }
      for (const row of data?.documentsFts ?? []) {
        if (!row || typeof row !== 'object' || typeof row.document_id !== 'string') continue
        if (kindTombstoned('document', row.document_id)
          || !this.db.prepare('SELECT 1 AS found FROM documents WHERE id = ?').get(row.document_id)) {
          skippedV6.documentsFts += 1
          continue
        }
        if (this.db.prepare('SELECT 1 AS found FROM documents_fts WHERE document_id = ?').get(row.document_id)) continue
        this.db.prepare('INSERT INTO documents_fts(document_id, content_tokens) VALUES (?, ?)')
          .run(row.document_id, row.content_tokens ?? '')
        documentsFts += 1
      }
      for (const row of data?.documentProposals ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (tombstones.has(row.id) || kindTombstoned('document', row.document_id)) {
          skippedV6.documentProposals += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO document_proposals
          (id, subject_id, document_id, base_version, title, content_md, status, origin_type, trust_level,
           author_ref, reason, created_at, decided_at, decided_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.document_id ?? null, row.base_version ?? null, row.title ?? null,
          row.content_md ?? '', row.status ?? 'proposed', row.origin_type ?? 'agent_derived',
          row.trust_level ?? 'derived', row.author_ref ?? null, row.reason ?? null,
          Number(row.created_at) || Date.now(), row.decided_at ?? null, row.decided_by ?? null)
        if (result.changes === 1) documentProposals += 1
      }
      for (const row of data?.entities ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (kindTombstoned('entity', row.id) || kindTombstoned('entity', row.merged_into)) {
          skippedV6.entities += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO entities
          (id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.type ?? 'topic', row.canonical_name ?? '', row.status ?? 'proposed',
          row.merged_into ?? null, Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now())
        if (result.changes === 1) entities += 1
      }
      for (const row of data?.entityAliases ?? []) {
        if (!row || typeof row !== 'object' || typeof row.alias !== 'string' || typeof row.entity_id !== 'string') continue
        if (kindTombstoned('entity', row.entity_id)) { skippedV6.entityAliases += 1; continue }
        const result = this.db.prepare(`INSERT OR IGNORE INTO entity_aliases (subject_id, alias, entity_id, created_at)
          VALUES (?, ?, ?, ?)`).run(subjectId, row.alias, row.entity_id, Number(row.created_at) || Date.now())
        if (result.changes === 1) entityAliases += 1
      }
      for (const row of data?.relations ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        const refs = parseJsonArrayField(row.evidence_refs_json)
        if (tombstones.has(row.id) || tombstones.has(`relation:${row.id}`)
          || kindTombstoned('entity', row.from_entity_id) || kindTombstoned('entity', row.to_entity_id)
          || refs.some(refTombstoned)) {
          skippedV6.relations += 1
          continue
        }
        if (row.origin_type === 'model_inference' && v6Purged(row)) {
          skippedV6.relations += 1
          skippedPurgedV6.relations += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO relations
          (id, subject_id, from_entity_id, to_entity_id, kind, status, evidence_refs_json, confidence,
           origin_type, created_at, updated_at, invalidated_at, invalidated_reason)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.from_entity_id, row.to_entity_id, row.kind ?? '', row.status ?? 'proposed',
          jsonText(row.evidence_refs_json, '[]'), Number(row.confidence) || 0, row.origin_type ?? 'external_untrusted',
          Number(row.created_at) || Date.now(), Number(row.updated_at) || Date.now(),
          row.invalidated_at ?? null, row.invalidated_reason ?? null)
        if (result.changes === 1) relations += 1
      }
      for (const row of data?.relationEvidence ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (tombstones.has(row.id) || kindTombstoned('relation', row.relation_id) || refTombstoned(row.evidence_ref)) {
          skippedV6.relationEvidence += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO relation_evidence
          (id, subject_id, relation_id, evidence_kind, evidence_ref, source_key, excerpt_hash, observed_at, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.relation_id, row.evidence_kind ?? '', row.evidence_ref ?? '',
          row.source_key ?? '', row.excerpt_hash ?? null, Number(row.observed_at) || Date.now(),
          row.state ?? 'active', Number(row.created_at) || Date.now())
        if (result.changes === 1) relationEvidence += 1
      }
      for (const row of data?.graphExtractionCandidates ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        const refs = parseJsonArrayField(row.evidence_refs_json)
        if (tombstones.has(row.id) || kindTombstoned('run', row.run_id) || refs.some(refTombstoned)) {
          skippedV6.graphExtractionCandidates += 1
          continue
        }
        if (v6Purged(row)) {
          skippedV6.graphExtractionCandidates += 1
          skippedPurgedV6.graphExtractionCandidates += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO graph_extraction_candidates
          (id, subject_id, run_id, kind, payload_json, evidence_refs_json, status, model, prompt_hash,
           origin_type, trust_level, created_at, decided_at, decided_by, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.run_id, row.kind ?? 'entity', jsonText(row.payload_json, '{}'),
          jsonText(row.evidence_refs_json, '[]'), row.status ?? 'proposed', row.model ?? null,
          row.prompt_hash ?? null, row.origin_type ?? 'model_inference', row.trust_level ?? 'derived',
          Number(row.created_at) || Date.now(), row.decided_at ?? null, row.decided_by ?? null, row.reason ?? null)
        if (result.changes === 1) graphExtractionCandidates += 1
      }
      for (const row of data?.graphExtractionRuns ?? []) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
        if (tombstones.has(row.id) || kindTombstoned('run', row.run_key)) {
          skippedV6.graphExtractionRuns += 1
          continue
        }
        if (v6Purged(row)) {
          skippedV6.graphExtractionRuns += 1
          skippedPurgedV6.graphExtractionRuns += 1
          continue
        }
        const result = this.db.prepare(`INSERT OR IGNORE INTO graph_extraction_runs
          (id, subject_id, run_key, model, budget_scope, tokens, egress_ref, status, trigger, started_at, finished_at, error)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, subjectId, row.run_key, row.model ?? null, row.budget_scope ?? null,
          Number(row.tokens) || 0, row.egress_ref ?? null, row.status ?? 'failed', row.trigger ?? 'explicit',
          Number(row.started_at) || Date.now(), row.finished_at ?? null, row.error ?? null)
        if (result.changes === 1) graphExtractionRuns += 1
      }
    }
    this.recordAudit(subjectId, 'subject_imported', {
      episodes, candidates, diary, reflections, selfStates, memoryEntries,
      relationships, relationshipEvidence, affectMarkers, habitPatterns, processRuns, processQueue, processStates,
      people, moodStates, relationshipEvents, peopleInteractionStates, episodeGists,
      sessionMemoryModes,
      contextTags, contextVocab, groups, itemGroups, recallGuards, documents, documentVersions, documentsFts,
      documentProposals, entities, entityAliases, relations, relationEvidence, graphExtractionCandidates,
      graphExtractionRuns,
      skippedTombstoned, skippedV5, skippedV6, skippedPurged, skippedPurgedV6,
      skippedV11,
      ...(purgeBefore !== null ? { purgeBefore } : {}),
    })
    return {
      subjectId, episodes, candidates, diary, reflections, selfStates, memoryEntries,
      relationships, relationshipEvidence, affectMarkers, habitPatterns, processRuns, processQueue, processStates,
      people, moodStates, relationshipEvents, peopleInteractionStates, episodeGists,
      sessionMemoryModes,
      contextTags, contextVocab, groups, itemGroups, recallGuards, documents, documentVersions, documentsFts,
      documentProposals, entities, entityAliases, relations, relationEvidence, graphExtractionCandidates,
      graphExtractionRuns,
      skippedTombstoned, skippedV5, skippedV6, skippedPurged, skippedPurgedV6,
      skippedV11,
      ...(purgeBefore !== null ? { purgeBefore } : {}),
    }
  }

  setCandidateStatus(id, status) {
    this.db.prepare('UPDATE encoding_candidates SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id)
  }

  updateCandidate(id, { status, confidence }) {
    const nextStatus = status ?? null
    const nextConfidence = confidence === undefined ? null : normalizeConfidence(confidence)
    this.db.prepare(`UPDATE encoding_candidates SET status = COALESCE(?, status),
      confidence = COALESCE(?, confidence), updated_at = ? WHERE id = ?`)
      .run(nextStatus, nextConfidence, Date.now(), id)
  }

  /** Durable record of a failed consolidation; retried on the next consolidate call. */
  recordConsolidationFailure(subjectId, { error, candidateIds = [], now = Date.now() } = {}) {
    const id = `consolidation:${subjectId}`
    const message = String(error?.message ?? error ?? 'unknown').slice(0, 500)
    const existing = this.db.prepare('SELECT attempts FROM consolidation_retries WHERE id = ?').get(id)
    if (existing) {
      const attempts = existing.attempts + 1
      this.db.prepare(`UPDATE consolidation_retries SET status = 'pending', attempts = ?, last_error = ?,
        candidate_ids_json = ?, updated_at = ?, last_attempt_at = ? WHERE id = ?`)
        .run(attempts, message, JSON.stringify(candidateIds), now, now, id)
      return { id, attempts, status: 'pending' }
    }
    this.db.prepare(`INSERT INTO consolidation_retries
      (id, subject_id, status, attempts, last_error, candidate_ids_json, created_at, updated_at, last_attempt_at)
      VALUES (?, ?, 'pending', 1, ?, ?, ?, ?, ?)`)
      .run(id, subjectId, message, JSON.stringify(candidateIds), now, now, now)
    return { id, attempts: 1, status: 'pending' }
  }

  resolveConsolidationRetry(subjectId, { now = Date.now() } = {}) {
    const id = `consolidation:${subjectId}`
    return this.db.prepare(`UPDATE consolidation_retries SET status = 'resolved', updated_at = ?, last_attempt_at = ?
      WHERE id = ? AND status = 'pending'`).run(now, now, id).changes > 0
  }

  listConsolidationRetries(subjectId = null, status = null) {
    const where = []
    const args = []
    if (subjectId !== null) { where.push('subject_id = ?'); args.push(subjectId) }
    if (status !== null) { where.push('status = ?'); args.push(status) }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    return this.db.prepare(`SELECT * FROM consolidation_retries ${clause} ORDER BY updated_at DESC`).all(...args)
  }

  latestSelfState(subjectId) {
    return this.db.prepare('SELECT * FROM self_state_versions WHERE subject_id = ? ORDER BY version DESC LIMIT 1').get(subjectId)
  }

  /**
   * v0.9 FR-34: the current row of each layer (`MAX(version)` per layer).
   * `fast` is returned only while `expires_at > now`; a fast row without an
   * expiry is treated as expired (R17). `latestSelfState` keeps its v0.8
   * global-MAX behavior for old callers.
   */
  latestSelfStateByLayer(subjectId = 'default', { now = Date.now(), layer = null } = {}) {
    const current = (name, extra = '', args = []) => this.db.prepare(
      `SELECT * FROM self_state_versions WHERE subject_id = ? AND layer = ? ${extra} ORDER BY version DESC LIMIT 1`,
    ).get(subjectId, name, ...args) ?? null
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
    const layers = {
      narrative: current('narrative'),
      slow: current('slow'),
      mid: current('mid'),
      fast: current('fast', 'AND expires_at IS NOT NULL AND expires_at > ?', [at]),
    }
    if (typeof layer === 'string') {
      return SELF_STATE_LAYERS.includes(layer) ? layers[layer] : null
    }
    return layers
  }

  hasReflection(subjectId, day) {
    return this.db.prepare('SELECT 1 AS found FROM reflections WHERE subject_id = ? AND day = ? LIMIT 1').get(subjectId, day) !== undefined
  }

  count(table) {
    if (!/^[a-z_]+$/.test(table)) throw new Error('invalid table')
    return this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
  }

  /* ---------------------------------------------------------------------- */
  /* Sleep receipts / preimages / watermarks (v0.8 batch 4, FR-21, C-12/14)  */
  /* ---------------------------------------------------------------------- */

  _sleepRunRow(entry = {}) {
    const now = Date.now()
    const startedAt = Number.isFinite(entry.started_at) ? entry.started_at : now
    return {
      run_id: typeof entry.run_id === 'string' && entry.run_id.length > 0 ? entry.run_id : `sleep:${randomUUID()}`,
      subject_id: entry.subject_id ?? 'default',
      epoch: entry.epoch ?? 0,
      run_key: entry.run_key ?? null,
      status: entry.status ?? 'running',
      window_start: entry.window_start ?? null,
      window_end: entry.window_end ?? null,
      cursor_json: jsonText(entry.cursor_json ?? entry.cursor, '{}'),
      watermark_before: entry.watermark_before ?? null,
      watermark_after: entry.watermark_after ?? null,
      old_ids_json: jsonText(entry.old_ids_json ?? entry.oldIds, '[]'),
      new_ids_json: jsonText(entry.new_ids_json ?? entry.newIds, '[]'),
      model_attempts_json: jsonText(entry.model_attempts_json ?? entry.modelAttempts, '[]'),
      conflicts_json: jsonText(entry.conflicts_json ?? entry.conflicts, '[]'),
      phases_json: jsonText(entry.phases_json ?? entry.phases, '{}'),
      input_json: jsonText(entry.input_json ?? entry.input, '{}'),
      gates_json: jsonText(entry.gates_json ?? entry.gates, '{}'),
      decisions_json: jsonText(entry.decisions_json ?? entry.decisions, '{}'),
      rejected_json: jsonText(entry.rejected_json ?? entry.rejected, '{}'),
      proposed_merges_json: jsonText(entry.proposed_merges_json ?? entry.proposedMerges, '[]'),
      preimage_id: entry.preimage_id ?? null,
      before_count: entry.before_count ?? null,
      after_count: entry.after_count ?? null,
      loss_fraction: entry.loss_fraction ?? null,
      fallback_used: entry.fallback_used ? 1 : 0,
      lease_epoch: entry.lease_epoch ?? null,
      budget_json: jsonText(entry.budget_json ?? entry.budget, '{}'),
      started_at: startedAt,
      finished_at: entry.finished_at ?? null,
      error: entry.error ?? null,
    }
  }

  _assertSleepRun(row) {
    const validation = validateSleepConsolidationReceipt(row)
    if (!validation.ok) {
      const error = new Error(`INVALID_SLEEP_RECEIPT: ${validation.errors.join('; ')}`)
      error.code = 'INVALID_SLEEP_RECEIPT'
      error.errors = validation.errors
      throw error
    }
    return row
  }

  /** Insert one C-12 receipt row. Throws when `run_key` already exists. */
  createSleepRun(entry = {}) {
    const row = this._assertSleepRun(this._sleepRunRow(entry))
    this.db.prepare(`INSERT INTO sleep_runs (${SLEEP_RUN_COLUMNS.join(', ')})
      VALUES (${SLEEP_RUN_COLUMNS.map(() => '?').join(', ')})`)
      .run(...SLEEP_RUN_COLUMNS.map((column) => row[column]))
    return this.getSleepRun(row.run_id)
  }

  /**
   * Insert a receipt unless its `run_key` already exists (UNIQUE mutual
   * exclusion for concurrent triggers). Returns `{ inserted, row }`.
   */
  insertSleepRunIfAbsent(entry = {}) {
    const row = this._assertSleepRun(this._sleepRunRow(entry))
    const result = this.db.prepare(`INSERT OR IGNORE INTO sleep_runs (${SLEEP_RUN_COLUMNS.join(', ')})
      VALUES (${SLEEP_RUN_COLUMNS.map(() => '?').join(', ')})`)
      .run(...SLEEP_RUN_COLUMNS.map((column) => row[column]))
    const inserted = Number(result.changes) === 1
    const current = inserted
      ? this.getSleepRun(row.run_id)
      : (row.run_key ? this.getSleepRunByKey(row.run_key) : null)
    return { inserted, row: current }
  }

  /** Patch an existing receipt (JSON objects are stringified). */
  updateSleepRun(runId, patch = {}) {
    const existing = this.getSleepRun(runId)
    if (!existing) return null
    const next = { ...existing }
    for (const key of SLEEP_RUN_COLUMNS) {
      if (key === 'run_id' || key === 'subject_id' || key === 'run_key') continue
      if (patch[key] === undefined) continue
      const value = patch[key]
      next[key] = (key.endsWith('_json') && value !== null && typeof value === 'object') ? JSON.stringify(value) : value
    }
    this._assertSleepRun(next)
    this.db.prepare(`UPDATE sleep_runs SET ${SLEEP_RUN_COLUMNS.filter((column) => column !== 'run_id')
      .map((column) => `${column} = ?`).join(', ')} WHERE run_id = ?`)
      .run(...SLEEP_RUN_COLUMNS.filter((column) => column !== 'run_id').map((column) => next[column]), runId)
    return this.getSleepRun(runId)
  }

  getSleepRun(runId) {
    return this.db.prepare('SELECT * FROM sleep_runs WHERE run_id = ?').get(runId) ?? null
  }

  getSleepRunByKey(runKey) {
    return this.db.prepare('SELECT * FROM sleep_runs WHERE run_key = ?').get(runKey) ?? null
  }

  /** Newest-first receipt list for one subject with total. */
  listSleepRuns(subjectId = 'default', { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
    const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM sleep_runs WHERE subject_id = ?').get(subjectId).n
    const items = this.db.prepare(`SELECT * FROM sleep_runs WHERE subject_id = ?
      ORDER BY started_at DESC, run_id DESC LIMIT ? OFFSET ?`).all(subjectId, safeLimit, safeOffset)
    return { total, items }
  }

  insertSleepPreimage(entry = {}) {
    const now = Date.now()
    const snapshotJson = typeof entry.snapshot_json === 'string'
      ? entry.snapshot_json
      : JSON.stringify(entry.snapshot ?? entry.entries ?? [])
    const row = {
      id: typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `preimage:${randomUUID()}`,
      subject_id: entry.subject_id ?? 'default',
      run_id: entry.run_id ?? null,
      scope: entry.scope ?? 'sleep_sweep',
      old_ids_json: jsonText(entry.old_ids_json ?? entry.oldIds, '[]'),
      new_ids_json: jsonText(entry.new_ids_json ?? entry.newIds, '[]'),
      versions_json: jsonText(entry.versions_json ?? entry.versions, '{}'),
      watermark_json: jsonText(entry.watermark_json ?? entry.watermark, '{}'),
      cursor_json: jsonText(entry.cursor_json ?? entry.cursor, '{}'),
      snapshot_json: snapshotJson,
      entry_count: Number.isInteger(entry.entry_count) ? entry.entry_count : (() => {
        try { const parsed = JSON.parse(snapshotJson); return Array.isArray(parsed) ? parsed.length : (parsed?.entries?.length ?? 0) } catch { return 0 }
      })(),
      sha256: typeof entry.sha256 === 'string' && entry.sha256.length > 0 ? entry.sha256 : preimageSha256(snapshotJson),
      created_at: Number.isFinite(entry.created_at) ? entry.created_at : now,
      expires_at: entry.expires_at ?? null,
    }
    const validation = validateSleepPreimage(row)
    if (!validation.ok) {
      const error = new Error(`INVALID_SLEEP_PREIMAGE: ${validation.errors.join('; ')}`)
      error.code = 'INVALID_SLEEP_PREIMAGE'
      error.errors = validation.errors
      throw error
    }
    this.db.prepare(`INSERT INTO sleep_preimages (${SLEEP_PREIMAGE_COLUMNS.join(', ')})
      VALUES (${SLEEP_PREIMAGE_COLUMNS.map(() => '?').join(', ')})`)
      .run(...SLEEP_PREIMAGE_COLUMNS.map((column) => row[column]))
    return this.getSleepPreimage(row.id)
  }

  getSleepPreimage(id) {
    return this.db.prepare('SELECT * FROM sleep_preimages WHERE id = ?').get(id) ?? null
  }

  listSleepPreimages(subjectId, { includeExpired = true, now = Date.now(), limit = 100 } = {}) {
    const args = [subjectId]
    let sql = 'SELECT * FROM sleep_preimages WHERE subject_id = ?'
    if (!includeExpired) { sql += ' AND (expires_at IS NULL OR expires_at >= ?)'; args.push(now) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'
    args.push(Math.min(Math.max(Number(limit) || 100, 1), 500))
    return this.db.prepare(sql).all(...args)
  }

  /**
   * Preimage expiry cleanup: removes EXPIRED IMAGE ROWS ONLY. The canonical
   * `memory_entries` rows are never touched (C-14 / NFR-07).
   */
  pruneSleepPreimages({ now = Date.now(), subjectId = null } = {}) {
    const result = subjectId === null
      ? this.db.prepare('DELETE FROM sleep_preimages WHERE expires_at IS NOT NULL AND expires_at < ?').run(now)
      : this.db.prepare('DELETE FROM sleep_preimages WHERE subject_id = ? AND expires_at IS NOT NULL AND expires_at < ?').run(subjectId, now)
    return { removed: Number(result.changes) || 0 }
  }

  getSleepWatermarks(subjectId = 'default') {
    return this.db.prepare('SELECT * FROM sleep_watermarks WHERE subject_id = ?').get(subjectId) ?? null
  }

  /**
   * Upsert replay watermarks for one subject. `cursor` replaces/merges into
   * `cursor_json`; callers decide whether a cursor advances (never past the
   * last processed key).
   */
  upsertSleepWatermarks(subjectId, patch = {}) {
    const existing = this.getSleepWatermarks(subjectId)
    let currentCursor = {}
    if (existing?.cursor_json) {
      try { currentCursor = JSON.parse(existing.cursor_json) ?? {} } catch { currentCursor = {} }
    }
    const nextCursor = patch.cursor && typeof patch.cursor === 'object'
      ? { ...currentCursor, ...patch.cursor }
      : currentCursor
    const row = {
      subject_id: subjectId,
      last_run_id: patch.lastRunId ?? existing?.last_run_id ?? null,
      last_success_at: patch.lastSuccessAt ?? existing?.last_success_at ?? null,
      watermark_ts: patch.watermarkTs ?? existing?.watermark_ts ?? null,
      cursor_json: JSON.stringify(nextCursor),
      updated_at: Number.isFinite(patch.updatedAt) ? patch.updatedAt : Date.now(),
    }
    this.db.prepare(`INSERT INTO sleep_watermarks(subject_id, last_run_id, last_success_at, watermark_ts, cursor_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(subject_id) DO UPDATE SET last_run_id = excluded.last_run_id,
        last_success_at = excluded.last_success_at, watermark_ts = excluded.watermark_ts,
        cursor_json = excluded.cursor_json, updated_at = excluded.updated_at`)
      .run(row.subject_id, row.last_run_id, row.last_success_at, row.watermark_ts, row.cursor_json, row.updated_at)
    return this.getSleepWatermarks(subjectId)
  }

  /** Candidates strictly after the `(created_at, id)` cursor, oldest first. */
  listCandidatesAfter(subjectId, { afterCreatedAt = null, afterId = null, limit = 120, statuses = null } = {}) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 120
    const args = [subjectId]
    let sql = 'SELECT * FROM encoding_candidates WHERE subject_id = ?'
    if (Array.isArray(statuses) && statuses.length > 0) {
      sql += ` AND status IN (${statuses.map(() => '?').join(', ')})`
      args.push(...statuses)
    }
    if (afterCreatedAt !== null && afterId !== null) {
      sql += ' AND (created_at > ? OR (created_at = ? AND id > ?))'
      args.push(afterCreatedAt, afterCreatedAt, afterId)
    }
    sql += ' ORDER BY created_at, id LIMIT ?'
    args.push(safeLimit)
    return this.db.prepare(sql).all(...args)
  }

  /** Memory entries strictly after the `(created_at, id)` cursor, oldest first. */
  listMemoryEntriesAfter(subjectId, { afterCreatedAt = null, afterId = null, limit = 40, status = 'active' } = {}) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 40
    const args = [subjectId]
    let sql = 'SELECT * FROM memory_entries WHERE subject_id = ?'
    if (status) { sql += ' AND status = ?'; args.push(status) }
    if (afterCreatedAt !== null && afterId !== null) {
      sql += ' AND (created_at > ? OR (created_at = ? AND id > ?))'
      args.push(afterCreatedAt, afterCreatedAt, afterId)
    }
    sql += ' ORDER BY created_at, id LIMIT ?'
    args.push(safeLimit)
    return this.db.prepare(sql).all(...args)
  }

  listActiveMemoryEntries(subjectId) {
    return this.db.prepare("SELECT * FROM memory_entries WHERE subject_id = ? AND status = 'active' ORDER BY created_at, id").all(subjectId)
  }

  /** Recall traces strictly after the `(created_at, id)` cursor, oldest first. */
  listRecallTracesAfter({ afterCreatedAt = null, afterId = null, limit = 100 } = {}) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100
    const args = []
    let sql = 'SELECT * FROM recall_traces'
    if (afterCreatedAt !== null && afterId !== null) {
      sql += ' WHERE (created_at > ? OR (created_at = ? AND id > ?))'
      args.push(afterCreatedAt, afterCreatedAt, afterId)
    }
    sql += ' ORDER BY created_at, id LIMIT ?'
    args.push(safeLimit)
    return this.db.prepare(sql).all(...args)
  }

  /** Redacted trace list page: newest first, optional turn filter. */
  listRecallTracesPage({ limit = 20, offset = 0, turnId = null } = {}) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 20
    const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0
    const where = []
    const args = []
    if (turnId !== null && turnId !== undefined && String(turnId) !== '') { where.push('turn_id = ?'); args.push(String(turnId)) }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM recall_traces ${clause}`).get(...args)?.n ?? 0)
    const rows = this.db.prepare(`SELECT * FROM recall_traces ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...args, safeLimit, safeOffset)
    return { total, items: rows }
  }

  /* ---------------------------------------------------------------------- */
  /* v1.0 batch 2 (FR-41..46; C-20/21/22): context tags / vocab / guards     */
  /* ---------------------------------------------------------------------- */

  _checkContextTagShape({ subjectId, ownerKind, ownerId, dim, value, source }) {
    if (!subjectId) throw new ContextStoreError('CONTEXT_INVALID', 'subjectId is required')
    if (!CONTEXT_OWNER_KIND_VALUES.includes(ownerKind)) {
      throw new ContextStoreError('CONTEXT_INVALID', `unsupported ownerKind: ${ownerKind}`, { allowed: CONTEXT_OWNER_KIND_VALUES })
    }
    if (typeof ownerId !== 'string' || ownerId.trim().length === 0) throw new ContextStoreError('CONTEXT_INVALID', 'ownerId is required')
    if (!CONTEXT_DIM_VALUES.includes(dim)) {
      throw new ContextStoreError('CONTEXT_INVALID', `unsupported dim: ${dim}`, { allowed: CONTEXT_DIM_VALUES })
    }
    if (source !== undefined && !CONTEXT_SOURCE_VALUES.includes(source)) {
      throw new ContextStoreError('CONTEXT_INVALID', `unsupported source: ${source}`, { allowed: CONTEXT_SOURCE_VALUES })
    }
    if (typeof value !== 'string' || value.trim().length === 0) throw new ContextStoreError('CONTEXT_INVALID', 'tag value is required')
    if (value.trim().length > CONTEXT_VALUE_MAX_CHARS) {
      throw new ContextStoreError('CONTEXT_INVALID', `tag value exceeds ${CONTEXT_VALUE_MAX_CHARS} chars`)
    }
  }

  _contextTagAudit(subjectId, event, payload = {}, now = Date.now()) {
    try {
      this.recordAudit(subjectId, event, { at: now, ...payload })
    } catch { /* audit is best effort for tag writes; the tag row is the source */ }
  }

  _activeTagCount(subjectId, ownerKind, ownerId) {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM context_tags WHERE subject_id = ? AND owner_kind = ? AND owner_id = ? AND state = 'active'",
    ).get(subjectId, ownerKind, ownerId)
    return Number(row?.n ?? 0)
  }

  /**
   * Tags for a bounded set of owners (candidate pool ≤25; `IN`-style lookup on
   * the `(owner_kind, owner_id, state)` index). Active rows only unless
   * `includeRetired`. Returns rows sorted deterministically.
   */
  listTagsForOwners(subjectId, owners = [], { includeRetired = false } = {}) {
    const pairs = []
    const seen = new Set()
    for (const owner of Array.isArray(owners) ? owners : []) {
      let kind = null
      let id = null
      if (Array.isArray(owner)) { kind = owner[0]; id = owner[1] } else if (owner && typeof owner === 'object') {
        kind = owner.owner_kind ?? owner.ownerKind ?? owner.kind
        id = owner.owner_id ?? owner.ownerId ?? owner.id
      } else if (typeof owner === 'string') {
        const index = owner.indexOf(':')
        if (index > 0) { kind = owner.slice(0, index); id = owner.slice(index + 1) }
      }
      if (typeof kind !== 'string' || typeof id !== 'string' || !kind || !id) continue
      const key = `${kind}\u0000${id}`
      if (seen.has(key)) continue
      seen.add(key)
      pairs.push([kind, id])
      if (pairs.length >= CONTEXT_MAX_OWNERS) break
    }
    if (pairs.length === 0) return []
    const clause = pairs.map(() => '(owner_kind = ? AND owner_id = ?)').join(' OR ')
    const args = [subjectId]
    for (const [kind, id] of pairs) args.push(kind, id)
    const stateClause = includeRetired ? '' : " AND state = 'active'"
    return this.db.prepare(
      `SELECT * FROM context_tags WHERE subject_id = ? AND (${clause})${stateClause} ORDER BY owner_kind, owner_id, dim, value`,
    ).all(...args)
  }

  /** Every tag row of one owner (both states), for the 3210 tag editor. */
  listContextTagsForOwner(subjectId, ownerKind, ownerId) {
    return this.db.prepare(
      'SELECT * FROM context_tags WHERE subject_id = ? AND owner_kind = ? AND owner_id = ? ORDER BY dim, value',
    ).all(subjectId, ownerKind, ownerId)
  }

  /**
   * Owner add / re-add. An existing row is ALWAYS reused (never a second row:
   * the unique key forbids it); a retired row is switched back to active.
   * Active count per item is capped at 12 (retired rows do not count).
   */
  upsertContextTag({
    subjectId = 'default', ownerKind = 'memory_entry', ownerId, dim, value, source = 'owner',
    confidence = 1, now = Date.now(), actor = 'owner', audit = true,
  } = {}) {
    const text = String(value ?? '').trim()
    this._checkContextTagShape({ subjectId, ownerKind, ownerId, dim, value: text, source })
    const conf = Number.isFinite(Number(confidence)) ? Math.max(0, Math.min(1, Number(confidence))) : 1
    return this.transaction(() => {
      const existing = this.db.prepare(
        'SELECT * FROM context_tags WHERE owner_kind = ? AND owner_id = ? AND dim = ? AND value = ?',
      ).get(ownerKind, ownerId, dim, text)
      if (existing) {
        const wasRetired = existing.state === 'retired'
        if (wasRetired) {
          const active = this._activeTagCount(subjectId, ownerKind, ownerId)
          if (active >= CONTEXT_MAX_ACTIVE_TAGS) {
            throw new ContextStoreError('CONTEXT_MAX_TAGS', `active tags exceed ${CONTEXT_MAX_ACTIVE_TAGS}`)
          }
        }
        this.db.prepare(
          "UPDATE context_tags SET state = 'active', source = ?, confidence = ?, updated_at = ? WHERE id = ?",
        ).run(source, conf, now, existing.id)
        const row = this.db.prepare('SELECT * FROM context_tags WHERE id = ?').get(existing.id)
        if (audit) {
          this._contextTagAudit(subjectId, wasRetired ? 'context_tag_restored' : 'context_tag_added', {
            tag_id: row.id, owner_kind: ownerKind, owner_id: ownerId, dim, value_hash: contextTagHash(text),
            source, actor, restored: wasRetired,
          }, now)
        }
        return { ok: true, id: row.id, created: false, restored: wasRetired, row }
      }
      const active = this._activeTagCount(subjectId, ownerKind, ownerId)
      if (active >= CONTEXT_MAX_ACTIVE_TAGS) {
        throw new ContextStoreError('CONTEXT_MAX_TAGS', `active tags exceed ${CONTEXT_MAX_ACTIVE_TAGS}`)
      }
      const id = `tag:${randomUUID()}`
      this.db.prepare(`INSERT INTO context_tags
        (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`).run(
        id, subjectId, ownerKind, ownerId, dim, text, source, conf, now, now,
      )
      const row = this.db.prepare('SELECT * FROM context_tags WHERE id = ?').get(id)
      if (audit) {
        this._contextTagAudit(subjectId, 'context_tag_added', {
          tag_id: id, owner_kind: ownerKind, owner_id: ownerId, dim, value_hash: contextTagHash(text), source, actor,
        }, now)
      }
      return { ok: true, id, created: true, restored: false, row }
    })
  }

  /**
   * Auto writer (source rule/process): never creates a row when the same
   * (owner, dim, value) exists in ANY state (a value the owner retired is not
   * re-added by a rule), and never overwrites an owner row.
   */
  addAutoContextTags({
    subjectId = 'default', ownerKind = 'memory_entry', ownerId, tags = [], source = 'rule',
    now = Date.now(), actor = 'auto',
  } = {}) {
    if (!CONTEXT_SOURCE_VALUES.includes(source) || source === 'owner') {
      throw new ContextStoreError('CONTEXT_INVALID', 'auto tag source must be rule or process')
    }
    return this.transaction(() => {
      const added = []
      const skipped = []
      for (const tag of Array.isArray(tags) ? tags : []) {
        if (!tag || typeof tag !== 'object') continue
        let text
        try { text = String(tag.value ?? '').trim() } catch { text = '' }
        try {
          this._checkContextTagShape({ subjectId, ownerKind, ownerId, dim: tag.dim, value: text, source })
        } catch { skipped.push({ dim: tag.dim ?? null, reason: 'invalid' }); continue }
        const existing = this.db.prepare(
          'SELECT * FROM context_tags WHERE owner_kind = ? AND owner_id = ? AND dim = ? AND value = ?',
        ).get(ownerKind, ownerId, tag.dim, text)
        if (existing) { skipped.push({ dim: tag.dim, reason: existing.state === 'retired' ? 'retired' : 'exists' }); continue }
        if (this._activeTagCount(subjectId, ownerKind, ownerId) >= CONTEXT_MAX_ACTIVE_TAGS) {
          skipped.push({ dim: tag.dim, reason: 'max_tags' }); continue
        }
        const id = `tag:${randomUUID()}`
        const confidence = Number.isFinite(Number(tag.confidence)) ? Math.max(0, Math.min(1, Number(tag.confidence))) : 1
        this.db.prepare(`INSERT INTO context_tags
          (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`).run(
          id, subjectId, ownerKind, ownerId, tag.dim, text, source, confidence, now, now,
        )
        added.push(id)
        this._contextTagAudit(subjectId, 'context_tag_added', {
          tag_id: id, owner_kind: ownerKind, owner_id: ownerId, dim: tag.dim,
          value_hash: contextTagHash(text), source, actor,
        }, now)
      }
      return { ok: true, added, skipped }
    })
  }

  /** Owner "remove": state=retired (never a physical delete) + audit. */
  retireContextTag({
    subjectId = 'default', ownerKind = 'memory_entry', ownerId, dim, value, now = Date.now(), actor = 'owner', reason = null,
  } = {}) {
    const text = String(value ?? '').trim()
    if (!subjectId || !ownerKind || !ownerId || !dim || !text) {
      throw new ContextStoreError('CONTEXT_INVALID', 'ownerKind/ownerId/dim/value are required')
    }
    return this.transaction(() => {
      const existing = this.db.prepare(
        'SELECT * FROM context_tags WHERE owner_kind = ? AND owner_id = ? AND dim = ? AND value = ?',
      ).get(ownerKind, ownerId, dim, text)
      if (!existing) return { ok: false, changed: false, reason: 'not_found' }
      if (existing.state === 'retired') return { ok: true, changed: false, id: existing.id, reason: 'already_retired' }
      this.db.prepare("UPDATE context_tags SET state = 'retired', updated_at = ? WHERE id = ?").run(now, existing.id)
      this._contextTagAudit(subjectId, 'context_tag_retired', {
        tag_id: existing.id, owner_kind: ownerKind, owner_id: ownerId, dim,
        value_hash: contextTagHash(text), source: existing.source, actor, ...(reason ? { reason: String(reason).slice(0, 120) } : {}),
      }, now)
      const row = this.db.prepare('SELECT * FROM context_tags WHERE id = ?').get(existing.id)
      return { ok: true, changed: true, id: row.id, row }
    })
  }

  /** Restore = the SAME row switched back to active (no new row) + audit. */
  restoreContextTag({
    subjectId = 'default', ownerKind = 'memory_entry', ownerId, dim, value, now = Date.now(), actor = 'owner',
  } = {}) {
    const text = String(value ?? '').trim()
    if (!subjectId || !ownerKind || !ownerId || !dim || !text) {
      throw new ContextStoreError('CONTEXT_INVALID', 'ownerKind/ownerId/dim/value are required')
    }
    return this.transaction(() => {
      const existing = this.db.prepare(
        'SELECT * FROM context_tags WHERE owner_kind = ? AND owner_id = ? AND dim = ? AND value = ?',
      ).get(ownerKind, ownerId, dim, text)
      if (!existing) return { ok: false, changed: false, reason: 'not_found' }
      if (existing.state === 'active') return { ok: true, changed: false, id: existing.id, reason: 'already_active' }
      if (this._activeTagCount(subjectId, ownerKind, ownerId) >= CONTEXT_MAX_ACTIVE_TAGS) {
        throw new ContextStoreError('CONTEXT_MAX_TAGS', `active tags exceed ${CONTEXT_MAX_ACTIVE_TAGS}`)
      }
      this.db.prepare("UPDATE context_tags SET state = 'active', updated_at = ? WHERE id = ?").run(now, existing.id)
      this._contextTagAudit(subjectId, 'context_tag_restored', {
        tag_id: existing.id, owner_kind: ownerKind, owner_id: ownerId, dim,
        value_hash: contextTagHash(text), source: existing.source, actor,
      }, now)
      const row = this.db.prepare('SELECT * FROM context_tags WHERE id = ?').get(existing.id)
      return { ok: true, changed: true, id: row.id, restored: true, row }
    })
  }

  /** FR-39 / process purge: delete process tags in the caller's transaction + audit. */
  purgeProcessTags(subjectId = 'default', { now = Date.now(), actor = 'owner' } = {}) {
    return this.transaction(() => {
      const count = this.db.prepare("DELETE FROM context_tags WHERE subject_id = ? AND source = 'process'").run(subjectId).changes
      if (count > 0) {
        this._contextTagAudit(subjectId, 'context_tag_cleared', { source: 'process', count, actor }, now)
      }
      return { ok: true, count }
    })
  }

  /** Owner one-click clear of derived auto tags (rule/process); audit, no C-08. */
  purgeAutoContextTags(subjectId = 'default', { sources = ['rule', 'process'], now = Date.now(), actor = 'owner' } = {}) {
    const allowed = [...new Set((Array.isArray(sources) ? sources : []).filter((item) => item === 'rule' || item === 'process'))]
    if (allowed.length === 0) return { ok: true, count: 0 }
    return this.transaction(() => {
      const marks = allowed.map(() => '?').join(', ')
      const count = this.db.prepare(`DELETE FROM context_tags WHERE subject_id = ? AND source IN (${marks})`).run(subjectId, ...allowed).changes
      this._contextTagAudit(subjectId, 'context_tag_cleared', { source: allowed.join(','), count, actor }, now)
      return { ok: true, count }
    })
  }

  /** `context_vocab` rows for one subject; aliases parsed. */
  listContextVocab(subjectId = 'default') {
    const rows = this.db.prepare(
      'SELECT dim, value, aliases_json, weight_multiplier FROM context_vocab WHERE subject_id = ? ORDER BY dim, value',
    ).all(subjectId)
    return rows.map((row) => {
      let aliases = []
      try { aliases = JSON.parse(row.aliases_json ?? '[]') } catch { aliases = [] }
      return {
        dim: row.dim, value: row.value, aliases: Array.isArray(aliases) ? aliases : [],
        weightMultiplier: Number(row.weight_multiplier ?? 1),
      }
    })
  }

  /** Upsert one vocabulary row (weight_multiplier clamped to [0,1]). */
  setContextVocab({ subjectId = 'default', dim, value, aliases = [], weightMultiplier = 1, now = Date.now() } = {}) {
    const text = String(value ?? '').trim()
    if (!CONTEXT_DIM_VALUES.includes(dim) || !text) throw new ContextStoreError('CONTEXT_INVALID', 'dim and value are required')
    const list = [...new Set((Array.isArray(aliases) ? aliases : [])
      .map((item) => String(item ?? '').trim()).filter((item) => item && item.length <= CONTEXT_VALUE_MAX_CHARS))].slice(0, 8)
    const multiplier = Math.max(0, Math.min(1, Number.isFinite(Number(weightMultiplier)) ? Number(weightMultiplier) : 1))
    const existing = this.db.prepare('SELECT 1 AS x FROM context_vocab WHERE subject_id = ? AND dim = ? AND value = ?').get(subjectId, dim, text)
    if (!existing) {
      const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM context_vocab WHERE subject_id = ?').get(subjectId)?.n ?? 0)
      if (count >= CONTEXT_MAX_VOCAB) throw new ContextStoreError('CONTEXT_VOCAB_FULL', `vocab exceeds ${CONTEXT_MAX_VOCAB}`)
      this.db.prepare(`INSERT INTO context_vocab (subject_id, dim, value, aliases_json, weight_multiplier, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(subjectId, dim, text, JSON.stringify(list), multiplier, now, now)
    } else {
      this.db.prepare('UPDATE context_vocab SET aliases_json = ?, weight_multiplier = ?, updated_at = ? WHERE subject_id = ? AND dim = ? AND value = ?')
        .run(JSON.stringify(list), multiplier, now, subjectId, dim, text)
    }
    return { ok: true, dim, value: text, aliases: list, weightMultiplier: multiplier }
  }

  /* ---- groups (C-20 / FR-46: list filter, export scope, delete unit;
     never read by recall; no `active` switch) ------------------------------ */

  listGroups(subjectId = 'default') {
    return this.db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM item_groups ig WHERE ig.group_id = g.id) AS member_count
      FROM groups g WHERE g.subject_id = ? ORDER BY g.sort_order, g.created_at, g.id`).all(subjectId)
  }

  getGroup(groupId, subjectId = 'default') {
    if (typeof groupId !== 'string' || groupId.length === 0) return null
    return this.db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM item_groups ig WHERE ig.group_id = g.id) AS member_count
      FROM groups g WHERE g.id = ? AND g.subject_id = ?`).get(groupId, subjectId) ?? null
  }

  createGroup({ subjectId = 'default', name, sortOrder = 0, now = Date.now() } = {}) {
    const text = String(name ?? '').trim()
    if (!text || text.length > 40) throw new ContextStoreError('CONTEXT_INVALID', 'group name must be 1..40 chars')
    const existing = this.db.prepare('SELECT * FROM groups WHERE subject_id = ? AND name = ?').get(subjectId, text)
    if (existing) return { ok: true, created: false, group: existing }
    const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM groups WHERE subject_id = ?').get(subjectId)?.n ?? 0)
    if (count >= CONTEXT_MAX_GROUPS) throw new ContextStoreError('GROUP_LIMIT', `groups exceed ${CONTEXT_MAX_GROUPS}`)
    const id = `group:${randomUUID()}`
    this.db.prepare('INSERT INTO groups (id, subject_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, subjectId, text, Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : 0, now)
    return { ok: true, created: true, group: this.db.prepare('SELECT * FROM groups WHERE id = ?').get(id) }
  }

  addItemToGroup({ groupId, ownerKind = 'memory_entry', ownerId, subjectId = 'default', now = Date.now() } = {}) {
    if (!groupId || !ownerId) throw new ContextStoreError('CONTEXT_INVALID', 'groupId and ownerId are required')
    if (!CONTEXT_OWNER_KIND_VALUES.includes(ownerKind)) {
      throw new ContextStoreError('CONTEXT_INVALID', `ownerKind must be one of ${CONTEXT_OWNER_KIND_VALUES.join('/')}`)
    }
    const group = this.db.prepare('SELECT id FROM groups WHERE id = ? AND subject_id = ?').get(groupId, subjectId)
    if (!group) throw new ContextStoreError('GROUP_NOT_FOUND', `group not found: ${groupId}`)
    // Audit v1.0.1 P2-4: a membership may only point at a live owner row of
    // THIS subject. A missing, cross-subject or tombstoned owner is refused
    // before any row is written (the group would otherwise leak or resurrect
    // deleted content through preview/export/delete).
    if (!this.isGroupOwnerLive(ownerKind, ownerId, subjectId)) {
      throw new ContextStoreError(
        'GROUP_OWNER_NOT_FOUND',
        `group member not found, not live or not in this subject: ${ownerKind}:${ownerId}`,
      )
    }
    this.db.prepare('INSERT OR IGNORE INTO item_groups (group_id, owner_kind, owner_id, created_at) VALUES (?, ?, ?, ?)')
      .run(groupId, ownerKind, ownerId, now)
    return true
  }

  /** Remove one membership row (group stays). Returns true when one row was removed. */
  removeItemFromGroup({ groupId, ownerKind = 'memory_entry', ownerId, subjectId = 'default' } = {}) {
    if (!groupId || !ownerId) throw new ContextStoreError('CONTEXT_INVALID', 'groupId and ownerId are required')
    if (!CONTEXT_OWNER_KIND_VALUES.includes(ownerKind)) {
      throw new ContextStoreError('CONTEXT_INVALID', `ownerKind must be one of ${CONTEXT_OWNER_KIND_VALUES.join('/')}`)
    }
    const group = this.db.prepare('SELECT id FROM groups WHERE id = ? AND subject_id = ?').get(groupId, subjectId)
    if (!group) throw new ContextStoreError('GROUP_NOT_FOUND', `group not found: ${groupId}`)
    return this.db.prepare('DELETE FROM item_groups WHERE group_id = ? AND owner_kind = ? AND owner_id = ?')
      .run(groupId, ownerKind, ownerId).changes > 0
  }

  /**
   * Members of one group with liveness (display/export/delete only; never a
   * recall filter). `ownerKind` narrows to one kind; `live` is 1 for a row
   * that still exists and is not tombstoned.
   */
  listGroupMembers(groupId, subjectId = 'default', { ownerKind = null } = {}) {
    const group = this.db.prepare('SELECT id FROM groups WHERE id = ? AND subject_id = ?').get(groupId, subjectId)
    if (!group) return []
    const rows = ownerKind
      ? this.db.prepare(`SELECT owner_kind, owner_id, created_at FROM item_groups
          WHERE group_id = ? AND owner_kind = ? ORDER BY created_at, owner_kind, owner_id`).all(groupId, ownerKind)
      : this.db.prepare(`SELECT owner_kind, owner_id, created_at FROM item_groups
          WHERE group_id = ? ORDER BY created_at, owner_kind, owner_id`).all(groupId)
    return rows.map((row) => ({ ...row, live: this._groupMemberLive(row.owner_kind, row.owner_id, subjectId) }))
  }

  _groupMemberLive(ownerKind, ownerId, subjectId) {
    return this.isGroupOwnerLive(ownerKind, ownerId, subjectId)
  }

  /** Public liveness check for one would-be group member (same subject only). */
  isGroupOwnerLive(ownerKind, ownerId, subjectId = 'default') {
    if (ownerKind === 'memory_entry') {
      const row = this.db.prepare('SELECT status FROM memory_entries WHERE id = ? AND subject_id = ?').get(ownerId, subjectId)
      return Boolean(row) && row.status !== 'tombstoned'
    }
    if (ownerKind === 'episode') {
      const row = this.db.prepare('SELECT deleted FROM episodes WHERE id = ? AND subject_id = ?').get(ownerId, subjectId)
      return Boolean(row) && Number(row.deleted) !== 1
    }
    if (ownerKind === 'entity') {
      return Boolean(this.db.prepare('SELECT id FROM entities WHERE id = ? AND subject_id = ?').get(ownerId, subjectId))
    }
    return false
  }

  /** Group names for listed owners (list display only; never recall). */
  listEntryGroups(subjectId, entryIds = [], ownerKind = 'memory_entry') {
    const ids = [...new Set((Array.isArray(entryIds) ? entryIds : []).filter((id) => typeof id === 'string' && id.length > 0))]
    const map = new Map()
    if (ids.length === 0) return map
    const rows = this.db.prepare(`SELECT ig.owner_id AS owner_id, g.id AS id, g.name AS name
      FROM item_groups ig JOIN groups g ON g.id = ig.group_id
      WHERE g.subject_id = ? AND ig.owner_kind = ? AND ig.owner_id IN (${ids.map(() => '?').join(',')})
      ORDER BY g.sort_order, g.created_at, g.id`).all(subjectId, ownerKind, ...ids)
    for (const row of rows) {
      if (!map.has(row.owner_id)) map.set(row.owner_id, [])
      map.get(row.owner_id).push({ id: row.id, name: row.name })
    }
    return map
  }

  /**
   * FR-46: delete one group = C-08 authorization + one tombstoned delete per
   * member (the same paths as single deletes; receipt counts every member),
   * then the membership rows and the group row. A refused authorization, a
   * missing ledger or a failed member delete leaves the database untouched
   * (member tombstones are append-only and stay: they can only prevent
   * revival). Groups are never read by recall.
   */
  deleteGroup(groupId, {
    subjectId = 'default', now = Date.now(), actor = 'owner', reason = 'group_delete',
    authorization = null, ledger = null, lease = null,
  } = {}) {
    const authOptions = authorization && typeof authorization === 'object' && !Array.isArray(authorization)
      ? authorization : {}
    const dbPath = typeof authOptions.dbPath === 'string' && authOptions.dbPath.length > 0
      ? authOptions.dbPath
      : (typeof this.path === 'string' && this.path.length > 0 ? this.path : undefined)
    // C-08 first: a refused authorization throws before any read/write.
    const auth = assertDeleteAuthorization({ ...authOptions, subjectId, dbPath, now: () => now })
    const authSummary = {
      ref: auth.ref ?? null, sessionRef: auth.sessionRef ?? null, epoch: auth.epoch ?? null, verified: auth.verified === true,
    }
    const group = this.db.prepare('SELECT * FROM groups WHERE id = ? AND subject_id = ?').get(groupId, subjectId)
    if (!group) return { ok: false, reason: 'unknown_group', removed: [], counts: {}, authorization: authSummary }
    const members = this.db.prepare(`SELECT owner_kind, owner_id FROM item_groups WHERE group_id = ?
      ORDER BY created_at, owner_kind, owner_id`).all(groupId)

    // Liveness + ledger targets are read before the ledger is opened: an empty
    // (or fully stale) group needs no tombstone at all.
    const plan = members.map((member) => {
      const ownerKind = member.owner_kind
      const ownerId = member.owner_id
      const live = this._groupMemberLive(ownerKind, ownerId, subjectId)
      let targets = []
      if (ownerKind === 'memory_entry') targets = [ownerId]
      else if (ownerKind === 'episode') targets = [ownerId, `episode:${ownerId}`]
      else if (ownerKind === 'entity') targets = [ownerId, `entity:${ownerId}`]
      return { owner_kind: ownerKind, owner_id: ownerId, live, targets }
    })
    // Audit v1.0.1 P1-1: a target-bound C-08 authorization must cover THIS
    // deletion. A grant bound only to one member (or an unrelated target)
    // must never delete the whole group. When the caller names targets (the
    // only way a target-bound grant can pass `assertDeleteAuthorization`:
    // it already refuses bound grants without targets and unbound grants
    // with targets), those targets must name either the group itself
    // (`group:<id>` or the group id, which already carries the `group:`
    // prefix) or the full target set of every live member; any target
    // outside the group/member universe is refused. This runs before the
    // ledger is opened or any row is touched: a refusal writes nothing.
    const groupSelfTargets = [...new Set([groupId, `group:${groupId}`])]
    const memberTargetUniverse = new Set()
    for (const item of plan) for (const target of item.targets) memberTargetUniverse.add(target)
    const allowedGroupTargets = new Set([...groupSelfTargets, ...memberTargetUniverse])
    const requestedTargets = Array.isArray(authOptions.targets)
      ? [...new Set(authOptions.targets
        .filter((target) => typeof target === 'string' && target.trim().length > 0)
        .map((target) => target.trim()))]
      : []
    const hasGroupTarget = groupSelfTargets.some((target) => requestedTargets.includes(target))
    const liveMembers = plan.filter((item) => item.live)
    const coversAllLiveMembers = liveMembers.length > 0
      && liveMembers.every((item) => item.targets.every((target) => requestedTargets.includes(target)))
    const unrelatedTargets = requestedTargets.filter((target) => !allowedGroupTargets.has(target))
    if (requestedTargets.length > 0 && (unrelatedTargets.length > 0 || !(hasGroupTarget || coversAllLiveMembers))) {
      const reason = unrelatedTargets.length > 0
        ? `group delete targets include targets unrelated to group ${groupId}: ${unrelatedTargets.join(', ')}`
        : `group delete targets do not cover the group (${groupSelfTargets[0]}) or all live members`
      throw new DeleteInventoryError('DELETE_AUTHORIZATION_TARGETS_MISMATCH', `${reason}; deletion refused`)
    }
    let ledgerInstance = null
    let ownedLedger = false
    if (ledger && typeof ledger.append === 'function') ledgerInstance = ledger
    else if (ledger && typeof ledger.ledgerPath === 'string' && ledger.ledgerPath.length > 0) {
      ledgerInstance = new Ledger(ledger.ledgerPath, ledger.hwmPath ?? `${ledger.ledgerPath}.hwm`)
      ownedLedger = true
    } else {
      throw Object.assign(new Error('group delete requires a deletion ledger (tombstone first)'), {
        code: 'GROUP_DELETE_LEDGER_REQUIRED',
      })
    }
    try {
      const tombstoneExtras = auth.ref ? {
        authorization_ref: auth.ref, authorization_session_ref: auth.sessionRef,
        authorization_epoch: auth.epoch, authorization_source: auth.source,
      } : {}
      // The group row's own tombstone comes first: an old export must not
      // bring the group (or its membership rows) back either.
      const groupTombstoneSeq = ledgerInstance.append(JSON.stringify({
        kind: 'tombstone', scope: 'group_delete', target_ref: groupId,
        group_id: groupId, group_name: group.name, subject_id: subjectId,
        targets: [groupId], at: now, authority: 'owner', ...tombstoneExtras,
      }))
      // Per-member tombstone events (memory entries/episodes) are appended
      // before the delete transaction, so an old export can never revive a
      // member. Entities go through graph.deleteEntity, which writes its own
      // `entity_delete` tombstone and removes dependent rows.
      for (const item of plan) {
        if (!item.live || item.owner_kind === 'entity') continue
        const event = {
          kind: 'tombstone', scope: 'group_member_delete', target_ref: `${item.owner_kind}:${item.owner_id}`,
          group_id: groupId, group_name: group.name, subject_id: subjectId,
          targets: [...new Set(item.targets)], at: now, authority: 'owner',
          ...tombstoneExtras,
        }
        item.tombstoneSeq = ledgerInstance.append(JSON.stringify(event))
      }
      const result = this.transaction(() => {
        const counts = { memory_entries: 0, episodes: 0, entities: 0, not_found: 0 }
        const items = []
        for (const item of plan) {
          if (!item.live) {
            counts.not_found += 1
            items.push({ owner_kind: item.owner_kind, owner_id: item.owner_id, deleted: false, reason: 'not_found', tombstone_seq: null })
            continue
          }
          if (item.owner_kind === 'memory_entry') {
            const changed = this.softDeleteMemoryEntry(item.owner_id, { reason, now })
            counts.memory_entries += changed ? 1 : 0
            items.push({ owner_kind: 'memory_entry', owner_id: item.owner_id, deleted: changed === true, tombstone_seq: item.tombstoneSeq ?? null })
          } else if (item.owner_kind === 'episode') {
            const changed = this.deleteEpisode(item.owner_id)
            counts.episodes += changed ? 1 : 0
            items.push({ owner_kind: 'episode', owner_id: item.owner_id, deleted: changed === true, tombstone_seq: item.tombstoneSeq ?? null })
          } else if (item.owner_kind === 'entity') {
            const out = graph.deleteEntity(this, item.owner_id, {
              subjectId, actor, now, authorization: { ...authOptions, dbPath }, ledger: ledgerInstance,
            })
            const deleted = out?.ok === true && Number(out?.deleted?.entities) > 0
            counts.entities += deleted ? 1 : 0
            items.push({ owner_kind: 'entity', owner_id: item.owner_id, deleted, tombstone_seq: out?.tombstoneSeq ?? null })
          } else {
            counts.not_found += 1
            items.push({ owner_kind: item.owner_kind, owner_id: item.owner_id, deleted: false, reason: 'unsupported_kind', tombstone_seq: null })
          }
        }
        const membershipRows = this.db.prepare('DELETE FROM item_groups WHERE group_id = ?').run(groupId).changes
        const groupRows = this.db.prepare('DELETE FROM groups WHERE id = ? AND subject_id = ?').run(groupId, subjectId).changes
        this.recordAudit(subjectId, 'context_group_deleted', {
          group_id: groupId, name: group.name, actor, at: now, reason,
          members: members.length, deleted: counts, receipt: items,
          membership_rows: membershipRows, group_rows: groupRows,
          authorization_ref: auth.ref ?? null,
        })
        return { counts, items, membershipRows, groupRows }
      })
      return {
        ok: true, group: { id: group.id, name: group.name }, removed: members,
        counts: result.counts, items: result.items,
        membershipRows: result.membershipRows, groupRows: result.groupRows,
        tombstoneSeqs: [
          groupTombstoneSeq,
          ...plan.filter((item) => item.tombstoneSeq !== undefined && item.tombstoneSeq !== null).map((item) => item.tombstoneSeq),
        ],
        authorization: authSummary,
      }
    } finally {
      if (ownedLedger) { try { ledgerInstance.close() } catch {} }
    }
  }

  /* ---- recall guards (C-22): the only hard boundary ---------------------- */

  listActiveGuards(subjectId = 'default') {
    return this.db.prepare(
      'SELECT * FROM recall_guards WHERE subject_id = ? AND revoked_at IS NULL ORDER BY updated_at DESC, id',
    ).all(subjectId)
  }

  listAllGuards(subjectId = 'default') {
    return this.db.prepare('SELECT * FROM recall_guards WHERE subject_id = ? ORDER BY updated_at DESC, id').all(subjectId)
  }

  /**
   * Fresh guard read for assembly-time recheck. Deliberately throws on any
   * failure (no catch here): the caller must refuse this turn's injection.
   */
  readGuardsFresh(subjectId = 'default') {
    return this.db.prepare(
      'SELECT id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at FROM recall_guards WHERE subject_id = ? AND revoked_at IS NULL ORDER BY id',
    ).all(subjectId)
  }

  /** Set (or refresh) one active guard. Lightweight confirm + audit. */
  setGuard({
    subjectId = 'default', targetKind = 'memory_entry', targetId, policy = 'never_mention', reason = null,
    authorizationRef = null, now = Date.now(), actor = 'owner', confirmed = false,
  } = {}) {
    if (!GUARD_POLICY_VALUES.includes(policy)) {
      throw new ContextStoreError('GUARD_INVALID', `unsupported policy: ${policy}`, { allowed: GUARD_POLICY_VALUES })
    }
    if (typeof targetId !== 'string' || targetId.trim().length === 0) throw new ContextStoreError('GUARD_INVALID', 'targetId is required')
    if (confirmed !== true) throw new ContextStoreError('GUARD_CONFIRM_REQUIRED', 'guard requires an explicit confirmation')
    return this.transaction(() => {
      const existing = this.db.prepare(
        'SELECT * FROM recall_guards WHERE target_kind = ? AND target_id = ? AND revoked_at IS NULL',
      ).get(targetKind, targetId)
      if (existing) {
        this.db.prepare('UPDATE recall_guards SET policy = ?, reason = ?, authorization_ref = ?, updated_at = ? WHERE id = ?')
          .run(policy, reason, authorizationRef, now, existing.id)
        const row = this.db.prepare('SELECT * FROM recall_guards WHERE id = ?').get(existing.id)
        this._guardAudit(subjectId, 'context_guard_set', row, { actor, updated: true, now })
        this._detachHabitGuard(subjectId, targetKind, targetId, now)
        return { ok: true, id: row.id, created: false, row }
      }
      const id = `${GUARD_ID_PREFIX}${randomUUID()}`
      this.db.prepare(`INSERT INTO recall_guards
        (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
        id, subjectId, targetKind, targetId, policy, reason, authorizationRef, now, now,
      )
      const row = this.db.prepare('SELECT * FROM recall_guards WHERE id = ?').get(id)
      this._guardAudit(subjectId, 'context_guard_set', row, { actor, updated: false, now })
      this._detachHabitGuard(subjectId, targetKind, targetId, now)
      return { ok: true, id, created: true, row }
    })
  }

  /** FR-60 §3.6: a guard on an episode also marks habit evidence as guarded. */
  _detachHabitGuard(subjectId, targetKind, targetId, now) {
    if (targetKind !== 'episode') return
    try {
      const detached = detachHabitEvidence(this.db, subjectId, targetId, { guard: true, now })
      if (detached.count > 0) {
        this.recordAudit(subjectId, 'habit_evidence_detached', { count: detached.count, state: detached.state })
      }
    } catch { /* habit table absent on an older database */ }
  }

  _guardAudit(subjectId, event, row, { actor, updated, now, reason = null } = {}) {
    try {
      this.recordAudit(subjectId, event, {
        at: now ?? Date.now(), guard_id: row.id, target_kind: row.target_kind, target_id: row.target_id,
        policy: row.policy, actor, updated: updated === true, ...(reason ? { reason: String(reason).slice(0, 120) } : {}),
      })
    } catch { /* best effort */ }
  }

  /** Revoke one guard (the caller has already checked C-08) + audit. */
  revokeGuard(id, { subjectId = 'default', now = Date.now(), actor = 'owner', reason = null, authorizationRef = null } = {}) {
    if (typeof id !== 'string' || id.length === 0) throw new ContextStoreError('GUARD_INVALID', 'id is required')
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM recall_guards WHERE id = ? AND subject_id = ?').get(id, subjectId)
      if (!existing) return { ok: false, id, changed: false, reason: 'not_found' }
      if (existing.revoked_at !== null && existing.revoked_at !== undefined) {
        return { ok: true, id, changed: false, reason: 'already_revoked', row: existing }
      }
      this.db.prepare('UPDATE recall_guards SET revoked_at = ?, updated_at = ?, authorization_ref = COALESCE(?, authorization_ref) WHERE id = ?')
        .run(now, now, authorizationRef, id)
      const row = this.db.prepare('SELECT * FROM recall_guards WHERE id = ?').get(id)
      this._guardAudit(subjectId, 'context_guard_revoked', row, { actor, updated: false, now, reason })
      return { ok: true, id, changed: true, row }
    })
  }

  /* ---- owner correction of a long-term entry ("本轮纠偏", FR-44) -------- */

  correctMemoryEntry(id, newContent, { reason = null, correctedBy = 'owner', now = Date.now(), actor = 'owner' } = {}) {
    if (typeof id !== 'string' || id.length === 0) throw new ContextStoreError('CONTEXT_INVALID', 'id is required')
    const text = String(newContent ?? '').trim()
    if (text.length === 0) throw new ContextStoreError('CONTEXT_INVALID', 'new content is required')
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id)
      if (!row || row.status === 'tombstoned') return { ok: false, changed: false, reason: 'not_found' }
      const correctionId = `correction:${randomUUID()}`
      this.db.prepare(`INSERT INTO episode_corrections (id, episode_id, old_content, new_content, reason, corrected_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(correctionId, id, row.content, text, reason, correctedBy, now)
      if (row.content !== text) {
        this._updateMemoryEntryUnsafe(id, { content: text, updated_at: now })
      }
      try {
        this.recordAudit(row.subject_id, 'context_correction', {
          at: now, entry_id: id, correction_id: correctionId, reason, corrected_by: correctedBy, changed: row.content !== text,
          old_hash: contextTagHash(row.content), new_hash: contextTagHash(text), actor,
        })
      } catch { /* best effort */ }
      const entry = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id)
      return { ok: true, changed: row.content !== text, correctionId, entryId: id, entry }
    })
  }

  /** Confirmed entities + aliases for the per-turn query (bounded read). */
  listConfirmedEntities(subjectId = 'default', { limit = 200 } = {}) {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 200
    const entities = this.db.prepare(
      "SELECT id, canonical_name, type, status FROM entities WHERE subject_id = ? AND status = 'confirmed' ORDER BY canonical_name, id LIMIT ?",
    ).all(subjectId, safeLimit)
    if (entities.length === 0) return []
    const aliases = this.db.prepare('SELECT alias, entity_id FROM entity_aliases WHERE subject_id = ? ORDER BY alias').all(subjectId)
    const byEntity = new Map()
    for (const row of aliases) {
      if (!byEntity.has(row.entity_id)) byEntity.set(row.entity_id, [])
      byEntity.get(row.entity_id).push(row.alias)
    }
    return entities.map((entity) => ({
      id: entity.id, canonical_name: entity.canonical_name, type: entity.type, status: entity.status,
      aliases: (byEntity.get(entity.id) ?? []).slice(0, 8),
    }))
  }

  /* ---------------------------------------------------------------------- */
  /* v1.0 batch 3: owner documents (FR-47; C-23) — NEVER a recall source.   */
  /* These methods are only called by the 3210「资料」tab and its API;       */
  /* core.recall / the capture pre-step / gateCandidates / recall-trace      */
  /* never read `documents` or `documents_fts`.                              */
  /* ---------------------------------------------------------------------- */

  createDocument(input = {}) { return documents.createDocument(this, input) }
  updateDocument(input = {}) { return documents.updateDocument(this, input) }
  archiveDocument(id, options = {}) { return documents.archiveDocument(this, id, options) }
  restoreDocument(id, options = {}) { return documents.restoreDocument(this, id, options) }
  deleteDocument(id, options = {}) { return documents.deleteDocument(this, id, options) }
  listDocuments(subjectId = 'default', options = {}) { return documents.listDocuments(this, subjectId, options) }
  countDocuments(subjectId = 'default', options = {}) { return documents.countDocuments(this, subjectId, options) }
  getDocument(subjectId = 'default', id = null) { return documents.getDocument(this, subjectId, id) }
  listVersions(subjectId = 'default', documentId = null) { return documents.listVersions(this, subjectId, documentId) }
  getVersion(subjectId = 'default', documentId = null, version = null) {
    return documents.getVersion(this, subjectId, documentId, version)
  }
  searchDocumentsFts(query, { subjectId = 'default', limit = 5 } = {}) {
    return documents.searchDocumentsFts(this, query, { subjectId, limit })
  }
  documentsFtsDrift(subjectId = 'default') { return documents.documentsFtsDrift(this, subjectId) }
  rebuildDocumentsFts(options = {}) { return documents.rebuildDocumentsFts(this, options) }
  createProposal(input = {}) { return documents.createProposal(this, input) }
  listProposals(subjectId = 'default', options = {}) { return documents.listProposals(this, subjectId, options) }
  getProposal(subjectId = 'default', id = null) { return documents.getProposal(this, subjectId, id) }
  acceptProposal(options = {}) { return documents.acceptProposal(this, options) }
  rejectProposal(options = {}) { return documents.rejectProposal(this, options) }

  /* ---------------------------------------------------------------------- */
  /* v1.0 batch 4: graph (FR-48; C-24) — confirmed only for display/query.  */
  /* Extraction (FR-54) lives in graph-extraction.mjs and is only called by */
  /* the capture runPolicy tick or the owner's POST /api/graph/extract.     */
  /* ---------------------------------------------------------------------- */

  lookupEntityAliases(subjectId = 'default', tokens = [], options = {}) {
    return graph.lookupEntityAliases(subjectId, tokens, { ...options, store: this })
  }
  createEntity(input = {}) { return graph.createEntity(this, input) }
  confirmEntity(options = {}) { return graph.confirmEntity(this, options) }
  mergeEntities(options = {}) { return graph.mergeEntities(this, options) }
  createRelation(input = {}) { return graph.createRelation(this, input) }
  addRelationEvidence(options = {}) { return graph.addRelationEvidence(this, options) }
  confirmRelation(options = {}) { return graph.confirmRelation(this, options) }
  rejectRelation(options = {}) { return graph.rejectRelation(this, options) }
  invalidateRelationsForSource(options = {}) { return graph.invalidateRelationsForSource(this, options) }
  deleteEntity(entityId, options = {}) { return graph.deleteEntity(this, entityId, options) }
  listGraphCandidates(subjectId = 'default', options = {}) { return graph.listCandidates(this, subjectId, options) }
  pendingGraphCandidateCount(subjectId = 'default') { return graph.pendingCandidateCount(this, subjectId) }
  acceptGraphCandidate(options = {}) { return graph.acceptCandidate(this, options) }
  rejectGraphCandidate(options = {}) { return graph.rejectCandidate(this, options) }
  listGraphEntities(subjectId = 'default', options = {}) { return graph.listConfirmedEntities(this, subjectId, options) }
  listGraphRelations(subjectId = 'default', options = {}) { return graph.listConfirmedRelations(this, subjectId, options) }
  graphCounts(subjectId = 'default') { return graph.countGraph(this, subjectId) }

  close() { this.db.close() }
}
