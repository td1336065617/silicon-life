/**
 * FR-02: unified write gate / serial write queue for life-core.
 *
 * All state changes coming from the UI, capture, wake scheduler and background
 * processes go through one gate so that:
 *
 *  - writes are serialized per store and subject using the existing
 *    SingleWriter; queue keys are scoped to (store, subject_id, epoch) and two
 *    gate instances opened by different modules (UI / capture) on the same
 *    SQLite file share the same in-process queue. Epochs of one subject share
 *    the writer, so a recovery cannot interleave an old in-flight mutation
 *    with a new-epoch write;
 *  - writes are idempotent by explicit idempotency key or by
 *    turn_id / wake_id (+ operation / target) and the dedupe record survives a
 *    process restart because it is stored in life.db;
 *  - each committed write records a before/after version and a diff, plus the
 *    entity's state_versions number when the target is a LifeStore entity;
 *  - a failed mutation is rolled back (SQLite SAVEPOINT) and recorded as a
 *    failed attempt, without poisoning the queue or blocking a retry;
 *  - a write from a superseded epoch (recovered / restored instance) is
 *    rejected before and after the mutation, so it can never commit.
 *
 * It only uses the existing public LifeStore surface plus `store.db` for the
 * journal table / SAVEPOINT; index.mjs and ui.mjs are not modified.
 */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { SingleWriter } from './single-writer.mjs'

export const WRITE_GATE_CODES = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST',
  SUBJECT_MISMATCH: 'SUBJECT_MISMATCH',
  LIFECYCLE_MISSING: 'LIFECYCLE_MISSING',
  LIFECYCLE_NOT_WRITABLE: 'LIFECYCLE_NOT_WRITABLE',
  OLD_EPOCH: 'OLD_EPOCH',
  EPOCH_MISMATCH: 'EPOCH_MISMATCH',
  WRITE_AUTHORITY_INVALID: 'WRITE_AUTHORITY_INVALID',
  MUTATION_FAILED: 'MUTATION_FAILED',
})

export class WriteGateError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'WriteGateError'
    this.code = code
    this.details = details
  }
}

const JOURNAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS write_gate_journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  subject_id TEXT NOT NULL,
  epoch INTEGER,
  queue_key TEXT,
  dedupe_key TEXT,
  turn_id TEXT,
  wake_id TEXT,
  operation TEXT,
  target_id TEXT,
  origin TEXT,
  source_ref TEXT,
  status TEXT NOT NULL,
  version INTEGER,
  version_before INTEGER,
  version_after INTEGER,
  entity_version_before INTEGER,
  entity_version_after INTEGER,
  diff_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_write_gate_committed
  ON write_gate_journal (subject_id, dedupe_key)
  WHERE status = 'committed' AND dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_write_gate_subject
  ON write_gate_journal (subject_id, seq);
