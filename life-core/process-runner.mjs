/**
 * process-runner.mjs — v0.9 batch 1 (FR-29; NFR-15/18): the bounded,
 * zero-model-call runner shared by the five latent processes.
 *
 * One run is: gate (switch → notice → active → paused → quota → lease) →
 * claim queued work → `handler.plan()` → validate ops → apply inside a
 * SAVEPOINT → receipt + state + cursor, all inside ONE
 * `lease.commit('process:' + runKey, fn)` transaction. Nothing outside that
 * transaction is written; `skipped_*` paths write nothing and audit nothing.
 *
 * The runner itself only writes process_runs / process_queue / process_state
 * and an audit event. It never calls a model, never writes authorization,
 * identity, lifecycle, episodes or body text, never deletes a canonical row.
 *
 * Receipts are text-free: `sanitizeProcessReceipt` drops raw-text keys and
 * truncates strings before anything leaves this module.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writePrivateJsonAtomic } from './budget.mjs'
import { readHabitSwitch } from './habit-switch.mjs'
import {
  PROCESS_NAMES, PROCESS_TRIGGERS, SCHEDULABLE_PROCESS_NAMES, registryEntry, registryParamsHash,
} from './process-registry.mjs'

export { PROCESS_NAMES, PROCESS_TRIGGERS }

/**
 * Monotonic milliseconds for duration measurement. It is never persisted as a
 * timestamp: `started_at`/`finished_at` stay epoch-ms wall-clock values (the
 * injected logical clock), and only the *delta* comes from this source so a
 * wall-clock step (NTP) cannot make a run look negative or absurdly long.
 */
const defaultMonotonic = () => (
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
)

function readMonotonic(source) {
  const value = typeof source === 'function' ? source() : Number(source)
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export const PROCESS_RUN_VERSION = 'process-runner-v1'
export const PROCESS_LIMITS = Object.freeze({
  maxInput: 40,
  maxOps: 20,
  maxQueue: 200,
  perDay: 6,
  sentimentPerDay: 24,
  leaseWaitMs: 200,
  queueMaxAttempts: 2,
  runMaxAttempts: 3,
  pauseAfterFailures: 3,
  bucketMs: 300000,
})
export const PROCESS_SWITCH_FILE = 'processes-state.json'
export const PROCESS_NOTICE_VERSION = 'processes-v1'
export const PROCESS_NOTICE_EVENT = 'processes_notice_seen'

/** Allowed `skipped` values (FR-29 返回形状). */
export const PROCESS_SKIPPED_CODES = Object.freeze([
  'skipped_disabled', 'skipped_notice', 'skipped_lifecycle', 'skipped_paused', 'skipped_epoch',
  'skipped_lease', 'skipped_budget', 'skipped_rate_limit', 'skipped_no_work',
])

const STATE_VERSION = 1
const BANNED_RECEIPT_KEYS = new Set([
  'content', 'text', 'raw', 'body', 'payload', 'payload_json', 'cause_summary', 'summary',
  'phrase', 'snippet', 'excerpt', 'message', 'sample', 'input', 'input_json', 'original',
  'source_text', 'query', 'prompt', 'completion', 'response',
])
// v0.9 audit fix: receipts are counts-only; bare row/trace/entry ids must not
// land in `process_runs.output_json` (or be echoed back by the receipt view).
const BANNED_ID_KEYS = new Set([
  'entry_id', 'entryid', 'trace_id', 'traceid', 'correction_id', 'correctionid',
  'episode_id', 'episodeid', 'relationship_id', 'relationshipid', 'evidence_id',
  'evidenceid', 'evidence_ref', 'evidence_refs', 'source_ref', 'source_refs',
  'source_id', 'candidate_id', 'candidate_ids', 'item_id', 'item_ids', 'marker_id',
  'run_key', 'runkey', 'queue_key', 'queuekey', 'target_id', 'targetid',
])

export class ProcessError extends Error {
  constructor(code, message = '', details = {}) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'ProcessError'
    this.code = code
    this.details = details
  }
}

function processError(code, message = '', details = {}) {
  return new ProcessError(code, message, details)
}

class ProcessSkip extends Error {
  constructor(reason) {
    super(`PROCESS_SKIP:${String(reason ?? 'no_work')}`)
    this.name = 'ProcessSkip'
    this.code = 'PROCESS_SKIP'
    this.reason = String(reason ?? 'no_work')
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return fallback }
}

