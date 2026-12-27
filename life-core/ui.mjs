/**
 * Local maintenance UI for life-core.
 *
 * FR-02: every mutating endpoint is routed through the WriteGate so that UI
 * writes share the in-process serial queue with capture / wake / CLI writes,
 * are bound to the subject + lifecycle epoch, honour the lifecycle write
 * authority, and record the before/after version and diff in the write journal.
 *
 * Per-request write context (JSON body, all optional unless noted):
 *   subjectId      target subject (default: 'default')
 *   epoch          expected lifecycle epoch; a stale epoch is rejected
 *   writeAuthority lifecycle write token; when present it must still be valid
 *   idempotencyKey replay-safe key; scoped to the endpoint operation
 * Header fallbacks: `x-write-authority`, `idempotency-key`.
 *
 * A rejected write answers with `{ ok: false, error, code, details, writeGate }`
 * and an HTTP status derived from the gate code (400/403/409).
 *
 * Security model (P0 local-UI hardening):
 *   - No wildcard CORS. Browser Origins are accepted only when they are
 *     same-origin, a loopback sibling (any other port on this machine, which is
 *     how the DSH Web panel at http://127.0.0.1:<port> reaches this server),
 *     or on an explicitly configured allow-list
 *     (`allowedOrigins` / `LIFE_UI_ALLOWED_ORIGINS`, comma separated).
 *     `Host` must be a loopback name unless the Origin is explicitly allowed
 *     (DNS-rebinding guard). `Sec-Fetch-Site: cross-site` is always refused.
 *   - Every API call (reads, exports, writes, delete, restore) requires a local
 *     capability token: `x-life-ui-token: <token>` (or
 *     `Authorization: Bearer <token>`). The token comes from `--token`, then
 *     `LIFE_UI_TOKEN`, otherwise a random per-process secret is generated. A
 *     missing token is rejected (401); a server never runs tokenless (explicit
 *     tokens shorter than 16 characters are refused at startup).
 *   - The maintenance page served at `/` for the local origin embeds the token
 *     so opening the printed URL keeps every button working; the page is not
 *     served to a foreign Origin and sends CSP / frame-deny headers. The DSH
 *     client plugin cannot read a per-process secret from the host, so pairing
 *     is local and explicit: the owner copies the token from this page (or the
 *     startup log) into the DSH panel once; the panel stores it in its
 *     browser storage and sends `x-life-ui-token` on every call. There is no
 *     tokenless mode and no endpoint that hands the token to a non-local
 *     Origin.
 *   - Writes additionally require `content-type: application/json` (a token in
 *     a custom header plus JSON-only bodies blocks simple cross-site form
 *     posts / CSRF) and keep the FR-02 WriteGate.
 *   - Delete goes through `delete-inventory` (FR-10 receipt, tombstone-first)
 *     and restore goes through `restore-package` (FR-11 ledger/HWM/authority).
 *     The legacy `maintenance.deleteLocalData` / `maintenance.restoreBackup`
 *     routes are gone: `/api/delete` and `/api/restore` answer 410.
 *   - Owner authorizations / subject expressions are C-07/C-08 governance
 *     records. This server always attaches a dedicated GovernanceLedger
 *     (`governanceDbPath` option, else `governance.db` next to life.db, else an
 *     in-memory ledger for an in-memory store) and refuses to start if the
 *     ledger is unhealthy, so it can never silently fall back to the legacy
 *     `owner_authorizations` / `subject_expressions` tables in life.db.
 *   - FR-02 / task-57 cross-process single-writer: every mutating endpoint
 *     (WriteGate writes, backup/package, delete-inventory, restore-package)
 *     acquires a DB-backed WriterLease (`writer_lease` row in the target
 *     life.db; restores of a non-existent target use a sibling
 *     `<target>.writer-lease.db` sidecar that is removed afterwards). The
 *     mutation runs inside `lease.commit()`, which validates lease id, epoch
 *     and expiry inside the same SQLite transaction as the write. A stale or
 *     expired writer gets a namespaced `WRITER_LEASE_*` error (HTTP 409/503)
 *     and nothing is written; the lease is released after every operation and
 *     on failure. Reads (`GET /api/*`) and exports never take the lease.
 */
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { LifeStore } from './index.mjs'
import { verifyBackup } from './maintenance.mjs'
import { HwmAnchorStore, createLifePackage } from './backup-hwm.mjs'
import { DeleteInventoryError, deleteWithInventory, readLifecycleSnapshot, readLedgerEntries } from './delete-inventory.mjs'
import { RestorePackageError, restoreLifePackage } from './restore-package.mjs'
import { WriteGate, WriteGateError, WRITE_GATE_CODES, queueKeyFor } from './write-gate.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { assertStartupGovernanceIntegrity } from './governance-legacy.mjs'
import { WriterLease, WriterLeaseError, WRITER_LEASE_CODES } from './writer-lease.mjs'
import { runStartupGuard } from './startup-guard.mjs'
import {
  resolveSleepPolicy, readSleepNoticeSeen, markSleepNoticeSeen, readSleepState,
  shouldRunSleep, runSleepSweep, rollbackSleepRun, SleepRollbackError, sanitizeSleepReceipt,
} from './sleep.mjs'
import { ModelBudget, localEmbedRowsRemaining } from './budget.mjs'
import { listEntries, entryChange, promoteCandidateToEntry } from './memory-entries.mjs'
import { computeObservability, readUiSettings, writeUiSettings, publicSettings } from './observability.mjs'
import { t as translate, resolveLocale, LOCALES } from './i18n.mjs'
import { CURRENT_SCHEMA_VERSION } from './migrations.mjs'
import {
  IMPORT_PREVIEW_TTL_MS, createImportPreview, readImportPreview, consumeImportPreview,
  verifyPreviewFreshness, hashImportData, isValidSha256, activeGuardSnapshot,
} from './import-preview.mjs'
import { buildTurnTail, turnTailDetail, redactRecallTrace } from './turn-tail.mjs'
import { EmbeddingClient, backfillEmbeddings, resolveEmbedConfig } from './embeddings.mjs'
import { EgressCoverageGate } from './egress-coverage.mjs'
import {
  purgeInferences, deleteRelationship, deleteEvidence, deleteAffect,
  inferenceStatus, latestPurgeAt, affectHandle,
} from './process-privacy.mjs'
import {
  listRelationshipCards, rebuildRelationshipSummary, clearRelationshipReview, resolveRelationshipHandle,
} from './relationship-service.mjs'
import {
  writeProcessSwitches, readProcessesNoticeSeen, markProcessesNoticeSeen, readProcessSwitches,
} from './process-runner.mjs'
import {
  CONTEXT_VERSION, SCORING_CONTEXT_V1, TIME_BANDS, TIME_BAND_LABELS, STATE_LABELS,
  readAutotagNoticeSeen, markAutotagNoticeSeen, writeAutotagState, resolveContextEnabled,
} from './context.mjs'
import { GUARD_POLICIES } from './recall-guard.mjs'
import { DocumentError, resolveDocsEnabled } from './documents.mjs'
import {
  resolveGraphExtractionEnabled, readGraphExtractionDisclosure, markGraphExtractionDisclosureSeen,
  runGraphExtraction, graphExtractionDisclosureText, GRAPH_EXTRACTION_LIMITS, GRAPH_EXTRACTION_DATA_SCOPE,
  writeGraphExtractionState,
} from './graph-extraction.mjs'

const DEFAULT_SUBJECT = 'default'
const UI_WRITABLE_STATES = Object.freeze(['active'])
// Lifecycle transitions and the owner authorizations that enable them are
// governance actions: they must work from every lifecycle state (e.g. granting
// an authorization while paused/retired to transition back to active), so the
// gate enforces subject/epoch/authority but not the active-only write state.
const UI_GOVERNANCE_STATES = Object.freeze(['seed', 'active', 'paused', 'archived', 'retired', 'deleted'])
const CANDIDATE_STATUSES = Object.freeze(['promoted', 'rejected', 'candidate', 'decayed'])

const ERROR_HTTP_STATUS = Object.freeze({
  [WRITE_GATE_CODES.INVALID_REQUEST]: 400,
  [WRITE_GATE_CODES.SUBJECT_MISMATCH]: 400,
  [WRITE_GATE_CODES.LIFECYCLE_MISSING]: 409,
  [WRITE_GATE_CODES.LIFECYCLE_NOT_WRITABLE]: 409,
  [WRITE_GATE_CODES.OLD_EPOCH]: 409,
  [WRITE_GATE_CODES.EPOCH_MISMATCH]: 409,
  [WRITE_GATE_CODES.WRITE_AUTHORITY_INVALID]: 403,
  [WRITE_GATE_CODES.MUTATION_FAILED]: 400,
  // v1.0 batch 5 (FR-49; C-25): import preview binding.
  PREVIEW_STALE: 409,
  PREVIEW_HASH_MISMATCH: 409,
  PREVIEW_NOT_FOUND: 404,
  PREVIEW_EXPIRED: 409,
  PREVIEW_CONSUMED: 409,
  IMPORT_AUTHORIZATION_REQUIRED: 403,
  IMPORT_SCHEMA_TOO_NEW: 409,
  EXPORT_AUTHORIZATION_INVALID: 403,
})

// FR-02 / task-57 cross-process single-writer guard. Every mutating request
// runs under a DB-backed WriterLease (lease row + writer_commits in life.db).
// The lease/epoch/expiry check happens inside lease.commit() in the same
// SQLite transaction as the mutation, so a stale/expired writer cannot land a
// write after another process took over. The public codes are namespaced so a
// lease rejection can never be confused with WriteGate's lifecycle-epoch
// OLD_EPOCH for a stale UI request.
const WRITER_LEASE_HTTP_STATUS = Object.freeze({
  [WRITER_LEASE_CODES.LEASE_HELD]: 409,
  [WRITER_LEASE_CODES.BUSY]: 503,
  [WRITER_LEASE_CODES.OLD_EPOCH]: 409,
  [WRITER_LEASE_CODES.EPOCH_MISMATCH]: 409,
  [WRITER_LEASE_CODES.LEASE_EXPIRED]: 409,
  [WRITER_LEASE_CODES.LEASE_LOST]: 409,
  [WRITER_LEASE_CODES.NOT_HELD]: 500,
  [WRITER_LEASE_CODES.CLOSED]: 503,
})
const WRITER_LEASE_PUBLIC_CODES = Object.freeze({
  [WRITER_LEASE_CODES.LEASE_HELD]: 'WRITER_LEASE_BUSY',
  [WRITER_LEASE_CODES.BUSY]: 'WRITER_LEASE_BUSY',
  [WRITER_LEASE_CODES.OLD_EPOCH]: 'WRITER_LEASE_OLD_EPOCH',
  [WRITER_LEASE_CODES.EPOCH_MISMATCH]: 'WRITER_LEASE_EPOCH_MISMATCH',
  [WRITER_LEASE_CODES.LEASE_EXPIRED]: 'WRITER_LEASE_EXPIRED',
  [WRITER_LEASE_CODES.LEASE_LOST]: 'WRITER_LEASE_LOST',
  [WRITER_LEASE_CODES.NOT_HELD]: 'WRITER_LEASE_NOT_HELD',
  [WRITER_LEASE_CODES.CLOSED]: 'WRITER_LEASE_CLOSED',
})

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

const badRequest = (message, details = {}) => new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, message, details)

/** Non-gate HTTP error (auth / origin / maintenance endpoints) with a stable code. */
class UiHttpError extends Error {
  constructor(status, code, message, details = null, hint = null) {
    super(message)
    this.name = 'UiHttpError'
    this.status = status
    this.code = code
    this.details = details
    this.hint = hint
  }
}

const uiError = (status, code, message, details = null, hint = null) => new UiHttpError(status, code, message, details, hint)

/**
 * NFR-10 readable failure copy: every refusal carries a `hint` with the next
 * actionable step (what to fill in, who grants what, or that nothing changed).
 * Technical detail stays in `details`, never in the hint.
 */
const AUTHORIZATION_HINT = Object.freeze({
  delete: '请由 owner 重新签发一条 action="deleted"、绑定当前 sessionRef 与 epoch 的授权（scope 覆盖 {"action":"deleted"}），再填写 authorizationRef/sessionRef/epoch 重试；已保存数据未被改动。',
  restore: '请由 owner 重新签发一条 action="restore"（或 "active"）且与本次 sessionRef/epoch 一致的授权，再重试；现有数据未被改动。',
})

function deleteAuthorizationHint(code) {
  if (code === 'DELETE_AUTHORIZATION_NOT_FOUND' || code === 'DELETE_AUTHORIZATION_INVALID') {
    return '未找到有效的删除授权：' + AUTHORIZATION_HINT.delete
  }
  if (code === 'DELETE_AUTHORIZATION_REVOKED' || code === 'DELETE_AUTHORIZATION_EXPIRED') {
    return '该删除授权已撤销或过期：' + AUTHORIZATION_HINT.delete
  }
  if (code === 'DELETE_AUTHORIZATION_SESSION_MISMATCH' || code === 'DELETE_AUTHORIZATION_EPOCH_MISMATCH'
    || code === 'DELETE_AUTHORIZATION_TARGETS_MISMATCH' || code === 'DELETE_AUTHORIZATION_IDEMPOTENCY_MISMATCH') {
    return '授权与本次请求绑定不一致：请让 sessionRef、epoch（以及 targets、idempotencyKey）与授权一致后重试，或重新签发授权；已保存数据未被改动。'
  }
  return AUTHORIZATION_HINT.delete
}

function restoreAuthorizationHint(code) {
  if (code === 'RESTORE_ANCHOR_UNTRUSTED') {
    return '当前高水位锚点属于非可信来源（如 guarantee=file）：请由 owner 人工离线核对锚点后勾选 ackManualAnchorAudit 再试，或改用可信锚点（hardware-monotonic / tpm-nv / os-secure-store）；目标库未被写入。'
  }
  if (typeof code === 'string' && code.includes('AUTHORIZATION')) return AUTHORIZATION_HINT.restore
  if (code === 'RESTORE_TARGET_EXISTS') return '目标 db 路径已存在：请换一个尚不存在的目标路径后重试；现有数据未被改动。'
  if (code === 'HWM_MISSING') return '未找到高水位锚点：请确认 hwm 指向当前账本导出的锚点文件后再恢复；现有数据未被改动。'
  if (typeof code === 'string' && (code.includes('HWM') || code.includes('ANCHOR'))) {
    return '高水位锚点不可用或不一致：请用当前账本重新导出锚点后再恢复；现有数据未被改动。'
  }
  if (typeof code === 'string' && (code.includes('INTEGRITY') || code.includes('MANIFEST'))) {
    return 'LifePackage 完整性或清单校验未通过：请确认备份包未被改动、路径与密钥正确，或改用更早的备份包；现有数据未被改动。'
  }
  return '请根据错误码检查输入后重试；现有数据未被改动。'
}

/** Translate a WriterLease rejection into a stable HTTP error (never a 500 leak). */
function writerLeaseHttpError(error, label = null) {
  const leaseCode = error instanceof WriterLeaseError ? error.code : (error?.code ?? null)
  const status = WRITER_LEASE_HTTP_STATUS[leaseCode] ?? 500
  const code = WRITER_LEASE_PUBLIC_CODES[leaseCode] ?? 'WRITER_LEASE_FAILED'
  return new UiHttpError(status, code, `writer lease rejected ${label ?? 'write'}: ${error?.message ?? error}`, {
    leaseCode,
    ...(error?.details && typeof error.details === 'object' ? error.details : {}),
  })
}

const DOCUMENT_HTTP_STATUS = Object.freeze({
  DOCUMENT_INVALID: 400,
  DOCUMENT_NOT_FOUND: 404,
  DOCUMENT_VERSION_CONFLICT: 409,
  DOCUMENT_ARCHIVED: 409,
  DOCUMENT_PROPOSAL_NOT_FOUND: 404,
  DOCUMENT_PROPOSAL_NOT_PENDING: 409,
  DOCUMENT_PROPOSAL_FORBIDDEN: 403,
  DOCUMENT_PROPOSAL_LIMIT: 409,
  DOCUMENT_DELETE_LEDGER_REQUIRED: 409,
})

const sendError = (res, error) => {
  if (error instanceof DocumentError) {
    const status = DOCUMENT_HTTP_STATUS[error.code] ?? 409
    return json(res, status, {
      ok: false, error: error.message, code: error.code, details: error.details ?? null,
      ...(status === 409 && error.code === 'DOCUMENT_VERSION_CONFLICT'
        ? { hint: '这份资料已被另一处改动（版本不一致）：本页没有写入。请刷新后重读最新版本再改。' }
        : {}),
    })
  }
  if (error instanceof UiHttpError) {
    return json(res, error.status, {
      ok: false, error: error.message, code: error.code, details: error.details,
      ...(error.hint ? { hint: error.hint } : {}),
    })
  }
  if (error instanceof WriterLeaseError) {
    const mapped = writerLeaseHttpError(error, null)
    return json(res, mapped.status, {
      ok: false, error: mapped.message, code: mapped.code, details: mapped.details,
      hint: '当前有另一进程正在写入同一数据库，本次操作未执行：请稍等几秒重试；若持续失败，先停止占用写入的 capture / UI 再试。',
    })
  }
  const code = error instanceof WriteGateError
    ? error.code
    : (error?.writeGate?.code ?? error?.code ?? null)
  const status = code !== null && Object.prototype.hasOwnProperty.call(ERROR_HTTP_STATUS, code)
    ? ERROR_HTTP_STATUS[code]
    : null
  if (status !== null) {
    return json(res, status, {
      ok: false,
      error: error.message,
      code,
      details: error.details ?? null,
      writeGate: sanitizeGate(error.writeGate),
      ...(error.hint ? { hint: error.hint } : {}),
    })
  }
  // Audit v1.0 (UX P2-10): an unexpected 500 must never echo error.message to
  // the page — it can carry filesystem paths or internal sentences. The stable
  // Chinese copy is all the caller sees; the detail stays in the server log.
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error('life-ui unexpected error:', code ?? '(no code)', error)
  }
  return json(res, 500, {
    ok: false,
    error: '本地服务处理这次请求时出错了，本次操作没有完成。请稍后重试；若一直失败，请查看本地服务日志。',
    code: code ?? null,
  })
}

/**
 * FR-43: the latest recall trace that actually hit this memory entry with the
 * context layer: the trace context was applied and the candidate carries a
 * positive contextScore plus the dims that matched. `selected`/`injected`
 * only — a candidate that was merely examined was not "想起". Raw text never
 * lives in traces; only dim names and numbers are returned here.
 */
function latestContextHitForEntry(store, entryId) {
  try {
    const rows = store.db.prepare(
      "SELECT trace_json, created_at FROM recall_traces WHERE trace_json IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 50",
    ).all()
    for (const row of rows) {
      let trace = null
      try { trace = JSON.parse(row.trace_json) } catch { continue }
      const ctx = trace && typeof trace === 'object' ? trace.context : null
      if (!ctx || ctx.applied !== true) continue
      for (const stage of ['injected', 'selected', 'referenced', 'used']) {
        const list = Array.isArray(trace[stage]) ? trace[stage] : []
        for (const item of list) {
          if (!item || String(item.id !== undefined && item.id !== null ? item.id : '') !== String(entryId)) continue
          if (item.source_kind && item.source_kind !== 'memory_entry') continue
          const score = Number(item.contextScore)
          const dims = Array.isArray(item.dims) ? item.dims : []
          if (!(score > 0) || dims.length === 0) continue
          const clean = []
          for (const dim of dims) {
            const name = String(dim && dim.dim ? dim.dim : '')
            if (name && !clean.some((existing) => existing.dim === name)) clean.push({ dim: name })
          }
          if (clean.length === 0) continue
          return {
            at: Number(row.created_at) > 0 ? Number(row.created_at) : null,
            score,
            dims: clean,
            stage,
          }
        }
      }
    }
  } catch { /* partial schema: no trace hit */ }
  return null
}

const body = async (req) => {
  let s = ''
  for await (const chunk of req) s += chunk
  if (!s) return {}
  try {
    return JSON.parse(s)
  } catch {
    throw badRequest('request body must be valid JSON')
  }
}

const headerValue = (req, name) => {
  const value = req.headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

/* -------------------------- security primitives -------------------------- */

const TOKEN_HEADER = 'x-life-ui-token'
const MIN_TOKEN_LENGTH = 16
const LOOPBACK_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '[::1]'])
const ALLOWED_API_HEADERS = 'content-type, x-life-ui-token, authorization, x-write-authority, idempotency-key'

/** Reject anything but a bare http(s) origin (including the opaque "null"). */
function parseOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  let parsed
  try { parsed = new URL(value) } catch { return null }
  if (parsed.origin === 'null' || parsed.origin !== value) return null
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  return parsed.origin
}

/** True when the origin points at a loopback name (any port on this machine). */
function isLoopbackOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  let parsed
  try { parsed = new URL(value) } catch { return false }
  if (parsed.origin !== value) return false
  return LOOPBACK_HOSTNAMES.includes(parsed.hostname.toLowerCase())
}

function parseHostHeader(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  let parsed
  try { parsed = new URL(`http://${value}`) } catch { return null }
  if (parsed.pathname !== '/' || parsed.search || parsed.username || parsed.password) return null
  return { hostname: parsed.hostname.toLowerCase(), host: parsed.host.toLowerCase() }
}

/**
 * Capability token resolution (fail-closed): explicit option, then
 * LIFE_UI_TOKEN, otherwise a random per-process secret. A server never runs
 * tokenless and a too-short explicit token is refused at startup.
 */
function resolveCapabilityToken(explicit) {
  const option = typeof explicit === 'string' ? explicit.trim() : ''
  const env = typeof process.env.LIFE_UI_TOKEN === 'string' ? process.env.LIFE_UI_TOKEN.trim() : ''
  for (const [source, value] of [['token option', option], ['LIFE_UI_TOKEN', env]]) {
    if (value.length > 0 && value.length < MIN_TOKEN_LENGTH) {
      throw new Error(`${source} must be at least ${MIN_TOKEN_LENGTH} characters (refusing to start)`)
    }
  }
  if (option) return { token: option, source: 'option' }
  if (env) return { token: env, source: 'env' }
  return { token: randomBytes(32).toString('base64url'), source: 'generated' }
}

function resolveAllowedOrigins(explicit) {
  const values = []
  if (explicit !== undefined && explicit !== null) {
    if (!Array.isArray(explicit)) throw new Error('allowedOrigins must be an array of origins')
    values.push(...explicit)
  }
  const env = process.env.LIFE_UI_ALLOWED_ORIGINS
  if (typeof env === 'string' && env.trim().length > 0) {
    values.push(...env.split(',').map((value) => value.trim()).filter(Boolean))
  }
  const origins = new Set()
  for (const value of values) {
    const origin = parseOrigin(value)
    if (!origin) throw new Error(`invalid allowed origin: ${String(value)}`)
    origins.add(origin)
  }
  return origins
}

/**
 * Resolve the dedicated governance ledger path. The UI process and capture
 * use the same `governance.db` next to life.db; an in-memory store (tests)
 * gets an in-memory ledger unless a path is configured explicitly.
 */
function resolveGovernanceDbPath(effectiveDbPath, explicit) {
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== 'string' || explicit.trim().length === 0) {
      throw new Error('governanceDbPath must be a non-empty path string')
    }
    return explicit.trim()
  }
  if (effectiveDbPath === ':memory:') return ':memory:'
  return join(dirname(effectiveDbPath), 'governance.db')
}

const sha256Digest = (value) => createHash('sha256').update(String(value)).digest()

function tokenMatches(expected, provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false
  return timingSafeEqual(sha256Digest(expected), sha256Digest(provided))
}

function requestToken(req) {
  const direct = headerValue(req, TOKEN_HEADER)
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim()
  const authorization = headerValue(req, 'authorization')
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization)
    if (match) return match[1]
  }
  return null
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmptyString = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null)

function stringList(value, name) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
    throw badRequest(`${name} must be an array of non-empty strings`)
  }
  return value.map((entry) => entry.trim())
}

function readKeyFile(keyPath) {
  if (!existsSync(keyPath)) throw uiError(400, 'UI_KEY_MISSING', `backup key not found: ${keyPath}`)
  const key = readFileSync(keyPath)
  if (key.length < 32) throw uiError(400, 'UI_KEY_INVALID', `backup key must be at least 32 bytes: ${keyPath}`)
  return key
}

/** Parse the governance hash-chain entries export accepted by restore-package. */
function readLedgerEntriesFile(path) {
  if (!existsSync(path)) throw uiError(400, 'UI_LEDGER_UNREADABLE', `governance ledger entries file not found: ${path}`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw uiError(400, 'UI_LEDGER_UNREADABLE', `governance ledger entries file is not valid JSON: ${path}`)
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : (isPlainObject(parsed) && Array.isArray(parsed.entries) ? parsed.entries : null)
  if (entries === null) {
    throw uiError(400, 'UI_LEDGER_UNREADABLE', 'governance ledger entries file must contain a JSON array of hash-chained entries')
  }
  if (entries.length === 0) {
    throw uiError(400, 'UI_LEDGER_UNREADABLE', 'governance ledger entries file is empty; restore refused')
  }
  return entries
}

function deleteErrorStatus(code) {
  if (code === 'DELETE_AUTHORIZATION_UNAVAILABLE') return 409
  if (typeof code === 'string' && code.startsWith('DELETE_AUTHORIZATION_')) {
    return code === 'DELETE_AUTHORIZATION_REQUIRED' ? 400 : 403
  }
  if (typeof code === 'string' && code.startsWith('DELETE_LIFECYCLE_')) return 409
  if (code === 'LEDGER_UNREADABLE' || code === 'TOMBSTONE_FAILED' || code === 'PHYSICAL_CLEANUP_NOT_RECORDED' || code === 'PHYSICAL_CLEANUP_INCOMPLETE') {
    return 409
  }
  return 400
}

function restoreErrorStatus(code) {
  if (typeof code !== 'string') return 400
  if (/AUTH|FORBIDDEN|OWNER/.test(code)) return 403
  if (/LIVE|EPOCH_NOT_ADVANCED|SUBJECT_DELETED/.test(code)) return 409
  if (/TARGET_EXISTS|HWM|ANCHOR|LEDGER|CHECKPOINT|ROLLBACK|TOMBSTON|CHAIN/.test(code)) return 409
  return 400
}

/** Parse an explicit execution epoch: integer >= 0, never silently defaulted. */
function parseExplicitEpoch(value) {
  let epoch = null
  if (typeof value === 'number') epoch = value
  else if (typeof value === 'string' && value.trim() !== '') epoch = Number(value)
  return Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : null
}

/** Stable C-08 delete-authorization failure code for the UI endpoint. */
function deleteAuthorizationFailureCode(governance, authorizationRef, ctx) {
  if (typeof governance?.getOwnerAuthorization !== 'function') return 'DELETE_AUTHORIZATION_INVALID'
  let row = null
  try { row = governance.getOwnerAuthorization(authorizationRef) } catch { row = null }
  if (row === null || row === undefined) return 'DELETE_AUTHORIZATION_NOT_FOUND'
  if (row.revoked_at !== null && row.revoked_at !== undefined) return 'DELETE_AUTHORIZATION_REVOKED'
  if (row.expires_at === null || row.expires_at === undefined || row.expires_at <= ctx.now) return 'DELETE_AUTHORIZATION_EXPIRED'
  if (row.grantor_session_ref !== ctx.sessionRef) return 'DELETE_AUTHORIZATION_SESSION_MISMATCH'
  if (row.grantor_epoch !== ctx.epoch) return 'DELETE_AUTHORIZATION_EPOCH_MISMATCH'
  if (row.subject_id !== ctx.subjectId || row.action !== 'deleted') return 'DELETE_AUTHORIZATION_INVALID'
  // G2: when the grant is bound to targets, the request must name targets and
  // they must be covered; omitting targets must not bypass the binding.
  let grantedTargets = []
  try { grantedTargets = JSON.parse(row.targets_json ?? '[]') } catch { grantedTargets = [] }
  if (!Array.isArray(grantedTargets)) grantedTargets = []
  const requestedTargets = Array.isArray(ctx.targets) ? ctx.targets : []
  if (grantedTargets.length > 0) {
    if (requestedTargets.length === 0) return 'DELETE_AUTHORIZATION_TARGETS_REQUIRED'
    if (!requestedTargets.every((target) => grantedTargets.includes(target))) {
      return 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'
    }
  } else if (requestedTargets.length > 0) {
    return 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'
  }
  if (ctx.idempotencyKey && row.idempotency_key !== null && row.idempotency_key !== ctx.idempotencyKey) {
    return 'DELETE_AUTHORIZATION_IDEMPOTENCY_MISMATCH'
  }
  return 'DELETE_AUTHORIZATION_INVALID'
}

/** Extract + validate the per-request gate context from body/headers. */
function writeContext(req, payload, operation) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw badRequest('request body must be a JSON object')
  }
  let subjectId = payload.subjectId
  if (subjectId === undefined || subjectId === null || subjectId === '') subjectId = DEFAULT_SUBJECT
  if (typeof subjectId !== 'string' || subjectId.trim().length === 0) {
    throw badRequest('subjectId must be a non-empty string')
  }
  subjectId = subjectId.trim()

  let epoch = null
  if (payload.epoch !== undefined && payload.epoch !== null && payload.epoch !== '') {
    epoch = Number(payload.epoch)
    if (!Number.isInteger(epoch) || epoch < 0) throw badRequest('epoch must be a non-negative integer')
  }

  let writeAuthority = payload.writeAuthority ?? headerValue(req, 'x-write-authority') ?? null
  if (writeAuthority !== null) {
    if (typeof writeAuthority !== 'string' || writeAuthority.trim().length === 0) {
      throw badRequest('writeAuthority must be a non-empty string')
    }
    writeAuthority = writeAuthority.trim()
  }

  let idempotencyKey = payload.idempotencyKey ?? headerValue(req, 'idempotency-key') ?? null
  if (idempotencyKey !== null) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
      throw badRequest('idempotencyKey must be a non-empty string')
    }
    // Namespace the key by endpoint so one key cannot replay another route's result.
    idempotencyKey = `${operation}:${idempotencyKey.trim()}`
  }

  return { subjectId, epoch, writeAuthority, idempotencyKey, operation }
}

function gateInfo(result) {
  return {
    duplicate: Boolean(result.duplicate),
    journalId: result.journalId,
    subjectId: result.subjectId,
    epoch: result.epoch,
    queueKey: result.queueKey ?? null,
    dedupeKey: result.dedupeKey ?? null,
    operation: result.operation ?? null,
    targetId: result.targetId ?? null,
    origin: result.origin ?? null,
    sourceRef: result.sourceRef ?? null,
    versionBefore: result.versionBefore ?? null,
    versionAfter: result.versionAfter ?? null,
    entityVersionBefore: result.entityVersionBefore ?? null,
    entityVersionAfter: result.entityVersionAfter ?? null,
    committedAt: result.finishedAt ?? result.committedAt ?? null,
  }
}

function opaqueGateValue(prefix, value) {
  if (typeof value !== 'string' || value.length === 0) return null
  return `${prefix}_${sha256Digest(value).toString('hex').slice(0, 16)}`
}

/**
 * v0.9 audit fix: write-endpoint responses (including the folded JSON the
 * maintenance page prints) must not echo bare entity ids, queue keys or the
 * database path. `targetId` becomes an opaque per-operation token and
 * `queueKey` / `dedupeKey` are one-way digests; internal journal rows keep the
 * real values.
 */
function sanitizeGate(gate) {
  if (!gate || typeof gate !== 'object') return gate ?? null
  const out = { ...gate }
  if (Object.hasOwn(out, 'queueKey')) out.queueKey = opaqueGateValue('wq', out.queueKey)
  if (Object.hasOwn(out, 'targetId')) {
    out.targetId = out.targetId === null || out.targetId === undefined
      ? null
      : opaqueGateValue('tg', `${out.operation ?? ''}:${out.targetId}`)
  }
  if (Object.hasOwn(out, 'dedupeKey')) out.dedupeKey = opaqueGateValue('dd', out.dedupeKey)
  return out
}

function writeSuccess(res, result, extra = {}) {
  return json(res, 200, {
    ok: true,
    ...extra,
    duplicate: Boolean(result.duplicate),
    writeGate: sanitizeGate(gateInfo(result)),
    ...(result.writerLease ? { writerLease: result.writerLease } : {}),
  })
}

/**
 * Run one mutation through a WriteGate bound to subject/epoch/authority, inside
 * the server's cross-process writer lease. `options.withLease(label, fn)` is
 * supplied by createLifeUiServer: it serializes UI writers and hands `fn` a
 * held WriterLease. The actual mutation is wrapped in `lease.commit(key, fn)`
 * so the lease/epoch/expiry check, commit_seq CAS and the business write land
 * in one SQLite transaction; an old/expired writer cannot commit.
 */
async function runUiWrite(store, ctx, request, options = {}) {
  if (typeof options.withLease !== 'function') {
    throw new WriteGateError(WRITE_GATE_CODES.INVALID_REQUEST, 'runUiWrite requires the server writer-lease runner')
  }
  return options.withLease(ctx.operation, async (lease) => {
    const gate = new WriteGate(store, {
      subjectId: ctx.subjectId,
      epoch: options.gateEpoch ?? ctx.epoch,
      writeAuthority: ctx.writeAuthority ?? null,
      origin: 'ui',
      requireLifecycle: true,
      writableStates: options.writableStates ?? UI_WRITABLE_STATES,
      ...(options.queueKey ? { queueKey: options.queueKey } : {}),
    })
    const commitKey = `ui:${ctx.operation}:${randomUUID()}`
    const leasedRequest = {
      subjectId: ctx.subjectId,
      idempotencyKey: ctx.idempotencyKey,
      operation: ctx.operation,
      targetId: request.targetId ?? null,
      sourceRef: request.sourceRef ?? 'life-ui',
      snapshot: request.snapshot,
      // lease.commit is synchronous and runs inside the WriteGate savepoint, so
      // lease validation + commit_seq increment + mutation share one transaction.
      // It returns a commit receipt; the gate records the inner business result.
      mutate: () => lease.commit(commitKey, () => request.mutate()).result,
      changes: request.changes,
    }
    const result = await gate.write(leasedRequest)
    return {
      ...result,
      writerLease: {
        epoch: lease.epoch,
        holder: lease.holder,
        commitKey,
        released: false,
      },
    }
  })
}

/** Identity portion of a queue key, so an adapter gate shares the real store's queue. */
function storeQueueIdentity(store, subjectId) {
  const key = queueKeyFor(store, subjectId, 0)
  const marker = '::subject='
  const index = key.lastIndexOf(marker)
  return index === -1 ? key : key.slice(0, index)
}

function findRow(store, table, id) {
  return store.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) ?? null
}

/** Fail closed unless the entity exists and belongs to the gated subject. */
function requireEntity(store, table, id, subjectId, label) {
  if (typeof id !== 'string' || id.trim().length === 0) throw badRequest(`${label} id is required`)
  const row = findRow(store, table, id)
  if (!row) throw badRequest(`${label} ${id} not found`, { id })
  if (row.subject_id !== subjectId) {
    throw new WriteGateError(
      WRITE_GATE_CODES.SUBJECT_MISMATCH,
      `${label} ${id} belongs to subject ${row.subject_id}, not ${subjectId}`,
      { subjectId, entityId: id, entitySubjectId: row.subject_id },
    )
  }
  return row
}

/**
 * Adapter store for lifecycle transitions: the gate validates against a frozen
 * pre-transition lifecycle (state/epoch/authority) while `mutate` applies the
 * transition to the real store and re-checks that the real row is unchanged.
 * The `transaction` accessor folds the real store's BEGIN into the gate's
 * SAVEPOINT just like WriteGate expects, and the queue key stays shared.
 */
function lifecycleSnapshotAdapter(store, lifecycle) {
  const adapter = {
    path: store.path,
    db: store.db,
    getLifecycle: () => lifecycle,
    hasWriteAuthority: (subjectId, token) => Boolean(lifecycle && token && lifecycle.write_authority === token),
    listStateVersions: (entityId) => store.listStateVersions(entityId),
    recordAudit: (subjectId, event, payload) => store.recordAudit(subjectId, event, payload),
  }
  Object.defineProperty(adapter, 'transaction', {
    configurable: true,
    enumerable: false,
    get() { return store.transaction },
    set(value) { store.transaction = value },
  })
  return adapter
}

/**
 * task-58: startup guard before life.db is opened. Returns the guard report.
 * LifeStore has no read-only mode, so a blocked or readOnly verdict fails
 * closed (throws) instead of opening the database for writes; a warning-only
 * 'degraded' verdict (readOnly=false) is allowed. status/readOnly are always
 * logged. `:memory:` has no database file and is skipped.
 */
function runUiStartupGuard(dbPath, { unit = 'life-ui', logger = console } = {}) {
  if (!dbPath || dbPath === ':memory:') return null
  const baseDir = dirname(dbPath)
  // P4 re-audit (test isolation): only honour the unit's guard env when the db
  // it names is this database; a temp dbPath inherited from the service
  // environment must never overwrite the production guard state/alerts.
  const envGuard = typeof process.env.LIFE_DB === 'string' && resolve(process.env.LIFE_DB) === resolve(dbPath)
  const statePath = (envGuard && process.env.LIFE_GUARD_STATE) || join(baseDir, 'guard', `${unit}.state.json`)
  const alertLogPath = (envGuard && process.env.LIFE_GUARD_ALERTS) || join(baseDir, 'guard', 'startup-alerts.jsonl')
  const report = runStartupGuard({ dbPath, unit, statePath, alertLogPath })
  const summary = `status=${report.status} readOnly=${report.readOnly} canStart=${report.canStart} exit=${report.exitCode} unit=${report.unit} db=${dbPath}`
  const alerts = report.alerts.map(({ level, code, message }) => `${level}:${code}: ${message}`).join('; ')
  if (report.status === 'ok') {
    logger?.log?.(`life-ui startup guard: ${summary}`)
  } else {
    logger?.warn?.(`life-ui startup guard degraded: ${summary}${alerts ? ` | ${alerts}` : ''}`)
  }
  if (report.status === 'blocked' || report.canStart !== true) {
    throw new Error(`life-ui refuses to start: startup guard is blocked (${summary})${alerts ? `: ${alerts}` : ''}`)
  }
  if (report.readOnly !== false) {
    throw new Error(`life-ui refuses to start: startup guard requires read-only mode (${summary}) and LifeStore has no read-only mode${alerts ? `: ${alerts}` : ''}`)
  }
  return report
}

function openGuardedLifeStore(dbPath, options = {}) {
  runUiStartupGuard(dbPath, options)
  return new LifeStore(dbPath)
}

/* ------------------- panel visualisation read helpers ------------------- */
// These helpers back the read-only panel views (memories / timeline /
// expressions). They never write: no table is created on demand and no audit
// row is appended (so the conflict table is only queried when it already
// exists, instead of going through the conflict module's ensure-on-write).
const LEGACY_QUARANTINE_EVENT = 'legacy_diary_quarantined'
const LEGACY_QUARANTINE_MARK_PREFIX = 'legacy-quarantine:diary:'
const SUBJECT_EXPRESSION_NOTE = '主体表达（subject expression）不等于用户授权（owner authorization）：主体表达只记录主体自己的意愿（expressed_yes / expressed_no / undecided / unreachable / not_requested / skipped_by_owner），不是同意或授权；用户授权只能由 owner 显式授予，并绑定执行 session/epoch 与 scope/targets。'
const READ_LIMIT_DEFAULT = 50
const READ_LIMIT_MAX = 200

function parseJsonColumn(value, fallback) {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'string') return value
  try {
    const parsed = JSON.parse(value)
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

function readSubjectParam(url) {
  return nonEmptyString(url.searchParams.get('subject')) ?? DEFAULT_SUBJECT
}

function readLimitParam(url, fallback = READ_LIMIT_DEFAULT) {
  const raw = url.searchParams.get('limit')
  if (raw === null || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(READ_LIMIT_MAX, Math.floor(parsed))
}

// FR-09: a revision made by the owner (or by anything outside the subject's
// own encoding loop) is an *external* revision: the old assertion is kept and
// the change is visible to the subject as external. Only an internal actor
// (model / worker / system / consolidation) is labelled internal.
function correctionSource(correctedBy) {
  const actor = String(correctedBy ?? '').trim()
  if (/^(model|worker|system|agent|self|consolidation|reflection|auto)([:_-].*)?$/i.test(actor)) return 'internal'
  return 'external'
}

function entryStatus({ revokedAt, expiresAt, now }) {
  if (revokedAt !== null && revokedAt !== undefined) return 'revoked'
  if (expiresAt !== null && expiresAt !== undefined && Number(expiresAt) <= now) return 'expired'
  return 'active'
}

/**
 * Create the local UI HTTP server. Exported so tests can boot it on an
 * ephemeral port with an in-memory store; the CLI entry below calls it with
 * the on-disk store.
 */
export function createLifeUiServer({
  store: initialStore = null,
  dbPath = null,
  backupDir = null,
  token = null,
  allowedOrigins = null,
  trustedHosts = null,
  ledgerPath = null,
  hwmPath = null,
  keyPath = null,
  governance = null,
  governanceDbPath = null,
  governanceHwmPath = null,
  model = null,
  egressCoverage = null,
  writerLeaseWaitMs = 3000,
  writerLeaseTtlMs = 15000,
  writerLeaseBusyTimeoutMs = 5000,
} = {}) {
  const effectiveDbPath = dbPath ?? (initialStore?.path && initialStore.path !== ':memory:'
    ? initialStore.path
    : join(homedir(), '.dsh', 'life', 'life.db'))
  const effectiveBackupDir = backupDir ?? join(homedir(), '.dsh', 'life', 'backups')
  // task-58: never open life.db before the startup guard has allowed it.
  let store = initialStore ?? openGuardedLifeStore(effectiveDbPath)

  // FR-02 / task-57: cross-process single-writer guard for every UI write.
  // Mutating endpoints acquire a DB-backed WriterLease (writer_lease row in the
  // life.db being written) and commit through lease.commit(), which validates
  // lease/epoch/expiry inside the same SQLite transaction as the mutation.
  // Reads never take the lease; a write that cannot get it fails closed with a
  // namespaced WRITER_LEASE_* code instead of writing unguarded.
  const leaseWaitMs = Number.isFinite(writerLeaseWaitMs) && writerLeaseWaitMs >= 0
    ? Math.floor(writerLeaseWaitMs) : 3000
  const leaseTtlMs = Number.isFinite(writerLeaseTtlMs) && writerLeaseTtlMs > 0
    ? Math.floor(writerLeaseTtlMs) : 15000
  const leaseBusyTimeoutMs = Number.isFinite(writerLeaseBusyTimeoutMs) && writerLeaseBusyTimeoutMs > 0
    ? Math.floor(writerLeaseBusyTimeoutMs) : 5000
  const leaseRenewIntervalMs = Math.max(50, Math.floor(leaseTtlMs / 3))
  let leaseInstance = null
  let leaseTail = Promise.resolve()

  const cleanupLeaseSidecar = (sidecarPath) => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { rmSync(`${sidecarPath}${suffix}`, { force: true }) } catch {}
    }
  }
  const cleanupOrphanWal = (dbPath) => {
    if (existsSync(dbPath)) return
    for (const suffix of ['-wal', '-shm']) {
      try { rmSync(`${dbPath}${suffix}`, { force: true }) } catch {}
    }
  }
  const dropServerLeaseInstance = () => {
    const old = leaseInstance
    leaseInstance = null
    try { old?.close() } catch {}
  }
  const acquireServerLease = async (label, waitMs = leaseWaitMs) => {
    if (!store) {
      throw uiError(503, 'UI_STORE_UNAVAILABLE', 'life store is unavailable after deletion; restart the UI server', null,
        '本地数据已被删除，服务需要重启：请重启本地维护服务（life-ui）后重新打开本页。')
    }
    if (!leaseInstance || leaseInstance.closed) {
      leaseInstance = new WriterLease(store, {
        holder: `life-ui:${process.pid}`,
        ttlMs: leaseTtlMs,
        busyTimeoutMs: leaseBusyTimeoutMs,
      })
    }
    const lease = leaseInstance
    try {
      if (!lease.held) {
        await lease.acquire({ waitMs, ttlMs: leaseTtlMs, autoRenew: true, renewIntervalMs: leaseRenewIntervalMs })
      }
    } catch (error) {
      if (error instanceof WriterLeaseError) throw writerLeaseHttpError(error, label)
      throw error
    }
    return lease
  }
  /** One process-wide serial queue: in-process writers never race each other,
   *  and the DB lease row arbitrates against capture/CLI in other processes. */
  const withUiLease = (label, fn, { waitMs = leaseWaitMs } = {}) => {
    const run = leaseTail.then(async () => {
      const lease = await acquireServerLease(label, waitMs)
      try {
        return await fn(lease)
      } catch (error) {
        if (error instanceof WriterLeaseError) throw writerLeaseHttpError(error, label)
        throw error
      } finally {
        try { if (lease.held) lease.release() } catch {}
      }
    })
    leaseTail = run.then(() => {}, () => {})
    return run
  }
  /** Lease a separate database path (delete-inventory target) or a
   *  not-yet-existing restore target through a sibling sidecar lease DB. */
  const acquireLeaseOnPath = async (leasePath, label, waitMs = leaseWaitMs) => {
    const lease = new WriterLease(leasePath, {
      holder: `life-ui:${process.pid}:${label}`,
      ttlMs: leaseTtlMs,
      busyTimeoutMs: leaseBusyTimeoutMs,
    })
    try {
      await lease.acquire({ waitMs, ttlMs: leaseTtlMs, autoRenew: true, renewIntervalMs: leaseRenewIntervalMs })
      return lease
    } catch (error) {
      try { lease.close() } catch {}
      if (error instanceof WriterLeaseError) throw writerLeaseHttpError(error, label)
      throw error
    }
  }
  const runWrite = (ctx, request, options = {}) => runUiWrite(store, ctx, request, { ...options, withLease: withUiLease })

  // Resolve all security settings once, fail-closed (bad config throws here).
  const capability = resolveCapabilityToken(token)
  const allowedOriginSet = resolveAllowedOrigins(allowedOrigins)
  const trustedHostSet = new Set((trustedHosts ?? LOOPBACK_HOSTNAMES).map((host) => String(host).toLowerCase()))
  const defaultDeletionLedgerPath = ledgerPath ?? join(dirname(effectiveDbPath), 'ledger.db')
  const defaultDeletionHwmPath = hwmPath ?? join(dirname(effectiveDbPath), 'ledger.hwm')
  const defaultKeyPath = keyPath ?? join(dirname(effectiveBackupDir), 'keys', 'backup.key')
  /**
   * v1.0 batch 5 (FR-49): the live import state the preview binds — deletion
   * ledger tombstones (fail-closed: an unreadable ledger adds none, same-store
   * tombstones still apply through importSubject/import-preview) plus the FR-39
   * inference purge watermark (latest `process_purge` ledger event or audit row).
   */
  const collectImportLiveState = (subjectId) => {
    let tombstones = []
    try {
      const entries = readLedgerEntries({ ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath })
      tombstones = entries.map((event) => ({
        kind: event.kind ?? null,
        targets: [
          ...(Array.isArray(event.targets) ? event.targets : []),
          ...(Array.isArray(event.new_ids) ? event.new_ids : []),
          ...(Array.isArray(event.restored_ids) ? event.restored_ids : []),
          ...(typeof event.target_ref === 'string' && !event.target_ref.startsWith('subject:') ? [event.target_ref] : []),
        ],
      })).filter((record) => record.targets.length > 0)
    } catch { tombstones = [] }
    let purgeBefore = null
    try {
      for (const event of readLedgerEntries({ ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath })) {
        if (event && event.scope === 'process_purge' && Number.isFinite(Number(event.at))) {
          purgeBefore = Math.max(purgeBefore ?? 0, Number(event.at))
        }
      }
    } catch { /* ledger unreadable: fall back to the audit row */ }
    try {
      const auditPurge = latestPurgeAt(store, subjectId)
      if (auditPurge !== null) purgeBefore = Math.max(purgeBefore ?? 0, auditPurge)
    } catch { /* audit row unavailable: keep the ledger watermark */ }
    return { tombstones, purgeBefore }
  }
  /** C-08 gate for import commit / package export (action-bound, optional target binding). */
  const authorizeImportAction = (authorizationRef, { subjectId, action, sessionRef, epoch, targets = [] } = {}) => {
    if (!authorizationRef) return false
    let valid = false
    try {
      valid = Boolean(attachedGovernance?.isAuthorizationValid?.(authorizationRef, {
        subjectId, action, now: Date.now(), sessionRef, epoch,
        scope: { action }, idempotencyKey: null,
      }))
    } catch { valid = false }
    if (!valid) return false
    // A grant that pinned targets must cover this operation's target.
    try {
      const row = attachedGovernance?.getOwnerAuthorization?.(authorizationRef)
      const granted = JSON.parse(row?.targets_json ?? '[]')
      if (Array.isArray(granted) && granted.length > 0) {
        return targets.length > 0 && targets.every((target) => granted.includes(target))
      }
    } catch { return false }
    return true
  }
  const sleepStateRoot = effectiveDbPath === ':memory:' ? null : dirname(effectiveDbPath)
  const rebuildJobs = new Map()
  const sleepModel = model && typeof model.abstract === 'function' ? model : null
  // v1.0 batch 4 (FR-54): graph extraction identity + settings view. The
  // disclosure is per current provider/model and needs both the state file and
  // the audit row; the switch defaults to 0 and cannot be enabled before it.
  const graphProvider = (model && typeof model === 'object' && typeof model.provider === 'string' && model.provider) || 'qianwen'
  const graphModelId = (model && typeof model === 'object' && typeof model.model === 'string' && model.model) || 'deepseek-v4.1-flash-1214'
  const graphSettingsView = () => {
    const enabled = resolveGraphExtractionEnabled({ root: sleepStateRoot, env: process.env })
    const disclosure = readGraphExtractionDisclosure(store, DEFAULT_SUBJECT, {
      root: sleepStateRoot, provider: graphProvider, model: graphModelId,
    })
    let pending = null
    let lastRun = null
    try {
      pending = store.pendingGraphCandidateCount(DEFAULT_SUBJECT)
      const row = store.db.prepare(
        'SELECT status, trigger, started_at, finished_at FROM graph_extraction_runs WHERE subject_id = ? ORDER BY started_at DESC, id DESC LIMIT 1',
      ).get(DEFAULT_SUBJECT)
      if (row) {
        lastRun = {
          status: row.status ?? null, trigger: row.trigger ?? null,
          startedAt: row.started_at ?? null, finishedAt: row.finished_at ?? null,
        }
      }
    } catch { /* partial schema: unknown */ }
    let used = null
    let cap = null
    try {
      const budget = new ModelBudget({ root: sleepStateRoot ?? undefined, env: process.env })
      const usage = budget.usage(Date.now())
      used = usage.byPhase?.graph_extract ?? 0
      cap = budget.limits.maxGraphExtractCallsPerDay
    } catch { /* unknown */ }
    return {
      enabled,
      disclosure: {
        seen: disclosure.seen === true, seenAt: disclosure.seenAt ?? null,
        provider: disclosure.provider ?? null, model: disclosure.model ?? null,
      },
      pending,
      lastRun,
      budget: { phase: 'graph_extract', window: 'day', used, cap },
      egressSurface: 'graph_extraction',
      budgetPhase: 'graph_extract',
      dataScope: GRAPH_EXTRACTION_DATA_SCOPE,
      disclosureText: graphExtractionDisclosureText({
        provider: graphProvider, model: graphModelId,
        maxPerDay: GRAPH_EXTRACTION_LIMITS.maxCandidatesPerRun,
      }),
    }
  }

  // C-07/C-08: the append-only GovernanceLedger is the only authority for
  // owner authorizations / subject expressions. store.governance stays unset
  // only if we fail here; LifeStore would otherwise silently fall back to the
  // legacy life.db tables, which this server forbids.
  if (governance !== null && (typeof governance?.createOwnerAuthorization !== 'function'
    || typeof governance?.isAuthorizationValid !== 'function')) {
    throw new Error('governance option must be a GovernanceLedger instance')
  }
  const governancePath = resolveGovernanceDbPath(effectiveDbPath, governanceDbPath)
  let attachedGovernance = governance ?? store.governance ?? null
  let ownsGovernance = false
  if (attachedGovernance === null) {
    try {
      attachedGovernance = new GovernanceLedger(governancePath, governanceHwmPath ?? null)
      ownsGovernance = true
    } catch (error) {
      throw new Error(
        `governance ledger unavailable at ${governancePath} (refusing legacy owner_authorizations fallback): ${error?.message ?? error}`,
        { cause: error },
      )
    }
  }
  if (store.governance !== attachedGovernance) store.attachGovernance(attachedGovernance)

  /**
   * FR-39 (v0.9 batch 6): build the C-08 binding for inference deletes. Every
   * destructive inference endpoint requires explicit authorizationRef +
   * sessionRef + the live epoch; `process-privacy` re-validates through
   * `assertDeleteAuthorization` before any tombstone or row is touched.
   */
  const processDeleteContext = (payload) => {
    const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
    const authorizationRef = nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization)
    const sessionRef = nonEmptyString(payload.sessionRef)
    const authEpoch = parseExplicitEpoch(payload.epoch)
    const missing = []
    if (!authorizationRef) missing.push('authorizationRef')
    if (!sessionRef) missing.push('sessionRef')
    if (authEpoch === null) missing.push('epoch')
    if (missing.length > 0) {
      throw uiError(400, 'DELETE_AUTHORIZATION_REQUIRED',
        `C-08 delete authorization requires explicit: ${missing.join(', ')}`,
        { missing, required: ['authorizationRef', 'sessionRef', 'epoch'] },
        '清除或单条删除推断需要 owner 授权：请先创建 action="deleted" 的授权（绑定当前 sessionRef 与 epoch），再显式填写 authorizationRef、sessionRef、epoch 后重试；本次未删除任何数据。')
    }
    if (payload.scope !== undefined && payload.scope !== null && !isPlainObject(payload.scope)) throw badRequest('scope must be an object')
    if (payload.targets !== undefined && payload.targets !== null
      && (!Array.isArray(payload.targets) || payload.targets.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))) {
      throw badRequest('targets must be an array of non-empty strings')
    }
    return {
      subjectId,
      authorization: {
        subjectId,
        dbPath: effectiveDbPath,
        authorizationRef,
        sessionRef,
        epoch: authEpoch,
        scope: isPlainObject(payload.scope) ? payload.scope : { action: 'deleted' },
        targets: Array.isArray(payload.targets) ? payload.targets.map((entry) => entry.trim()) : null,
        idempotencyKey: nonEmptyString(payload.idempotencyKey),
        authorizationValidator: attachedGovernance,
        liveLifecycle: store.getLifecycle(subjectId),
      },
      ledger: { ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath },
    }
  }
  const processPrivacyFailure = (res, error) => {
    if (error instanceof DeleteInventoryError) {
      return json(res, 403, {
        ok: false, error: error.message, code: error.code,
        hint: deleteAuthorizationHint(error.code), details: error.details ?? null,
      })
    }
    if (error?.code === 'PROCESS_PRIVACY_LEDGER_REQUIRED') {
      return json(res, 409, { ok: false, error: error.message, code: error.code })
    }
    throw error
  }

  // Legacy governance startup check (fail-closed): after the append-only
  // GovernanceLedger is attached and before anything is served, verify that
  // deprecated life.db owner_authorizations / subject_expressions rows are
  // not silently active / revived without ledger coverage. A legacy active row
  // covered by a newer ledger revocation is allowed with a warning; an
  // uncovered active row refuses startup (no legacy fallback).
  let governanceStartup = null
  try {
    governanceStartup = assertStartupGovernanceIntegrity({
      store,
      ledger: attachedGovernance,
      now: Date.now(),
    })
  } catch (error) {
    if (ownsGovernance) { try { attachedGovernance.close() } catch {} }
    throw new Error(
      `life-ui startup refused: legacy governance startup check failed (legacy active owner_authorizations/subject_expressions without ledger coverage): ${error?.message ?? error}`,
      { cause: error },
    )
  }
  if (Array.isArray(governanceStartup.warnings) && governanceStartup.warnings.length > 0) {
    console.warn(`life-ui governance startup warning: ${governanceStartup.warnings.join(', ')}`)
  }

  /**
   * Pending background-consolidation retries (persisted by core.consolidate in
   * `consolidation_retries`). Surfaced read-only so the panel can say
   * "反思待重试：N" instead of silently swallowing a failed reflection round.
   */
  const consolidationRetryInfo = (subjectId = DEFAULT_SUBJECT) => {
    let rows = []
    try { rows = store.listConsolidationRetries(subjectId, 'pending') } catch { rows = [] }
    const items = rows.map((row) => ({
      id: row.id,
      status: row.status ?? 'pending',
      attempts: Number(row.attempts) || 0,
      lastError: row.last_error ?? null,
      updatedAt: row.updated_at ?? null,
      lastAttemptAt: row.last_attempt_at ?? null,
      candidateIds: parseJsonColumn(row.candidate_ids_json, []),
    }))
    return { count: items.length, items }
  }

  const status = () => {
    const counts = {}
    for (const t of ['episodes','encoding_candidates','diary_entries','reflections','self_state_versions','prospective_items','recall_traces',
      'relationships','affect_markers','relationship_evidence','process_runs']) counts[t] = store.count(t)
    return {
      db: effectiveDbPath,
      counts,
      selfState: store.latestSelfState('default')?.text ?? null,
      retryPending: consolidationRetryInfo('default'),
    }
  }

  /* ------------------ read-only panel view builders (no writes) ------------------ */

  /** diary ids carrying a `legacy_diary_quarantined` audit mark (FR-09/FR-13). */
  const quarantinedDiaryIds = (subjectId) => {
    const ids = new Set()
    try {
      const rows = store.db.prepare(
        'SELECT payload_json FROM audit_log WHERE event = ? AND (subject_id = ? OR subject_id IS NULL)',
      ).all(LEGACY_QUARANTINE_EVENT, subjectId)
      for (const row of rows) {
        const payload = parseJsonColumn(row?.payload_json, null)
        if (!isPlainObject(payload)) continue
        if (typeof payload.diaryId === 'string' && payload.diaryId.trim()) ids.add(payload.diaryId.trim())
        if (typeof payload.markId === 'string' && payload.markId.startsWith(LEGACY_QUARANTINE_MARK_PREFIX)) {
          const fromMark = payload.markId.slice(LEGACY_QUARANTINE_MARK_PREFIX.length).trim()
          if (fromMark) ids.add(fromMark)
        }
      }
    } catch { /* audit_log unavailable: report no marks, never write one */ }
    return ids
  }

  /** consolidation_conflicts rows grouped by member id; queried only if the table already exists. */
  const readConflictInfo = (subjectId) => {
    const byMember = new Map()
    let available = false
    try {
      const table = store.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'consolidation_conflicts'").get()
      if (!table) return { available, byMember }
      available = true
      const rows = store.db.prepare('SELECT id, status, reason, member_ids_json, winner_id FROM consolidation_conflicts WHERE subject_id = ? ORDER BY created_at DESC, id DESC').all(subjectId)
      for (const row of rows) {
        const members = parseJsonColumn(row.member_ids_json, [])
        const entry = { id: row.id, status: row.status ?? 'unknown', reason: row.reason ?? null }
        for (const id of Array.isArray(members) ? members : []) {
          const key = String(id)
          const list = byMember.get(key) ?? []
          list.push(entry)
          byMember.set(key, list)
        }
      }
    } catch { available = false; byMember.clear() }
    return { available, byMember }
  }

  /** reflection evidence (FR-04) recorded in audit_log rows with event='reflection'. */
  const readReflectionEvidence = (subjectId) => {
    const byReflection = new Map()
    try {
      const rows = store.db.prepare("SELECT payload_json FROM audit_log WHERE subject_id = ? AND event = 'reflection' ORDER BY created_at DESC").all(subjectId)
      for (const row of rows) {
        const payload = parseJsonColumn(row?.payload_json, null)
        if (!isPlainObject(payload) || typeof payload.reflectionId !== 'string') continue
        if (byReflection.has(payload.reflectionId)) continue // newest row wins (DESC order)
        const evidence = Array.isArray(payload.evidence)
          ? payload.evidence.filter((ref) => typeof ref === 'string' && ref.length > 0)
          : []
        byReflection.set(payload.reflectionId, {
          evidence,
          day: typeof payload.day === 'string' ? payload.day : null,
          stateChanged: payload.stateChanged === true,
          source: 'audit_log:reflection',
        })
      }
    } catch { /* evidence unavailable: reported as unavailable, never invented */ }
    return byReflection
  }

  const enrichEpisodes = (rows, conflictInfo) => {
    const correctionStmt = store.db.prepare(
      'SELECT id, episode_id, old_content, new_content, reason, corrected_by, created_at FROM episode_corrections WHERE episode_id = ? ORDER BY created_at DESC, id DESC',
    )
    return rows.map((row) => {
      let corrections = []
      try {
        corrections = correctionStmt.all(row.id).map((entry) => ({
          id: entry.id,
          oldContent: entry.old_content,
          newContent: entry.new_content,
          source: correctionSource(entry.corrected_by),
          correctedBy: entry.corrected_by ?? null,
          reason: entry.reason ?? null,
          createdAt: entry.created_at,
        }))
      } catch { corrections = [] }
      const conflicts = (conflictInfo.byMember.get(row.id) ?? []).map((entry) => ({ ...entry }))
      return {
        ...row,
        source: row.source_id ?? null,
        corrections,
        corrected: corrections.length > 0,
        conflicts,
        uncertain: conflicts.some((entry) => entry.status !== 'resolved'),
      }
    })
  }

  /** Accept `YYYY-MM-DD` (local day) or epoch ms; null when absent/invalid. */
  const parseTimeParam = (raw, endOfDay = false) => {
    const text = String(raw ?? '').trim()
    if (!text) return null
    if (/^\d+$/.test(text)) return Number(text)
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (date) {
      const year = Number(date[1])
      const month = Number(date[2])
      const dayOfMonth = Number(date[3])
      const d = new Date(year, month - 1, dayOfMonth)
      // B11 (v0.8 audit): validate the calendar components instead of letting
      // Date silently roll an impossible date over (2026-02-31 → 2026-03-03).
      if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== dayOfMonth) {
        throw uiError(400, 'INVALID_DATE', `invalid calendar date: ${text}`, { param: text })
      }
      d.setHours(endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0)
      return d.getTime()
    }
    const parsed = Date.parse(text)
    if (!Number.isFinite(parsed)) throw uiError(400, 'INVALID_DATE', `invalid date: ${text}`, { param: text })
    return parsed
  }
  const entryEvidenceIds = (row) => {
    const out = new Set()
    try {
      const refs = JSON.parse(row?.evidence_refs_json ?? '[]')
      for (const ref of Array.isArray(refs) ? refs : []) {
        if (typeof ref === 'string') out.add(ref)
        else if (ref && typeof ref === 'object' && ref.id && (ref.type === undefined || ref.type === 'episode')) out.add(String(ref.id))
      }
    } catch { /* corrupt evidence list -> no sources counted */ }
    return out
  }
  const publicEntry = (row) => ({
    id: row.id,
    kind: row.kind,
    content: row.content,
    status: row.status,
    tier: row.tier,
    core: row.tier === 'core',
    derivation: row.derivation,
    injectable: Number(row.injectable) === 1,
    strength: Number(row.strength ?? 0),
    confidence: Number(row.confidence ?? 0),
    importance: Number(row.importance ?? 0.5),
    source_count: entryEvidenceIds(row).size,
    recall_count: Number(row.recall_count ?? 0),
    unique_query_count: Number(row.unique_query_count ?? 0),
    last_recalled_at: row.last_recalled_at ?? null,
    // v0.9 FR-36/C-11 increment: weak usage signal (read-only; UI wording is
    // "被提到过（弱信号）", never "被使用").
    usage_signal_count: Number(row.usage_signal_count ?? 0),
    last_usage_signal_at: row.last_usage_signal_at ?? null,
    usage_score: Number(row.usage_score ?? 0),
    superseded_by: row.superseded_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  })
  const entryRevisionChain = (row) => {
    const chain = []
    let current = row
    const seen = new Set([row.id])
    for (let depth = 0; depth < 10; depth += 1) {
      let ids = []
      try { ids = JSON.parse(current.supersedes_json ?? '[]') } catch { ids = [] }
      const prevId = Array.isArray(ids) && ids.length > 0 ? ids[ids.length - 1] : null
      if (!prevId || seen.has(prevId)) break
      seen.add(prevId)
      const prev = store.getMemoryEntry(prevId)
      if (!prev) break
      chain.push({
        id: prev.id,
        content: prev.content,
        status: prev.status,
        updated_at: prev.updated_at ?? null,
        superseded_at: prev.updated_at ?? null,
        superseded_by: current.id ?? null,
        reason: null,
      })
      current = prev
    }
    return chain
  }

  const memoryFeed = (url) => {
    const subject = readSubjectParam(url)
    const limit = readLimitParam(url)
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset') ?? 0)) || 0)
    const q = (url.searchParams.get('q') ?? '').trim()
    const conflictInfo = readConflictInfo(subject)
    const quarantined = quarantinedDiaryIds(subject)
    const quarantine = { event: LEGACY_QUARANTINE_EVENT, diaryIds: [...quarantined].sort(), count: quarantined.size }
    const uncertainty = { source: 'consolidation_conflicts', available: conflictInfo.available }
    if (q) {
      const items = enrichEpisodes(store.searchEpisodes(q, limit), conflictInfo)
      return { subject, query: q, total: null, limit, offset, items, quarantine, uncertainty }
    }
    const page = store.listEpisodesPage(subject, { limit, offset })
    return { subject, total: page.total, limit, offset, items: enrichEpisodes(page.items, conflictInfo), quarantine, uncertainty }
  }

  const timelineFeed = (url) => {
    const subject = readSubjectParam(url)
    const limit = readLimitParam(url)
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset') ?? 0)) || 0)
    const rawKind = url.searchParams.get('kind')
    const kind = ['diary', 'reflection', 'sleep'].includes(rawKind) ? rawKind : null
    const from = parseTimeParam(url.searchParams.get('from'), false)
    const to = parseTimeParam(url.searchParams.get('to'), true)
    const quarantined = quarantinedDiaryIds(subject)
    const evidence = readReflectionEvidence(subject)
    const diaryRows = store.listDiaries(subject)
    const reflectionRows = store.listReflections(subject)
    const diary = diaryRows.slice(-limit).map((row) => {
      const sourceRefs = (parseJsonColumn(row.source_refs_json, []) || []).filter((ref) => typeof ref === 'string')
      const referencedByReflections = []
      for (const [reflectionId, info] of evidence) {
        if (info.evidence.includes(row.id)) referencedByReflections.push(reflectionId)
      }
      return {
        ...row,
        sourceRefs,
        hasSource: sourceRefs.length > 0,
        quarantined: quarantined.has(row.id),
        referencedByReflections,
      }
    })
    const reflections = reflectionRows.slice(0, limit).map((row) => {
      const info = evidence.get(row.id) ?? null
      const evidenceRefs = info ? info.evidence : []
      return {
        ...row,
        evidence: evidenceRefs.map((ref) => ({ ref, kind: String(ref).includes(':') ? String(ref).split(':')[0] : 'unknown' })),
        evidenceRefs,
        evidenceSource: info ? info.source : 'unavailable',
      }
    })
    // FR-26: unified, filterable feed for pagination/date grouping. Sleep
    // receipts never join the default diary/reflection list; `kind=sleep`
    // addresses them explicitly and never copies their text.
    const inRange = (ms) => (from === null || (Number(ms) || 0) >= from) && (to === null || (Number(ms) || 0) <= to)
    const allItems = []
    if (kind === null || kind === 'diary') {
      for (const row of diaryRows) {
        if (!inRange(row.created_at)) continue
        allItems.push({ type: 'diary', id: row.id, day: row.day ?? null, createdAt: row.created_at, text: row.text })
      }
    }
    if (kind === null || kind === 'reflection') {
      for (const row of reflectionRows) {
        if (!inRange(row.created_at)) continue
        allItems.push({ type: 'reflection', id: row.id, day: row.day ?? null, createdAt: row.created_at, text: row.text })
      }
    }
    if (kind === 'sleep') {
      try {
        const runs = store.listSleepRuns(subject, { limit: 200, offset: 0 }).items.map(sanitizeSleepReceipt).filter(Boolean)
        for (const receipt of runs) {
          const at = receipt.finishedAt ?? receipt.startedAt ?? null
          if (!inRange(at)) continue
          allItems.push({
            type: 'sleep', runId: receipt.runId, status: receipt.status, createdAt: at,
            newKept: Number(receipt.decisions?.applied?.add ?? receipt.newIds?.length ?? 0) || 0,
            archived: Number(receipt.decisions?.applied?.archive ?? 0) || 0,
            windowStart: receipt.windowStart ?? null, windowEnd: receipt.windowEnd ?? null,
          })
        }
      } catch { /* sleep receipts unavailable: empty feed, no invented rows */ }
    }
    allItems.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    const total = allItems.length
    const items = allItems.slice(offset, offset + limit)
    return {
      subject, limit, offset, kind, from, to, total, items, diary, reflections,
      selfStates: store.listSelfStates(subject),
      retryPending: consolidationRetryInfo(subject),
      quarantine: { event: LEGACY_QUARANTINE_EVENT, diaryIds: [...quarantined].sort(), count: quarantined.size },
      reflectionEvidence: {
        source: 'audit_log:reflection',
        available: evidence.size > 0,
        reflectionsWithEvidence: [...evidence.values()].filter((info) => info.evidence.length > 0).length,
      },
    }
  }

  const expressionFeed = (url) => {
    const subject = readSubjectParam(url)
    const limit = readLimitParam(url)
    const now = Date.now()
    let expressions = []
    let authorizations = []
    try {
      expressions = attachedGovernance.listSubjectExpressions({ subjectId: subject, limit: 1000 })
        .map((row) => ({
          type: 'expression',
          id: row.id,
          action: row.action,
          scope: parseJsonColumn(row.scope_json, {}),
          targets: parseJsonColumn(row.targets_json, []),
          subjectExpression: row.subject_expression ?? null,
          requestedBy: row.requested_by ?? null,
          requestedAt: row.requested_at ?? null,
          respondedAt: row.responded_at ?? null,
          channel: row.channel ?? null,
          reason: row.reason ?? null,
          promptRef: row.prompt_ref ?? null,
          rawResponseRef: row.raw_response_ref ?? null,
          expiresAt: row.expires_at ?? null,
          revokedAt: row.revoked_at ?? null,
          status: entryStatus({ revokedAt: row.revoked_at, expiresAt: row.expires_at, now }),
          isAuthorization: false,
        }))
        .sort((a, b) => (Number(b.requestedAt) || 0) - (Number(a.requestedAt) || 0))
        .slice(0, limit)
    } catch { expressions = [] }
    try {
      authorizations = attachedGovernance.listOwnerAuthorizations({ subjectId: subject, limit })
        .map((row) => ({
          type: 'authorization',
          id: row.authorization_id,
          action: row.action,
          scope: parseJsonColumn(row.scope_json, {}),
          targets: parseJsonColumn(row.targets_json, []),
          decisionCode: row.decision_code ?? null,
          decisionNote: row.decision_note ?? null,
          grantedBy: row.granted_by ?? null,
          grantedAt: row.granted_at ?? null,
          grantorSessionRef: row.grantor_session_ref ?? null,
          grantorEpoch: row.grantor_epoch ?? null,
          expiresAt: row.expires_at ?? null,
          revokedAt: row.revoked_at ?? null,
          expressionRef: row.expression_ref ?? null,
          status: entryStatus({ revokedAt: row.revoked_at, expiresAt: row.expires_at, now }),
          isAuthorization: true,
        }))
        .slice(0, limit)
    } catch { authorizations = [] }
    return {
      subject, limit,
      note: SUBJECT_EXPRESSION_NOTE,
      distinct: { expressionsAreNotAuthorizations: true },
      expressions,
      authorizations,
      counts: { expressions: expressions.length, authorizations: authorizations.length },
    }
  }

  /** Encrypted + signed backup package (never a plaintext .db copy). */
  const writeEncryptedPackage = (label, prefix, reason) => withUiLease(label, async () => {
    const key = readKeyFile(defaultKeyPath)
    const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
    let ledgerSeq = 0
    try { ledgerSeq = Number(readFileSync(join(dirname(effectiveBackupDir), 'ledger.hwm'), 'utf8')) || 0 } catch {}
    mkdirSync(effectiveBackupDir, { recursive: true, mode: 0o700 })
    const result = createLifePackage({
      sourcePath: effectiveDbPath,
      destination: join(effectiveBackupDir, `${prefix}-${Date.now()}.life`),
      encryptionKey: key,
      signingKey,
      ledgerSeq,
      manifest: { subject_id: 'default', reason },
    })
    return {
      ...result,
      path: result.destination,
      checksum: result.manifest?.checksum?.value ?? null,
    }
  })

  const tokenLiteral = JSON.stringify(capability.token).replace(/</g, '\\u003c')
  // v1.0 batch 3 (FR-47; C-23): the 3210「资料」tab exists only when
  // LIFE_DOCS_ENABLED is on (code default 0; the v1.0 deployment sets 1).
  // Documents are a "look" material: there is NO document recall switch.
  const docsUiEnabled = resolveDocsEnabled(process.env)
  const docsTabMarkup = (locale = 'zh') => docsUiEnabled
    ? `      <button class="tab" type="button" role="tab" id="tab-docs" data-tab="docs" aria-controls="panel-docs" aria-selected="false" tabindex="-1" onclick="showTab('docs')">${translate(locale, 'tab.docs')}</button>\n`
    : ''
  const docsPanelMarkup = docsUiEnabled ? `
  <section class="tab-panel" id="panel-docs" data-panel="docs" role="tabpanel" aria-labelledby="tab-docs" hidden>
    <p class="lead">资料：你自己写的文档（笔记、说明书、长期参考）。只在这里由你自己「查」：搜关键词、读、改、看版本、归档或删除——它<b>不会</b>被自动带进对话，也不参与「想起」。正文一律当资料看，不会改变任何设置或授权。</p>
    <div class="card" id="card-docs">
      <div class="card-head"><h2>我的资料</h2><button class="btn btn-sm" type="button" onclick="loadDocs()">刷新资料</button></div>
      <div class="field-row">
        <label class="field-label" for="docSearchInput">搜索资料</label>
        <input id="docSearchInput" type="text" placeholder="搜索资料（关键词，只查你自己的资料）" aria-label="搜索资料">
        <button class="btn" type="button" onclick="searchDocs()">搜索</button>
        <button class="btn btn-sm" type="button" onclick="clearDocSearch()">清除搜索</button>
      </div>
      <div id="docSearchResults" class="viz-cards"></div>
      <div id="docList" class="viz-cards"></div>
      <div id="docEmpty" class="hint"></div>
    </div>
    <div class="card" id="card-doc-editor">
      <div class="card-head"><h2 id="docEditorTitle">新建资料</h2><button class="btn btn-sm" type="button" onclick="resetDocEditor()">清空表单</button></div>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="docTitle">标题</label><input id="docTitle" maxlength="120" placeholder="标题（最多 120 字）"></div>
        <div class="field span-2"><label class="field-label" for="docContent">正文（纯文本 / Markdown；只作资料，不改设置或授权）</label><textarea id="docContent" rows="10" placeholder="在这里写正文…"></textarea></div>
      </div>
      <div class="btn-row"><button class="btn btn-primary" type="button" onclick="saveDoc()">保存资料</button></div>
      <p class="hint">编辑会追加一个新版本：旧版只读保留，可在下面看。保存时若这份资料已被另一处改过（版本不一致），本次不会写入，会提示刷新重读。</p>
      <div id="docVersions" class="hint"></div>
    </div>
    <div class="card" id="card-doc-proposals">
      <div class="card-head"><h2>提议审核（AI 只能提议）</h2><button class="btn btn-sm" type="button" onclick="loadDocProposals()">刷新提议</button></div>
      <p class="hint">AI 或导入进程只能提交「提议」，不会直接改你的资料；只有你点「采纳」才会生成新版本（保留来源标记，不提升信任等级），「拒绝」则留档不生效。</p>
      <div id="docProposalList" class="viz-cards"></div>
      <div id="docProposalEmpty" class="hint"></div>
    </div>
    <details class="fold" id="card-doc-delete">
      <summary>删除资料（C-08 授权；删除后不复活）</summary>
      <p class="hint">删除会从本机清掉这份资料的全部版本、搜索索引、标签和提议，先写一条删除记录（墓碑）；旧备份再导入也不会把它带回来。需要 owner 的 action="deleted" 授权，并显式填写执行会话与 epoch。授权绑定了 targets 时还要填 targets。</p>
      <div class="form-grid">
        <div class="field"><label class="field-label" for="docAuth">owner 授权 ref</label><input id="docAuth" placeholder="owner 授权 ref（action=deleted）"></div>
        <div class="field"><label class="field-label" for="docSession">执行会话</label><input id="docSession" placeholder="执行会话 sessionRef"></div>
        <div class="field"><label class="field-label" for="docEpoch">执行 epoch</label><input id="docEpoch" placeholder="执行 epoch（如 1）"></div>
        <div class="field span-2"><label class="field-label" for="docTargets">targets（逗号分隔）</label><input id="docTargets" placeholder="授权绑定了目标时必填，多个用逗号分隔"></div>
      </div>
      <p class="hint">在每张资料卡的「删除」按钮上操作：第一次点击只是准备，第二次才发送请求（不可撤销）。</p>
    </details>
  </section>
` : ''

  // v1.0 batch 4 (FR-48; C-24): the 8th tab「关联」— confirmed entities,
  // evidence chains, and owner confirm/reject/merge for pending candidates.
  // Confirmed-only display: proposed candidates appear only in the pending
  // list; nothing here is read by recall.
  const graphTabMarkup = (locale = 'zh') => `      <button class="tab" type="button" role="tab" id="tab-graph" data-tab="graph" aria-controls="panel-graph" aria-selected="false" tabindex="-1" onclick="showTab('graph')">${translate(locale, 'tab.graph')}</button>\n`
  const graphPanelMarkup = `
  <section class="tab-panel" id="panel-graph" data-panel="graph" role="tabpanel" aria-labelledby="tab-graph" hidden>
    <p class="lead">关联：确认过的对象（人 / 项目 / 话题 / 组织）和它们之间的关系。只有<b>已确认</b>的才显示在这里；LLM 抽取只会提出「待确认候选」，不会自动入图、不会自动确认或合并。每条边都能回溯到证据。</p>
    <div class="card" id="card-graph">
      <div class="card-head"><h2>已确认的关联</h2><button class="btn btn-sm" type="button" onclick="loadGraph()">刷新关联</button></div>
      <div class="hint" id="graphStatus">尚未读取。</div>
      <h3>实体</h3>
      <div id="graphEntities" class="hint">尚未读取。</div>
      <h3>关系与证据链</h3>
      <div id="graphRelations" class="hint">尚未读取。</div>
      <details class="fold">
        <summary>合并两个已确认实体（需你确认，不自动合并）</summary>
        <p class="hint">合并后：被合并方标记为已合并并指向保留方，别名迁到保留方，旧证据保留，留审计。不会自动发生。</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="graphMergeSource">被合并方</label><select id="graphMergeSource"></select></div>
          <div class="field"><label class="field-label" for="graphMergeTarget">保留方</label><select id="graphMergeTarget"></select></div>
        </div>
        <div class="field-row"><button class="btn btn-sm" type="button" onclick="mergeSelectedGraphEntities()">确认合并</button></div>
      </details>
    </div>
    <div class="card" id="card-graph-candidates">
      <div class="card-head"><h2>待确认候选 <span class="badge badge-muted" id="graphPendingCount">0</span></h2><button class="btn btn-sm" type="button" onclick="loadGraph()">刷新候选</button></div>
      <p class="hint">这些是模型看图后提出的候选（实体 / 关系 / 合并）。候选必须带至少 1 条仍然有效的证据；没有证据的不能确认。与已有已确认边冲突的只会留在这里，不会改写既有边。</p>
      <div id="graphCandidates" class="hint">尚未读取。</div>
    </div>
  </section>
`

  const page = (locale = 'zh') => {
    const tr = (key, params) => translate(locale, key, params)
    return `<!doctype html><html lang="${locale === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${tr('app.title')} · ${tr('app.subtitle')}</title>
<style>
:root{
  color-scheme:light dark;
  --bg:#f4f6fa; --bg-grad:radial-gradient(1100px 480px at 8% -12%, #e3ecff 0%, transparent 62%);
  --surface:#ffffff; --surface-2:#f8fafc; --border:#e2e8f0; --border-strong:#cbd5e1;
  --text:#0f172a; --muted:#64748b; --accent:#2563eb; --accent-2:#1d4ed8; --accent-soft:#dbeafe;
  --ok:#15803d; --ok-soft:#dcfce7; --warn:#b45309; --warn-soft:#fef3c7;
  --danger:#b91c1c; --danger-soft:#fee2e2; --info:#0369a1; --info-soft:#e0f2fe;
  --code-bg:#0b1220; --code-fg:#e2e8f0;
  --shadow:0 1px 2px rgba(15,23,42,.05), 0 10px 30px rgba(15,23,42,.06);
  --radius:16px; --radius-sm:10px;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#0a0e14; --bg-grad:radial-gradient(1100px 480px at 8% -12%, #16233c 0%, transparent 62%);
    --surface:#111823; --surface-2:#0e141d; --border:#1f2a38; --border-strong:#2c3a4d;
    --text:#e6edf3; --muted:#94a3b8; --accent:#60a5fa; --accent-2:#3b82f6; --accent-soft:#172554;
    --ok:#4ade80; --ok-soft:#052e16; --warn:#fbbf24; --warn-soft:#422006;
    --danger:#f87171; --danger-soft:#450a0a; --info:#38bdf8; --info-soft:#082f49;
    --code-bg:#05090f; --code-fg:#dbeafe;
    --shadow:0 1px 2px rgba(0,0,0,.4), 0 16px 40px rgba(0,0,0,.35);
  }
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);background-image:var(--bg-grad);background-attachment:fixed;color:var(--text);
  font:15px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
h1,h2,h3{margin:0;line-height:1.3}
.topbar{position:sticky;top:0;z-index:20;border-bottom:1px solid var(--border);background:var(--surface);
  background:color-mix(in srgb,var(--surface) 88%,transparent);backdrop-filter:saturate(1.4) blur(14px)}
.topbar-inner{max-width:1160px;margin:0 auto;padding:12px 20px 10px;display:flex;flex-direction:column;gap:8px}
.brand-row{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
.brand{display:flex;gap:12px;align-items:center}
.logo{width:40px;height:40px;border-radius:12px;background:linear-gradient(135deg,var(--accent),#8b5cf6);color:#fff;
  display:grid;place-items:center;font-weight:700;font-size:20px;box-shadow:0 6px 16px rgba(37,99,235,.35)}
h1{font-size:18px;letter-spacing:.02em}
.sub{font-weight:500;color:var(--muted);font-size:13px;margin-left:6px}
.tagline{font-size:12px;color:var(--muted);margin-top:2px}
.head-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.summary-grid{display:grid;grid-template-columns:minmax(170px,1.1fr) 150px 1.4fr 1.7fr;gap:10px}
.stat{background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:7px 11px;min-width:0}
.stat-label{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:2px}
.stat-value{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:baseline;gap:4px;font-size:12px;background:var(--surface);border:1px solid var(--border);
  border-radius:999px;padding:1px 9px;color:var(--muted)}
.chip b{color:var(--text);font-variant-numeric:tabular-nums}
.chip-warn{background:var(--warn-soft);border-color:transparent;color:var(--warn);font-weight:600}
.wrap{max-width:1160px;margin:0 auto;padding:20px 20px 60px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);
  padding:18px 20px;margin:0 0 18px}
.card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px}
.card-head h2{font-size:15px;display:flex;align-items:center;gap:8px}
.card-danger{border-color:#fca5a5;box-shadow:0 0 0 1px rgba(185,28,28,.08),var(--shadow)}
.card-danger>summary{color:var(--danger)}
.cols{display:grid;grid-template-columns:1.2fr .8fr;gap:18px;align-items:start}
.cols .card{margin:0 0 18px}
.btn{appearance:none;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);font:inherit;
  font-size:13px;font-weight:600;padding:8px 14px;border-radius:10px;cursor:pointer;
  transition:background .15s,border-color .15s,transform .05s,box-shadow .15s}
.btn:hover{background:var(--surface-2);border-color:var(--accent)}
.btn:active{transform:translateY(1px)}
.btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.btn-primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-primary:hover{background:var(--accent-2);border-color:var(--accent-2)}
.btn-danger{background:var(--danger);border-color:var(--danger);color:#fff}
.btn-danger:hover{filter:brightness(1.08)}
.btn-ghost{border-color:transparent;background:transparent}
.btn-sm{padding:4px 10px;font-size:12px;border-radius:8px}
.btn-row{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
.field{display:flex;flex-direction:column;gap:5px;min-width:0}
.field-label{font-size:12px;color:var(--muted);font-weight:600}
.field-row{display:flex;gap:8px;align-items:center}
.field-row input{flex:1;min-width:0}
.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.span-2{grid-column:span 2}
input:not([type]),input[type=text],input[type=password],input[type=file],select{width:100%;font:inherit;font-size:13px;padding:9px 11px;
  border:1px solid var(--border-strong);border-radius:10px;background:var(--surface);color:var(--text);
  transition:border-color .15s,box-shadow .15s}
input:not([type]):focus,input[type=text]:focus,input[type=password]:focus,select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
input::placeholder{color:var(--muted);opacity:.85}
input[type=checkbox]{width:16px;height:16px;accent-color:var(--accent);vertical-align:-2px}
.check{display:flex;align-items:flex-start;gap:8px;font-size:12px;color:var(--text);margin:12px 0 0}
.muted{color:var(--muted)}
.small{font-size:12px}
.hint{font-size:12px;color:var(--muted);margin:8px 0 0;line-height:1.7}
code{font-family:var(--mono);font-size:12px;background:var(--surface-2);padding:1px 5px;border-radius:6px;border:1px solid var(--border)}
.token-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:10px 0 6px}
.token-label{font-size:12px;color:var(--muted);font-weight:600}
.token{font-family:var(--mono);font-size:12px;background:var(--surface-2);border:1px solid var(--border);padding:7px 10px;
  border-radius:8px;word-break:break-all;flex:1;min-width:160px}
.badge{display:inline-block;max-width:100%;font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;
  border:1px solid transparent;line-height:1.45;white-space:normal;overflow-wrap:anywhere;word-break:break-word}
.badge-ok{background:var(--ok-soft);color:var(--ok)}
.badge-warn{background:var(--warn-soft);color:var(--warn)}
.badge-danger{background:var(--danger-soft);color:var(--danger)}
.badge-info{background:var(--info-soft);color:var(--info)}
.badge-muted{background:var(--surface-2);color:var(--muted);border-color:var(--border)}
/* Long ids / source refs / evidence lists must wrap instead of widening the page. */
.viz-cards,.item,.item-meta,.card,.card-head,.notice,.correction,.conflict,.item-content,.lead,.hint{min-width:0;max-width:100%;overflow-wrap:anywhere}
.item-meta{word-break:break-word}
.card{box-sizing:border-box}
.flash{position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:50;max-width:min(860px,92vw);padding:10px 14px;
  border-radius:12px;font-size:13px;box-shadow:var(--shadow);border:1px solid transparent;white-space:pre-wrap;word-break:break-word}
.flash[hidden]{display:none}
.flash-ok{background:var(--ok-soft);color:var(--ok);border-color:currentColor}
.flash-danger{background:var(--danger-soft);color:var(--danger);border-color:currentColor}
.tabs{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 12px}
.main-tabs{margin:2px 0 0;gap:6px}
.tab{appearance:none;border:1px solid var(--border);background:var(--surface-2);color:var(--text);font:inherit;font-size:12px;
  font-weight:600;padding:7px 12px;border-radius:999px;cursor:pointer;transition:background .15s,border-color .15s}
.tab:hover{border-color:var(--accent)}
.tab:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.tab.active{background:var(--accent);border-color:var(--accent);color:#fff}
.tab-panel[hidden]{display:none}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.modal-backdrop{position:fixed;inset:0;z-index:50;background:rgba(15,23,42,.45);display:grid;place-items:center;padding:20px}
.modal-backdrop[hidden]{display:none}
.modal{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:18px 20px;max-width:520px;width:100%}
.modal:focus{outline:2px solid var(--accent);outline-offset:2px}
.lead{font-size:14px;line-height:1.75;color:var(--text);background:var(--surface);border:1px solid var(--border);
  border-left:4px solid var(--accent);border-radius:12px;padding:12px 16px;margin:0 0 16px}
.terms{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:6px 0 0}
.term{background:var(--surface-2);border:1px solid var(--border);border-radius:10px;padding:8px 10px;font-size:12px;color:var(--muted)}
.term b{color:var(--text)}
details.fold{border:1px solid var(--border);border-radius:var(--radius);padding:12px 16px;background:var(--surface);
  box-shadow:var(--shadow);margin:0 0 16px}
details.fold>summary{cursor:pointer;font-weight:700;font-size:14px;list-style-position:outside}
details.fold>summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
details.fold[open]>summary{margin-bottom:8px}
details.card-danger{border-color:#fca5a5;background:linear-gradient(0deg,var(--danger-soft),var(--danger-soft)) padding-box,var(--surface)}
.viz-cards{display:flex;flex-direction:column;gap:10px;margin-top:10px}
.item{border:1px solid var(--border);border-radius:12px;padding:10px 12px;background:var(--surface-2)}
.item[hidden]{display:none}
.item-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;color:var(--muted);margin-bottom:4px}
.item-content{font-size:14px;white-space:pre-wrap;word-break:break-word}
.item-id{font-family:var(--mono);font-size:11px;color:var(--muted)}
.item-actions{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
.item-editor{margin-top:8px;padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface);
  min-width:0;max-width:100%;box-sizing:border-box}
.item-editor textarea{display:block;width:100%;min-height:90px;font:inherit;font-size:13px;line-height:1.6;padding:8px 10px;
  border:1px solid var(--border-strong);border-radius:10px;background:var(--surface);color:var(--text);
  resize:vertical;overflow-wrap:anywhere;box-sizing:border-box}
.item-editor textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.item-editor-actions{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;align-items:center}
.item-editor-error{font-size:12px;color:var(--danger);margin-top:6px;overflow-wrap:anywhere;word-break:break-word}
.item-editor-error[hidden]{display:none}
.correction{font-size:12px;color:var(--warn);margin-top:6px;padding-top:6px;border-top:1px dashed var(--border)}
.conflict{font-size:12px;color:var(--muted);margin-top:4px}
.notice{font-size:12px;border:1px solid var(--border);border-radius:10px;padding:6px 10px;background:var(--surface-2);
  display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.viz-h{font-size:11px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin:6px 0 2px}
.empty{padding:12px;text-align:center;color:var(--muted);font-size:13px;border:1px dashed var(--border);border-radius:12px}
.raw{margin-top:10px}
.raw summary{cursor:pointer;font-size:12px;color:var(--muted);font-weight:600;padding:4px 0}
.raw summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
pre{font-family:var(--mono);font-size:12px;line-height:1.55;background:var(--code-bg);color:var(--code-fg);padding:12px 14px;
  border-radius:12px;overflow:auto;white-space:pre-wrap;word-break:break-word;max-height:420px;margin:8px 0 0}
pre.out{margin:0;min-height:48px}
@media (prefers-color-scheme:dark){ .card-danger{border-color:#7f1d1d} }
@media (max-width:860px){
  .cols{grid-template-columns:1fr}
  .summary-grid{grid-template-columns:1fr 1fr}
  .form-grid{grid-template-columns:1fr}
  .terms{grid-template-columns:1fr}
  .span-2{grid-column:auto}
}
@media (max-width:560px){
  .summary-grid{grid-template-columns:1fr}
  .wrap{padding:14px 12px 40px}
  .topbar-inner{padding:12px}
  .card{padding:14px}
}
@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *,*::before,*::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important}
}
</style></head><body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-row">
      <div class="brand">
        <div class="logo">生</div>
        <div>
          <h1>${tr('app.title')}<span class="sub">${tr('app.subtitle')}</span></h1>
          <div class="tagline">${tr('app.tagline')}</div>
        </div>
      </div>
      <div class="head-actions">
        <span id="connBadge" class="badge badge-muted">${tr('status.connecting')}</span>
        <span id="retryBadge" class="badge badge-warn" hidden></span>
      </div>
    </div>
    <nav class="tabs main-tabs" role="tablist" aria-label="${tr('a11y.tablistLabel')}">
      <button class="tab active" type="button" role="tab" id="tab-overview" data-tab="overview" aria-controls="panel-overview" aria-selected="true" tabindex="0" onclick="showTab('overview')">${tr('tab.overview')}</button>
      <button class="tab" type="button" role="tab" id="tab-memories" data-tab="memories" aria-controls="panel-memories" aria-selected="false" tabindex="-1" onclick="showTab('memories')">${tr('tab.memories')}</button>
      <button class="tab" type="button" role="tab" id="tab-timeline" data-tab="timeline" aria-controls="panel-timeline" aria-selected="false" tabindex="-1" onclick="showTab('timeline')">${tr('tab.timeline')}</button>
      <button class="tab" type="button" role="tab" id="tab-governance" data-tab="governance" aria-controls="panel-governance" aria-selected="false" tabindex="-1" onclick="showTab('governance')">${tr('tab.governance')}</button>
      <button class="tab" type="button" role="tab" id="tab-maintenance" data-tab="maintenance" aria-controls="panel-maintenance" aria-selected="false" tabindex="-1" onclick="showTab('maintenance')">${tr('tab.maintenance')}</button>
      <button class="tab" type="button" role="tab" id="tab-settings" data-tab="settings" aria-controls="panel-settings" aria-selected="false" tabindex="-1" onclick="showTab('settings')">${tr('tab.settings')}</button>
${docsTabMarkup(locale)}${graphTabMarkup(locale)}    </nav>
  </div>
</header>
<div id="flash" class="flash" hidden></div>
<div id="liveRegion" class="sr-only" role="status" aria-live="polite"></div>
<main class="wrap">
  <section class="tab-panel" id="panel-overview" data-panel="overview" role="tabpanel" aria-labelledby="tab-overview">
    <p class="lead">生命记忆：本地记忆库的管理台。这里能看到 AI 记住了什么、改错或删除记忆，也能做加密备份与恢复。</p>
    <div class="card" id="card-overview">
      <div class="card-head"><h2>状态</h2><button class="btn btn-sm" type="button" onclick="status()">刷新</button></div>
      <div class="summary-grid">
        <div class="stat"><div class="stat-label">数据库</div><div class="stat-value" id="statDb">—</div></div>
        <div class="stat"><div class="stat-label">生命周期</div><div class="stat-value" id="statLifecycle">—</div></div>
        <div class="stat"><div class="stat-label">计数</div><div class="chips" id="statCounts"><span class="muted small">（加载中）</span></div></div>
        <div class="stat"><div class="stat-label">自状态摘要</div><div class="stat-value small clamp" id="statSelf">—</div></div>
      </div>
      <div class="btn-row">
        <button class="btn btn-primary" type="button" onclick="package()">加密备份</button>
        <button class="btn" type="button" onclick="showTab('memories')">查看记忆</button>
        <button class="btn" type="button" onclick="showTab('maintenance')">备份 / 恢复 / 删除</button>
      </div>
      <p class="hint">右上角「反思待重试」表示后台还有没跑完的反思/整合：候选已保留，下次会自动重试，不需要你操作。</p>
    </div>
    <div class="card" id="card-health">
      <div class="card-head"><h2>健康摘要</h2><button class="btn btn-sm" type="button" onclick="loadObservability()">刷新健康摘要</button></div>
      <div class="summary-grid" id="healthStrip"><span class="muted small">（加载中）</span></div>
      <div id="healthGoals" class="hint"></div>
      <div id="healthQuiet" class="notice" hidden></div>
      <div id="healthNotice" class="notice" hidden></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>这个页面能做什么</h2></div>
      <div class="terms">
        <div class="term"><b>记忆</b>：你和 AI 对话中留下的片段，可以搜索、纠错、删除。</div>
        <div class="term"><b>时间线</b>：AI 写的日记、反思和自状态变化（只读）。</div>
        <div class="term"><b>治理</b>：区分「主体表达」和「用户授权」，管理生命周期、生成授权。</div>
        <div class="term"><b>维护</b>：加密备份、校验、从加密包恢复、删除（危险，需授权）。</div>
      </div>
    </div>
  </section>

  <section class="tab-panel" id="panel-memories" data-panel="memories" role="tabpanel" aria-labelledby="tab-memories" hidden>
    <p class="lead">这里是你在和 AI 对话中留下的记忆片段；被纠错过的会显示原值，被隔离的会标出。</p>
    <div class="card" id="card-entries">
      <div class="card-head"><h2>长期记忆</h2><button class="btn btn-sm" type="button" onclick="loadEntries()">刷新长期记忆</button></div>
      <div class="field-row">
        <select id="entryFilter" aria-label="长期记忆筛选" onchange="loadEntries()">
          <option value="all">全部</option>
          <option value="memory_entry">长期记忆</option>
          <option value="episode">原始片段</option>
        </select>
        <button class="btn" type="button" onclick="loadEntries()">筛选</button>
      </div>
      <div id="entryCards" class="viz-cards"></div>
      <div id="entryEmpty" class="hint"></div>
    </div>
    <div class="card" id="card-viz">
      <div class="card-head"><h2>记忆列表</h2><button class="btn btn-sm" type="button" onclick="loadMemories()">刷新记忆</button></div>
      <div class="field-row">
        <input id="memorySearch" type="text" placeholder="搜索记忆内容（关键词）" oninput="filterMemories()">
        <button class="btn" type="button" onclick="filterMemories()">筛选</button>
      </div>
      <p class="hint">白话：<b>候选</b> = AI 提炼、待确认的记忆；<b>纠错</b> = 你改过的记忆（会显示原值）；<b>隔离</b> = 旧数据没有来源标记；<b>不确定</b> = 存在还没解决的冲突。</p>
      <div id="vizCards" class="viz-cards"></div>
    </div>
    <details class="fold" id="card-relationships">
      <summary>关系</summary>
      <p class="hint">这里是系统从对话里归纳的关系印象：对象、一句话摘要、依据条数，以及是否存在不同说法。每条证据只显示类型、日期和极性，不显示原文；可以逐条删除，或按现存证据重建摘要。摘要只是方向性的印象，不是对人的定论。</p>
      <div class="field-row">
        <button class="btn btn-sm" type="button" onclick="loadRelationships()">刷新关系</button>
      </div>
      <details class="raw">
        <summary>高级：C-08 授权（删除关系或证据时必填；授权绑定了 targets 时还要填 targets）</summary>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="relAuth">owner 授权 ref</label><input id="relAuth" placeholder="owner 授权 ref（action=deleted）"></div>
          <div class="field"><label class="field-label" for="relSession">执行会话</label><input id="relSession" placeholder="执行会话 sessionRef"></div>
          <div class="field"><label class="field-label" for="relEpoch">执行 epoch</label><input id="relEpoch" placeholder="执行 epoch（如 1）"></div>
          <div class="field span-2"><label class="field-label" for="relTargets">targets（逗号分隔）</label><input id="relTargets" placeholder="授权绑定了目标时必填，多个用逗号分隔"></div>
        </div>
      </details>
      <div id="relationshipCards" class="viz-cards"></div>
    </details>
    <details class="fold" id="card-self-layers">
      <summary>此刻与近来的我</summary>
      <p class="hint">系统把“此刻的情绪”“近来的状态”“长期的主题”分开记录：每一层都有自己的版本和依据条数，不混在一起，也不显示内部 id。它们都是根据证据推断出来的，不是定论；你可以随时在设置里关闭或清除。</p>
      <div class="field-row">
        <button class="btn btn-sm" type="button" onclick="loadSelfLayers()">刷新</button>
      </div>
      <details class="raw">
        <summary>高级：C-08 授权（删除当下情绪标记时必填；授权绑定了 targets 时还要填 targets）</summary>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="selfAuth">owner 授权 ref</label><input id="selfAuth" placeholder="owner 授权 ref（action=deleted）"></div>
          <div class="field"><label class="field-label" for="selfSession">执行会话</label><input id="selfSession" placeholder="执行会话 sessionRef"></div>
          <div class="field"><label class="field-label" for="selfEpoch">执行 epoch</label><input id="selfEpoch" placeholder="执行 epoch（如 1）"></div>
          <div class="field span-2"><label class="field-label" for="selfTargets">targets（逗号分隔）</label><input id="selfTargets" placeholder="授权绑定了目标时必填，多个用逗号分隔"></div>
        </div>
      </details>
      <div id="selfLayerCards" class="viz-cards"></div>
    </details>
  </section>

  <section class="tab-panel" id="panel-timeline" data-panel="timeline" role="tabpanel" aria-labelledby="tab-timeline" hidden>
    <p class="lead">时间线：AI 写的日记、反思和自状态变化，按时间展示；只读，不会改动任何数据。</p>
    <div class="card" id="card-timeline-filter">
      <div class="card-head"><h2>筛选</h2><span id="timelineTotal" class="hint"></span></div>
      <div class="btn-row">
        <button class="btn btn-sm" type="button" data-tlk="all" onclick="setTimelineKind('all')">全部</button>
        <button class="btn btn-sm" type="button" data-tlk="diary" onclick="setTimelineKind('diary')">日记</button>
        <button class="btn btn-sm" type="button" data-tlk="reflection" onclick="setTimelineKind('reflection')">反思</button>
        <button class="btn btn-sm" type="button" data-tlk="sleep" onclick="setTimelineKind('sleep')">整理</button>
        <button class="btn btn-sm" type="button" onclick="loadTimeline(0, true)">刷新时间线</button>
      </div>
      <div id="timelineGrouped" class="viz-cards"></div>
      <div class="btn-row"><button class="btn btn-sm" id="timelineMore" type="button" onclick="loadTimelineMore()">加载更多</button></div>
    </div>
    <div class="card" id="card-timeline">
      <div class="card-head"><h2>日记 · 反思 · 自状态</h2><button class="btn btn-sm" type="button" onclick="loadTimeline()">刷新时间线</button></div>
      <div id="timelineCards" class="viz-cards"></div>
    </div>
  </section>

  <section class="tab-panel" id="panel-governance" data-panel="governance" role="tabpanel" aria-labelledby="tab-governance" hidden>
    <p class="lead">治理：这里区分「AI 表达了什么」和「你明确授权了什么」；生命周期切换和授权创建也在这里。</p>
    <div class="card" id="card-governance">
      <div class="card-head"><h2>主体表达 / 用户授权</h2><button class="btn btn-sm" type="button" onclick="loadExpressions()">刷新列表</button></div>
      <p class="hint">白话：<b>主体表达</b> = AI 从对话里读到的意愿表达（例如“用户说不要”），它本身不是授权；<b>用户授权</b> = 你（owner）明确签发的授权，高风险操作（删除、恢复、生命周期切换）前必须有它（C-08 授权）。</p>
      <div id="govCards" class="viz-cards"></div>
    </div>
    <div class="cols">
      <div class="card" id="card-lifecycle">
        <div class="card-head"><h2>生命周期</h2><span id="govLifecycle" class="badge badge-info">—</span></div>
        <p class="hint">白话：生命周期决定这个记忆库当前能不能被写入（active 可写，paused 等状态不可写）；<b>epoch</b> = 生命周期代数，每次恢复或切换会变化，用来防止旧请求写进新库。</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="govTo">目标状态</label>
            <select id="govTo">
              <option value="">请选择</option>
              <option value="seed">seed（初始种子）</option>
              <option value="active">active（启用，可写入）</option>
              <option value="paused">paused（暂停写入）</option>
              <option value="archived">archived（归档）</option>
              <option value="retired">retired（停用，高风险）</option>
              <option value="deleted">deleted（删除，高风险）</option>
            </select></div>
          <div class="field"><label class="field-label" for="govReason">原因（可选）</label><input id="govReason" placeholder="例如 用户手动暂停"></div>
        </div>
        <details class="raw"><summary>高级：高风险转换需要 owner 授权绑定（必填）</summary>
          <p class="hint">转回 active（非 seed 状态）、retired 或 deleted 属于高风险操作：必须填写 owner 授权 ref（authorizationRef）、执行会话（sessionRef）和当前 epoch。缺任何一项都不会发送请求，生命周期也不会变。</p>
          <div class="form-grid">
            <div class="field span-2"><label class="field-label" for="govAuth">owner 授权 ref</label><input id="govAuth" placeholder="owner 授权 ref（authorizationRef）"></div>
            <div class="field"><label class="field-label" for="govSession">执行会话</label><input id="govSession" placeholder="执行会话 sessionRef（高风险转换必须显式）"></div>
            <div class="field"><label class="field-label" for="govEpoch">执行 epoch</label><input id="govEpoch" placeholder="执行 epoch（当前生命周期 epoch，如 1）"></div>
          </div>
        </details>
        <div class="btn-row"><button class="btn" type="button" onclick="transitionLifecycle()">切换生命周期</button></div>
        <div class="hint">错误会显示 code 与「下一步」提示；失败时生命周期不会变。</div>
      </div>
      <div class="card" id="card-authorization">
        <div class="card-head"><h2>生成 owner 授权</h2><span class="badge badge-muted">C-08 授权</span></div>
        <p class="hint">白话：<b>C-08 授权</b> = 高风险操作前 owner 的明确授权。删除用 action=deleted，恢复用 action=restore/active，生命周期切换用 action=active 等；UI 不会替你填默认值。</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="authAction">动作 action</label><input id="authAction" placeholder="action，如 deleted"></div>
          <div class="field"><label class="field-label" for="authDecision">decisionCode</label><input id="authDecision" value="owner_request" placeholder="decisionCode，默认 owner_request"></div>
          <div class="field"><label class="field-label" for="authExpires">过期时间 expiresAt</label><input id="authExpires" placeholder="毫秒时间戳或 ISO 时间"></div>
          <div class="field"><label class="field-label" for="authSession">签发会话 grantorSessionRef</label><input id="authSession" placeholder="grantorSessionRef（执行会话）"></div>
          <div class="field"><label class="field-label" for="authEpoch">签发 epoch grantorEpoch</label><input id="authEpoch" placeholder="grantorEpoch（当前 epoch）"></div>
          <div class="field"><label class="field-label" for="authTargets">targets（逗号分隔）</label><input id="authTargets" placeholder="targets：绑定具体目标时必填；不绑定时留空"></div>
          <div class="field span-2"><label class="field-label" for="authScope">scope JSON</label><input id="authScope" placeholder='例如 {"action":"deleted"}'></div>
          <div class="field span-2"><label class="field-label" for="authNote">备注 decisionNote（可选）</label><input id="authNote" placeholder="decisionNote，可选"></div>
        </div>
        <div class="btn-row"><button class="btn btn-primary" type="button" onclick="createAuthorization()">生成 owner 授权</button></div>
        <div class="hint">必填校验：action、未来的 expiresAt、grantorSessionRef、grantorEpoch、scope（JSON 对象）必须显式填写；targets 字段总是发送（逗号分隔，不绑定任何目标时留空）。缺少时页面会提示具体字段且不会发送请求。</div>
      </div>
    </div>
  </section>

  <section class="tab-panel" id="panel-maintenance" data-panel="maintenance" role="tabpanel" aria-labelledby="tab-maintenance" hidden>
    <p class="lead">维护：备份、校验、恢复和删除都集中在这一栏；每块默认折叠，避免误点，危险操作一律标红。</p>
    <div class="card" id="card-backup">
      <div class="card-head"><h2>加密备份与校验</h2><span class="badge badge-ok">建议先做</span></div>
      <p class="hint">白话：<b>加密备份</b> = 把整个本地记忆库打包成一个加密并签名的 .life 文件，不会写明文 .db 副本；<b>校验</b>只读，只检查文件有没有被改动、能不能读取。</p>
      <div class="btn-row">
        <button class="btn btn-primary" type="button" onclick="package()">加密备份</button>
        <button class="btn btn-sm" type="button" onclick="status()">刷新状态</button>
      </div>
      <div class="field">
        <label class="field-label" for="verifyPath">校验备份文件</label>
        <div class="field-row"><input id="verifyPath" placeholder="备份文件路径（.life 或 .db）"><button class="btn" type="button" onclick="verify()">校验</button></div>
        <div class="hint">校验只读：确认文件未被改动、schema 版本可读；不会修改或恢复任何数据。</div>
      </div>
    </div>

    <div class="card" id="card-import-preview">
      <div class="card-head"><h2>${tr('import.preview.title')}</h2></div>
      <p class="hint">导入分两步：先预览（只读，不写任何表），看清会新增/更新/跳过多少条、有哪些冲突；确认时再带 C-08 授权提交。预览绑定本次会话、epoch 与计划摘要，数据有变化就必须重新预览。</p>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="importFile">导入文件（导出的 JSON）</label><input id="importFile" type="file" accept=".json,application/json"></div>
        <div class="field"><label class="field-label" for="importAuth">确认导入：owner 授权 ref（action=imported）</label><input id="importAuth" placeholder="authorizationRef"></div>
        <div class="field"><label class="field-label" for="importSession">执行会话 sessionRef</label><input id="importSession" placeholder="sessionRef"></div>
        <div class="field"><label class="field-label" for="importEpoch">执行 epoch</label><input id="importEpoch" placeholder="epoch"></div>
      </div>
      <div class="btn-row">
        <button class="btn" type="button" onclick="previewImport()">${tr('import.preview.button')}</button>
        <button class="btn btn-primary" type="button" id="importPreviewConfirm" onclick="openImportDialog()" disabled>${tr('import.preview.confirm')}</button>
      </div>
      <div id="importPreviewSummary" class="hint" role="status" aria-live="polite">${tr('import.preview.summary')}</div>
    </div>

    <details class="fold" id="restoreDetails">
      <summary>从加密包恢复（恢复到新路径，不覆盖现有库）</summary>
      <p class="hint">白话：把 .life 加密包解到一个新的 db 路径。必须先在「治理」里生成 owner 授权；高风险绑定（授权 ref / 执行会话 / epoch / 人工锚点确认）放在「高级」里，仍然必填。</p>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="rPackage">LifePackage</label><input id="rPackage" placeholder="LifePackage .life 路径"></div>
        <div class="field span-2"><label class="field-label" for="rTarget">新目标 db 路径</label><input id="rTarget" placeholder="新目标 db 路径（必须不存在）"></div>
        <div class="field"><label class="field-label" for="rLedger">治理账本链 entries JSON</label><input id="rLedger" placeholder="治理账本链 entries JSON 路径"></div>
        <div class="field"><label class="field-label" for="rHwm">HWM anchor</label><input id="rHwm" placeholder="HWM anchor 路径"></div>
      </div>
      <details class="raw" open>
        <summary>高级：C-08 授权绑定与人工锚点确认（必填）</summary>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="rAuth">owner 授权 ref</label><input id="rAuth" placeholder="owner 授权 ref（authorizationRef）"></div>
          <div class="field"><label class="field-label" for="rSession">执行会话</label><input id="rSession" placeholder="执行会话 sessionRef（restore 必须显式）"></div>
          <div class="field"><label class="field-label" for="rEpoch">执行 epoch</label><input id="rEpoch" placeholder="执行 epoch（当前生命周期 epoch，如 1）"></div>
        </div>
        <label class="check"><input type="checkbox" id="rAck"> 人工离线审计确认（HWM 锚点为 file / 非可信锚点时恢复必须显式勾选，否则返回 RESTORE_ANCHOR_UNTRUSTED）</label>
      </details>
      <div class="btn-row"><button class="btn btn-primary" type="button" onclick="restorePackage()">恢复包</button></div>
      <div class="hint">必填校验：LifePackage、新目标 db 路径、治理账本 entries、HWM anchor、owner 授权 ref、执行会话、执行 epoch 都必须填写；授权需与 sessionRef、epoch 一致，否则服务端拒绝且目标库不会被写入。</div>
    </details>

    <details class="fold card-danger" id="deleteDetails">
      <summary>删除（危险区 · 不可撤销）</summary>
      <p class="hint">白话：删除会先写一条删除记录（tombstone），再清理本机副本；DSH / 模型服务商那边的副本不受本页控制，本页不会宣称已彻底删除。</p>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="del">要删除的 db 路径</label><input id="del" placeholder="要删除的 db 路径"></div>
      </div>
      <details class="raw" open>
        <summary>高级：C-08 授权绑定（必填）</summary>
        <div class="form-grid">
          <div class="field span-2"><label class="field-label" for="dAuth">owner 授权 ref</label><input id="dAuth" placeholder="owner 授权 ref（action=deleted 的 authorizationRef）"></div>
          <div class="field"><label class="field-label" for="dSession">执行会话</label><input id="dSession" placeholder="执行会话 sessionRef（删除必须显式）"></div>
          <div class="field"><label class="field-label" for="dEpoch">执行 epoch</label><input id="dEpoch" placeholder="执行 epoch（当前生命周期 epoch，如 1）"></div>
        </div>
      </details>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="delConfirm">确认文本（输入 DELETE）</label><input id="delConfirm" placeholder="输入 DELETE 确认" autocomplete="off"></div>
      </div>
      <div class="btn-row">
        <button class="btn btn-danger" id="delBtn" type="button" onclick="del()">删除</button>
        <button class="btn" type="button" onclick="cancelDelete()">取消</button>
      </div>
      <div class="hint">必填授权：owner 授权 action=deleted 且 scope 覆盖 {"action":"deleted"}；执行会话与 epoch 必须显式；先在「确认文本」里输入 DELETE，再点「删除」→ 按钮变成「确认删除（不可撤销）」后点第二次才会发送请求；点「取消」不会发送任何请求。失败时显示 code 与「下一步」，数据不会被半删。</div>
    </details>

    <div class="card" id="card-out">
      <div class="card-head"><h2>原始输出</h2><button class="btn btn-ghost btn-sm" type="button" onclick="clearOut()">清空</button></div>
      <details class="raw"><summary>原始 JSON（操作结果 / 技术排查用）</summary><pre id="out" class="out">（操作结果会显示在这里）</pre></details>
      <details class="raw"><summary>原始只读视图（技术排查用）</summary><pre id="vizOut"></pre></details>
    </div>
  </section>

  <section class="tab-panel" id="panel-settings" data-panel="settings" role="tabpanel" aria-labelledby="tab-settings" hidden>
    <p class="lead">设置：连接、配对和高级说明都在这里，默认折叠；日常使用不用改。</p>
    <!-- Audit v1.0 UX P1-5 (lead decision): the 3210 interface is Chinese-only
         for now. The zh/en dictionary and ui-settings.locale stay as an
         internal capability (POST /api/settings/locale still persists it);
         no English switch is shown until the full translation lands. -->
    <div class="card" id="card-quiet-organize">
      <div class="card-head"><h2>安静整理与语义索引</h2><button class="btn btn-sm" type="button" onclick="refreshSettings()">刷新</button></div>
      <div class="notice" id="quietNotice" hidden>
        <b>安静整理知情提示</b>
        <p>安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。</p>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" type="button" onclick="enableQuietOrganize()">开启安静整理</button>
          <button class="btn btn-sm" type="button" onclick="quietOffFromNotice()">一键关闭</button>
        </div>
      </div>
      <details class="fold" id="quietNoticeArchive">
        <summary>回看「安静整理」知情告知</summary>
        <p class="hint">安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。点「开启安静整理」即记下你已读过这份告知并同时开启。</p>
      </details>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="quietEnabled" disabled onchange="saveQuietOrganize(this.checked)"> 开启安静整理</label>
        <button class="btn btn-sm" type="button" onclick="quietOffFromNotice()">一键关闭</button>
      </div>
      <div class="hint" id="quietStatus">尚未读取状态。</div>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="embedEnabled" onchange="saveEmbedEnabled(this.checked)"> 开启语义索引</label>
        <button class="btn btn-sm" type="button" onclick="quietDryRun()">试运行</button>
        <button class="btn btn-sm" type="button" onclick="quietRunNow()">立即整理一次</button>
        <button class="btn btn-sm" type="button" onclick="rebuildIndex()">重建索引</button>
      </div>
      <div class="hint">试运行不会改动任何数据。</div>
      <div class="hint" id="embedStatus">语义索引：未知</div>
      <div class="field-row">
        <label class="field-label" for="turnTailMode">回合记忆栏</label>
        <select id="turnTailMode" aria-label="回合记忆栏显示方式" onchange="saveTurnTailMode()">
          <option value="silent">静默（默认，不显示）</option>
          <option value="transparent">显示“带入了 N 条旧记忆”</option>
          <option value="off">关闭</option>
        </select>
      </div>
      <div class="hint" id="turnTailStatus"></div>
    </div>
    <div class="card" id="card-context">
      <div class="card-head"><h2>情境激活</h2><button class="btn btn-sm" type="button" onclick="refreshContextCard()">刷新</button></div>
      <p class="hint">白话：每条记忆可以带几个轻量标签（话题 / 对象 / 场景 / 状态 / 时段）。每轮它会和你说的话对一对，对得上就排得靠前一点——<b>只加分，不扣分，也从不把哪条记忆藏起来</b>。关掉这个开关就走回旧办法，效果和以前一样。</p>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="contextEnabled" onchange="saveContextSwitch('enabled', this.checked)"> 开启情境激活（按标签微调“想起”的顺序）</label>
        <label class="check"><input type="checkbox" id="contextAutotag" onchange="saveContextSwitch('autotag', this.checked)"> 开启自动打标（只用规则，不调模型）</label>
      </div>
      <div class="notice" id="contextNotice" hidden>
        <b>关于自动打标的一次性告知</b>
        <p>自动打标只做四件事：从你写过的话里认出词表里的话题、已确认的对象名、明确的场景，以及写下时的时段（早晨/上午/下午/晚上/深夜）。它<b>不调用模型、不联网</b>，只是在本机给记忆加一个小标签。每条的标签来源会标出来（“你加的”或“自动标记”），你随时可以一键去掉。</p>
        <p>你点了下面的「我知道了」之前，不会写任何自动标签；关掉开关后自动打标立即停止，已经写下的自动标签会保留，也可以在这里一键清除（只清自动标签，不删原文，留审计）。</p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackContextNotice()">我知道了</button></div>
      </div>
      <div class="hint" id="contextWeights"></div>
      <div class="hint" id="contextStatus">尚未读取状态。</div>
      <div class="field-row">
        <button class="btn btn-sm" type="button" onclick="clearAutoContextTags()">清除自动标签</button>
      </div>
      <details class="fold">
        <summary>「不再提起 / 隐私」清单（唯一会真正拦下回忆的标记）</summary>
        <p class="hint">只影响回忆与导出，<b>不删原文</b>：设了「不再主动提起」的记忆不会再被自动带入对话（仍保留，随导出）；设了「隐私隐藏」的记忆默认不随导出。解除需要 C-08 授权（在「维护」页「删除（危险区）」的「高级：C-08 授权绑定」里填 owner 授权 ref、执行会话与 epoch，action=deleted）。</p>
        <div id="guardItems" class="hint">尚未读取。</div>
      </details>
    </div>
    <div class="card" id="card-graph-extraction">
      <div class="card-head"><h2>图谱抽取（LLM，默认关闭）</h2><button class="btn btn-sm" type="button" onclick="refreshGraphCard()">刷新</button></div>
      <p class="hint">开启后，后台每 5 分钟最多看一次新内容，把最近的经历与资料摘录发给云端模型，<b>只产出待确认的候选</b>；不会自动入图、不会自动确认或合并。它不在对话/回忆主路径里。关掉开关后下一轮立即 0 调用。</p>
      <div class="notice" id="graphNotice" hidden>
        <b>一次性披露（按当前 provider / 模型）</b>
        <p id="graphNoticeText"></p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackGraphNotice()">我已读过，开启图谱抽取</button></div>
      </div>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="graphExtractionEnabled" disabled onchange="saveGraphExtractionSwitch(this.checked)"> 开启图谱抽取（受 EgressGate / 每日 ≤2 次预算 / 一次性披露约束）</label>
        <button class="btn btn-sm" type="button" onclick="runGraphExtractNow()">立即抽取一次</button>
      </div>
      <div class="hint" id="graphExtractionStatus">尚未读取状态。</div>
      <div class="hint" id="graphExtractionGates"></div>
    </div>
    <div class="card" id="card-processes">
      <div class="card-head"><h2>关于我的推断</h2><button class="btn btn-sm" type="button" onclick="refreshProcessSettings()">刷新</button></div>
      <div class="notice" id="processesNotice">
        <b>先读这段，再决定要不要开启</b>
        <p>系统会根据你的对话做几件很轻的“推断”：记下此刻的情绪标记、对某些关系的印象，以及“此刻与近来的我”的三层自我状态。它们只写在本机的这本记忆库里，不会发给模型服务商，也不改动你亲口说过的事实记忆。</p>
        <p>写在哪里：本机的「情绪标记」「关系与证据」「自我状态」三处；你可以在这页随时一键关闭，或在下面「清除全部推断」一键清掉。关闭只停未来，不撤销已经写下的；清除会留下一条审计记录（不保存原文）。</p>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" type="button" id="processEnableBtn" onclick="enableProcesses()">开启</button>
          <button class="btn btn-sm" type="button" onclick="disableProcesses()">一键关闭</button>
        </div>
      </div>
      <details class="fold" id="processesNoticeArchive">
        <summary>回看「关于我的推断」告知</summary>
        <p class="hint">系统会根据你的对话做几件很轻的“推断”：记下此刻的情绪标记、对某些关系的印象，以及“此刻与近来的我”的三层自我状态。它们只写在本机的这本记忆库里，不会发给模型服务商，也不改动你亲口说过的事实记忆。</p>
        <p class="hint">写在哪里：本机的「情绪标记」「关系与证据」「自我状态」三处；你可以在这页随时一键关闭，或在下面「清除全部推断」一键清掉。关闭只停未来，不撤销已经写下的；清除会留下一条审计记录（不保存原文）。</p>
      </details>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="processesEnabled" disabled onchange="saveProcessesSwitch(this.checked)"> 开启情绪/关系/元认知/叙事/习惯这些轻量整理</label>
        <label class="check"><input type="checkbox" id="heartbeatEnabled" disabled onchange="saveHeartbeatSwitch(this.checked)"> 开启定时牵挂（心跳）</label>
        <label class="check"><input type="checkbox" id="usedWritebackEnabled" onchange="saveUsedWriteback(this.checked)"> 记录“旧记忆被提到过”（弱信号，独立开关）</label>
      </div>
      <div class="hint" id="processStatus">尚未读取状态。</div>
      <div id="processItems" class="hint"></div>
      <details class="fold">
        <summary>清除全部推断（不可撤销）</summary>
        <p class="hint">清除会删掉本机的情绪标记、关系证据、过程回执/队列、习惯影子行，并把关系摘要清空、三层自我状态清掉（旧日记/反思等叙述保留）；已清除的推断不会再被旧包导入带回。需要 C-08 授权（action=deleted）。</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="pAuth">owner 授权 ref</label><input id="pAuth" placeholder="owner 授权 ref（action=deleted）"></div>
          <div class="field"><label class="field-label" for="pSession">执行会话</label><input id="pSession" placeholder="执行会话 sessionRef"></div>
          <div class="field"><label class="field-label" for="pEpoch">执行 epoch</label><input id="pEpoch" placeholder="执行 epoch（如 1）"></div>
          <div class="field span-2"><label class="field-label" for="pTargets">targets（逗号分隔）</label><input id="pTargets" placeholder="授权绑定了目标时必填，多个用逗号分隔"></div>
        </div>
        <div class="field-row">
          <button class="btn btn-danger btn-sm" type="button" onclick="purgeInferencesFromUi()">清除全部推断</button>
        </div>
      </details>
    </div>
    <div class="card" id="card-habit-shadows">
      <div class="card-head"><h2>影子习惯（仅记录）</h2><button class="btn btn-sm" type="button" onclick="loadHabitShadows()">刷新</button></div>
      <p class="hint">这些只是记录下来的固定模式（触发 → 做法），不参与决策、排序、注入或授权，也不会自动执行；可以在 DSH「生命记忆」面板里清除。</p>
      <div id="habitShadows" class="hint">尚未读取。</div>
    </div>
    <details class="fold" id="settingsToken">
      <summary>本地能力 token（配对用）</summary>
      <p class="hint">API 需要本地能力 token；本页已自动携带，不用手动输入。DSH「生命记忆」面板在本机会自动配对（服务端只对回环来源发放 token）；只有自动配对失败时，才需要从本页复制后粘贴过去。</p>
      <div class="token-row">
        <span class="token-label">本地能力 token</span>
        <code id="tokenText" class="token"></code>
        <button class="btn" type="button" onclick="copyToken()">复制 token</button>
      </div>
      <p class="hint">配对说明：打开 DSH 设置里的「生命记忆」面板 →「连接」→ 粘贴这个 token → 点「配对并连接」。token 只保存在该浏览器的 localStorage，请求带 x-life-ui-token；没有免 token 模式。</p>
    </details>
    <details class="fold">
      <summary>服务地址与端口</summary>
      <p class="hint">本页只监听本机回环地址 127.0.0.1:3210，外部机器访问不到。非浏览器调用：启动时用 <code>--token &lt;token，至少16字符&gt;</code> 或环境变量 <code>LIFE_UI_TOKEN</code> 指定 token，请求带 <code>x-life-ui-token</code> 头；未指定时每个进程随机生成并在启动日志打印。</p>
    </details>
    <details class="fold">
      <summary>数据库路径</summary>
      <p class="hint">当前数据库：<code id="settingsDb">—</code>（同一路径也显示在「概览」的数据库状态卡里）。备份与恢复写入的路径以每次操作的输入为准。</p>
    </details>
    <details class="fold">
      <summary>刷新与重试策略</summary>
      <p class="hint">页面不会自动轮询，点「刷新」或切换分栏时重新读取状态。后台反思/整合失败会记录「反思待重试」，候选会保留，下次自动重试，不需要你操作。</p>
    </details>
    <details class="fold">
      <summary>危险操作与 C-08 授权</summary>
      <p class="hint">删除、恢复、生命周期切换属于高风险操作：需要 owner 的明确授权（C-08 授权），并显式提供 authorizationRef、sessionRef 与当前 epoch。页面不会代填默认值；缺少任何一项都会被拒绝且数据不变。</p>
    </details>
  </section>${docsPanelMarkup}${graphPanelMarkup}
  <div class="modal-backdrop" id="importDialog" role="dialog" aria-modal="true" aria-labelledby="importDialogTitle" hidden>
    <div class="modal">
      <h2 id="importDialogTitle">${tr('import.preview.confirm')}</h2>
      <p id="importDialogBody" class="hint">${tr('import.preview.summary')}</p>
      <div class="btn-row">
        <button class="btn" type="button" id="importDialogCancel" onclick="closeImportDialog()">${tr('common.cancel')}</button>
        <button class="btn btn-primary" type="button" id="importDialogConfirm" onclick="commitImport()">${tr('import.preview.confirm')}</button>
      </div>
    </div>
  </div>
</main>
<script>
const TOKEN = ${tokenLiteral};
// v1.0 FR-43 / audit UX P1-2: enum → Chinese maps come from context.mjs so
// the page and the API share one source of truth (state / time_band values).
const CONTEXT_STATE_LABELS = ${JSON.stringify(STATE_LABELS)};
const CONTEXT_TIME_BAND_LABELS = ${JSON.stringify(TIME_BAND_LABELS)};
const out = document.getElementById('out');
const vizOut = document.getElementById('vizOut');
const vizCards = document.getElementById('vizCards');
const flashBox = document.getElementById('flash');
const liveRegion = document.getElementById('liveRegion');
let flashTimer = null;
let currentLifecycleState = null;
function flash(text, kind) {
  flashBox.textContent = String(text);
  flashBox.className = 'flash ' + (kind === 'ok' ? 'flash-ok' : 'flash-danger');
  flashBox.hidden = false;
  // FR-51: assistive tech gets the same status message (polite, never focus-moving).
  if (liveRegion) liveRegion.textContent = String(text);
  if (flashTimer) clearTimeout(flashTimer);
  if (kind === 'ok') flashTimer = setTimeout(function () { flashBox.hidden = true; }, 4000);
}
function clearFlash() {
  if (flashTimer) { clearTimeout(flashTimer); flashTimer = null }
  flashBox.hidden = true;
  flashBox.textContent = '';
}
function show(v) { out.textContent = typeof v === 'string' ? v : JSON.stringify(v, null, 2) }
function clearOut() { out.textContent = '（操作结果会显示在这里）' }
const vizShow = (text) => { vizOut.textContent = text };
const fmtTime = (ms) => { const n = Number(ms); return Number.isFinite(n) ? new Date(n).toLocaleString() : String(ms) };
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function clearNode(node) { while (node.firstChild) node.removeChild(node.firstChild) }
function badge(text, kind) { return el('span', 'badge badge-' + (kind || 'muted'), text) }
function errorText(error) {
  return (error && error.message ? error.message : String(error))
    + (error && error.code ? ' [' + error.code + ']' : '')
    + (error && error.hint ? ' ｜ 下一步：' + error.hint : '');
}
document.getElementById('tokenText').textContent = TOKEN;
async function copyToken() {
  // Receipt is the toast only: a copied-token note must not sit forever in the
  // raw JSON result box (it is not an operation result), and the toast fades.
  try { await navigator.clipboard.writeText(TOKEN); flash('token 已复制，可直接粘贴到「生命记忆」面板的「连接」里', 'ok') }
  catch (error) { show('自动复制失败，请手动选择 token 文本'); flash('自动复制失败，请手动选择 token 文本后复制', 'danger') }
}
async function call(path, method = 'GET', payload) {
  try {
    const r = await fetch(path, {
      method: method,
      headers: { 'content-type': 'application/json', 'x-life-ui-token': TOKEN },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      cache: 'no-store',
      credentials: 'omit',
    });
    let data = null;
    try { data = await r.json() } catch (error) { data = null }
    show(data === null ? ('HTTP ' + r.status) : data);
    if (!r.ok) {
      const message = data && data.error ? data.error : ('HTTP ' + r.status);
      const code = data && data.code ? ' [' + data.code + ']' : '';
      flash('失败：' + message + code + (data && data.hint ? ' ｜ 下一步：' + data.hint : ''), 'danger');
    } else {
      flash('已完成：' + path, 'ok');
    }
    return data;
  } catch (error) {
    flash('无法连接本地 life 服务（127.0.0.1:3210）；请确认服务已启动后重试。', 'danger');
    // Audit v1.0 (UX P2-10): raw network/SyntaxError messages can carry paths
    // or internals — log them, show fixed Chinese copy to the owner.
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('life-ui request failed:', error);
    }
    show('请求失败：连接本地 life 服务失败，请确认服务已启动后重试。');
  }
}
const value = (id) => document.getElementById(id).value.trim();
async function getJson(path) {
  const r = await fetch(path, {
    headers: { 'content-type': 'application/json', 'x-life-ui-token': TOKEN },
    cache: 'no-store',
    credentials: 'omit',
  });
  let data = null;
  try { data = await r.json() } catch (error) { data = null }
  if (!r.ok) {
    const failure = new Error(data && data.error ? data.error : ('HTTP ' + r.status));
    failure.code = data && data.code ? data.code : null;
    failure.hint = data && data.hint ? data.hint : null;
    failure.details = data && data.details ? data.details : null;
    throw failure;
  }
  return data;
}
function renderStatus(s, lifecycle) {
  if (!s || typeof s !== 'object') return;
  const conn = document.getElementById('connBadge');
  if (s.ok === false) { conn.className = 'badge badge-danger'; conn.textContent = '服务异常' }
  else { conn.className = 'badge badge-ok'; conn.textContent = '已连接' }
  const dbNode = document.getElementById('statDb');
  dbNode.textContent = s.db || '—'; dbNode.title = s.db || '';
  const dbSetting = document.getElementById('settingsDb');
  if (dbSetting) dbSetting.textContent = s.db || '—';
  currentLifecycleState = lifecycle && lifecycle.state ? lifecycle.state : null;
  const lifecycleText = lifecycle && lifecycle.state
    ? (lifecycle.state + ' · epoch ' + lifecycle.epoch) : '—';
  document.getElementById('statLifecycle').textContent = lifecycleText;
  const govLifecycle = document.getElementById('govLifecycle');
  if (govLifecycle) {
    govLifecycle.textContent = lifecycle && lifecycle.state
      ? (lifecycle.state + ' · epoch ' + lifecycle.epoch) : '—';
  }
  const counts = s.counts || {};
  const labels = [
    ['episodes', '经历'], ['encoding_candidates', '候选'], ['diary_entries', '日记'],
    ['reflections', '反思'], ['self_state_versions', '自状态'], ['prospective_items', '前瞻'], ['recall_traces', '召回'],
    ['relationships', '关系'], ['affect_markers', '情绪'], ['relationship_evidence', '关系证据'], ['process_runs', '过程回执'],
  ];
  const chips = document.getElementById('statCounts');
  clearNode(chips);
  for (const pair of labels) {
    if (counts[pair[0]] === undefined) continue;
    const chip = el('span', 'chip');
    chip.appendChild(el('b', null, counts[pair[0]]));
    chip.appendChild(document.createTextNode(' ' + pair[1]));
    chips.appendChild(chip);
  }
  if (chips.childNodes.length === 0) chips.appendChild(el('span', 'muted small', '（无计数）'));
  document.getElementById('statSelf').textContent = s.selfState ? s.selfState : '（暂无自状态）';
  const pending = s.retryPending && typeof s.retryPending === 'object'
    ? Number(s.retryPending.count || 0) : Number(s.retryPending || 0);
  const retryBadge = document.getElementById('retryBadge');
  if (pending > 0) {
    retryBadge.hidden = false;
    retryBadge.textContent = '反思待重试：' + pending;
    const chip = el('span', 'chip chip-warn', '反思待重试：' + pending);
    chip.title = '后台反思/整合上一轮未完成，候选已保留，下次自动重试';
    chips.appendChild(chip);
  } else {
    retryBadge.hidden = true;
    retryBadge.textContent = '';
  }
}
let currentTimelineKind = 'all';
let currentTimelineCount = 0;
let peekCandidatesOpen = false;
function quietStatusText(status) {
  if (status === 'succeeded') return '已完成';
  if (status === 'failed') return '上次未完成，下次会自动再试';
  if (status === 'fallback') return '已完成（保守模式）';
  if (status === 'running') return '正在整理';
  return status ? String(status) : '还没有整理记录';
}
// B9 (v0.8 audit): "昨晚" is only true when the last receipt finished on the
// local calendar day before today; otherwise show the actual date (or hide).
function localDateKey(ts) {
  const d = new Date(Number(ts));
  if (!Number.isFinite(d.getTime())) return '';
  const p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function quietRunLabel(ts) {
  const at = Number(ts);
  if (!Number.isFinite(at) || at <= 0) return '上次安静整理';
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return localDateKey(at) === localDateKey(yesterday.getTime()) ? '昨晚安静整理' : '上次安静整理：' + localDateKey(at);
}
function embedStatusText(status) {
  if (status === 'ready') return '可用';
  if (status === 'rebuilding') return '正在重建';
  if (status === 'rebuild_required') return '需要重建索引';
  if (status === 'disabled') return '未启用';
  return status ? String(status) : '未知';
}
async function loadObservability() {
  const strip = document.getElementById('healthStrip');
  if (!strip) return;
  try {
    const data = await getJson('/api/observability');
    clearNode(strip);
    const embed = data.embed || {};
    const backup = data.backup || {};
    const budget = data.budget || {};
    const selfState = data.selfState || {};
    const traces = data.traces || {};
    const quiet = data.quietOrganize || {};
    const processes = data.processes || {};
    const heartbeat = data.heartbeat || {};
    const usageSignal = data.usageSignal || {};
    const coverage = embed.coverage === null || embed.coverage === undefined ? null : Math.round(Number(embed.coverage) * 100) + '%';
    const cells = [
      ['上次备份', backup.lastAt ? fmtTime(backup.lastAt) + (backup.ok === false ? '（未完成）' : '') : '未知'],
      ['24h 预算余量', budget.calls === null || budget.calls === undefined ? '未知' : ('已用 ' + budget.calls + ' / ' + (budget.cap === null || budget.cap === undefined ? '未知' : budget.cap) + ' 次')],
      ['自状态 token', selfState.tokens === null || selfState.tokens === undefined ? ('— / ' + (selfState.cap || '未知')) : (selfState.tokens + ' / ' + selfState.cap)],
      ['反思待重试', traces.pendingAudit === null || traces.pendingAudit === undefined ? '未知' : String(traces.pendingAudit)],
      ['安静整理', quiet.lastStatus ? quietStatusText(quiet.lastStatus) : '还没有整理记录'],
      ['过程运行', typeof processes.enabled === 'boolean' ? (processes.enabled ? '已开启' : '已关闭') : '未知'],
      ['心跳', heartbeat.lastTickAt ? fmtTime(heartbeat.lastTickAt) + (heartbeat.ok === false ? '（异常）' : '') + (heartbeat.nextBucket ? ' · 下次 ' + fmtTime(heartbeat.nextBucket) : '') : '未知'],
      ['使用信号（今日）', usageSignal.signalsToday === null || usageSignal.signalsToday === undefined ? '未知' : String(usageSignal.signalsToday)],
      ['语义索引：' + (coverage === null ? '未知' : coverage), embed.status ? embedStatusText(embed.status) : '未知'],
    ];
    for (let i = 0; i < cells.length; i++) {
      const cell = el('div', 'stat');
      cell.appendChild(el('div', 'stat-label', cells[i][0]));
      cell.appendChild(el('div', 'stat-value', cells[i][1]));
      strip.appendChild(cell);
    }
    const quietBox = document.getElementById('healthQuiet');
    if (quietBox) {
      clearNode(quietBox);
      let quietLine = null;
      if (quiet.lastStatus === 'failed') {
        quietLine = '上次安静整理未完成，下次会自动再试';
      } else if (quiet.newKept !== null && quiet.newKept !== undefined && data.sleep && data.sleep.receipt) {
        quietLine = quietRunLabel(quiet.lastRunAt) + '：新留下 ' + quiet.newKept + ' 条，归档 ' + (quiet.archived === null || quiet.archived === undefined ? 0 : quiet.archived) + ' 条';
      }
      if (quietLine === null) {
        quietBox.hidden = true;
      } else {
        quietBox.hidden = false;
        quietBox.appendChild(document.createTextNode(quietLine + ' '));
        // B10 (FR-28): the overview quiet-organize row can always be turned off
        // directly, without opening the settings tab.
        const quietOffBtn = document.createElement('button');
        quietOffBtn.type = 'button';
        quietOffBtn.className = 'btn btn-sm';
        quietOffBtn.textContent = '直接关';
        quietOffBtn.onclick = function () { quietOffFromNotice(); };
        quietBox.appendChild(quietOffBtn);
      }
    }
    const goalsBox = document.getElementById('healthGoals');
    if (goalsBox) {
      clearNode(goalsBox);
      const goals = data.goals && Array.isArray(data.goals.items) ? data.goals.items : [];
      if (goals.length > 0) {
        goalsBox.appendChild(el('b', null, '未完的愿望：'));
        goalsBox.appendChild(document.createTextNode(goals.map(function (g) { return g.content; }).join('；')));
      }
    }
    const noticeBox = document.getElementById('healthNotice');
    if (noticeBox) {
      const seen = data.sleep && data.sleep.noticeSeen === true;
      // Audit v1.0 UX P2-6: show the disclosure whenever it has not been
      // acknowledged, matching the DSH panel and the settings card (do not
      // hide it just because quiet organize is currently off).
      if (!seen) {
        noticeBox.hidden = false;
        noticeBox.textContent = '安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。';
      } else {
        noticeBox.hidden = true;
        noticeBox.textContent = '';
      }
    }
  } catch (error) {
    clearNode(strip);
    strip.appendChild(el('span', 'muted small', '健康摘要暂时不可用：' + errorText(error)));
    // Stale notices from the last successful read would otherwise stay on
    // screen under the error line (e.g. an already-acknowledged 安静整理 notice).
    for (const id of ['healthQuiet', 'healthNotice', 'healthGoals']) {
      const node = document.getElementById(id);
      if (node) { clearNode(node); node.hidden = true; }
    }
  }
}
function setTimelineKind(kind) {
  currentTimelineKind = ['diary', 'reflection', 'sleep'].indexOf(kind) >= 0 ? kind : 'all';
  const btns = document.querySelectorAll('[data-tlk]');
  for (let i = 0; i < btns.length; i++) {
    const active = (kind === 'all' ? 'all' : currentTimelineKind) === btns[i].getAttribute('data-tlk');
    btns[i].className = active ? 'btn btn-sm btn-primary' : 'btn btn-sm';
  }
  loadTimeline();
}
async function loadTimeline() {
  const grouped = document.getElementById('timelineGrouped');
  if (grouped) clearNode(grouped);
  return loadTimelinePage(0);
}
async function loadTimelineMore() {
  return loadTimelinePage(currentTimelineCount);
}
function entrySourceText(item) {
  if (item.type === 'memory_entry') return item.tier === 'core' ? '核心记忆' : '长期记忆';
  return '原始片段';
}
// Audit v1.0 UX P1-2: an evidence/source row shows a Chinese kind, not the
// stored role / enum token (user, episode, ...).
function sourceKindLabel(kind) {
  const map = {
    user: '你', assistant: 'AI', system: '系统', episode: '对话片段', diary: '日记',
    reflection: '反思', sleep: '安静整理', import: '导入', memory_entry: '长期记忆',
  };
  return map[kind] || '片段';
}
function renderEntryCard(item, box) {
  const card = el('article', 'item');
  const meta = el('div', 'item-meta');
  meta.appendChild(el('span', 'item-id', entrySourceText(item)));
  meta.appendChild(el('span', null, (item.kind || '记忆') + ' · ' + fmtTime(item.created_at)));
  if (item.core) meta.appendChild(badge('核心', 'info'));
  // v1.0 batch 2: neutral guard badge (never the internal policy name).
  // Audit v1.0 UX P2-13: private and never_mention are different promises
  // — say which one the owner actually chose.
  if (item.guard_policy) {
    meta.appendChild(badge(item.guard_policy === 'private' ? '已设为隐私隐藏' : '已设为不再提起', 'muted'));
  }
  card.appendChild(meta);
  card.appendChild(el('div', 'item-content', item.content));
  if (item.type === 'memory_entry') {
    const sources = Number(item.source_count || 0);
    const strength = Math.max(0, Math.min(1, Number(item.strength || 0)));
    const bar = el('div', 'hint', '来源 ' + sources + ' 处 · 强度 ' + '▮'.repeat(Math.round(strength * 8)) + '▯'.repeat(8 - Math.round(strength * 8)));
    card.appendChild(bar);
    const actions = el('div', 'item-actions');
    const detailBtn = el('button', 'btn btn-sm', '查看详情');
    detailBtn.type = 'button';
    detailBtn.addEventListener('click', function () { showEntryDetail(item.id, card) });
    actions.appendChild(detailBtn);
    card.appendChild(actions);
  } else {
    for (const c of item.corrections || []) {
      const corr = el('div', 'correction');
      corr.appendChild(badge(c.source === 'external' ? '外部修订' : '内部修订', c.source === 'external' ? 'info' : 'muted'));
      corr.appendChild(document.createTextNode(' ' + correctionLine(c)));
      card.appendChild(corr);
    }
    if ((item.corrections || []).length > 0) {
      const actions = el('div', 'item-actions');
      const revertBtn = el('button', 'btn btn-sm', '恢复原值');
      revertBtn.type = 'button';
      revertBtn.addEventListener('click', function () { revertCorrection(item.id, revertBtn) });
      actions.appendChild(revertBtn);
      card.appendChild(actions);
    }
  }
  box.appendChild(card);
}
async function revertCorrection(id, button) {
  if (button) button.disabled = true;
  await call('/api/memory/correction/revert', 'POST', { id: id });
  if (button) button.disabled = false;
  loadEntries();
}
function clearEntryDetail(card) {
  const old = card && card.__entryDetail;
  if (old && old.parentNode) old.parentNode.removeChild(old);
  if (card) card.__entryDetail = null;
}
function contextTagValueLabel(tag) {
  const raw = String(tag && tag.value !== undefined && tag.value !== null ? tag.value : '');
  // Audit v1.0 UX P1-2: state / time_band values are enums written by the
  // rule tagger; show blame-free Chinese, never the raw enum token.
  if (tag && tag.dim === 'state' && CONTEXT_STATE_LABELS[raw]) return CONTEXT_STATE_LABELS[raw];
  if (tag && tag.dim === 'time_band' && CONTEXT_TIME_BAND_LABELS[raw]) return CONTEXT_TIME_BAND_LABELS[raw];
  return raw;
}
async function showEntryDetail(id, card) {
  // Audit v1.0 UX P1-4: every re-render (tag add/remove, guard set, ...)
  // replaces the previous detail holder instead of appending a second copy.
  clearEntryDetail(card);
  const seq = (card.__entryDetailSeq = (card.__entryDetailSeq || 0) + 1);
  try {
    const data = await getJson('/api/memory-entries/' + encodeURIComponent(id));
    if (card.__entryDetailSeq !== seq) return;
    const holder = el('div', 'hint entry-detail');
    const chain = data.revision_chain || [];
    if (chain.length > 0) {
      holder.appendChild(el('b', null, '修订链：'));
      for (const rev of chain) {
        holder.appendChild(el('div', null, '原：' + rev.content + ' → 现：' + (data.entry ? data.entry.content : '') + '（' + fmtTime(rev.superseded_at) + '）'));
      }
    }
    const change = data.change || {};
    if (change.previous_redacted) holder.appendChild(el('div', null, '前值已随来源删除'));
    else if (change.previous) holder.appendChild(el('div', null, '以前记作：' + change.previous.content + ' → 现在改为：' + (change.current ? change.current.content : '') + '（基于 ' + (change.evidence_count || 0) + ' 条新对话）'));
    if ((data.revision_chain || []).length === 0 && !change.previous && !change.previous_redacted) holder.appendChild(el('div', null, '暂无修订记录。'));
    const sources = Array.isArray(data.sources) ? data.sources : [];
    holder.appendChild(el('div', null, '来源：' + sources.length + ' 处' + (data.derivation === 'derived_summary' ? ' · 整理摘要（不自动带入）' : '')));
    // v0.9 FR-35 owner source panel: collapsed by default; click to expand the
    // original text. Source kinds/dates only — no bare ids are rendered.
    for (const src of sources) {
      const box = el('details', 'hint');
      const label = sourceKindLabel(src.kind) + ' · ' + fmtTime(src.date) + (src.corrected ? ' · 已纠正' : '');
      box.appendChild(el('summary', null, label));
      box.appendChild(el('div', null, src.content === null || src.content === undefined ? '原文已不可用' : String(src.content)));
      holder.appendChild(box);
    }
    const entry = data.entry || {};
    if (Number(entry.usage_signal_count || 0) > 0) {
      holder.appendChild(el('div', null, '被提到过（弱信号）· ' + Number(entry.usage_signal_count) + ' 次' + (entry.last_usage_signal_at ? ' · 最近 ' + fmtTime(entry.last_usage_signal_at) : '')));
    }
    // v1.0 batch 2 (FR-41/43/44/45): tags, "为什么想起", guard, correction.
    const tags = Array.isArray(data.tags) ? data.tags : [];
    const tagBox = el('div', 'hint');
    tagBox.appendChild(el('b', null, '情境标签'));
    // FR-43 / audit v1.0 UX P1-3: only when the context switch is on AND this
    // entry was actually hit by a recall trace (contextScore + dims). No trace
    // hit means no explanation line at all.
    const contextHit = (data.context && data.context.enabled === true && data.context.hit
      && Array.isArray(data.context.hit.dims) && data.context.hit.dims.length > 0)
      ? data.context.hit : null;
    if (contextHit) {
      const why = contextWhyText(contextHit);
      if (why) tagBox.appendChild(el('div', null, '为什么想起：' + why));
    }
    if (tags.length === 0) tagBox.appendChild(el('div', null, '还没有标签（标签不是必填，没有也能正常想起）。'));
    for (const tag of tags) {
      const row = el('div', null);
      row.appendChild(document.createTextNode(contextDimLabel(tag.dim) + '：' + contextTagValueLabel(tag) + ' '));
      row.appendChild(badge(contextTagSourceLabel(tag.source), tag.source === 'owner' ? 'info' : 'muted'));
      row.appendChild(document.createTextNode(' '));
      const btn = el('button', 'btn btn-sm', tag.state === 'active' ? '去掉' : '恢复');
      btn.type = 'button';
      btn.addEventListener('click', function () {
        btn.disabled = true;
        const path = tag.state === 'active' ? '/api/context/tags/retire' : '/api/context/tags/restore';
        call(path, 'POST', { ownerKind: 'memory_entry', ownerId: id, dim: tag.dim, value: tag.value }).then(function (res) {
          btn.disabled = false;
          if (res && res.ok) showEntryDetail(id, card);
        });
      });
      row.appendChild(btn);
      tagBox.appendChild(row);
    }
    const addRow = el('div', null);
    const tagFormSafe = String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const dimLabel = el('label', 'field-label', '标签维度');
    dimLabel.htmlFor = 'tagDim-' + tagFormSafe;
    const valLabel = el('label', 'field-label', '标签值');
    valLabel.htmlFor = 'tagVal-' + tagFormSafe;
    const dimSel = el('select');
    dimSel.id = 'tagDim-' + tagFormSafe;
    for (const dim of ['topic', 'entity', 'scene', 'state', 'time_band']) {
      const option = el('option', null, contextDimLabel(dim));
      option.value = dim;
      dimSel.appendChild(option);
    }
    const valInput = el('input');
    valInput.id = 'tagVal-' + tagFormSafe;
    valInput.placeholder = '标签值（如：部署）';
    valInput.maxLength = 40;
    const addBtn = el('button', 'btn btn-sm', '加标签');
    addBtn.type = 'button';
    addBtn.addEventListener('click', function () {
      const v = String(valInput.value || '').trim();
      if (!v) { flash('请先填写标签值。', 'danger'); return; }
      addBtn.disabled = true;
      call('/api/context/tags', 'POST', { ownerKind: 'memory_entry', ownerId: id, dim: dimSel.value, value: v }).then(function (res) {
        addBtn.disabled = false;
        if (res && res.ok) showEntryDetail(id, card);
      });
    });
    addRow.appendChild(dimLabel);
    addRow.appendChild(dimSel);
    addRow.appendChild(document.createTextNode(' '));
    addRow.appendChild(valLabel);
    addRow.appendChild(valInput);
    addRow.appendChild(document.createTextNode(' '));
    addRow.appendChild(addBtn);
    tagBox.appendChild(addRow);
    const scoreDetails = el('details');
    scoreDetails.appendChild(el('summary', null, '分数怎么算（折起来）'));
    scoreDetails.appendChild(el('div', null, '话题 0.30 · 对象 0.25 · 场景 0.20 · 状态 0.15 · 时段 0.10；同一维只取最高的一项；每轮最多加 0.20 分，加到原来的分数上，封顶 1.00。'));
    tagBox.appendChild(scoreDetails);
    holder.appendChild(tagBox);
    const guardBox = el('div', 'hint');
    guardBox.appendChild(el('b', null, '不再提起'));
    if (data.guard) {
      guardBox.appendChild(el('div', null, '已设为「' + (data.guard.policy === 'private' ? '隐私隐藏（保留，导出默认跳过）' : '不再主动提起（保留，随导出）') + '」——不会自动带进对话，原文一直保留。'));
    } else {
      // FR-45 / audit v1.0 UX P1-1: setting a guard is a light confirmation.
      // The first click only arms the button (no request) and the confirm
      // label says 「不删原文」; the second click sends confirmed:true.
      // Revoking a guard still goes through C-08 (revokeGuardFromUi).
      const guardChoices = [
        { policy: 'never_mention', idle: '不再主动提起（保留，随导出）', confirm: '确认设为不再主动提起（不删原文）', done: '已设为不再主动提起：不删原文；解除需要 C-08 授权。' },
        { policy: 'private', idle: '隐私隐藏（保留，导出默认跳过）', confirm: '确认设为隐私隐藏（不删原文）', done: '已设为隐私隐藏：不删原文；解除需要 C-08 授权。' },
      ];
      for (const choice of guardChoices) {
        const setGuardBtn = el('button', 'btn btn-sm', choice.idle);
        setGuardBtn.type = 'button';
        setGuardBtn.addEventListener('click', function () {
          if (setGuardBtn.getAttribute('data-armed') !== '1') {
            setGuardBtn.setAttribute('data-armed', '1');
            setGuardBtn.textContent = choice.confirm;
            return;
          }
          setGuardBtn.disabled = true;
          call('/api/guards', 'POST', { targetKind: 'memory_entry', targetId: id, policy: choice.policy, confirmed: true }).then(function (res) {
            setGuardBtn.disabled = false;
            if (res && res.ok) { flash(choice.done, 'ok'); showEntryDetail(id, card); }
          });
        });
        guardBox.appendChild(setGuardBtn);
        guardBox.appendChild(document.createTextNode(' '));
      }
    }
    guardBox.appendChild(el('div', null, '这两项只影响回忆与导出，不删原文；第一次点击只是准备，再点一次才生效；解除需要 C-08 授权。'));
    holder.appendChild(guardBox);
    const corrBox = el('div', 'hint');
    corrBox.appendChild(el('b', null, '本轮纠偏'));
    const corrInput = el('textarea');
    corrInput.value = String(entry.content || '');
    corrInput.rows = 2;
    corrInput.style.width = '100%';
    const corrBtn = el('button', 'btn btn-sm', '提交纠偏');
    corrBtn.type = 'button';
    corrBtn.addEventListener('click', function () {
      const next = String(corrInput.value || '').trim();
      if (!next) { flash('纠偏后的内容不能为空。', 'danger'); return; }
      corrBtn.disabled = true;
      call('/api/memory-entries/' + encodeURIComponent(id) + '/correct', 'POST', { content: next, reason: '本轮纠偏' }).then(function (res) {
        corrBtn.disabled = false;
        if (res && res.ok) {
          flash('已纠偏：下一轮就按新内容用；旧版本留在修订记录里。', 'ok');
          showEntryDetail(id, card);
        }
      });
    });
    corrBox.appendChild(corrInput);
    corrBox.appendChild(document.createTextNode(' '));
    corrBox.appendChild(corrBtn);
    holder.appendChild(corrBox);
    if (card.__entryDetailSeq !== seq) return;
    card.__entryDetail = holder;
    card.appendChild(holder);
  } catch (error) {
    if (card.__entryDetailSeq !== seq) return;
    clearEntryDetail(card);
    const failed = el('div', 'hint entry-detail', '详情加载失败：' + errorText(error));
    card.__entryDetail = failed;
    card.appendChild(failed);
  }
}
async function peekCandidates() {
  const empty = document.getElementById('entryEmpty');
  if (!empty) return;
  clearNode(empty);
  empty.appendChild(el('div', 'hint', '正在读取高可信候选…'));
  try {
    const data = await getJson('/api/candidates?status=candidate&limit=10&sort=confidence');
    clearNode(empty);
    empty.appendChild(el('div', 'hint', '只读浏览：点“通过”才会写入记忆；不点不会改动任何数据。'));
    for (const item of (data.items || [])) {
      const card = el('article', 'item');
      card.appendChild(el('div', 'item-content', item.content));
      card.appendChild(el('div', 'hint', '可信度 ' + (item.confidence ?? '—') + ' · 类型 ' + (kindLabel(item.kind) || '记忆') + ' · ' + fmtTime(item.created_at)));
      const btn = el('button', 'btn btn-sm', '通过');
      btn.type = 'button';
      btn.addEventListener('click', function () {
        call('/api/candidate/status', 'POST', { id: item.id, status: 'promoted' }).then(function () { loadEntries(); });
      });
      card.appendChild(btn);
      empty.appendChild(card);
    }
    if (!data.items || data.items.length === 0) empty.appendChild(el('div', 'hint', '暂时没有待判候选。'));
    peekCandidatesOpen = true;
  } catch (error) {
    clearNode(empty);
    empty.appendChild(el('div', 'hint', '候选暂时不可用：' + errorText(error)));
  }
}
async function loadEntries() {
  const box = document.getElementById('entryCards');
  const empty = document.getElementById('entryEmpty');
  const filter = document.getElementById('entryFilter');
  if (!box) return;
  const kind = filter ? filter.value : 'all';
  clearNode(box);
  if (empty) clearNode(empty);
  let loadFailure = null;
  try {
    let items = [];
    if (kind === 'memory_entry' || kind === 'all') {
      const data = await getJson('/api/memory-entries?limit=20&offset=0').catch(function (error) { loadFailure = error; return null; });
      if (data && Array.isArray(data.items)) items = items.concat(data.items.map(function (e) { return Object.assign({ type: 'memory_entry' }, e); }));
    }
    if (kind === 'episode' || kind === 'all') {
      const data = await getJson('/api/memories?limit=10&offset=0').catch(function (error) { loadFailure = error; return null; });
      if (data && Array.isArray(data.items)) items = items.concat(data.items.map(function (e) { return { type: 'episode', id: e.id, content: e.content, created_at: e.created_at, corrections: e.corrections || [] }; }));
    }
    for (const item of items) renderEntryCard(item, box);
    // A failed read must not masquerade as "这里还没有长期记忆" — keep the
    // partial rows (if any) and say the load failed.
    if (loadFailure && empty) empty.appendChild(el('div', null, '加载失败：' + errorText(loadFailure)));
    if (loadFailure) return;
    if (kind !== 'episode' && items.filter(function (i) { return i.type === 'memory_entry'; }).length === 0 && empty) {
      empty.appendChild(el('div', null, '这里还没有长期记忆；候选审核通过后会出现在这里。'));
      const peek = el('button', 'btn btn-sm', '先挑 10 条高可信候选看看');
      peek.type = 'button';
      peek.addEventListener('click', peekCandidates);
      empty.appendChild(peek);
    }
    if (kind === 'all' && items.length === 0 && empty) empty.appendChild(el('div', null, '还没有任何记忆片段。'));
  } catch (error) {
    if (empty) empty.appendChild(el('div', null, '加载失败：' + errorText(error)));
  }
}
async function loadHabitShadows() {
  const box = document.getElementById('habitShadows');
  if (!box) return;
  try {
    const data = await getJson('/api/habit-shadows');
    const items = Array.isArray(data && data.items) ? data.items : [];
    clearNode(box);
    if (items.length === 0) { box.appendChild(el('div', null, '还没有记录到习惯影子（仅记录，不参与决策）。')); return; }
    for (const item of items) {
      const strength = Math.round(Number(item.strength || 0) * 100);
      const line = el('div', 'hint',
        (item.label || '（模式）') + ' · 强度 ' + strength + '%'
        + ' · 成功 ' + (Number(item.successCount) || 0) + ' 次'
        + ' · 纠正 ' + (Number(item.correctedCount) || 0) + ' 次'
        + (item.lastUsedAt ? ' · 最近 ' + fmtTime(item.lastUsedAt) : ''));
      box.appendChild(line);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, '加载失败：' + errorText(error)));
  }
}
function processAuthFields(prefix) {
  const auth = value(prefix + 'Auth');
  const session = value(prefix + 'Session');
  const epochRaw = value(prefix + 'Epoch');
  if (!auth || !session || !/^[0-9]+$/.test(epochRaw)) return null;
  const out = { authorizationRef: auth, sessionRef: session, epoch: Number(epochRaw) };
  // v0.9 audit fix: a target-bound C-08 authorization needs the request to
  // name the same targets, otherwise every delete/purge from the page was 403.
  const targets = splitTargets(value(prefix + 'Targets'));
  if (targets.length > 0) out.targets = targets;
  return out;
}
function selfSourceLabel(source) {
  const map = {
    narrative: '反思叙述', sentiment: '情绪信号', metacognition: '元认知',
    habit: '习惯', relationship: '关系', diary: '日记',
  };
  if (!source) return '—';
  return map[String(source)] || '其他来源';
}
function affectKindLabel(kind) {
  const map = { warmth: '温暖', frustration: '挫败', worry: '担忧', relief: '放松', uncertain: '不确定' };
  if (!kind) return '—';
  return map[String(kind)] || '其他';
}
function processStatusText(status) {
  const map = {
    succeeded: '已完成', failed: '未完成，会自动再试',
    skipped_disabled: '未开启', skipped_notice: '未确认告知', skipped_lifecycle: '主体未处于 active',
    skipped_paused: '已暂停', skipped_epoch: '写入权限已变更', skipped_lease: '另一个写入者正在写',
    skipped_budget: '超出预算', skipped_rate_limit: '超出今日次数', skipped_no_work: '没有新内容',
  };
  if (status === undefined || status === null || status === '') return '—';
  return map[String(status)] || '其他状态';
}
function polarityLabel(polarity) {
  return polarity === 'conflict' ? '不同说法' : (polarity === 'support' ? '支持' : String(polarity || '—'));
}
function roleLabel(role) {
  const map = { user: '用户', assistant: '助手', memory: '记忆', system: '系统' };
  return map[String(role || '')] || '记忆';
}
function kindLabel(kind) {
  const map = { fact: '事实', preference: '偏好', constraint: '约束', goal: '目标', relation: '关系', decision: '决定', episode_summary: '对话摘要', other: '其他' };
  if (!kind) return '';
  return map[String(kind)] || '其他';
}
function conflictStatusText(status) {
  const map = { open: '待处理', resolved: '已处理', unresolved: '未解决', dismissed: '已忽略' };
  return map[String(status || '')] || '其他状态';
}
async function loadRelationships() {
  const box = document.getElementById('relationshipCards');
  if (!box) return;
  try {
    const data = await getJson('/api/relationships');
    const items = Array.isArray(data.items) ? data.items : [];
    clearNode(box);
    if (items.length === 0) {
      box.appendChild(el('div', 'empty', '还没有关系印象。开启「关于我的推断」后，系统才会从对话里慢慢归纳。'));
      return;
    }
    for (const rel of items) {
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('b', null, String(rel.target || '（未命名对象）')));
      meta.appendChild(badge('依据 ' + (Number(rel.evidenceCount) || 0) + ' 条', 'info'));
      if (Number(rel.reviewNeeded) === 1) meta.appendChild(badge('存在不同说法', 'warn'));
      meta.appendChild(el('span', 'hint', 'v' + (Number(rel.version) || 1)));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', rel.summary || '（摘要为空）'));
      if (rel.reviewNote) card.appendChild(el('div', 'hint', '复核提示：' + String(rel.reviewNote)));
      const evidence = Array.isArray(rel.evidence) ? rel.evidence : [];
      for (const ev of evidence) {
        const row = el('div', 'hint',
          '证据 · ' + (ev.kind === 'episode_mention' ? '对话提到' : String(ev.kind || '证据'))
          + ' · ' + fmtTime(ev.observedAt) + ' · ' + polarityLabel(ev.polarity));
        const delBtn = el('button', 'btn btn-sm', '删这条');
        delBtn.type = 'button';
        delBtn.onclick = async function () {
          const auth = processAuthFields('rel');
          if (!auth) { flash('删除证据需要先在「高级：C-08 授权」里填写授权 ref、会话与 epoch；未发送请求。', 'danger'); return; }
          const res = await call('/api/relationship-evidence/delete', 'POST', Object.assign({ handle: ev.handle }, auth));
          if (res && res.ok !== false) loadRelationships();
        };
        row.appendChild(document.createTextNode(' '));
        row.appendChild(delBtn);
        card.appendChild(row);
      }
      const actions = el('div', 'btn-row');
      const rebuild = el('button', 'btn btn-primary btn-sm', '按现存证据重建摘要');
      rebuild.type = 'button';
      rebuild.onclick = async function () {
        const res = await call('/api/relationships/' + encodeURIComponent(rel.relationship) + '/rebuild-summary', 'POST', {});
        if (res && res.ok !== false) loadRelationships();
      };
      actions.appendChild(rebuild);
      if (Number(rel.reviewNeeded) === 1) {
        const clear = el('button', 'btn btn-sm', '先这样（清掉“存在不同说法”）');
        clear.type = 'button';
        clear.onclick = async function () {
          const res = await call('/api/relationships/' + encodeURIComponent(rel.relationship) + '/clear-review', 'POST', {});
          if (res) loadRelationships();
        };
        actions.appendChild(clear);
      }
      const delRel = el('button', 'btn btn-sm', '删除整条关系');
      delRel.type = 'button';
      delRel.onclick = async function () {
        const auth = processAuthFields('rel');
        if (!auth) { flash('删除关系需要先在「高级：C-08 授权」里填写授权 ref、会话与 epoch；未发送请求。', 'danger'); return; }
        const res = await call('/api/relationships/' + encodeURIComponent(rel.relationship), 'DELETE', auth);
        if (res && res.ok !== false) loadRelationships();
      };
      actions.appendChild(delRel);
      card.appendChild(actions);
      box.appendChild(card);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, '加载失败：' + errorText(error)));
  }
}
async function loadSelfLayers() {
  const box = document.getElementById('selfLayerCards');
  if (!box) return;
  try {
    const data = await getJson('/api/self-state');
    const layers = Array.isArray(data.layers) ? data.layers : [];
    const affects = Array.isArray(data.affects) ? data.affects : [];
    clearNode(box);
    let any = false;
    for (const layer of layers) {
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(badge(String(layer.label || layer.layer), 'info'));
      if (layer.present) {
        meta.appendChild(el('span', 'hint', '版本 v' + (layer.version || 1) + ' · 来源 ' + selfSourceLabel(layer.source) + ' · 依据 ' + (Number(layer.sourceCount) || 0) + ' 条' + (layer.updatedAt ? ' · ' + fmtTime(layer.updatedAt) : '')));
        card.appendChild(meta);
        card.appendChild(el('div', 'item-content', LayerText(layer)));
        any = true;
      } else {
        meta.appendChild(el('span', 'hint', '这一层目前没有内容'));
        card.appendChild(meta);
      }
      box.appendChild(card);
    }
    for (const item of affects) {
      any = true;
      const row = el('div', 'hint', '此刻情绪标记 · ' + affectKindLabel(item.kind) + ' · 强度 ' + Math.round(Number(item.intensity || 0) * 100) + '%' + (item.createdAt ? ' · ' + fmtTime(item.createdAt) : ''));
      const del = el('button', 'btn btn-sm', '删这个');
      del.type = 'button';
      del.onclick = async function () {
        const auth = processAuthFields('self');
        if (!auth) { flash('删除情绪标记需要先在「高级：C-08 授权」里填写授权 ref、会话与 epoch；未发送请求。', 'danger'); return; }
        const res = await call('/api/affect/delete', 'POST', Object.assign({ handle: item.handle }, auth));
        if (res && res.ok !== false) loadSelfLayers();
      };
      row.appendChild(document.createTextNode(' '));
      row.appendChild(del);
      box.appendChild(row);
    }
    if (!any) box.appendChild(el('div', 'empty', '三层自我状态目前都还没有内容。它们会在开启「关于我的推断」并积累了足够证据后出现。'));
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, '加载失败：' + errorText(error)));
  }
}
function LayerText(layer) {
  return layer && typeof layer.text === 'string' && layer.text.length > 0 ? layer.text : '（这一层目前没有文字）';
}
async function refreshProcessSettings() {
  const statusEl = document.getElementById('processStatus');
  const itemsEl = document.getElementById('processItems');
  const noticeEl = document.getElementById('processesNotice');
  try {
    const data = await getJson('/api/processes/status');
    const sw = data.switches || {};
    const notice = data.notice || {};
    if (data.ok === false) {
      if (statusEl) statusEl.textContent = '状态暂时不可用：' + String(data.error || '未知原因');
      if (itemsEl) clearNode(itemsEl);
      return;
    }
    const pEl = document.getElementById('processesEnabled');
    // Turning something OFF never needs the notice: only block enabling before
    // the owner has read it. A switch that is already on must stay operable so
    // "可关" holds even when the notice state is unknown.
    if (pEl) { pEl.checked = sw.processes === true; pEl.disabled = notice.seen !== true && sw.processes !== true; }
    const hEl = document.getElementById('heartbeatEnabled');
    if (hEl) { hEl.checked = sw.heartbeat === true; hEl.disabled = notice.seen !== true && sw.heartbeat !== true; }
    const wEl = document.getElementById('usedWritebackEnabled');
    if (wEl) wEl.checked = sw.usedWriteback === true;
    if (noticeEl) noticeEl.hidden = notice.seen === true;
    const archiveEl = document.getElementById('processesNoticeArchive');
    if (archiveEl) archiveEl.hidden = notice.seen !== true;
    if (statusEl) {
      const flag = function (v) { return v === true ? '已开启' : (v === false ? '已关闭' : '未知'); };
      statusEl.textContent = '轻量整理：' + flag(sw.processes) + ' · 定时牵挂：' + flag(sw.heartbeat)
        + ' · 使用信号回写：' + flag(sw.usedWriteback)
        + ' · 告知：' + (notice.seen === true ? '已确认' : '未确认')
        + (data.purgeAt ? ' · 上次清除：' + fmtTime(data.purgeAt) : '');
    }
    if (itemsEl) {
      clearNode(itemsEl);
      const names = { sentiment: '情绪', relationship: '关系', metacognition: '元认知', narrative: '叙事', habit: '习惯' };
      const items = Array.isArray(data.processes) ? data.processes : [];
      if (items.length === 0) itemsEl.appendChild(el('div', null, '还没有过程记录。'));
      for (const item of items) {
        itemsEl.appendChild(el('div', null,
          (names[item.process] || item.process) + '：'
          + (item.lastRunAt ? fmtTime(item.lastRunAt) + ' · ' + processStatusText(item.lastStatus) + (item.paused ? ' · 已暂停' : '') : '还没有运行记录')));
      }
    }
  } catch (error) {
    if (statusEl) statusEl.textContent = '状态暂时不可用：' + errorText(error);
    // Do not leave yesterday's process rows under an error line.
    if (itemsEl) clearNode(itemsEl);
  }
}
async function enableProcesses() {
  await call('/api/settings/processes', 'POST', { processes: true, heartbeat: true, acknowledgeNotice: true });
  refreshProcessSettings();
}
async function disableProcesses() {
  await call('/api/settings/processes', 'POST', { processes: false });
  refreshProcessSettings();
}
async function saveProcessesSwitch(checked) {
  // v0.9 audit fix: ticking the checkbox must not acknowledge the notice on
  // the owner's behalf; only the explicit「开启」button sends the acknowledgement.
  await call('/api/settings/processes', 'POST', checked
    ? { processes: true }
    : { processes: false });
  refreshProcessSettings();
}
async function saveHeartbeatSwitch(checked) {
  await call('/api/settings/processes', 'POST', { heartbeat: checked === true });
  refreshProcessSettings();
}
async function saveUsedWriteback(checked) {
  await call('/api/settings/processes', 'POST', { usedWriteback: checked === true });
  refreshProcessSettings();
}
async function purgeInferencesFromUi() {
  const auth = processAuthFields('p');
  if (!auth) { flash('清除全部推断需要先填写 owner 授权 ref、执行会话和 epoch；未发送请求。', 'danger'); return; }
  const res = await call('/api/processes/purge', 'POST', auth);
  if (res && res.ok !== false) {
    refreshProcessSettings(); loadRelationships(); loadSelfLayers();
    loadHabitShadows(); loadObservability();
  }
}
async function refreshSettings() {
  try {
    const data = await getJson('/api/settings').catch(function () { return null; });
    if (data) {
      const quiet = data.quietOrganize || {};
      const qEl = document.getElementById('quietEnabled');
      if (qEl) {
        qEl.checked = quiet.enabled === true;
        // Align with the 关于我的推断 card: only turning it ON is gated by the
        // notice; a switch that is already on stays operable so "可关" holds
        // even before the notice is acknowledged.
        qEl.disabled = quiet.noticeSeen !== true && quiet.enabled !== true;
      }
      const eEl = document.getElementById('embedEnabled');
      if (eEl) eEl.checked = !data.embed || data.embed.enabled !== false;
      const tEl = document.getElementById('turnTailMode');
      if (tEl) tEl.value = (data.turnTail && data.turnTail.mode) || 'silent';
      const nEl = document.getElementById('quietNotice');
      // The notice stays on screen until it is acknowledged, regardless of
      // whether quiet organize is currently on or off.
      if (nEl) nEl.hidden = quiet.noticeSeen === true;
      // The review fold is hidden while the actionable notice is on screen;
      // once acknowledged the text stays reachable, even after a turn-off.
      const qaEl = document.getElementById('quietNoticeArchive');
      if (qaEl) qaEl.hidden = quiet.noticeSeen !== true;
      // v1.0 batch 2: 情境激活 card (switches, notice, weights, guard list).
      renderContextCard(data);
    }
    const obs = await getJson('/api/observability').catch(function () { return null; });
    if (obs) {
      const embed = obs.embed || {};
      const pct = embed.coverage === null || embed.coverage === undefined ? '未知' : Math.round(Number(embed.coverage) * 100) + '%';
      const es = document.getElementById('embedStatus');
      if (es) es.textContent = '语义索引：' + pct + ' · 模型：' + (embed.model || '未知') + ' · 维度：' + (embed.dim === null || embed.dim === undefined ? '未知' : embed.dim) + ' · 状态：' + embedStatusText(embed.status);
      const qs = document.getElementById('quietStatus');
      // B3 (v0.8 audit): three states. Only an explicit true is 已开启;
      // unset must not read as enabled when the default is off.
      const quietFlag = obs.quietOrganize ? obs.quietOrganize.enabled : null;
      const quietFlagText = quietFlag === true ? '已开启' : (quietFlag === false ? '已关闭' : '未设置（默认关闭）');
      if (qs) qs.textContent = '安静整理：' + quietFlagText + (obs.quietOrganize && obs.quietOrganize.lastStatus ? ' · 上次：' + quietStatusText(obs.quietOrganize.lastStatus) : ' · 还没有整理记录。今晚安静时会第一次整理。');
      const ts = document.getElementById('turnTailStatus');
      if (ts) ts.textContent = '回合记忆栏：' + (obs.turnTail && obs.turnTail.mode === 'transparent' ? '显示带入条数' : (obs.turnTail && obs.turnTail.mode === 'off' ? '关闭' : '静默（不显示）'));
    }
    await loadHabitShadows();
    await refreshProcessSettings();
  } catch (error) {
    const qs = document.getElementById('quietStatus');
    if (qs) qs.textContent = '设置暂时不可用：' + errorText(error);
  }
}
async function saveQuietOrganize(enabled, acknowledge) {
  await call('/api/settings/quiet-organize', 'POST', Object.assign({ enabled: enabled === true }, acknowledge ? { acknowledgeNotice: true } : {}));
  refreshSettings();
  // The overview's 安静整理 notice / row has its own "直接关" button; refresh it
  // immediately so the acknowledged notice disappears where the user clicked.
  loadObservability();
}
async function enableQuietOrganize() { await saveQuietOrganize(true, true); }
async function quietOffFromNotice() { await saveQuietOrganize(false); }
async function saveTurnTailMode() {
  const el = document.getElementById('turnTailMode');
  await call('/api/settings/turn-tail', 'POST', { mode: el ? el.value : 'silent' });
  refreshSettings();
}
async function saveEmbedEnabled(enabled) {
  await call('/api/settings/embed', 'POST', { enabled: enabled === true });
  refreshSettings();
}
/* ---- v1.0 batch 2: 情境激活 card / tag editor / guards ---- */
function contextDimLabel(dim) {
  const map = { topic: '话题', entity: '对象', scene: '场景', state: '状态', time_band: '时段' };
  return map[dim] || dim;
}
function contextTagSourceLabel(source) {
  return source === 'owner' ? '你加的' : (source === 'rule' || source === 'process' ? '自动标记' : '导入');
}
// FR-43: one sentence built from the dims a recall trace actually recorded
// for this entry (never from the entry's tags alone, and never a promise
// about other memories — the injection budget is 3).
function contextWhyText(hit) {
  const dims = [];
  for (const d of (hit && Array.isArray(hit.dims) ? hit.dims : [])) {
    const label = contextDimLabel(d && d.dim);
    if (label && dims.indexOf(label) === -1) dims.push(label);
  }
  if (dims.length === 0) return '';
  return '这轮它和你的消息在「' + dims.join('、') + '」上对得上，所以排得靠前了一点。';
}
function renderContextCard(data) {
  const c = (data && data.context) || {};
  const en = document.getElementById('contextEnabled');
  if (en) en.checked = c.enabled === true;
  const at = document.getElementById('contextAutotag');
  if (at) at.checked = c.autotag === true;
  const notice = document.getElementById('contextNotice');
  if (notice) notice.hidden = !(c.autotag === true && c.noticeSeen !== true);
  const weights = document.getElementById('contextWeights');
  if (weights) {
    const dims = c.weights || { topic: 0.3, entity: 0.25, scene: 0.2, state: 0.15, time_band: 0.1 };
    const parts = ['topic', 'entity', 'scene', 'state', 'time_band'].map(function (dim) {
      return contextDimLabel(dim) + ' ' + Number(dims[dim] || 0).toFixed(2);
    });
    weights.textContent = '只读权重（改了就换版本）：' + parts.join(' · ') + '；每轮最多加 ' + Number(c.beta || 0.2).toFixed(2) + ' 分（只加到已有分数上，上限 1）。';
  }
  const status = document.getElementById('contextStatus');
  if (status) {
    status.textContent = '情境激活：' + (c.enabled === true ? '已开启' : '已关闭（走旧办法）')
      + ' · 自动打标：' + (c.autotag === true ? '已开启' : '已关闭')
      + (c.noticeSeen === true ? ' · 已确认首次告知' : ' · 首次告知尚未确认（确认前不写自动标签）');
  }
}
async function refreshContextCard() {
  const data = await getJson('/api/settings').catch(function () { return null; });
  if (data) renderContextCard(data);
  await loadGuards();
}
async function saveContextSwitch(key, checked) {
  const payload = {};
  payload[key] = checked === true;
  if (key === 'autotag' && checked === true) {
    const s = await getJson('/api/settings').catch(function () { return null; });
    if (!s || !s.context || s.context.noticeSeen !== true) {
      const notice = document.getElementById('contextNotice');
      if (notice) notice.hidden = false;
    }
  }
  await call('/api/settings/context', 'POST', payload);
  await refreshContextCard();
}
async function ackContextNotice() {
  await call('/api/settings/context', 'POST', { acknowledgeNotice: true });
  const notice = document.getElementById('contextNotice');
  if (notice) notice.hidden = true;
  await refreshContextCard();
}
async function clearAutoContextTags() {
  const res = await call('/api/context/tags/clear', 'POST', { sources: ['rule', 'process'] });
  if (res && res.ok) flash('已清除自动标签（你手动加的标签不动；原文一直保留）。', 'ok');
  await refreshContextCard();
}
/* ---- v1.0 batch 4: 关联 tab (FR-48) + 图谱抽取 card (FR-54) ---- */
function graphKindLabel(kind) {
  return kind === 'entity' ? '实体' : (kind === 'relation' ? '关系' : (kind === 'merge' ? '合并' : '候选'));
}
// Audit v1.0 UX P1-2: entity types, evidence kinds and the common relation
// kinds are internal enum words — never show them raw in the visible text
// (the raw value stays available in a collapsed <details> for troubleshooting).
function graphEntityTypeLabel(type) {
  const map = { person: '人物', project: '项目', topic: '话题', org: '组织' };
  return map[type] || '话题';
}
function graphRelationKindLabel(kind) {
  const raw = String(kind === undefined || kind === null ? '' : kind).trim();
  const map = {
    related_to: '相关', relates_to: '相关', relation: '相关', uses: '使用', use: '使用',
    works_on: '参与', works_at: '任职于', belongs_to: '属于', part_of: '属于', member_of: '成员',
    located_in: '位于', lives_in: '住在', likes: '喜欢', loves: '喜欢', knows: '认识',
    friend: '朋友', friends: '朋友', colleague: '同事', family: '家人', owns: '拥有',
    created_by: '由…创建', mentions: '提到', depends_on: '依赖', prefers: '偏好', supports: '支持',
    helps: '帮助', studies: '学习', interested_in: '感兴趣', participant_of: '参与',
  };
  if (!raw) return '关联';
  if (map[raw.toLowerCase()]) return map[raw.toLowerCase()];
  if (/[\\u4e00-\\u9fff]/.test(raw)) return raw;
  return '关联';
}
function graphRawDetails(raw) {
  const value = String(raw === undefined || raw === null ? '' : raw);
  if (!value) return null;
  const box = el('details');
  box.appendChild(el('summary', null, '原文（技术排查）'));
  box.appendChild(el('div', null, value));
  return box;
}
function graphNameOf(map, id) {
  return map[id] ? map[id].canonicalName : '（对象 ' + String(id || '').slice(0, 12) + '…）';
}
function graphCandidateSummary(c) {
  const p = (c && c.payload) || {};
  if (c.kind === 'entity') {
    return (p.name || '（未命名实体）') + ' · ' + graphEntityTypeLabel(p.type)
      + ((p.aliases && p.aliases.length) ? ' · 别名：' + p.aliases.join('、') : '')
      + (p.linkToEntityId ? ' · 关联既有实体' : '');
  }
  if (c.kind === 'relation') {
    return (p.fromName || p.fromEntityId || '?') + ' → ' + (p.toName || p.toEntityId || '?') + ' · ' + graphRelationKindLabel(p.kind)
      + (p.conflictWithConfirmed ? ' · 与已确认边冲突（仅待确认，不改写既有边）' : '');
  }
  if (c.kind === 'merge') {
    const ids = Array.isArray(p.candidateEntityIds) ? p.candidateEntityIds.join(' / ') : '';
    return (p.sourceName || ids || p.alias || '?') + ' → ' + (p.targetName || '取其一')
      + (p.reason === 'ambiguous_alias' ? '（别名有歧义）' : '');
  }
  return '（未知候选类型）';
}
function graphEvidenceText(entry) {
  const kind = typeof entry === 'string' ? '' : (entry.evidenceKind || entry.evidence_kind || '');
  const map = { episode: '对话片段', episode_mention: '对话提到', document: '资料', document_version: '资料版本' };
  return map[kind] || '证据';
}
function graphEvidenceRaw(entry) {
  if (typeof entry === 'string') return entry;
  return String(entry.evidenceKind || entry.evidence_kind || '') + ' · ' + String(entry.evidenceRef || entry.evidence_ref || '');
}
function graphEvidenceRow(entry) {
  const row = el('div', 'hint', '证据：' + graphEvidenceText(entry));
  const raw = graphEvidenceRaw(entry);
  if (raw && raw !== ' · ') {
    const detail = graphRawDetails(raw);
    if (detail) row.appendChild(detail);
  }
  return row;
}
async function loadGraph() {
  try {
    const data = await getJson('/api/graph');
    renderGraph(data);
    renderGraphCard(data);
  } catch (error) { flash('读取关联失败：' + errorText(error), 'danger'); }
}
function renderGraph(data) {
  const entities = (data && data.entities) || [];
  const relations = (data && data.relations) || [];
  const candidates = (data && data.candidates) || [];
  const map = {};
  for (let i = 0; i < entities.length; i++) map[entities[i].id] = entities[i];
  const status = document.getElementById('graphStatus');
  if (status) {
    status.textContent = '已确认实体 ' + entities.length + ' · 已确认关系 ' + relations.length
      + ' · 待确认候选 ' + ((data && data.pending) === null || (data && data.pending) === undefined ? candidates.length : data.pending)
      + '（只显示已确认；候选要你确认才会入图）';
  }
  const entBox = document.getElementById('graphEntities');
  if (entBox) {
    clearNode(entBox);
    if (entities.length === 0) {
      entBox.appendChild(el('div', 'empty', '还没有已确认的实体。模型提出的候选在下面「待确认候选」里，确认之后才会出现在这里。'));
    } else {
      for (let i = 0; i < entities.length; i++) {
        const e = entities[i];
        const row = el('div', 'item');
        row.appendChild(badge(graphEntityTypeLabel(e.type), 'info'));
        row.appendChild(document.createTextNode(' ' + e.canonicalName
          + ((e.aliases && e.aliases.length) ? '（别名：' + e.aliases.join('、') + '）' : '')));
        entBox.appendChild(row);
      }
    }
  }
  const relBox = document.getElementById('graphRelations');
  if (relBox) {
    clearNode(relBox);
    if (relations.length === 0) {
      relBox.appendChild(el('div', 'empty', '还没有已确认的关系。'));
    } else {
      for (let i = 0; i < relations.length; i++) {
        const r = relations[i];
        const card = el('div', 'item');
        const head = el('div', 'item-head', graphNameOf(map, r.fromEntityId) + ' — ' + graphRelationKindLabel(r.kind) + ' → ' + graphNameOf(map, r.toEntityId));
        card.appendChild(head);
        if (String(r.kind || '').trim() !== graphRelationKindLabel(r.kind)) {
          const kindRaw = graphRawDetails(r.kind);
          if (kindRaw) card.appendChild(kindRaw);
        }
        const evidence = Array.isArray(r.evidence) ? r.evidence : [];
        if (evidence.length === 0) {
          card.appendChild(el('div', 'hint', '（没有有效证据：这条边不会用于展示或查询）'));
        } else {
          for (let j = 0; j < evidence.length; j++) {
            card.appendChild(graphEvidenceRow(evidence[j]));
          }
        }
        relBox.appendChild(card);
      }
    }
  }
  const candBox = document.getElementById('graphCandidates');
  const pendingBadge = document.getElementById('graphPendingCount');
  if (pendingBadge) pendingBadge.textContent = String((data && data.pending) === null || (data && data.pending) === undefined ? candidates.length : data.pending);
  if (candBox) {
    clearNode(candBox);
    if (candidates.length === 0) {
      candBox.appendChild(el('div', 'empty', '还没有待确认候选。开启图谱抽取后，模型提出的候选会出现在这里（默认关闭）。'));
    } else {
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const card = el('div', 'item');
        const head = el('div', 'item-head');
        head.appendChild(badge(graphKindLabel(c.kind), c.kind === 'merge' ? 'warn' : 'muted'));
        head.appendChild(document.createTextNode(' ' + graphCandidateSummary(c)));
        card.appendChild(head);
        if (c.kind === 'relation' && c.payload && c.payload.kind
          && String(c.payload.kind).trim() !== graphRelationKindLabel(c.payload.kind)) {
          const kindRaw = graphRawDetails(c.payload.kind);
          if (kindRaw) card.appendChild(kindRaw);
        }
        const refs = Array.isArray(c.evidenceRefs) ? c.evidenceRefs : [];
        for (let j = 0; j < refs.length; j++) card.appendChild(graphEvidenceRow(refs[j]));
        if (refs.length === 0) card.appendChild(el('div', 'hint', '没有有效证据：不可确认。'));
        card.appendChild(el('div', 'hint', '来源：模型推断（派生），需你确认；不会自动入图。'));
        const row = el('div', 'field-row');
        const okBtn = el('button', 'btn btn-primary btn-sm', '确认');
        okBtn.type = 'button';
        okBtn.disabled = refs.length === 0;
        okBtn.addEventListener('click', function () { acceptGraphCandidate(c.id); });
        const noBtn = el('button', 'btn btn-sm', '拒绝');
        noBtn.type = 'button';
        noBtn.addEventListener('click', function () { rejectGraphCandidate(c.id); });
        row.appendChild(okBtn); row.appendChild(noBtn);
        card.appendChild(row);
        candBox.appendChild(card);
      }
    }
  }
  const srcSel = document.getElementById('graphMergeSource');
  const tgtSel = document.getElementById('graphMergeTarget');
  if (srcSel && tgtSel) {
    const keepS = srcSel.value; const keepT = tgtSel.value;
    clearNode(srcSel); clearNode(tgtSel);
    for (let i = 0; i < entities.length; i++) {
      const o1 = el('option', null, entities[i].canonicalName); o1.value = entities[i].id; srcSel.appendChild(o1);
      const o2 = el('option', null, entities[i].canonicalName); o2.value = entities[i].id; tgtSel.appendChild(o2);
    }
    if (keepS) srcSel.value = keepS;
    if (keepT) tgtSel.value = keepT;
  }
}
async function acceptGraphCandidate(id) {
  const res = await call('/api/graph/candidates/accept', 'POST', { id: id });
  if (res && res.ok) { flash('已确认，已入图（留审计）。', 'ok'); await loadGraph(); }
}
async function rejectGraphCandidate(id) {
  const res = await call('/api/graph/candidates/reject', 'POST', { id: id, reason: 'owner_rejected' });
  if (res && res.ok) { flash('已拒绝该候选（留档，不入图）。', 'ok'); await loadGraph(); }
}
async function mergeSelectedGraphEntities() {
  const src = document.getElementById('graphMergeSource');
  const tgt = document.getElementById('graphMergeTarget');
  const sourceEntityId = src ? src.value : '';
  const targetEntityId = tgt ? tgt.value : '';
  if (!sourceEntityId || !targetEntityId || sourceEntityId === targetEntityId) {
    flash('请选择两个不同的已确认实体再合并。', 'danger'); return;
  }
  const res = await call('/api/graph/entities/merge', 'POST', { sourceEntityId: sourceEntityId, targetEntityId: targetEntityId });
  if (res && res.ok) { flash('已合并（别名迁移、旧证据保留、留审计）。', 'ok'); await loadGraph(); }
}
function renderGraphCard(data) {
  const s = (data && data.settings) || {};
  const seen = !!(s.disclosure && s.disclosure.seen);
  const box = document.getElementById('graphExtractionEnabled');
  if (box) { box.checked = s.enabled === true; box.disabled = !seen && s.enabled !== true; }
  const notice = document.getElementById('graphNotice');
  if (notice) notice.hidden = !(seen !== true && s.enabled !== true);
  const text = document.getElementById('graphNoticeText');
  if (text) text.textContent = s.disclosureText || '';
  const status = document.getElementById('graphExtractionStatus');
  if (status) {
    const budget = s.budget || {};
    const last = s.lastRun;
    const used = budget.used === null || budget.used === undefined ? '未知' : budget.used;
    const cap = budget.cap === null || budget.cap === undefined ? '未知' : budget.cap;
    status.textContent = '图谱抽取：' + (s.enabled === true ? '已开启' : '已关闭')
      + ' · 待确认候选：' + ((data && data.pending) === null || (data && data.pending) === undefined ? '未知' : data.pending)
      + ' · 今日预算：' + used + ' / ' + cap
      + (last ? ' · 上次运行：' + (last.status || '未知') + (last.startedAt ? '（' + fmtTime(last.startedAt) + '）' : '') : ' · 上次运行：还没有');
  }
  const gates = document.getElementById('graphExtractionGates');
  if (gates) {
    // Audit v1.0 UX P1-2: no raw surface / budget-phase enum in the sentence;
    // keep the technical values under a collapsed details.
    const rawSurface = s.egressSurface || 'graph_extraction';
    const rawPhase = s.budgetPhase || 'graph_extract';
    gates.textContent = '前置：一次性披露 ' + (seen ? '已确认' : '未确认')
      + ' · 外发前必须通过外发闸门（只发往你确认过的模型）'
      + ' · 每日抽取预算单独计数'
      + ' · 数据范围：' + (s.dataScope || '未知');
    const raw = graphRawDetails('surface=' + rawSurface + ' · 预算相位 ' + rawPhase);
    if (raw) gates.appendChild(raw);
  }
}
async function refreshGraphCard() {
  try {
    const data = await getJson('/api/graph');
    renderGraphCard(data);
    renderGraph(data);
  } catch (error) { flash('读取图谱抽取状态失败：' + errorText(error), 'danger'); }
}
async function saveGraphExtractionSwitch(checked) {
  const res = await call('/api/settings/graph-extraction', 'POST', { enabled: checked === true });
  if (res && res.code === 'GRAPH_EXTRACTION_NOTICE_REQUIRED') {
    const notice = document.getElementById('graphNotice');
    if (notice) notice.hidden = false;
    flash('开启前需要先读一次披露（provider / 数据范围 / 上限 / 可关）。', 'danger');
  }
  await refreshGraphCard();
}
async function ackGraphNotice() {
  const res = await call('/api/settings/graph-extraction', 'POST', { enabled: true, acknowledgeNotice: true });
  if (res && res.ok) flash('已记下披露并开启图谱抽取。', 'ok');
  await refreshGraphCard();
}
async function runGraphExtractNow() {
  const res = await call('/api/graph/extract', 'POST', {});
  if (res) {
    const note = res.skipped ? ('跳过：' + res.skipped) : (res.status || '完成');
    flash('抽取结果：' + note + (res.written !== undefined ? ' · 新候选 ' + res.written + ' 条' : ''), 'ok');
  }
  await refreshGraphCard();
}
async function loadGuards() {
  const box = document.getElementById('guardItems');
  if (!box) return;
  try {
    const data = await getJson('/api/guards');
    clearNode(box);
    const items = Array.isArray(data && data.items) ? data.items : [];
    if (items.length === 0) { box.appendChild(el('div', null, '还没有设置过「不再提起 / 隐私」的记忆。')); return; }
    for (const guard of items) {
      const row = el('div', null);
      const label = guard.policy === 'private' ? '隐私隐藏（保留，导出默认跳过）' : '不再主动提起（保留，随导出）';
      row.appendChild(badge(label, 'muted'));
      row.appendChild(document.createTextNode(' ' + (guard.target_kind === 'memory_entry' ? '一条长期记忆' : (guard.target_kind === 'episode' ? '一段经历' : '一个对象')) + ' · ' + fmtTime(guard.updated_at || guard.created_at)));
      const btn = el('button', 'btn btn-sm', '解除（需 C-08 授权）');
      btn.type = 'button';
      btn.addEventListener('click', function () { revokeGuardFromUi(guard.id); });
      row.appendChild(document.createTextNode(' '));
      row.appendChild(btn);
      box.appendChild(row);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, '加载失败：' + errorText(error)));
  }
}
async function revokeGuardFromUi(id) {
  const auth = processAuthFields('d');
  // Audit v1.0 UX P2-11: the fields this reads live in the 维护 tab's
  // 「删除（危险区）」→「高级：C-08 授权绑定」 (dAuth / dSession / dEpoch);
  // there is no separate 「高级授权栏」.
  if (!auth) { flash('解除需要 C-08 授权：请先在「维护」页「删除（危险区）」的「高级：C-08 授权绑定」里填写 owner 授权 ref、执行会话与 epoch（action=deleted）。本次未改动任何数据。', 'danger'); return; }
  const res = await call('/api/guards/' + encodeURIComponent(id) + '/revoke', 'POST', auth);
  if (res && res.ok === false) return;
  flash('已解除；记忆原文一直保留。', 'ok');
  await loadGuards();
}
async function quietDryRun() {
  const res = await call('/api/sleep/dry-run', 'POST', {});
  if (res && res.ok) {
    const plan = res.plan || {};
    const input = plan.input || {};
    const candidates = Array.isArray(input.candidates) ? input.candidates.length : (Number(input.candidateCount) || 0);
    const calls = Number(plan.modelCalls ?? plan.budget?.maxModelCallsPerRun ?? 2);
    flash('试运行：将处理 ' + candidates + ' 条候选、预计 ' + calls + ' 次模型调用（试运行不会改动任何数据。）', 'ok');
  }
}
async function quietRunNow() {
  await call('/api/sleep/run', 'POST', {});
  refreshSettings();
  loadObservability();
}
async function rebuildIndex() {
  const res = await call('/api/embeddings/rebuild', 'POST', {});
  if (res && res.ok) flash('已开始重建语义索引（后台进行，可稍后刷新查看进度）。', 'ok');
}
async function status() {
  try {
    const results = await Promise.all([
      getJson('/api/status'),
      getJson('/api/lifecycle').catch(function () { return null }),
    ]);
    renderStatus(results[0], results[1]);
    show(results[0]);
    loadObservability();
  } catch (error) {
    const conn = document.getElementById('connBadge');
    conn.className = 'badge badge-danger'; conn.textContent = '未连接';
    // Audit v1.0 UX P2-10 (same class as call()): never echo raw error.message
    // (paths / internal sentences) to the page; details go to the server log.
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('life-ui status failed:', error);
    }
    flash('无法连接本地 life 服务（127.0.0.1:3210）；请确认服务已启动后重试。', 'danger');
    show('状态读取失败：请确认本地 life 服务已启动后重试。');
  }
}
function showTab(name) {
  // One-shot feedback belongs to the tab that produced it: a toast or a raw
  // result from the previous tab must not follow the user around. A half-armed
  // two-step delete is disarmed too, so re-entering 维护 never carries a
  // primed "确认删除" button.
  clearFlash();
  clearOut();
  if (delArmed) {
    delArmed = false;
    const armedBtn = document.getElementById('delBtn');
    if (armedBtn) armedBtn.textContent = '删除';
  }
  const tabs = document.querySelectorAll('[data-tab]');
  for (let i = 0; i < tabs.length; i++) {
    const active = tabs[i].getAttribute('data-tab') === name;
    tabs[i].className = active ? 'tab active' : 'tab';
    tabs[i].setAttribute('aria-selected', active ? 'true' : 'false');
    tabs[i].setAttribute('tabindex', active ? '0' : '-1');
  }
  const panels = document.querySelectorAll('[data-panel]');
  for (let i = 0; i < panels.length; i++) {
    panels[i].hidden = panels[i].getAttribute('data-panel') !== name;
  }
  if (name === 'overview') status();
  else if (name === 'memories') { loadMemories(); loadEntries(); loadRelationships(); loadSelfLayers(); }
  else if (name === 'timeline') loadTimeline();
  else if (name === 'governance') { status(); loadExpressions(); }
  else if (name === 'maintenance') status();
  else if (name === 'settings') { refreshSettings(); refreshGraphCard(); }
  else if (name === 'docs') { loadDocs(); loadDocProposals(); }
  else if (name === 'graph') loadGraph();
}
// FR-51: roving focus in the tablist — ArrowLeft/ArrowRight/Home/End switch
// the selected tab and move keyboard focus with it (activation follows focus).
function onTabKeydown(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (keys.indexOf(event.key) === -1) return;
  const tabs = Array.prototype.slice.call(document.querySelectorAll('.main-tabs [role="tab"]'));
  if (tabs.length === 0) return;
  let index = tabs.indexOf(event.currentTarget);
  if (index === -1) index = tabs.indexOf(document.activeElement);
  if (index === -1) index = 0;
  if (event.key === 'ArrowRight') index = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') index = (index - 1 + tabs.length) % tabs.length;
  else if (event.key === 'Home') index = 0;
  else if (event.key === 'End') index = tabs.length - 1;
  event.preventDefault();
  const next = tabs[index];
  const name = next.getAttribute('data-tab');
  showTab(name);
  next.focus();
}
document.querySelectorAll('.main-tabs [role="tab"]').forEach(function (tab) {
  tab.addEventListener('keydown', onTabKeydown);
});

async function changeLocale(locale) {
  try {
    const data = await call('/api/settings/locale', 'POST', { locale: locale });
    if (data && data.ok) {
      document.documentElement.lang = data.locale === 'en' ? 'en' : 'zh-CN';
      location.reload();
    }
  } catch (error) { flash('切换语言失败：' + errorText(error), 'danger'); }
}

/* ---- FR-49/FR-51: two-step import with a bound preview (keyboard path) ---- */
let importPreviewState = null;
let importDialogReturnFocus = null;
function readImportFile() {
  return new Promise(function (resolve, reject) {
    const input = document.getElementById('importFile');
    const file = input && input.files && input.files[0];
    if (!file) { reject(new Error('请先选择一个导入文件（导出的 JSON）')); return; }
    const reader = new FileReader();
    reader.onload = function () {
      try { resolve(JSON.parse(String(reader.result))); }
      catch (error) { reject(new Error('文件不是合法的 JSON：' + error.message)); }
    };
    reader.onerror = function () { reject(new Error('读取文件失败')); };
    reader.readAsText(file);
  });
}
// Audit v1.0 UX P1-2: the readable import summary from import-preview.mjs
// carries internal words (schema / add / update / guard) and raw file-table
// keys. Translate them for the owner; keep the original line in a collapsed
// <details> for troubleshooting.
function importTableLabel(key) {
  const map = {
    episodes: '对话片段', candidates: '候选', diary: '日记', reflections: '反思', selfStates: '自状态',
    memoryEntries: '长期记忆', relationships: '关系', relationshipEvidence: '关系证据',
    affectMarkers: '情绪标记', habitPatterns: '习惯', processRuns: '过程运行', processQueue: '过程队列',
    processState: '过程状态', contextTags: '情境标签', contextVocab: '情境词表', groups: '分组',
    itemGroups: '分组归属', recallGuards: '不再提起/隐私标记', documents: '资料', documentVersions: '资料版本',
    documentsFts: '资料搜索索引', documentProposals: '资料提议', entities: '实体', entityAliases: '别名',
    relations: '关系边', relationEvidence: '关系证据', graphExtractionCandidates: '图谱候选',
    graphExtractionRuns: '图谱抽取记录',
  };
  return map[key] || '其他数据';
}
function importSummaryLineText(line) {
  const raw = String(line === undefined || line === null ? '' : line);
  let m = /^schema\\s+(\\d+)\\s*→\\s*(\\d+)\\s*$/.exec(raw);
  if (m) return '数据结构版本 v' + m[1] + ' → v' + m[2];
  m = /^add\\s+(\\d+)\\s*·\\s*update\\s+(\\d+)\\s*·\\s*conflict\\s+(\\d+)\\s*$/.exec(raw);
  if (m) return '新增 ' + m[1] + ' 条 · 更新 ' + m[2] + ' 条 · 冲突 ' + m[3] + ' 条';
  m = /^guard\\s+(\\d+)\\s*条$/.exec(raw);
  if (m) return '不再提起/隐私标记 ' + m[1] + ' 条';
  return raw;
}
function renderImportSummary(data) {
  const box = document.getElementById('importPreviewSummary');
  if (!box) return;
  const lines = (data.summary && data.summary.lines) ? data.summary.lines : [];
  box.textContent = '';
  const title = el('div', null, '新增 ' + data.add + ' · 更新/合并 ' + data.update
    + ' · 已删不恢复 ' + data.skip_tombstoned + ' · 已清除不恢复 ' + data.skip_purged
    + ' · 冲突 ' + data.conflicts + ' · 不再提起/隐私标记 ' + data.guards);
  box.appendChild(title);
  const rawLines = [];
  for (const line of lines) {
    const shown = importSummaryLineText(line);
    box.appendChild(el('div', null, shown));
    if (shown !== String(line)) rawLines.push(String(line));
  }
  if (rawLines.length > 0) {
    const rawBox = el('details');
    rawBox.appendChild(el('summary', null, '原文（技术排查）'));
    rawBox.appendChild(el('div', null, rawLines.join('；')));
    box.appendChild(rawBox);
  }
  if (Array.isArray(data.summary && data.summary.conflicts)) {
    for (const conflict of data.summary.conflicts.slice(0, 8)) {
      box.appendChild(el('div', null, (conflict.title || '（隐私条目）') + ' · ' + importTableLabel(conflict.table)
        + (conflict.at ? ' · ' + fmtTime(conflict.at) : '')));
    }
  }
  if (data.conflicts > 0) box.appendChild(el('div', null, '有冲突时提交仍不会写入冲突条目；可先处理后重新预览。'));
  if (liveRegion) liveRegion.textContent = title.textContent;
}
async function previewImport() {
  try {
    const data = await readImportFile();
    const sessionRef = value('importSession');
    const epochRaw = value('importEpoch');
    if (!sessionRef) { flash('预览需要执行会话 sessionRef（与 C-08 授权一致）', 'danger'); return; }
    if (epochRaw === '' || !Number.isFinite(Number(epochRaw))) { flash('预览需要执行 epoch', 'danger'); return; }
    const view = await call('/api/import/preview', 'POST', { data: data, sessionRef: sessionRef, epoch: Number(epochRaw) });
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (view && view.ok && view.previewId) {
      importPreviewState = { data: data, previewId: view.previewId, fileSha256: view.fileSha256, sessionRef: sessionRef, epoch: Number(epochRaw) };
      renderImportSummary(view);
      if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.focus(); }
      flash('预览完成（未写入任何数据）：确认前请核对摘要', 'ok');
    } else {
      importPreviewState = null;
      if (confirmBtn) confirmBtn.disabled = true;
      flash('预览未完成：' + ((view && view.code) || '数据有变化，请重新预览'), 'danger');
    }
  } catch (error) {
    importPreviewState = null;
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (confirmBtn) confirmBtn.disabled = true;
    flash('预览失败：' + errorText(error), 'danger');
  }
}
function openImportDialog() {
  if (!importPreviewState) { flash('请先预览并确认摘要，再确认导入', 'danger'); return; }
  const dialog = document.getElementById('importDialog');
  if (!dialog) return;
  importDialogReturnFocus = document.activeElement;
  const body = document.getElementById('importDialogBody');
  if (body) body.textContent = '将按预览计划导入 ' + importPreviewState.previewId
    + '。提交时会重新核对 C-08 授权、墓碑、purge 水位、guard、epoch 与计划摘要；任一变化会拒绝且不写入。';
  dialog.hidden = false;
  const confirm = document.getElementById('importDialogConfirm');
  if (confirm) confirm.focus();
}
function closeImportDialog() {
  const dialog = document.getElementById('importDialog');
  if (dialog) dialog.hidden = true;
  if (importDialogReturnFocus && typeof importDialogReturnFocus.focus === 'function') importDialogReturnFocus.focus();
  importDialogReturnFocus = null;
}
async function commitImport() {
  if (!importPreviewState) { closeImportDialog(); flash('预览已失效，请重新预览', 'danger'); return; }
  const authRef = value('importAuth');
  if (!authRef) { flash('确认导入需要 owner 的 C-08 授权 ref（action=imported），未发送请求', 'danger'); return; }
  const state = importPreviewState;
  try {
    const result = await call('/api/import/commit', 'POST', {
      previewId: state.previewId, fileSha256: state.fileSha256, data: state.data,
      sessionRef: state.sessionRef, epoch: state.epoch, authorizationRef: authRef,
    });
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (result && result.ok) {
      importPreviewState = null;
      if (confirmBtn) confirmBtn.disabled = true;
      closeImportDialog();
      flash('导入完成：' + (result.counts ? JSON.stringify(result.counts) : 'ok'), 'ok');
    } else {
      // PREVIEW_STALE / PREVIEW_HASH_MISMATCH / PREVIEW_CONSUMED: require a re-preview.
      importPreviewState = null;
      if (confirmBtn) confirmBtn.disabled = true;
      closeImportDialog();
      flash('未导入：' + ((result && result.code) || 'preview stale') + '，请重新预览', 'danger');
    }
  } catch (error) {
    importPreviewState = null;
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (confirmBtn) confirmBtn.disabled = true;
    closeImportDialog();
    flash('导入失败：' + errorText(error), 'danger');
  }
}
// FR-51: dialog focus containment + Escape to close.
if (typeof document.addEventListener === 'function') document.addEventListener('keydown', function (event) {
  const dialog = document.getElementById('importDialog');
  if (!dialog || dialog.hidden) return;
  if (event.key === 'Escape') { event.preventDefault(); closeImportDialog(); return; }
  if (event.key !== 'Tab') return;
  const focusable = Array.prototype.slice.call(dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
    .filter(function (node) { return !node.disabled && node.offsetParent !== null; });
  if (focusable.length === 0) { event.preventDefault(); return; }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
function filterMemories() {
  const input = document.getElementById('memorySearch');
  const q = (input && input.value ? input.value : '').trim().toLowerCase();
  const cards = vizCards.querySelectorAll('.item');
  for (let i = 0; i < cards.length; i++) {
    const hay = String(cards[i].getAttribute('data-search') || cards[i].textContent || '').toLowerCase();
    cards[i].hidden = q.length > 0 && hay.indexOf(q) === -1;
  }
}
function correctionLine(c) {
  return '原：' + c.oldContent + ' → 现：' + c.newContent + '（' + (c.source === 'external' ? '外部修订' : '内部修订') + (c.reason ? '，理由：' + c.reason : '') + '，' + fmtTime(c.createdAt) + '）';
}
function setVizTab(name) {
  const tabs = document.querySelectorAll('[data-viz]');
  for (let i = 0; i < tabs.length; i++) {
    const active = tabs[i].getAttribute('data-viz') === name;
    tabs[i].className = active ? 'tab active' : 'tab';
    tabs[i].setAttribute('aria-selected', active ? 'true' : 'false');
  }
}
function vizError(label, error, box) {
  const target = box || vizCards;
  clearNode(target);
  target.appendChild(el('div', 'empty', label + '：' + errorText(error)));
  vizShow(label + ': ' + (error && error.message ? error.message : error));
}
async function loadMemories() {
  setVizTab('memories');
  try {
    const data = await getJson('/api/memories?limit=20');
    const lines = [];
    const items = data.items || [];
    const quarantine = (data.quarantine && data.quarantine.diaryIds) || [];
    clearNode(vizCards);
    if (quarantine.length > 0) {
      lines.push('隔离标识（legacy_diary_quarantined）：' + quarantine.join(', '));
      const note = el('div', 'notice');
      note.appendChild(badge('已隔离', 'warn'));
      note.appendChild(el('span', null, '隔离标识（legacy_diary_quarantined）：' + quarantine.join(', ')));
      vizCards.appendChild(note);
    }
    for (const item of items) {
      const badges = [];
      if (item.quarantined) badges.push('已隔离');
      if (!item.source_id) badges.push('无来源');
      if (item.uncertain) badges.push('不确定/存在未解决冲突');
      lines.push('· ' + item.id + ' · ' + (item.role || 'memory') + ' · ' + fmtTime(item.created_at) + (badges.length ? ' [' + badges.join(' | ') + ']' : ''));
      lines.push('  现：' + item.content);
      const card = el('article', 'item');
      card.setAttribute('data-search', item.id + ' ' + (item.content || '') + ' ' + (item.role || '') + ' ' + badges.join(' '));
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', item.id));
      meta.appendChild(el('span', null, roleLabel(item.role) + (item.kind ? ' / ' + kindLabel(item.kind) : '') + ' · ' + fmtTime(item.created_at)));
      if (item.quarantined) meta.appendChild(badge('已隔离', 'warn'));
      if (!item.source_id) meta.appendChild(badge('无来源', 'muted'));
      if (item.uncertain) meta.appendChild(badge('不确定（存在未解决冲突）', 'warn'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', item.content));
      for (const c of item.corrections || []) {
        const text = correctionLine(c);
        lines.push('  ' + text);
        const corr = el('div', 'correction');
        corr.appendChild(badge(c.source === 'external' ? '外部修订' : '内部修订', c.source === 'external' ? 'info' : 'muted'));
        corr.appendChild(document.createTextNode(' ' + text));
        card.appendChild(corr);
      }
      for (const conflict of item.conflicts || []) {
        const text = '冲突：' + conflict.id + ' 状态=' + conflictStatusText(conflict.status) + (conflict.reason ? ' 理由=' + conflict.reason : '');
        lines.push('  ' + text);
        card.appendChild(el('div', 'conflict', text));
      }
      const actions = el('div', 'item-actions');
      const editBtn = el('button', 'btn btn-sm', '编辑');
      editBtn.type = 'button';
      editBtn.addEventListener('click', function () { editMemory(item.id, item.content, card) });
      const removeBtn = el('button', 'btn btn-sm btn-danger', '删除');
      removeBtn.type = 'button';
      removeBtn.addEventListener('click', function () { deleteMemory(item.id, card, removeBtn) });
      actions.appendChild(editBtn);
      actions.appendChild(removeBtn);
      card.appendChild(actions);
      vizCards.appendChild(card);
    }
    if (items.length === 0) {
      lines.push('（暂无记忆）');
      vizCards.appendChild(el('div', 'empty', '还没有记忆。你和 AI 对话后，这里会出现记忆片段；也可以点右上角「刷新记忆」重新加载。'));
    }
    filterMemories();
    vizShow(lines.join('\\n'));
  } catch (error) { vizError('加载记忆失败', error, vizCards) }
}
async function loadTimelinePage(offset) {
  setVizTab('timeline');
  const box = document.getElementById('timelineCards') || vizCards;
  const start = Number.isFinite(Number(offset)) ? Math.max(0, Number(offset)) : 0;
  const kindParam = currentTimelineKind === 'all' ? '' : ('&kind=' + currentTimelineKind);
  try {
    const data = await getJson('/api/timeline?limit=20&offset=' + start + kindParam);
    const lines = [];
    const groupedBox = document.getElementById('timelineGrouped');
    if (groupedBox) {
      if (start === 0) clearNode(groupedBox);
      const feedItems = Array.isArray(data.items) ? data.items : [];
      let lastDay = null;
      for (const item of feedItems) {
        const day = item.createdAt ? new Date(Number(item.createdAt)).toLocaleDateString() : (item.day || '未知日期');
        if (day !== lastDay) { groupedBox.appendChild(el('div', 'viz-h', day)); lastDay = day; }
        const card = el('article', 'item');
        if (item.type === 'sleep') {
          card.appendChild(el('div', 'item-meta', '整理回执 · ' + fmtTime(item.createdAt) + ' · ' + processStatusText(item.status)));
          card.appendChild(el('div', 'item-content', '新留下 ' + (item.newKept === null || item.newKept === undefined ? 0 : item.newKept) + ' 条，归档 ' + (item.archived === null || item.archived === undefined ? 0 : item.archived) + ' 条'));
          const expand = el('button', 'btn btn-sm', '展开回执');
          expand.type = 'button';
          expand.addEventListener('click', function () {
            getJson('/api/sleep/runs?limit=1').then(function (r) {
              const receipt = (r.items || [])[0] || {};
              card.appendChild(el('div', 'hint', '状态：' + processStatusText(receipt.status) + ' · 开始：' + fmtTime(receipt.startedAt) + ' · 结束：' + fmtTime(receipt.finishedAt)));
            }).catch(function () {});
          });
          card.appendChild(expand);
        } else {
          card.appendChild(el('div', 'item-meta', (item.type === 'diary' ? '日记' : '反思') + ' · ' + (item.day || fmtTime(item.createdAt))));
          card.appendChild(el('div', 'item-content', item.text || ''));
        }
        groupedBox.appendChild(card);
      }
      if (feedItems.length === 0) {
        groupedBox.appendChild(el('div', 'empty', currentTimelineKind === 'sleep' ? '还没有整理记录。今晚安静时会第一次整理。' : '还没有日记或反思。'));
      }
      currentTimelineCount = start + feedItems.length;
      const totalNode = document.getElementById('timelineTotal');
      if (totalNode) totalNode.textContent = '共 ' + (data.total === null || data.total === undefined ? feedItems.length : data.total) + ' 条';
      const moreBtn = document.getElementById('timelineMore');
      if (moreBtn) moreBtn.hidden = !(Number(data.total || 0) > currentTimelineCount);
    }
    const quarantine = (data.quarantine && data.quarantine.diaryIds) || [];
    clearNode(box);
    box.appendChild(el('div', 'viz-h', '日记（来源 / 隔离 / 反思引用）'));
    lines.push('日记（来源 / 隔离 / 反思引用）：');
    for (const d of data.diary || []) {
      const tags = [];
      if (d.quarantined) tags.push('已隔离');
      tags.push((d.sourceRefs && d.sourceRefs.length) ? '来源: ' + d.sourceRefs.join(', ') : '无来源');
      if (d.referencedByReflections && d.referencedByReflections.length) tags.push('被反思引用: ' + d.referencedByReflections.join(', '));
      lines.push('· ' + d.day + ' · ' + d.id + ' [' + tags.join(' | ') + ']');
      lines.push('  ' + d.text);
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', d.id));
      meta.appendChild(el('span', null, d.day));
      if (d.quarantined) meta.appendChild(badge('已隔离', 'warn'));
      if (d.sourceRefs && d.sourceRefs.length) meta.appendChild(badge('来源: ' + d.sourceRefs.join(', '), 'info'));
      else meta.appendChild(badge('无来源', 'muted'));
      if (d.referencedByReflections && d.referencedByReflections.length) meta.appendChild(badge('被反思引用: ' + d.referencedByReflections.join(', '), 'muted'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', d.text));
      box.appendChild(card);
    }
    if ((data.diary || []).length === 0) {
      box.appendChild(el('div', 'empty', '还没有日记。AI 每天可能写一篇日记，写好后会出现在这里。'));
    }
    if (quarantine.length > 0) {
      lines.push('隔离标识（legacy_diary_quarantined）：' + quarantine.join(', '));
      const note = el('div', 'notice');
      note.appendChild(badge('已隔离', 'warn'));
      note.appendChild(el('span', null, '隔离标识（legacy_diary_quarantined）：' + quarantine.join(', ')));
      box.appendChild(note);
    }
    box.appendChild(el('div', 'viz-h', '反思（含证据）'));
    lines.push('反思（含证据）：');
    for (const r of data.reflections || []) {
      const evidence = (r.evidenceRefs && r.evidenceRefs.length) ? r.evidenceRefs.join(', ') : (r.evidenceSource === 'unavailable' ? '无证据记录' : '—');
      lines.push('· ' + r.day + ' · ' + r.id + ' [证据: ' + evidence + ']');
      lines.push('  ' + r.text);
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', r.id));
      meta.appendChild(el('span', null, r.day));
      meta.appendChild(badge('证据: ' + evidence, r.evidenceSource === 'unavailable' ? 'muted' : 'info'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', r.text));
      box.appendChild(card);
    }
    if ((data.reflections || []).length === 0) {
      box.appendChild(el('div', 'empty', '还没有反思。系统整理完记忆后，反思会出现在这里。'));
    }
    const selfStates = data.selfStates || [];
    if (selfStates.length > 0) {
      box.appendChild(el('div', 'viz-h', '自状态'));
      lines.push('自状态：');
      for (const x of selfStates) {
        lines.push('· v' + x.version + ' · ' + fmtTime(x.created_at));
        lines.push('  ' + x.text);
        const card = el('article', 'item');
        const meta = el('div', 'item-meta');
        meta.appendChild(el('span', 'item-id', 'v' + x.version));
        meta.appendChild(el('span', null, fmtTime(x.created_at)));
        card.appendChild(meta);
        card.appendChild(el('div', 'item-content', x.text));
        box.appendChild(card);
      }
    }
    const pending = data.retryPending && typeof data.retryPending === 'object' ? Number(data.retryPending.count || 0) : Number(data.retryPending || 0);
    if (pending > 0) {
      lines.push('反思待重试：' + pending);
      const note = el('div', 'notice');
      note.appendChild(badge('反思待重试：' + pending, 'warn'));
      note.appendChild(el('span', null, '后台反思/整合上一轮没有完成，候选已保留；无需操作，下次会自动重试。'));
      box.appendChild(note);
    }
    vizShow(lines.join('\\n'));
  } catch (error) { vizError('加载时间线失败', error, box) }
}
async function loadExpressions() {
  setVizTab('expressions');
  const box = document.getElementById('govCards') || vizCards;
  try {
    const data = await getJson('/api/expressions?limit=20');
    const lines = [];
    clearNode(box);
    const note = el('div', 'notice', data.note || '主体表达不等于用户授权。');
    box.appendChild(note);
    lines.push(data.note || '主体表达不等于用户授权。');
    box.appendChild(el('div', 'viz-h', '主体表达（type: expression）'));
    lines.push('主体表达（type: expression）：');
    const expressions = data.expressions || [];
    for (const x of expressions) {
      lines.push('· ' + x.id + ' · ' + (x.subjectExpression || '—') + ' · action=' + x.action + ' · 状态=' + x.status + ' · scope=' + JSON.stringify(x.scope || {}) + ' · targets=' + JSON.stringify(x.targets || []));
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', x.id));
      meta.appendChild(badge(x.subjectExpression || '—', 'info'));
      meta.appendChild(badge('action=' + x.action, 'muted'));
      meta.appendChild(badge('状态=' + x.status, x.status === 'active' ? 'ok' : 'muted'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', 'scope: ' + JSON.stringify(x.scope || {}) + ' · targets: ' + JSON.stringify(x.targets || [])));
      box.appendChild(card);
    }
    if (expressions.length === 0) {
      lines.push('（暂无主体表达）');
      box.appendChild(el('div', 'empty', '还没有主体表达。AI 从对话里读到明确意愿时，会记录在这里。'));
    }
    box.appendChild(el('div', 'viz-h', '用户授权（type: authorization）'));
    lines.push('用户授权（type: authorization）：');
    const authorizations = data.authorizations || [];
    for (const x of authorizations) {
      lines.push('· ' + x.id + ' · action=' + x.action + ' · 状态=' + x.status + ' · decision=' + (x.decisionCode || '—') + ' · scope=' + JSON.stringify(x.scope || {}) + ' · targets=' + JSON.stringify(x.targets || []) + ' · session=' + (x.grantorSessionRef || '—') + ' epoch=' + (x.grantorEpoch === null || x.grantorEpoch === undefined ? '—' : x.grantorEpoch));
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', x.id));
      meta.appendChild(badge('action=' + x.action, 'info'));
      meta.appendChild(badge('状态=' + x.status, x.status === 'active' ? 'ok' : 'muted'));
      meta.appendChild(badge('decision=' + (x.decisionCode || '—'), 'muted'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', 'scope: ' + JSON.stringify(x.scope || {}) + ' · targets: ' + JSON.stringify(x.targets || []) + ' · session: ' + (x.grantorSessionRef || '—') + ' · epoch: ' + (x.grantorEpoch === null || x.grantorEpoch === undefined ? '—' : x.grantorEpoch)));
      box.appendChild(card);
    }
    if (authorizations.length === 0) {
      lines.push('（暂无用户授权）');
      box.appendChild(el('div', 'empty', '还没有用户授权。需要做删除、恢复或生命周期切换时，可以在这里生成 owner 授权。'));
    }
    vizShow(lines.join('\\n'));
  } catch (error) { vizError('加载主体表达失败', error, box) }
}
function package() {
  // The health strip shows "上次备份"; refresh it once the backup returns.
  call('/api/package', 'POST', {}).then(function () { loadObservability() });
}
function verify() { call('/api/verify', 'POST', { path: value('verifyPath') }) }
function restorePackage() {
  const authRef = value('rAuth');
  if (!authRef) { flash('恢复需要 owner 授权 ref（authorizationRef）；未发送请求。', 'danger'); return; }
  const sessionRef = value('rSession');
  if (!sessionRef) { flash('恢复需要显式执行会话 sessionRef；未发送请求。', 'danger'); return; }
  const epoch = parseEpochInput('rEpoch');
  if (epoch === null) { flash('恢复需要显式 epoch（非负整数，当前生命周期 epoch）；未发送请求。', 'danger'); return; }
  if (Number.isNaN(epoch)) { flash('epoch 必须是非负整数；未发送请求。', 'danger'); return; }
  call('/api/restore-package', 'POST', {
    package: value('rPackage'), target: value('rTarget'), ledger: value('rLedger'),
    hwm: value('rHwm'), authorizationRef: authRef,
    sessionRef: sessionRef, epoch: epoch,
    ackManualAnchorAudit: document.getElementById('rAck').checked,
  })
}
let delArmed = false;
function del() {
  const confirmInput = document.getElementById('delConfirm');
  const confirmation = confirmInput ? String(confirmInput.value || '').trim() : '';
  if (confirmation !== 'DELETE') {
    flash('删除需要先在「确认文本」里输入 DELETE；未发送请求。', 'danger');
    return;
  }
  const authRef = value('dAuth');
  if (!authRef) { flash('删除需要 owner 授权 ref（authorizationRef）；未发送请求。', 'danger'); return; }
  const sessionRef = value('dSession');
  if (!sessionRef) { flash('删除需要显式执行会话 sessionRef；未发送请求。', 'danger'); return; }
  const epoch = parseEpochInput('dEpoch');
  if (epoch === null) { flash('删除需要显式 epoch（非负整数，当前生命周期 epoch）；未发送请求。', 'danger'); return; }
  if (Number.isNaN(epoch)) { flash('epoch 必须是非负整数；未发送请求。', 'danger'); return; }
  if (!delArmed) {
    delArmed = true;
    const delBtnNode = document.getElementById('delBtn');
    if (delBtnNode) delBtnNode.textContent = '确认删除（不可撤销）';
    flash('再点一次「确认删除（不可撤销）」才会执行；点「取消」可放弃。', 'danger');
    return;
  }
  delArmed = false;
  const delBtnNode2 = document.getElementById('delBtn');
  if (delBtnNode2) delBtnNode2.textContent = '删除';
  call('/api/delete-inventory', 'POST', {
    db: value('del') || ${JSON.stringify(effectiveDbPath)}, confirm: confirmation,
    authorizationRef: authRef, sessionRef: sessionRef, epoch: epoch,
  });
}
function cancelDelete() {
  delArmed = false;
  const delBtnNode = document.getElementById('delBtn');
  if (delBtnNode) delBtnNode.textContent = '删除';
  flash('已取消删除，未发送请求。', 'ok');
}
function parseEpochInput(id) {
  const raw = value(id);
  if (raw === '') return null;
  if (!/^[0-9]+$/.test(raw)) return NaN;
  return Number(raw);
}
function splitTargets(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  return text.split(',').map(function (x) { return x.trim() }).filter(function (x) { return x.length > 0 });
}
async function createAuthorization() {
  const action = value('authAction');
  if (!action) { flash('请填写授权动作 action（例如 deleted）；未发送请求。', 'danger'); return; }
  const expiresRaw = value('authExpires');
  let expiresAt = Number(expiresRaw);
  if (expiresRaw !== '' && !Number.isFinite(expiresAt)) expiresAt = Date.parse(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    flash('请填写未来的 expiresAt（毫秒时间戳或 ISO 时间）；未发送请求。', 'danger');
    return;
  }
  const grantorSessionRef = value('authSession');
  if (!grantorSessionRef) { flash('生成 owner 授权需要显式填写 grantorSessionRef（执行会话）；未发送请求。', 'danger'); return; }
  const grantorEpoch = parseEpochInput('authEpoch');
  if (grantorEpoch === null || Number.isNaN(grantorEpoch)) {
    flash('生成 owner 授权需要显式填写 grantorEpoch（非负整数）；未发送请求。', 'danger');
    return;
  }
  let scope = null;
  try { scope = JSON.parse(value('authScope') || 'null') } catch (error) { scope = null }
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    flash('scope 必须是合法 JSON 对象（例如 {"action":"deleted"}）；未发送请求。', 'danger');
    return;
  }
  const payload = {
    action: action,
    decisionCode: value('authDecision') || 'owner_request',
    expiresAt: expiresAt,
    grantorSessionRef: grantorSessionRef,
    grantorEpoch: grantorEpoch,
    scope: scope,
    targets: splitTargets(value('authTargets')),
  };
  const note = value('authNote');
  if (note) payload.decisionNote = note;
  const result = await call('/api/authorization', 'POST', payload);
  if (result && result.authorizationId) {
    const refInput = document.getElementById('govAuth');
    if (refInput && !refInput.value) refInput.value = result.authorizationId;
    loadExpressions();
  }
}
async function transitionLifecycle() {
  const to = value('govTo');
  if (!to) { flash('请先选择目标生命周期状态；未发送请求。', 'danger'); return; }
  const payload = { to: to, reason: value('govReason') || 'ui-transition' };
  const authRef = value('govAuth');
  const highRisk = to === 'retired' || to === 'deleted' || (to === 'active' && currentLifecycleState !== 'seed');
  if (highRisk) {
    if (!authRef) {
      flash('高风险转换需要 owner 授权 ref（authorizationRef）；生命周期未变更，未发送请求。', 'danger');
      return;
    }
    if (!value('govSession')) {
      flash('高风险转换需要显式执行会话 sessionRef；生命周期未变更，未发送请求。', 'danger');
      return;
    }
    const epoch = parseEpochInput('govEpoch');
    if (epoch === null || Number.isNaN(epoch)) {
      flash('高风险转换需要显式 epoch（非负整数）；生命周期未变更，未发送请求。', 'danger');
      return;
    }
    payload.authorizationRef = authRef;
    payload.sessionRef = value('govSession');
    payload.epoch = epoch;
  }
  const result = await call('/api/lifecycle/transition', 'POST', payload);
  if (result && result.ok !== false) status();
}
function openMemoryEditor(card, id, current) {
  const existing = card.querySelector ? card.querySelector('.item-editor') : null;
  if (existing) { if (existing.parentNode) existing.parentNode.removeChild(existing); return; }
  const editor = el('div', 'item-editor');
  editor.setAttribute('data-memory-id', String(id));
  const input = document.createElement('textarea');
  input.className = 'item-editor-input';
  input.value = current === undefined || current === null ? '' : String(current);
  input.setAttribute('aria-label', '编辑记忆内容');
  input.rows = 4;
  editor.appendChild(input);
  const actions = el('div', 'item-editor-actions');
  const save = el('button', 'btn btn-sm btn-primary', '保存');
  save.type = 'button';
  const cancel = el('button', 'btn btn-sm', '取消');
  cancel.type = 'button';
  const note = el('span', 'muted small', '保存后原值会保留为纠错记录；取消不会改动数据。');
  const error = el('div', 'item-editor-error');
  error.hidden = true;
  const setSaving = function (saving) {
    save.disabled = saving;
    cancel.disabled = saving;
    save.textContent = saving ? '保存中…' : '保存';
  };
  const close = function () { if (editor.parentNode) editor.parentNode.removeChild(editor); };
  cancel.addEventListener('click', function () { close(); });
  input.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save.click(); }
  });
  save.addEventListener('click', function () {
    if (save.disabled) return;
    const next = input.value;
    if (next === current) { close(); return; }
    setSaving(true);
    error.hidden = true;
    call('/api/memory/update', 'POST', { id: id, content: next, reason: 'ui-edit' }).then(function (result) {
      if (result && result.ok !== false) { close(); loadMemories(); return; }
      setSaving(false);
      error.hidden = false;
      error.textContent = '保存失败：服务端未确认成功，数据未改动。';
    }).catch(function (failure) {
      setSaving(false);
      error.hidden = false;
      error.textContent = '保存失败：' + (failure && failure.message ? failure.message : String(failure));
    });
  });
  actions.appendChild(save);
  actions.appendChild(cancel);
  actions.appendChild(note);
  editor.appendChild(actions);
  editor.appendChild(error);
  card.appendChild(editor);
  if (input.focus) input.focus();
}
function editMemory(id, current, card) {
  if (card) openMemoryEditor(card, id, current);
}
function deleteMemory(id, card, button) {
  if (!button) return;
  if (button.getAttribute('data-armed') !== '1') {
    button.setAttribute('data-armed', '1');
    button.textContent = '确认删除';
    const previous = button.parentNode ? button.parentNode.querySelector('.memory-delete-cancel') : null;
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    const cancel = el('button', 'btn btn-sm memory-delete-cancel', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      button.removeAttribute('data-armed');
      button.textContent = '删除';
      if (cancel.parentNode) cancel.parentNode.removeChild(cancel);
    });
    if (button.parentNode) button.parentNode.appendChild(cancel);
    return;
  }
  button.disabled = true;
  call('/api/memory/delete', 'POST', { id: id }).then(function (result) {
    if (result && result.ok !== false) loadMemories();
    else button.disabled = false;
  }).catch(function () { button.disabled = false; });
}
status()
/* ---- v1.0 batch 3: 3210「资料」tab (FR-47; C-23) — owner only, no recall ---- */
let docEditId = null;
function docSnippetText(text) { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120) }
function docAuthorLabel(author) { return author === 'owner' ? '你写的' : (author === 'agent_proposal' ? '采纳的提议' : (author === 'import' ? '导入' : String(author || ''))) }
function docStatusLabel(status) { return status === 'archived' ? '已归档' : (status === 'draft' ? '草稿' : '可用') }
function docOriginLabel(origin) { return origin === 'user_direct' ? '你写的（可信）' : (origin === 'agent_derived' ? '来自提议（信任较低）' : (origin === 'external_untrusted' ? '导入（不可信）' : String(origin || ''))) }
function docAuthFields() {
  const epochRaw = value('docEpoch');
  const payload = { authorizationRef: value('docAuth'), sessionRef: value('docSession'), epoch: epochRaw === '' ? null : Number(epochRaw) };
  const targetsRaw = value('docTargets');
  if (targetsRaw) payload.targets = targetsRaw.split(',').map(function (s) { return s.trim() }).filter(Boolean);
  return payload;
}
function resetDocEditor() {
  docEditId = null;
  document.getElementById('docEditId').value = '';
  document.getElementById('docBaseVersion').value = '';
  document.getElementById('docTitle').value = '';
  document.getElementById('docContent').value = '';
  document.getElementById('docEditorTitle').textContent = '新建资料';
  clearNode(document.getElementById('docVersions'));
}
function renderDocVersions(versions) {
  const box = document.getElementById('docVersions'); clearNode(box);
  box.appendChild(el('div', 'viz-h', '版本历史（旧版只读）'));
  if (!versions || !versions.length) { box.appendChild(el('div', 'hint', '暂无版本')); return; }
  versions.forEach(function (v) {
    const row = el('div', 'notice');
    row.appendChild(el('span', null, 'v' + v.version + ' · ' + docAuthorLabel(v.author) + ' · ' + fmtTime(v.createdAt)));
    const view = el('button', 'btn btn-sm', '看这一版'); view.type = 'button';
    view.addEventListener('click', function () { showDocVersion(docEditId, v.version); });
    row.appendChild(view);
    box.appendChild(row);
  });
}
async function showDocVersion(id, version) {
  if (!id) return;
  try {
    const data = await getJson('/api/documents/' + encodeURIComponent(id) + '/versions/' + encodeURIComponent(version));
    if (data && data.version) {
      document.getElementById('docContent').value = data.version.contentMd || '';
      flash('已把 v' + version + ' 的正文载入编辑框（只读参考）；要保存为新版本请点「保存资料」。', 'ok');
    }
  } catch (error) { flash('读取版本失败：' + errorText(error), 'danger'); }
}
async function enterDocEdit(id) {
  try {
    const data = await getJson('/api/documents/' + encodeURIComponent(id));
    if (!data || !data.document) return;
    const d = data.document;
    docEditId = d.id;
    document.getElementById('docEditId').value = d.id;
    document.getElementById('docBaseVersion').value = String(d.currentVersion);
    document.getElementById('docTitle').value = d.title;
    document.getElementById('docContent').value = d.contentMd || '';
    document.getElementById('docEditorTitle').textContent = '编辑资料 · 当前版本 v' + d.currentVersion + ' · ' + docOriginLabel(d.originType);
    renderDocVersions(data.versions || []);
  } catch (error) { flash('打开资料失败：' + errorText(error), 'danger'); }
}
async function saveDoc() {
  const title = value('docTitle');
  const contentMd = document.getElementById('docContent').value;
  if (!title) { flash('请先填写标题。', 'danger'); return; }
  if (!contentMd.trim()) { flash('请先填写正文。', 'danger'); return; }
  if (docEditId) {
    const baseVersion = Number(value('docBaseVersion'));
    const data = await call('/api/documents/' + encodeURIComponent(docEditId), 'PUT', { baseVersion: baseVersion, title: title, contentMd: contentMd });
    if (data && data.ok) { resetDocEditor(); loadDocs(); loadDocProposals(); }
  } else {
    const data = await call('/api/documents', 'POST', { title: title, contentMd: contentMd });
    if (data && data.ok) { resetDocEditor(); loadDocs(); }
  }
}
function docCard(item) {
  const card = el('article', 'item');
  const head = el('div', null);
  head.appendChild(el('b', null, item.title));
  head.appendChild(el('span', null, ' '));
  head.appendChild(badge(docStatusLabel(item.status), item.status === 'archived' ? 'muted' : 'ok'));
  card.appendChild(head);
  card.appendChild(el('div', 'conflict', 'v' + item.currentVersion + ' · 更新于 ' + fmtTime(item.updatedAt) + ' · ' + docOriginLabel(item.originType)));
  const actions = el('div', 'btn-row');
  const open = el('button', 'btn btn-sm', '打开 / 编辑'); open.type = 'button';
  open.addEventListener('click', function () { enterDocEdit(item.id); });
  actions.appendChild(open);
  if (item.status === 'archived') {
    const restore = el('button', 'btn btn-sm', '恢复'); restore.type = 'button';
    restore.addEventListener('click', function () {
      call('/api/documents/' + encodeURIComponent(item.id) + '/restore', 'POST', {}).then(function (data) { if (data && data.ok) loadDocs(); });
    });
    actions.appendChild(restore);
  } else {
    const archive = el('button', 'btn btn-sm', '归档'); archive.type = 'button';
    archive.addEventListener('click', function () {
      call('/api/documents/' + encodeURIComponent(item.id) + '/archive', 'POST', {}).then(function (data) { if (data && data.ok) loadDocs(); });
    });
    actions.appendChild(archive);
  }
  const del = el('button', 'btn btn-danger btn-sm', '删除'); del.type = 'button';
  del.addEventListener('click', function () { deleteDoc(item.id, del); });
  actions.appendChild(del);
  card.appendChild(actions);
  return card;
}
function deleteDoc(id, button) {
  if (!button) return;
  if (button.getAttribute('data-armed') !== '1') {
    button.setAttribute('data-armed', '1');
    button.textContent = '确认删除（不可撤销）';
    return;
  }
  const fields = docAuthFields();
  if (!fields.authorizationRef || !fields.sessionRef || fields.epoch === null || !Number.isFinite(fields.epoch)) {
    flash('删除需要 C-08 授权：请先在下方「删除资料」里填 owner 授权 ref、执行会话与 epoch；本次没有发送请求。', 'danger');
    return;
  }
  call('/api/documents/' + encodeURIComponent(id), 'DELETE', fields).then(function (data) {
    if (data && data.ok) { if (docEditId === id) resetDocEditor(); loadDocs(); loadDocProposals(); }
  });
}
async function loadDocs() {
  const box = document.getElementById('docList');
  if (!box) return;
  try {
    const data = await getJson('/api/documents');
    const items = (data && data.items) || [];
    clearNode(box);
    const empty = document.getElementById('docEmpty');
    if (empty) empty.textContent = items.length ? '' : '还没有资料。在下面「新建资料」里写好标题和正文，再点「保存资料」；也可以从别处导入。资料只在这里由你自己查，不会自动带进对话。';
    items.forEach(function (item) { box.appendChild(docCard(item)); });
  } catch (error) { flash('读取资料失败：' + errorText(error), 'danger'); }
}
async function searchDocs() {
  const q = value('docSearchInput');
  const box = document.getElementById('docSearchResults');
  if (!box) return;
  clearNode(box);
  if (!q) { flash('请输入要搜索的关键词。', 'danger'); return; }
  try {
    const data = await getJson('/api/documents/search?q=' + encodeURIComponent(q));
    const items = (data && data.items) || [];
    if (!items.length) { box.appendChild(el('div', 'hint', '没有找到匹配「' + q + '」的资料（只搜你当前可用的资料）。')); return; }
    items.forEach(function (item) {
      const card = el('article', 'item');
      card.appendChild(el('b', null, item.title));
      card.appendChild(el('div', 'conflict', 'v' + item.currentVersion + ' · ' + fmtTime(item.updatedAt) + ' · ' + docOriginLabel(item.originType)));
      card.appendChild(el('div', 'hint', item.snippet || '（无摘要）'));
      const open = el('button', 'btn btn-sm', '打开 / 编辑'); open.type = 'button';
      open.addEventListener('click', function () { enterDocEdit(item.id); });
      card.appendChild(open);
      box.appendChild(card);
    });
  } catch (error) { flash('搜索资料失败：' + errorText(error), 'danger'); }
}
function clearDocSearch() {
  const input = document.getElementById('docSearchInput');
  if (input) input.value = '';
  const box = document.getElementById('docSearchResults');
  if (box) clearNode(box);
}
async function loadDocProposals() {
  const box = document.getElementById('docProposalList');
  if (!box) return;
  try {
    const data = await getJson('/api/document-proposals?status=proposed');
    const items = (data && data.items) || [];
    clearNode(box);
    const empty = document.getElementById('docProposalEmpty');
    if (empty) empty.textContent = items.length ? '' : '没有待审核的提议。AI 提交的修改会先出现在这里，等你决定。';
    items.forEach(function (p) {
      const card = el('article', 'item');
      card.appendChild(el('b', null, p.title || '（不改标题）'));
      card.appendChild(el('div', 'conflict', (p.documentId ? '改已有资料' : '新建资料') + (p.baseVersion !== null && p.baseVersion !== undefined ? ' · 基于 v' + p.baseVersion : '') + (p.reason ? ' · ' + p.reason : '')));
      card.appendChild(el('div', 'hint', docSnippetText(p.contentMd)));
      const actions = el('div', 'btn-row');
      const accept = el('button', 'btn btn-primary btn-sm', '采纳'); accept.type = 'button';
      accept.addEventListener('click', function () {
        call('/api/document-proposals/' + encodeURIComponent(p.id) + '/accept', 'POST', {}).then(function (data) {
          if (data && data.ok) { loadDocProposals(); loadDocs(); if (docEditId === (data.documentId || p.documentId)) enterDocEdit(docEditId); }
        });
      });
      const reject = el('button', 'btn btn-sm', '拒绝'); reject.type = 'button';
      reject.addEventListener('click', function () {
        call('/api/document-proposals/' + encodeURIComponent(p.id) + '/reject', 'POST', {}).then(function (data) { if (data && data.ok) loadDocProposals(); });
      });
      actions.appendChild(accept); actions.appendChild(reject);
      card.appendChild(actions);
      box.appendChild(card);
    });
  } catch (error) { flash('读取提议失败：' + errorText(error), 'danger'); }
}
</script></body></html>`
  }

  const server = createServer(async (req, res) => {
    try {
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('vary', 'Origin')

      /* ---- Host / Origin gate: same-origin or explicitly controlled only ---- */
      const hostInfo = parseHostHeader(headerValue(req, 'host'))
      const hostTrusted = hostInfo !== null && trustedHostSet.has(hostInfo.hostname)
      const originHeader = headerValue(req, 'origin')
      const origin = originHeader === undefined ? null : parseOrigin(originHeader)
      const sameOrigin = origin !== null && hostTrusted && origin === `http://${hostInfo.host}`
      // Loopback siblings (e.g. the DSH Web GUI on 127.0.0.1:3080 calling this
      // server on 127.0.0.1:3210) are controlled local origins. The token is
      // still required for every API call; a foreign Host forbids the match.
      const loopbackOrigin = origin !== null && hostTrusted && isLoopbackOrigin(origin)
      const originAllowed = origin !== null && (sameOrigin || loopbackOrigin || allowedOriginSet.has(origin))
      const fetchSite = headerValue(req, 'sec-fetch-site')
      const fetchSiteSameOrigin = fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none'
      // Cross-port loopback fetches are same-site (not same-origin) in browsers.
      const fetchSiteOkForOrigin = fetchSiteSameOrigin || fetchSite === 'same-site'
      if (originHeader !== undefined) {
        if (!originAllowed || !fetchSiteOkForOrigin) {
          return json(res, 403, {
            ok: false, error: 'origin is not allowed', code: 'UI_ORIGIN_FORBIDDEN',
            hint: '请通过本机回环地址访问（http://127.0.0.1:3210 或同机 DSH 面板），不要从外部站点调用。',
          })
        }
        // Controlled CORS: echo only this exact origin, never '*'.
        res.setHeader('access-control-allow-origin', origin)
        res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS')
        res.setHeader('access-control-allow-headers', ALLOWED_API_HEADERS)
        res.setHeader('access-control-max-age', '600')
      } else {
        if (!hostTrusted) {
          return json(res, 403, {
            ok: false, error: 'host is not allowed', code: 'UI_HOST_FORBIDDEN',
            hint: '请通过 http://127.0.0.1:3210（或 localhost / [::1]）访问本机维护服务。',
          })
        }
        if (!fetchSiteSameOrigin) {
          return json(res, 403, {
            ok: false, error: 'cross-site request rejected', code: 'UI_ORIGIN_FORBIDDEN',
            hint: '请通过本机回环页面发起请求，不要从其他站点跨站调用。',
          })
        }
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
      const url = new URL(req.url, 'http://127.0.0.1')

      // Maintenance page: local navigation only. It embeds the capability token,
      // so it is never served to a foreign (even allow-listed) Origin.
      if (req.method === 'GET' && url.pathname === '/') {
        if (!hostTrusted || (origin !== null && !sameOrigin)) {
          return json(res, 403, {
            ok: false, error: 'maintenance page is only served to the local origin', code: 'UI_ORIGIN_FORBIDDEN',
            hint: '请在运行 life-ui 的本机浏览器打开 http://127.0.0.1:3210；页面内嵌 token，不会提供给外部来源。',
          })
        }
        res.setHeader('content-security-policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        res.setHeader('x-frame-options', 'DENY')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        // Audit v1.0 UX P1-5 (lead decision): 3210 is Chinese-only for now.
        // The stored locale (ui-settings.locale) and the en dictionary remain
        // an internal capability, but the maintenance page always renders zh.
        return res.end(page('zh'))
      }

      /* ---- Local auto-pair: loopback sibling origins only, no token ---- */
      // The DSH panel is a loopback sibling (http://127.0.0.1:3080) and cannot
      // read the token embedded in the maintenance page (cross-origin). Copying
      // it by hand on the same machine is needless friction, so an explicit
      // loopback Origin (trusted Host + same-site Fetch Metadata) may fetch
      // the token directly. Foreign origins (even allow-listed ones),
      // origin-less callers and DNS-rebinding shapes are refused; every other
      // API call still requires the token.
      if (req.method === 'GET' && url.pathname === '/api/pair') {
        if (!loopbackOrigin || !fetchSiteOkForOrigin) {
          return json(res, 403, {
            ok: false, error: 'auto-pair is only available to loopback origins', code: 'UI_PAIR_FORBIDDEN',
            hint: '自动配对仅对本机回环页面开放（例如 http://127.0.0.1:3080 的「生命记忆」面板）；其他来源请打开 http://127.0.0.1:3210 手动配对。',
          })
        }
        return json(res, 200, { ok: true, token: capability.token })
      }

      /* ---- Capability token gate: every API call (reads, exports, writes) ---- */
      const providedToken = requestToken(req)
      if (providedToken === null) {
        return json(res, 401, {
          ok: false, error: 'capability token is required', code: 'UI_TOKEN_REQUIRED',
          hint: '本地配对 token 缺失：请打开本地维护页 http://127.0.0.1:3210 复制当前 token，在“连接”里重新粘贴。',
        })
      }
      if (!tokenMatches(capability.token, providedToken)) {
        return json(res, 403, {
          ok: false, error: 'capability token is invalid', code: 'UI_TOKEN_INVALID',
          hint: '本地配对 token 已失效（服务可能已重启）：请打开本地维护页 http://127.0.0.1:3210 复制当前 token，在“连接”里重新粘贴。',
        })
      }
      // CSRF hardening: mutations must be JSON (a simple cross-site form post
      // cannot set application/json or the token header).
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
        const contentType = String(headerValue(req, 'content-type') ?? '').trim().toLowerCase()
        if (!contentType.startsWith('application/json')) {
          return json(res, 415, { ok: false, error: 'writes require content-type: application/json', code: 'UI_CSRF_CONTENT_TYPE' })
        }
      }
      if (!store) {
        return json(res, 503, {
          ok: false, error: 'life store is unavailable after deletion; restart the UI server', code: 'UI_STORE_UNAVAILABLE',
          hint: '本地数据已被删除，服务需要重启：请重启本地维护服务（life-ui）后重新打开本页。',
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, status())
      if (req.method === 'GET' && url.pathname === '/api/lifecycle') return json(res, 200, store.getLifecycle('default'))
      if (req.method === 'GET' && url.pathname === '/api/observability') {
        const subjectId = nonEmptyString(url.searchParams.get('subject')) ?? DEFAULT_SUBJECT
        return json(res, 200, computeObservability(store, {
          root: sleepStateRoot, now: Date.now(), subjectId, env: process.env,
        }))
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        const view = publicSettings(sleepStateRoot, { env: process.env })
        try {
          const notice = readSleepNoticeSeen(store, DEFAULT_SUBJECT, { root: sleepStateRoot })
          view.quietOrganize.noticeSeen = notice.seen === true
          if (notice.seen && notice.noticeSeenAt) view.quietOrganize.noticeSeenAt = notice.noticeSeenAt
        } catch { view.quietOrganize.noticeSeen = false }
        // v1.0 batch 2: context activation switches + one-time auto-tag notice.
        try {
          const contextNotice = readAutotagNoticeSeen(store, DEFAULT_SUBJECT, { root: sleepStateRoot })
          view.context = {
            ...(view.context ?? {}),
            noticeSeen: contextNotice.seen === true,
            noticeSeenAt: contextNotice.seen ? contextNotice.seenAt : null,
            weights: SCORING_CONTEXT_V1.dims,
            beta: SCORING_CONTEXT_V1.beta,
            timeBands: TIME_BANDS,
            version: CONTEXT_VERSION,
          }
        } catch { view.context = { ...(view.context ?? {}), noticeSeen: false } }
        return json(res, 200, { ok: true, ...view })
      }
      if (req.method === 'GET' && url.pathname === '/api/guards') {
        const subjectId = readSubjectParam(url)
        return json(res, 200, {
          ok: true, subject: subjectId,
          items: (store.listActiveGuards?.(subjectId) ?? []).map((guard) => ({
            id: guard.id, target_kind: guard.target_kind, target_id: guard.target_id, policy: guard.policy,
            reason: guard.reason ?? null, created_at: guard.created_at, updated_at: guard.updated_at,
          })),
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/context/tags') {
        const subjectId = readSubjectParam(url)
        const ownerKind = nonEmptyString(url.searchParams.get('ownerKind')) ?? 'memory_entry'
        const ownerId = nonEmptyString(url.searchParams.get('ownerId'))
        if (!ownerId) return json(res, 400, { ok: false, error: 'ownerId is required' })
        return json(res, 200, {
          ok: true, subject: subjectId, ownerKind, ownerId,
          tags: (store.listContextTagsForOwner?.(subjectId, ownerKind, ownerId) ?? []).map((tag) => ({
            id: tag.id, dim: tag.dim, value: tag.value, source: tag.source, confidence: tag.confidence, state: tag.state,
          })),
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/turn-tail') {
        const subjectId = readSubjectParam(url)
        return json(res, 200, buildTurnTail({
          store,
          sessionId: url.searchParams.get('sessionId'),
          turn: url.searchParams.get('turn'),
          seq: url.searchParams.get('seq'),
          subjectId,
        }))
      }
      if (req.method === 'GET' && url.pathname === '/api/turn-tail/detail') {
        const detail = turnTailDetail({
          store,
          traceId: url.searchParams.get('traceId') ?? '',
          subjectId: readSubjectParam(url),
        })
        if (!detail.ok) {
          return json(res, detail.code === 'TURN_TRACE_REQUIRED' ? 400 : 404, {
            ok: false, code: detail.code, items: [], total: 0,
            error: detail.code === 'TURN_TRACE_REQUIRED' ? 'traceId is required' : 'recall trace not found',
          })
        }
        return json(res, 200, detail)
      }
      if (req.method === 'GET' && url.pathname === '/api/sleep/runs') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 20) || 20))
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0)
        const subjectId = nonEmptyString(url.searchParams.get('subjectId')) ?? DEFAULT_SUBJECT
        const page = store.listSleepRuns(subjectId, { limit, offset })
        return json(res, 200, {
          ok: true,
          total: page.total,
          limit,
          offset,
          items: page.items.map((row) => sanitizeSleepReceipt(row)),
        })
      }
      {
        const sleepRunMatch = req.method === 'GET' ? /^\/api\/sleep\/runs\/([^/]+)$/.exec(url.pathname) : null
        if (sleepRunMatch) {
          const runId = decodeURIComponent(sleepRunMatch[1])
          const row = store.getSleepRun(runId)
          if (!row) {
            return json(res, 404, {
              ok: false, error: `sleep run not found: ${runId}`, code: 'SLEEP_RUN_NOT_FOUND',
              hint: '找不到这条安静整理回执；回执不保存原文，只保存阶段计数与 id 集合。',
            })
          }
          const receipt = sanitizeSleepReceipt(row)
          const preimage = row.preimage_id ? store.getSleepPreimage(row.preimage_id) : null
          return json(res, 200, {
            ok: true,
            receipt,
            preimage: preimage ? {
              id: preimage.id,
              scope: preimage.scope,
              entryCount: preimage.entry_count,
              sha256: preimage.sha256,
              createdAt: preimage.created_at,
              expiresAt: preimage.expires_at,
              oldIds: JSON.parse(preimage.old_ids_json ?? '[]'),
              newIds: JSON.parse(preimage.new_ids_json ?? '[]'),
            } : null,
          })
        }
      }

      /* ----------------------------- writes ----------------------------- */

      if (req.method === 'POST' && url.pathname === '/api/lifecycle/transition') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.lifecycle.transition')
        const { to, authorizationRef, reason } = payload
        if (typeof to !== 'string' || to.trim().length === 0) throw badRequest('to is required')
        if (authorizationRef !== undefined && authorizationRef !== null && typeof authorizationRef !== 'string') {
          throw badRequest('authorizationRef must be a string')
        }
        if (payload.scope !== undefined && payload.scope !== null && !isPlainObject(payload.scope)) {
          throw badRequest('scope must be an object')
        }
        if (payload.targets !== undefined && payload.targets !== null && !Array.isArray(payload.targets)) {
          throw badRequest('targets must be an array')
        }
        const frozen = store.getLifecycle(ctx.subjectId) ?? null
        const targetState = to.trim()
        // C-08 execution binding (task-46): a high-risk transition that names an
        // authorization must also name the execution session and epoch that the
        // authorization was bound to. Nothing is filled in on the caller's behalf;
        // a missing authorizationRef itself is rejected by the store inside the gate.
        const highRisk = targetState === 'retired' || targetState === 'deleted'
          || (targetState === 'active' && frozen !== null && frozen.state !== 'seed')
        if (highRisk && nonEmptyString(authorizationRef)) {
          const missing = []
          if (!nonEmptyString(payload.sessionRef)) missing.push('sessionRef')
          if (!Number.isSafeInteger(ctx.epoch) || ctx.epoch < 0) missing.push('epoch')
          if (missing.length > 0) {
            return json(res, 400, {
              ok: false,
              error: `high-risk transition requires explicit execution binding: ${missing.join(', ')}`,
              code: WRITE_GATE_CODES.INVALID_REQUEST,
              details: { missing, required: ['authorizationRef', 'sessionRef', 'epoch'] },
              hint: '高风险生命周期转换需要显式执行绑定：请填写 authorizationRef、sessionRef 与当前 epoch 后重试；生命周期未变更。',
            })
          }
        }
        const sessionRef = nonEmptyString(payload.sessionRef)
        const executionEpoch = Number.isSafeInteger(ctx.epoch) ? ctx.epoch : null
        const adapter = lifecycleSnapshotAdapter(store, frozen)
        const result = await runUiWrite(adapter, ctx, {
          targetId: ctx.subjectId,
          snapshot: () => store.getLifecycle(ctx.subjectId) ?? null,
          mutate: () => {
            const live = store.getLifecycle(ctx.subjectId)
            if (!live) {
              throw new WriteGateError(
                WRITE_GATE_CODES.LIFECYCLE_MISSING,
                `no lifecycle row for subject ${ctx.subjectId}; refusing to transition`,
                { subjectId: ctx.subjectId },
              )
            }
            if (!frozen || Number(live.epoch) !== Number(frozen.epoch) || live.state !== frozen.state) {
              throw new WriteGateError(
                WRITE_GATE_CODES.OLD_EPOCH,
                `lifecycle changed while the transition was queued: ${frozen ? `${frozen.state}@${frozen.epoch}` : 'missing'} -> ${live.state}@${live.epoch}`,
                {
                  subjectId: ctx.subjectId,
                  expected: frozen ? { state: frozen.state, epoch: Number(frozen.epoch) } : null,
                  current: { state: live.state, epoch: Number(live.epoch) },
                },
              )
            }
            if (ctx.writeAuthority && !store.hasWriteAuthority(ctx.subjectId, ctx.writeAuthority)) {
              throw new WriteGateError(
                WRITE_GATE_CODES.WRITE_AUTHORITY_INVALID,
                `write authority is no longer valid for subject ${ctx.subjectId} at epoch ${live.epoch}`,
                { subjectId: ctx.subjectId, epoch: Number(live.epoch) },
              )
            }
            return store.transitionLifecycle(ctx.subjectId, targetState, {
              by: 'owner',
              authorizationRef: authorizationRef || null,
              reason: reason ?? 'ui-transition',
              sessionRef,
              epoch: executionEpoch,
              scope: isPlainObject(payload.scope) ? payload.scope : null,
              targets: Array.isArray(payload.targets) ? payload.targets : null,
              idempotencyKey: nonEmptyString(payload.idempotencyKey),
            })
          },
        }, {
          writableStates: UI_GOVERNANCE_STATES,
          gateEpoch: ctx.epoch ?? (frozen ? Number(frozen.epoch) : null),
          queueKey: storeQueueIdentity(store, ctx.subjectId),
          withLease: withUiLease,
        })
        return writeSuccess(res, result, result.result ?? {})
      }

      if (req.method === 'POST' && url.pathname === '/api/authorization') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.authorization')
        const { action, decisionCode = 'owner_request' } = payload
        if (typeof action !== 'string' || action.trim().length === 0) {
          return json(res, 400, { ok: false, error: 'action is required', code: WRITE_GATE_CODES.INVALID_REQUEST, must: ['action'] })
        }
        if (typeof decisionCode !== 'string' || decisionCode.trim().length === 0) throw badRequest('decisionCode must be a non-empty string')
        // C-08 (task-46): the caller must state every field the authorization is
        // bound to. The UI passes them through verbatim and never invents defaults.
        const missing = []
        if (!Number.isSafeInteger(payload.expiresAt)) missing.push('expiresAt')
        if (!nonEmptyString(payload.grantorSessionRef)) missing.push('grantorSessionRef')
        if (!Number.isSafeInteger(payload.grantorEpoch) || payload.grantorEpoch < 0) missing.push('grantorEpoch')
        if (!isPlainObject(payload.scope)) missing.push('scope')
        if (!Array.isArray(payload.targets)) missing.push('targets')
        if (missing.length > 0) {
          return json(res, 400, {
            ok: false,
            error: `owner authorization requires explicit: ${missing.join(', ')}`,
            code: WRITE_GATE_CODES.INVALID_REQUEST,
            details: { missing, required: ['expiresAt', 'grantorSessionRef', 'grantorEpoch', 'scope', 'targets'] },
            hint: '生成 owner 授权需要显式填写 expiresAt、grantorSessionRef、grantorEpoch、scope、targets；请补齐后重试（UI 不代填）。',
          })
        }
        if (payload.expiresAt <= Date.now()) throw badRequest('expiresAt must be in the future')
        if (payload.targets.some((target) => typeof target !== 'string' || target.trim().length === 0)) {
          throw badRequest('targets must be non-empty strings')
        }
        const decisionNote = nonEmptyString(payload.decisionNote)
        const result = await runWrite(ctx, {
          mutate: () => store.createOwnerAuthorization({
            subjectId: ctx.subjectId,
            action: action.trim(),
            grantedBy: 'owner',
            decisionCode: decisionCode.trim(),
            expiresAt: payload.expiresAt,
            grantorSessionRef: payload.grantorSessionRef.trim(),
            grantorEpoch: payload.grantorEpoch,
            scope: payload.scope,
            targets: payload.targets.map((target) => target.trim()),
            ...(decisionNote ? { decisionNote } : {}),
          }),
        }, { writableStates: UI_GOVERNANCE_STATES })
        return writeSuccess(res, result, result.result ?? {})
      }

      if (req.method === 'POST' && url.pathname === '/api/memory/update') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.memory.update')
        const { id, content, reason } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'episodes', id) : null),
          mutate: () => {
            const row = requireEntity(store, 'episodes', id, ctx.subjectId, 'episode')
            if (row.deleted) throw badRequest(`episode ${id} is deleted`, { id })
            return store.correctEpisode(id, String(content ?? ''), { reason: reason ?? 'ui-edit', correctedBy: 'owner' })
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'POST' && url.pathname === '/api/memory/delete') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.memory.delete')
        const { id } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'episodes', id) : null),
          mutate: () => {
            const row = requireEntity(store, 'episodes', id, ctx.subjectId, 'episode')
            if (row.deleted) throw badRequest(`episode ${id} is already deleted`, { id })
            const changed = store.deleteEpisode(id)
            if (!changed) throw badRequest(`episode ${id} was not deleted`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'POST' && url.pathname === '/api/candidate/status') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.candidate.status')
        const { id, status: candidateStatus } = payload
        if (!CANDIDATE_STATUSES.includes(candidateStatus)) {
          return json(res, 400, { ok: false, error: 'invalid status', code: WRITE_GATE_CODES.INVALID_REQUEST, details: { allowed: CANDIDATE_STATUSES } })
        }
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'encoding_candidates', id) : null),
          mutate: () => {
            const candidate = requireEntity(store, 'encoding_candidates', id, ctx.subjectId, 'candidate')
            if (candidateStatus !== 'promoted') {
              store.setCandidateStatus(id, candidateStatus)
              return true
            }
            // B2 (v0.8 audit): "promoted" is a real promotion through the
            // FR-20 write gate in the same transaction; a gate rejection
            // answers 409 and leaves the candidate untouched.
            const promoted = promoteCandidateToEntry(store, candidate, { now: Date.now() })
            if (!promoted.ok) {
              throw uiError(409, 'PROMOTE_GATE_REJECTED',
                `candidate ${id} was refused by the long-term memory gate: ${promoted.reason}`,
                { candidateId: id, reasons: [promoted.reason], detail: promoted.detail ?? null },
                '这条候选未通过长期记忆写入闸门（来源/信任/内容/证据不足）；候选保持原状，未写入长期记忆。')
            }
            store.setCandidateStatus(id, 'promoted')
            return promoted
          },
        })
        const outcome = result.result ?? {}
        return writeSuccess(res, result, {
          changed: true,
          entryId: outcome.entryId ?? outcome.entry?.id ?? null,
          action: outcome.action ?? null,
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/candidate/delete') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.candidate.delete')
        const { id } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'encoding_candidates', id) : null),
          mutate: () => {
            requireEntity(store, 'encoding_candidates', id, ctx.subjectId, 'candidate')
            const changed = store.deleteCandidate(id)
            if (!changed) throw badRequest(`candidate ${id} was not deleted`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'POST' && url.pathname === '/api/sandbox/add') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.sandbox.add')
        const { kind, content } = payload
        const result = await runWrite(ctx, {
          mutate: () => store.addSandboxItem({ subjectId: ctx.subjectId, kind, content }),
        })
        return writeSuccess(res, result, { id: result.result?.id ?? null })
      }

      if (req.method === 'POST' && url.pathname === '/api/sandbox/update') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.sandbox.update')
        const { id, status: itemStatus, content } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'sandbox_items', id) : null),
          mutate: () => {
            requireEntity(store, 'sandbox_items', id, ctx.subjectId, 'sandbox item')
            const changed = store.updateSandboxItem(id, { status: itemStatus, content })
            if (!changed) throw badRequest(`sandbox item ${id} was not updated`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'POST' && url.pathname === '/api/sandbox/delete') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.sandbox.delete')
        const { id } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'sandbox_items', id) : null),
          mutate: () => {
            requireEntity(store, 'sandbox_items', id, ctx.subjectId, 'sandbox item')
            const changed = store.deleteSandboxItem(id)
            if (!changed) throw badRequest(`sandbox item ${id} was not deleted`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'POST' && url.pathname === '/api/habit/delete') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.habit.delete')
        const { id } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'habit_patterns', id) : null),
          mutate: () => {
            requireEntity(store, 'habit_patterns', id, ctx.subjectId, 'habit pattern')
            const changed = store.deleteHabitPattern(id)
            if (!changed) throw badRequest(`habit pattern ${id} was not deleted`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'POST' && url.pathname === '/api/decision/status') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.decision.status')
        const { id, status: decisionStatus, context } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'open_decisions', id) : null),
          mutate: () => {
            requireEntity(store, 'open_decisions', id, ctx.subjectId, 'open decision')
            const changed = store.updateOpenDecision(id, { status: decisionStatus, context: context ?? null })
            if (!changed) throw badRequest(`open decision ${id} was not updated`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      /* -------- v1.0 batch 5 (FR-49; C-25): two-step import with a bound preview -------- */
      if (req.method === 'POST' && url.pathname === '/api/import/preview') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        if (!subjectId) throw badRequest('subjectId must be a non-empty string')
        const sessionRef = nonEmptyString(payload.sessionRef)
        if (!sessionRef) throw badRequest('sessionRef is required for an import preview')
        const epoch = parseExplicitEpoch(payload.epoch)
        if (epoch === null) throw badRequest('epoch is required for an import preview')
        if (!sleepStateRoot) {
          return json(res, 400, {
            ok: false, code: 'IMPORT_PREVIEW_UNAVAILABLE',
            error: 'import preview needs a file-backed store',
            hint: '预览记录要写到 <root>/import-previews/；请用文件型 life.db 启动本页后再试。',
          })
        }
        const data = payload.data
        if (!isPlainObject(data)) throw badRequest('data must be the exported JSON object')
        const rawSchema = payload.schemaVersion ?? payload.schema_from ?? payload.manifest?.schemaVersion ?? data.schemaVersion ?? 1
        const schemaFrom = Number.isSafeInteger(Number(rawSchema)) && Number(rawSchema) > 0 ? Number(rawSchema) : 1
        if (schemaFrom > CURRENT_SCHEMA_VERSION) {
          return json(res, 409, {
            ok: false, code: 'IMPORT_SCHEMA_TOO_NEW',
            error: `package schema v${schemaFrom} is newer than this build (v${CURRENT_SCHEMA_VERSION})`,
            hint: '这个包来自更新的版本：请先升级本地 life 服务再导入；本次未写入任何数据。',
            details: { schemaFrom, schemaTo: CURRENT_SCHEMA_VERSION },
          })
        }
        const dataSha = hashImportData(data)
        if (payload.fileSha256 !== undefined && payload.fileSha256 !== null
          && (!isValidSha256(payload.fileSha256) || payload.fileSha256.toLowerCase() !== dataSha)) {
          return json(res, 409, {
            ok: false, code: 'PREVIEW_HASH_MISMATCH',
            error: 'fileSha256 does not match the submitted data',
            hint: '文件在预览前已被改动或哈希填写有误：请重新选择文件后再预览；本次未写入任何数据。',
            details: { expected: dataSha },
          })
        }
        const live = collectImportLiveState(subjectId)
        const created = createImportPreview({
          root: sleepStateRoot, store, data, subjectId, sessionRef, epoch,
          fileSha256: dataSha, schemaFrom, targetSchema: CURRENT_SCHEMA_VERSION,
          tombstones: live.tombstones, purgeBefore: live.purgeBefore, now: Date.now(),
        })
        return json(res, 200, {
          ok: true, ...created.public,
          ttlMs: IMPORT_PREVIEW_TTL_MS,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/import/commit') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.import.commit')
        const previewId = nonEmptyString(payload.previewId)
        if (!previewId) throw badRequest('previewId is required')
        if (!isValidSha256(payload.fileSha256)) throw badRequest('fileSha256 must be a sha256 hex digest')
        const fileSha256 = payload.fileSha256.toLowerCase()
        const data = payload.data
        if (!isPlainObject(data)) throw badRequest('data must be the exported JSON object')
        const sessionRef = nonEmptyString(payload.sessionRef)
        if (!sessionRef) throw badRequest('sessionRef is required to commit an import')
        const authEpoch = parseExplicitEpoch(payload.epoch)
        if (authEpoch === null) throw badRequest('epoch is required to commit an import')
        const authorizationRef = nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization)
        if (!sleepStateRoot) {
          return json(res, 400, {
            ok: false, code: 'IMPORT_PREVIEW_UNAVAILABLE',
            error: 'import commit needs a file-backed store',
            hint: '预览记录与 life.db 同目录；请用文件型 life.db 启动本页后再试。',
          })
        }
        if (hashImportData(data) !== fileSha256) {
          return json(res, 409, {
            ok: false, code: 'PREVIEW_HASH_MISMATCH',
            error: 'uploaded file does not match the previewed sha256',
            hint: '文件在预览后被改动：请重新预览并确认；本次未写入任何数据。',
          })
        }
        const rawSchema = payload.schemaVersion ?? payload.schema_from ?? payload.manifest?.schemaVersion ?? data.schemaVersion ?? 1
        const schemaFrom = Number.isSafeInteger(Number(rawSchema)) && Number(rawSchema) > 0 ? Number(rawSchema) : 1
        if (schemaFrom > CURRENT_SCHEMA_VERSION) {
          return json(res, 409, {
            ok: false, code: 'IMPORT_SCHEMA_TOO_NEW',
            error: `package schema v${schemaFrom} is newer than this build (v${CURRENT_SCHEMA_VERSION})`,
            hint: '这个包来自更新的版本：请先升级本地 life 服务再导入；本次未写入任何数据。',
            details: { schemaFrom, schemaTo: CURRENT_SCHEMA_VERSION },
          })
        }
        const pre = readImportPreview(sleepStateRoot, previewId, { now: Date.now() })
        if (pre.error) {
          return json(res, pre.error === 'PREVIEW_NOT_FOUND' ? 404 : 409, {
            ok: false, code: pre.error,
            error: pre.error === 'PREVIEW_EXPIRED' ? 'import preview expired'
              : pre.error === 'PREVIEW_CONSUMED' ? 'import preview was already consumed'
                : 'import preview not found',
            hint: '请重新预览后再确认；本次未写入任何数据。',
          })
        }
        const authorized = authorizeImportAction(authorizationRef, {
          subjectId: ctx.subjectId, action: 'imported', sessionRef, epoch: authEpoch, targets: [previewId],
        })
        if (!authorized) {
          return json(res, 403, {
            ok: false, code: 'IMPORT_AUTHORIZATION_REQUIRED',
            error: 'C-08 authorization is required to commit an import',
            hint: '确认导入需要 owner 的 C-08 授权（action="imported"，绑定当前 sessionRef 与 epoch，填写 authorizationRef）；本次未写入任何数据、预览仍可用。',
          })
        }
        const result = await runWrite(ctx, {
          targetId: previewId,
          snapshot: () => null,
          mutate: () => {
            // Re-check everything under the held WriterLease and inside the
            // gate transaction: any change after the preview -> PREVIEW_STALE.
            const fresh = readImportPreview(sleepStateRoot, previewId, { now: Date.now() })
            if (fresh.error) {
              throw new WriteGateError(fresh.error, 'import preview is no longer usable', { previewId })
            }
            if (!authorizeImportAction(authorizationRef, {
              subjectId: ctx.subjectId, action: 'imported', sessionRef, epoch: authEpoch, targets: [previewId],
            })) {
              throw new WriteGateError('IMPORT_AUTHORIZATION_REQUIRED', 'C-08 authorization is no longer valid', { previewId })
            }
            const live = collectImportLiveState(ctx.subjectId)
            const verify = verifyPreviewFreshness({
              record: fresh.record, store, data, subjectId: ctx.subjectId, sessionRef, epoch: authEpoch,
              fileSha256, tombstones: live.tombstones, purgeBefore: live.purgeBefore,
              schemaFrom, targetSchema: CURRENT_SCHEMA_VERSION, now: Date.now(),
              guards: activeGuardSnapshot(store, ctx.subjectId),
            })
            if (verify.stale) {
              throw new WriteGateError('PREVIEW_STALE', 'import preview is stale; preview again before committing', {
                previewId, reasons: verify.reasons,
              })
            }
            const imported = store.importSubject(
              { ...data, subjectId: ctx.subjectId },
              { tombstones: live.tombstones, ...(live.purgeBefore !== null ? { purgeBefore: live.purgeBefore } : {}) },
            )
            // Atomic single-use consume: rename the preview file inside the
            // same transactional mutate. A failed rename rolls the import back.
            if (!consumeImportPreview(sleepStateRoot, previewId)) {
              throw new WriteGateError('PREVIEW_CONSUMED', 'import preview was consumed by another commit', { previewId })
            }
            const counts = {
              add: verify.plan.totals.add, update: verify.plan.totals.update,
              skip_tombstoned: verify.plan.totals.skip_tombstoned,
              skip_purged: verify.plan.totals.skip_purged,
              conflicts: verify.plan.totals.conflicts,
            }
            store.recordAudit(ctx.subjectId, 'import_committed', {
              at: Date.now(), previewId, fileSha256, schemaFrom, schemaTo: CURRENT_SCHEMA_VERSION,
              counts, guards: verify.plan.guards,
            })
            return {
              previewId, fileSha256, schemaFrom, schemaTo: CURRENT_SCHEMA_VERSION,
              counts, guards: verify.plan.guards, imported,
            }
          },
        })
        return writeSuccess(res, result, { ...(result.result ?? {}) })
      }
      if (req.method === 'POST' && url.pathname === '/api/import') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.import')
        // G5 (v0.8 audit): pass the live tombstone ledger targets so an old
        // export can never revive a deleted episode / candidate / entry.
        let tombstones = []
        try {
          // G5: the live tombstone ledger is the deletion ledger (`ledger.db`)
          // that delete-inventory / sleep rollback append to. Read it
          // fail-closed: missing/unreadable means no extra targets (imports
          // still never revive this store's own tombstoned rows, see
          // importSubject). Id-level targets come from `targets`,
          // `new_ids` / `restored_ids`; a subject-level target_ref is not an
          // id and is not passed as one.
          const entries = readLedgerEntries({ ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath })
          tombstones = entries.map((event) => ({
            kind: event.kind ?? null,
            targets: [
              ...(Array.isArray(event.targets) ? event.targets : []),
              ...(Array.isArray(event.new_ids) ? event.new_ids : []),
              ...(Array.isArray(event.restored_ids) ? event.restored_ids : []),
              ...(typeof event.target_ref === 'string' && !event.target_ref.startsWith('subject:') ? [event.target_ref] : []),
            ],
          })).filter((record) => record.targets.length > 0)
        } catch { tombstones = [] }
        // FR-39 (v0.9 batch 6): an old package must not revive inferences the
        // owner cleared. The purge watermark comes from the latest
        // `process_purge` tombstone (and the audit row as fallback).
        let purgeBefore = null
        try {
          const entries = readLedgerEntries({ ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath })
          for (const event of entries) {
            if (event && event.scope === 'process_purge' && Number.isFinite(Number(event.at))) {
              purgeBefore = Math.max(purgeBefore ?? 0, Number(event.at))
            }
          }
        } catch { /* ledger unreadable: fall back to the audit row */ }
        try {
          const auditPurge = latestPurgeAt(store, ctx.subjectId)
          if (auditPurge !== null) purgeBefore = Math.max(purgeBefore ?? 0, auditPurge)
        } catch { /* audit row unavailable: keep the ledger watermark */ }
        const result = await runWrite(ctx, {
          mutate: () => store.importSubject(
            { ...payload, subjectId: ctx.subjectId },
            { tombstones, ...(purgeBefore !== null ? { purgeBefore } : {}) },
          ),
        })
        return writeSuccess(res, result, result.result ?? {})
      }

      /* --------------------------- sleep (FR-21) --------------------------- */

      if (req.method === 'POST' && url.pathname === '/api/sleep/dry-run') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const lifecycle = store.getLifecycle(subjectId)
        if (!lifecycle || lifecycle.state !== 'active') {
          return json(res, 409, {
            ok: false, error: `lifecycle is ${lifecycle?.state ?? 'missing'}, not active`, code: 'LIFECYCLE_NOT_WRITABLE',
            hint: '安静整理试运行需要主体处于 active；当前未改动任何数据。',
          })
        }
        const now = Number.isFinite(Number(payload.now)) ? Number(payload.now) : Date.now()
        const policy = resolveSleepPolicy({}, process.env)
        const plan = await runSleepSweep({ store, now }, {
          dryRun: true, now, subjectId, policy, trigger: 'timer',
        })
        return json(res, 200, {
          ok: true,
          dryRun: true,
          noticeRequired: !readSleepNoticeSeen(store, subjectId, { root: sleepStateRoot }).seen && policy.requireNotice,
          plan,
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/sleep/run') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.sleep.run')
        const subjectId = ctx.subjectId
        const now = Number.isFinite(Number(payload.now)) ? Number(payload.now) : Date.now()
        const policy = resolveSleepPolicy({}, process.env)
        const notice = readSleepNoticeSeen(store, subjectId, { root: sleepStateRoot })
        const noticeAcknowledged = payload.noticeSeen === true
        if (policy.requireNotice && !notice.seen && !noticeAcknowledged) {
          return json(res, 200, {
            ok: true,
            persisted: false,
            status: 'skipped_notice',
            reason: 'notice_required',
            noticeRequired: true,
            code: 'SLEEP_NOTICE_REQUIRED',
            hint: '首次安静整理前需要看一次告知；确认后以 noticeSeen:true 重试（本次未调用模型、未写库）。',
          })
        }
        const budget = new ModelBudget({ root: sleepStateRoot ?? undefined, env: process.env })
        const cached = sleepStateRoot ? readSleepState(sleepStateRoot) : { corrupt: false, state: { lastSuccessDay: null } }
        const decision = shouldRunSleep({
          now,
          state: cached.corrupt ? { corrupt: true } : cached.state,
          policy,
          lifecycle: store.getLifecycle(subjectId),
          budget,
          noticeSeen: notice.seen || noticeAcknowledged,
          idleMs: Infinity,
          trigger: 'owner',
          subjectId,
        })
        if (!decision.run) {
          if (decision.reason === 'already_ran') {
            return json(res, 409, {
              ok: false,
              persisted: false,
              status: 'skipped',
              reason: 'already_ran',
              code: 'SLEEP_ALREADY_RUNNING',
              error: '今天已经有一轮安静整理在运行或已成功；同一 run_key 不会并发执行',
              hint: '等今天的回执刷新后重试；同日只允许一轮成功运行。',
            })
          }
          const status = decision.reason === 'notice_required' ? 'skipped_notice'
            : decision.reason === 'budget_skip' ? 'skipped_budget' : 'skipped'
          return json(res, 200, {
            ok: true, persisted: false, status, reason: decision.reason,
            ...(decision.reason === 'notice_required' ? { noticeRequired: true } : {}),
            ...(decision.budget ? { budget: decision.budget } : {}),
          })
        }
        const result = await withUiLease('ui.sleep.run', async (lease) => {
          const live = store.getLifecycle(subjectId)
          if (!live || live.state !== 'active') {
            return { ok: false, status: 'aborted_lifecycle', error: 'lifecycle_not_active' }
          }
          if (noticeAcknowledged && !notice.seen) {
            markSleepNoticeSeen(store, subjectId, { now, root: sleepStateRoot, actor: 'owner' })
          }
          return runSleepSweep({ store, model: sleepModel, budget, now }, {
            now, subjectId, lease, runKey: decision.runKey, trigger: 'owner', policy,
            stateRoot: sleepStateRoot, egressCoverage,
          })
        })
        if (result.code === 'SLEEP_ALREADY_RUNNING') {
          return json(res, 409, {
            ok: false, code: 'SLEEP_ALREADY_RUNNING',
            error: '今天已经有一轮安静整理在运行或已成功；同一 run_key 不会并发执行',
            hint: '等待今天的回执刷新后重试；同日只允许一轮成功运行。',
            runId: result.runId ?? null, status: result.status ?? null,
          })
        }
        return json(res, 200, {
          ok: result.ok !== false,
          status: result.status,
          runId: result.runId ?? null,
          runKey: result.runKey ?? null,
          ...(result.parsed ? { receipt: result.parsed } : {}),
          ...(result.ok === false && result.persisted === false ? { persisted: false, ...(result.budget ? { budget: result.budget } : {}) } : {}),
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/sleep/rollback') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.sleep.rollback')
        const runId = nonEmptyString(payload.runId)
        if (!runId) throw badRequest('runId is required')
        const authEpoch = parseExplicitEpoch(payload.epoch)
        try {
          const result = await runWrite(ctx, {
            targetId: runId,
            snapshot: () => store.getSleepRun(runId),
            mutate: () => rollbackSleepRun(store, runId, {
              actor: 'owner',
              governance: attachedGovernance,
              authorizationRef: nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization),
              sessionRef: nonEmptyString(payload.sessionRef),
              epoch: authEpoch,
              targets: Array.isArray(payload.targets) ? payload.targets.map((target) => String(target).trim()).filter(Boolean) : [runId],
              idempotencyKey: nonEmptyString(payload.idempotencyKey),
              ledgerPath: ledgerPath ?? defaultDeletionLedgerPath,
              hwmPath: hwmPath ?? defaultDeletionHwmPath,
              subjectId: ctx.subjectId,
            }),
          }, { writableStates: UI_GOVERNANCE_STATES })
          const business = result.result ?? {}
          if (business.ok === false) {
            return json(res, 409, {
              ok: false,
              error: `安静整理回滚被拒：${(business.conflicts ?? []).length} 行版本冲突，未覆盖后续纠正`,
              code: business.code ?? 'SLEEP_VERSION_CONFLICT',
              conflicts: business.conflicts ?? [],
              restored: business.restored ?? [],
              tombstoned: business.tombstoned ?? [],
              details: business,
              writeGate: sanitizeGate(result.writeGate ?? null),
            })
          }
          return writeSuccess(res, result, {
            runId,
            restored: business.restored ?? [],
            tombstoned: business.tombstoned ?? [],
            conflicts: business.conflicts ?? [],
            ledgerSeq: business.ledgerSeq ?? null,
            receipt: business.receipt ?? null,
          })
        } catch (error) {
          if (error instanceof SleepRollbackError) {
            const status = error.code === 'SLEEP_RUN_NOT_FOUND' ? 404
              : /AUTHORIZATION|EPOCH/.test(error.code) ? 403 : 409
            return json(res, status, {
              ok: false, error: error.message, code: error.code, details: error.details ?? null,
              hint: '回滚需要 C-08 owner 授权（绑定 live epoch / session / targets 含 runId）；本次未改动任何数据。',
            })
          }
          throw error
        }
      }

      /* ---- v1.0 batch 2: context tags / guards / correction / settings ---- */
      if (req.method === 'POST' && url.pathname === '/api/context/tags') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.context.tag')
        const ownerKind = nonEmptyString(payload.ownerKind) ?? 'memory_entry'
        const ownerId = nonEmptyString(payload.ownerId)
        const dim = nonEmptyString(payload.dim)
        const value = nonEmptyString(payload.value)
        if (!ownerId || !dim || !value) throw badRequest('ownerId, dim and value are required')
        if (!['memory_entry', 'episode', 'entity'].includes(ownerKind)) throw badRequest('unsupported ownerKind')
        const result = await runWrite(ctx, {
          targetId: ownerId,
          snapshot: () => store.listContextTagsForOwner(ctx.subjectId, ownerKind, ownerId),
          mutate: () => store.upsertContextTag({
            subjectId: ctx.subjectId, ownerKind, ownerId, dim, value,
            source: payload.source === 'import' ? 'import' : 'owner',
            confidence: Number.isFinite(Number(payload.confidence)) ? Number(payload.confidence) : 1,
            now: Date.now(), actor: 'owner',
          }),
        })
        return writeSuccess(res, result, {
          id: result.result?.id ?? null,
          created: result.result?.created === true,
          restored: result.result?.restored === true,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/context/tags/retire') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.context.tag.retire')
        const ownerKind = nonEmptyString(payload.ownerKind) ?? 'memory_entry'
        const ownerId = nonEmptyString(payload.ownerId)
        const dim = nonEmptyString(payload.dim)
        const value = nonEmptyString(payload.value)
        if (!ownerId || !dim || !value) throw badRequest('ownerId, dim and value are required')
        const result = await runWrite(ctx, {
          targetId: ownerId,
          snapshot: () => store.listContextTagsForOwner(ctx.subjectId, ownerKind, ownerId),
          mutate: () => store.retireContextTag({
            subjectId: ctx.subjectId, ownerKind, ownerId, dim, value, now: Date.now(), actor: 'owner',
            reason: nonEmptyString(payload.reason) ?? null,
          }),
        })
        return writeSuccess(res, result, { changed: result.result?.changed === true, id: result.result?.id ?? null })
      }
      if (req.method === 'POST' && url.pathname === '/api/context/tags/restore') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.context.tag.restore')
        const ownerKind = nonEmptyString(payload.ownerKind) ?? 'memory_entry'
        const ownerId = nonEmptyString(payload.ownerId)
        const dim = nonEmptyString(payload.dim)
        const value = nonEmptyString(payload.value)
        if (!ownerId || !dim || !value) throw badRequest('ownerId, dim and value are required')
        const result = await runWrite(ctx, {
          targetId: ownerId,
          snapshot: () => store.listContextTagsForOwner(ctx.subjectId, ownerKind, ownerId),
          mutate: () => store.restoreContextTag({
            subjectId: ctx.subjectId, ownerKind, ownerId, dim, value, now: Date.now(), actor: 'owner',
          }),
        })
        return writeSuccess(res, result, { changed: result.result?.changed === true, id: result.result?.id ?? null })
      }
      if (req.method === 'POST' && url.pathname === '/api/context/tags/clear') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.context.tag.clear')
        const sources = Array.isArray(payload.sources) ? payload.sources : ['rule', 'process']
        const result = await runWrite(ctx, {
          mutate: () => store.purgeAutoContextTags(ctx.subjectId, { sources, now: Date.now(), actor: 'owner' }),
        })
        return writeSuccess(res, result, { cleared: result.result?.count ?? 0 })
      }
      {
        const correctMatch = req.method === 'POST' ? /^\/api\/memory-entries\/([^/]+)\/correct$/.exec(url.pathname) : null
        if (correctMatch) {
          const payload = await body(req)
          const ctx = writeContext(req, payload, 'ui.memory-entry.correct')
          const id = decodeURIComponent(correctMatch[1])
          const nextContent = nonEmptyString(payload.content) ?? nonEmptyString(payload.newContent) ?? nonEmptyString(payload.text)
          if (!nextContent) throw badRequest('content is required')
          const correctionTarget = findRow(store, 'memory_entries', id)
          if (!correctionTarget || correctionTarget.subject_id !== ctx.subjectId) {
            return json(res, 404, { ok: false, code: 'MEMORY_ENTRY_NOT_FOUND', error: `memory entry not found: ${id}` })
          }
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => findRow(store, 'memory_entries', id),
            mutate: () => {
              requireEntity(store, 'memory_entries', id, ctx.subjectId, 'memory entry')
              return store.correctMemoryEntry(id, nextContent, {
                reason: nonEmptyString(payload.reason) ?? 'owner-correction', correctedBy: 'owner', now: Date.now(),
              })
            },
          })
          return writeSuccess(res, result, {
            changed: result.result?.changed === true,
            correctionId: result.result?.correctionId ?? null,
          })
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/guards') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.context.guard.set')
        const targetKind = nonEmptyString(payload.targetKind) ?? nonEmptyString(payload.target_kind) ?? 'memory_entry'
        const targetId = nonEmptyString(payload.targetId) ?? nonEmptyString(payload.target_id)
        const policy = nonEmptyString(payload.policy) ?? 'never_mention'
        if (!targetId) throw badRequest('targetId is required')
        if (!GUARD_POLICIES.includes(policy)) throw badRequest('policy must be never_mention or private')
        if (payload.confirmed !== true && payload.confirm !== true) {
          return json(res, 400, {
            ok: false, code: 'GUARD_CONFIRM_REQUIRED',
            error: 'setting a recall guard requires explicit confirmation',
            hint: '设置「不再提起 / 隐私」需要先确认：只影响回忆与导出，不删原文（原文仍保留）。请带 confirmed:true 重试。',
          })
        }
        const result = await runWrite(ctx, {
          targetId,
          snapshot: () => null,
          mutate: () => store.setGuard({
            subjectId: ctx.subjectId, targetKind, targetId, policy,
            reason: nonEmptyString(payload.reason) ?? null,
            authorizationRef: nonEmptyString(payload.authorizationRef) ?? null,
            now: Date.now(), actor: 'owner', confirmed: true,
          }),
        })
        return writeSuccess(res, result, { id: result.result?.id ?? null, created: result.result?.created === true })
      }
      {
        const revokeMatch = req.method === 'POST' ? /^\/api\/guards\/([^/]+)\/revoke$/.exec(url.pathname) : null
        if (revokeMatch) {
          const payload = await body(req)
          const ctx = writeContext(req, payload, 'ui.context.guard.revoke')
          const guardId = decodeURIComponent(revokeMatch[1])
          const authorizationRef = nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization)
          const sessionRef = nonEmptyString(payload.sessionRef)
          const authEpoch = parseExplicitEpoch(payload.epoch)
          // C-08: lifting a guard is a destructive authorisation change.
          let authorized = false
          try {
            authorized = Boolean(authorizationRef && attachedGovernance?.isAuthorizationValid?.(authorizationRef, {
              subjectId: ctx.subjectId, action: 'deleted', now: Date.now(), sessionRef, epoch: authEpoch,
              targets: [guardId], idempotencyKey: ctx.idempotencyKey,
            }))
          } catch { authorized = false }
          if (!authorized) {
            return json(res, 403, {
              ok: false, error: 'C-08 authorization is required to revoke a recall guard',
              code: 'GUARD_REVOKE_AUTHORIZATION_REQUIRED',
              hint: '解除「不再提起」需要 owner 的 C-08 授权（action="deleted"，绑定当前 sessionRef 与 epoch，填写 authorizationRef/sessionRef/epoch）；本次未改动任何数据。',
              details: { guardId },
            })
          }
          const result = await runWrite(ctx, {
            targetId: guardId,
            snapshot: () => findRow(store, 'recall_guards', guardId),
            mutate: () => store.revokeGuard(guardId, {
              subjectId: ctx.subjectId, now: Date.now(), actor: 'owner',
              reason: nonEmptyString(payload.reason) ?? null, authorizationRef,
            }),
          })
          return writeSuccess(res, result, { changed: result.result?.changed === true, id: guardId })
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/context') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.context')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const patch = {}
        for (const key of ['enabled', 'autotag', 'trace']) {
          if (typeof payload[key] === 'boolean') patch[key] = payload[key]
        }
        const beforeNotice = readAutotagNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot })
        let noticeSeenAt = beforeNotice.seen ? (beforeNotice.seenAt ?? null) : null
        if (payload.acknowledgeNotice === true && !beforeNotice.seen) {
          await withUiLease('ui.settings.context-notice', async () => {
            const marked = markAutotagNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot, actor: 'owner', now: Date.now() })
            noticeSeenAt = marked?.seenAt ?? Date.now()
          })
        }
        let cleared = 0
        if (payload.clearAutoTags === true) {
          const result = await runWrite(ctx, {
            mutate: () => store.purgeAutoContextTags(ctx.subjectId, { now: Date.now(), actor: 'owner' }),
          })
          cleared = result.result?.count ?? 0
          noticeSeenAt = noticeSeenAt ?? readAutotagNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot }).seenAt ?? null
        }
        if (Object.keys(patch).length > 0 || noticeSeenAt !== null) {
          writeUiSettings(sleepStateRoot, {
            context: { ...patch, ...(noticeSeenAt ? { noticeSeenAt } : {}) },
          })
        }
        const view = publicSettings(sleepStateRoot, { env: process.env })
        const noticeAfter = readAutotagNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot })
        return json(res, 200, {
          ok: true,
          context: {
            ...(view.context ?? {}),
            noticeSeen: noticeAfter.seen === true,
            noticeSeenAt: noticeAfter.seen ? noticeAfter.seenAt : null,
          },
          noticeRequired: payload.autotag === true && !noticeAfter.seen,
          cleared,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/quiet-organize') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.quiet-organize')
        if (typeof payload.enabled !== 'boolean') throw badRequest('enabled must be a boolean')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const before = readSleepNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot })
        let noticeSeenAt = before.seen ? (before.noticeSeenAt ?? Date.now()) : null
        if (payload.enabled === true && !before.seen && payload.acknowledgeNotice === true) {
          await withUiLease('ui.settings.notice', async () => {
            const marked = markSleepNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot, actor: 'owner' })
            noticeSeenAt = marked?.noticeSeenAt ?? Date.now()
          })
        }
        const next = writeUiSettings(sleepStateRoot, {
          quietOrganize: {
            enabled: payload.enabled,
            ...(noticeSeenAt ? { noticeSeenAt } : {}),
          },
        })
        const noticeRequired = payload.enabled === true && !before.seen && payload.acknowledgeNotice !== true
        return json(res, 200, {
          ok: true,
          enabled: next.quietOrganize.enabled === true,
          noticeRequired,
          noticeSeen: before.seen || payload.acknowledgeNotice === true,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/turn-tail') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.turn-tail')
        void ctx
        if (!['silent', 'transparent', 'off'].includes(payload.mode)) {
          throw badRequest('mode must be silent, transparent or off')
        }
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const next = writeUiSettings(sleepStateRoot, { turnTail: { mode: payload.mode } })
        return json(res, 200, { ok: true, mode: next.turnTail.mode })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/embed') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.embed')
        void ctx
        if (typeof payload.enabled !== 'boolean') throw badRequest('enabled must be a boolean')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const next = writeUiSettings(sleepStateRoot, { embed: { enabled: payload.enabled } })
        return json(res, 200, { ok: true, enabled: next.embed.enabled === true })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/locale') {
        // FR-50: interface locale. Stored in ui-settings.locale (no DB schema
        // change); the DSH panel follows its own ctx.locale instead.
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.locale')
        void ctx
        const locale = typeof payload.locale === 'string' ? payload.locale.trim().toLowerCase() : ''
        if (!LOCALES.includes(locale)) throw badRequest('locale must be zh or en')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const next = writeUiSettings(sleepStateRoot, { locale })
        return json(res, 200, { ok: true, locale: next.locale ?? 'zh' })
      }
      if (req.method === 'POST' && url.pathname === '/api/memory/correction/revert') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.memory.correction.revert')
        const { id } = payload
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'episodes', id) : null),
          mutate: () => {
            const row = requireEntity(store, 'episodes', id, ctx.subjectId, 'episode')
            if (row.deleted) throw badRequest(`episode ${id} is deleted`, { id })
            const corrections = store.listEpisodeCorrections(id)
            if (!Array.isArray(corrections) || corrections.length === 0) {
              throw badRequest('episode has no correction to revert', { id })
            }
            const original = corrections.slice().sort((a, b) => Number(a.created_at) - Number(b.created_at))[0].old_content
            const changed = store.correctEpisode(id, String(original), { reason: 'ui-restore-original', correctedBy: 'owner' })
            if (!changed) throw badRequest(`episode ${id} was not reverted`, { id })
            return changed
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result), reason: 'ui-restore-original' })
      }
      if (req.method === 'POST' && url.pathname === '/api/embeddings/rebuild') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.embeddings.rebuild')
        const lifecycle = store.getLifecycle(ctx.subjectId)
        if (!lifecycle || lifecycle.state !== 'active') {
          return json(res, 409, {
            ok: false, code: 'LIFECYCLE_NOT_WRITABLE',
            error: 'lifecycle is not active; rebuilding the semantic index is refused',
            hint: '把生命周期切回 active 后再重建索引；本次未改动任何数据。',
          })
        }
        const embedConfig = resolveEmbedConfig(process.env, {})
        const jobId = `embed-rebuild:${randomUUID()}`
        rebuildJobs.set(jobId, { jobId, status: 'running', startedAt: Date.now(), embedded: 0, failed: 0, error: null })
        withUiLease('ui.embeddings.rebuild', async () => {
          if (!embedConfig.enabled) throw Object.assign(new Error('语义索引未启用'), { code: 'EMBED_DISABLED' })
          // A1 (v0.8 audit): the UI rebuild client goes through the same
          // background_embedding egress gate as the CLI (loopback-only).
          const client = new EmbeddingClient({
            url: embedConfig.url, model: embedConfig.model, dim: embedConfig.dim, timeoutMs: embedConfig.timeoutMs,
            egress: new EgressCoverageGate(),
          })
          const job = rebuildJobs.get(jobId)
          // G4 (v0.8 audit): the rebuild honours the same daily embed-row
          // budget as the CLI and records what it embedded. Hitting the cap
          // pauses the job (status `paused`) instead of silently overrunning.
          const budget = new ModelBudget({ root: sleepStateRoot ?? undefined, env: process.env })
          for (let round = 0; round < 100; round += 1) {
            const remaining = localEmbedRowsRemaining(budget, { reserve: 1 })
            if (remaining !== null && remaining <= 0) {
              job.status = 'paused'
              job.pausedReason = 'EMBED_BUDGET_EXCEEDED'
              break
            }
            const limit = remaining === null ? 200 : Math.max(1, Math.min(200, remaining))
            const startedAt = Date.now()
            const result = await backfillEmbeddings(store, { client, ownerTypes: ['episode', 'memory_entry'], limit, batchSize: embedConfig.batchSize })
            job.embedded += Number(result.embedded) || 0
            job.failed += Number(result.failed) || 0
            if (Number(result.embedded) > 0) {
              try { budget.recordLocal('embed', { rows: Number(result.embedded), ms: Date.now() - startedAt }) } catch { /* accounting must not fail the job */ }
            }
            if (!result.embedded || result.embedded <= 0) break
          }
          if (job.status === 'running') job.status = job.failed > 0 ? 'failed' : 'succeeded'
          job.finishedAt = Date.now()
        }).catch((error) => {
          const job = rebuildJobs.get(jobId)
          if (job) { job.status = 'failed'; job.error = String(error?.message ?? error).slice(0, 200); job.finishedAt = Date.now() }
        })
        return json(res, 200, { ok: true, jobId, status: 'running' })
      }

      /* ------------------------------ reads ------------------------------ */

      if (req.method === 'GET' && url.pathname === '/api/memories') {
        // Read-only visualisation feed: episodes + episode_corrections (old/new/
        // source/reason/time) + unresolved conflict marks + quarantine diary ids.
        return json(res, 200, memoryFeed(url))
      }
      if (req.method === 'GET' && url.pathname === '/api/candidates') {
        const rawStatus = url.searchParams.get('status')
        if (rawStatus && !CANDIDATE_STATUSES.includes(rawStatus)) {
          return json(res, 400, {
            ok: false, code: WRITE_GATE_CODES.INVALID_REQUEST,
            error: 'invalid candidate status', details: { allowed: CANDIDATE_STATUSES },
          })
        }
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50))
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0)
        const sort = url.searchParams.get('sort') === 'confidence' ? 'confidence' : 'created'
        return json(res, 200, store.listCandidatesPage(readSubjectParam(url), {
          status: rawStatus || null, limit, offset, sort,
        }))
      }
      if (req.method === 'GET' && url.pathname === '/api/timeline') {
        // Read-only visualisation feed: diary (source refs, quarantine mark,
        // which reflections cited it) + reflections (evidence from the
        // reflection audit row) + self states.
        return json(res, 200, timelineFeed(url))
      }
      if (req.method === 'GET' && url.pathname === '/api/memory-entries') {
        const subjectId = readSubjectParam(url)
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 20) || 20))
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0)
        const status = url.searchParams.get('status') || 'active'
        const q = (url.searchParams.get('q') ?? '').trim()
        const page = listEntries(store, subjectId, {
          q: q || undefined,
          kind: url.searchParams.get('kind') || null,
          tier: url.searchParams.get('tier') || null,
          status,
          limit,
          offset,
        })
        // v1.0 batch 2: neutral guard badge data (no policy names leak into
        // the page text; the client shows 「已设为不再提起」).
        let guardByTarget = new Map()
        try {
          guardByTarget = new Map((store.listActiveGuards?.(subjectId) ?? [])
            .filter((guard) => guard.target_kind !== 'document')
            .map((guard) => [String(guard.target_id), guard.policy]))
        } catch { guardByTarget = new Map() }
        return json(res, 200, {
          ok: true, subject: subjectId, total: page.total, limit, offset,
          items: page.items.map((row) => ({
            ...publicEntry(row),
            guard_policy: guardByTarget.get(String(row.id)) ?? null,
          })),
        })
      }
      {
        const entryMatch = req.method === 'GET' ? /^\/api\/memory-entries\/([^/]+)$/.exec(url.pathname) : null
        if (entryMatch) {
          const id = decodeURIComponent(entryMatch[1])
          const row = store.getMemoryEntry(id)
          if (!row || row.status === 'tombstoned') {
            return json(res, 404, {
              ok: false, code: 'MEMORY_ENTRY_NOT_FOUND', error: `memory entry not found: ${id}`,
              hint: '这条长期记忆不存在或已被删除。',
            })
          }
          const base = entryChange(store, id) ?? {}
          const previousRow = base.previous ? store.getMemoryEntry(base.previous.id) : null
          const prevEpisodes = previousRow ? entryEvidenceIds(previousRow) : new Set()
          const curEpisodes = entryEvidenceIds(row)
          const evidenceCount = [...curEpisodes].filter((episode) => !prevEpisodes.has(episode)).length
          // FR-35 owner source panel: one row per evidence episode; original
          // text is returned for the owner but only expanded on click (UI uses
          // <details>). No bare ids; `evidence_count` is the entry's total.
          const sources = [...curEpisodes].map((episodeId) => {
            let episode = null
            try { episode = store.getEpisode(episodeId) } catch { episode = null }
            const live = Boolean(episode) && Number(episode.deleted) !== 1
            let corrected = false
            try {
              corrected = typeof store.listEpisodeCorrections === 'function'
                && (store.listEpisodeCorrections(episodeId) ?? []).length > 0
            } catch { corrected = false }
            return {
              kind: live ? (episode.kind ?? episode.role ?? 'episode') : null,
              date: live ? (episode.created_at ?? null) : null,
              corrected,
              evidence_count: curEpisodes.size,
              content: live ? (episode.content ?? '') : null,
            }
          })
          return json(res, 200, {
            ok: true,
            entry: publicEntry(row),
            // v1.0 batch 2 (FR-41/44/45): tag editor rows (both states) + the
            // active guard, if any. "为什么想起" is rendered from these tags.
            tags: (() => {
              try { return store.listContextTagsForOwner?.(row.subject_id ?? 'default', 'memory_entry', id) ?? [] } catch { return [] }
            })(),
            guard: (() => {
              try {
                return (store.listActiveGuards?.(row.subject_id ?? 'default') ?? [])
                  .find((guard) => String(guard.target_id) === String(id) && guard.target_kind !== 'document') ?? null
              } catch { return null }
            })(),
            revision_chain: entryRevisionChain(row),
            sources,
            source_count: curEpisodes.size,
            evidence_count: curEpisodes.size,
            change: {
              previous: base.previous
                ? { id: base.previous.id, content: base.previous.content, superseded_at: previousRow?.updated_at ?? base.previous.updated_at ?? null }
                : null,
              previous_redacted: base.previous_redacted === true,
              current: { content: row.content },
              evidence_count: evidenceCount,
              evidence_total: curEpisodes.size,
              changed: Boolean(base.previous) || base.previous_redacted === true
                || (Array.isArray(base.supersedes) && base.supersedes.length > 0),
            },
            derivation: row.derivation,
            injectable: Number(row.injectable) === 1,
            // FR-43 / audit v1.0 UX P1-3: "为什么想起" needs the switch state
            // AND an actual trace hit (per-candidate contextScore + dims).
            // Without a hit this is null and the page shows no explanation.
            context: {
              ...(() => {
                let enabled = false
                try {
                  enabled = resolveContextEnabled({ settings: sleepStateRoot ? readUiSettings(sleepStateRoot) : null, env: process.env })
                } catch { enabled = false }
                // With the switch off nothing is explained, whatever old traces say.
                return { enabled, hit: enabled ? latestContextHitForEntry(store, id) : null }
              })(),
            },
          })
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/recall-traces') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 20) || 20))
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0)
        const page = store.listRecallTracesPage({ limit, offset, turnId: url.searchParams.get('turn') || null })
        const items = page.items.map((row) => {
          let trace = null
          try { trace = JSON.parse(row.trace_json ?? 'null') } catch { trace = null }
          if (!trace || typeof trace !== 'object') {
            const parseIds = (value) => {
              try { const list = JSON.parse(value ?? '[]'); return Array.isArray(list) ? list.map((id) => ({ id: String(id) })) : [] } catch { return [] }
            }
            trace = {
              id: row.id, sessionId: row.session_id, turnId: row.turn_id, createdAt: row.created_at,
              reason: row.reason, checked: parseIds(row.candidate_ids_json), selected: parseIds(row.selected_ids_json),
              injected: parseIds(row.injected_ids_json),
            }
          }
          return redactRecallTrace(trace)
        })
        return json(res, 200, { ok: true, total: page.total, limit, offset, items })
      }
      if (req.method === 'GET' && url.pathname === '/api/expressions') {
        // C-07 read-only view. Subject expressions and owner authorizations come
        // from the dedicated governance ledger only (never the legacy tables),
        // and are kept as two distinct, labelled sets.
        return json(res, 200, expressionFeed(url))
      }
      if (req.method === 'GET' && url.pathname === '/api/export') {
        // FR-39: the export includes the inferences (relationships, evidence,
        // affect markers, process receipts, layered self-states) and leaves an
        // audit row so an export is never silent.
        const exported = store.exportSubject('default')
        try {
          store.recordAudit('default', 'inferences_exported', {
            at: Date.now(),
            counts: {
              relationships: exported.relationships?.length ?? 0,
              relationshipEvidence: exported.relationshipEvidence?.length ?? 0,
              affectMarkers: exported.affectMarkers?.length ?? 0,
              habitPatterns: exported.habitPatterns?.length ?? 0,
              processRuns: exported.processRuns?.length ?? 0,
              processQueue: exported.processQueue?.length ?? 0,
              processStates: exported.processState?.length ?? 0,
              selfStates: exported.selfStates?.length ?? 0,
            },
          })
        } catch { /* audit best effort */ }
        return json(res, 200, exported)
      }
      /* ------- v1.0 batch 5 (FR-49; C-25): auditable encrypted export package ------- */
      if (req.method === 'POST' && url.pathname === '/api/export/package') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.export.package')
        const authorizationRef = nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization)
        let includePrivate = false
        if (authorizationRef) {
          const sessionRef = nonEmptyString(payload.sessionRef)
          const authEpoch = parseExplicitEpoch(payload.epoch)
          includePrivate = authorizeImportAction(authorizationRef, {
            subjectId: ctx.subjectId, action: 'exported', sessionRef, epoch: authEpoch, targets: [],
          })
          if (!includePrivate) {
            return json(res, 403, {
              ok: false, code: 'EXPORT_AUTHORIZATION_INVALID',
              error: 'C-08 authorization is required to include private content in an export',
              hint: '要把 private 条目带进导出包，需要 owner 的 C-08 授权（action="exported"，绑定当前 sessionRef 与 epoch，填写 authorizationRef）；本次未生成任何文件。',
            })
          }
        }
        // Read-only for the DB (exportSubject); the package + audit are written
        // under the held writer lease so two exports cannot collide on files.
        const result = await withUiLease('ui.export.package', async () => {
          const exported = store.exportSubject(ctx.subjectId, { includePrivate })
          const fileSha256 = hashImportData(exported)
          const generatedAt = Date.now()
          const tableCounts = {}
          for (const [key, value] of Object.entries(exported)) {
            if (Array.isArray(value)) tableCounts[key] = value.length
          }
          const key = readKeyFile(defaultKeyPath)
          const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
          let ledgerSeq = 0
          try { ledgerSeq = Number(readFileSync(join(dirname(effectiveBackupDir), 'ledger.hwm'), 'utf8')) || 0 } catch {}
          mkdirSync(effectiveBackupDir, { recursive: true, mode: 0o700 })
          const stamp = `${generatedAt}-${randomUUID().slice(0, 8)}`
          const plainPath = join(effectiveBackupDir, `export-${stamp}.json`)
          const destination = join(effectiveBackupDir, `export-${stamp}.life`)
          writeFileSync(plainPath, JSON.stringify(exported), { mode: 0o600 })
          let packaged = null
          try {
            packaged = createLifePackage({
              sourcePath: plainPath,
              destination,
              encryptionKey: key,
              signingKey,
              ledgerSeq,
              now: generatedAt,
              manifest: {
                subject_id: ctx.subjectId,
                reason: 'ui-export',
                schema_version: CURRENT_SCHEMA_VERSION,
                schemaVersion: CURRENT_SCHEMA_VERSION,
                tableCounts,
                guardsCount: Number(exported.guardsCount) || 0,
                fileSha256,
                generatedAt,
                skipped_private: Number(exported.skipped_private) || 0,
                private_authorized: includePrivate,
              },
            })
          } finally {
            try { rmSync(plainPath, { force: true }) } catch {}
          }
          // Audit row: counts + hash + schema only, never content.
          store.recordAudit(ctx.subjectId, 'export_created', {
            at: generatedAt,
            counts: tableCounts,
            guards_count: Number(exported.guardsCount) || 0,
            skipped_private: Number(exported.skipped_private) || 0,
            file_sha256: fileSha256,
            schema_version: CURRENT_SCHEMA_VERSION,
          })
          return {
            ok: true,
            destination: packaged.destination,
            manifestPath: packaged.manifestPath,
            manifest: packaged.manifest,
            fileSha256,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            tableCounts,
            guardsCount: Number(exported.guardsCount) || 0,
            skipped_private: Number(exported.skipped_private) || 0,
            authorizationUsed: includePrivate,
            generatedAt,
          }
        })
        return json(res, 200, result)
      }
      if (req.method === 'GET' && url.pathname === '/api/audit/export') return json(res, 200, store.exportAudit('default'))
      if (req.method === 'GET' && url.pathname === '/api/habit-shadows') {
        // FR-38 (v0.9 batch 5): read-only shadow-habit list for the settings
        // page, labelled "仅记录". The label is the extracted cue → action
        // pattern (never conversation text) and the raw row id is not returned.
        let rows = []
        try { rows = store.listHabitPatterns('default') } catch { rows = [] }
        const items = rows.map((row) => ({
          label: `${String(row.cue ?? '')} → ${String(row.action ?? '')}`,
          strength: Number(row.strength) || 0,
          useCount: Number(row.use_count) || 0,
          successCount: Number(row.success_count) || 0,
          correctedCount: Number(row.corrected_count) || 0,
          lastOutcome: row.last_outcome ?? null,
          lastOutcomeAt: row.last_outcome_at ?? null,
          lastUsedAt: row.last_used_at ?? null,
        }))
        return json(res, 200, {
          ok: true, label: '影子习惯（仅记录）', readonly: true, total: items.length, items,
        })
      }
      /* ---------------- FR-39 / FR-40: inference visibility & privacy ---------------- */
      if (req.method === 'GET' && url.pathname === '/api/relationships') {
        // FR-39/FR-40: read-only relationship cards. No evidence_ref, source_key,
        // raw ids or excerpt text leave the server (opaque handles only).
        const subjectId = readSubjectParam(url)
        let items = []
        try { items = listRelationshipCards(store, subjectId) } catch { items = [] }
        return json(res, 200, { ok: true, subject: subjectId, items })
      }
      if (req.method === 'GET' && url.pathname === '/api/self-state') {
        // FR-34/FR-39: the three live layers ("此刻与近来的我"), sanitized:
        // layer, version, first-person text, source label and source count;
        // never a bare row id. `?layer=` narrows to one layer.
        const subjectId = readSubjectParam(url)
        const requested = url.searchParams.get('layer')
        const layerNames = ['slow', 'mid', 'fast']
        const labels = { slow: '慢层（长期主题）', mid: '中层（近来完成的事）', fast: '此刻（当下情绪）' }
        let current = {}
        try { current = store.latestSelfStateByLayer(subjectId, { now: Date.now() }) ?? {} } catch { current = {} }
        const layers = []
        for (const name of layerNames) {
          if (requested && requested !== name) continue
          const row = current[name]
          if (!row) {
            layers.push({
              layer: name, label: labels[name], present: false, version: null, text: null,
              source: null, sourceCount: 0, expiresAt: null, updatedAt: null,
            })
            continue
          }
          let refs = []
          try { const parsed = JSON.parse(row.evidence_refs_json ?? '[]'); refs = Array.isArray(parsed) ? parsed : [] } catch { refs = [] }
          layers.push({
            layer: name, label: labels[name], present: true,
            version: Number(row.version) || null, text: row.text ?? null,
            source: typeof row.source === 'string' ? row.source : null,
            sourceCount: refs.length,
            expiresAt: row.expires_at ?? null,
            updatedAt: Number(row.created_at) || null,
          })
        }
        let affects = []
        try {
          const rows = store.db.prepare(`SELECT id, kind, intensity, state, created_at, expires_at FROM affect_markers
            WHERE subject_id = ? AND state = 'active' ORDER BY created_at DESC LIMIT 20`).all(subjectId)
          affects = rows.map((row) => ({
            handle: affectHandle(row.id), kind: row.kind, state: row.state,
            intensity: Number(row.intensity) || 0,
            createdAt: Number(row.created_at) || null, expiresAt: row.expires_at ?? null,
          }))
        } catch { affects = [] }
        return json(res, 200, { ok: true, subject: subjectId, layers, affects })
      }
      if (req.method === 'GET' && url.pathname === '/api/processes/status') {
        const subjectId = readSubjectParam(url)
        try {
          const status = inferenceStatus({ store, root: sleepStateRoot, subjectId, env: process.env })
          return json(res, 200, { ok: true, ...status })
        } catch (error) {
          return json(res, 200, { ok: false, error: String(error?.message ?? error), switches: null, notice: null, counts: null, processes: [] })
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/processes') {
        // FR-39 / DI-11: owner switches. Enabling the processes for the first
        // time must acknowledge the notice (same request also flips
        // heartbeat on); disabling always works. The capture/DSH ticks read
        // processes-state.json on every gate, so changes are live immediately.
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const ctx = writeContext(req, payload, 'ui.settings.processes')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const wantsProcesses = payload.processes
        const wantsHeartbeat = payload.heartbeat
        const wantsWriteback = payload.usedWriteback
        if (typeof wantsProcesses !== 'boolean' && typeof wantsHeartbeat !== 'boolean' && typeof wantsWriteback !== 'boolean') {
          throw badRequest('nothing to change: provide processes, heartbeat or usedWriteback as a boolean')
        }
        if (wantsWriteback === true && typeof payload.usedWriteback === 'boolean') {
          // The writeback switch is independent and off by default; it never
          // implies enabling the processes themselves.
        }
        const beforeNotice = readProcessesNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot })
        let noticeSeenAt = beforeNotice.seen ? (beforeNotice.seenAt ?? Date.now()) : null
        if (wantsProcesses === true && !beforeNotice.seen) {
          if (payload.acknowledgeNotice !== true) {
            return json(res, 409, {
              ok: false, code: 'PROCESSES_NOTICE_REQUIRED', noticeRequired: true, noticeSeen: false,
              error: 'processes notice has not been acknowledged',
              hint: '请先阅读「关于我的推断」告知并点「开启」（acknowledgeNotice:true）；未确认前不启用、不写入。',
            })
          }
          await withUiLease('ui.settings.process-notice', async () => {
            const marked = markProcessesNoticeSeen(store, ctx.subjectId, { root: sleepStateRoot, actor: 'owner' })
            noticeSeenAt = marked?.noticeSeenAt ?? Date.now()
          })
        }
        const patch = {}
        if (typeof wantsProcesses === 'boolean') patch.processes = wantsProcesses
        if (typeof wantsHeartbeat === 'boolean') patch.heartbeat = wantsHeartbeat
        else if (wantsProcesses === true) patch.heartbeat = true
        if (typeof wantsWriteback === 'boolean') patch.usedWriteback = wantsWriteback
        const next = writeProcessSwitches(sleepStateRoot, patch, { actor: 'owner' })
        const resolved = readProcessSwitches({ root: sleepStateRoot, env: process.env })
        let status = null
        try { status = inferenceStatus({ store, root: sleepStateRoot, subjectId: ctx.subjectId, env: process.env }) } catch { status = null }
        return json(res, 200, {
          ok: true,
          processes: resolved.processes === true,
          heartbeat: resolved.heartbeat === true,
          usedWriteback: resolved.usedWriteback === true,
          noticeSeen: status ? status.notice.seen === true : true,
          noticeSeenAt: next.noticeSeenAt ?? noticeSeenAt,
          status,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/processes/purge') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const ctx = processDeleteContext(payload)
        try {
          const result = await withUiLease('ui.processes.purge', async (lease) => purgeInferences({
            store, subjectId: ctx.subjectId, actor: 'owner',
            authorization: ctx.authorization, ledger: ctx.ledger, lease, now: Date.now(),
          }))
          return json(res, 200, { ok: true, ...result })
        } catch (error) { return processPrivacyFailure(res, error) }
      }
      if (req.method === 'POST' && url.pathname === '/api/relationship-evidence/delete') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const handle = nonEmptyString(payload.handle)
        if (!handle) throw badRequest('handle is required')
        const ctx = processDeleteContext(payload)
        try {
          const result = await withUiLease('ui.relationship-evidence.delete', async (lease) => deleteEvidence({
            store, subjectId: ctx.subjectId, handle, actor: 'owner',
            authorization: ctx.authorization, ledger: ctx.ledger, lease, now: Date.now(),
          }))
          if (!result.ok) return json(res, 404, { ok: false, code: 'EVIDENCE_NOT_FOUND', error: 'evidence not found' })
          return json(res, 200, { ok: true, ...result })
        } catch (error) { return processPrivacyFailure(res, error) }
      }
      if (req.method === 'POST' && url.pathname === '/api/affect/delete') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const handle = nonEmptyString(payload.handle)
        if (!handle) throw badRequest('handle is required')
        const ctx = processDeleteContext(payload)
        try {
          const result = await withUiLease('ui.affect.delete', async (lease) => deleteAffect({
            store, subjectId: ctx.subjectId, handle, actor: 'owner',
            authorization: ctx.authorization, ledger: ctx.ledger, lease, now: Date.now(),
          }))
          if (!result.ok) return json(res, 404, { ok: false, code: 'AFFECT_NOT_FOUND', error: 'affect marker not found' })
          return json(res, 200, { ok: true, ...result })
        } catch (error) { return processPrivacyFailure(res, error) }
      }
      {
        const deleteRelMatch = req.method === 'DELETE' ? /^\/api\/relationships\/([^/]+)$/.exec(url.pathname) : null
        if (deleteRelMatch) {
          const payload = await body(req)
          if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
          const id = decodeURIComponent(deleteRelMatch[1])
          const ctx = processDeleteContext(payload)
          try {
            const result = await withUiLease('ui.relationship.delete', async (lease) => deleteRelationship({
              store, subjectId: ctx.subjectId, id, actor: 'owner',
              authorization: ctx.authorization, ledger: ctx.ledger, lease, now: Date.now(),
            }))
            if (!result.ok) return json(res, 404, { ok: false, code: 'RELATIONSHIP_NOT_FOUND', error: 'relationship not found' })
            return json(res, 200, { ok: true, ...result })
          } catch (error) { return processPrivacyFailure(res, error) }
        }
        const rebuildMatch = req.method === 'POST' ? /^\/api\/relationships\/([^/]+)\/rebuild-summary$/.exec(url.pathname) : null
        if (rebuildMatch) {
          const payload = await body(req)
          const ctx = writeContext(req, payload, 'ui.relationship.rebuild')
          const rawRef = decodeURIComponent(rebuildMatch[1])
          const id = resolveRelationshipHandle(store, ctx.subjectId, rawRef) ?? rawRef
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => findRow(store, 'relationships', id),
            mutate: () => {
              requireEntity(store, 'relationships', id, ctx.subjectId, 'relationship')
              return rebuildRelationshipSummary(store, id, { actor: 'owner', now: Date.now() })
            },
          })
          const outcome = result.result ?? {}
          if (outcome.ok === false) {
            return json(res, 409, {
              ok: false, code: 'INSUFFICIENT_EVIDENCE', reason: outcome.reason ?? null,
              error: 'not enough independent evidence to rebuild the summary',
              hint: '按现存证据重建需要至少 2 条独立证据（同一来源的多篇转述只算 1 条）；本次未改动 summary，可改选「先这样」或继续收集证据。',
              details: outcome,
            })
          }
          return writeSuccess(res, result, outcome)
        }
        const clearMatch = req.method === 'POST' ? /^\/api\/relationships\/([^/]+)\/clear-review$/.exec(url.pathname) : null
        if (clearMatch) {
          const payload = await body(req)
          const ctx = writeContext(req, payload, 'ui.relationship.clear-review')
          const rawRef = decodeURIComponent(clearMatch[1])
          const id = resolveRelationshipHandle(store, ctx.subjectId, rawRef) ?? rawRef
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => findRow(store, 'relationships', id),
            mutate: () => {
              requireEntity(store, 'relationships', id, ctx.subjectId, 'relationship')
              return clearRelationshipReview(store, id, { actor: 'owner', now: Date.now() })
            },
          })
          return writeSuccess(res, result, result.result ?? {})
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/extras') {
        return json(res, 200, {
          decisions: store.listOpenDecisions('default'),
          sandbox: store.listSandboxItems('default'),
          habits: store.listHabitPatterns('default'),
          prospective: store.listProspective('default'),
          audit: store.listAudit('default', 30),
        })
      }

      /* --------------------- maintenance (token + origin gated) ---------------------- */

      // The legacy delete/restore entry points are removed. Delete must go
      // through delete-inventory (tombstone-first receipt) and restore through
      // restore-package (LifePackage + governance ledger + HWM + C-08 auth).
      if (req.method === 'POST' && (url.pathname === '/api/delete' || url.pathname === '/api/restore')) {
        return json(res, 410, {
          ok: false,
          error: url.pathname === '/api/delete'
            ? 'legacy /api/delete removed; use POST /api/delete-inventory'
            : 'legacy /api/restore removed; use POST /api/restore-package',
          code: 'UI_ENDPOINT_REMOVED',
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/backup') {
        // Encrypted + signed LifePackage only: never write a plaintext .db copy.
        // Reuses the same key/signingKey/ledgerSeq/manifest path as /api/package.
        const result = await writeEncryptedPackage('ui.backup', 'life-backup', 'ui-encrypted-backup')
        return json(res, 200, { ok: true, ...result })
      }
      if (req.method === 'POST' && url.pathname === '/api/package') {
        // Packaging reads the live life.db file directly, so it holds the
        // writer lease for a consistent source snapshot.
        const result = await writeEncryptedPackage('ui.package', 'life-package', 'ui-life-package')
        return json(res, 200, { ok: true, ...result })
      }
      if (req.method === 'POST' && url.pathname === '/api/verify') {
        const payload = await body(req)
        const verifyPath = nonEmptyString(payload?.path)
        if (!verifyPath) {
          return json(res, 400, {
            ok: false,
            error: 'path is required (备份文件路径)',
            code: 'BACKUP_VERIFY_FAILED',
            hint: '请填写备份文件路径后重试；本次未读取或改动任何数据。',
            details: { reason: 'missing_path' },
          })
        }
        try {
          return json(res, 200, verifyBackup(verifyPath))
        } catch (error) {
          // A missing / damaged backup is an input problem, not a server fault:
          // answer 400/422 with readable Chinese copy and keep the raw technical
          // message in details for logs, never as the user-facing error.
          const original = String(error?.message ?? error)
          let reason = '文件无法读取或不是有效的记忆库备份'
          let status = 422
          if (/^backup missing:/.test(original)) { reason = '文件不存在'; status = 400 }
          else if (/integrity failed/i.test(original)) reason = '完整性校验未通过'
          else if (/schema version missing/i.test(original)) reason = '缺少 schema 版本信息'
          return json(res, status, {
            ok: false,
            error: '备份文件校验未通过：' + reason,
            code: 'BACKUP_VERIFY_FAILED',
            hint: '请确认文件未被改动，或重新生成备份后再试',
            details: { path: verifyPath, original },
          })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/delete-inventory') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        if (payload.confirm !== 'DELETE') {
          return json(res, 400, {
            ok: false, error: 'confirmation required: send confirm:"DELETE"', code: 'UI_DELETE_CONFIRM_REQUIRED',
            hint: '删除需要输入 DELETE 确认：请填写 confirm:"DELETE" 后重试；本次未删除任何数据。',
          })
        }
        // C-08 execution binding: deletion requires an owner authorization
        // bound to the execution session/epoch. Missing fields are rejected
        // here, before any lease/store/file operation.
        const authorizationRef = nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization)
        const sessionRef = nonEmptyString(payload.sessionRef)
        const authEpoch = parseExplicitEpoch(payload.epoch)
        const missingAuth = []
        if (!authorizationRef) missingAuth.push('authorizationRef')
        if (!sessionRef) missingAuth.push('sessionRef')
        if (authEpoch === null) missingAuth.push('epoch')
        if (missingAuth.length > 0) {
          return json(res, 400, {
            ok: false,
            error: `C-08 delete authorization requires explicit: ${missingAuth.join(', ')}`,
            code: 'DELETE_AUTHORIZATION_REQUIRED',
            details: { missing: missingAuth, required: ['authorizationRef', 'sessionRef', 'epoch'] },
            hint: '删除需要 owner 授权：请先创建 action="deleted" 的授权（绑定当前 sessionRef 与 epoch），再显式填写 authorizationRef、sessionRef、epoch 后重试；本次未删除任何数据。',
          })
        }
        if (payload.scope !== undefined && payload.scope !== null && !isPlainObject(payload.scope)) {
          throw badRequest('scope must be an object')
        }
        if (payload.targets !== undefined && payload.targets !== null
          && (!Array.isArray(payload.targets) || payload.targets.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))) {
          throw badRequest('targets must be an array of non-empty strings')
        }
        if (payload.idempotencyKey !== undefined && payload.idempotencyKey !== null && !nonEmptyString(payload.idempotencyKey)) {
          throw badRequest('idempotencyKey must be a non-empty string')
        }
        const authSubjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const authScope = isPlainObject(payload.scope) ? payload.scope : { action: 'deleted' }
        const authTargets = Array.isArray(payload.targets) ? payload.targets.map((entry) => entry.trim()) : null
        const authIdempotencyKey = nonEmptyString(payload.idempotencyKey)

        // S1: bind the delete to the LIVE lifecycle epoch, read from the DB
        // being deleted (or the live UI store when deleting the active DB).
        // A caller-chosen stale epoch (even with a matching stale grant) is
        // refused before any lease/store/file operation.
        const dbTarget = payload.db === undefined || payload.db === null || payload.db === ''
          ? effectiveDbPath
          : nonEmptyString(payload.db)
        if (!dbTarget) throw badRequest('db must be a non-empty path string')
        const deletingActiveDb = resolve(dbTarget) === resolve(effectiveDbPath)
        let liveLifecycle = null
        let replayWithoutLiveDb = false
        try {
          liveLifecycle = deletingActiveDb && store && typeof store.getLifecycle === 'function'
            ? store.getLifecycle(authSubjectId)
            : readLifecycleSnapshot(dbTarget, authSubjectId)
        } catch (error) {
          const code = error?.code ?? 'DELETE_LIFECYCLE_UNAVAILABLE'
          // Idempotent replay after the database was already deleted: the live
          // lifecycle is gone, but the ledger can prove the delete already ran
          // and nothing will be deleted again. The library re-checks the ledger
          // and the authorization before returning a duplicate receipt.
          if (authIdempotencyKey && code === 'DELETE_LIFECYCLE_UNAVAILABLE') {
            replayWithoutLiveDb = true
          } else {
            return json(res, 409, {
              ok: false,
              error: error?.message ?? String(error),
              code,
              hint: '删除必须先读取当前主体的 live 生命周期 epoch；目标库不可读或缺少生命周期记录时拒绝删除，本次未改动任何数据。',
              details: { db: dbTarget, subjectId: authSubjectId },
            })
          }
        }
        if (!liveLifecycle && !replayWithoutLiveDb) {
          return json(res, 409, {
            ok: false,
            error: `no lifecycle row for subject ${authSubjectId}; C-08 delete requires the live lifecycle epoch`,
            code: 'DELETE_LIFECYCLE_MISSING',
            hint: '主体缺少生命周期记录，无法核对 epoch：本次未删除任何数据。',
            details: { db: dbTarget, subjectId: authSubjectId },
          })
        }
        let liveEpoch = null
        if (liveLifecycle) {
          liveEpoch = Number(liveLifecycle.epoch)
          if (!Number.isSafeInteger(liveEpoch) || liveEpoch < 0) {
            return json(res, 409, {
              ok: false,
              error: `live lifecycle epoch is invalid: ${liveLifecycle.epoch}`,
              code: 'DELETE_LIFECYCLE_INVALID',
              hint: '生命周期 epoch 无效：本次未删除任何数据。',
              details: { db: dbTarget, subjectId: authSubjectId },
            })
          }
          if (authEpoch !== liveEpoch) {
            return json(res, 403, {
              ok: false,
              error: 'C-08 delete authorization is missing, expired, revoked or out of scope; deletion refused',
              code: 'DELETE_AUTHORIZATION_EPOCH_MISMATCH',
              hint: deleteAuthorizationHint('DELETE_AUTHORIZATION_EPOCH_MISMATCH'),
              details: { authorizationRef, callerEpoch: authEpoch, liveEpoch, liveState: liveLifecycle.state ?? null },
            })
          }
        }
        const authCheck = {
          subjectId: authSubjectId,
          action: 'deleted',
          now: Date.now(),
          sessionRef,
          epoch: authEpoch,
          scope: authScope,
          targets: authTargets,
          idempotencyKey: authIdempotencyKey,
        }
        let deleteAuthorized = false
        try {
          deleteAuthorized = attachedGovernance.isAuthorizationValid(authorizationRef, authCheck) === true
        } catch {
          deleteAuthorized = false
        }
        // G2: a target-bound authorization must not pass by omitting targets
        // (`isAuthorizationValid(..., targets: null)` skips the target check).
        // Aligned with restore-package: targets REQUIRED when granted, and the
        // requested targets must be covered by the grant.
        let targetBindingFailure = null
        if (deleteAuthorized) {
          let row = null
          try { row = attachedGovernance.getOwnerAuthorization(authorizationRef) } catch { row = null }
          if (row) {
            let grantedTargets = []
            try { grantedTargets = JSON.parse(row.targets_json ?? '[]') } catch { grantedTargets = [] }
            if (!Array.isArray(grantedTargets)) grantedTargets = []
            if (grantedTargets.length > 0) {
              if (!Array.isArray(authTargets) || authTargets.length === 0) {
                targetBindingFailure = 'DELETE_AUTHORIZATION_TARGETS_REQUIRED'
              } else if (!authTargets.every((target) => grantedTargets.includes(target))) {
                targetBindingFailure = 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'
              }
            } else if (Array.isArray(authTargets) && authTargets.length > 0) {
              targetBindingFailure = 'DELETE_AUTHORIZATION_TARGETS_MISMATCH'
            }
          }
        }
        if (!deleteAuthorized || targetBindingFailure !== null) {
          const failureCode = targetBindingFailure
            ?? deleteAuthorizationFailureCode(attachedGovernance, authorizationRef, authCheck)
          return json(res, 403, {
            ok: false,
            error: 'C-08 delete authorization is missing, expired, revoked or out of scope; deletion refused',
            code: failureCode,
            hint: deleteAuthorizationHint(failureCode),
            details: { authorizationRef },
          })
        }
        const ledgerFile = nonEmptyString(payload.ledger) ?? nonEmptyString(payload.ledgerPath) ?? defaultDeletionLedgerPath
        const hwmFile = nonEmptyString(payload.hwm) ?? nonEmptyString(payload.hwmPath) ?? defaultDeletionHwmPath
        const reason = nonEmptyString(payload.reason) ?? 'ui-user-delete'
        if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(reason)) throw badRequest('reason must be a short code')
        const options = {
          dbPath: dbTarget,
          ledgerPath: ledgerFile,
          hwmPath: hwmFile,
          subjectId: nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT,
          reason,
          // Deleting the active database is a full local-copy deletion (FR-10),
          // so the server's own backup directory is scanned by default.
          backupDirs: payload.backupDirs === undefined && deletingActiveDb
            ? [effectiveBackupDir]
            : stringList(payload.backupDirs, 'backupDirs'),
          backupPaths: stringList(payload.backupPaths, 'backupPaths'),
          logDirs: stringList(payload.logDirs, 'logDirs'),
          logPaths: stringList(payload.logPaths, 'logPaths'),
          restorePaths: stringList(payload.restorePaths, 'restorePaths'),
          keepPaths: stringList(payload.keepPaths, 'keepPaths'),
          authorizationRef,
          sessionRef,
          epoch: authEpoch,
          scope: authScope,
          targets: authTargets,
          idempotencyKey: authIdempotencyKey,
          authorizationValidator: attachedGovernance,
          liveLifecycle,
        }
        const receiptPath = nonEmptyString(payload.receipt) ?? nonEmptyString(payload.receiptPath)
        if (receiptPath) options.receiptPath = receiptPath

        // Cross-process fencing: take the writer lease on the database being
        // deleted before closing the server handle or removing any files. If
        // another process is the active writer, acquire fails and the delete
        // is refused (WRITER_LEASE_BUSY) without touching anything.
        let deleteLease = null
        if (existsSync(dbTarget)) {
          deleteLease = await acquireLeaseOnPath(dbTarget, 'ui.delete-inventory')
        }
        // Release the SQLite handle before its files are removed.
        if (deletingActiveDb) {
          dropServerLeaseInstance()
          if (store) { try { store.close() } catch {} }
          store = null
        }
        try {
          const receipt = deleteWithInventory(options)
          return json(res, 200, { ...receipt, ok: true })
        } catch (error) {
          if (deletingActiveDb && existsSync(effectiveDbPath)) {
            // task-58: reopening the store after a failed delete is still a
            // store open, so the guard gates it too; on refusal `store` stays
            // null and write endpoints fail closed with UI_STORE_UNAVAILABLE.
            try { store = openGuardedLifeStore(effectiveDbPath) } catch {}
          }
          if (error instanceof DeleteInventoryError) {
            const hint = typeof error.code === 'string' && error.code.includes('AUTHORIZATION')
              ? deleteAuthorizationHint(error.code)
              : (error.code === 'LEDGER_UNREADABLE' || error.code === 'TOMBSTONE_FAILED'
                ? '删除在写入 tombstone 记录前中止，数据未被删除：请检查治理账本/磁盘状态后重试。'
                : '删除未完成或物理清理不完整：请查看回执中的 failures/remaining 与残留副本清单，稍后重试或按回执手动清理；tombstone 已记录。')
            return json(res, deleteErrorStatus(error.code), {
              ok: false,
              error: error.message,
              code: error.code,
              receipt: error.receipt ?? null,
              hint,
            })
          }
          throw error
        } finally {
          if (deleteLease) {
            try { deleteLease.close() } catch {}
            // The lease connection runs in WAL mode; if the database file was
            // removed, do not leave a recreated -wal/-shm sidecar behind.
            cleanupOrphanWal(dbTarget)
          }
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/restore-package') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const packagePath = nonEmptyString(payload.package)
        const targetPath = nonEmptyString(payload.target)
        const authorizationRef = nonEmptyString(payload.authorizationRef) ?? nonEmptyString(payload.authorization)
        if (!packagePath) {
          throw uiError(400, 'INVALID_REQUEST', 'package is required (path to a .life LifePackage)', { field: 'package' },
            '请填写 LifePackage（.life）文件路径后重试；现有数据未被改动。')
        }
        if (!targetPath) {
          throw uiError(400, 'INVALID_REQUEST', 'target is required (new database path; must not exist)', { field: 'target' },
            '请填写一个尚不存在的新目标 db 路径后重试；现有数据未被改动。')
        }
        if (!authorizationRef) {
          throw uiError(400, 'INVALID_REQUEST', 'authorizationRef is required (C-08 owner authorization)', { field: 'authorizationRef' },
            AUTHORIZATION_HINT.restore)
        }
        // C-08 execution binding: the restore authorization must be bound to
        // the caller's execution session and current epoch (restore yields N+1).
        const sessionRef = nonEmptyString(payload.sessionRef)
        const callerEpoch = parseExplicitEpoch(payload.epoch)
        const missingBinding = []
        if (!sessionRef) missingBinding.push('sessionRef')
        if (callerEpoch === null) missingBinding.push('epoch')
        if (missingBinding.length > 0) {
          return json(res, 400, {
            ok: false,
            error: `restore requires explicit C-08 execution binding: ${missingBinding.join(', ')}`,
            code: 'RESTORE_AUTHORIZATION_REQUIRED',
            details: { missing: missingBinding, required: ['authorizationRef', 'sessionRef', 'epoch'] },
            hint: '恢复需要显式执行绑定：请填写 authorizationRef、sessionRef 与当前 epoch 后重试；目标库未被创建，现有数据未被改动。',
          })
        }
        // S2: bind the restore to the LIVE lifecycle (state/epoch) and to the
        // LIVE governance ledger. The caller epoch must equal the live epoch,
        // the authorization is validated only against attachedGovernance (the
        // request ledger/hwm/entries stay anchor inputs), and the restored
        // epoch must advance beyond the live one.
        const restoreSubject = nonEmptyString(payload.subject) ?? DEFAULT_SUBJECT
        if (!store || typeof store.getLifecycle !== 'function') {
          return json(res, 503, {
            ok: false,
            error: 'life store is unavailable; restore refused',
            code: 'UI_STORE_UNAVAILABLE',
            hint: '当前本地数据不可用，无法核对 live 生命周期；请重启本地维护服务后重试，现有数据未被改动。',
          })
        }
        let liveLifecycle = null
        try {
          liveLifecycle = store.getLifecycle(restoreSubject)
        } catch (error) {
          return json(res, 409, {
            ok: false,
            error: `cannot read live lifecycle for subject ${restoreSubject}: ${error?.message ?? error}`,
            code: 'RESTORE_LIVE_LIFECYCLE_UNREADABLE',
            hint: '无法读取 live 生命周期，恢复被拒绝；目标库未被创建，现有数据未被改动。',
            details: { subjectId: restoreSubject },
          })
        }
        if (!liveLifecycle) {
          return json(res, 409, {
            ok: false,
            error: `no live lifecycle for subject ${restoreSubject}; restore requires the live lifecycle epoch`,
            code: 'RESTORE_LIVE_LIFECYCLE_MISSING',
            hint: '恢复必须在现有主体上执行并绑定其 live 生命周期；未找到该主体的生命周期记录，恢复被拒绝。',
            details: { subjectId: restoreSubject },
          })
        }
        const liveEpoch = Number(liveLifecycle.epoch)
        if (!Number.isSafeInteger(liveEpoch) || liveEpoch < 0) {
          return json(res, 409, {
            ok: false,
            error: `live lifecycle epoch is invalid: ${liveLifecycle.epoch}`,
            code: 'RESTORE_LIVE_LIFECYCLE_INVALID',
            hint: 'live 生命周期 epoch 无效，恢复被拒绝；目标库未被创建。',
            details: { subjectId: restoreSubject },
          })
        }
        if (liveLifecycle.state === 'deleted') {
          return json(res, 409, {
            ok: false,
            error: 'the live subject lifecycle is deleted; a deleted subject cannot be restored',
            code: 'RESTORE_LIVE_SUBJECT_DELETED',
            hint: '该主体已处于 deleted 生命周期，不能通过恢复快照复活；恢复被拒绝。',
            details: { subjectId: restoreSubject, liveState: liveLifecycle.state },
          })
        }
        if (callerEpoch !== liveEpoch) {
          return json(res, 403, {
            ok: false,
            error: 'caller epoch must equal the live lifecycle epoch; restore refused',
            code: 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH',
            hint: restoreAuthorizationHint('RESTORE_AUTHORIZATION_EPOCH_MISMATCH'),
            details: { authorizationRef, callerEpoch, liveEpoch, liveState: liveLifecycle.state ?? null },
          })
        }
        if (payload.targets !== undefined && payload.targets !== null
          && (!Array.isArray(payload.targets) || payload.targets.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))) {
          throw badRequest('targets must be an array of non-empty strings')
        }
        const restoreTargets = Array.isArray(payload.targets) ? payload.targets.map((entry) => entry.trim()) : null
        const keyFile = nonEmptyString(payload.key) ?? nonEmptyString(payload.keyPath) ?? defaultKeyPath
        const key = readKeyFile(keyFile)
        const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
        let entries
        if (Array.isArray(payload.entries)) {
          if (payload.entries.length === 0) throw badRequest('entries must be a non-empty array of hash-chained governance entries')
          entries = payload.entries
        } else {
          const ledgerFile = nonEmptyString(payload.ledger) ?? nonEmptyString(payload.ledgerPath)
          if (!ledgerFile) throw badRequest('ledger is required (JSON file of hash-chained governance entries) or pass entries inline')
          entries = readLedgerEntriesFile(ledgerFile)
        }
        const anchorFile = nonEmptyString(payload.hwm) ?? nonEmptyString(payload.hwmPath)
        if (!anchorFile) throw badRequest('hwm is required (HWM anchor file path)')
        const guarantee = nonEmptyString(payload.guarantee) ?? 'file'
        const anchorStore = new HwmAnchorStore(anchorFile, { signingKey, guarantee })
        if (!anchorStore.exists()) {
          return json(res, 409, {
            ok: false, error: `high-water anchor missing: ${anchorFile}; restore refused`, code: 'HWM_MISSING',
            hint: '未找到高水位锚点：请确认 hwm 指向当前账本导出的锚点文件后再恢复；现有数据未被改动。',
            details: { hwm: anchorFile },
          })
        }
        try {
          // N2: the restore supersedes the live instance, so the whole
          // supersede must run under the live instance's cross-process writer
          // lease (the same gate used by every UI write). The live lifecycle
          // read above is only an early refusal; it is re-read under the lease
          // below, and the restored epoch must advance beyond the re-read live
          // epoch so a concurrent transition can never be overtaken or matched.
          return await withUiLease('ui.restore-package', async () => {
            const currentLive = store.getLifecycle(restoreSubject)
            if (!currentLive) {
              throw uiError(409, 'RESTORE_LIVE_LIFECYCLE_MISSING',
                `no live lifecycle for subject ${restoreSubject}; restore requires the live lifecycle epoch`,
                { subjectId: restoreSubject },
                '恢复必须在现有主体上执行并绑定其 live 生命周期；未找到该主体的生命周期记录，恢复被拒绝。')
            }
            const currentLiveEpoch = Number(currentLive.epoch)
            if (!Number.isSafeInteger(currentLiveEpoch) || currentLiveEpoch < 0) {
              throw uiError(409, 'RESTORE_LIVE_LIFECYCLE_INVALID',
                `live lifecycle epoch is invalid: ${currentLive.epoch}`,
                { subjectId: restoreSubject },
                'live 生命周期 epoch 无效，恢复被拒绝；目标库未被创建。')
            }
            if (currentLive.state === 'deleted') {
              throw uiError(409, 'RESTORE_LIVE_SUBJECT_DELETED',
                'the live subject lifecycle is deleted; a deleted subject cannot be restored',
                { subjectId: restoreSubject, liveState: currentLive.state },
                '该主体已处于 deleted 生命周期，不能通过恢复快照复活；恢复被拒绝。')
            }
            if (callerEpoch !== currentLiveEpoch) {
              throw uiError(403, 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH',
                'caller epoch must equal the live lifecycle epoch; restore refused',
                {
                  authorizationRef,
                  callerEpoch,
                  liveEpoch: currentLiveEpoch,
                  liveState: currentLive.state ?? null,
                  suppliedLiveEpoch: liveEpoch,
                },
                restoreAuthorizationHint('RESTORE_AUTHORIZATION_EPOCH_MISMATCH'))
            }
            // Restore writes a brand-new target DB, so it serializes concurrent
            // restores to the same target through a sibling sidecar lease DB
            // (the target itself must not exist). The sidecar is removed after.
            const sidecarPath = `${targetPath}.writer-lease.db`
            let restoreLease = null
            if (existsSync(dirname(resolve(targetPath)))) {
              restoreLease = await acquireLeaseOnPath(sidecarPath, 'ui.restore-package')
            }
            try {
              // v0.9 audit fix (purge -> restore revival): the signed governance
              // entries are not the only deletion authority. Purge / single-row
              // inference deletes append their tombstones (ids in `targets[]`)
              // to the live deletion ledger (`ledger.db`), which is a separate
              // chain from the governance ledger. Merge those tombstones into
              // the restore filter so restoring an old package can never bring
              // cleared inferences back. Fail closed when the ledger exists but
              // cannot be verified.
              let deletionTombstones = []
              if (existsSync(defaultDeletionLedgerPath) || existsSync(defaultDeletionHwmPath)) {
                try {
                  deletionTombstones = readLedgerEntries({
                    ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath,
                  }).filter((event) => event && (event.kind === 'tombstone' || event.kind === 'delete'))
                } catch (error) {
                  throw uiError(409, 'RESTORE_DELETION_LEDGER_UNREADABLE',
                    `deletion ledger cannot be verified (${error?.code ?? error?.message ?? error}); restore refused`,
                    { code: error?.code ?? null },
                    '删除账本（ledger.db）存在但无法校验，无法确认哪些推断已被清除；恢复已拒绝，现有数据未被改动。请先修复或确认删除账本后再恢复。')
                }
              }
              const result = await restoreLifePackage({
                packagePath,
                targetPath,
                encryptionKey: key,
                signingKey,
                entries,
                anchorStore,
                anchorGuarantee: guarantee,
                expectedSubjectId: restoreSubject,
                authorizationRef,
                sessionRef,
                epoch: callerEpoch,
                authorizationValidator: attachedGovernance,
                liveEpoch: currentLiveEpoch,
                liveState: currentLive.state,
                previousInstanceStore: store,
                targets: restoreTargets,
                extraTombstones: deletionTombstones,
                // A non-trusted anchor guarantee (incl. the default "file") is
                // refused unless the operator explicitly acknowledges a manual
                // offline audit (payload.ackManualAnchorAudit === true).
                allowUntrustedAnchor: payload.ackManualAnchorAudit === true,
                reason: nonEmptyString(payload.reason) ?? 'ui-restore-package',
              })
              return json(res, 200, result)
            } finally {
              if (restoreLease) {
                try { restoreLease.close() } catch {}
                cleanupLeaseSidecar(sidecarPath)
              }
            }
          })
        } catch (error) {
          if (error instanceof RestorePackageError) {
            return json(res, restoreErrorStatus(error.code), {
              ok: false,
              error: error.message,
              code: error.code,
              details: error.details ?? null,
              hint: restoreAuthorizationHint(error.code),
            })
          }
          throw error
        }
      }

      /* ---- FR-47 / C-23 (v1.0 batch 3): owner documents, 3210「资料」only ---- */
      // Documents are NOT a recall source (FR-53/C-26 withdrawn): these routes
      // are owner CRUD / owner FTS search and an agent proposal queue. Nothing
      // here is read by core.recall, the capture pre-step or recall-trace.
      if (req.method === 'GET' && url.pathname === '/api/documents') {
        const subjectId = readSubjectParam(url)
        const status = nonEmptyString(url.searchParams.get('status'))
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const items = store.listDocuments(subjectId, { status: status ?? null, limit, offset })
        return json(res, 200, {
          ok: true, subject: subjectId,
          items, total: store.countDocuments(subjectId, { status: status ?? null }),
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/documents/search') {
        const subjectId = readSubjectParam(url)
        const q = String(url.searchParams.get('q') ?? url.searchParams.get('query') ?? '')
        const limit = Number(url.searchParams.get('limit') ?? 5)
        const items = store.searchDocumentsFts(q, { subjectId, limit })
        return json(res, 200, { ok: true, subject: subjectId, q: q.trim(), items })
      }
      if (req.method === 'GET' && url.pathname === '/api/document-proposals') {
        const subjectId = readSubjectParam(url)
        const documentId = nonEmptyString(url.searchParams.get('documentId'))
        const status = nonEmptyString(url.searchParams.get('status'))
        const items = store.listProposals(subjectId, {
          documentId: documentId ?? null, status: status ?? null,
          limit: Number(url.searchParams.get('limit') ?? 50),
          offset: Number(url.searchParams.get('offset') ?? 0),
        })
        return json(res, 200, { ok: true, subject: subjectId, items })
      }
      if (req.method === 'POST' && url.pathname === '/api/document-proposals') {
        // Agent / worker proposals only: this never writes `documents` or FTS.
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.document.proposal.create')
        const contentMd = typeof payload.contentMd === 'string' ? payload.contentMd
          : (typeof payload.content_md === 'string' ? payload.content_md : '')
        if (contentMd.trim().length === 0) throw badRequest('contentMd is required')
        const result = await runWrite(ctx, {
          snapshot: () => null,
          mutate: () => store.createProposal({
            subjectId: ctx.subjectId,
            documentId: nonEmptyString(payload.documentId) ?? null,
            baseVersion: Number.isInteger(Number(payload.baseVersion)) ? Number(payload.baseVersion) : undefined,
            title: nonEmptyString(payload.title) ?? null,
            contentMd,
            authorRef: nonEmptyString(payload.authorRef) ?? 'agent',
            reason: nonEmptyString(payload.reason) ?? null,
            now: Date.now(),
          }),
        })
        return writeSuccess(res, result, {
          id: result.result?.proposal?.id ?? null, status: result.result?.proposal?.status ?? null,
        })
      }
      {
        const proposalMatch = req.method === 'POST'
          ? /^\/api\/document-proposals\/([^/]+)\/(accept|reject)$/.exec(url.pathname) : null
        if (proposalMatch) {
          const payload = await body(req)
          const decision = proposalMatch[2]
          const ctx = writeContext(req, payload, `ui.document.proposal.${decision}`)
          const id = decodeURIComponent(proposalMatch[1])
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => store.getProposal(ctx.subjectId, id),
            mutate: () => (decision === 'accept'
              ? store.acceptProposal({ id, subjectId: ctx.subjectId, actor: 'owner', now: Date.now() })
              : store.rejectProposal({
                id, subjectId: ctx.subjectId, actor: 'owner', now: Date.now(),
                reason: nonEmptyString(payload.reason) ?? null,
              })),
          })
          return writeSuccess(res, result, {
            status: result.result?.proposal?.status ?? null,
            documentId: result.result?.document?.id ?? result.result?.proposal?.documentId ?? null,
            version: result.result?.version ?? null,
          })
        }
      }
      {
        const versionMatch = req.method === 'GET'
          ? /^\/api\/documents\/([^/]+)\/versions(?:\/(\d+))?$/.exec(url.pathname) : null
        if (versionMatch) {
          const subjectId = readSubjectParam(url)
          const documentId = decodeURIComponent(versionMatch[1])
          if (versionMatch[2] !== undefined) {
            const version = store.getVersion(subjectId, documentId, Number(versionMatch[2]))
            if (!version) return json(res, 404, { ok: false, code: 'DOCUMENT_VERSION_NOT_FOUND', error: 'version not found' })
            return json(res, 200, { ok: true, version })
          }
          const versions = store.listVersions(subjectId, documentId)
          if (versions === null) return json(res, 404, { ok: false, code: 'DOCUMENT_NOT_FOUND', error: 'document not found' })
          return json(res, 200, { ok: true, documentId, versions })
        }
        const docMatch = req.method === 'GET' ? /^\/api\/documents\/([^/]+)$/.exec(url.pathname) : null
        if (docMatch) {
          const subjectId = readSubjectParam(url)
          const id = decodeURIComponent(docMatch[1])
          const doc = store.getDocument(subjectId, id)
          if (!doc) return json(res, 404, { ok: false, code: 'DOCUMENT_NOT_FOUND', error: 'document not found' })
          return json(res, 200, {
            ok: true, document: doc, versions: store.listVersions(subjectId, id),
          })
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/documents') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.document.create')
        const contentMd = typeof payload.contentMd === 'string' ? payload.contentMd
          : (typeof payload.content_md === 'string' ? payload.content_md : '')
        if (contentMd.trim().length === 0) throw badRequest('contentMd is required')
        const result = await runWrite(ctx, {
          snapshot: () => null,
          mutate: () => store.createDocument({
            subjectId: ctx.subjectId,
            title: typeof payload.title === 'string' ? payload.title : '',
            contentMd,
            author: 'owner', // owner writes only; import/agent origins come from import/proposals
            status: payload.status === 'draft' ? 'draft' : 'active',
            groupId: nonEmptyString(payload.groupId) ?? null,
            reason: nonEmptyString(payload.reason) ?? null,
            now: Date.now(),
          }),
        })
        return writeSuccess(res, result, {
          id: result.result?.document?.id ?? null,
          version: result.result?.version ?? null,
          document: result.result?.document ?? null,
        })
      }
      {
        const updateMatch = req.method === 'PUT' ? /^\/api\/documents\/([^/]+)$/.exec(url.pathname) : null
        if (updateMatch) {
          const payload = await body(req)
          const ctx = writeContext(req, payload, 'ui.document.update')
          const id = decodeURIComponent(updateMatch[1])
          if (payload.baseVersion === undefined || payload.baseVersion === null) {
            throw badRequest('baseVersion is required')
          }
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => store.getDocument(ctx.subjectId, id),
            mutate: () => store.updateDocument({
              id, subjectId: ctx.subjectId, baseVersion: payload.baseVersion,
              title: payload.title, contentMd: payload.contentMd ?? payload.content_md,
              author: 'owner',
              reason: nonEmptyString(payload.reason) ?? null,
              now: Date.now(),
            }),
          })
          return writeSuccess(res, result, {
            id, version: result.result?.version ?? null,
            document: result.result?.document ?? null,
          })
        }
        const lifecycleMatch = req.method === 'POST'
          ? /^\/api\/documents\/([^/]+)\/(archive|restore)$/.exec(url.pathname) : null
        if (lifecycleMatch) {
          const payload = await body(req)
          const action = lifecycleMatch[2]
          const ctx = writeContext(req, payload, `ui.document.${action}`)
          const id = decodeURIComponent(lifecycleMatch[1])
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => store.getDocument(ctx.subjectId, id),
            mutate: () => (action === 'archive'
              ? store.archiveDocument(id, { subjectId: ctx.subjectId, actor: 'owner', now: Date.now() })
              : store.restoreDocument(id, { subjectId: ctx.subjectId, actor: 'owner', now: Date.now() })),
          })
          return writeSuccess(res, result, {
            id, changed: result.result?.changed === true,
            document: result.result?.document ?? null,
          })
        }
        const deleteMatch = req.method === 'DELETE' ? /^\/api\/documents\/([^/]+)$/.exec(url.pathname) : null
        if (deleteMatch) {
          const payload = await body(req)
          if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
          const id = decodeURIComponent(deleteMatch[1])
          const ctx = processDeleteContext(payload)
          try {
            const result = await withUiLease('ui.document.delete', async (lease) => store.deleteDocument(id, {
              subjectId: ctx.subjectId, actor: 'owner',
              authorization: ctx.authorization, ledger: ctx.ledger, lease, now: Date.now(),
            }))
            if (!result.ok) {
              return json(res, 404, { ok: false, code: 'DOCUMENT_NOT_FOUND', error: 'document not found' })
            }
            return json(res, 200, { ok: true, ...result })
          } catch (error) { return processPrivacyFailure(res, error) }
        }
      }

      /* ---- FR-48 / FR-54 (v1.0 batch 4): graph (confirmed only) + owner-triggered extraction ---- */
      if (req.method === 'GET' && url.pathname === '/api/graph') {
        const subjectId = readSubjectParam(url)
        let entities = []
        let relations = []
        let candidates = []
        let pending = null
        try {
          entities = store.listGraphEntities(subjectId, { limit: 200 })
          relations = store.listGraphRelations(subjectId, { limit: 200 })
          candidates = store.listGraphCandidates(subjectId, { status: 'proposed', limit: 100 })
          pending = store.pendingGraphCandidateCount(subjectId)
        } catch { /* partial schema: empty lists */ }
        return json(res, 200, {
          ok: true, subject: subjectId, entities, relations, candidates, pending,
          settings: graphSettingsView(),
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/graph/candidates/accept') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const id = nonEmptyString(payload.id) ?? nonEmptyString(payload.candidateId)
        if (!id) throw badRequest('id is required')
        try {
          const result = await withUiLease('ui.graph.candidate.accept', async () => store.acceptGraphCandidate({
            subjectId, candidateId: id, actor: 'owner', now: Date.now(),
          }))
          return json(res, 200, { ok: true, ...result })
        } catch (error) {
          if (typeof error?.code === 'string' && error.code.startsWith('GRAPH_')) {
            return json(res, error.code === 'GRAPH_OWNER_REQUIRED' ? 403 : (error.code === 'GRAPH_EVIDENCE_REQUIRED' ? 409 : 400), {
              ok: false, code: error.code, error: error.message, details: error.details ?? null,
            })
          }
          throw error
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/graph/candidates/reject') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const id = nonEmptyString(payload.id) ?? nonEmptyString(payload.candidateId)
        if (!id) throw badRequest('id is required')
        try {
          const result = await withUiLease('ui.graph.candidate.reject', async () => store.rejectGraphCandidate({
            subjectId, candidateId: id, actor: 'owner',
            reason: nonEmptyString(payload.reason) ?? null, now: Date.now(),
          }))
          return json(res, 200, { ok: true, ...result })
        } catch (error) {
          if (typeof error?.code === 'string' && error.code.startsWith('GRAPH_')) {
            return json(res, error.code === 'GRAPH_OWNER_REQUIRED' ? 403 : 400, {
              ok: false, code: error.code, error: error.message, details: error.details ?? null,
            })
          }
          throw error
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/graph/entities/merge') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const sourceEntityId = nonEmptyString(payload.sourceEntityId)
        const targetEntityId = nonEmptyString(payload.targetEntityId)
        if (!sourceEntityId || !targetEntityId) throw badRequest('sourceEntityId and targetEntityId are required')
        try {
          const result = await withUiLease('ui.graph.entity.merge', async () => store.mergeEntities({
            subjectId, sourceEntityId, targetEntityId, actor: 'owner', now: Date.now(),
          }))
          return json(res, 200, { ok: true, ...result })
        } catch (error) {
          if (typeof error?.code === 'string' && error.code.startsWith('GRAPH_')) {
            return json(res, error.code === 'GRAPH_OWNER_REQUIRED' ? 403 : 409, {
              ok: false, code: error.code, error: error.message, details: error.details ?? null,
            })
          }
          throw error
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/graph/extract') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const now = Number.isFinite(Number(payload.now)) ? Number(payload.now) : Date.now()
        // Same gate chain as the background tick: switch -> disclosure ->
        // EgressGate -> budget phase graph_extract -> lease.commit. Run inside
        // the UI writer lease; nothing bypasses the gates on this path.
        const result = await withUiLease('ui.graph.extract', async (lease) => runGraphExtraction({
          store, root: sleepStateRoot, env: process.env, subjectId, model,
          egressCoverage, budget: new ModelBudget({ root: sleepStateRoot ?? undefined, env: process.env }),
          lease, trigger: 'owner', now,
          runKey: nonEmptyString(payload.runKey) ?? null,
          provider: graphProvider, modelId: graphModelId,
        }))
        return json(res, 200, { ok: result?.ok !== false, ...(result ?? {}) })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/graph-extraction') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const now = Date.now()
        const before = readGraphExtractionDisclosure(store, subjectId, {
          root: sleepStateRoot, provider: graphProvider, model: graphModelId,
        })
        if (payload.acknowledgeNotice === true && !before.seen) {
          markGraphExtractionDisclosureSeen(store, subjectId, {
            root: sleepStateRoot, provider: graphProvider, model: graphModelId, now, actor: 'owner',
          })
        }
        if (payload.enabled === true) {
          const after = readGraphExtractionDisclosure(store, subjectId, {
            root: sleepStateRoot, provider: graphProvider, model: graphModelId,
          })
          if (!after.seen) {
            return json(res, 409, {
              ok: false, code: 'GRAPH_EXTRACTION_NOTICE_REQUIRED',
              error: 'graph extraction needs the one-time disclosure for the current provider/model first',
              notice: graphExtractionDisclosureText({
                provider: graphProvider, model: graphModelId,
                maxPerDay: GRAPH_EXTRACTION_LIMITS.maxCandidatesPerRun,
              }),
              hint: '读披露并带 acknowledgeNotice:true 重试；本次未开启。',
            })
          }
          writeGraphExtractionState(sleepStateRoot, { enabled: true }, { now })
        } else if (payload.enabled === false) {
          writeGraphExtractionState(sleepStateRoot, { enabled: false }, { now })
        }
        return json(res, 200, { ok: true, settings: graphSettingsView() })
      }

      json(res, 404, { error: 'not found' })
    } catch (error) {
      sendError(res, error)
    }
  })
  // Expose the resolved capability token to the CLI entry / tests only; it is
  // never returned by an HTTP endpoint other than the embedded maintenance page.
  Object.defineProperty(server, 'lifeUiToken', { value: capability.token, enumerable: false })
  Object.defineProperty(server, 'lifeUiTokenSource', { value: capability.source, enumerable: false })
  Object.defineProperty(server, 'lifeUiGovernancePath', { value: attachedGovernance.dbPath ?? governancePath, enumerable: false })
  Object.defineProperty(server, 'lifeUiGovernanceStartup', { value: governanceStartup, enumerable: false })
  if (ownsGovernance) {
    server.once('close', () => { try { attachedGovernance.close() } catch {} })
  }
  server.once('close', () => { dropServerLeaseInstance() })
  return server
}

function parseCliArgs(argv) {
  return Object.fromEntries(argv.reduce((acc, arg, i, all) => {
    if (arg.startsWith('--')) acc.push([arg.slice(2), all[i + 1]])
    return acc
  }, []))
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2))
  const dbPath = args.db ?? join(homedir(), '.dsh', 'life', 'life.db')
  const backupDir = args['backup-dir'] ?? join(homedir(), '.dsh', 'life', 'backups')
  const port = Number(args.port ?? 3210)
  let store
  try {
    store = openGuardedLifeStore(dbPath, { unit: 'life-ui' })
  } catch (error) {
    console.error(`life-ui startup refused: ${error?.message ?? error}`)
    process.exit(1)
  }
  // Token precedence: --token, then LIFE_UI_TOKEN, then a random per-process token.
  // A token shorter than 16 characters makes createLifeUiServer throw (fail-closed).
  const server = createLifeUiServer({
    store,
    dbPath,
    backupDir,
    token: args.token ?? null,
    governanceDbPath: args['governance-db'] ?? process.env.LIFE_GOVERNANCE_DB ?? null,
  })
  server.listen(port, '127.0.0.1', () => {
    const source = server.lifeUiTokenSource
    console.log(`life-ui http://127.0.0.1:${port}`)
    console.log(`governance ledger: ${server.lifeUiGovernancePath} (legacy owner_authorizations fallback disabled)`)
    if (source === 'generated') {
      console.log(`capability token (generated for this process; API calls need it): ${server.lifeUiToken}`)
      console.log('set LIFE_UI_TOKEN (>=16 chars) or pass --token <token> to pin it across restarts; the page at / embeds the token automatically')
    } else {
      console.log(`capability token source: ${source} (>=16 chars); the page at / embeds the token automatically`)
    }
  })
}