`

/* ------------------------------------------------------------------ */
/* JSON / diff helpers                                                  */
/* ------------------------------------------------------------------ */

function parseJson(text, fallback) {
  if (text === null || text === undefined) return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

function safeJson(value, maxBytes = 65536) {
  if (value === undefined) return null
  let text
  try { text = JSON.stringify(value) } catch (error) {
    text = JSON.stringify({ unserializable: true, message: String(error?.message ?? error) })
  }
  if (text === undefined) return null
  const bytes = Buffer.byteLength(text)
  if (bytes > maxBytes) {
    const preview = Buffer.from(text).subarray(0, Math.max(0, maxBytes - 128)).toString('utf8')
    return JSON.stringify({ truncated: true, totalBytes: bytes, preview })
  }
  return text
}

function cloneSafe(value) {
  if (value === undefined) return null
  try { return JSON.parse(JSON.stringify(value)) } catch { return String(value) }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Bounded structural diff: `{ hasChanges, added, removed, updated, truncated }`.
 * Objects are walked recursively; arrays and primitives are compared as values.
 */
export function diffSnapshots(before, after, options = {}) {
  const maxEntries = options.maxEntries ?? 200
  const maxDepth = options.maxDepth ?? 6
  const added = {}
  const removed = {}
  const updated = {}
  let count = 0

  const walk = (a, b, path, depth) => {
    if (count >= maxEntries) return
    if (isPlainObject(a) && isPlainObject(b) && depth < maxDepth) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)])
      for (const key of keys) {
        if (count >= maxEntries) break
        const nextPath = path ? `${path}.${key}` : key
        const hasA = Object.prototype.hasOwnProperty.call(a, key)
        const hasB = Object.prototype.hasOwnProperty.call(b, key)
        if (!hasA) { added[nextPath] = cloneSafe(b[key]); count += 1 }
        else if (!hasB) { removed[nextPath] = cloneSafe(a[key]); count += 1 }
        else walk(a[key], b[key], nextPath, depth + 1)
      }
      return
    }
    if (!isDeepStrictEqual(a, b)) {
      updated[path || '$'] = { before: cloneSafe(a), after: cloneSafe(b) }
      count += 1
    }
  }

  walk(before, after, '', 0)
  return { hasChanges: count > 0, added, removed, updated, truncated: count >= maxEntries }
}

function cleanId(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text.length > 0 ? text : null
}

/**
 * Dedupe key precedence: explicit idempotency key, then turn_id / wake_id
 * combined with operation and target. Without any identifier no dedupe applies.
 */
export function buildDedupeKey({ idempotencyKey, turnId, wakeId, operation, targetId } = {}) {
  const idem = cleanId(idempotencyKey)
  if (idem) return `idem:${idem}`
  const parts = []
  const turn = cleanId(turnId)
  const wake = cleanId(wakeId)
  if (turn) parts.push(`turn:${turn}`)
  if (wake) parts.push(`wake:${wake}`)
  if (parts.length === 0) return null
  const op = cleanId(operation)
  if (op) parts.push(`op:${op}`)
  const target = cleanId(targetId)
  if (target) parts.push(`target:${target}`)
  return parts.join('|')
}

/* ------------------------------------------------------------------ */
/* Durable journal (SQLite table in life.db, memory fallback)           */
/* ------------------------------------------------------------------ */

function toRow(record, seq) {
  return {
    seq,
    id: record.id,
    subject_id: record.subjectId,
    epoch: record.epoch ?? null,
    queue_key: record.queueKey ?? null,
    dedupe_key: record.dedupeKey ?? null,
    turn_id: record.turnId ?? null,
    wake_id: record.wakeId ?? null,
    operation: record.operation ?? null,
    target_id: record.targetId ?? null,
    origin: record.origin ?? null,
    source_ref: record.sourceRef ?? null,
    status: record.status,
    version: record.version ?? null,
    version_before: record.versionBefore ?? null,
    version_after: record.versionAfter ?? null,
    entity_version_before: record.entityVersionBefore ?? null,
    entity_version_after: record.entityVersionAfter ?? null,
    diff_json: record.diffJson ?? '{}',
    result_json: record.resultJson ?? null,
    error_code: record.errorCode ?? null,
    error_message: record.errorMessage ?? null,
    started_at: record.startedAt,
    finished_at: record.finishedAt,
  }
}

function uniqueViolation() {
  const error = new Error('UNIQUE constraint failed: write_gate_journal.subject_id, write_gate_journal.dedupe_key')
  error.code = 'WRITE_GATE_UNIQUE'
  return error
}

function isUniqueViolation(error) {
  if (!error) return false
  const code = String(error.code ?? '')
  const message = String(error.message ?? error)
  return code.includes('CONSTRAINT_UNIQUE') || code === 'WRITE_GATE_UNIQUE' || /UNIQUE constraint failed/i.test(message)
}

class SqliteGateJournal {
  constructor(db) {
    this.kind = 'sqlite'
    this.db = db
    this.db.exec(JOURNAL_SCHEMA)
  }

  findCommitted(subjectId, dedupeKey) {
    if (!dedupeKey) return null
    return this.db.prepare(`SELECT * FROM write_gate_journal
      WHERE subject_id = ? AND dedupe_key = ? AND status = 'committed'
      ORDER BY seq DESC LIMIT 1`).get(subjectId, dedupeKey) ?? null
  }

  latestVersion(subjectId) {
    const row = this.db.prepare(`SELECT COALESCE(MAX(version), 0) AS version FROM write_gate_journal
      WHERE subject_id = ? AND status = 'committed'`).get(subjectId)
    return Number(row?.version ?? 0)
  }

  insert(record) {
    this.db.prepare(`INSERT INTO write_gate_journal
      (id, subject_id, epoch, queue_key, dedupe_key, turn_id, wake_id, operation, target_id, origin, source_ref,
       status, version, version_before, version_after, entity_version_before, entity_version_after,
       diff_json, result_json, error_code, error_message, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id, record.subjectId, record.epoch ?? null, record.queueKey ?? null, record.dedupeKey ?? null,
      record.turnId ?? null, record.wakeId ?? null, record.operation ?? null, record.targetId ?? null,
      record.origin ?? null, record.sourceRef ?? null, record.status, record.version ?? null,
      record.versionBefore ?? null, record.versionAfter ?? null, record.entityVersionBefore ?? null,
      record.entityVersionAfter ?? null, record.diffJson ?? '{}', record.resultJson ?? null,
      record.errorCode ?? null, record.errorMessage ?? null, record.startedAt, record.finishedAt)
  }

  remove(id) {
    this.db.prepare('DELETE FROM write_gate_journal WHERE id = ?').run(id)
  }

  list({ subjectId = null, status = null, limit = 50 } = {}) {
    const clauses = []
    const args = []
    if (subjectId !== null && subjectId !== undefined) { clauses.push('subject_id = ?'); args.push(subjectId) }
    if (status !== null && status !== undefined) { clauses.push('status = ?'); args.push(status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 50))
    return this.db.prepare(`SELECT * FROM write_gate_journal ${where} ORDER BY seq DESC LIMIT ${safeLimit}`).all(...args)
  }
}