function envBool(value) {
  if (value === undefined || value === null || value === '') return undefined
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return undefined
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function errorCode(error) {
  if (error && typeof error.code === 'string' && error.code.length > 0) return truncate(error.code, 120)
  return 'PROCESS_FAILED'
}

/* -------------------------------------------------------------------------- */
/* Time / run key                                                              */
/* -------------------------------------------------------------------------- */

/** Local calendar day `YYYY-MM-DD` (same day boundary as sleep.mjs). */
export function localDayOf(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function localDayStart(now) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function defaultBucket(trigger, now, bucketMs) {
  const size = Number(bucketMs) > 0 ? Number(bucketMs) : PROCESS_LIMITS.bucketMs
  if (trigger === 'timer' || trigger === 'startup') return Math.floor(now / size)
  return now
}

/**
 * Idempotency key `${process}:${subjectId}:${localDay}:${trigger}:${bucket}`.
 * The bucket is a 5-minute bucket for timer ticks, the turn id for turn runs
 * and the clock value for owner runs.
 */
export function runKeyFor({ process: processName, subjectId, localDay, trigger, bucket } = {}) {
  if (!PROCESS_NAMES.includes(processName)) throw processError('PROCESS_INVALID', `unknown process: ${processName}`)
  if (typeof subjectId !== 'string' || subjectId.length === 0) throw processError('PROCESS_INVALID', 'subjectId is required')
  if (typeof localDay !== 'string' || localDay.length === 0) throw processError('PROCESS_INVALID', 'localDay is required')
  if (typeof trigger !== 'string' || trigger.length === 0) throw processError('PROCESS_INVALID', 'trigger is required')
  if (bucket === undefined || bucket === null || String(bucket).length === 0) throw processError('PROCESS_INVALID', 'bucket is required')
  return `${processName}:${subjectId}:${localDay}:${trigger}:${bucket}`
}

/* -------------------------------------------------------------------------- */
/* Switches (owner file > env > 0) and notice (audit is authoritative)         */
/* -------------------------------------------------------------------------- */

function switchesPath(root) {
  return join(root, PROCESS_SWITCH_FILE)
}

function readRawSwitchFile(root) {
  if (typeof root !== 'string' || root.length === 0) return { exists: false, corrupt: false, state: {} }
  const path = switchesPath(root)
  if (!existsSync(path)) return { exists: false, corrupt: false, state: {} }
  let parsed
  try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { return { exists: true, corrupt: true, state: {} } }
  if (!isPlainObject(parsed)) return { exists: true, corrupt: true, state: {} }
  if (parsed.version !== undefined && parsed.version !== STATE_VERSION) return { exists: true, corrupt: true, state: {} }
  return { exists: true, corrupt: false, state: parsed }
}

/**
 * Resolve the three switches. Priority is owner file > env > 0 (DI-11):
 * `heartbeat = processes ∧ (file.heartbeat ?? env ?? false)` — all three
 * switches default to 0; only the owner turning processes on writes
 * `heartbeat:true` (v0.9 audit fix).
 */
export function readProcessSwitches({ root = null, env = process.env } = {}) {
  const file = readRawSwitchFile(root)
  const state = file.corrupt ? {} : file.state
  const sources = {}
  const fileProcesses = typeof state.processes === 'boolean' ? state.processes : undefined
  const envProcesses = envBool(env?.LIFE_PROCESSES_ENABLED)
  let processes
  if (fileProcesses !== undefined) { processes = fileProcesses; sources.processes = 'file' }
  else if (envProcesses !== undefined) { processes = envProcesses; sources.processes = 'env' }
  else { processes = false; sources.processes = 'default' }

  const fileHeartbeat = typeof state.heartbeat === 'boolean' ? state.heartbeat : undefined
  const envHeartbeat = envBool(env?.LIFE_HEARTBEAT_ENABLED)
  let heartbeatRaw
  let heartbeatSource
  if (fileHeartbeat !== undefined) { heartbeatRaw = fileHeartbeat; heartbeatSource = 'file' }
  else if (envHeartbeat !== undefined) { heartbeatRaw = envHeartbeat; heartbeatSource = 'env' }
  else { heartbeatRaw = false; heartbeatSource = 'default' }
  const heartbeat = Boolean(processes) && Boolean(heartbeatRaw)
  sources.heartbeat = processes ? heartbeatSource : 'derived'

  const fileWriteback = typeof state.usedWriteback === 'boolean' ? state.usedWriteback : undefined
  const envWriteback = envBool(env?.LIFE_USED_WRITEBACK_ENABLED)
  let usedWriteback
  if (fileWriteback !== undefined) { usedWriteback = fileWriteback; sources.usedWriteback = 'file' }
  else if (envWriteback !== undefined) { usedWriteback = envWriteback; sources.usedWriteback = 'env' }
  else { usedWriteback = false; sources.usedWriteback = 'default' }

  const noticeSeenAt = Number.isFinite(Number(state.noticeSeenAt)) && Number(state.noticeSeenAt) > 0
    ? Number(state.noticeSeenAt)
    : null
  sources.noticeSeenAt = noticeSeenAt !== null ? 'file' : 'none'

  // v2.1 (FR-61; D3): per-process switches live in the same file, default
  // inherited (`?? true`). `perProcess` can only tighten — never open the
  // master switch. Non-boolean/unknown entries are ignored.
  const rawPer = isPlainObject(state.perProcess) ? state.perProcess : {}
  const perProcess = {}
  const perSources = {}
  for (const name of PROCESS_NAMES) {
    const value = rawPer[name]
    if (typeof value === 'boolean') {
      perProcess[name] = value
      perSources[name] = file.corrupt ? 'default' : 'file'
    } else {
      perSources[name] = 'default'
    }
  }
  sources.perProcess = perSources

  return { processes, heartbeat, usedWriteback, noticeSeenAt, perProcess, sources, corrupt: file.corrupt === true }
}

/**
 * Owner-facing switch write (tmp+rename, 0600). Only known boolean fields and
 * `noticeSeenAt` are merged; other fields in the file are preserved.
 */
export function writeProcessSwitches(root, patch = {}, { now = Date.now(), actor = 'owner' } = {}) {
  if (typeof root !== 'string' || root.length === 0) throw processError('PROCESS_INVALID', 'root is required')
  const file = readRawSwitchFile(root)
  const base = file.corrupt ? {} : { ...file.state }
  const next = {
    ...base,
    version: STATE_VERSION,
    updatedAt: now,
    updatedBy: typeof actor === 'string' ? actor : 'owner',
  }
  if (typeof patch.processes === 'boolean') next.processes = patch.processes
  if (typeof patch.heartbeat === 'boolean') next.heartbeat = patch.heartbeat
  else if (patch.processes === true) next.heartbeat = true
  if (typeof patch.usedWriteback === 'boolean') next.usedWriteback = patch.usedWriteback
  if (Number.isFinite(Number(patch.noticeSeenAt)) && Number(patch.noticeSeenAt) > 0) next.noticeSeenAt = Number(patch.noticeSeenAt)
  if (isPlainObject(patch.perProcess)) {
    // Only the five known process names with boolean values are merged; an
    // unknown name or a non-boolean is dropped. Not passing perProcess never
    // touches the stored map (so changing `processes` alone cannot write it).
    const merged = isPlainObject(base.perProcess) ? { ...base.perProcess } : {}
    for (const name of PROCESS_NAMES) {
      if (typeof patch.perProcess[name] === 'boolean') merged[name] = patch.perProcess[name]
    }
    next.perProcess = Object.fromEntries(PROCESS_NAMES.filter((name) => typeof merged[name] === 'boolean').map((name) => [name, merged[name]]))
  }
  writePrivateJsonAtomic(root, PROCESS_SWITCH_FILE, next)
  return next
}

/**
 * Formula (design §3.3, fixed): enabled(name) = processes ∧ (perProcess[name] ?? true);
 * habit additionally needs `habits.enabled` (window: processGate reads it fresh).
 * `perProcess` only tightens — with `processes:false` nothing runs.
 */
export function processEnabled(name, switches, habitEnabled = null) {
  if (!PROCESS_NAMES.includes(name)) return false
  if (switches?.processes !== true) return false
  const per = switches?.perProcess
  if (isPlainObject(per) && per[name] === false) return false
  if (name === 'habit' && habitEnabled === false) return false
  return true
}

/** Read whether the processes notice was acknowledged (audit row is authoritative). */
export function readProcessesNoticeSeen(store, subjectId = 'default', { root = null } = {}) {
  let seenAt = null
  let source = 'none'
  try {
    if (store?.db && typeof store.db.prepare === 'function') {
      const row = store.db.prepare('SELECT created_at, payload_json FROM audit_log WHERE subject_id = ? AND event = ? ORDER BY created_at DESC LIMIT 1')
        .get(subjectId, PROCESS_NOTICE_EVENT)
      if (row) {
        const payload = parseJson(row.payload_json, {})
        const versionOk = payload?.notice_version === undefined || payload.notice_version === PROCESS_NOTICE_VERSION
        if (versionOk) {
          const at = Number(payload?.notice_seen_at)
          seenAt = Number.isFinite(at) && at > 0 ? at : (Number(row.created_at) || 0)
          source = 'audit'
        }
      }
    } else if (typeof store?.listAudit === 'function') {
      const row = store.listAudit(subjectId, 1000).find((item) => item.event === PROCESS_NOTICE_EVENT)
      if (row) {
        const payload = parseJson(row.payload_json, {})
        const versionOk = payload?.notice_version === undefined || payload.notice_version === PROCESS_NOTICE_VERSION
        if (versionOk) { seenAt = Number(row.created_at) || 0; source = 'audit' }
      }
    }
  } catch { seenAt = null }
  if (seenAt === null && typeof root === 'string' && root.length > 0) {
    const cached = readProcessSwitches({ root, env: {} })
    if (!cached.corrupt && cached.noticeSeenAt !== null) { seenAt = cached.noticeSeenAt; source = 'file' }
  }
  return { seen: seenAt !== null, seenAt, source }
}

/** Record the owner acknowledgement: audit event (authoritative) + file cache. */
export function markProcessesNoticeSeen(store, subjectId = 'default', { root = null, now = Date.now(), actor = 'owner' } = {}) {
  const current = readProcessesNoticeSeen(store, subjectId, { root: null })
  let seenAt = current.seenAt
  let recorded = false
  if (!current.seen) {
    if (!store || typeof store.recordAudit !== 'function') throw processError('PROCESS_INVALID', 'store.recordAudit is required')
    store.recordAudit(subjectId, PROCESS_NOTICE_EVENT, {
      notice_seen_at: now,
      notice_version: PROCESS_NOTICE_VERSION,
      actor,
    })
    seenAt = now
    recorded = true
  }
  if (typeof root === 'string' && root.length > 0) {
    writeProcessSwitches(root, { noticeSeenAt: seenAt }, { now, actor })
  }
  return { seen: true, seenAt, recorded, source: 'audit' }
}

/* -------------------------------------------------------------------------- */
/* Gates / small DB readers                                                    */
/* -------------------------------------------------------------------------- */

function readLifecycle(store, subjectId) {
  try {
    if (typeof store?.getLifecycle === 'function') return store.getLifecycle(subjectId) ?? null
    if (store?.db) return store.db.prepare('SELECT * FROM lifecycle_states WHERE subject_id = ?').get(subjectId) ?? null
  } catch { /* fall through */ }
  return null
}

function readProcessState(store, processName, subjectId) {
  try {
    return store.db.prepare('SELECT * FROM process_state WHERE process = ? AND subject_id = ?').get(processName, subjectId) ?? null
  } catch { return null }
}

function selectRun(store, runKey) {
  try { return store.db.prepare('SELECT * FROM process_runs WHERE run_key = ?').get(runKey) ?? null }
  catch { return null }
}

function countPendingQueue(store, processName, subjectId) {
  try {
    return Number(store.db.prepare("SELECT COUNT(*) AS n FROM process_queue WHERE process = ? AND subject_id = ? AND status IN ('pending', 'claimed')")
      .get(processName, subjectId).n) || 0
  } catch { return 0 }
}

function countRunsToday(store, processName, subjectId, now) {
  try {
    return Number(store.db.prepare('SELECT COUNT(*) AS n FROM process_runs WHERE process = ? AND subject_id = ? AND started_at >= ?')
      .get(processName, subjectId, localDayStart(now)).n) || 0
  } catch { return 0 }
}

function skippedResult(base, code, detail = null) {
  return {
    recorded: false,
    duplicate: false,
    skipped: code,
    status: null,
    process: base.process,
    trigger: base.trigger,
    runKey: base.runKey,
    runId: base.runId,
    inputCount: 0,
    outputCount: 0,
    error: detail,
    receipt: null,
  }
}

function skipCodeFor(reason) {
  const raw = String(reason ?? '').replace(/^skipped_/, '')
  return PROCESS_SKIPPED_CODES.includes(`skipped_${raw}`) ? `skipped_${raw}` : 'skipped_no_work'
}

function gateSkipped(base, gate) {
  return skippedResult(base, gate.skipped, gate.reason ?? null)
}

/**
 * Gate order: switch → notice → lifecycle(active) → paused → quota
 * (queue length, daily runs). The lease is checked by `runProcess` right
 * after this gate (the gate itself has no lease handle). Returns
 * `{allowed, reason, skipped, lifecycle, state, ...}`.
 */
export function processGate({ store, root = null, env = process.env, subjectId = 'default', process: processName, now = Date.now(), limits = null } = {}) {
  if (!PROCESS_NAMES.includes(processName)) throw processError('PROCESS_INVALID', `unknown process: ${processName}`)
  const L = { ...PROCESS_LIMITS, ...(limits ?? {}) }
  const switches = readProcessSwitches({ root, env })
  if (!switches.processes) return { allowed: false, reason: 'disabled', skipped: 'skipped_disabled' }
  // v2.1 formula: processes ∧ (perProcess[name] ?? true). perProcess can only
  // tighten: `processes=false` above already returned, and `perProcess:true`
  // can never re-open the master switch.
  if (isPlainObject(switches.perProcess) && switches.perProcess[processName] === false) {
    return { allowed: false, reason: 'process_disabled', skipped: 'skipped_disabled' }
  }
  // FR-60 §3.2 (U1): the habit process follows the master `processes` switch
  // and then its own second-layer switch. Every other process is unchanged.
  if (processName === 'habit' && !readHabitSwitch({ root, env }).enabled) {
    return { allowed: false, reason: 'habit_disabled', skipped: 'skipped_disabled' }
  }
  const notice = readProcessesNoticeSeen(store, subjectId, { root })
  if (!notice.seen) return { allowed: false, reason: 'notice_not_seen', skipped: 'skipped_notice' }
  const lifecycle = readLifecycle(store, subjectId)
  if (!lifecycle || lifecycle.state !== 'active') return { allowed: false, reason: 'lifecycle_not_active', skipped: 'skipped_lifecycle' }
  const state = readProcessState(store, processName, subjectId)
  if (state && Number(state.paused) === 1) return { allowed: false, reason: 'paused', skipped: 'skipped_paused' }
  const queueSize = countPendingQueue(store, processName, subjectId)
  if (queueSize > Number(L.maxQueue)) return { allowed: false, reason: 'queue_budget', skipped: 'skipped_budget', queueSize }
  const runsToday = countRunsToday(store, processName, subjectId, now)
  // Daily cap single source of truth: registry.budget.perDay (null → the
  // legacy PROCESS_LIMITS.perDay=6; habit = HABIT_LIMITS.perDay=2; sentiment
  // = 24). An explicit `limits.perDay` / `limits.sentimentPerDay` still
  // overrides for tests and callers.
  const entry = registryEntry(processName)
  let cap
  if (limits && Object.hasOwn(limits, 'perDay')) cap = Number(limits.perDay)
  else if (processName === 'sentiment' && limits && Object.hasOwn(limits, 'sentimentPerDay')) cap = Number(limits.sentimentPerDay)
  else if (entry && entry.budget.perDay !== null && entry.budget.perDay !== undefined) cap = Number(entry.budget.perDay)
  else cap = Number(L.perDay)
  if (runsToday >= cap) return { allowed: false, reason: 'daily_rate_limit', skipped: 'skipped_rate_limit', runsToday, cap }
  return { allowed: true, reason: 'ok', skipped: null, lifecycle, state, queueSize, runsToday, cap }
}

/* -------------------------------------------------------------------------- */
/* Receipt sanitising                                                          */
/* -------------------------------------------------------------------------- */

function sanitizeValue(value, depth = 0) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return truncate(value, 120)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= 6) return null
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1))
  if (isPlainObject(value)) {
    const out = {}
    let keys = 0
    for (const [key, item] of Object.entries(value)) {
      if (keys >= 40) break
      if (BANNED_RECEIPT_KEYS.has(key.toLowerCase())) continue
      out[key] = sanitizeValue(item, depth + 1)
      keys += 1
    }
    return out
  }
  return null
}