class MemoryGateJournal {
  constructor() {
    this.kind = 'memory'
    this.rows = []
    this.seq = 0
  }

  findCommitted(subjectId, dedupeKey) {
    if (!dedupeKey) return null
    for (let index = this.rows.length - 1; index >= 0; index -= 1) {
      const row = this.rows[index]
      if (row.subject_id === subjectId && row.dedupe_key === dedupeKey && row.status === 'committed') return row
    }
    return null
  }

  latestVersion(subjectId) {
    let version = 0
    for (const row of this.rows) {
      if (row.subject_id === subjectId && row.status === 'committed') version = Math.max(version, Number(row.version ?? 0))
    }
    return version
  }

  insert(record) {
    if (record.status === 'committed' && record.dedupeKey != null && this.findCommitted(record.subjectId, record.dedupeKey)) {
      throw uniqueViolation()
    }
    this.seq += 1
    this.rows.push(toRow(record, this.seq))
  }

  remove(id) {
    this.rows = this.rows.filter((row) => row.id !== id)
  }

  list({ subjectId = null, status = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 50))
    return this.rows
      .filter((row) => (subjectId === null || subjectId === undefined || row.subject_id === subjectId)
        && (status === null || status === undefined || row.status === status))
      .slice()
      .reverse()
      .slice(0, safeLimit)
  }
}

/* ------------------------------------------------------------------ */
/* Shared queue registry: one queue per (db, subject, epoch)            */
/* ------------------------------------------------------------------ */

const STORE_IDS = new WeakMap()
let nextStoreId = 0
const SHARED_QUEUES = new Map()
const SHARED_WRITERS = new Map()

function storeIdentity(store) {
  if (store && typeof store.path === 'string' && store.path.length > 0 && store.path !== ':memory:') {
    return `file:${resolve(store.path)}`
  }
  if (store && (typeof store === 'object' || typeof store === 'function')) {
    let id = STORE_IDS.get(store)
    if (!id) { nextStoreId += 1; id = `mem:${nextStoreId}`; STORE_IDS.set(store, id) }
    return id
  }
  return 'mem:anonymous'
}

/** Queue key for a subject/epoch; exported so UI/capture can log the same key. */
export function queueKeyFor(store, subjectId, epoch, options = {}) {
  const identity = options.queueKey ?? storeIdentity(store)
  return `${identity}::subject=${subjectId}::epoch=${epoch}`
}

function subjectKeyFromQueueKey(queueKey) {
  const index = queueKey.lastIndexOf('::epoch=')
  return index === -1 ? queueKey : queueKey.slice(0, index)
}

/**
 * One SingleWriter per (store, subject), shared by every epoch of that
 * subject. Requests still queue under their epoch-scoped key, but a write for
 * epoch N+1 waits behind an in-flight epoch N write instead of interleaving
 * with it (the old write is then rolled back by the post-mutation epoch check).
 */
function subjectWriter(subjectKey) {
  let writer = SHARED_WRITERS.get(subjectKey)
  if (!writer) {
    writer = new SingleWriter()
    SHARED_WRITERS.set(subjectKey, writer)
  }
  return writer
}

function sharedQueue(key) {
  let queue = SHARED_QUEUES.get(key)
  if (!queue) {
    queue = { key, writer: subjectWriter(subjectKeyFromQueueKey(key)), pending: 0, total: 0 }
    SHARED_QUEUES.set(key, queue)
  }
  return queue
}