function stripReceiptIds(value, depth = 0) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= 8) return null
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => stripReceiptIds(item, depth + 1))
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (BANNED_RECEIPT_KEYS.has(key.toLowerCase()) || BANNED_ID_KEYS.has(key.toLowerCase())) continue
      out[key] = stripReceiptIds(item, depth + 1)
    }
    return out
  }
  return null
}

/** Receipt as it is stored in `process_runs.output_json`: text-free and id-free. */
export function sanitizeReceiptForStorage(receipt) {
  return stripReceiptIds(sanitizeValue(receipt ?? {}, 0), 0) ?? {}
}

/** Public, text-free view of a process_runs row. */
export function sanitizeProcessReceipt(row) {
  if (!row || typeof row !== 'object') return null
  return {
    runId: row.run_id ?? null,
    runKey: row.run_key ?? null,
    process: row.process ?? null,
    subjectId: row.subject_id ?? null,
    trigger: row.trigger ?? null,
    epoch: Number(row.epoch) || 0,
    status: row.status ?? null,
    windowStart: row.window_start ?? null,
    windowEnd: row.window_end ?? null,
    inputCount: Number(row.input_count) || 0,
    outputCount: Number(row.output_count) || 0,
    attempts: Number(row.attempts) || 0,
    leaseEpoch: Number(row.lease_epoch) || 0,
    error: row.error ?? null,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    gates: stripReceiptIds(sanitizeValue(parseJson(row.gates_json, {})) ?? {}, 0) ?? {},
    receipt: stripReceiptIds(sanitizeValue(parseJson(row.output_json, {})) ?? {}, 0) ?? {},
  }
}

/* -------------------------------------------------------------------------- */
/* Runner                                                                      */
/* -------------------------------------------------------------------------- */

function gatesJson(gate, claimed) {
  const payload = {
    queue: Number(gate?.queueSize) || 0,
    claimed: claimed.length,
    runs: Number(gate?.runsToday) || 0,
    paused: 0,
  }
  const text = JSON.stringify(payload)
  return text.length <= 120 ? text : '{"truncated":1}'
}

function inputJson(claimed) {
  return JSON.stringify({
    itemIds: claimed.map((row) => row.id).slice(0, 40),
    itemKeys: claimed.map((row) => row.item_key).slice(0, 40),
  })
}

function evidenceCount(op) {
  const refs = op?.evidence_refs ?? op?.evidenceRefs
  if (Array.isArray(refs)) return refs.length
  if (typeof refs === 'string') {
    const parsed = parseJson(refs, null)
    return Array.isArray(parsed) ? parsed.length : 0
  }
  return 0
}

/**
 * Claim pending-and-due queue rows with a conditional UPDATE; only
 * `changes === 1` counts (SQLite does not guarantee LIMIT on UPDATE, and a
 * concurrent claimer racing between the SELECT and the UPDATE must lose).
 * Exported so the concurrency contract is testable without a timing race.
 */