/** Snapshot of every in-process queue (used by status endpoints / tests). */
export function sharedQueueStats() {
  return [...SHARED_QUEUES.values()].map((queue) => ({ key: queue.key, pending: queue.pending, total: queue.total }))
}

/** Drop idle queues (tests / long-running hosts). Never drops a busy queue. */
export function resetIdleSharedQueues() {
  for (const [key, queue] of SHARED_QUEUES) {
    if (queue.pending === 0) SHARED_QUEUES.delete(key)
  }
  const activeSubjects = new Set([...SHARED_QUEUES.keys()].map(subjectKeyFromQueueKey))
  for (const key of [...SHARED_WRITERS.keys()]) {
    if (!activeSubjects.has(key)) SHARED_WRITERS.delete(key)
  }
}

/* ------------------------------------------------------------------ */
/* WriteGate                                                            */
/* ------------------------------------------------------------------ */

function duplicateResult(row) {
  return {
    ok: true,
    duplicate: true,
    journalId: row.id,
    subjectId: row.subject_id,
    epoch: row.epoch,
    queueKey: row.queue_key ?? null,
    dedupeKey: row.dedupe_key,
    turnId: row.turn_id,
    wakeId: row.wake_id,
    operation: row.operation,
    targetId: row.target_id,
    origin: row.origin,
    sourceRef: row.source_ref,
    versionBefore: row.version_before,
    versionAfter: row.version_after ?? row.version ?? null,
    entityVersionBefore: row.entity_version_before,
    entityVersionAfter: row.entity_version_after,
    diff: parseJson(row.diff_json, {}),
    result: parseJson(row.result_json, null),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    committedAt: row.finished_at,
  }
}