export function claimQueueRows(db, { processName, subjectId, now, limit }) {
  const candidates = db.prepare(`SELECT * FROM process_queue
    WHERE process = ? AND subject_id = ? AND status = 'pending' AND due_at <= ?
    ORDER BY due_at, id LIMIT ?`).all(processName, subjectId, now, Number(limit))
  const claimed = []
  for (const row of candidates) {
    const changes = db.prepare("UPDATE process_queue SET status = 'claimed', claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(now, now, row.id).changes
    if (Number(changes) === 1) claimed.push(row)
  }
  return claimed
}

function upsertRunRow(db, { rowId, runKey, processName, subjectId, trigger, epoch, status, windowStart, windowEnd, inputCount, inputJsonText, outputCount, outputJsonText, gatesJsonText, leaseEpoch, attempts, startedAt, finishedAt, error, existing }) {
  if (existing) {
    db.prepare(`UPDATE process_runs SET status = ?, epoch = ?, window_start = ?, window_end = ?, input_count = ?, input_json = ?,
      output_count = ?, output_json = ?, gates_json = ?, lease_epoch = ?, attempts = ?, started_at = ?, finished_at = ?, error = ?
      WHERE run_key = ?`).run(status, epoch, windowStart, windowEnd, inputCount, inputJsonText, outputCount, outputJsonText,
      gatesJsonText, leaseEpoch, attempts, startedAt, finishedAt, error, runKey)
    return
  }
  db.prepare(`INSERT INTO process_runs (id, run_key, process, subject_id, trigger, epoch, status, window_start, window_end,
    input_count, input_json, output_count, output_json, gates_json, lease_epoch, attempts, started_at, finished_at, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    rowId, runKey, processName, subjectId, trigger, epoch, status, windowStart, windowEnd,
    inputCount, inputJsonText, outputCount, outputJsonText, gatesJsonText, leaseEpoch, attempts,
    startedAt, finishedAt, error)
}

function upsertState(db, { processName, subjectId, cursorJson, lastRunAt, lastStatus, consecutiveFailures, paused, pausedReason, now }) {
  db.prepare(`INSERT INTO process_state (process, subject_id, cursor_json, last_run_at, last_status, consecutive_failures, paused, paused_reason, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(process, subject_id) DO UPDATE SET
      cursor_json = excluded.cursor_json, last_run_at = excluded.last_run_at, last_status = excluded.last_status,
      consecutive_failures = excluded.consecutive_failures, paused = excluded.paused, paused_reason = excluded.paused_reason,
      updated_at = excluded.updated_at`).run(
    processName, subjectId, cursorJson, lastRunAt, lastStatus, consecutiveFailures, paused, pausedReason, now)
}

function validOps(plan, handler, L) {
  const errors = []
  if (!Array.isArray(plan?.ops)) {
    errors.push('ops must be an array')
    return { errors }
  }
  const ops = plan.ops
  if (ops.length > Number(L.maxOps)) errors.push(`too many ops: ${ops.length} > ${L.maxOps}`)
  const allowed = Array.isArray(handler.ops) ? handler.ops : []
  if (allowed.length === 0) errors.push('handler.ops must be a non-empty array')
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index]
    if (!isPlainObject(op) || typeof op.op !== 'string' || op.op.length === 0) {
      errors.push(`op[${index}] is missing an op name`)
      continue
    }
    if (!allowed.includes(op.op)) errors.push(`op[${index}] ${op.op} is not allowed`)
    if (evidenceCount(op) === 0) errors.push(`op[${index}] is missing evidence_refs`)
  }
  const inputCount = plan.inputCount === undefined || plan.inputCount === null ? null : Number(plan.inputCount)
  if (inputCount !== null && (!Number.isFinite(inputCount) || inputCount < 0 || inputCount > Number(L.maxInput))) {
    errors.push(`inputCount ${plan.inputCount} exceeds ${L.maxInput}`)
  }
  return { errors, ops }
}

/**
 * Run one bounded process tick. Synchronous by design: everything happens in
 * `lease.commit('process:' + runKey, fn)`, so a stale lease/epoch rejects the
 * whole run with zero rows written. Gate, lease and business errors are
 * returned as `skipped_*` / `status:'failed'`, never thrown (only invalid
 * parameters throw `PROCESS_INVALID`).
 */
export function runProcess({
  store, root = null, env = process.env, clock = () => Date.now(), subjectId = 'default',
  process: processName, trigger = 'timer', bucket = null, handler, lease, lifecycle = null, limits = null,
  monotonic = defaultMonotonic,
} = {}) {
  if (!store || !store.db || typeof store.db.prepare !== 'function') throw processError('PROCESS_INVALID', 'store with db is required')
  if (!PROCESS_NAMES.includes(processName)) throw processError('PROCESS_INVALID', `unknown process: ${processName}`)
  if (typeof subjectId !== 'string' || subjectId.length === 0) throw processError('PROCESS_INVALID', 'subjectId is required')
  if (!PROCESS_TRIGGERS.includes(trigger)) throw processError('PROCESS_INVALID', `unknown trigger: ${trigger}`)
  if (!handler || typeof handler.plan !== 'function' || typeof handler.apply !== 'function') {
    throw processError('PROCESS_INVALID', 'handler with plan()/apply() is required')
  }
  const L = { ...PROCESS_LIMITS, ...(limits ?? {}) }
  const now = typeof clock === 'function' ? clock() : Number(clock)
  // One real elapsed measurement per run attempt. `now` is the logical clock
  // (run key / quota / window); the duration alone is monotonic so the two
  // timestamps can no longer collapse into the same instant.
  const elapsedBase = readMonotonic(monotonic)
  const elapsedMs = () => {
    const end = readMonotonic(monotonic)
    if (elapsedBase === null || end === null) return 0
    return Math.max(0, Math.round(end - elapsedBase))
  }
  const localDay = localDayOf(now)
  const resolvedBucket = bucket ?? defaultBucket(trigger, now, L.bucketMs)
  const runKey = runKeyFor({ process: processName, subjectId, localDay, trigger, bucket: resolvedBucket })
  const runId = `process_run:${runKey}`
  const base = { process: processName, trigger, runKey, runId }

  // Gate: switch → notice → active → paused → quota. The raw `limits` object
  // is passed so an explicit perDay override stays distinguishable from the
  // merged defaults (the daily cap itself comes from the registry).
  const gate = processGate({ store, root, env, subjectId, process: processName, now, limits })
  if (!gate.allowed) return gateSkipped(base, gate)

  // Lease fast check (the real fencing happens inside lease.commit).
  if (!lease || typeof lease.commit !== 'function') return skippedResult(base, 'skipped_lease', 'lease_required')
  if (lease.held === false) return skippedResult(base, 'skipped_lease', 'lease_not_held')
  if (typeof lease.assertHeld === 'function') {
    try { lease.assertHeld() } catch (error) {
      const code = String(error?.code ?? '')
      if (['OLD_EPOCH', 'EPOCH_MISMATCH'].includes(code)) return skippedResult(base, 'skipped_epoch', code)
      return skippedResult(base, 'skipped_lease', errorCode(error))
    }
  }

  // run_key precheck: succeeded → duplicate (plan never called); failed with
  // attempts left → retry the same row; exhausted → duplicate of the failure.
  const preexisting = selectRun(store, runKey)
  if (preexisting) {
    if (preexisting.status === 'succeeded') return duplicateResult(preexisting, base)
    if (preexisting.status !== 'failed' && preexisting.status !== 'paused') return duplicateResult(preexisting, base)
    if (Number(preexisting.attempts) >= Number(L.runMaxAttempts)) return duplicateResult(preexisting, base)
  }

  const lifecycleSnapshot = gate.lifecycle ?? lifecycle ?? null

  let committed
  try {
    committed = lease.commit(`process:${runKey}`, () => {
      const db = store.db
      // 1) Re-read lifecycle inside the transaction: a state change or epoch
      // bump since the gate rolls the whole batch back (0 rows).
      const live = readLifecycle(store, subjectId)
      const currentLifecycle = live ?? lifecycleSnapshot
      if (!currentLifecycle || currentLifecycle.state !== 'active') throw processError('PROCESS_EPOCH_CHANGED', 'lifecycle is no longer active')
      if (lifecycleSnapshot && Number(lifecycleSnapshot.epoch) !== Number(currentLifecycle.epoch)) {
        throw processError('PROCESS_EPOCH_CHANGED', 'lifecycle epoch changed')
      }
      const state = readProcessState(store, processName, subjectId)
      if (state && Number(state.paused) === 1) throw processError('PROCESS_PAUSED', 'process is paused')

      const epoch = Number(currentLifecycle.epoch) || 1
      const leaseEpoch = Number(lease.epoch ?? 0) || 0
      const existing = selectRun(store, runKey)
      const attemptNumber = existing ? Number(existing.attempts) + 1 : 1
      const startedAt = existing?.started_at ?? now

      // 2) Claim pending-and-due rows with a conditional UPDATE; only
      // changes === 1 counts (SQLite does not guarantee LIMIT on UPDATE).
      const claimed = claimQueueRows(db, { processName, subjectId, now, limit: L.maxInput })

      const failRun = (error, extraInputCount = null) => {
        const errCode = errorCode(error)
        for (const row of claimed) {
          const attempts = Number(row.attempts) + 1
          const status = attempts > Number(L.queueMaxAttempts) ? 'failed' : 'pending'
          db.prepare('UPDATE process_queue SET attempts = ?, status = ?, claimed_at = NULL, updated_at = ? WHERE id = ?')
            .run(attempts, status, now, row.id)
        }
        const priorFailures = Number(state?.consecutive_failures) || 0
        const consecutiveFailures = priorFailures + 1
        const becomesPaused = consecutiveFailures >= Number(L.pauseAfterFailures)
        const paused = (state && Number(state.paused) === 1) || becomesPaused ? 1 : 0
        const pausedReason = becomesPaused ? 'consecutive_failures' : (state?.paused_reason ?? null)
        const cursorText = typeof state?.cursor_json === 'string' && state.cursor_json.length > 0 ? state.cursor_json : '{}'
        upsertState(db, {
          processName, subjectId, cursorJson: cursorText, lastRunAt: now, lastStatus: 'failed',
          consecutiveFailures, paused, pausedReason, now,
        })
        const inputCount = extraInputCount ?? claimed.length
        const firstCreated = claimed.reduce((min, row) => Math.min(min, Number(row.created_at) || now), now)
        upsertRunRow(db, {
          rowId: `process_run:${runKey}`,
          runKey, processName, subjectId, trigger, epoch, status: 'failed',
          windowStart: existing?.window_start ?? firstCreated, windowEnd: now,
          inputCount, inputJsonText: inputJson(claimed), outputCount: 0, outputJsonText: '{}',
          gatesJsonText: gatesJson(gate, claimed), leaseEpoch, attempts: attemptNumber,
          startedAt, finishedAt: now + elapsedMs(), error: errCode, existing,
        })
        try {
          store.recordAudit?.(subjectId, 'process_failed', {
            runKey, process: processName, status: 'failed', inputCount, outputCount: 0, error: errCode, attempts: attemptNumber,
          })
        } catch { /* audit must not undo the failure receipt */ }
        const row = selectRun(store, runKey)
        return {
          ...base, recorded: true, duplicate: false, skipped: null, status: 'failed',
          inputCount, outputCount: 0, error: errCode, paused: paused === 1,
          receipt: sanitizeProcessReceipt(row),
        }
      }

      // 3) plan() → { ops, cursorAfter, receipt, inputCount, doneItems, skip }.
      let plan
      try {
        plan = handler.plan({
          store, subjectId, process: processName, now, trigger, runKey, root, env, limits: L,
          items: claimed.map((row) => ({ ...row, payload: parseJson(row.payload_json, {}) })),
          cursor: parseJson(state?.cursor_json, {}),
          state: state ?? null,
        })
      } catch (error) {
        if (error instanceof ProcessSkip || error?.code === 'PROCESS_SKIP') throw error
        return failRun(error)
      }
      if (plan && plan.skip !== undefined && plan.skip !== null && plan.skip !== false && String(plan.skip).length > 0) {
        throw new ProcessSkip(plan.skip)
      }
      if (!plan || typeof plan !== 'object') return failRun(processError('PROCESS_INVALID_PLAN', 'plan() returned no object'))
      const validation = validOps(plan, handler, L)
      if (validation.errors.length > 0) {
        return failRun(processError('PROCESS_INVALID_OPS', validation.errors.join('; ')), claimed.length)
      }
      const ops = validation.ops
      const inputCount = plan.inputCount === undefined || plan.inputCount === null ? claimed.length : Number(plan.inputCount)

      // 4) apply inside SAVEPOINT proc_ops; an exception rolls the ops back
      // and finalises the failure receipt in the same transaction.
      db.exec('SAVEPOINT proc_ops')
      try {
        for (const op of ops) handler.apply({ store, subjectId, op, now, process: processName, runKey, limits: L })
        db.exec('RELEASE proc_ops')
      } catch (error) {
        try { db.exec('ROLLBACK TO proc_ops'); db.exec('RELEASE proc_ops') } catch { /* savepoint already gone */ }
        return failRun(error)
      }

      // 5) Success: queue done, receipt, state/cursor, audit.
      const doneRefs = Array.isArray(plan.doneItems) ? plan.doneItems : null
      for (const row of claimed) {
        const isDone = doneRefs === null
          ? true
          : doneRefs.some((ref) => ref === row.id || ref === row.item_key || (isPlainObject(ref) && (ref.id === row.id || ref.itemKey === row.item_key || ref.item_key === row.item_key)))
        if (isDone) db.prepare("UPDATE process_queue SET status = 'done', updated_at = ? WHERE id = ?").run(now, row.id)
        else db.prepare("UPDATE process_queue SET status = 'pending', claimed_at = NULL, updated_at = ? WHERE id = ?").run(now, row.id)
      }
      const priorCursor = typeof state?.cursor_json === 'string' && state.cursor_json.length > 0 ? state.cursor_json : '{}'
      const nextCursor = plan.cursorAfter === undefined || plan.cursorAfter === null
        ? priorCursor
        : (typeof plan.cursorAfter === 'string' ? plan.cursorAfter : JSON.stringify(plan.cursorAfter))
      upsertState(db, {
        processName, subjectId, cursorJson: nextCursor, lastRunAt: now, lastStatus: 'succeeded',
        consecutiveFailures: 0, paused: 0, pausedReason: null, now,
      })
      // FR-61.4: version / params hash in the receipt + one first-run audit
      // row when the (process, subject) has no previous successful receipt
      // carrying the same version AND params hash. Dedupe compares the
      // previous success receipt; no new table, no new column.
      const registry = registryEntry(processName)
      const processVersion = registry?.version ?? null
      const processParamsHash = registry ? registryParamsHash(registry) : null
      let prevVersion = null
      let prevParamsHash = null
      try {
        const prevRow = db.prepare(`SELECT output_json FROM process_runs
          WHERE process = ? AND subject_id = ? AND status = 'succeeded' AND run_key <> ?
          ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(processName, subjectId, runKey)
        const prevReceipt = parseJson(prevRow?.output_json, {})
        if (typeof prevReceipt?.processVersion === 'string') prevVersion = prevReceipt.processVersion
        if (typeof prevReceipt?.processParamsHash === 'string') prevParamsHash = prevReceipt.processParamsHash
      } catch { prevVersion = null; prevParamsHash = null }
      let outputJsonText = '{}'
      try {
        outputJsonText = JSON.stringify(sanitizeReceiptForStorage({
          ...(plan.receipt ?? {}),
          processVersion,
          processParamsHash,
        }))
      } catch { outputJsonText = '{}' }
      if (outputJsonText === undefined || outputJsonText === null || outputJsonText.length === 0) outputJsonText = '{}'
      const firstCreated = claimed.reduce((min, row) => Math.min(min, Number(row.created_at) || now), now)
      upsertRunRow(db, {
        rowId: `process_run:${runKey}`,
        runKey, processName, subjectId, trigger, epoch, status: 'succeeded',
        windowStart: existing?.window_start ?? firstCreated, windowEnd: now,
        inputCount, inputJsonText: inputJson(claimed), outputCount: ops.length, outputJsonText,
        gatesJsonText: gatesJson(gate, claimed), leaseEpoch, attempts: attemptNumber,
        startedAt, finishedAt: now + elapsedMs(), error: null, existing,
      })
      try {
        store.recordAudit?.(subjectId, 'process_run', {
          runKey, process: processName, status: 'succeeded', inputCount, outputCount: ops.length, attempts: attemptNumber,
        })
      } catch { /* audit must not undo a committed receipt */ }
      if (prevVersion === null || prevParamsHash === null || prevVersion !== processVersion || prevParamsHash !== processParamsHash) {
        try {
          store.recordAudit?.(subjectId, 'process_version_first_run', {
            process: processName, version: processVersion, paramsHash: processParamsHash,
            fromVersion: prevVersion, fromParamsHash: prevParamsHash,
          })
        } catch { /* audit must not undo a committed receipt */ }
      }
      const row = selectRun(store, runKey)
      return {
        ...base, recorded: true, duplicate: false, skipped: null, status: 'succeeded',
        inputCount, outputCount: ops.length, error: null, paused: false, receipt: sanitizeProcessReceipt(row),
      }
    })
  } catch (error) {
    // Gate/lease/business errors never throw out of runProcess.
    if (error instanceof ProcessSkip || error?.code === 'PROCESS_SKIP') return skippedResult(base, skipCodeFor(error.reason), 'skip')
    const code = String(error?.code ?? '')
    if (code === 'PROCESS_EPOCH_CHANGED') return skippedResult(base, 'skipped_epoch', code)
    if (code === 'PROCESS_PAUSED') return skippedResult(base, 'skipped_paused', code)
    if (['OLD_EPOCH', 'EPOCH_MISMATCH'].includes(code)) return skippedResult(base, 'skipped_epoch', code)
    if (['NOT_HELD', 'LEASE_LOST', 'LEASE_EXPIRED', 'LEASE_HELD', 'BUSY', 'CLOSED'].includes(code)) {
      return skippedResult(base, 'skipped_lease', code)
    }
    return {
      ...base, recorded: false, duplicate: false, skipped: null, status: 'failed',
      inputCount: 0, outputCount: 0, error: errorCode(error), receipt: null,
    }
  }
  const result = committed?.result ?? null
  if (result && typeof result === 'object') {
    return { ...result, duplicate: Boolean(result.duplicate) || Boolean(committed?.duplicate) }
  }
  return {
    ...base, recorded: false, duplicate: Boolean(committed?.duplicate), skipped: null, status: 'failed',
    inputCount: 0, outputCount: 0, error: 'PROCESS_COMMIT_EMPTY', receipt: null,
  }
}