export class WriteGate {
  /**
   * @param {object} store LifeStore (or compatible adapter exposing
   *   getLifecycle / hasWriteAuthority / listStateVersions / recordAudit and
   *   optionally db + transaction).
   * @param {object} options
   * @param {string|null} [options.subjectId='default'] fixed subject, or null for multi-subject.
   * @param {number|null} [options.epoch=null] pin to an epoch (stale UI/worker guard).
   * @param {string|null} [options.writeAuthority=null] pin to a lifecycle write token.
   * @param {string} [options.origin='unknown'] 'ui' | 'capture' | 'wake' | ...
   * @param {boolean} [options.requireLifecycle=true] fail closed when no lifecycle row exists.
   * @param {string[]} [options.writableStates=['active']]
   * @param {'auto'|'memory'|object} [options.journal='auto']
   * @param {string|null} [options.queueKey=null] override the store identity for queue sharing.
   * @param {number} [options.maxDiffBytes=65536]
   * @param {number} [options.maxResultBytes=65536]
   */
  constructor(store, options = {}) {
    if (!store || typeof store !== 'object') {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'WriteGate requires a store')
    }
    this.store = store
    this.subjectId = options.subjectId === undefined ? 'default' : options.subjectId
    this.epoch = options.epoch ?? null
    this.writeAuthority = options.writeAuthority ?? null
    this.origin = options.origin ?? 'unknown'
    this.requireLifecycle = options.requireLifecycle ?? true
    this.writableStates = Array.isArray(options.writableStates) ? [...options.writableStates] : ['active']
    this.now = options.now ?? (() => Date.now())
    this.journalOption = options.journal ?? 'auto'
    this.queueKeyOverride = options.queueKey ?? null
    this.maxDiffBytes = options.maxDiffBytes ?? 65536
    this.maxResultBytes = options.maxResultBytes ?? 65536
    this._journal = null
    this._queueKeys = new Set()
    this.counters = { attempts: 0, committed: 0, duplicates: 0, failed: 0, rejected: 0 }
  }

  get journal() {
    if (this._journal) return this._journal
    const option = this.journalOption
    if (option && typeof option === 'object' && typeof option.insert === 'function') {
      this._journal = option
    } else if (option === 'memory') {
      this._journal = new MemoryGateJournal()
    } else if (this.store?.db && typeof this.store.db.exec === 'function' && typeof this.store.db.prepare === 'function') {
      this._journal = new SqliteGateJournal(this.store.db)
    } else {
      this._journal = new MemoryGateJournal()
    }
    return this._journal
  }

  stats() {
    let pending = 0
    for (const key of this._queueKeys) pending += SHARED_QUEUES.get(key)?.pending ?? 0
    return {
      ...this.counters,
      pending,
      journal: this._journal?.kind ?? this.journalOption,
      subjectId: this.subjectId,
      epoch: this.epoch,
      origin: this.origin,
    }
  }

  /** Audit trail of write attempts (newest first), with diff/result parsed. */
  history({ subjectId = this.subjectId, status = null, limit = 50 } = {}) {
    return this.journal.list({ subjectId, status, limit }).map((row) => ({
      ...row,
      diff: parseJson(row.diff_json, {}),
      result: parseJson(row.result_json, null),
    }))
  }

  /** Throws if this gate would reject a write right now. */
  assertWritable(request = {}) {
    const normalized = {
      subjectId: request.subjectId ?? this.subjectId,
      epoch: request.epoch ?? this.epoch,
    }
    const auth = this._authorize(normalized)
    return { ok: true, subjectId: auth.subjectId, epoch: auth.epoch, state: auth.lifecycle?.state ?? null }
  }

  /**
   * Queue one write.
   *
   * @param {object} request
   * @param {() => any} request.mutate the actual state change (sync preferred; it
   *   runs inside a SAVEPOINT on store.db, with store.transaction folded into it).
   * @param {string} [request.subjectId]
   * @param {number} [request.epoch] expected epoch (binds the write to that epoch)
   * @param {string|number} [request.turnId]
   * @param {string|number} [request.wakeId]
   * @param {string} [request.idempotencyKey] takes precedence over turn/wake ids
   * @param {string} [request.operation] e.g. 'episode.append' (scopes turn/wake keys)
   * @param {string} [request.targetId] entity id; enables state_versions tracking
   * @param {string} [request.origin]
   * @param {string} [request.sourceRef]
   * @param {() => any} [request.snapshot] state snapshot fn, diffed before/after
   * @param {any} [request.before] or explicit pre-state
   * @param {any|((result:any)=>any)} [request.after] or explicit post-state
   * @param {object|((ctx:object)=>any)} [request.diff] explicit diff
   * @param {any} [request.changes] free-form change description for the fallback diff
   */
  async write(request) {
    const normalized = this._normalize(request)
    this.counters.attempts += 1

    let auth
    try {
      auth = this._authorize(normalized)
    } catch (error) {
      this.counters.rejected += 1
      this._recordRejection(normalized, error)
      throw error
    }

    normalized.subjectId = auth.subjectId
    // Bind the request to the epoch observed at submission. If a recovery
    // moves the epoch while this request waits in the queue, execution fails
    // with OLD_EPOCH instead of writing into the new timeline.
    normalized.epoch = auth.epoch

    const queueKey = queueKeyFor(this.store, normalized.subjectId, auth.epoch, { queueKey: this.queueKeyOverride })
    this._queueKeys.add(queueKey)
    const queue = sharedQueue(queueKey)
    queue.pending += 1
    queue.total += 1

    return queue.writer.submit(async () => {
      try {
        return await this._execute(normalized, queueKey)
      } finally {
        queue.pending -= 1
      }
    })
  }

  /* -------------------------- internals --------------------------- */

  _normalize(request) {
    if (!request || typeof request !== 'object') {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'write request must be an object')
    }
    if (typeof request.mutate !== 'function') {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'write request requires mutate()')
    }
    if (request.snapshot !== undefined && typeof request.snapshot !== 'function') {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'snapshot must be a function')
    }
    const requestedEpoch = request.epoch === undefined || request.epoch === null ? null : Number(request.epoch)
    if (requestedEpoch !== null && !Number.isFinite(requestedEpoch)) {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'epoch must be a number')
    }
    if (requestedEpoch !== null && this.epoch !== null && requestedEpoch !== Number(this.epoch)) {
      throw new WriteGateError(
        WRITE_GATE_CODES.EPOCH_MISMATCH,
        `request epoch ${requestedEpoch} does not match gate epoch ${this.epoch}`,
        { requestedEpoch, gateEpoch: Number(this.epoch) },
      )
    }

    let subjectId = request.subjectId === undefined || request.subjectId === null ? null : String(request.subjectId).trim()
    if (this.subjectId !== null && this.subjectId !== undefined) {
      if (subjectId && subjectId !== this.subjectId) {
        throw new WriteGateError(
          WRITE_GATE_CODES.SUBJECT_MISMATCH,
          `gate is bound to subject ${this.subjectId}, got ${subjectId}`,
          { gateSubject: this.subjectId, requestedSubject: subjectId },
        )
      }
      subjectId = this.subjectId
    }
    if (!subjectId) {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'subjectId is required')
    }

    const turnId = cleanId(request.turnId)
    const wakeId = cleanId(request.wakeId)
    const operation = cleanId(request.operation)
    const targetId = cleanId(request.targetId)
    const idempotencyKey = cleanId(request.idempotencyKey)
    return {
      mutate: request.mutate,
      subjectId,
      epoch: requestedEpoch ?? this.epoch ?? null,
      turnId,
      wakeId,
      operation,
      targetId,
      idempotencyKey,
      dedupeKey: buildDedupeKey({ idempotencyKey, turnId, wakeId, operation, targetId }),
      origin: request.origin ?? this.origin,
      sourceRef: request.sourceRef ?? null,
      snapshot: request.snapshot,
      before: request.before,
      after: request.after,
      diff: request.diff,
      changes: request.changes,
    }
  }

  _authorize(request) {
    const subjectId = request.subjectId ?? this.subjectId
    if (!subjectId) {
      throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'subjectId is required')
    }
    const lifecycle = typeof this.store.getLifecycle === 'function' ? this.store.getLifecycle(subjectId) : null

    if (!lifecycle) {
      if (this.requireLifecycle) {
        throw new WriteGateError(
          WRITE_GATE_CODES.LIFECYCLE_MISSING,
          `no lifecycle row for subject ${subjectId}; refusing to write`,
          { subjectId },
        )
      }
      const expected = request.epoch ?? this.epoch
      const epoch = expected === null || expected === undefined ? 0 : Number(expected)
      return { subjectId, epoch, lifecycle: null }
    }

    const currentEpoch = Number(lifecycle.epoch ?? 0)
    const expected = request.epoch ?? this.epoch
    if (expected !== null && expected !== undefined) {
      const expectedEpoch = Number(expected)
      if (expectedEpoch < currentEpoch) {
        throw new WriteGateError(
          WRITE_GATE_CODES.OLD_EPOCH,
          `stale epoch ${expectedEpoch}: subject ${subjectId} is at epoch ${currentEpoch}`,
          { subjectId, requestedEpoch: expectedEpoch, currentEpoch },
        )
      }
      if (expectedEpoch > currentEpoch) {
        throw new WriteGateError(
          WRITE_GATE_CODES.EPOCH_MISMATCH,
          `epoch ${expectedEpoch} does not exist: subject ${subjectId} is at epoch ${currentEpoch}`,
          { subjectId, requestedEpoch: expectedEpoch, currentEpoch },
        )
      }
    }

    if (this.writeAuthority !== null && this.writeAuthority !== undefined) {
      const valid = typeof this.store.hasWriteAuthority === 'function'
        ? this.store.hasWriteAuthority(subjectId, this.writeAuthority)
        : lifecycle.write_authority === this.writeAuthority
      if (!valid) {
        throw new WriteGateError(
          WRITE_GATE_CODES.WRITE_AUTHORITY_INVALID,
          `write authority is no longer valid for subject ${subjectId} at epoch ${currentEpoch}`,
          { subjectId, epoch: currentEpoch },
        )
      }
    }

    if (!this.writableStates.includes(lifecycle.state)) {
      throw new WriteGateError(
        WRITE_GATE_CODES.LIFECYCLE_NOT_WRITABLE,
        `lifecycle state ${lifecycle.state} does not accept writes (allowed: ${this.writableStates.join(', ')})`,
        { subjectId, state: lifecycle.state, allowed: this.writableStates },
      )
    }

    return { subjectId, epoch: currentEpoch, lifecycle }
  }

  _entityVersion(targetId) {
    const store = this.store
    if (!targetId || !store || typeof store.listStateVersions !== 'function') return null
    try {
      const rows = store.listStateVersions(targetId)
      if (!Array.isArray(rows) || rows.length === 0) return 0
      return rows.reduce((max, row) => Math.max(max, Number(row.version ?? 0)), 0)
    } catch {
      return null
    }
  }

  _audit(subjectId, event, payload) {
    if (!subjectId || typeof this.store.recordAudit !== 'function') return null
    try {
      const compact = parseJson(safeJson(payload, 8192) ?? '{}', {})
      return this.store.recordAudit(subjectId, event, compact)
    } catch {
      return null
    }
  }

  _recordRejection(request, error, { queueKey = null, startedAt = null } = {}) {
    const subjectId = request.subjectId ?? this.subjectId ?? null
    const finishedAt = this.now()
    if (subjectId) {
      try {
        this.journal.insert({
          id: `wg:${randomUUID()}`,
          subjectId,
          epoch: request.epoch ?? this.epoch ?? null,
          queueKey,
          dedupeKey: request.dedupeKey ?? null,
          turnId: request.turnId ?? null,
          wakeId: request.wakeId ?? null,
          operation: request.operation ?? null,
          targetId: request.targetId ?? null,
          origin: request.origin ?? this.origin,
          sourceRef: request.sourceRef ?? null,
          status: 'rejected',
          version: null,
          versionBefore: null,
          versionAfter: null,
          entityVersionBefore: null,
          entityVersionAfter: null,
          diffJson: '{}',
          resultJson: null,
          errorCode: error?.code ?? 'REJECTED',
          errorMessage: String(error?.message ?? error).slice(0, 2000),
          startedAt: startedAt ?? finishedAt,
          finishedAt,
        })
      } catch {}
    }
    this._audit(subjectId, 'write_gate_rejected', {
      dedupeKey: request.dedupeKey ?? null,
      operation: request.operation ?? null,
      epoch: request.epoch ?? this.epoch ?? null,
      code: error?.code ?? 'REJECTED',
      message: String(error?.message ?? error).slice(0, 500),
    })
  }

  /**
   * Run `fn` inside a SQLite SAVEPOINT. LifeStore methods open their own
   * BEGIN IMMEDIATE through store.transaction, which cannot nest, so during
   * the gate operation store.transaction is folded into the outer savepoint
   * and restored afterwards.
   */
  async _withSavepoint(fn, rollbackState) {
    const store = this.store
    const db = store?.db
    if (!db || typeof db.exec !== 'function') {
      return fn()
    }
    const name = `wg_sp_${randomUUID().replaceAll('-', '')}`
    const hadOwnTransaction = Object.prototype.hasOwnProperty.call(store, 'transaction')
    const originalTransaction = store.transaction
    db.exec(`SAVEPOINT ${name}`)
    let patched = false
    if (typeof originalTransaction === 'function') {
      store.transaction = (inner) => inner()
      patched = true
    }
    try {
      const result = await fn()
      db.exec(`RELEASE ${name}`)
      return result
    } catch (error) {
      try { db.exec(`ROLLBACK TO ${name}`) } catch {}
      try { db.exec(`RELEASE ${name}`) } catch {}
      if (rollbackState) rollbackState.rolledBack = true
      throw error
    } finally {
      if (patched) {
        if (hadOwnTransaction) store.transaction = originalTransaction
        else delete store.transaction
      }
    }
  }

  async _computeDiff(request, { result, before, after, hasSnapshot }) {
    const context = { result, before, after }
    if (typeof request.diff === 'function') return await request.diff(context)
    if (request.diff !== undefined) return request.diff
    if (hasSnapshot) return diffSnapshots(before, after)
    if (result && typeof result === 'object' && result.diff && typeof result.diff === 'object') return result.diff
    const fallback = { operation: request.operation ?? 'write' }
    if (request.targetId !== null && request.targetId !== undefined) fallback.targetId = request.targetId
    if (request.changes !== undefined) fallback.changes = request.changes
    return fallback
  }

  async _execute(request, queueKey) {
    const startedAt = this.now()
    const subjectId = request.subjectId

    // Re-check at execution time: recovery may have moved the epoch while
    // this request was waiting in the queue.
    let auth
    try {
      auth = this._authorize(request)
    } catch (error) {
      this.counters.rejected += 1
      this._recordRejection(request, error, { queueKey, startedAt })
      throw error
    }
    const epoch = auth.epoch
    const journal = this.journal

    if (request.dedupeKey) {
      const existing = journal.findCommitted(subjectId, request.dedupeKey)
      if (existing) {
        this.counters.duplicates += 1
        return duplicateResult(existing)
      }
    }

    const versionBefore = journal.latestVersion(subjectId)
    const entityVersionBefore = request.targetId ? this._entityVersion(request.targetId) : null
    const journalId = `wg:${randomUUID()}`
    const hasSnapshot = typeof request.snapshot === 'function' || request.before !== undefined || request.after !== undefined
    let beforeSnapshot = null
    let committedInserted = false
    let diff = null
    const rollbackState = { rolledBack: false }

    try {
      if (typeof request.snapshot === 'function') beforeSnapshot = await request.snapshot()
      else if (hasSnapshot) beforeSnapshot = request.before

      const outcome = await this._withSavepoint(async () => {
        const value = await request.mutate()

        // Post-mutation epoch/authority check: never commit a write from an
        // epoch that has been superseded while the mutation was running.
        this._authorize(request)

        let afterSnapshot
        if (typeof request.snapshot === 'function') afterSnapshot = await request.snapshot()
        else if (typeof request.after === 'function') afterSnapshot = await request.after(value)
        else if (hasSnapshot) afterSnapshot = request.after

        diff = await this._computeDiff(request, { result: value, before: beforeSnapshot, after: afterSnapshot, hasSnapshot })
        const entityVersionAfter = request.targetId ? this._entityVersion(request.targetId) : null
        const versionAfter = versionBefore + 1
        const finishedAt = this.now()

        journal.insert({
          id: journalId,
          subjectId,
          epoch,
          queueKey,
          dedupeKey: request.dedupeKey,
          turnId: request.turnId,
          wakeId: request.wakeId,
          operation: request.operation,
          targetId: request.targetId,
          origin: request.origin,
          sourceRef: request.sourceRef,
          status: 'committed',
          version: versionAfter,
          versionBefore,
          versionAfter,
          entityVersionBefore,
          entityVersionAfter,
          diffJson: safeJson(diff, this.maxDiffBytes) ?? '{}',
          resultJson: safeJson(value, this.maxResultBytes),
          errorCode: null,
          errorMessage: null,
          startedAt,
          finishedAt,
        })
        committedInserted = true

        this._audit(subjectId, 'write_gate_committed', {
          journalId,
          dedupeKey: request.dedupeKey,
          operation: request.operation,
          targetId: request.targetId,
          epoch,
          versionBefore,
          versionAfter,
          entityVersionBefore,
          entityVersionAfter,
          origin: request.origin,
          sourceRef: request.sourceRef,
          diff: parseJson(safeJson(diff, 2048) ?? '{}', {}),
        })

        return { value, finishedAt, entityVersionAfter }
      }, rollbackState)

      this.counters.committed += 1
      return {
        ok: true,
        duplicate: false,
        journalId,
        subjectId,
        epoch,
        queueKey,
        dedupeKey: request.dedupeKey,
        turnId: request.turnId,
        wakeId: request.wakeId,
        operation: request.operation,
        targetId: request.targetId,
        origin: request.origin,
        sourceRef: request.sourceRef,
        versionBefore,
        versionAfter: versionBefore + 1,
        entityVersionBefore,
        entityVersionAfter: outcome.entityVersionAfter,
        diff,
        result: outcome.value,
        startedAt,
        finishedAt: outcome.finishedAt,
      }
    } catch (error) {
      // A memory/custom journal is not part of the SQLite rollback.
      if (committedInserted) {
        try { journal.remove(journalId) } catch {}
      }
      if (isUniqueViolation(error) && request.dedupeKey) {
        const existing = journal.findCommitted(subjectId, request.dedupeKey)
        if (existing) {
          this.counters.duplicates += 1
          return duplicateResult(existing)
        }
      }

      const code = error instanceof WriteGateError ? error.code : WRITE_GATE_CODES.MUTATION_FAILED
      const finishedAt = this.now()
      try {
        journal.insert({
          id: journalId,
          subjectId,
          epoch,
          queueKey,
          dedupeKey: request.dedupeKey,
          turnId: request.turnId,
          wakeId: request.wakeId,
          operation: request.operation,
          targetId: request.targetId,
          origin: request.origin,
          sourceRef: request.sourceRef,
          status: 'failed',
          version: null,
          versionBefore,
          versionAfter: null,
          entityVersionBefore,
          entityVersionAfter: null,
          diffJson: '{}',
          resultJson: null,
          errorCode: code,
          errorMessage: String(error?.message ?? error).slice(0, 2000),
          startedAt,
          finishedAt,
        })
      } catch {}
      this.counters.failed += 1
      this._audit(subjectId, 'write_gate_failed', {
        journalId,
        dedupeKey: request.dedupeKey,
        operation: request.operation,
        targetId: request.targetId,
        epoch,
        code,
        message: String(error?.message ?? error).slice(0, 500),
      })
      if (error && typeof error === 'object') {
        try {
          error.writeGate = {
            code,
            journalId,
            dedupeKey: request.dedupeKey,
            epoch,
            queueKey,
            rolledBack: rollbackState.rolledBack,
            recordStatus: 'failed',
          }
        } catch {}
      }
      throw error
    }
  }
}

export function createWriteGate(store, options = {}) {
  return new WriteGate(store, options)
}