function duplicateResult(row, base) {
  return {
    recorded: false,
    duplicate: true,
    skipped: null,
    status: row.status ?? null,
    process: row.process ?? base.process,
    trigger: row.trigger ?? base.trigger,
    runKey: row.run_key ?? base.runKey,
    runId: row.id ?? base.runId,
    inputCount: Number(row.input_count) || 0,
    outputCount: Number(row.output_count) || 0,
    error: row.error ?? null,
    receipt: sanitizeProcessReceipt(row),
  }
}

/* -------------------------------------------------------------------------- */
/* Tick: serial five-process scheduler                                         */
/* -------------------------------------------------------------------------- */

/**
 * Fixed-order serial tick (`sentiment → relationship → metacognition →
 * narrative → habit`) with a busy mutex. `runLeased(label, fn, {waitMs})`
 * supplies a held WriterLease (capture's cross-process lease helper); a busy
 * lease degrades that process to `skipped_lease` and never throws.
 */
export function createProcessTick({
  store, root = null, env = process.env, clock = () => Date.now(), subjectId = 'default',
  handlers = {}, runLeased, log = () => {}, limits = null,
} = {}) {
  let busy = false
  const rawLimits = limits
  const L = { ...PROCESS_LIMITS, ...(rawLimits ?? {}) }
  const handlerFor = (name) => {
    if (Array.isArray(handlers)) return handlers.find((item) => item?.name === name) ?? null
    return handlers?.[name] ?? (handlers?.name === name ? handlers : null)
  }
  return async function processTick({ trigger = 'timer', bucket = null, turnId = null } = {}) {
    if (busy) return { ran: false, busy: true, reason: 'busy', trigger, bucket: null, results: [] }
    busy = true
    try {
      const now = typeof clock === 'function' ? clock() : Number(clock)
      const resolvedBucket = bucket ?? (trigger === 'turn'
        ? (turnId ?? `turn:${now}`)
        : (trigger === 'timer' || trigger === 'startup' ? Math.floor(now / Number(L.bucketMs)) : now))
      if (typeof runLeased !== 'function') {
        return { ran: false, busy: false, reason: 'unavailable', trigger, bucket: resolvedBucket, results: [] }
      }
      const results = []
      for (const processName of SCHEDULABLE_PROCESS_NAMES) {
        let leased
        const perRunNow = () => (typeof clock === 'function' ? clock() : Number(clock))
        try {
          const handler = handlerFor(processName)
          if (!handler) { results.push({ process: processName, recorded: false, skipped: 'skipped_no_work', reason: 'no_handler' }); continue }
          leased = await runLeased(`capture.process.${processName}`, (lease) => runProcess({
            store, root, env, clock: perRunNow, subjectId, process: processName, trigger,
            bucket: resolvedBucket, handler, lease, limits: rawLimits,
          }), { waitMs: Number(L.leaseWaitMs) })
        } catch (error) {
          // Failure isolation: one process throwing never stops the others;
          // the error is logged and a failed result is reported for this
          // process, then the loop moves on to the next registry entry.
          log('process/tick-error', { process: processName, code: errorCode(error) })
          results.push({
            process: processName, recorded: false, duplicate: false,
            skipped: null, status: 'failed', error: errorCode(error),
          })
          continue
        }
        if (leased && leased.ok === false) {
          results.push({
            process: processName, recorded: false, duplicate: false,
            skipped: 'skipped_lease', reason: leased.reason ?? 'lease_unavailable', code: leased.code ?? null,
          })
        } else {
          const value = leased && typeof leased === 'object' && Object.hasOwn(leased, 'ok') ? leased.value : leased
          results.push(value ?? { process: processName, recorded: false, skipped: 'skipped_no_work', reason: 'empty' })
        }
      }
      return { ran: results.some((item) => item && item.recorded === true), busy: false, reason: null, trigger, bucket: resolvedBucket, results }
    } finally {
      busy = false
    }
  }
}
