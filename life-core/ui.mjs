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
import { localDay } from './diary-policy.mjs'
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
import { listEntries, entryChange, promoteCandidateToEntry, pinMemoryEntry } from './memory-entries.mjs'
import { classifyCandidate, normalizeCandidateAutoReviewLevel } from './candidate-auto-review.mjs'
import { normalizeRecallCooldownHours } from './recall-governance.mjs'
import { parseSessionMemoryMode } from './session-modes.mjs'
import { normalizeRecallQualitySettings, resolveRecallQualitySettings } from './recall-quality-gate.mjs'
import { resolveEmotionMemoryBoost } from './emotion-memory.mjs'
import { recentQqbotC2cSpeaker } from './qqbot-prefs.mjs'
import { computeObservability, readUiSettings, writeUiSettings, publicSettings, resolveUiLocale } from './observability.mjs'
import { displayBandForPerson, resolveRelationDisplaySettings } from './people-rules.mjs'
import { listInteractionStates } from './interaction-state.mjs'
import { t as translate, LOCALES, MESSAGES } from './i18n.mjs'
import { normalizeIdentityInput, buildIdentitySummary, isSafeAvatarName } from './identity-summary.mjs'
import { describeIdentityAppearance } from './identity-vision.mjs'
import { IDENTITY_IMAGE_MAX_BYTES } from './identity-image.mjs'
import { listInitiatives, createInitiative, decideInitiative, generateInitiatives } from './initiative.mjs'
import { listPeople, upsertPerson, setPersonOwner, deletePerson } from './people.mjs'
import { listRelationshipEvents, recordRelationshipEvent } from './relationship-events.mjs'
import { buildSelfRelations } from './self-relations.mjs'
import { moodPanelView } from './mood.mjs'
import { reconcileMemories } from './memory-reconcile.mjs'
import { latestReconcileReportView } from './reconcile-report.mjs'
import { buildRecallQualityReport } from './recall-quality-report.mjs'
import { listIdentityProposals, createIdentityProposal, decideIdentityProposal } from './identity-proposal.mjs'
import {
  resolveBackgroundModel, validateBackgroundModelSelection,
  normalizeBackgroundModelConfig, publicBackgroundModel,
} from './background-model.mjs'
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
  listRelationshipCards, rebuildRelationshipSummary, clearRelationshipReview, resolveRelationshipHandle, upsertRelationship, initialRelationshipSummary,
} from './relationship-service.mjs'
import {
  writeProcessSwitches, readProcessesNoticeSeen, markProcessesNoticeSeen, readProcessSwitches, processEnabled, PROCESS_NAMES,
} from './process-runner.mjs'
import { assembleWorkspace, CONFLICT_CHOICES, CONFLICT_PROVENANCE } from './process-workspace.mjs'
import { resolveWorkspaceEnabled, resolveHintsEnabled } from './life-switches.mjs'
import {
  CONTEXT_VERSION, SCORING_CONTEXT_V1, TIME_BANDS, TIME_BAND_LABELS, STATE_LABELS,
  readAutotagNoticeSeen, markAutotagNoticeSeen, writeAutotagState, resolveContextEnabled,
} from './context.mjs'
import { GUARD_POLICIES } from './recall-guard.mjs'
import { HABIT_OUTCOMES, applyHabitOutcome, habitRowSummary, parseHabitSidecar } from './habit-strength.mjs'
import { readHabitSwitch } from './habit-switch.mjs'
import { deleteHabitRowsWithTombstone } from './habit-noise.mjs'
import { DocumentError, resolveDocsEnabled } from './documents.mjs'
import {
  resolveGraphExtractionEnabled, readGraphExtractionDisclosure, markGraphExtractionDisclosureSeen,
  runGraphExtraction, graphExtractionDisclosureText, GRAPH_EXTRACTION_LIMITS, GRAPH_EXTRACTION_DATA_SCOPE,
  writeGraphExtractionState,
} from './graph-extraction.mjs'
import {
  runProcessModelProbe, processModelTarget, processModelPair, PROCESS_MODEL_NOTICE_VERSION,
} from './process-model.mjs'
import { processModelFingerprint } from './life-switches.mjs'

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
  // FR-46 / C-20: management groups.
  CONTEXT_INVALID: 400,
  GROUP_NOT_FOUND: 404,
  GROUP_LIMIT: 409,
  GROUP_OWNER_NOT_FOUND: 404,
  GROUP_DELETE_LEDGER_REQUIRED: 409,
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
const AUTHORIZATION_HINT_KEYS = Object.freeze({
  delete: 'ui.816',
  restore: 'ui.817',
})

function deleteAuthorizationHint(code, locale = 'zh') {
  if (code === 'DELETE_AUTHORIZATION_NOT_FOUND' || code === 'DELETE_AUTHORIZATION_INVALID') {
    return translate(locale, 'ui.818') + translate(locale, AUTHORIZATION_HINT_KEYS.delete)
  }
  if (code === 'DELETE_AUTHORIZATION_REVOKED' || code === 'DELETE_AUTHORIZATION_EXPIRED') {
    return translate(locale, 'ui.819') + translate(locale, AUTHORIZATION_HINT_KEYS.delete)
  }
  if (code === 'DELETE_AUTHORIZATION_SESSION_MISMATCH' || code === 'DELETE_AUTHORIZATION_EPOCH_MISMATCH'
    || code === 'DELETE_AUTHORIZATION_TARGETS_MISMATCH' || code === 'DELETE_AUTHORIZATION_IDEMPOTENCY_MISMATCH') {
    return translate(locale, 'ui.820')
  }
  return translate(locale, AUTHORIZATION_HINT_KEYS.delete)
}

function restoreAuthorizationHint(code, locale = 'zh') {
  if (code === 'RESTORE_ANCHOR_UNTRUSTED') {
    return translate(locale, 'ui.821')
  }
  if (typeof code === 'string' && code.includes('AUTHORIZATION')) return translate(locale, AUTHORIZATION_HINT_KEYS.restore)
  if (code === 'RESTORE_TARGET_EXISTS') return translate(locale, 'ui.822')
  if (code === 'HWM_MISSING') return translate(locale, 'ui.823')
  if (typeof code === 'string' && (code.includes('HWM') || code.includes('ANCHOR'))) {
    return translate(locale, 'ui.824')
  }
  if (typeof code === 'string' && (code.includes('INTEGRITY') || code.includes('MANIFEST'))) {
    return translate(locale, 'ui.825')
  }
  return translate(locale, 'ui.826')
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

const sendError = (res, error, locale = 'zh') => {
  if (error instanceof DocumentError) {
    const status = DOCUMENT_HTTP_STATUS[error.code] ?? 409
    return json(res, status, {
      ok: false, error: error.message, code: error.code, details: error.details ?? null,
      ...(status === 409 && error.code === 'DOCUMENT_VERSION_CONFLICT'
        ? { hint: translate(locale, 'ui.827') }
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
      hint: translate(locale, 'ui.828'),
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
    error: translate(locale, 'ui.829'),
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

function identityViewOf(contract) {
  if (!contract) return null
  return {
    contractId: contract.contract_id,
    version: contract.version,
    status: contract.status,
    hash: contract.contract_hash,
    approvedBy: contract.approved_by ?? null,
    createdAt: contract.created_at ?? null,
    voiceAndName: contract.voice_and_name ?? {},
    constitutionCore: contract.constitution_core ?? [],
    mustKeep: contract.must_keep ?? [],
    mayChange: contract.may_change ?? [],
    changePolicy: contract.change_policy ?? {},
    summary: buildIdentitySummary(contract).text,
  }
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
      diff: request.diff,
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
const CLIENT_I18N_KEYS = Object.freeze(["ui.1105", "ui.1106", "ui.1107", "ui.1108", "ui.1109", "ui.1110", "ui.1113", "ui.1117", "ui.1118", "ui.1120", "ui.1121", "ui.1122", "ui.1123", "ui.1124", "ui.1125", "ui.1136", "ui.1137", "ui.1138", "ui.1139", "ui.1140", "ui.1141", "ui.1142", "ui.1143", "ui.1144", "ui.1145", "ui.305", "ui.306", "ui.307", "ui.308", "ui.309", "ui.310", "ui.311", "ui.312", "ui.313", "ui.314", "ui.315", "ui.316", "ui.317", "ui.318", "ui.319", "ui.320", "ui.321", "ui.322", "ui.323", "ui.324", "ui.325", "ui.326", "ui.327", "ui.328", "ui.329", "ui.330", "ui.331", "ui.332", "ui.333", "ui.334", "ui.335", "ui.336", "ui.337", "ui.338", "ui.339", "ui.340", "ui.341", "ui.342", "ui.343", "ui.344", "ui.345", "ui.346", "ui.347", "ui.348", "ui.349", "ui.350", "ui.351", "ui.352", "ui.353", "ui.354", "ui.355", "ui.356", "ui.357", "ui.358", "ui.359", "ui.360", "ui.361", "ui.362", "ui.363", "ui.364", "ui.365", "ui.366", "ui.367", "ui.368", "ui.369", "ui.370", "ui.371", "ui.372", "ui.373", "ui.374", "ui.375", "ui.376", "ui.377", "ui.378", "ui.379", "ui.380", "ui.381", "ui.382", "ui.383", "ui.384", "ui.385", "ui.386", "ui.387", "ui.388", "ui.389", "ui.390", "ui.391", "ui.392", "ui.393", "ui.394", "ui.395", "ui.396", "ui.397", "ui.398", "ui.399", "ui.400", "ui.401", "ui.402", "ui.403", "ui.404", "ui.405", "ui.406", "ui.407", "ui.408", "ui.409", "ui.410", "ui.411", "ui.412", "ui.413", "ui.414", "ui.415", "ui.416", "ui.417", "ui.418", "ui.419", "ui.420", "ui.421", "ui.422", "ui.423", "ui.424", "ui.425", "ui.426", "ui.427", "ui.428", "ui.429", "ui.430", "ui.431", "ui.432", "ui.433", "ui.434", "ui.435", "ui.436", "ui.437", "ui.438", "ui.439", "ui.440", "ui.441", "ui.442", "ui.443", "ui.444", "ui.445", "ui.446", "ui.447", "ui.448", "ui.449", "ui.450", "ui.451", "ui.452", "ui.453", "ui.454", "ui.455", "ui.456", "ui.457", "ui.458", "ui.459", "ui.460", "ui.461", "ui.462", "ui.464", "ui.465", "ui.466", "ui.467", "ui.468", "ui.469", "ui.470", "ui.471", "ui.472", "ui.473", "ui.474", "ui.475", "ui.476", "ui.477", "ui.478", "ui.479", "ui.480", "ui.481", "ui.482", "ui.483", "ui.484", "ui.485", "ui.486", "ui.487", "ui.488", "ui.489", "ui.490", "ui.491", "ui.492", "ui.493", "ui.494", "ui.495", "ui.496", "ui.497", "ui.498", "ui.499", "ui.500", "ui.501", "ui.502", "ui.503", "ui.504", "ui.505", "ui.506", "ui.507", "ui.508", "ui.509", "ui.510", "ui.511", "ui.512", "ui.513", "ui.514", "ui.515", "ui.516", "ui.517", "ui.518", "ui.519", "ui.520", "ui.521", "ui.522", "ui.523", "ui.524", "ui.525", "ui.526", "ui.527", "ui.528", "ui.529", "ui.530", "ui.531", "ui.532", "ui.533", "ui.534", "ui.535", "ui.536", "ui.537", "ui.538", "ui.539", "ui.540", "ui.541", "ui.542", "ui.543", "ui.544", "ui.545", "ui.546", "ui.547", "ui.548", "ui.549", "ui.550", "ui.551", "ui.552", "ui.553", "ui.554", "ui.555", "ui.556", "ui.557", "ui.558", "ui.559", "ui.560", "ui.561", "ui.562", "ui.563", "ui.564", "ui.565", "ui.566", "ui.567", "ui.568", "ui.569", "ui.570", "ui.571", "ui.572", "ui.573", "ui.574", "ui.575", "ui.576", "ui.577", "ui.578", "ui.579", "ui.580", "ui.581", "ui.582", "ui.583", "ui.584", "ui.585", "ui.586", "ui.587", "ui.588", "ui.589", "ui.590", "ui.591", "ui.592", "ui.593", "ui.594", "ui.595", "ui.596", "ui.597", "ui.598", "ui.599", "ui.600", "ui.601", "ui.602", "ui.603", "ui.604", "ui.605", "ui.606", "ui.607", "ui.608", "ui.609", "ui.610", "ui.611", "ui.612", "ui.613", "ui.614", "ui.615", "ui.616", "ui.617", "ui.618", "ui.619", "ui.620", "ui.621", "ui.622", "ui.623", "ui.624", "ui.625", "ui.626", "ui.627", "ui.628", "ui.629", "ui.630", "ui.631", "ui.632", "ui.633", "ui.634", "ui.635", "ui.636", "ui.637", "ui.638", "ui.639", "ui.640", "ui.641", "ui.642", "ui.643", "ui.644", "ui.645", "ui.646", "ui.647", "ui.648", "ui.649", "ui.650", "ui.651", "ui.652", "ui.653", "ui.654", "ui.655", "ui.656", "ui.657", "ui.658", "ui.659", "ui.660", "ui.661", "ui.662", "ui.663", "ui.664", "ui.665", "ui.666", "ui.667", "ui.668", "ui.669", "ui.670", "ui.671", "ui.672", "ui.673", "ui.674", "ui.675", "ui.676", "ui.677", "ui.678", "ui.679", "ui.680", "ui.681", "ui.682", "ui.683", "ui.684", "ui.685", "ui.686", "ui.687", "ui.688", "ui.689", "ui.690", "ui.691", "ui.692", "ui.693", "ui.694", "ui.695", "ui.696", "ui.697", "ui.698", "ui.699", "ui.700", "ui.701", "ui.702", "ui.703", "ui.704", "ui.705", "ui.706", "ui.707", "ui.708", "ui.709", "ui.710", "ui.711", "ui.712", "ui.713", "ui.714", "ui.715", "ui.716", "ui.717", "ui.718", "ui.719", "ui.720", "ui.721", "ui.722", "ui.723", "ui.724", "ui.725", "ui.726", "ui.727", "ui.728", "ui.729", "ui.730", "ui.731", "ui.732", "ui.733", "ui.734", "ui.735", "ui.736", "ui.737", "ui.738", "ui.739", "ui.740", "ui.741", "ui.742", "ui.743", "ui.744", "ui.745", "ui.746", "ui.747", "ui.748", "ui.749", "ui.750", "ui.751", "ui.752", "ui.753", "ui.754", "ui.755", "ui.756", "ui.757", "ui.758", "ui.759", "ui.760", "ui.761", "ui.762", "ui.763", "ui.764", "ui.765", "ui.766", "ui.767", "ui.768", "ui.769", "ui.770", "ui.771", "ui.772", "ui.773", "ui.774", "ui.775", "ui.776", "ui.777", "ui.778", "ui.779", "ui.780", "ui.781", "ui.782", "ui.783", "ui.784", "ui.785", "ui.786", "ui.787", "ui.788", "ui.789", "ui.790", "ui.791", "ui.792", "ui.793", "ui.794", "ui.795", "ui.796", "ui.797", "ui.798", "ui.799", "ui.800", "ui.801", "ui.802", "ui.803", "ui.804", "ui.805", "ui.806", "ui.807", "ui.808", "ui.809", "ui.810", "ui.811", "ui.812", "ui.813", "ui.814", "ui.815", "ui.902", "ui.903", "ui.904", "ui.905", "ui.908", "ui.909", "ui.910", "ui.914", "ui.919", "ui.924", "ui.925", "ui.926", "ui.927", "ui.929", "ui.937", "ui.938", "ui.939", "ui.940", "ui.941", "ui.942", "ui.943", "ui.946", "ui.947", "punct.listSep", "punct.semicolon", "punct.colon", "punct.parenOpen", "punct.parenClose", "punct.comma", "groups.deleteTargetsUncovered", "ui.949", "ui.952", "ui.953", "ui.954", "ui.955", "ui.956", "ui.958", "ui.959", "ui.960", "ui.961", "ui.963", "ui.1051", "ui.1052", "ui.1055", "ui.1056", "ui.1057", "ui.1058", "ui.1059", "ui.1060", "ui.1061", "ui.1062", "ui.982", "ui.1013", "ui.978", "ui.979", "ui.980", "ui.981", "ui.982", "ui.983", "ui.987", "ui.988", "ui.992", "ui.993", "ui.994", "ui.995", "ui.996", "ui.997", "ui.1006", "ui.1007", "ui.1009", "ui.1010", "ui.1011", "ui.1013", "ui.1016", "ui.1017", "ui.1018", "ui.1019", "ui.1020", "ui.1021", "ui.1022", "ui.1023", "ui.1024", "ui.1026", "ui.1034", "ui.1041", "ui.1042", "ui.1043", "ui.1075", "ui.1076", "ui.1077", "ui.1078", "ui.1079", "ui.1080", "ui.1090", "ui.1091", "ui.1092", "ui.1093", "ui.1094", "ui.1096", "ui.1098", "ui.1103", "ui.1104", "ui.1126", "ui.1127", "ui.1130", "ui.1147", "ui.1148", "ui.1149", "ui.1150", "ui.1151", "ui.1152", "ui.1153", "ui.1154", "ui.1155", "ui.1156", "ui.1157", "ui.1159", "ui.1162", "ui.1163", "ui.1170", "ui.1171", "ui.1172", "ui.1173", "ui.1175", "ui.1176", "ui.1177", "ui.1178", "ui.1179", "ui.1180", "ui.1181", "ui.1182", "ui.1183", "ui.1184", "ui.1185", "ui.1186", "ui.1187", "ui.1188", "ui.1190", "ui.1192", "ui.1193", "ui.1194", "ui.1195", "ui.1197", "ui.1198", "ui.1199", "ui.1202", "ui.1203", "ui.1204", "ui.1205", "ui.1206", "ui.1207", "ui.1208", "ui.1209", "ui.1210", "ui.1211", "ui.1212", "ui.1213", "ui.1214", "ui.1215", "ui.1216", "ui.1217", "ui.1218", "ui.1219", "ui.1220", "ui.1242", "ui.1243", "ui.1244", "ui.1245", "ui.1246", "ui.1247", "ui.1248", "ui.1249", "ui.1250", "ui.1086", "ui.1087", "ui.1253", "ui.1254", "ui.1255", "ui.1256", "ui.1257", "ui.1258", "ui.1259", "ui.1260", "ui.1264", "ui.1265", "ui.1266", "ui.1267", "ui.1268", "ui.1269", "ui.1270", "ui.1271", "ui.1272", "ui.1273", "ui.1274", "ui.1275"])
const SUBJECT_EXPRESSION_NOTE_KEY = 'ui.830'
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
 * v2.63.0：从 capture 的事件日志里找最近一次 QQ 发送者（capture/speaker-detected），
 * 给 3210 主用户表单的「从最近私聊认领 openid」按钮用。只读、坏行跳过、失败返回 null。
 * 群聊消息的 source 是 message-tag，跳过它（只认私聊 / turn-meta 那类）。
 */
function readRecentSpeakerFromEvents(logPath) {
  try {
    if (typeof logPath !== 'string' || !logPath || !existsSync(logPath)) return null
    const text = readFileSync(logPath, 'utf8')
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim()
      if (!line) continue
      let entry = null
      try { entry = JSON.parse(line) } catch { continue }
      if (!entry || entry.kind !== 'capture/speaker-detected') continue
      if (entry.source === 'message-tag') continue
      const externalId = typeof entry.externalId === 'string' ? entry.externalId.trim() : ''
      if (!externalId) continue
      return {
        externalId,
        displayName: typeof entry.displayName === 'string' ? entry.displayName.trim() : '',
        at: Number(entry.ts) || null,
        source: typeof entry.source === 'string' ? entry.source : '',
      }
    }
    return null
  } catch { return null }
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
        translate(resolveUiLocale({ root: sleepStateRoot }), 'ui.831'))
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
  // FR-56: the plugin config main chain for `follow-main`. Only an actually
  // injected `model` (the plugin adapter / wiring / tests) counts as truth
  // here; without it resolveBackgroundModel reads LIFE_PLUGIN_PROVIDER /
  // LIFE_PLUGIN_MODEL and `<state root>/plugin-main.json` (written by capture
  // from its effective config). Nothing hard-coded is ever reported as
  // resolved: unknown stays `resolved: null` and the page shows a placeholder.
  const backgroundMainConfig = {
    ...(model && typeof model === 'object' && typeof model.provider === 'string' && model.provider.trim() !== ''
      ? { provider: model.provider.trim() } : {}),
    ...(model && typeof model === 'object' && typeof model.model === 'string' && model.model.trim() !== ''
      ? { model: model.model.trim() } : {}),
  }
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
        translate(resolveUiLocale({ root: sleepStateRoot }), 'ui.799'))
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
        hint: deleteAuthorizationHint(error.code, resolveUiLocale({ root: sleepStateRoot })), details: error.details ?? null,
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
    // FR-46: `group` narrows this list to the group's live episode members.
    // Display only — recall never reads groups (NFR-22).
    const group = (url.searchParams.get('group') ?? '').trim()
    // v2.14.0 记忆卫生：默认不显示 role=tool 的 episode（显示工具输出 = ?tools=1）。
    const showTools = url.searchParams.get('tools') === '1'
    const hideRole = (row) => showTools || String(row?.role ?? '') !== 'tool'
    let memberIds = null
    if (group) {
      memberIds = new Set()
      try {
        for (const member of store.listGroupMembers?.(group, subject, { ownerKind: 'episode' }) ?? []) {
          if (member.live) memberIds.add(member.owner_id)
        }
      } catch { memberIds = new Set() }
    }
    const conflictInfo = readConflictInfo(subject)
    const quarantined = quarantinedDiaryIds(subject)
    const quarantine = { event: LEGACY_QUARANTINE_EVENT, diaryIds: [...quarantined].sort(), count: quarantined.size }
    const uncertainty = { source: 'consolidation_conflicts', available: conflictInfo.available }
    const scoped = group ? { group } : {}
    if (q) {
      const hits = store.searchEpisodes(q, memberIds ? 200 : limit)
        .filter((row) => (!memberIds || memberIds.has(row.id)) && hideRole(row))
        .slice(0, limit)
      const items = withEpisodeGroups(enrichEpisodes(hits, conflictInfo), subject)
      return { subject, query: q, total: null, limit, offset, ...scoped, items, quarantine, uncertainty }
    }
    if (memberIds) {
      const all = store.listEpisodesPage(subject, { limit: 100000, offset: 0 })
      const kept = all.items.filter((row) => memberIds.has(row.id) && hideRole(row))
      const items = withEpisodeGroups(enrichEpisodes(kept.slice(offset, offset + limit), conflictInfo), subject)
      return { subject, total: kept.length, limit, offset, ...scoped, items, quarantine, uncertainty }
    }
    const page = store.listEpisodesPage(subject, { limit, offset, excludeRoles: showTools ? [] : ['tool'] })
    return {
      subject, total: page.total, limit, offset, ...scoped,
      items: withEpisodeGroups(enrichEpisodes(page.items, conflictInfo), subject), quarantine, uncertainty,
    }
  }

  /** FR-46: group-name badges for listed episodes (display only; never recall). */
  const withEpisodeGroups = (items, subject) => {
    let groupsByOwner = new Map()
    try {
      groupsByOwner = store.listEntryGroups?.(subject, (items || []).map((item) => item.id), 'episode') ?? new Map()
    } catch { groupsByOwner = new Map() }
    return (items || []).map((item) => ({ ...item, groups: groupsByOwner.get(String(item.id)) ?? [] }))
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
        // v2.17.0: a diary written long after its day is a backfill; the UI
        // marks it (created day != diary day).
        const backfilled = Boolean(row.day) && Number(row.created_at) > 0 && localDay(row.created_at) !== row.day
        allItems.push({ type: 'diary', id: row.id, day: row.day ?? null, createdAt: row.created_at, text: row.text, backfilled })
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
      note: translate(resolveUiLocale({ root: sleepStateRoot }), SUBJECT_EXPRESSION_NOTE_KEY),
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
  // v2.55.0: inline SVG tab icons (CSP allows inline only; no external assets).
  const UI_TAB_ICON_PATHS = {
    overview: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    memories: '<path d="M5 4h10a4 4 0 0 1 4 4v12H9a4 4 0 0 1-4-4z"/><path d="M5 16a4 4 0 0 1 4-4h10"/>',
    timeline: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
    governance: '<path d="M12 3l7 3v6c0 4.4-2.8 7.3-7 9-4.2-1.7-7-4.6-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
    maintenance: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M3 7l2-4h14l2 4"/><path d="M10 12h4"/>',
    it: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>',
    docs: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 13h6M9 17h6"/>',
    graph: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.2 11l7.6-3.8M8.2 13l7.6 3.8"/>',
  }
  const tabIcon = (name = '') => `<svg class="tab-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${UI_TAB_ICON_PATHS[name] || ''}</svg>`
  // v1.0 batch 3 (FR-47; C-23): the 3210「资料」tab exists only when
  // LIFE_DOCS_ENABLED is on (code default 0; the v1.0 deployment sets 1).
  // Documents are a "look" material: there is NO document recall switch.
  const docsUiEnabled = resolveDocsEnabled(process.env)
  const docsTabMarkup = (locale = 'zh') => docsUiEnabled
    ? `      <button class="tab" type="button" role="tab" id="tab-docs" data-tab="docs" aria-controls="panel-docs" aria-selected="false" tabindex="-1" onclick="showTab('docs')">${tabIcon('docs')}${translate(locale, 'tab.docs')}</button>\n`
    : ''
  const docsPanelMarkup = (locale = 'zh') => docsUiEnabled ? `
  <section class="tab-panel" id="panel-docs" data-panel="docs" role="tabpanel" aria-labelledby="tab-docs" hidden>
    <p class="lead">${translate(locale, 'ui.000')}<b>${translate(locale, 'ui.001')}</b>${translate(locale, 'ui.002')}</p>
    <div class="card" id="card-docs">
      <div class="card-head"><h2>${translate(locale, 'ui.003')}</h2><button class="btn btn-sm" type="button" onclick="loadDocs()">${translate(locale, 'ui.004')}</button></div>
      <div class="field-row">
        <label class="field-label" for="docSearchInput">${translate(locale, 'ui.005')}</label>
        <input id="docSearchInput" type="text" placeholder="${translate(locale, 'ui.040')}" aria-label="${translate(locale, 'ui.041')}">
        <button class="btn" type="button" onclick="searchDocs()">${translate(locale, 'ui.006')}</button>
        <button class="btn btn-sm" type="button" onclick="clearDocSearch()">${translate(locale, 'ui.007')}</button>
      </div>
      <div id="docSearchResults" class="viz-cards"></div>
      <div id="docList" class="viz-cards"></div>
      <div id="docEmpty" class="hint"></div>
    </div>
    <div class="card" id="card-doc-editor">
      <input type="hidden" id="docEditId" value="">
      <input type="hidden" id="docBaseVersion" value="">
      <div class="card-head"><h2 id="docEditorTitle">${translate(locale, 'ui.008')}</h2><button class="btn btn-sm" type="button" onclick="resetDocEditor()">${translate(locale, 'ui.009')}</button></div>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="docTitle">${translate(locale, 'ui.010')}</label><input id="docTitle" maxlength="120" placeholder="${translate(locale, 'ui.042')}"></div>
        <div class="field span-2"><label class="field-label" for="docContent">${translate(locale, 'ui.011')}</label><textarea id="docContent" rows="10" placeholder="${translate(locale, 'ui.043')}"></textarea></div>
      </div>
      <div class="btn-row"><button class="btn btn-primary" type="button" onclick="saveDoc()">${translate(locale, 'ui.012')}</button></div>
      <p class="hint">${translate(locale, 'ui.013')}</p>
      <div id="docVersions" class="hint"></div>
    </div>
    <div class="card" id="card-doc-proposals">
      <div class="card-head"><h2>${translate(locale, 'ui.014')}</h2><button class="btn btn-sm" type="button" onclick="loadDocProposals()">${translate(locale, 'ui.015')}</button></div>
      <p class="hint">${translate(locale, 'ui.016')}</p>
      <div id="docProposalList" class="viz-cards"></div>
      <div id="docProposalEmpty" class="hint"></div>
    </div>
    <details class="fold" id="card-doc-delete">
      <summary>${translate(locale, 'ui.017')}</summary>
      <p class="hint">${translate(locale, 'ui.018')}</p>
      <div class="form-grid">
        <div class="field"><label class="field-label" for="docAuth">${translate(locale, 'ui.019')}</label><input id="docAuth" placeholder="${translate(locale, 'ui.044')}"></div>
        <div class="field"><label class="field-label" for="docSession">${translate(locale, 'ui.020')}</label><input id="docSession" placeholder="${translate(locale, 'ui.045')}"></div>
        <div class="field"><label class="field-label" for="docEpoch">${translate(locale, 'ui.021')}</label><input id="docEpoch" placeholder="${translate(locale, 'ui.046')}"></div>
        <div class="field span-2"><label class="field-label" for="docTargets">${translate(locale, 'ui.022')}</label><input id="docTargets" placeholder="${translate(locale, 'ui.047')}"></div>
      </div>
      <p class="hint">${translate(locale, 'ui.023')}</p>
    </details>
  </section>
` : ''

  // v1.0 batch 4 (FR-48; C-24): the 8th tab「关联」— confirmed entities,
  // evidence chains, and owner confirm/reject/merge for pending candidates.
  // Confirmed-only display: proposed candidates appear only in the pending
  // list; nothing here is read by recall.
  const graphTabMarkup = (locale = 'zh') => `      <button class="tab" type="button" role="tab" id="tab-graph" data-tab="graph" aria-controls="panel-graph" aria-selected="false" tabindex="-1" onclick="showTab('graph')">${tabIcon('graph')}${translate(locale, 'tab.graph')}</button>\n`
  const graphPanelMarkup = (locale = 'zh') => `
  <section class="tab-panel" id="panel-graph" data-panel="graph" role="tabpanel" aria-labelledby="tab-graph" hidden>
    <p class="lead">${translate(locale, 'ui.024')}<b>${translate(locale, 'ui.025')}</b>${translate(locale, 'ui.026')}</p>
    <div class="card" id="card-graph">
      <div class="card-head"><h2>${translate(locale, 'ui.027')}</h2><button class="btn btn-sm" type="button" onclick="loadGraph()">${translate(locale, 'ui.028')}</button></div>
      <p class="hint">${translate(locale, 'ui.1134')}</p>
      <div class="hint" id="graphStatus">${translate(locale, 'ui.029')}</div>
      <h3>${translate(locale, 'ui.030')}</h3>
      <p class="hint">${translate(locale, 'ui.1164')}</p>
      <div class="field-row graph-toolbar">
        <input id="graphSearch" type="search" placeholder="${translate(locale, 'ui.1189')}" aria-label="${translate(locale, 'ui.1189')}" oninput="onGraphSearch(this.value)">
        <button class="btn btn-sm" type="button" id="graphViewToggle" onclick="toggleGraphView()">${translate(locale, 'ui.1188')}</button>
        <button class="btn btn-sm" type="button" onclick="resetGraphFilter()">${translate(locale, 'ui.1196')}</button>
      </div>
      <div id="graphTypeChips" class="chips graph-chips" aria-label="${translate(locale, 'ui.1201')}"></div>
      <div id="graphSvgWrap" class="graph-wrap"></div>
      <div id="graphDetail" class="graph-detail" hidden></div>
      <p class="hint" id="graphHint">${translate(locale, 'ui.1191')}</p>
      <div id="graphEntities" class="hint">${translate(locale, 'ui.029')}</div>
      <h3>${translate(locale, 'ui.031')}</h3>
      <div id="graphRelations" class="hint">${translate(locale, 'ui.029')}</div>
      <details class="fold">
        <summary>${translate(locale, 'ui.032')}</summary>
        <p class="hint">${translate(locale, 'ui.033')}</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="graphMergeSource">${translate(locale, 'ui.034')}</label><select id="graphMergeSource"></select></div>
          <div class="field"><label class="field-label" for="graphMergeTarget">${translate(locale, 'ui.035')}</label><select id="graphMergeTarget"></select></div>
        </div>
        <div class="field-row"><button class="btn btn-sm" type="button" onclick="mergeSelectedGraphEntities()">${translate(locale, 'ui.036')}</button></div>
      </details>
    </div>
    <div class="card" id="card-graph-candidates">
      <div class="card-head"><h2>${translate(locale, 'ui.037')} <span class="badge badge-muted" id="graphPendingCount">0</span></h2><button class="btn btn-sm" type="button" onclick="loadGraph()">${translate(locale, 'ui.038')}</button></div>
      <p class="hint">${translate(locale, 'ui.039')}</p>
      <div id="graphCandidates" class="hint">${translate(locale, 'ui.029')}</div>
    </div>
    <div class="card" id="card-self-relations">
      <div class="card-head"><h2>${translate(locale, 'ui.1131')}</h2><button class="btn btn-sm" type="button" onclick="loadSelfRelations()">${translate(locale, 'ui.1135')}</button></div>
      <p class="hint">${translate(locale, 'ui.1132')}</p>
      <p class="hint">${translate(locale, 'ui.1133')}</p>
      <div id="selfRelationsSvg" class="graph-wrap" aria-label="${translate(locale, 'ui.1198')}"></div>
      <div id="selfRelationsDetail" class="graph-detail" hidden></div>
      <p class="hint">${translate(locale, 'ui.1221')}</p>
      <div id="selfRelationsBody" class="hint">${translate(locale, 'ui.029')}</div>
    </div>
  </section>
`

  const page = (locale = 'zh') => {
    const tr = (key, params) => translate(locale, key, params)
    const pageLocale = locale === 'en' ? 'en' : 'zh'
    const pageMessages = Object.fromEntries(CLIENT_I18N_KEYS.map((key) => [key, MESSAGES[pageLocale]?.[key] ?? MESSAGES.zh[key] ?? key]))
    const pageStateLabels = pageLocale === 'en'
      ? Object.fromEntries(Object.keys(STATE_LABELS).map((key) => [key, translate(pageLocale, 'context.state.' + key)]))
      : STATE_LABELS
    const pageTimeBandLabels = pageLocale === 'en'
      ? Object.fromEntries(Object.keys(TIME_BAND_LABELS).map((key) => [key, translate(pageLocale, 'context.timeBand.' + key)]))
      : TIME_BAND_LABELS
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
.field-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;row-gap:10px}
.field-row .check{margin:0}
.field-row > .field-label{white-space:nowrap}
.field-row > .btn{white-space:nowrap}
.field-row input{flex:1;min-width:0}
.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.span-2{grid-column:span 2}
.identity-head{display:flex;flex-direction:column;align-items:flex-start;gap:8px;margin:0 0 10px}
.identity-avatar{width:320px;max-width:100%;height:auto;object-fit:contain;border-radius:10px;border:1px solid var(--border-strong);display:block;cursor:zoom-in}
.identity-avatar[hidden]{display:none}
.identity-avatar-hint{font-size:12px;opacity:.72}
input:not([type]),input[type=text],input[type=password],input[type=file]{width:100%;font:inherit;font-size:13px;padding:9px 11px;
  border:1px solid var(--border-strong);border-radius:10px;background:var(--surface);color:var(--text);
  transition:border-color .15s,box-shadow .15s}
select{width:auto;min-width:220px;max-width:280px;font:inherit;font-size:13px;padding:9px 11px;
  border:1px solid var(--border-strong);border-radius:10px;background:var(--surface);color:var(--text);
  transition:border-color .15s,box-shadow .15s}
textarea{width:100%;min-height:88px;font:inherit;font-size:13px;line-height:1.6;padding:9px 11px;
  border:1px solid var(--border-strong);border-radius:10px;background:var(--surface);color:var(--text);
  resize:vertical;box-sizing:border-box;overflow-wrap:anywhere}
input.w-xs{width:110px}
input.w-sm{width:264px}
input.w-md{width:480px;max-width:100%}
input:not([type]):focus,input[type=text]:focus,input[type=password]:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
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
.card details.fold{border:0;border-top:1px solid var(--border);border-radius:0;padding:10px 0 0;box-shadow:none;background:transparent;margin:12px 0 0}
.card details.fold>summary{font-size:13px;font-weight:600}
details.fold h4.fold-sub{font-size:13px;font-weight:700;margin:14px 0 4px}
.settings-group{margin-top:26px}
.settings-group:first-of-type{margin-top:10px}
.settings-group-title{font-size:15px;font-weight:700;margin:0 0 10px}
.settings-group .card{margin-bottom:12px}
.summary-grid-3{grid-template-columns:repeat(3,minmax(0,1fr))}
.auth-grid{grid-template-columns:1fr 1fr 120px}
.span-all{grid-column:1/-1}
.model-grid{grid-template-columns:1fr 2fr}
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
.notice{font-size:12px;border:1px solid var(--border);border-radius:10px;padding:10px 12px;background:var(--surface-2);
  display:block;line-height:1.6}
.notice>b{display:block;margin-bottom:4px}
.notice>p{margin:6px 0 0}
.notice .btn-row{margin:8px 0 0}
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
/* v2.31.0: the hidden attribute must beat author display rules
   (.notice{display:block} / .form-grid{display:grid} / .badge{display:inline-block}):
   without this, acknowledged notices never collapse. */
[hidden]{display:none !important}
/* v2.49.0: card-now (status panel) + hand-written SVG graph */
.now-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px}
.now-head b{font-size:18px}
.now-badges{margin-bottom:6px}
.now-block{margin-top:10px}
.now-section-title{font-size:11px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin:8px 0 4px}
.mood-row{display:flex;align-items:center;gap:8px;margin:4px 0}
.mood-name{min-width:64px;font-size:13px}
.mood-bar{flex:1;height:8px;border-radius:999px;background:var(--surface-2);border:1px solid var(--border);overflow:hidden}
.mood-bar>i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--accent),var(--info))}
.graph-wrap{position:relative;margin-top:8px;border:1px solid var(--border);border-radius:12px;background:var(--surface-2);overflow:hidden}
.graph-svg{display:block;width:100%;height:auto;max-height:560px}
.graph-svg text{font-size:12px;fill:var(--text);pointer-events:none}
.graph-svg .gedge{stroke:var(--border-strong);stroke-width:1.2;opacity:.45}
.graph-svg .gedge.proposed{stroke-dasharray:4 3}
.graph-svg .gedge.hl{opacity:.95;stroke:var(--accent)}
.graph-svg .gedge.dim{opacity:.08}
.graph-svg .gnode circle{stroke:var(--surface);stroke-width:2;cursor:pointer}
.graph-svg .gnode{transition:opacity .15s}
.graph-svg .gnode.dim{opacity:.15}
.graph-svg .gnode.hl circle{stroke:var(--text);stroke-width:2.5}
.graph-svg .g-person{fill:var(--accent)}
.graph-svg .g-thing{fill:#d97706}
.graph-svg .g-place{fill:#059669}
.graph-svg .g-event{fill:#7c3aed}
.graph-svg .g-project{fill:#0ea5e9}
.graph-svg .g-topic{fill:#64748b}
.graph-svg .g-org{fill:#db2777}
.graph-svg .g-center{fill:var(--text)}
.graph-chips{margin-top:4px}
.chip-btn{border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:999px;padding:4px 9px;font-size:12px;cursor:pointer}
.chip-btn.active{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-2)}
.graph-detail{margin-top:8px}
.graph-legend{display:flex;flex-wrap:wrap;gap:8px;font-size:12px;color:var(--muted);margin:6px 0}
.graph-legend i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:4px}
/* v2.54.0: shared table style (with header) + graph node/edge labels */
.table-wrap{overflow-x:auto;margin:6px 0 12px;border:1px solid var(--border);border-radius:12px;background:var(--surface-2)}
.life-table{width:100%;border-collapse:collapse;font-size:13px;min-width:460px}
.life-table th{text-align:left;font-size:11px;letter-spacing:.04em;color:var(--muted);font-weight:700;padding:8px 10px;border-bottom:1px solid var(--border);background:var(--surface);white-space:nowrap}
.life-table td{padding:8px 10px;border-bottom:1px solid var(--border);vertical-align:top;word-break:break-word}
.life-table tbody tr:nth-child(even){background:rgba(127,127,127,.06)}
.life-table tbody tr:hover{background:var(--accent-soft)}
.life-table tr:last-child td{border-bottom:0}
.life-table .num{font-variant-numeric:tabular-nums;white-space:nowrap}
.graph-svg .gnode circle.hit{fill:transparent;stroke:none;cursor:pointer}
.graph-svg .gnode:hover circle:not(.hit){stroke:var(--text);stroke-width:2.5}
.graph-svg .gnode-label{font-size:12px;fill:var(--text);paint-order:stroke;stroke:var(--surface);stroke-width:3;stroke-linejoin:round}
.graph-svg .gedge-label{font-size:11px;fill:var(--muted);paint-order:stroke;stroke:var(--surface);stroke-width:3;stroke-linejoin:round;pointer-events:none}
.graph-svg .gedge-label.hl{fill:var(--text)}
.graph-svg.dense .gedge-label{opacity:0}
.graph-svg.dense .gedge-label.hl{opacity:1}
.person-detail{margin-top:8px;border:1px solid var(--border);border-radius:12px;padding:10px 12px;background:var(--surface)}
.person-detail .kv{display:flex;gap:8px;margin:3px 0;font-size:13px}
.person-detail .kv b{min-width:64px;color:var(--muted);font-weight:600}
.person-detail .kv span{word-break:break-word}
/* v2.55.0: design tokens + page-wide visual polish (whale-blue accent, component
   system, KPI cards, icon tabs, focus rings; no external assets) */
:root{
  --font-xs:11px; --font-sm:12px; --font-md:13px; --font-base:15px; --font-lg:17px; --font-xl:24px; --font-2xl:30px;
  --space-1:4px; --space-2:8px; --space-3:12px; --space-4:16px; --space-5:20px; --space-6:28px;
  --radius-xs:8px; --radius-md:12px; --radius-pill:999px;
  --shadow-sm:0 1px 2px rgba(15,23,42,.05);
  --shadow-md:0 4px 14px rgba(15,23,42,.08);
  --shadow-lg:0 14px 36px rgba(15,23,42,.14);
  --ring:0 0 0 3px var(--accent-soft);
  --whale:#1d4ed8; --whale-2:#1e40af; --whale-soft:#eaf1ff;
  --ent-person:#2563eb; --ent-thing:#d97706; --ent-place:#059669; --ent-event:#7c3aed;
  --ent-project:#0ea5e9; --ent-topic:#64748b; --ent-org:#db2777;
  --ent-person-soft:#dbeafe; --ent-thing-soft:#fef3c7; --ent-place-soft:#d1fae5; --ent-event-soft:#ede9fe;
  --ent-project-soft:#e0f2fe; --ent-topic-soft:#e2e8f0; --ent-org-soft:#fce7f3;
}
@media (prefers-color-scheme:dark){
  :root{
    --whale:#60a5fa; --whale-2:#3b82f6; --whale-soft:#12203d;
    --shadow-sm:0 1px 2px rgba(0,0,0,.35);
    --shadow-md:0 6px 18px rgba(0,0,0,.4);
    --shadow-lg:0 18px 44px rgba(0,0,0,.55);
    --ent-person-soft:#172554; --ent-thing-soft:#422006; --ent-place-soft:#052e16; --ent-event-soft:#2e1065;
    --ent-project-soft:#082f49; --ent-topic-soft:#1e293b; --ent-org-soft:#500724;
  }
}
body{font-size:var(--font-base)}
h1{font-size:20px;letter-spacing:.02em}
.sub{font-size:var(--font-sm)}
/* cards: subtle lift + accent heading bar */
.card{transition:box-shadow .18s ease,border-color .18s ease}
.card:hover{box-shadow:var(--shadow-md)}
.card-head h2{font-size:var(--font-lg);line-height:1.25;display:flex;align-items:center;gap:8px}
.card-head h2::before{content:"";flex:0 0 auto;width:4px;height:16px;border-radius:2px;background:linear-gradient(180deg,var(--accent),var(--info))}
/* buttons: whale gradient primary, unified lift/disabled/focus */
.btn{border-radius:var(--radius-xs);box-shadow:none;transition:background .15s,border-color .15s,box-shadow .15s,transform .1s}
.btn:hover{transform:translateY(-1px);box-shadow:var(--shadow-sm)}
.btn:active{transform:translateY(0)}
.btn-primary{background:linear-gradient(135deg,var(--whale),var(--whale-2));border-color:transparent;color:#fff;box-shadow:0 6px 14px rgba(37,99,235,.28)}
.btn-primary:hover{background:linear-gradient(135deg,var(--whale),var(--whale-2));border-color:transparent;filter:brightness(1.06);box-shadow:0 8px 18px rgba(37,99,235,.34)}
.btn[disabled],.btn:disabled{opacity:.5;cursor:not-allowed;transform:none;box-shadow:none}
/* unified inputs (incl. search) + visible focus ring */
input[type=search]{width:auto;min-width:200px;font:inherit;font-size:var(--font-md);padding:9px 11px;border:1px solid var(--border-strong);border-radius:var(--radius-xs);background:var(--surface);color:var(--text)}
input[type=search]:focus{outline:none;border-color:var(--accent);box-shadow:var(--ring)}
select{border-radius:var(--radius-xs)}
textarea{border-radius:var(--radius-xs)}
input:focus-visible,select:focus-visible,textarea:focus-visible,.btn:focus-visible,.tab:focus-visible,.chip-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* tabs: icon + underline indicator; horizontal scroll on narrow screens */
.main-tabs{flex-wrap:nowrap;overflow-x:auto;gap:4px;padding:2px 2px 3px;scrollbar-width:thin}
.tab{display:inline-flex;align-items:center;gap:6px;position:relative;border:1px solid transparent;background:transparent;color:var(--muted);font-size:var(--font-md);font-weight:600;padding:8px 12px;border-radius:10px;white-space:nowrap}
.tab:hover{background:var(--surface-2);color:var(--text);border-color:transparent}
.tab.active{background:var(--accent-soft);border-color:transparent;color:var(--accent-2)}
.main-tabs .tab.active::after{content:"";position:absolute;left:12px;right:12px;bottom:-3px;height:2px;border-radius:2px;background:var(--accent)}
.tab-ico{width:16px;height:16px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
/* empty states: dashed card with soft glyph */
.empty{padding:20px 14px;border:1px dashed var(--border-strong);border-radius:var(--radius-md);background:var(--surface-2);color:var(--muted);font-size:var(--font-md)}
.empty::before{content:"◦";display:block;font-size:22px;line-height:1;margin-bottom:4px;opacity:.55}
/* tables: sticky header (v2.54 markup stays untouched) */
.life-table th{position:sticky;top:0;z-index:1;background:var(--surface)}
/* KPI overview cards */
.kpi-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.kpi{position:relative;min-width:0;padding:14px 14px 12px;border:1px solid var(--border);border-radius:var(--radius-md);background:linear-gradient(180deg,var(--surface),var(--surface-2));overflow:hidden}
.kpi::after{content:"";position:absolute;left:0;right:0;top:0;height:3px;background:var(--kpi-color,var(--accent))}
.kpi-label{font-size:var(--font-xs);font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.kpi-value{margin-top:4px;font-size:var(--font-xl);font-weight:700;line-height:1.2;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.kpi-desc{margin-top:4px;font-size:var(--font-xs);line-height:1.5;color:var(--muted)}
.kpi-people{--kpi-color:var(--ent-person)} .kpi-memories{--kpi-color:var(--ent-event)}
.kpi-entities{--kpi-color:var(--ent-place)} .kpi-events{--kpi-color:var(--ent-thing)} .kpi-mood{--kpi-color:var(--ent-project)}
/* toast (flash) gets a left accent bar */
.flash{border-left:4px solid var(--accent);border-radius:12px}
.flash-ok{border-left-color:var(--ok)} .flash-danger{border-left-color:var(--danger)}
/* entity-type colours come from tokens */
.graph-svg .g-person{fill:var(--ent-person)} .graph-svg .g-thing{fill:var(--ent-thing)}
.graph-svg .g-place{fill:var(--ent-place)} .graph-svg .g-event{fill:var(--ent-event)}
.graph-svg .g-project{fill:var(--ent-project)} .graph-svg .g-topic{fill:var(--ent-topic)} .graph-svg .g-org{fill:var(--ent-org)}
@media (max-width:980px){.kpi-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:560px){.kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style></head><body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-row">
      <div class="brand">
        <div class="logo">${tr('ui.048')}</div>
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
      <button class="tab active" type="button" role="tab" id="tab-overview" data-tab="overview" aria-controls="panel-overview" aria-selected="true" tabindex="0" onclick="showTab('overview')">${tabIcon('overview')}${tr('tab.overview')}</button>
      <button class="tab" type="button" role="tab" id="tab-memories" data-tab="memories" aria-controls="panel-memories" aria-selected="false" tabindex="-1" onclick="showTab('memories')">${tabIcon('memories')}${tr('tab.memories')}</button>
      <button class="tab" type="button" role="tab" id="tab-timeline" data-tab="timeline" aria-controls="panel-timeline" aria-selected="false" tabindex="-1" onclick="showTab('timeline')">${tabIcon('timeline')}${tr('tab.timeline')}</button>
      <button class="tab" type="button" role="tab" id="tab-governance" data-tab="governance" aria-controls="panel-governance" aria-selected="false" tabindex="-1" onclick="showTab('governance')">${tabIcon('governance')}${tr('tab.governance')}</button>
      <button class="tab" type="button" role="tab" id="tab-maintenance" data-tab="maintenance" aria-controls="panel-maintenance" aria-selected="false" tabindex="-1" onclick="showTab('maintenance')">${tabIcon('maintenance')}${tr('tab.maintenance')}</button>
      <button class="tab" type="button" role="tab" id="tab-it" data-tab="it" aria-controls="panel-it" aria-selected="false" tabindex="-1" onclick="showTab('it')">${tabIcon('it')}${tr('tab.it')}</button>
      <button class="tab" type="button" role="tab" id="tab-settings" data-tab="settings" aria-controls="panel-settings" aria-selected="false" tabindex="-1" onclick="showTab('settings')">${tabIcon('settings')}${tr('tab.settings')}</button>
${docsTabMarkup(locale)}${graphTabMarkup(locale)}    </nav>
  </div>
</header>
<div id="flash" class="flash" hidden></div>
<div id="liveRegion" class="sr-only" role="status" aria-live="polite"></div>
<main class="wrap">
  <section class="tab-panel" id="panel-overview" data-panel="overview" role="tabpanel" aria-labelledby="tab-overview">
    <p class="lead">${tr('ui.049')}</p>
    <div class="card" id="card-kpi">
      <div class="card-head"><h2>${tr('ui.1222')}</h2><span class="hint">${tr('ui.1223')}</span></div>
      <div class="kpi-grid" id="kpiGrid">
        <div class="kpi kpi-people"><div class="kpi-label">${tr('ui.1224')}</div><div class="kpi-value" id="kpiPeople">—</div><div class="kpi-desc">${tr('ui.1225')}</div></div>
        <div class="kpi kpi-memories"><div class="kpi-label">${tr('ui.1226')}</div><div class="kpi-value" id="kpiMemories">—</div><div class="kpi-desc">${tr('ui.1227')}</div></div>
        <div class="kpi kpi-entities"><div class="kpi-label">${tr('ui.1228')}</div><div class="kpi-value" id="kpiEntities">—</div><div class="kpi-desc">${tr('ui.1229')}</div></div>
        <div class="kpi kpi-events"><div class="kpi-label">${tr('ui.1230')}</div><div class="kpi-value" id="kpiEvents">—</div><div class="kpi-desc">${tr('ui.1231')}</div></div>
        <div class="kpi kpi-mood"><div class="kpi-label">${tr('ui.1232')}</div><div class="kpi-value" id="kpiMood">—</div><div class="kpi-desc">${tr('ui.1233')}</div></div>
      </div>
    </div>
    <div class="card" id="card-now">
      <div class="card-head"><h2>${tr('ui.1165')}</h2><button class="btn btn-sm" type="button" onclick="loadNow()">${tr('ui.051')}</button></div>
      <div id="nowHead" class="now-head"><span class="muted small">${tr('ui.055')}</span></div>
      <div id="nowBadges" class="chips now-badges"></div>
      <div id="nowMood" class="now-block"></div>
      <div id="nowOwner" class="now-block"></div>
      <div id="nowSelfState" class="now-block"></div>
      <div id="nowTimeline" class="now-block"></div>
      <div id="nowInitiatives" class="hint"></div>
      <div class="btn-row">
        <button class="btn btn-sm" type="button" onclick="showTab('graph')">${tr('ui.1166')}</button>
        <button class="btn btn-sm" type="button" onclick="showTab('it')">${tr('ui.1167')}</button>
        <button class="btn btn-sm" type="button" onclick="showTab('timeline')">${tr('ui.1168')}</button>
      </div>
      <p class="hint">${tr('ui.1169')}</p>
    </div>
    <div class="card" id="card-overview">
      <div class="card-head"><h2>${tr('ui.050')}</h2><button class="btn btn-sm" type="button" onclick="status()">${tr('ui.051')}</button></div>
      <div class="summary-grid">
        <div class="stat"><div class="stat-label">${tr('ui.052')}</div><div class="stat-value" id="statDb">—</div></div>
        <div class="stat"><div class="stat-label">${tr('ui.053')}</div><div class="stat-value" id="statLifecycle">—</div></div>
        <div class="stat"><div class="stat-label">${tr('ui.054')}</div><div class="chips" id="statCounts"><span class="muted small">${tr('ui.055')}</span></div></div>
        <div class="stat"><div class="stat-label">${tr('ui.056')}</div><div class="stat-value small clamp" id="statSelf">—</div></div>
      </div>
      <div class="btn-row">
        <button class="btn btn-primary" type="button" onclick="package()">${tr('ui.057')}</button>
        <button class="btn" type="button" onclick="showTab('memories')">${tr('ui.058')}</button>
        <button class="btn" type="button" onclick="showTab('maintenance')">${tr('ui.059')}</button>
      </div>
      <p class="hint">${tr('ui.060')}</p>
    </div>
    <div class="card" id="card-health">
      <div class="card-head"><h2>${tr('ui.061')}</h2><button class="btn btn-sm" type="button" onclick="loadObservability()">${tr('ui.062')}</button></div>
      <div class="summary-grid" id="healthStrip"><span class="muted small">${tr('ui.055')}</span></div>
      <div id="healthGoals" class="hint"></div>
      <div id="healthQuiet" class="notice" hidden></div>
      <div id="healthNotice" class="notice" hidden></div>
    </div>
    <div class="card" id="card-reconcile">
      <div class="card-head"><h2>${tr('ui.1001')}</h2><button class="btn btn-sm" type="button" onclick="loadReconcile()">${tr('ui.1002')}</button></div>
      <p class="hint">${tr('ui.1025')}</p>
      <div class="summary-grid summary-grid-3">
        <div class="stat"><div class="stat-label">${tr('ui.1003')}</div><div class="stat-value" id="reconcileReferenced">—</div></div>
        <div class="stat"><div class="stat-label">${tr('ui.1004')}</div><div class="stat-value" id="reconcileCorrected">—</div></div>
        <div class="stat"><div class="stat-label">${tr('ui.1005')}</div><div class="stat-value" id="reconcileRisk">—</div></div>
      </div>
      <p class="hint" id="reconcileReportAt">${tr('ui.1006')}</p>
      <div class="card-head"><h3>${tr('ui.1008')}</h3></div>
      <div id="reconcileCorrectedList"></div>
    </div>
    <div class="card" id="card-recall-quality">
      <div class="card-head"><h2>${tr('ui.1053')}</h2><button class="btn btn-sm" type="button" onclick="loadRecallQuality()">${tr('ui.051')}</button></div>
      <p class="hint">${tr('ui.1054')}</p>
      <div class="summary-grid" id="recallQualityStats"><span class="muted small">${tr('ui.055')}</span></div>
      <p class="hint" id="recallQualityTop"></p>
    </div>
    <div class="card">
      <div class="card-head"><h2>${tr('ui.063')}</h2></div>
      <div class="terms">
        <div class="term"><b>${tr('ui.064')}</b>${tr('ui.065')}</div>
        <div class="term"><b>${tr('ui.066')}</b>${tr('ui.067')}</div>
        <div class="term"><b>${tr('ui.068')}</b>${tr('ui.069')}</div>
        <div class="term"><b>${tr('ui.070')}</b>${tr('ui.071')}</div>
      </div>
    </div>
  </section>

  <section class="tab-panel" id="panel-memories" data-panel="memories" role="tabpanel" aria-labelledby="tab-memories" hidden>
    <p class="lead">${tr('ui.072')}</p>
    <div class="card" id="card-entries">
      <div class="card-head"><h2>${tr('ui.073')}</h2><button class="btn btn-sm" type="button" onclick="loadEntries()">${tr('ui.074')}</button></div>
      <div class="field-row">
        <select id="entryFilter" aria-label="${tr('ui.271')}" onchange="loadEntries()">
          <option value="all">${tr('ui.075')}</option>
          <option value="memory_entry">${tr('ui.073')}</option>
          <option value="episode">${tr('ui.076')}</option>
        </select>
        <label class="check"><input type="checkbox" id="entryShowTools" onchange="loadEntries()"> ${tr('ui.1028')}</label>
        <select id="entryGroupFilter" aria-label="${tr('ui.272')}" onchange="loadEntries()">
          <option value="">${tr('ui.077')}</option>
        </select>
        <button class="btn" type="button" onclick="loadEntries()">${tr('ui.078')}</button>
      </div>
      <div id="entryCards" class="viz-cards"></div>
      <div id="entryEmpty" class="hint"></div>
    </div>
    <div class="card" id="card-viz">
      <div class="card-head"><h2>${tr('ui.079')}</h2><button class="btn btn-sm" type="button" onclick="loadMemories()">${tr('ui.080')}</button></div>
      <div class="field-row">
        <input id="memorySearch" type="text" placeholder="${tr('ui.273')}" oninput="filterMemories()">
        <select id="memoryGroupFilter" aria-label="${tr('ui.274')}" onchange="loadMemories()">
          <option value="">${tr('ui.077')}</option>
        </select>
        <button class="btn" type="button" onclick="filterMemories()">${tr('ui.078')}</button>
      </div>
      <p class="hint">${tr('ui.081')}<b>${tr('ui.082')}</b> ${tr('ui.083')}<b>${tr('ui.084')}</b> ${tr('ui.085')}<b>${tr('ui.086')}</b> ${tr('ui.087')}<b>${tr('ui.088')}</b> ${tr('ui.089')}</p>
      <div id="vizCards" class="viz-cards"></div>
    </div>
    <div class="card" id="card-groups">
      <div class="card-head"><h2>${tr('ui.090')}</h2><button class="btn btn-sm" type="button" onclick="loadGroups()">${tr('ui.091')}</button></div>
      <p class="hint">${tr('ui.092')}<b>${tr('ui.093')}</b>${tr('punct.listSep')}<b>${tr('ui.094')}</b>${tr('ui.095')}<b>${tr('ui.096')}</b>${tr('ui.097')}<b>${tr('ui.098')}</b>${tr('ui.099')}</p>
      <div class="field-row">
        <label class="field-label" for="groupName">${tr('ui.100')}</label>
        <input id="groupName" type="text" maxlength="40" placeholder="${tr('ui.275')}">
        <button class="btn" type="button" onclick="createGroupUi()">${tr('ui.101')}</button>
      </div>
      <div id="groupCards" class="viz-cards"></div>
      <details class="raw" id="groupDeleteDetails">
        <summary>${tr('ui.102')}</summary>
        <p class="hint">${tr('ui.103')}<b>${tr('ui.104')}</b>${tr('ui.105')} <code>${tr('ui.106')}</code>${tr('punct.closeParenDot')}</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="groupAuth">${tr('ui.107')}</label><input id="groupAuth" placeholder="${tr('ui.276')}"></div>
          <div class="field"><label class="field-label" for="groupSession">${tr('ui.108')}</label><input id="groupSession" placeholder="sessionRef"></div>
          <div class="field"><label class="field-label" for="groupEpoch">${tr('ui.109')}</label><input id="groupEpoch" placeholder="${tr('ui.277')}"></div>
          <div class="field span-2"><label class="field-label" for="groupTargets">${tr('ui.110')}</label><input id="groupTargets" placeholder="${tr('ui.278')}"></div>
        </div>
      </details>
    </div>
    <details class="fold" id="card-relationships">
      <summary>${tr('ui.111')}</summary>
      <p class="hint">${tr('ui.112')}</p>
      <div class="field-row">
        <button class="btn btn-sm" type="button" onclick="loadRelationships()">${tr('ui.113')}</button>
      </div>
      <details class="raw">
        <summary>${tr('ui.114')}</summary>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="relAuth">${tr('ui.107')}</label><input id="relAuth" placeholder="${tr('ui.279')}"></div>
          <div class="field"><label class="field-label" for="relSession">${tr('ui.108')}</label><input id="relSession" placeholder="${tr('ui.280')}"></div>
          <div class="field"><label class="field-label" for="relEpoch">${tr('ui.109')}</label><input id="relEpoch" placeholder="${tr('ui.281')}"></div>
          <div class="field span-2"><label class="field-label" for="relTargets">${tr('ui.110')}</label><input id="relTargets" placeholder="${tr('ui.278')}"></div>
        </div>
      </details>
      <div class="field-row">
        <input id="relationshipTarget" maxlength="40" placeholder="${tr('ui.998')}" aria-label="${tr('ui.1027')}">
        <button class="btn btn-primary btn-sm" type="button" onclick="createRelationshipFromUi()">${tr('ui.999')}</button>
      </div>
      <div id="relationshipCards" class="viz-cards"></div>
    </details>
    <details class="fold" id="card-self-layers">
      <summary>${tr('ui.115')}</summary>
      <p class="hint">${tr('ui.116')}</p>
      <div class="field-row">
        <button class="btn btn-sm" type="button" onclick="loadSelfLayers()">${tr('ui.051')}</button>
      </div>
      <details class="raw">
        <summary>${tr('ui.117')}</summary>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="selfAuth">${tr('ui.107')}</label><input id="selfAuth" placeholder="${tr('ui.279')}"></div>
          <div class="field"><label class="field-label" for="selfSession">${tr('ui.108')}</label><input id="selfSession" placeholder="${tr('ui.280')}"></div>
          <div class="field"><label class="field-label" for="selfEpoch">${tr('ui.109')}</label><input id="selfEpoch" placeholder="${tr('ui.281')}"></div>
          <div class="field span-2"><label class="field-label" for="selfTargets">${tr('ui.110')}</label><input id="selfTargets" placeholder="${tr('ui.278')}"></div>
        </div>
      </details>
      <div id="selfLayerCards" class="viz-cards"></div>
    </details>
  </section>

  <section class="tab-panel" id="panel-timeline" data-panel="timeline" role="tabpanel" aria-labelledby="tab-timeline" hidden>
    <p class="lead">${tr('ui.118')}</p>
    <div class="card" id="card-timeline-filter">
      <div class="card-head"><h2>${tr('ui.078')}</h2><span id="timelineTotal" class="hint"></span></div>
      <div class="btn-row">
        <button class="btn btn-sm" type="button" data-tlk="all" onclick="setTimelineKind('all')">${tr('ui.075')}</button>
        <button class="btn btn-sm" type="button" data-tlk="diary" onclick="setTimelineKind('diary')">${tr('ui.119')}</button>
        <button class="btn btn-sm" type="button" data-tlk="reflection" onclick="setTimelineKind('reflection')">${tr('ui.120')}</button>
        <button class="btn btn-sm" type="button" data-tlk="sleep" onclick="setTimelineKind('sleep')">${tr('ui.121')}</button>
        <button class="btn btn-sm" type="button" onclick="loadTimeline(0, true)">${tr('ui.122')}</button>
      </div>
      <div id="timelineGrouped" class="viz-cards"></div>
      <div class="btn-row"><button class="btn btn-sm" id="timelineMore" type="button" onclick="loadTimelineMore()">${tr('ui.123')}</button></div>
    </div>
    <div class="card" id="card-timeline">
      <div class="card-head"><h2>${tr('ui.124')}</h2><button class="btn btn-sm" type="button" onclick="loadTimeline()">${tr('ui.122')}</button></div>
      <div id="timelineCards" class="viz-cards"></div>
    </div>
  </section>

  <section class="tab-panel" id="panel-governance" data-panel="governance" role="tabpanel" aria-labelledby="tab-governance" hidden>
    <p class="lead">${tr('ui.125')}</p>
    <div class="card" id="card-governance">
      <div class="card-head"><h2>${tr('ui.126')}</h2><button class="btn btn-sm" type="button" onclick="loadExpressions()">${tr('ui.127')}</button></div>
      <p class="hint">${tr('ui.081')}<b>${tr('ui.128')}</b> ${tr('ui.129')}<b>${tr('ui.130')}</b> ${tr('ui.131')}</p>
      <div id="govCards" class="viz-cards"></div>
    </div>
    <div class="cols">
      <div class="card" id="card-lifecycle">
        <div class="card-head"><h2>${tr('ui.053')}</h2><span id="govLifecycle" class="badge badge-info">—</span></div>
        <p class="hint">${tr('ui.132')}<b>epoch</b> ${tr('ui.133')}</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="govTo">${tr('ui.134')}</label>
            <select id="govTo">
              <option value="">${tr('ui.135')}</option>
              <option value="seed">${tr('ui.136')}</option>
              <option value="active">${tr('ui.137')}</option>
              <option value="paused">${tr('ui.138')}</option>
              <option value="archived">${tr('ui.139')}</option>
              <option value="retired">${tr('ui.140')}</option>
              <option value="deleted">${tr('ui.141')}</option>
            </select></div>
          <div class="field"><label class="field-label" for="govReason">${tr('ui.142')}</label><input id="govReason" placeholder="${tr('ui.282')}"></div>
        </div>
        <details class="raw"><summary>${tr('ui.143')}</summary>
          <p class="hint">${tr('ui.144')}</p>
          <div class="form-grid">
            <div class="field span-2"><label class="field-label" for="govAuth">${tr('ui.107')}</label><input id="govAuth" placeholder="${tr('ui.283')}"></div>
            <div class="field"><label class="field-label" for="govSession">${tr('ui.108')}</label><input id="govSession" placeholder="${tr('ui.284')}"></div>
            <div class="field"><label class="field-label" for="govEpoch">${tr('ui.109')}</label><input id="govEpoch" placeholder="${tr('ui.285')}"></div>
          </div>
        </details>
        <div class="btn-row"><button class="btn" type="button" onclick="transitionLifecycle()">${tr('ui.145')}</button></div>
        <div class="hint">${tr('ui.146')}</div>
      </div>
      <div class="card" id="card-authorization">
        <div class="card-head"><h2>${tr('ui.147')}</h2><span class="badge badge-muted">${tr('ui.148')}</span></div>
        <p class="hint">${tr('ui.081')}<b>${tr('ui.148')}</b> ${tr('ui.149')}</p>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="authAction">${tr('ui.150')}</label><input id="authAction" placeholder="${tr('ui.286')}"></div>
          <div class="field"><label class="field-label" for="authDecision">decisionCode</label><input id="authDecision" value="owner_request" placeholder="${tr('ui.287')}"></div>
          <div class="field"><label class="field-label" for="authExpires">${tr('ui.151')}</label><input id="authExpires" placeholder="${tr('ui.288')}"></div>
          <div class="field"><label class="field-label" for="authSession">${tr('ui.152')}</label><input id="authSession" placeholder="${tr('ui.289')}"></div>
          <div class="field"><label class="field-label" for="authEpoch">${tr('ui.153')}</label><input id="authEpoch" placeholder="${tr('ui.290')}"></div>
          <div class="field"><label class="field-label" for="authTargets">${tr('ui.110')}</label><input id="authTargets" placeholder="${tr('ui.291')}"></div>
          <div class="field span-2"><label class="field-label" for="authScope">scope JSON</label><input id="authScope" placeholder='${tr('ui.901')}'></div>
          <div class="field span-2"><label class="field-label" for="authNote">${tr('ui.154')}</label><input id="authNote" placeholder="${tr('ui.292')}"></div>
        </div>
        <div class="btn-row"><button class="btn btn-primary" type="button" onclick="createAuthorization()">${tr('ui.147')}</button></div>
        <div class="hint">${tr('ui.155')}</div>
      </div>
    </div>
  </section>

  <section class="tab-panel" id="panel-maintenance" data-panel="maintenance" role="tabpanel" aria-labelledby="tab-maintenance" hidden>
    <p class="lead">${tr('ui.156')}</p>
    <div class="card" id="card-backup">
      <div class="card-head"><h2>${tr('ui.157')}</h2><span class="badge badge-ok">${tr('ui.158')}</span></div>
      <p class="hint">${tr('ui.081')}<b>${tr('ui.057')}</b> ${tr('ui.159')}<b>${tr('ui.160')}</b>${tr('ui.161')}</p>
      <div class="btn-row">
        <button class="btn btn-primary" type="button" onclick="package()">${tr('ui.057')}</button>
        <button class="btn btn-sm" type="button" onclick="status()">${tr('ui.162')}</button>
      </div>
      <div class="field-row">
        <label class="field-label" for="exportGroup">${tr('ui.163')}</label>
        <select id="exportGroup" aria-label="${tr('ui.293')}"><option value="">${tr('ui.164')}</option></select>
        <button class="btn" type="button" onclick="exportGroupPackage()">${tr('ui.165')}</button>
      </div>
      <div class="hint">${tr('ui.166')}</div>
      <div class="field">
        <label class="field-label" for="verifyPath">${tr('ui.167')}</label>
        <div class="field-row"><input id="verifyPath" placeholder="${tr('ui.294')}"><button class="btn" type="button" onclick="verify()">${tr('ui.160')}</button></div>
        <div class="hint">${tr('ui.168')}</div>
      </div>
    </div>

    <div class="card" id="card-import-preview">
      <div class="card-head"><h2>${tr('import.preview.title')}</h2></div>
      <p class="hint">${tr('ui.169')}</p>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="importFile">${tr('ui.170')}</label><input id="importFile" type="file" accept=".json,application/json"></div>
        <div class="field"><label class="field-label" for="importAuth">${tr('ui.171')}</label><input id="importAuth" placeholder="authorizationRef"></div>
        <div class="field"><label class="field-label" for="importSession">${tr('ui.172')}</label><input id="importSession" placeholder="sessionRef"></div>
        <div class="field"><label class="field-label" for="importEpoch">${tr('ui.109')}</label><input id="importEpoch" placeholder="epoch"></div>
      </div>
      <div class="btn-row">
        <button class="btn" type="button" onclick="previewImport()">${tr('import.preview.button')}</button>
        <button class="btn btn-primary" type="button" id="importPreviewConfirm" onclick="openImportDialog()" disabled>${tr('import.preview.confirm')}</button>
      </div>
      <div id="importPreviewSummary" class="hint" role="status" aria-live="polite">${tr('import.preview.summary')}</div>
    </div>

    <details class="fold" id="restoreDetails">
      <summary>${tr('ui.173')}</summary>
      <p class="hint">${tr('ui.174')}</p>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="rPackage">LifePackage</label><input id="rPackage" placeholder="${tr('ui.295')}"></div>
        <div class="field span-2"><label class="field-label" for="rTarget">${tr('ui.175')}</label><input id="rTarget" placeholder="${tr('ui.296')}"></div>
        <div class="field"><label class="field-label" for="rLedger">${tr('ui.176')}</label><input id="rLedger" placeholder="${tr('ui.297')}"></div>
        <div class="field"><label class="field-label" for="rHwm">HWM anchor</label><input id="rHwm" placeholder="${tr('ui.298')}"></div>
      </div>
      <details class="raw" open>
        <summary>${tr('ui.177')}</summary>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="rAuth">${tr('ui.107')}</label><input id="rAuth" placeholder="${tr('ui.283')}"></div>
          <div class="field"><label class="field-label" for="rSession">${tr('ui.108')}</label><input id="rSession" placeholder="${tr('ui.299')}"></div>
          <div class="field"><label class="field-label" for="rEpoch">${tr('ui.109')}</label><input id="rEpoch" placeholder="${tr('ui.285')}"></div>
        </div>
        <label class="check"><input type="checkbox" id="rAck"> ${tr('ui.178')}</label>
      </details>
      <div class="btn-row"><button class="btn btn-primary" type="button" onclick="restorePackage()">${tr('ui.179')}</button></div>
      <div class="hint">${tr('ui.180')}</div>
    </details>

    <details class="fold card-danger" id="deleteDetails">
      <summary>${tr('ui.181')}</summary>
      <p class="hint">${tr('ui.182')}</p>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="del">${tr('ui.183')}</label><input id="del" placeholder="${tr('ui.300')}"></div>
      </div>
      <details class="raw" open>
        <summary>${tr('ui.184')}</summary>
        <div class="form-grid">
          <div class="field span-2"><label class="field-label" for="dAuth">${tr('ui.107')}</label><input id="dAuth" placeholder="${tr('ui.301')}"></div>
          <div class="field"><label class="field-label" for="dSession">${tr('ui.108')}</label><input id="dSession" placeholder="${tr('ui.302')}"></div>
          <div class="field"><label class="field-label" for="dEpoch">${tr('ui.109')}</label><input id="dEpoch" placeholder="${tr('ui.285')}"></div>
        </div>
      </details>
      <div class="form-grid">
        <div class="field span-2"><label class="field-label" for="delConfirm">${tr('ui.185')}</label><input id="delConfirm" placeholder="${tr('ui.303')}" autocomplete="off"></div>
      </div>
      <div class="btn-row">
        <button class="btn btn-danger" id="delBtn" type="button" onclick="del()">${tr('ui.186')}</button>
        <button class="btn" type="button" onclick="cancelDelete()">${tr('ui.187')}</button>
      </div>
      <div class="hint">${tr('ui.188')}</div>
    </details>

    <div class="card" id="card-out">
      <div class="card-head"><h2>${tr('ui.189')}</h2><button class="btn btn-ghost btn-sm" type="button" onclick="clearOut()">${tr('ui.190')}</button></div>
      <details class="raw"><summary>${tr('ui.191')}</summary><pre id="out" class="out">${tr('ui.192')}</pre></details>
      <details class="raw"><summary>${tr('ui.193')}</summary><pre id="vizOut"></pre></details>
    </div>
  </section>

  <section class="tab-panel" id="panel-it" data-panel="it" role="tabpanel" aria-labelledby="tab-it" hidden>
    <p class="lead">${tr('ui.1063')}</p>
    <div class="settings-group" id="group-identity">
    <h3 class="settings-group-title">${tr('ui.1031')}</h3>
    <div class="card" id="card-identity">
      <div class="card-head"><h2>${tr('ui.970')}</h2></div>
      <p class="hint">${tr('ui.971')}</p>
      <div class="identity-head"><img id="identityAvatar" class="identity-avatar" alt="${tr('ui.1071')}" hidden><div class="identity-avatar-hint" id="identityAvatarHint" hidden>${tr('ui.1081')}</div></div>
      <div class="field span-2"><label class="field-label" for="identityAvatarFile">${tr('ui.1073')}</label><input id="identityAvatarFile" type="file" accept="image/png,image/jpeg,image/webp" onchange="uploadIdentityAvatar()"><div class="hint" id="identityAvatarStatus">${tr('ui.1074')}</div></div>
      <div class="form-grid">
        <div class="field"><label class="field-label" for="identityName">${tr('ui.972')}</label><input id="identityName" maxlength="40"></div>
        <div class="field"><label class="field-label" for="identitySelfName">${tr('ui.973')}</label><input id="identitySelfName" maxlength="40"></div>
        <div class="field span-2"><label class="field-label" for="identityTone">${tr('ui.974')}</label><input id="identityTone" maxlength="60"></div>
        <div class="field span-2"><label class="field-label" for="identityAppearance">${tr('ui.1070')}</label><textarea id="identityAppearance" rows="2" maxlength="120"></textarea></div>
        <div class="field span-2"><label class="field-label" for="identityPersona">${tr('ui.1082')}</label><textarea id="identityPersona" rows="6" maxlength="600"></textarea><div class="hint">${tr('ui.1083')}</div></div>
        <div class="field span-2"><label class="field-label" for="identityCore">${tr('ui.975')}</label><textarea id="identityCore" rows="3" maxlength="400"></textarea></div>
        <div class="field span-2"><label class="field-label" for="identityMustKeep">${tr('ui.976')}</label><textarea id="identityMustKeep" rows="3" maxlength="600"></textarea></div>
        <div class="field span-2"><label class="field-label" for="identityMayChange">${tr('ui.977')}</label><textarea id="identityMayChange" rows="2" maxlength="300"></textarea></div>
      </div>
      <p class="hint">${tr('ui.1072')}</p>
      <div class="hint" id="identityMeta"></div>
      <div class="hint" id="identityStatus"></div>
      <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="saveIdentity()">${tr('common.save')}</button></div>
    </div>
    <div class="card" id="card-people">
      <div class="card-head"><h2>${tr('ui.1084')}</h2></div>
      <p class="hint">${tr('ui.1085')}</p>
      <div id="peopleList"></div>
      <div class="hint" id="peopleStatus"></div>
      <h3>${tr('ui.1252')}</h3>
      <div id="peopleOthers"></div>
    </div>
    <div class="card" id="card-relationship-events">
      <div class="card-head"><h2>${tr('ui.1111')}</h2></div>
      <p class="hint">${tr('ui.1112')}</p>
      <div id="relationshipEventsList"></div>
      <div class="field-row">
        <label class="field-label" for="relEventPerson">${tr('ui.1114')}</label>
        <select id="relEventPerson"></select>
        <label class="field-label" for="relEventKind">${tr('ui.1115')}</label>
        <select id="relEventKind">
          <option value="thanks">${tr('ui.1120')}</option>
          <option value="apology">${tr('ui.1121')}</option>
          <option value="share_self">${tr('ui.1122')}</option>
          <option value="return_next_day">${tr('ui.1123')}</option>
          <option value="insult_joke">${tr('ui.1124')}</option>
          <option value="insult_real">${tr('ui.1125')}</option>
        </select>
        <button class="btn btn-primary btn-sm" type="button" onclick="createRelationshipEventFromUi()">${tr('ui.1116')}</button>
      </div>
      <div class="hint" id="relEventsStatus"></div>
    </div>
    <div class="card" id="card-identity-proposals">
      <div class="card-head"><h2>${tr('ui.1014')}</h2></div>
      <p class="hint">${tr('ui.1015')}</p>
      <div id="identityProposalList"></div>
    </div>
    <div class="card" id="card-initiative">
      <div class="card-head"><h2>${tr('ui.984')}</h2></div>
      <p class="hint">${tr('ui.985')}</p>
      <div id="initiativeList"></div>
      <div class="field-row">
        <label class="field-label" for="initiativeContent">${tr('ui.990')}</label>
        <input id="initiativeContent" class="w-md" maxlength="160">
        <button class="btn btn-primary btn-sm" type="button" onclick="createInitiativeFromUi()">${tr('ui.991')}</button>
        <button class="btn btn-sm" type="button" onclick="generateInitiativeFromUi()">${tr('ui.986')}</button>
      </div>
    </div>
    </div>
  </section>

  <section class="tab-panel" id="panel-settings" data-panel="settings" role="tabpanel" aria-labelledby="tab-settings" hidden>
    <p class="lead">${tr('ui.194')}</p>
    <div class="btn-row"><button class="btn btn-sm" type="button" onclick="refreshSettingsPage()">${tr('ui.051')}</button></div>
    <div class="settings-group" id="group-daily">
    <h3 class="settings-group-title">${tr('ui.1029')}</h3>
    <div class="card" id="card-locale">
      <div class="card-head"><h2>${tr('settings.locale.title')}</h2></div>
      <div class="field-row">
        <label class="field-label" for="uiLocale">${tr('settings.locale.label')}</label>
        <select id="uiLocale" onchange="changeLocale(this.value)">
          <option value="zh"${locale === 'zh' ? ' selected' : ''}>${tr('settings.locale.zh')}</option>
          <option value="en"${locale === 'en' ? ' selected' : ''}>${tr('settings.locale.en')}</option>
        </select>
      </div>
      <p class="hint">${tr('settings.locale.hint')}</p>
    </div>
    <div class="card" id="card-quiet-organize">
      <div class="card-head"><h2>${tr('ui.195')}</h2></div>
      <div class="notice" id="quietNotice" hidden>
        <b>${tr('ui.196')}</b>
        <p>${tr('ui.197')}</p>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" type="button" onclick="enableQuietOrganize()">${tr('ui.198')}</button>
          <button class="btn btn-sm" type="button" onclick="quietOffFromNotice()">${tr('ui.199')}</button>
        </div>
      </div>
      <details class="fold" id="quietNoticeArchive">
        <summary>${tr('ui.200')}</summary>
        <p class="hint">${tr('ui.201')}</p>
      </details>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="quietEnabled" disabled onchange="saveQuietOrganize(this.checked)"> ${tr('ui.198')}</label>
        <button class="btn btn-sm" type="button" onclick="quietOffFromNotice()">${tr('ui.199')}</button>
      </div>
      <div class="hint" id="quietStatus">${tr('ui.202')}</div>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="embedEnabled" onchange="saveEmbedEnabled(this.checked)"> ${tr('ui.203')}</label>
        <button class="btn btn-sm" type="button" onclick="quietDryRun()">${tr('ui.204')}</button>
        <button class="btn btn-sm" type="button" onclick="quietRunNow()">${tr('ui.205')}</button>
        <button class="btn btn-sm" type="button" onclick="rebuildIndex()">${tr('ui.206')}</button>
      </div>
      <div class="hint">${tr('ui.207')}</div>
      <div class="hint" id="embedStatus">${tr('ui.208')}</div>
      <div class="field-row">
        <label class="field-label" for="turnTailMode">${tr('ui.209')}</label>
        <select id="turnTailMode" aria-label="${tr('ui.304')}" onchange="saveTurnTailMode()">
          <option value="silent">${tr('ui.210')}</option>
          <option value="transparent">${tr('ui.211')}</option>
          <option value="off">${tr('ui.212')}</option>
        </select>
      </div>
      <div class="hint" id="turnTailStatus"></div>
    </div>
    <div class="card" id="card-context">
      <div class="card-head"><h2>${tr('ui.213')}</h2></div>
      <p class="hint">${tr('ui.214')}<b>${tr('ui.215')}</b>${tr('ui.216')}</p>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="contextEnabled" onchange="saveContextSwitch('enabled', this.checked)"> ${tr('ui.217')}</label>
        <label class="check"><input type="checkbox" id="contextAutotag" onchange="saveContextSwitch('autotag', this.checked)"> ${tr('ui.218')}</label>
      </div>
      <div class="notice" id="contextNotice" hidden>
        <b>${tr('ui.219')}</b>
        <p>${tr('ui.220')}<b>${tr('ui.221')}</b>${tr('ui.222')}</p>
        <p>${tr('ui.223')}</p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackContextNotice()">${tr('ui.224')}</button></div>
      </div>
      <div class="hint" id="contextWeights"></div>
      <div class="hint" id="contextStatus">${tr('ui.202')}</div>
      <div class="field-row">
        <button class="btn btn-sm" type="button" onclick="clearAutoContextTags()">${tr('ui.225')}</button>
      </div>
      <details class="fold">
        <summary>${tr('ui.226')}</summary>
        <p class="hint">${tr('ui.227')}<b>${tr('ui.228')}</b>${tr('ui.229')}</p>
        <div id="guardItems" class="hint">${tr('ui.230')}</div>
      </details>
    </div>
    </div>
    <div class="settings-group" id="group-memory">
    <h3 class="settings-group-title">${tr('ui.1030')}</h3>
    <div class="card" id="card-graph-extraction">
      <div class="card-head"><h2>${tr('ui.231')}</h2></div>
      <p class="hint">${tr('ui.232')}<b>${tr('ui.233')}</b>${tr('ui.234')}</p>
      <div class="notice" id="graphNotice" hidden>
        <b>${tr('ui.235')}</b>
        <p id="graphNoticeText"></p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackGraphNotice()">${tr('ui.236')}</button></div>
      </div>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="graphExtractionEnabled" disabled onchange="saveGraphExtractionSwitch(this.checked)"> ${tr('ui.237')}</label>
        <button class="btn btn-sm" type="button" onclick="runGraphExtractNow()">${tr('ui.238')}</button>
      </div>
      <div class="hint" id="graphExtractionStatus">${tr('ui.202')}</div>
      <div class="hint" id="graphExtractionGates"></div>
    </div>
    <div class="card" id="card-processes">
      <div class="card-head"><h2>${tr('ui.239')}</h2></div>
      <div class="notice" id="processesNotice">
        <b>${tr('ui.240')}</b>
        <p>${tr('ui.241')}</p>
        <p>${tr('ui.242')}</p>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" type="button" id="processEnableBtn" onclick="enableProcesses()">${tr('ui.243')}</button>
          <button class="btn btn-sm" type="button" onclick="disableProcesses()">${tr('ui.199')}</button>
        </div>
      </div>
      <details class="fold" id="processesNoticeArchive">
        <summary>${tr('ui.244')}</summary>
        <p class="hint">${tr('ui.241')}</p>
        <p class="hint">${tr('ui.242')}</p>
      </details>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="processesEnabled" disabled onchange="saveProcessesSwitch(this.checked)"> ${tr('ui.245')}</label>
        <label class="check"><input type="checkbox" id="heartbeatEnabled" disabled onchange="saveHeartbeatSwitch(this.checked)"> ${tr('ui.246')}</label>
        <label class="check"><input type="checkbox" id="usedWritebackEnabled" onchange="saveUsedWriteback(this.checked)"> ${tr('ui.247')}</label>
      </div>
      <div class="hint" id="processStatus">${tr('ui.202')}</div>
      <div id="processItems" class="hint"></div>
      <details class="fold">
        <summary>${tr('ui.248')}</summary>
        <p class="hint">${tr('ui.249')}</p>
        <div class="form-grid auth-grid">
          <div class="field"><label class="field-label" for="pAuth">${tr('ui.107')}</label><input id="pAuth" placeholder="${tr('ui.279')}"></div>
          <div class="field"><label class="field-label" for="pSession">${tr('ui.108')}</label><input id="pSession" placeholder="${tr('ui.280')}"></div>
          <div class="field"><label class="field-label" for="pEpoch">${tr('ui.109')}</label><input id="pEpoch" placeholder="${tr('ui.281')}"></div>
          <div class="field span-all"><label class="field-label" for="pTargets">${tr('ui.110')}</label><input id="pTargets" placeholder="${tr('ui.278')}"></div>
        </div>
        <div class="field-row">
          <button class="btn btn-danger btn-sm" type="button" onclick="purgeInferencesFromUi()">${tr('ui.250')}</button>
        </div>
      </details>
    </div>
    <div class="card" id="card-workspace">
      <div class="card-head"><h2>${tr('ui.930')}</h2></div>
      <p class="hint">${tr('ui.931')}</p>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="workspaceEnabled" onchange="saveWorkspaceSwitch(this.checked)"> ${tr('ui.932')}</label>
        <label class="check"><input type="checkbox" id="hintsEnabled" onchange="saveHintsSwitch(this.checked)"> ${tr('ui.933')}</label>
      </div>
      <p class="hint" id="hintsDepNote">${tr('ui.934')}</p>
      <div class="notice" id="hintsNotice" hidden>
        <b>${tr('ui.913')}</b>
        <p>${tr('ui.935')}</p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackHintsNotice()">${tr('ui.936')}</button></div>
      </div>
      <div class="hint" id="workspaceStatus">${tr('ui.202')}</div>
      <div id="workspaceItems" class="hint"></div>
      <div id="workspaceConflicts"></div>
    </div>
    <div class="card" id="card-background-model">
      <div class="card-head"><h2>${tr('ui.911')}</h2></div>
      <p class="hint">${tr('ui.912')}</p>
      <div class="notice" id="backgroundModelNotice" hidden>
        <b>${tr('ui.913')}</b>
        <p id="backgroundModelNoticeText"></p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackBackgroundModelNotice()">${tr('ui.915')}</button></div>
      </div>
      <div class="field-row">
        <label class="field-label" for="backgroundModelMode">${tr('ui.916')}</label>
        <select id="backgroundModelMode" onchange="onBackgroundModelModeChange()">
          <option value="follow-main">${tr('ui.917')}</option>
          <option value="dsh">${tr('ui.918')}</option>
          <option value="off">${tr('ui.919')}</option>
        </select>
        <button class="btn btn-primary btn-sm" type="button" onclick="saveBackgroundModel()">${tr('common.save')}</button>
      </div>
      <div class="form-grid model-grid" id="backgroundModelDshRow" hidden>
        <div class="field"><label class="field-label" for="backgroundModelProvider">${tr('ui.920')}</label><input id="backgroundModelProvider" maxlength="64" placeholder="${tr('ui.921')}"></div>
        <div class="field"><label class="field-label" for="backgroundModelModel">${tr('ui.922')}</label><input id="backgroundModelModel" maxlength="128" placeholder="${tr('ui.923')}"></div>
      </div>
      <p class="hint" id="backgroundModelDshHint" hidden>${tr('ui.928')}</p>
      <div class="hint" id="backgroundModelStatus"></div>
    </div>
    <div class="card" id="card-process-model">
      <div class="card-head"><h2>${tr('ui.948')}</h2></div>
      <p class="hint">${tr('ui.962')}</p>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="processModelEnabled" onchange="saveProcessModelSwitch(this.checked)"> ${tr('ui.950')}</label>
        <button class="btn btn-primary btn-sm" type="button" id="processModelProbeBtn" onclick="runProcessModelProbeFromUi()">${tr('ui.957')}</button>
      </div>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="processModelNarrative" onchange="saveProcessModelPerProcess('narrative', this.checked)"> ${tr('ui.964')}</label>
        <label class="check"><input type="checkbox" id="processModelMetacognition" onchange="saveProcessModelPerProcess('metacognition', this.checked)"> ${tr('ui.965')}</label>
      </div>
      <div class="notice" id="processModelNotice" hidden>
        <b>${tr('ui.913')}</b>
        <p id="processModelNoticeText"></p>
        <div class="btn-row"><button class="btn btn-primary btn-sm" type="button" onclick="ackProcessModelNotice()">${tr('ui.951')}</button></div>
      </div>
      <div class="hint" id="processModelStatus">${tr('ui.202')}</div>
      <div class="hint" id="processModelProbeResult"></div>
    </div>
    <div class="card" id="card-habit-shadows">
      <div class="card-head"><h2>${tr('ui.906')}</h2></div>
      <p class="hint">${tr('ui.907')}</p>
      <div class="field-row">
        <label class="check"><input type="checkbox" id="habitsEnabled" aria-label="${tr('ui.907')}" onchange="saveHabitsSwitch(this.checked)"></label>
      </div>
      <div id="habitShadows" class="hint">${tr('ui.230')}</div>
    </div>
    <div class="card" id="card-candidate-auto-review">
      <div class="card-head"><h2>${tr('ui.1035')}</h2></div>
      <p class="hint">${tr('ui.1040')}</p>
      <div class="field-row">
        <label class="field-label" for="candidateAutoReviewLevel">${tr('ui.1036')}</label>
        <select id="candidateAutoReviewLevel" aria-label="${tr('ui.1036')}" onchange="saveCandidateAutoReview()">
          <option value="off">${tr('ui.1037')}</option>
          <option value="A">${tr('ui.1038')}</option>
          <option value="AB">${tr('ui.1039')}</option>
        </select>
      </div>
    </div>
    <div class="card" id="card-recall-cooldown">
      <div class="card-head"><h2>${tr('ui.1044')}</h2></div>
      <p class="hint">${tr('ui.1045')}</p>
      <div class="field-row">
        <label class="field-label" for="recallCooldownHours">${tr('ui.1046')}</label>
        <select id="recallCooldownHours" aria-label="${tr('ui.1046')}" onchange="saveRecallCooldown()">
          <option value="0">${tr('ui.1047')}</option>
          <option value="6">${tr('ui.1048')}</option>
          <option value="24">${tr('ui.1049')}</option>
          <option value="72">${tr('ui.1050')}</option>
        </select>
      </div>
    </div>
    <div class="card" id="card-recall-quality">
      <div class="card-head"><h2>${tr('ui.1064')}</h2></div>
      <p class="hint">${tr('ui.1065')}</p>
      <label class="check"><input type="checkbox" id="recallNoiseGate" onchange="saveRecallQuality()"> ${tr('ui.1066')}</label>
      <label class="check"><input type="checkbox" id="recallAllowUncertain" onchange="saveRecallQuality()"> ${tr('ui.1067')}</label>
      <label class="check"><input type="checkbox" id="recallMmr" onchange="saveRecallQuality()"> ${tr('ui.1101')}</label>
      <label class="check"><input type="checkbox" id="recallRecentDecay" onchange="saveRecallQuality()"> ${tr('ui.1102')}</label>
      <label class="check"><input type="checkbox" id="emotionMemoryBoost" onchange="saveEmotionMemoryBoost()"> ${tr('ui.1128')}</label>
      <p class="hint">${tr('ui.1129')}</p>
      <div class="field-row">
        <label class="field-label" for="recallShortCueFloor">${tr('ui.1068')}</label>
        <input type="number" id="recallShortCueFloor" min="0.5" max="0.99" step="0.01" value="0.62" class="w-xs" onchange="saveRecallQuality()">
        <label class="field-label" for="recallShortCueChars">${tr('ui.1069')}</label>
        <input type="number" id="recallShortCueChars" min="1" max="40" step="1" value="8" class="w-xs" onchange="saveRecallQuality()">
      </div>
      <div class="field-row">
        <label class="field-label" for="recallSemanticOnlyFloor">${tr('ui.1261')}</label>
        <input type="number" id="recallSemanticOnlyFloor" min="0" max="1" step="0.01" value="0.82" class="w-xs" onchange="saveRecallQuality()">
        <label class="field-label" for="recallRelativeGate">${tr('ui.1262')}</label>
        <input type="number" id="recallRelativeGate" min="0" max="1" step="0.01" value="0" class="w-xs" onchange="saveRecallQuality()">
      </div>
      <label class="check"><input type="checkbox" id="recallCooldownHighSimOverride" onchange="saveRecallQuality()"> ${tr('ui.1263')}</label>
    </div>
    <div class="card" id="card-recall-governance">
      <div class="card-head"><h2>${tr('ui.1234')}</h2></div>
      <p class="hint">${tr('ui.1235')}</p>
      <label class="check"><input type="checkbox" id="recallWorkMode" onchange="saveRecallGovernance()"> ${tr('ui.1236')}</label>
      <div class="field-row">
        <label class="field-label" for="recallSessionBudgetChars">${tr('ui.1237')}</label>
        <input type="number" id="recallSessionBudgetChars" min="0" max="200000" step="100" value="4000" class="w-xs" onchange="saveRecallGovernance()">
      </div>
      <label class="check"><input type="checkbox" id="recallPullTool" onchange="saveRecallGovernance()"> ${tr('ui.1238')}</label>
      <p class="hint">${tr('ui.1239')}</p>
    </div>
    <div class="card" id="card-session-memory-modes">
      <div class="card-head"><h2>${tr('ui.1240')}</h2></div>
      <p class="hint">${tr('ui.1241')}</p>
      <div id="sessionMemoryModesList"></div>
      <div class="hint" id="sessionMemoryModesStatus"></div>
    </div>
    </div>
    <div class="settings-group" id="group-advanced">
    <h3 class="settings-group-title">${tr('ui.1032')}</h3>
    <details class="fold" id="settingsToken">
      <summary>${tr('ui.1033')}</summary>
      <h4 class="fold-sub">${tr('ui.253')}</h4>
      <p class="hint">${tr('ui.254')}</p>
      <div class="token-row">
        <span class="token-label">${tr('ui.255')}</span>
        <code id="tokenText" class="token"></code>
        <button class="btn" type="button" onclick="copyToken()">${tr('ui.256')}</button>
      </div>
      <p class="hint">${tr('ui.257')}</p>
      <h4 class="fold-sub">${tr('ui.258')}</h4>
      <p class="hint">${tr('ui.259')} <code>${tr('ui.260')}</code> ${tr('ui.261')} <code>LIFE_UI_TOKEN</code> ${tr('ui.262')} <code>x-life-ui-token</code> ${tr('ui.263')}</p>
      <h4 class="fold-sub">${tr('ui.264')}</h4>
      <p class="hint">${tr('ui.265')}<code id="settingsDb">—</code>${tr('ui.266')}</p>
      <h4 class="fold-sub">${tr('ui.267')}</h4>
      <p class="hint">${tr('ui.268')}</p>
      <h4 class="fold-sub">${tr('ui.269')}</h4>
      <p class="hint">${tr('ui.270')}</p>
    </details>
    </div>
  </section>${docsPanelMarkup(locale)}${graphPanelMarkup(locale)}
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
const I18N_LOCALE = ${JSON.stringify(pageLocale)};
const I18N = ${JSON.stringify(pageMessages).replace(/</g, '\\u003c')};
function T(key, params) {
  let text = Object.prototype.hasOwnProperty.call(I18N, key) ? I18N[key] : key;
  if (params && typeof params === 'object') {
    text = String(text).replace(/\\{(\\w+)\\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
    });
  }
  return text;
}
const TOKEN = ${tokenLiteral};
// v1.0 FR-43 / audit UX P1-2: enum → Chinese maps come from context.mjs so
// the page and the API share one source of truth (state / time_band values).
const CONTEXT_STATE_LABELS = ${JSON.stringify(pageStateLabels)};
const CONTEXT_TIME_BAND_LABELS = ${JSON.stringify(pageTimeBandLabels)};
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
function clearOut() { out.textContent = T('ui.305') }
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
    + (error && error.hint ? T('ui.306') + error.hint : '');
}
document.getElementById('tokenText').textContent = TOKEN;
async function copyToken() {
  // Receipt is the toast only: a copied-token note must not sit forever in the
  // raw JSON result box (it is not an operation result), and the toast fades.
  try { await navigator.clipboard.writeText(TOKEN); flash(T('ui.307'), 'ok') }
  catch (error) { show(T('ui.308')); flash(T('ui.309'), 'danger') }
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
      flash(T('ui.310') + message + code + (data && data.hint ? T('ui.306') + data.hint : ''), 'danger');
    } else {
      flash(T('ui.311') + path, 'ok');
    }
    return data;
  } catch (error) {
    flash(T('ui.312'), 'danger');
    // Audit v1.0 (UX P2-10): raw network/SyntaxError messages can carry paths
    // or internals — log them, show fixed Chinese copy to the owner.
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('life-ui request failed:', error);
    }
    show(T('ui.313'));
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
  if (s.ok === false) { conn.className = 'badge badge-danger'; conn.textContent = T('ui.314') }
  else { conn.className = 'badge badge-ok'; conn.textContent = T('ui.315') }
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
    ['episodes', T('ui.316')], ['encoding_candidates', T('ui.317')], ['diary_entries', T('ui.318')],
    ['reflections', T('ui.319')], ['self_state_versions', T('ui.320')], ['prospective_items', T('ui.321')], ['recall_traces', T('ui.322')],
    ['relationships', T('ui.323')], ['affect_markers', T('ui.324')], ['relationship_evidence', T('ui.325')], ['process_runs', T('ui.326')],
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
  if (chips.childNodes.length === 0) chips.appendChild(el('span', 'muted small', T('ui.327')));
  document.getElementById('statSelf').textContent = s.selfState ? s.selfState : T('ui.328');
  const pending = s.retryPending && typeof s.retryPending === 'object'
    ? Number(s.retryPending.count || 0) : Number(s.retryPending || 0);
  const retryBadge = document.getElementById('retryBadge');
  if (pending > 0) {
    retryBadge.hidden = false;
    retryBadge.textContent = T('ui.329') + pending;
    const chip = el('span', 'chip chip-warn', T('ui.329') + pending);
    chip.title = T('ui.330');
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
  if (status === 'succeeded') return T('ui.331');
  if (status === 'failed') return T('ui.332');
  if (status === 'fallback') return T('ui.333');
  if (status === 'running') return T('ui.334');
  return status ? String(status) : T('ui.335');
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
  if (!Number.isFinite(at) || at <= 0) return T('ui.336');
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return localDateKey(at) === localDateKey(yesterday.getTime()) ? T('ui.337') : T('ui.338') + localDateKey(at);
}
function embedStatusText(status) {
  if (status === 'ready') return T('ui.339');
  if (status === 'rebuilding') return T('ui.340');
  if (status === 'rebuild_required') return T('ui.341');
  if (status === 'disabled') return T('ui.342');
  return status ? String(status) : T('ui.343');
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
      [T('ui.344'), backup.lastAt ? fmtTime(backup.lastAt) + (backup.ok === false ? T('ui.345') : '') : T('ui.343')],
      [T('ui.346'), budget.calls === null || budget.calls === undefined ? T('ui.343') : (T('ui.347') + budget.calls + ' / ' + (budget.cap === null || budget.cap === undefined ? T('ui.343') : budget.cap) + T('ui.348'))],
      [T('ui.349'), selfState.tokens === null || selfState.tokens === undefined ? ('— / ' + (selfState.cap || T('ui.343'))) : (selfState.tokens + ' / ' + selfState.cap)],
      [T('ui.350'), traces.pendingAudit === null || traces.pendingAudit === undefined ? T('ui.343') : String(traces.pendingAudit)],
      [T('ui.351'), quiet.lastStatus ? quietStatusText(quiet.lastStatus) : T('ui.335')],
      [T('ui.352'), typeof processes.enabled === 'boolean' ? (processes.enabled ? T('ui.353') : T('ui.354')) : T('ui.343')],
      [T('ui.355'), heartbeat.lastTickAt ? fmtTime(heartbeat.lastTickAt) + (heartbeat.ok === false ? T('ui.356') : '') + (heartbeat.nextBucket ? T('ui.357') + fmtTime(heartbeat.nextBucket) : '') : T('ui.343')],
      [T('ui.358'), usageSignal.signalsToday === null || usageSignal.signalsToday === undefined ? T('ui.343') : String(usageSignal.signalsToday)],
      [T('ui.359') + (coverage === null ? T('ui.343') : coverage), embed.status ? embedStatusText(embed.status) : T('ui.343')],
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
        quietLine = T('ui.360');
      } else if (quiet.newKept !== null && quiet.newKept !== undefined && data.sleep && data.sleep.receipt) {
        quietLine = quietRunLabel(quiet.lastRunAt) + T('ui.361') + quiet.newKept + T('ui.362') + (quiet.archived === null || quiet.archived === undefined ? 0 : quiet.archived) + T('ui.363');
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
        quietOffBtn.textContent = T('ui.364');
        quietOffBtn.onclick = function () { quietOffFromNotice(); };
        quietBox.appendChild(quietOffBtn);
      }
    }
    const goalsBox = document.getElementById('healthGoals');
    if (goalsBox) {
      clearNode(goalsBox);
      const goals = data.goals && Array.isArray(data.goals.items) ? data.goals.items : [];
      if (goals.length > 0) {
        goalsBox.appendChild(el('b', null, T('ui.365')));
        goalsBox.appendChild(document.createTextNode(goals.map(function (g) { return g.content; }).join(T('punct.semicolon'))));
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
        noticeBox.textContent = T('ui.366');
      } else {
        noticeBox.hidden = true;
        noticeBox.textContent = '';
      }
    }
  } catch (error) {
    clearNode(strip);
    strip.appendChild(el('span', 'muted small', T('ui.367') + errorText(error)));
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
  if (item.type === 'memory_entry') return item.tier === 'core' ? T('ui.368') : T('ui.369');
  return T('ui.370');
}
// Audit v1.0 UX P1-2: an evidence/source row shows a Chinese kind, not the
// stored role / enum token (user, episode, ...).
function sourceKindLabel(kind) {
  const map = {
    user: T('ui.371'), assistant: 'AI', system: T('ui.372'), episode: T('ui.373'), diary: T('ui.318'),
    reflection: T('ui.319'), sleep: T('ui.351'), import: T('ui.374'), memory_entry: T('ui.369'),
  };
  return map[kind] || T('ui.375');
}
function renderEntryCard(item, box) {
  const card = el('article', 'item');
  const meta = el('div', 'item-meta');
  meta.appendChild(el('span', 'item-id', entrySourceText(item)));
  meta.appendChild(el('span', null, (item.kind || T('ui.376')) + ' · ' + fmtTime(item.created_at)));
  if (item.core) meta.appendChild(badge(T('ui.377'), 'info'));
  // v1.0 batch 2: neutral guard badge (never the internal policy name).
  // Audit v1.0 UX P2-13: private and never_mention are different promises
  // — say which one the owner actually chose.
  if (item.guard_policy) {
    meta.appendChild(badge(item.guard_policy === 'private' ? T('ui.378') : T('ui.379'), 'muted'));
  }
  // FR-46: group names are a display label only (never a recall gate).
  if (Array.isArray(item.groups)) {
    for (const group of item.groups) meta.appendChild(badge(T('ui.380') + group.name, 'muted'));
  }
  card.appendChild(meta);
  card.appendChild(el('div', 'item-content', item.content));
  if (item.type === 'memory_entry') {
    const sources = Number(item.source_count || 0);
    const strength = Math.max(0, Math.min(1, Number(item.strength || 0)));
    const bar = el('div', 'hint', T('ui.381') + sources + T('ui.382') + '▮'.repeat(Math.round(strength * 8)) + '▯'.repeat(8 - Math.round(strength * 8)));
    card.appendChild(bar);
    const actions = el('div', 'item-actions');
    const detailBtn = el('button', 'btn btn-sm', T('ui.383'));
    detailBtn.type = 'button';
    detailBtn.addEventListener('click', function () { showEntryDetail(item.id, card) });
    actions.appendChild(detailBtn);
    card.appendChild(actions);
  } else {
    for (const c of item.corrections || []) {
      const corr = el('div', 'correction');
      corr.appendChild(badge(c.source === 'external' ? T('ui.384') : T('ui.385'), c.source === 'external' ? 'info' : 'muted'));
      corr.appendChild(document.createTextNode(' ' + correctionLine(c)));
      card.appendChild(corr);
    }
    if ((item.corrections || []).length > 0) {
      const actions = el('div', 'item-actions');
      const revertBtn = el('button', 'btn btn-sm', T('ui.386'));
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
      holder.appendChild(el('b', null, T('ui.387')));
      for (const rev of chain) {
        holder.appendChild(el('div', null, T('ui.388') + rev.content + T('ui.389') + (data.entry ? data.entry.content : '') + T('punct.parenOpen') + fmtTime(rev.superseded_at) + T('punct.parenClose')));
      }
    }
    const change = data.change || {};
    if (change.previous_redacted) holder.appendChild(el('div', null, T('ui.390')));
    else if (change.previous) holder.appendChild(el('div', null, T('ui.391') + change.previous.content + T('ui.392') + (change.current ? change.current.content : '') + T('ui.393') + (change.evidence_count || 0) + T('ui.394')));
    if ((data.revision_chain || []).length === 0 && !change.previous && !change.previous_redacted) holder.appendChild(el('div', null, T('ui.395')));
    const sources = Array.isArray(data.sources) ? data.sources : [];
    holder.appendChild(el('div', null, T('ui.396') + sources.length + T('ui.397') + (data.derivation === 'derived_summary' ? T('ui.398') : '')));
    // v2.20: a sleep-derived gist is never recalled until the owner pins it.
    if (data.derivation === 'derived_summary') {
      const pinRow = el('div', 'hint');
      pinRow.appendChild(document.createTextNode(T('ui.1052') + ' '));
      const pinBtn = el('button', 'btn btn-sm', T('ui.1051'));
      pinBtn.type = 'button';
      pinBtn.addEventListener('click', function () {
        pinBtn.disabled = true;
        call('/api/memory-entries/' + encodeURIComponent(id) + '/pin', 'POST', {}).then(function (res) {
          pinBtn.disabled = false;
          if (res && res.ok) showEntryDetail(id, card);
        });
      });
      pinRow.appendChild(pinBtn);
      holder.appendChild(pinRow);
    }
    // v0.9 FR-35 owner source panel: collapsed by default; click to expand the
    // original text. Source kinds/dates only — no bare ids are rendered.
    for (const src of sources) {
      const box = el('details', 'hint');
      const label = sourceKindLabel(src.kind) + ' · ' + fmtTime(src.date) + (src.corrected ? T('ui.399') : '');
      box.appendChild(el('summary', null, label));
      box.appendChild(el('div', null, src.content === null || src.content === undefined ? T('ui.400') : String(src.content)));
      holder.appendChild(box);
    }
    const entry = data.entry || {};
    if (Number(entry.usage_signal_count || 0) > 0) {
      holder.appendChild(el('div', null, T('ui.401') + Number(entry.usage_signal_count) + T('ui.348') + (entry.last_usage_signal_at ? T('ui.402') + fmtTime(entry.last_usage_signal_at) : '')));
    }
    // v1.0 batch 2 (FR-41/43/44/45): tags, "为什么想起", guard, correction.
    const tags = Array.isArray(data.tags) ? data.tags : [];
    const tagBox = el('div', 'hint');
    tagBox.appendChild(el('b', null, T('ui.403')));
    // FR-43 / audit v1.0 UX P1-3: only when the context switch is on AND this
    // entry was actually hit by a recall trace (contextScore + dims). No trace
    // hit means no explanation line at all.
    const contextHit = (data.context && data.context.enabled === true && data.context.hit
      && Array.isArray(data.context.hit.dims) && data.context.hit.dims.length > 0)
      ? data.context.hit : null;
    if (contextHit) {
      const why = contextWhyText(contextHit);
      if (why) tagBox.appendChild(el('div', null, T('ui.404') + why));
    }
    if (tags.length === 0) tagBox.appendChild(el('div', null, T('ui.405')));
    for (const tag of tags) {
      const row = el('div', null);
      row.appendChild(document.createTextNode(contextDimLabel(tag.dim) + T('punct.colon') + contextTagValueLabel(tag) + ' '));
      row.appendChild(badge(contextTagSourceLabel(tag.source), tag.source === 'owner' ? 'info' : 'muted'));
      row.appendChild(document.createTextNode(' '));
      const btn = el('button', 'btn btn-sm', tag.state === 'active' ? T('ui.406') : T('ui.407'));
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
    const dimLabel = el('label', 'field-label', T('ui.408'));
    dimLabel.htmlFor = 'tagDim-' + tagFormSafe;
    const valLabel = el('label', 'field-label', T('ui.409'));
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
    valInput.placeholder = T('ui.410');
    valInput.maxLength = 40;
    const addBtn = el('button', 'btn btn-sm', T('ui.411'));
    addBtn.type = 'button';
    addBtn.addEventListener('click', function () {
      const v = String(valInput.value || '').trim();
      if (!v) { flash(T('ui.412'), 'danger'); return; }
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
    scoreDetails.appendChild(el('summary', null, T('ui.413')));
    scoreDetails.appendChild(el('div', null, T('ui.414')));
    tagBox.appendChild(scoreDetails);
    holder.appendChild(tagBox);
    const guardBox = el('div', 'hint');
    guardBox.appendChild(el('b', null, T('ui.415')));
    if (data.guard) {
      guardBox.appendChild(el('div', null, T('ui.416') + (data.guard.policy === 'private' ? T('ui.417') : T('ui.418')) + T('ui.419')));
    } else {
      // FR-45 / audit v1.0 UX P1-1: setting a guard is a light confirmation.
      // The first click only arms the button (no request) and the confirm
      // label says 「不删原文」; the second click sends confirmed:true.
      // Revoking a guard still goes through C-08 (revokeGuardFromUi).
      const guardChoices = [
        { policy: 'never_mention', idle: T('ui.418'), confirm: T('ui.420'), done: T('ui.421') },
        { policy: 'private', idle: T('ui.417'), confirm: T('ui.422'), done: T('ui.423') },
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
    guardBox.appendChild(el('div', null, T('ui.424')));
    holder.appendChild(guardBox);
    const corrBox = el('div', 'hint');
    corrBox.appendChild(el('b', null, T('ui.425')));
    const corrInput = el('textarea');
    corrInput.value = String(entry.content || '');
    corrInput.rows = 2;
    corrInput.style.width = '100%';
    const corrBtn = el('button', 'btn btn-sm', T('ui.426'));
    corrBtn.type = 'button';
    corrBtn.addEventListener('click', function () {
      const next = String(corrInput.value || '').trim();
      if (!next) { flash(T('ui.427'), 'danger'); return; }
      corrBtn.disabled = true;
      call('/api/memory-entries/' + encodeURIComponent(id) + '/correct', 'POST', { content: next, reason: T('ui.425') }).then(function (res) {
        corrBtn.disabled = false;
        if (res && res.ok) {
          flash(T('ui.428'), 'ok');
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
    const failed = el('div', 'hint entry-detail', T('ui.429') + errorText(error));
    card.__entryDetail = failed;
    card.appendChild(failed);
  }
}
async function peekCandidates() {
  const empty = document.getElementById('entryEmpty');
  if (!empty) return;
  clearNode(empty);
  empty.appendChild(el('div', 'hint', T('ui.430')));
  try {
    const data = await getJson('/api/candidates?status=candidate&limit=10&sort=confidence');
    clearNode(empty);
    empty.appendChild(el('div', 'hint', T('ui.431')));
    for (const item of (data.items || [])) {
      const card = el('article', 'item');
      card.appendChild(el('div', 'item-content', item.content));
      const tierText = item.auto_tier === 'A' ? T('ui.1041') : (item.auto_tier === 'B' ? T('ui.1042') : T('ui.1043'));
      card.appendChild(el('div', 'hint', T('ui.432') + (item.confidence ?? '—') + T('ui.433') + (kindLabel(item.kind) || T('ui.376')) + ' · ' + fmtTime(item.created_at) + ' · ' + tierText));
      const btn = el('button', 'btn btn-sm', T('ui.434'));
      btn.type = 'button';
      btn.addEventListener('click', function () {
        call('/api/candidate/status', 'POST', { id: item.id, status: 'promoted' }).then(function () { loadEntries(); });
      });
      card.appendChild(btn);
      empty.appendChild(card);
    }
    if (!data.items || data.items.length === 0) empty.appendChild(el('div', 'hint', T('ui.435')));
    peekCandidatesOpen = true;
  } catch (error) {
    clearNode(empty);
    empty.appendChild(el('div', 'hint', T('ui.436') + errorText(error)));
  }
}
async function loadEntries() {
  const box = document.getElementById('entryCards');
  const empty = document.getElementById('entryEmpty');
  const filter = document.getElementById('entryFilter');
  const groupFilter = document.getElementById('entryGroupFilter');
  if (!box) return;
  const kind = filter ? filter.value : 'all';
  const group = groupFilter ? groupFilter.value : '';
  const groupQuery = group ? '&group=' + encodeURIComponent(group) : '';
  const showTools = document.getElementById('entryShowTools');
  const toolsQuery = showTools && showTools.checked ? '&tools=1' : '';
  clearNode(box);
  if (empty) clearNode(empty);
  let loadFailure = null;
  try {
    let items = [];
    if (kind === 'memory_entry' || kind === 'all') {
      const data = await getJson('/api/memory-entries?limit=20&offset=0' + groupQuery).catch(function (error) { loadFailure = error; return null; });
      if (data && Array.isArray(data.items)) items = items.concat(data.items.map(function (e) { return Object.assign({ type: 'memory_entry' }, e); }));
    }
    if (kind === 'episode' || kind === 'all') {
      const data = await getJson('/api/memories?limit=10&offset=0' + groupQuery + toolsQuery).catch(function (error) { loadFailure = error; return null; });
      if (data && Array.isArray(data.items)) items = items.concat(data.items.map(function (e) { return { type: 'episode', id: e.id, content: e.content, created_at: e.created_at, corrections: e.corrections || [], groups: e.groups || [] }; }));
    }
    for (const item of items) renderEntryCard(item, box);
    // A failed read must not masquerade as "这里还没有长期记忆" — keep the
    // partial rows (if any) and say the load failed.
    if (loadFailure && empty) empty.appendChild(el('div', null, T('ui.437') + errorText(loadFailure)));
    if (loadFailure) return;
    if (kind !== 'episode' && items.filter(function (i) { return i.type === 'memory_entry'; }).length === 0 && empty) {
      empty.appendChild(el('div', null, T('ui.438')));
      const peek = el('button', 'btn btn-sm', T('ui.439'));
      peek.type = 'button';
      peek.addEventListener('click', peekCandidates);
      empty.appendChild(peek);
    }
    if (kind === 'all' && items.length === 0 && empty) empty.appendChild(el('div', null, T('ui.440')));
  } catch (error) {
    if (empty) empty.appendChild(el('div', null, T('ui.437') + errorText(error)));
  }
}
/* ---- FR-46 / C-20: management groups (list filter / export scope / delete
   unit only; never a recall gate, no active switch) ---- */
let groupListCache = [];
let groupEntryChoices = [];
function syncGroupSelects() {
  for (const id of ['entryGroupFilter', 'memoryGroupFilter', 'exportGroup']) {
    const select = document.getElementById(id);
    if (!select) continue;
    const current = select.value;
    clearNode(select);
    const all = el('option', null, id === 'exportGroup' ? T('ui.441') : T('ui.442'));
    all.value = '';
    select.appendChild(all);
    for (const group of groupListCache) {
      const option = el('option', null, group.name + T('punct.parenOpen') + (Number(group.member_count) || 0) + T('ui.443'));
      option.value = group.id;
      select.appendChild(option);
    }
    select.value = groupListCache.some(function (group) { return group.id === current; }) ? current : '';
  }
}
function groupMemberLabel(member) {
  const kind = member.owner_kind === 'memory_entry' ? T('ui.369') : (member.owner_kind === 'episode' ? T('ui.370') : T('ui.444'));
  return kind + ' · ' + (member.preview ? String(member.preview) : T('ui.445')) + (member.live === false ? T('ui.446') : '');
}
function groupAuthFields() {
  const epochRaw = value('groupEpoch');
  const payload = { authorizationRef: value('groupAuth'), sessionRef: value('groupSession'), epoch: epochRaw === '' ? null : Number(epochRaw) };
  const targetsRaw = value('groupTargets');
  if (targetsRaw) payload.targets = targetsRaw.split(',').map(function (s) { return s.trim() }).filter(Boolean);
  return payload;
}
/* Audit v1.0.1 P1-1: a group delete must name targets that cover the whole
   group, so the page computes them from the live members instead of sending
   an under-scoped request. A group-bound C-08 grant still lets the owner type
   its own targets into the field above (those win when present). */
function groupDeleteTargets(group) {
  const members = (group && Array.isArray(group.members)) ? group.members.filter(function (m) { return m.live !== false; }) : [];
  if (members.length === 0) return [group && group.id ? 'group:' + group.id : ''].filter(Boolean);
  const targets = new Set();
  for (const member of members) {
    if (member.owner_kind === 'memory_entry') targets.add(member.owner_id);
    else if (member.owner_kind === 'episode') { targets.add(member.owner_id); targets.add('episode:' + member.owner_id); }
    else if (member.owner_kind === 'entity') { targets.add(member.owner_id); targets.add('entity:' + member.owner_id); }
  }
  return Array.from(targets);
}
/* Resolve the targets a group delete must send for the named C-08 grant:
   - unbound grant (no targets) -> send none (a bound request would be refused);
   - grant names the group itself -> send that group target;
   - grant covers every live member target -> send them all;
   - anything else -> { error: true } (the page refuses before sending). */
async function resolveGroupDeleteTargets(group, authorizationRef, memberTargets) {
  let grant = null;
  try {
    const data = await getJson('/api/expressions?limit=200');
    const list = (data && Array.isArray(data.authorizations)) ? data.authorizations : [];
    grant = list.find(function (x) { return x && x.id === authorizationRef; }) || null;
  } catch (error) { grant = null; }
  if (!grant) return null;
  const granted = Array.isArray(grant.targets) ? grant.targets.filter(function (t) { return typeof t === 'string' && t.length > 0; }) : [];
  if (granted.length === 0) return null;
  const groupSelf = [group.id, 'group:' + group.id].find(function (t) { return granted.indexOf(t) !== -1; });
  if (groupSelf) return [groupSelf];
  const coversMembers = memberTargets.length > 0 && memberTargets.every(function (t) { return granted.indexOf(t) !== -1; });
  if (coversMembers) return memberTargets.slice();
  return { error: true };
}
function renderGroups() {
  const box = document.getElementById('groupCards');
  if (!box) return;
  clearNode(box);
  if (groupListCache.length === 0) {
    box.appendChild(el('div', 'hint', T('ui.447')));
    return;
  }
  for (const group of groupListCache) {
    const card = el('article', 'item');
    const meta = el('div', 'item-meta');
    meta.appendChild(el('span', 'item-id', group.name));
    meta.appendChild(el('span', null, T('ui.448') + (Number(group.member_count) || 0) + T('ui.363')));
    card.appendChild(meta);
    for (const member of (group.members || [])) {
      const row = el('div', 'hint', groupMemberLabel(member));
      if (member.live !== false) {
        row.appendChild(document.createTextNode(' '));
        const rm = el('button', 'btn btn-sm', T('ui.449'));
        rm.type = 'button';
        rm.addEventListener('click', function () { removeGroupItem(group.id, member.owner_kind, member.owner_id); });
        row.appendChild(rm);
      }
      card.appendChild(row);
    }
    if (groupEntryChoices.length > 0) {
      const addRow = el('div', 'field-row');
      const select = el('select');
      select.setAttribute('aria-label', T('ui.450') + group.name + T('ui.451'));
      for (const entry of groupEntryChoices) {
        const option = el('option', null, (String(entry.content || '').slice(0, 60) || entry.id));
        option.value = entry.id;
        select.appendChild(option);
      }
      const add = el('button', 'btn btn-sm', T('ui.452'));
      add.type = 'button';
      add.addEventListener('click', function () { addGroupItem(group.id, select.value); });
      addRow.appendChild(select);
      addRow.appendChild(add);
      card.appendChild(addRow);
    }
    const delRow = el('div', 'field-row');
    const del = el('button', 'btn btn-sm btn-danger', T('ui.453'));
    del.type = 'button';
    del.addEventListener('click', function () { groupDeleteArmed(group, del); });
    delRow.appendChild(del);
    card.appendChild(delRow);
    box.appendChild(card);
  }
}
async function groupDeleteArmed(group, button) {
  if (button.getAttribute('data-armed') !== '1') {
    button.setAttribute('data-armed', '1');
    const count = (group && Array.isArray(group.members)) ? group.members.filter(function (m) { return m.live !== false; }).length : 0;
    button.textContent = T('ui.454', { name: group.name, count: count });
    const previous = button.parentNode ? button.parentNode.querySelector('.group-delete-cancel') : null;
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    const cancel = el('button', 'btn btn-sm group-delete-cancel', T('ui.775'));
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      button.removeAttribute('data-armed');
      button.textContent = T('ui.453');
      if (cancel.parentNode) cancel.parentNode.removeChild(cancel);
    });
    if (button.parentNode) button.parentNode.appendChild(cancel);
    return;
  }
  const fields = groupAuthFields();
  if (!fields.authorizationRef || !fields.sessionRef || fields.epoch === null || !Number.isFinite(fields.epoch)) {
    flash(T('ui.455'), 'danger');
    return;
  }
  if (!Array.isArray(fields.targets) || fields.targets.length === 0) {
    const memberTargets = groupDeleteTargets(group);
    let resolved = null;
    try { resolved = await resolveGroupDeleteTargets(group, fields.authorizationRef, memberTargets); } catch (error) { resolved = null; }
    if (resolved && resolved.error) {
      flash(T('groups.deleteTargetsUncovered'), 'danger');
      button.removeAttribute('data-armed');
      button.textContent = T('ui.453');
      return;
    }
    if (Array.isArray(resolved) && resolved.length > 0) fields.targets = resolved;
  }
  button.disabled = true;
  call('/api/groups/' + encodeURIComponent(group.id), 'DELETE', fields).then(function (data) {
    if (data && data.ok) {
      loadEntries(); loadMemories(); loadGroups();
    } else {
      button.disabled = false;
      button.removeAttribute('data-armed');
      button.textContent = T('ui.453');
    }
  }).catch(function () { button.disabled = false; });
}
async function loadGroups() {
  try {
    const data = await getJson('/api/groups');
    groupListCache = (data && Array.isArray(data.items)) ? data.items : [];
  } catch (error) {
    groupListCache = [];
    flash(T('ui.456') + errorText(error), 'danger');
  }
  try {
    const entries = await getJson('/api/memory-entries?limit=100');
    groupEntryChoices = (entries && Array.isArray(entries.items)) ? entries.items : [];
  } catch (error) { groupEntryChoices = []; }
  syncGroupSelects();
  renderGroups();
}
function createGroupUi() {
  const name = value('groupName');
  if (!name) { flash(T('ui.457'), 'danger'); return; }
  call('/api/groups', 'POST', { name: name }).then(function (data) {
    if (data && data.ok) {
      const input = document.getElementById('groupName');
      if (input) input.value = '';
      loadGroups();
    }
  });
}
function addGroupItem(groupId, entryId) {
  if (!entryId) { flash(T('ui.458'), 'danger'); return; }
  call('/api/groups/' + encodeURIComponent(groupId) + '/items', 'POST', { ownerKind: 'memory_entry', ownerId: entryId }).then(function (data) {
    if (data && data.ok) { loadGroups(); loadEntries(); loadMemories(); }
  });
}
function removeGroupItem(groupId, ownerKind, ownerId) {
  call('/api/groups/' + encodeURIComponent(groupId) + '/items', 'DELETE', { ownerKind: ownerKind, ownerId: ownerId }).then(function (data) {
    if (data && data.ok) { loadGroups(); loadEntries(); loadMemories(); }
  });
}
function exportGroupPackage() {
  const group = value('exportGroup');
  call('/api/export/package', 'POST', group ? { group: group } : {}).then(function (data) {
    if (data && data.ok) {
      flash(T('ui.459') + (data.destination || T('ui.460')) + T('ui.461') + (data.group ? data.group.name : T('ui.462')) + T('punct.parenClose'), 'ok');
    }
  });
}
async function loadHabitShadows() {
  const box = document.getElementById('habitShadows');
  if (!box) return;
  try {
    const data = await getJson('/api/habits');
    const items = Array.isArray(data && data.items) ? data.items : [];
    clearNode(box);
    if (items.length === 0) { box.appendChild(el('div', null, T('ui.910'))); return; }
    for (const item of items) {
      const strength = Math.round(Number(item.strength || 0) * 100);
      const hidden = item.evidenceState !== 'active';
      const label = hidden
        ? (item.evidenceState === 'guarded' ? T('ui.905') : T('ui.904'))
        : ((item.cue || T('ui.464')) + ' → ' + (item.action || T('ui.464')));
      const resultText = item.result
        ? T('ui.902', { outcome: item.result.outcome || T('ui.903'), evidenceCount: item.result.evidenceCount })
        : T('ui.903');
      const wrap = el('div', 'habit-row');
      wrap.appendChild(el('div', 'hint',
        label + T('ui.465') + strength + '%' + ' · ' + resultText
        + T('ui.466') + (Number(item.successCount) || 0) + T('ui.348')
        + T('ui.467') + (Number(item.failureCount) || 0) + T('ui.348')
        + T('ui.467') + (Number(item.correctedCount) || 0) + T('ui.348')
        + (item.lastUsedAt ? T('ui.402') + fmtTime(item.lastUsedAt) : '')));
      if (item.id) {
        const row = el('div', 'btn-row');
        // Design §3.4/§3.5: non-active rows (insufficient / guarded) show only
        // the placeholder, counts and the owner clear button — never the
        // "wrong" / "did not happen" corrections (guarded: clear is the only
        // action).
        if (!hidden) {
          const wrong = el('button', 'btn btn-sm', T('ui.908'));
          wrong.type = 'button';
          wrong.addEventListener('click', function () { correctHabit(item.id, 'wrong'); });
          const missed = el('button', 'btn btn-sm', T('ui.909'));
          missed.type = 'button';
          missed.addEventListener('click', function () { correctHabit(item.id, 'missed'); });
          row.appendChild(wrong);
          row.appendChild(missed);
        }
        if (habitConfirmId === item.id) {
          const confirm = el('button', 'btn btn-danger btn-sm', T('ui.761'));
          confirm.type = 'button';
          confirm.addEventListener('click', function () { clearHabit(item.id); });
          const cancel = el('button', 'btn btn-sm', T('ui.775'));
          cancel.type = 'button';
          cancel.addEventListener('click', function () { habitConfirmId = null; loadHabitShadows(); });
          row.appendChild(confirm);
          row.appendChild(cancel);
        } else {
          const clear = el('button', 'btn btn-sm', T('ui.780'));
          clear.type = 'button';
          clear.addEventListener('click', function () { habitConfirmId = item.id; loadHabitShadows(); });
          row.appendChild(clear);
        }
        wrap.appendChild(row);
      }
      box.appendChild(wrap);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, T('ui.437') + errorText(error)));
  }
}
let habitConfirmId = null;
async function correctHabit(id, kind) {
  if (!id || (kind !== 'wrong' && kind !== 'missed')) return;
  await call('/api/habits/correct', 'POST', { id: id, kind: kind });
  await loadHabitShadows();
}
async function clearHabit(id) {
  if (!id) return;
  habitConfirmId = null;
  await call('/api/habit/delete', 'POST', { id: id });
  await loadHabitShadows();
}
async function saveHabitsSwitch(checked) {
  await call('/api/settings/habits', 'POST', { enabled: checked === true });
  await loadHabitShadows();
}
/* ---- FR-56: background process model (pre-configuration only, v2.0.0) ---- */
function backgroundModelTarget(bm) {
  if (!bm) return '';
  const c = bm.configured || {};
  if (bm.mode === 'dsh' && bm.provider && bm.model) return bm.provider + '/' + bm.model;
  if (bm.mode === 'off') return T('ui.919');
  if (bm.resolved) return bm.resolved.provider + '/' + bm.resolved.model;
  if (c.provider && c.model) return c.provider + '/' + c.model;
  // FR-56 follow-main: never invent a value — show the unresolved placeholder
  // until the plugin config main chain is actually known (injected / env /
  // <root>/plugin-main.json).
  return T('ui.929');
}
function onBackgroundModelModeChange() {
  const sel = document.getElementById('backgroundModelMode');
  const dsh = !!sel && sel.value === 'dsh';
  const row = document.getElementById('backgroundModelDshRow');
  if (row) row.hidden = !dsh;
  const hint = document.getElementById('backgroundModelDshHint');
  if (hint) hint.hidden = !dsh;
}
function renderBackgroundModelCard(data) {
  const bm = (data && data.backgroundModel) || {};
  const configured = bm.configured || {};
  const sel = document.getElementById('backgroundModelMode');
  if (sel) {
    const chosen = bm.invalid ? (configured.mode || 'follow-main') : (bm.mode || 'follow-main');
    sel.value = ['follow-main', 'dsh', 'off'].indexOf(chosen) >= 0 ? chosen : 'follow-main';
  }
  onBackgroundModelModeChange();
  const p = document.getElementById('backgroundModelProvider');
  if (p) p.value = configured.provider || (bm.mode === 'dsh' ? bm.provider || '' : '');
  const m = document.getElementById('backgroundModelModel');
  if (m) m.value = configured.model || (bm.mode === 'dsh' ? bm.model || '' : '');
  const notice = document.getElementById('backgroundModelNotice');
  if (notice) notice.hidden = bm.noticeSeenAt !== null && bm.noticeSeenAt !== undefined;
  const noticeText = document.getElementById('backgroundModelNoticeText');
  if (noticeText) noticeText.textContent = T('ui.914', { target: backgroundModelTarget(bm) });
  const status = document.getElementById('backgroundModelStatus');
  if (status) {
    status.textContent = bm.invalid
      ? T('ui.926', { code: bm.code || 'BACKGROUND_MODEL_INVALID' })
      : (bm.mode === 'follow-main'
        ? T('ui.924', { current: bm.current || 'follow-main' }) + (bm.resolved ? T('ui.925', { provider: bm.resolved.provider, model: bm.resolved.model }) : ' ' + T('ui.929'))
        : T('ui.924', { current: bm.current || bm.mode || 'off' }));
  }
}
async function refreshBackgroundModelCard() {
  const data = await getJson('/api/settings').catch(function () { return null; });
  if (data) renderBackgroundModelCard(data);
}
async function saveBackgroundModel() {
  const sel = document.getElementById('backgroundModelMode');
  const mode = sel ? sel.value : 'follow-main';
  const payload = { mode: mode };
  if (mode === 'dsh') {
    payload.provider = value('backgroundModelProvider');
    payload.model = value('backgroundModelModel');
  }
  const res = await call('/api/settings/background-model', 'POST', payload);
  if (res && res.ok) flash(T('ui.927'), 'ok');
  await refreshBackgroundModelCard();
}
async function ackBackgroundModelNotice() {
  await call('/api/settings/background-model', 'POST', { acknowledgeNotice: true });
  await refreshBackgroundModelCard();
}
/* ---- v2.1.1 FR-63: background process model switch + data-free probe ---- */
function renderProcessModelCard(data) {
  const pm = (data && data.processModel) || {};
  const box = document.getElementById('processModelEnabled');
  if (box) box.checked = pm.enabled === true;
  const perProcess = pm.perProcess || {};
  const narrativeBox = document.getElementById('processModelNarrative');
  if (narrativeBox) narrativeBox.checked = perProcess.narrative === true;
  const metacognitionBox = document.getElementById('processModelMetacognition');
  if (metacognitionBox) metacognitionBox.checked = perProcess.metacognition === true;
  const target = (pm.provider && pm.model) ? (pm.provider + '/' + pm.model) : T('ui.343');
  const status = document.getElementById('processModelStatus');
  if (status) {
    status.textContent = T('ui.952', {
      state: pm.enabled === true ? T('ui.953') : T('ui.954'),
      notice: pm.noticeSeen === true ? T('ui.955') : T('ui.956'),
      target: target,
    }) + (pm.enabled === true && pm.skipped ? ' · ' + pm.skipped : '');
  }
}
async function refreshProcessModelCard() {
  try {
    const data = await getJson('/api/settings').catch(function () { return null; });
    if (data) renderProcessModelCard(data);
  } catch (error) {
    const status = document.getElementById('processModelStatus');
    if (status) status.textContent = T('ui.963') + errorText(error);
  }
}
async function saveProcessModelSwitch(checked) {
  const res = await call('/api/settings/process-model', 'POST', { enabled: checked === true });
  if (res && res.code === 'PROCESS_MODEL_NOTICE_REQUIRED') {
    const notice = document.getElementById('processModelNotice');
    const text = document.getElementById('processModelNoticeText');
    if (text) text.textContent = T('ui.949', { target: (res.provider && res.model) ? (res.provider + '/' + res.model) : T('ui.343') });
    if (notice) notice.hidden = false;
    const box = document.getElementById('processModelEnabled');
    if (box) box.checked = false;
    return;
  }
  if (res && res.code === 'PROCESS_MODEL_MODEL_REQUIRED') {
    flash(T('ui.961'), 'danger');
    const box = document.getElementById('processModelEnabled');
    if (box) box.checked = false;
    return;
  }
  await refreshProcessModelCard();
}
async function saveProcessModelPerProcess(name, checked) {
  const res = await call('/api/settings/process-model', 'POST', { perProcess: { [name]: checked === true } });
  if (res && res.ok === false) {
    flash(T('ui.961'), 'danger');
  }
  await refreshProcessModelCard();
}
async function ackProcessModelNotice() {
  const res = await call('/api/settings/process-model', 'POST', { enabled: true, acknowledgeNotice: true });
  if (res && res.ok !== false) {
    const notice = document.getElementById('processModelNotice');
    if (notice) notice.hidden = true;
    await refreshProcessModelCard();
  }
}
async function runProcessModelProbeFromUi() {
  const out = document.getElementById('processModelProbeResult');
  const res = await call('/api/processes/model-probe', 'POST', {});
  if (out) {
    if (!res || res.ran !== true) {
      out.textContent = T('ui.958', { skipped: (res && res.skipped) || 'skipped' });
    } else if (res.ok === false) {
      out.textContent = T('ui.960', { outcome: res.outcome || 'error' });
    } else {
      out.textContent = T('ui.959', {
        tokens: Number(res.tokens) || 0,
        ref: res.egressRef || '-',
        runKey: res.runKey || '-',
      });
    }
  }
  await refreshProcessModelCard();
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
    narrative: T('ui.468'), sentiment: T('ui.469'), metacognition: T('ui.470'),
    habit: T('ui.471'), relationship: T('ui.323'), diary: T('ui.318'),
  };
  if (!source) return '—';
  return map[String(source)] || T('ui.472');
}
function affectKindLabel(kind) {
  const map = { warmth: T('ui.473'), frustration: T('ui.474'), worry: T('ui.475'), relief: T('ui.476'), uncertain: T('ui.477') };
  if (!kind) return '—';
  return map[String(kind)] || T('ui.478');
}
function processStatusText(status) {
  const map = {
    succeeded: T('ui.331'), failed: T('ui.479'),
    skipped_disabled: T('ui.480'), skipped_notice: T('ui.481'), skipped_lifecycle: T('ui.482'),
    skipped_paused: T('ui.483'), skipped_epoch: T('ui.484'), skipped_lease: T('ui.485'),
    skipped_budget: T('ui.486'), skipped_rate_limit: T('ui.487'), skipped_no_work: T('ui.488'),
  };
  if (status === undefined || status === null || status === '') return '—';
  return map[String(status)] || T('ui.489');
}
function polarityLabel(polarity) {
  return polarity === 'conflict' ? T('ui.490') : (polarity === 'support' ? T('ui.491') : String(polarity || '—'));
}
function roleLabel(role) {
  const map = { user: T('ui.492'), assistant: T('ui.493'), memory: T('ui.376'), system: T('ui.372') };
  return map[String(role || '')] || T('ui.376');
}
function kindLabel(kind) {
  const map = { fact: T('ui.494'), preference: T('ui.495'), constraint: T('ui.496'), goal: T('ui.497'), relation: T('ui.323'), decision: T('ui.498'), episode_summary: T('ui.499'), other: T('ui.478') };
  if (!kind) return '';
  return map[String(kind)] || T('ui.478');
}
function conflictStatusText(status) {
  const map = { open: T('ui.500'), resolved: T('ui.501'), unresolved: T('ui.502'), dismissed: T('ui.503') };
  return map[String(status || '')] || T('ui.489');
}
async function loadReconcile() {
  const box = document.getElementById('reconcileCorrectedList');
  if (!box) return;
  try {
    const data = await getJson('/api/memory-reconcile?days=7');
    const totals = (data && data.totals) || {};
    const setText = function (id, value) { const node = document.getElementById(id); if (node) node.textContent = String(value); };
    setText('reconcileReferenced', Number(totals.referenced) || 0);
    setText('reconcileCorrected', Number(totals.corrected) || 0);
    setText('reconcileRisk', Number(totals.correctedStillRecalled) || 0);
    const at = document.getElementById('reconcileReportAt');
    if (at) {
      const latest = data && data.latestReport;
      at.textContent = latest && latest.at ? T('ui.1007') + fmtTime(latest.at) : T('ui.1006');
    }
    const list = Array.isArray(data && data.corrected) ? data.corrected : [];
    clearNode(box);
    if (list.length === 0) { box.appendChild(el('div', 'empty', T('ui.1009'))); return; }
    for (const item of list) {
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('b', null, String(item.correctedBy || T('ui.1010'))));
      meta.appendChild(el('span', 'hint', fmtTime(item.at)));
      if (Number(item.referencedAfter) > 0) meta.appendChild(badge(T('ui.1011') + (Number(item.referencedAfter) || 0), 'warn'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', String(item.oldContent || '') + ' -> ' + String(item.newContent || '')));
      if (item.reason) card.appendChild(el('div', 'hint', String(item.reason)));
      box.appendChild(card);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, T('ui.1013') + errorText(error)));
  }
}
async function loadRecallQuality() {
  const box = document.getElementById('recallQualityStats');
  if (!box) return;
  const topBox = document.getElementById('recallQualityTop');
  try {
    const data = await getJson('/api/recall-quality?days=7');
    clearNode(box);
    if (!data || data.ok !== true) {
      box.appendChild(el('span', 'muted small', T('ui.982')));
      if (topBox) topBox.textContent = '';
      return;
    }
    const s = data.summary || {};
    const p50 = s.latency && s.latency.p50 != null ? s.latency.p50 : '—';
    const p95 = s.latency && s.latency.p95 != null ? s.latency.p95 : '—';
    const stats = [
      [T('ui.1055'), Number(s.traces) || 0],
      [T('ui.1056'), Math.round((Number(s.injectionRate) || 0) * 100) + '%'],
      [T('ui.1057'), (Number(s.avgInjectedPerInjectedTrace) || 0).toFixed(2)],
      [T('ui.1058'), p50 + ' / ' + p95],
      [T('ui.1059'), Number(s.degraded) || 0],
      [T('ui.1060'), Number(s.usageSignals) || 0],
    ];
    for (const pair of stats) {
      const cell = el('div', 'stat');
      cell.appendChild(el('div', 'stat-label', pair[0]));
      cell.appendChild(el('div', 'stat-value', String(pair[1])));
      box.appendChild(cell);
    }
    if (topBox) {
      const top = Array.isArray(s.topInjected) ? s.topInjected.slice(0, 3) : [];
      if (top.length === 0) topBox.textContent = T('ui.1062');
      else topBox.textContent = T('ui.1061') + ' · ' + top.map(function (item) { return String(item.id).slice(-24) + ' ×' + String(item.count); }).join(' · ');
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('span', 'muted small', T('ui.982')));
    if (topBox) topBox.textContent = T('ui.1013') + errorText(error);
  }
}
async function loadRelationships() {
  const box = document.getElementById('relationshipCards');
  if (!box) return;
  try {
    const data = await getJson('/api/relationships');
    const items = Array.isArray(data.items) ? data.items : [];
    clearNode(box);
    if (items.length === 0) {
      box.appendChild(el('div', 'empty', T('ui.504')));
      box.appendChild(el('div', 'hint', T('ui.1026')));
      return;
    }
    for (const rel of items) {
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('b', null, String(rel.target || T('ui.505'))));
      meta.appendChild(badge(T('ui.506') + (Number(rel.evidenceCount) || 0) + T('ui.363'), 'info'));
      if (Number(rel.reviewNeeded) === 1) meta.appendChild(badge(T('ui.507'), 'warn'));
      meta.appendChild(el('span', 'hint', 'v' + (Number(rel.version) || 1)));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', rel.summary || T('ui.508')));
      if (rel.reviewNote) card.appendChild(el('div', 'hint', T('ui.509') + String(rel.reviewNote)));
      const evidence = Array.isArray(rel.evidence) ? rel.evidence : [];
      for (const ev of evidence) {
        const row = el('div', 'hint',
          T('ui.510') + (ev.kind === 'episode_mention' ? T('ui.511') : String(ev.kind || T('ui.512')))
          + ' · ' + fmtTime(ev.observedAt) + ' · ' + polarityLabel(ev.polarity));
        const delBtn = el('button', 'btn btn-sm', T('ui.513'));
        delBtn.type = 'button';
        delBtn.onclick = async function () {
          const auth = processAuthFields('rel');
          if (!auth) { flash(T('ui.514'), 'danger'); return; }
          const res = await call('/api/relationship-evidence/delete', 'POST', Object.assign({ handle: ev.handle }, auth));
          if (res && res.ok !== false) loadRelationships();
        };
        row.appendChild(document.createTextNode(' '));
        row.appendChild(delBtn);
        card.appendChild(row);
      }
      const actions = el('div', 'btn-row');
      const rebuild = el('button', 'btn btn-primary btn-sm', T('ui.515'));
      rebuild.type = 'button';
      rebuild.onclick = async function () {
        const res = await call('/api/relationships/' + encodeURIComponent(rel.relationship) + '/rebuild-summary', 'POST', {});
        if (res && res.ok !== false) loadRelationships();
      };
      actions.appendChild(rebuild);
      if (Number(rel.reviewNeeded) === 1) {
        const clear = el('button', 'btn btn-sm', T('ui.516'));
        clear.type = 'button';
        clear.onclick = async function () {
          const res = await call('/api/relationships/' + encodeURIComponent(rel.relationship) + '/clear-review', 'POST', {});
          if (res) loadRelationships();
        };
        actions.appendChild(clear);
      }
      const delRel = el('button', 'btn btn-sm', T('ui.517'));
      delRel.type = 'button';
      delRel.onclick = async function () {
        const auth = processAuthFields('rel');
        if (!auth) { flash(T('ui.518'), 'danger'); return; }
        const res = await call('/api/relationships/' + encodeURIComponent(rel.relationship), 'DELETE', auth);
        if (res && res.ok !== false) loadRelationships();
      };
      actions.appendChild(delRel);
      card.appendChild(actions);
      box.appendChild(card);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, T('ui.437') + errorText(error)));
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
        meta.appendChild(el('span', 'hint', T('ui.519') + (layer.version || 1) + T('ui.520') + selfSourceLabel(layer.source) + T('ui.521') + (Number(layer.sourceCount) || 0) + T('ui.363') + (layer.updatedAt ? ' · ' + fmtTime(layer.updatedAt) : '')));
        card.appendChild(meta);
        card.appendChild(el('div', 'item-content', LayerText(layer)));
        any = true;
      } else {
        meta.appendChild(el('span', 'hint', T('ui.522')));
        card.appendChild(meta);
      }
      box.appendChild(card);
    }
    for (const item of affects) {
      any = true;
      const row = el('div', 'hint', T('ui.523') + affectKindLabel(item.kind) + T('ui.465') + Math.round(Number(item.intensity || 0) * 100) + '%' + (item.createdAt ? ' · ' + fmtTime(item.createdAt) : ''));
      const del = el('button', 'btn btn-sm', T('ui.524'));
      del.type = 'button';
      del.onclick = async function () {
        const auth = processAuthFields('self');
        if (!auth) { flash(T('ui.525'), 'danger'); return; }
        const res = await call('/api/affect/delete', 'POST', Object.assign({ handle: item.handle }, auth));
        if (res && res.ok !== false) loadSelfLayers();
      };
      row.appendChild(document.createTextNode(' '));
      row.appendChild(del);
      box.appendChild(row);
    }
    if (!any) box.appendChild(el('div', 'empty', T('ui.526')));
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, T('ui.437') + errorText(error)));
  }
}
async function createRelationshipFromUi() {
  const input = document.getElementById('relationshipTarget');
  const target = input ? String(input.value || '').trim() : '';
  if (!target) return;
  const res = await call('/api/relationships', 'POST', { target: target });
  if (res && res.ok === false) { flash(errorText(res), 'danger'); return; }
  if (input) input.value = '';
  if (res && res.message) flash(res.message, 'ok');
  loadRelationships();
}
function LayerText(layer) {
  return layer && typeof layer.text === 'string' && layer.text.length > 0 ? layer.text : T('ui.527');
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
      if (statusEl) statusEl.textContent = T('ui.528') + String(data.error || T('ui.529'));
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
      const flag = function (v) { return v === true ? T('ui.353') : (v === false ? T('ui.354') : T('ui.343')); };
      statusEl.textContent = T('ui.530') + flag(sw.processes) + T('ui.531') + flag(sw.heartbeat)
        + T('ui.532') + flag(sw.usedWriteback)
        + T('ui.533') + (notice.seen === true ? T('ui.534') : T('ui.535'))
        + (data.purgeAt ? T('ui.536') + fmtTime(data.purgeAt) : '');
    }
    if (itemsEl) {
      clearNode(itemsEl);
      const names = { sentiment: T('ui.324'), relationship: T('ui.323'), metacognition: T('ui.470'), narrative: T('ui.537'), habit: T('ui.471') };
      const items = Array.isArray(data.processes) ? data.processes : [];
      if (items.length === 0) itemsEl.appendChild(el('div', null, T('ui.538')));
      for (const item of items) {
        itemsEl.appendChild(el('div', null,
          (names[item.process] || item.process) + T('punct.colon')
          + (item.lastRunAt ? fmtTime(item.lastRunAt) + ' · ' + processStatusText(item.lastStatus) + (item.paused ? T('ui.539') : '') : T('ui.540'))));
      }
    }
  } catch (error) {
    if (statusEl) statusEl.textContent = T('ui.528') + errorText(error);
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
/* ---- v2.1 FR-62/FR-64: workspace read-only card + hints + conflict choices ---- */
async function refreshWorkspaceCard() {
  const statusEl = document.getElementById('workspaceStatus');
  const itemsEl = document.getElementById('workspaceItems');
  const conflictsEl = document.getElementById('workspaceConflicts');
  try {
    const data = await getJson('/api/workspace');
    const enabled = data && data.enabled === true;
    const items = (data && Array.isArray(data.items)) ? data.items : [];
    if (statusEl) {
      statusEl.textContent = T('ui.943', {
        state: enabled ? T('ui.353') : T('ui.354'),
        total: items.length,
        conflicts: Number(data && data.conflictsOpen) || 0,
      });
    }
    if (itemsEl) {
      clearNode(itemsEl);
      if (!enabled) itemsEl.appendChild(el('div', null, T('ui.947')));
      else if (items.length === 0) itemsEl.appendChild(el('div', null, T('ui.937')));
      else {
        for (const item of items) {
          if (item && item.kind === 'conflict') continue;
          itemsEl.appendChild(el('div', null, (item.label || '') + (item.sourceBadge ? ' · ' + item.sourceBadge : '')));
        }
      }
    }
    if (conflictsEl) {
      clearNode(conflictsEl);
      if (enabled) {
        for (const item of items) {
          if (!item || item.kind !== 'conflict') continue;
          const ticket = item.conflict && item.conflict.ticketHandle;
          const box = el('div', 'conflict');
          box.appendChild(el('div', null, T('ui.938') + ' · ' + (item.label || '')));
          if (typeof ticket === 'string' && ticket.length > 0) {
            const row = el('div', 'btn-row');
            const choices = [
              ['adopt_a', T('ui.939')], ['adopt_b', T('ui.940')], ['keep_both', T('ui.941')], ['reject_both', T('ui.942')],
            ];
            for (const pair of choices) {
              const btn = el('button', 'btn btn-sm', pair[1]);
              btn.setAttribute('type', 'button');
              btn.addEventListener('click', function () { resolveWorkspaceConflict(ticket, pair[0]); });
              row.appendChild(btn);
            }
            box.appendChild(row);
          }
          conflictsEl.appendChild(box);
        }
      }
    }
  } catch (error) {
    if (statusEl) statusEl.textContent = T('ui.946') + errorText(error);
    if (itemsEl) clearNode(itemsEl);
    if (conflictsEl) clearNode(conflictsEl);
  }
}
async function saveWorkspaceSwitch(checked) {
  await call('/api/settings/workspace', 'POST', { enabled: checked === true });
  if (typeof refreshSettings === 'function') await refreshSettings();
  await refreshWorkspaceCard();
}
async function saveHintsSwitch(checked) {
  const res = await call('/api/settings/hints', 'POST', { enabled: checked === true });
  if (res && res.code === 'HINTS_NOTICE_REQUIRED') {
    const notice = document.getElementById('hintsNotice');
    if (notice) notice.hidden = false;
    const hintEl = document.getElementById('hintsEnabled');
    if (hintEl) hintEl.checked = false;
    return;
  }
  if (typeof refreshSettings === 'function') await refreshSettings();
  await refreshWorkspaceCard();
}
async function ackHintsNotice() {
  const res = await call('/api/settings/hints', 'POST', { enabled: true, acknowledgeNotice: true });
  if (res && res.ok !== false) {
    const notice = document.getElementById('hintsNotice');
    if (notice) notice.hidden = true;
    if (typeof refreshSettings === 'function') await refreshSettings();
    await refreshWorkspaceCard();
  }
}
async function resolveWorkspaceConflict(ticketHandle, choice) {
  if (typeof ticketHandle !== 'string' || ticketHandle.length === 0) return;
  await call('/api/decision/status', 'POST', { id: ticketHandle, status: 'resolved', choice: choice });
  await refreshWorkspaceCard();
}
async function purgeInferencesFromUi() {
  const auth = processAuthFields('p');
  if (!auth) { flash(T('ui.541'), 'danger'); return; }
  const res = await call('/api/processes/purge', 'POST', auth);
  if (res && res.ok !== false) {
    refreshProcessSettings(); loadRelationships(); loadSelfLayers();
    loadHabitShadows(); loadObservability();
  }
}
async function refreshIdentityCard() {
  const data = await getJson('/api/identity').catch(function () { return null; });
  const st = document.getElementById('identityStatus');
  if (!data || data.ok !== true) {
    if (st) st.textContent = T('ui.982');
    return;
  }
  if (!data.identity) {
    if (st) st.textContent = T('ui.978');
    return;
  }
  const id = data.identity;
  const v = id.voiceAndName || {};
  const setVal = function (id2, val) { const el = document.getElementById(id2); if (el) el.value = val || ''; };
  setVal('identityName', v.name);
  setVal('identitySelfName', v.selfName);
  setVal('identityTone', v.tone);
  setVal('identityAppearance', v.appearance);
  setVal('identityPersona', v.persona);
  identityAvatarName = v.avatar || '';
  loadIdentityAvatar(identityAvatarName);
  setVal('identityCore', (id.constitutionCore || []).join('\\n'));
  setVal('identityMustKeep', (id.mustKeep || []).join('\\n'));
  setVal('identityMayChange', (id.mayChange || []).join('\\n'));
  const meta = document.getElementById('identityMeta');
  if (meta) meta.textContent = T('ui.981', { version: id.version, hash: String(id.hash || '').slice(0, 12) });
  if (st) st.textContent = '';
}
let identityAvatarName = '';
function openIdentityAvatarOriginal(img) {
  if (!img || !img.dataset.objectUrl) return;
  if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(img.dataset.objectUrl, '_blank', 'noopener');
}
function setIdentityAvatarVisible(img, visible) {
  if (!img) return;
  img.hidden = !visible;
  const hint = document.getElementById('identityAvatarHint');
  if (hint) hint.hidden = !visible;
}
function loadIdentityAvatar(name) {
  const img = document.getElementById('identityAvatar');
  if (!img) return;
  if (!name) { img.removeAttribute('src'); setIdentityAvatarVisible(img, false); return; }
  fetch('/api/identity/avatar', {
    headers: { 'x-life-ui-token': TOKEN },
    cache: 'no-store', credentials: 'omit',
  }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.blob();
  }).then(function (blob) {
    if (img.dataset.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(img.dataset.objectUrl);
    const url = URL.createObjectURL(blob);
    img.dataset.objectUrl = url;
    img.src = url;
    img.onclick = function () { openIdentityAvatarOriginal(img); };
    setIdentityAvatarVisible(img, true);
  }).catch(function () { setIdentityAvatarVisible(img, false); });
}
async function uploadIdentityAvatar() {
  const input = document.getElementById('identityAvatarFile');
  const st = document.getElementById('identityAvatarStatus');
  const file = input && input.files && input.files[0];
  if (!file) return;
  if (file.size > ${IDENTITY_IMAGE_MAX_BYTES}) { if (st) st.textContent = T('ui.1076'); return; }
  if (st) st.textContent = T('ui.1075');
  try {
    const dataUrl = await new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(reader.error || new Error('read failed')); };
      reader.readAsDataURL(file);
    });
    const res = await call('/api/identity/avatar', 'POST', { dataUrl: dataUrl });
    if (!res || res.ok === false) {
      if (st) st.textContent = T('ui.1080') + (res && (res.error || res.code) ? ' (' + (res.error || res.code) + ')' : '');
      return;
    }
    identityAvatarName = res.avatar || identityAvatarName;
    loadIdentityAvatar(identityAvatarName);
    if (res.appearance) {
      const appearanceEl = document.getElementById('identityAppearance');
      if (appearanceEl) appearanceEl.value = res.appearance;
      if (st) st.textContent = T('ui.1078');
    } else if (res.appearanceError) {
      if (st) st.textContent = T('ui.1077') + ' · ' + T('ui.1079');
    } else {
      if (st) st.textContent = T('ui.1077');
    }
    if (input) input.value = '';
  } catch (error) {
    if (st) st.textContent = T('ui.1080');
  }
}
function identityLines(id) {
  const el = document.getElementById(id);
  return String(el ? el.value : '').split('\\n').map(function (s) { return s.trim(); }).filter(function (s) { return s !== ''; });
}
async function saveIdentity() {
  const st = document.getElementById('identityStatus');
  if (st) st.textContent = T('ui.983');
  const payload = {
    voiceAndName: { name: value('identityName'), selfName: value('identitySelfName'), tone: value('identityTone'),
      appearance: value('identityAppearance'), persona: value('identityPersona'), avatar: identityAvatarName },
    constitutionCore: identityLines('identityCore'),
    mustKeep: identityLines('identityMustKeep'),
    mayChange: identityLines('identityMayChange')
  };
  const res = await call('/api/identity', 'POST', payload);
  if (res && res.ok === false) {
    if (st) st.textContent = T('ui.979') + (res.error || res.code || '');
    return;
  }
  if (res && res.identity && res.identity.version) flash(T('ui.980', { version: res.identity.version }), 'ok');
  await refreshIdentityCard();
}
/* ---- v2.35.0: people（人物档案；谁在跟它说话）---- */
function peopleField(label, node) {
  const f = el('div', 'field');
  f.appendChild(el('label', 'field-label', label));
  f.appendChild(node);
  return f;
}
function peopleOwnerForm(p) {
  const card = el('article', 'item');
  card.setAttribute('data-person-id', String(p.id || ''));
  const meta = el('div', 'item-meta');
  meta.appendChild(el('b', null, String(p.displayName || T('ui.1130'))));
  meta.appendChild(badge(T('ui.1098'), 'info'));
  if (p.band) meta.appendChild(badge(selfBandLabel(p.displayBand || p.band), 'info'));
  // v2.69.0：短期互动状态（此刻回避/受伤/轻快…）与 load。
  if (p.interactionBand) meta.appendChild(badge(selfInteractionBandLabel(p.interactionBand) + ' ' + Math.round(Number(p.interactionLoad) || 0), 'info'));
  card.appendChild(meta);

  const displayName = document.createElement('input'); displayName.maxLength = 40; displayName.value = p.displayName || ''; displayName.placeholder = T('ui.1130'); displayName.style.width = '12em';
  const externalId = document.createElement('input'); externalId.maxLength = 64; externalId.value = p.externalId || ''; externalId.placeholder = T('ui.1130'); externalId.style.width = '12em';
  // v2.63.0：QQ 机器人 openid（额外外部 ID，可多个）——和 QQ 号并存，两边都能认出同一个人。
  const botOpenIds = document.createElement('input'); botOpenIds.maxLength = 512;
  botOpenIds.value = Array.isArray(p.externalIds) ? p.externalIds.join(', ') : '';
  botOpenIds.placeholder = T('ui.1130'); botOpenIds.style.width = '18em';
  const alias = document.createElement('input'); alias.maxLength = 40; alias.value = p.alias || ''; alias.placeholder = T('ui.1130'); alias.style.width = '12em';
  const relation = document.createElement('input'); relation.maxLength = 40; relation.value = p.relation || ''; relation.placeholder = T('ui.1130'); relation.style.width = '10em';
  // v2.69.0 复审（审计 P3-6）：weight 已是 -100..100（v2.68 负分档），输入框跟着放开。
  const weight = document.createElement('input'); weight.type = 'number'; weight.min = '-100'; weight.max = '100'; weight.step = '1'; weight.style.width = '6em';
  const auto = document.createElement('input'); auto.type = 'checkbox'; auto.checked = p.weight === null || p.weight === undefined; weight.value = auto.checked ? '' : String(p.weight); weight.disabled = auto.checked;
  auto.onchange = function () { weight.disabled = auto.checked; if (auto.checked) weight.value = ''; };
  const note = document.createElement('input'); note.maxLength = 200; note.value = p.note || ''; note.placeholder = T('ui.1130'); note.style.width = '20em';
  const staticNote = document.createElement('textarea'); staticNote.rows = 2; staticNote.maxLength = 200;
  staticNote.value = p.staticNote || ''; staticNote.placeholder = T('ui.1130'); staticNote.style.width = '24em';
  const dynamicNote = document.createElement('textarea'); dynamicNote.rows = 2; dynamicNote.maxLength = 200;
  dynamicNote.value = p.dynamicNote || ''; dynamicNote.placeholder = T('ui.1130'); dynamicNote.style.width = '24em';
  const weightWrap = document.createElement('span');
  weightWrap.appendChild(weight);
  weightWrap.appendChild(document.createTextNode(' '));
  weightWrap.appendChild(auto);
  weightWrap.appendChild(document.createTextNode(' ' + T('ui.1093')));

  const grid = el('div', 'form-grid');
  grid.appendChild(peopleField(T('ui.1087'), displayName));
  grid.appendChild(peopleField(T('ui.1086'), externalId));
  grid.appendChild(peopleField(T('ui.1255'), botOpenIds));
  grid.appendChild(peopleField(T('ui.1090'), alias));
  grid.appendChild(peopleField(T('ui.1091'), relation));
  grid.appendChild(peopleField(T('ui.1092'), weightWrap));
  grid.appendChild(peopleField(T('ui.1094'), note));
  grid.appendChild(peopleField(T('ui.1103'), staticNote));
  grid.appendChild(peopleField(T('ui.1104'), dynamicNote));
  card.appendChild(grid);
  card.appendChild(el('div', 'hint', T('ui.1256')));

  const actions = el('div', 'btn-row');
  const saveBtn = el('button', 'btn btn-primary btn-sm', T('ui.1096')); saveBtn.type = 'button';
  saveBtn.onclick = async function () {
    const res = await call('/api/people', 'POST', {
      id: p.id, displayName: displayName.value, externalId: externalId.value,
      externalIds: botOpenIds.value,
      alias: alias.value, relation: relation.value,
      weight: auto.checked ? null : (weight.value === '' ? null : Number(weight.value)),
      note: note.value, staticNote: staticNote.value, dynamicNote: dynamicNote.value,
    });
    if (res && res.ok !== false) await loadPeople();
  };
  actions.appendChild(saveBtn);
  // v2.63.0（可选辅助）：把最近一次 QQ 私聊发送者的 openid 填进来（仍需点保存）。
  const claimBtn = el('button', 'btn btn-sm', T('ui.1257')); claimBtn.type = 'button';
  claimBtn.onclick = async function () {
    try {
      const data = await getJson('/api/people/recent-speaker');
      if (!data || !data.ok || !data.externalId) { flash(T('ui.1259'), 'danger'); return; }
      // v2.65.0 审计 P1-2 复核：本行在 ui.mjs 的模板字符串里，源码里的双反斜杠转义在页面里
      // 会变成正常的 unicode / 换行正则转义（单反斜杠），32 位 openid 不会被切碎。
      // 改成页面里看似“单反斜杠”的写法会把真换行塞进正则字面量，反而让整段脚本报错。
      const list = botOpenIds.value.split(/[\\uFF0C\\uFF1B,;\\n\\r]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (!list.some(function (s) { return s.toLowerCase() === String(data.externalId).toLowerCase(); })) list.push(String(data.externalId));
      botOpenIds.value = list.join(', ');
      flash(T('ui.1258'), 'ok');
    } catch (error) { flash(T('ui.1259'), 'danger'); }
  };
  actions.appendChild(claimBtn);
  card.appendChild(actions);
  return card;
}
function peopleOthersTable(others) {
  const cols = [{ label: T('ui.1126') }, { label: T('ui.1260') }, { label: T('ui.1203') }, { label: T('ui.1267') }, { label: T('ui.1219') }];
  const rows = others.map(function (p) {
    const ids = [p.externalId].concat(Array.isArray(p.externalIds) ? p.externalIds : []).filter(Boolean);
    return [
      String(p.displayName || p.alias || T('ui.1130')),
      ids.length > 0 ? ids.join(', ') : T('ui.1130'),
      p.band ? selfBandLabel(p.displayBand || p.band) : T('ui.1130'),
      p.interactionBand ? (selfInteractionBandLabel(p.interactionBand) + ' ' + Math.round(Number(p.interactionLoad) || 0)) : T('ui.1130'),
      p.lastSeenAt ? fmtTime(p.lastSeenAt) : T('ui.1130'),
    ];
  });
  return lifeTable(cols, rows, T('ui.1253'));
}
async function loadPeople() {
  const box = document.getElementById('peopleList');
  if (!box) return;
  try {
    const data = await getJson('/api/people');
    const items = data && Array.isArray(data.people) ? data.people : [];
    clearNode(box);
    const owner = items.find(function (p) { return p.isOwner; });
    if (!owner) box.appendChild(el('div', 'empty', T('ui.1254')));
    else box.appendChild(peopleOwnerForm(owner));
    const othersBox = document.getElementById('peopleOthers');
    if (othersBox) {
      clearNode(othersBox);
      const others = items.filter(function (p) { return !p.isOwner; });
      if (others.length === 0) othersBox.appendChild(el('div', 'empty', T('ui.1253')));
      else othersBox.appendChild(peopleOthersTable(others));
    }
  } catch (error) { /* list stays as-is; the status line reports failures from call() */ }
}
async function loadRelationshipEvents() {
  const box = document.getElementById('relationshipEventsList');
  if (!box) return;
  const personSel = document.getElementById('relEventPerson');
  try {
    const data = await getJson('/api/relationship-events');
    const events = data && Array.isArray(data.events) ? data.events : [];
    const people = data && Array.isArray(data.people) ? data.people : [];
    clearNode(box);
    const nameById = {};
    for (const p of people) nameById[p.id] = p.displayName || p.id;
    // v2.54.0：关系轨迹改成带表头的表（日期 | 人物 | 类型 | 加减分 | 来源）
    const evRows = events.map(function (ev) {
      const label = ev.kind === 'thanks' ? T('ui.1120') : ev.kind === 'apology' ? T('ui.1121')
        : ev.kind === 'share_self' ? T('ui.1122') : ev.kind === 'return_next_day' ? T('ui.1123')
        : ev.kind === 'insult_joke' ? T('ui.1124') : ev.kind === 'insult_real' ? T('ui.1125') : String(ev.kind);
      const sign = Number(ev.delta) > 0 ? '+' : '';
      return [
        String(ev.day || (ev.createdAt ? fmtTime(ev.createdAt) : '')),
        String(nameById[ev.personId] || ev.personId || T('ui.1130')),
        label,
        sign + String(Number(ev.delta) || 0),
        ev.source === 'ui' ? T('ui.1117') : String(ev.source || ''),
      ];
    });
    box.appendChild(lifeTable([
      { label: T('ui.1211') }, { label: T('ui.1126') }, { label: T('ui.1212') },
      { label: T('ui.1213'), className: 'num' }, { label: T('ui.1214') },
    ], evRows, T('ui.1113')));
    if (personSel) {
      const cur = personSel.value;
      clearNode(personSel);
      for (const p of people) {
        const opt = document.createElement('option');
        opt.value = p.id; opt.textContent = p.displayName || p.id;
        personSel.appendChild(opt);
      }
      if (cur && people.some((p) => p.id === cur)) personSel.value = cur;
    }
  } catch (error) { /* list stays as-is */ }
}
async function createRelationshipEventFromUi() {
  const personSel = document.getElementById('relEventPerson');
  const kindSel = document.getElementById('relEventKind');
  if (!personSel || !kindSel) return;
  if (!personSel.value) { flash(T('ui.1118'), 'danger'); return; }
  const res = await call('/api/relationship-events', 'POST', { personId: personSel.value, kind: kindSel.value });
  if (res && res.ok !== false) await loadRelationshipEvents();
}
function identityProposalStatusLabel(status) {
  if (status === 'approved') return T('ui.1017');
  if (status === 'rejected') return T('ui.1018');
  if (status === 'superseded') return T('ui.1022');
  return T('ui.1016');
}
async function refreshIdentityProposals() {
  const data = await getJson('/api/identity-proposals').catch(function () { return null; });
  const box = document.getElementById('identityProposalList');
  if (!box) return;
  clearNode(box);
  if (!data || data.ok !== true) { box.appendChild(el('p', 'hint', T('ui.982'))); return; }
  const items = Array.isArray(data.proposals) ? data.proposals : [];
  if (items.length === 0) { box.appendChild(el('p', 'hint', T('ui.1019'))); return; }
  items.forEach(function (it) {
    const row = el('div', 'hint');
    const kind = it.status === 'approved' ? 'ok' : (it.status === 'proposed' ? 'warn' : 'muted');
    row.appendChild(badge(identityProposalStatusLabel(it.status), kind));
    row.appendChild(document.createTextNode(' ' + String(it.summary || '')));
    if (it.rationale) row.appendChild(document.createTextNode(' (' + String(it.rationale) + ')'));
    if (it.created_at) row.appendChild(document.createTextNode(' ' + fmtTime(it.created_at)));
    if (it.status === 'proposed') {
      const okBtn = el('button', 'btn btn-sm', T('ui.1020')); okBtn.type = 'button';
      okBtn.onclick = function () { decideIdentityProposalFromUi(it.id, 'approve', okBtn, noBtn); };
      const noBtn = el('button', 'btn btn-sm', T('ui.1021')); noBtn.type = 'button';
      noBtn.onclick = function () { decideIdentityProposalFromUi(it.id, 'reject', okBtn, noBtn); };
      row.appendChild(okBtn); row.appendChild(noBtn);
    }
    box.appendChild(row);
  });
}
async function decideIdentityProposalFromUi(id, decision, okBtn, noBtn) {
  // 两段式确认（项目不用浏览器对话框）：第一次点把按钮变成确认文案并记 data-armed，第二次才真的批。
  if (decision === 'approve' && okBtn && okBtn.getAttribute('data-armed') !== '1') {
    okBtn.setAttribute('data-armed', '1');
    okBtn.textContent = T('ui.1023');
    return;
  }
  const buttons = [okBtn, noBtn].filter(Boolean);
  buttons.forEach(function (b) { b.disabled = true; });
  const res = await call('/api/identity-proposal/decide', 'POST', { id: id, decision: decision });
  buttons.forEach(function (b) { b.disabled = false; });
  if (res && res.ok === false) { flash(errorText(res), 'danger'); return; }
  await refreshIdentityProposals();
  await refreshIdentityCard();
}
function initiativeStatusLabel(status) {
  if (status === 'approved') return T('ui.994');
  if (status === 'declined') return T('ui.995');
  if (status === 'used') return T('ui.996');
  if (status === 'expired') return T('ui.997');
  return T('ui.993');
}
async function refreshInitiativeCard() {
  const data = await getJson('/api/initiatives').catch(function () { return null; });
  const box = document.getElementById('initiativeList');
  if (!box) return;
  clearNode(box);
  if (!data || data.ok !== true) { box.appendChild(el('p', 'hint', T('ui.982'))); return; }
  const items = Array.isArray(data.initiatives) ? data.initiatives : [];
  if (items.length === 0) { box.appendChild(el('p', 'hint', T('ui.992'))); return; }
  items.forEach(function (it) {
    const row = el('div', 'hint');
    const kind = it.status === 'approved' ? 'ok' : (it.status === 'proposed' ? 'warn' : 'muted');
    row.appendChild(badge(initiativeStatusLabel(it.status), kind));
    row.appendChild(document.createTextNode(' ' + String(it.content || '')));
    if (it.status === 'proposed') {
      const okBtn = el('button', 'btn btn-sm', T('ui.987')); okBtn.type = 'button';
      okBtn.onclick = function () { decideInitiativeFromUi(it.id, 'approve', okBtn, noBtn); };
      const noBtn = el('button', 'btn btn-sm', T('ui.988')); noBtn.type = 'button';
      noBtn.onclick = function () { decideInitiativeFromUi(it.id, 'decline', okBtn, noBtn); };
      row.appendChild(okBtn); row.appendChild(noBtn);
    }
    box.appendChild(row);
  });
}
async function decideInitiativeFromUi(id, decision, okBtn, noBtn) {
  if (decision === 'approve' && okBtn && okBtn.getAttribute('data-armed') !== '1') {
    okBtn.setAttribute('data-armed', '1');
    okBtn.textContent = T('ui.1024');
    return;
  }
  const buttons = [okBtn, noBtn].filter(Boolean);
  buttons.forEach(function (b) { b.disabled = true; });
  const res = await call('/api/initiative/decide', 'POST', { id: id, decision: decision });
  buttons.forEach(function (b) { b.disabled = false; });
  if (res && res.ok === false) { flash(errorText(res), 'danger'); return; }
  await refreshInitiativeCard();
}
async function createInitiativeFromUi() {
  const res = await call('/api/initiative/create', 'POST', { content: value('initiativeContent') });
  if (res && res.ok === false) { flash(errorText(res), 'danger'); return; }
  const input = document.getElementById('initiativeContent');
  if (input) input.value = '';
  await refreshInitiativeCard();
}
async function generateInitiativeFromUi() {
  const res = await call('/api/initiative/generate', 'POST', {});
  if (res && res.ok === false) { flash(errorText(res), 'danger'); return; }
  await refreshInitiativeCard();
}
async function refreshSettingsPage() {
  const calls = [refreshSettings, refreshContextCard, refreshGraphCard, refreshProcessSettings, refreshWorkspaceCard,
    refreshIdentityCard, refreshIdentityProposals, refreshInitiativeCard, refreshBackgroundModelCard,
    refreshProcessModelCard, loadHabitShadows];
  calls.push(loadSessionMemoryModes);
  for (const fn of calls) {
    try { if (typeof fn === 'function') await fn(); } catch (err) { /* best effort */ }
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
      const carEl = document.getElementById('candidateAutoReviewLevel');
      if (carEl) carEl.value = (data.candidateAutoReview && data.candidateAutoReview.level) || 'off';
      const rcEl = document.getElementById('recallCooldownHours');
      if (rcEl) rcEl.value = String((data.recallCooldown && data.recallCooldown.hours != null) ? data.recallCooldown.hours : 24);
      const rqNg = document.getElementById('recallNoiseGate');
      if (rqNg) rqNg.checked = !data.recallQuality || data.recallQuality.noiseGate !== false;
      const rqAu = document.getElementById('recallAllowUncertain');
      if (rqAu) rqAu.checked = !!data.recallQuality && data.recallQuality.allowUncertain === true;
      const rqF = document.getElementById('recallShortCueFloor');
      if (rqF) rqF.value = String((data.recallQuality && data.recallQuality.shortCueFloor != null) ? data.recallQuality.shortCueFloor : 0.62);
      const rqC = document.getElementById('recallShortCueChars');
      if (rqC) rqC.value = String((data.recallQuality && data.recallQuality.shortCueChars != null) ? data.recallQuality.shortCueChars : 8);
      const rqMmr = document.getElementById('recallMmr');
      if (rqMmr) rqMmr.checked = !data.recallQuality || data.recallQuality.mmr !== false;
      const rqRd = document.getElementById('recallRecentDecay');
      if (rqRd) rqRd.checked = !data.recallQuality || data.recallQuality.recentDecay !== false;
      const rqSem = document.getElementById('recallSemanticOnlyFloor');
      if (rqSem) rqSem.value = String((data.recallQuality && data.recallQuality.semanticOnlyFloor != null) ? data.recallQuality.semanticOnlyFloor : 0.82);
      const rqRg = document.getElementById('recallRelativeGate');
      if (rqRg) rqRg.value = String((data.recallQuality && data.recallQuality.relativeGate != null) ? data.recallQuality.relativeGate : 0);
      const rqCo = document.getElementById('recallCooldownHighSimOverride');
      if (rqCo) rqCo.checked = !!(data.recallQuality && data.recallQuality.cooldownHighSimOverride === true);
      const embEl = document.getElementById('emotionMemoryBoost');
      if (embEl) embEl.checked = data.emotionMemoryBoost === true;
      const recallGov = data.recallGovernance || {};
      const rwmEl = document.getElementById('recallWorkMode');
      if (rwmEl) rwmEl.checked = recallGov.workMode !== false;
      const rsbEl = document.getElementById('recallSessionBudgetChars');
      if (rsbEl) rsbEl.value = String(recallGov.sessionBudgetChars != null ? recallGov.sessionBudgetChars : 4000);
      const rptEl = document.getElementById('recallPullTool');
      if (rptEl) rptEl.checked = recallGov.pullTool === true;
      const hEl = document.getElementById('habitsEnabled');
      if (hEl) hEl.checked = !data.habits || data.habits.enabled !== false;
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
      // FR-56: background process model card (three values + disclosure).
      renderBackgroundModelCard(data);
      // v2.1.1: FR-63 process model switch + disclosure + data-free probe.
      renderProcessModelCard(data);
      if (typeof refreshIdentityCard === 'function') refreshIdentityCard();
      if (typeof refreshIdentityProposals === 'function') refreshIdentityProposals();
      if (typeof refreshInitiativeCard === 'function') refreshInitiativeCard();
      // v2.1: workspace + hints switches (hints depends on workspace).
      const wsView = data.workspace || {};
      const hintsView = data.hints || {};
      const wsEl = document.getElementById('workspaceEnabled');
      if (wsEl) wsEl.checked = wsView.enabled === true;
      const hintsEl = document.getElementById('hintsEnabled');
      if (hintsEl) {
        hintsEl.checked = hintsView.stored === true;
        hintsEl.disabled = wsView.enabled !== true;
      }
      const depEl = document.getElementById('hintsDepNote');
      if (depEl) depEl.hidden = wsView.enabled === true;
      const hintsNotice = document.getElementById('hintsNotice');
      if (hintsNotice) hintsNotice.hidden = hintsView.noticeSeen === true;
      refreshWorkspaceCard();
    }
    const obs = await getJson('/api/observability').catch(function () { return null; });
    if (obs) {
      const embed = obs.embed || {};
      const pct = embed.coverage === null || embed.coverage === undefined ? T('ui.343') : Math.round(Number(embed.coverage) * 100) + '%';
      const es = document.getElementById('embedStatus');
      if (es) es.textContent = T('ui.359') + pct + T('ui.542') + (embed.model || T('ui.343')) + T('ui.543') + (embed.dim === null || embed.dim === undefined ? T('ui.343') : embed.dim) + T('ui.544') + embedStatusText(embed.status);
      const qs = document.getElementById('quietStatus');
      // B3 (v0.8 audit): three states. Only an explicit true is 已开启;
      // unset must not read as enabled when the default is off.
      const quietFlag = obs.quietOrganize ? obs.quietOrganize.enabled : null;
      const quietFlagText = quietFlag === true ? T('ui.353') : (quietFlag === false ? T('ui.354') : T('ui.545'));
      if (qs) qs.textContent = T('ui.546') + quietFlagText + (obs.quietOrganize && obs.quietOrganize.lastStatus ? T('ui.547') + quietStatusText(obs.quietOrganize.lastStatus) : T('ui.548'));
      const ts = document.getElementById('turnTailStatus');
      if (ts) ts.textContent = T('ui.549') + (obs.turnTail && obs.turnTail.mode === 'transparent' ? T('ui.550') : (obs.turnTail && obs.turnTail.mode === 'off' ? T('ui.551') : T('ui.552')));
    }
    await loadHabitShadows();
    await refreshProcessSettings();
  } catch (error) {
    const qs = document.getElementById('quietStatus');
    if (qs) qs.textContent = T('ui.553') + errorText(error);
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
async function saveCandidateAutoReview() {
  const el = document.getElementById('candidateAutoReviewLevel');
  await call('/api/settings/candidate-auto-review', 'POST', { level: el ? el.value : 'off' });
  refreshSettings();
}
async function saveRecallCooldown() {
  const el = document.getElementById('recallCooldownHours');
  await call('/api/settings/recall-cooldown', 'POST', { hours: el ? Number(el.value) : 24 });
  refreshSettings();
}
async function saveRecallQuality() {
  const ng = document.getElementById('recallNoiseGate');
  const au = document.getElementById('recallAllowUncertain');
  const sf = document.getElementById('recallShortCueFloor');
  const sc = document.getElementById('recallShortCueChars');
  const mm = document.getElementById('recallMmr');
  const rd = document.getElementById('recallRecentDecay');
  const sem = document.getElementById('recallSemanticOnlyFloor');
  const rg = document.getElementById('recallRelativeGate');
  const co = document.getElementById('recallCooldownHighSimOverride');
  await call('/api/settings/recall-quality', 'POST', {
    noiseGate: ng ? ng.checked : true,
    allowUncertain: au ? au.checked : false,
    shortCueFloor: sf ? Number(sf.value) : 0.62,
    shortCueChars: sc ? Number(sc.value) : 8,
    mmr: mm ? mm.checked : true,
    recentDecay: rd ? rd.checked : true,
    semanticOnlyFloor: sem ? Number(sem.value) : 0.82,
    relativeGate: rg ? Number(rg.value) : 0,
    cooldownHighSimOverride: co ? co.checked : false,
  });
  refreshSettings();
}
async function saveEmotionMemoryBoost() {
  const el = document.getElementById('emotionMemoryBoost');
  await call('/api/settings/emotion-memory-boost', 'POST', { enabled: el ? el.checked : false });
  refreshSettings();
}
/* v2.57.0 注入治理三开关：工作模式 / 每会话字数预算 / 拉模式只读工具 */
async function saveRecallGovernance() {
  const wm = document.getElementById('recallWorkMode');
  const sb = document.getElementById('recallSessionBudgetChars');
  const pt = document.getElementById('recallPullTool');
  await call('/api/settings/recall-governance', 'POST', {
    workMode: wm ? wm.checked : true,
    sessionBudgetChars: sb ? Number(sb.value) : 4000,
    pullTool: pt ? pt.checked : false,
  });
  refreshSettings();
}
/* v2.58.0 会话级记忆档位：long=长期记忆 / work=工作经验记忆(gist 层) / all=全部 */
function sessionMemoryModeLabel(mode) {
  if (mode === 'long') return T('ui.1245');
  if (mode === 'work') return T('ui.1246');
  return T('ui.1247');
}
async function loadSessionMemoryModes() {
  const box = document.getElementById('sessionMemoryModesList');
  if (!box) return;
  let modes = [];
  try {
    const data = await getJson('/api/session-memory-modes');
    modes = data && Array.isArray(data.modes) ? data.modes : [];
  } catch (error) { modes = []; }
  clearNode(box);
  const rows = modes.map(function (m) {
    const sid = String(m.sessionId || '');
    const sel = el('select');
    sel.setAttribute('aria-label', T('ui.1244'));
    for (const key of ['long', 'work', 'all']) {
      const opt = el('option', null, sessionMemoryModeLabel(key));
      opt.value = key;
      if (m.mode === key) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.onchange = function () { saveSessionMemoryMode(sid, sel.value); };
    const shown = sid.length > 22 ? sid.slice(0, 12) + '…' + sid.slice(-8) : sid;
    const when = m.updatedAt ? new Date(Number(m.updatedAt)).toLocaleString()
      : (m.lastActivityAt ? new Date(Number(m.lastActivityAt)).toLocaleString() : '—');
    return [shown, sessionMemoryModeLabel(m.mode), sel, when];
  });
  box.appendChild(lifeTable([
    { label: T('ui.1242') }, { label: T('ui.1243') }, { label: T('ui.1244') }, { label: T('ui.1248') },
  ], rows, T('ui.1249')));
}
async function saveSessionMemoryMode(sessionId, mode) {
  const st = document.getElementById('sessionMemoryModesStatus');
  if (st) st.textContent = '';
  const res = await call('/api/session-memory-modes', 'POST', { sessionId: sessionId, mode: mode });
  if (res && res.ok === false) { if (st) st.textContent = errorText(res); return; }
  if (st) st.textContent = T('ui.1250');
  await loadSessionMemoryModes();
}
async function saveEmbedEnabled(enabled) {
  await call('/api/settings/embed', 'POST', { enabled: enabled === true });
  refreshSettings();
}
/* ---- v1.0 batch 2: 情境激活 card / tag editor / guards ---- */
function contextDimLabel(dim) {
  const map = { topic: T('ui.554'), entity: T('ui.555'), scene: T('ui.556'), state: T('ui.557'), time_band: T('ui.558') };
  return map[dim] || dim;
}
function contextTagSourceLabel(source) {
  return source === 'owner' ? T('ui.559') : (source === 'rule' || source === 'process' ? T('ui.560') : T('ui.374'));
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
  return T('ui.561') + dims.join(T('punct.listSep')) + T('ui.562');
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
    weights.textContent = T('ui.563') + parts.join(' · ') + T('ui.564') + Number(c.beta || 0.2).toFixed(2) + T('ui.565');
  }
  const status = document.getElementById('contextStatus');
  if (status) {
    status.textContent = T('ui.566') + (c.enabled === true ? T('ui.353') : T('ui.567'))
      + T('ui.568') + (c.autotag === true ? T('ui.353') : T('ui.354'))
      + (c.noticeSeen === true ? T('ui.569') : T('ui.570'));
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
  if (res && res.ok) flash(T('ui.571'), 'ok');
  await refreshContextCard();
}
/* ---- v1.0 batch 4: 关联 tab (FR-48) + 图谱抽取 card (FR-54) ---- */
function graphKindLabel(kind) {
  return kind === 'entity' ? T('ui.444') : (kind === 'relation' ? T('ui.323') : (kind === 'merge' ? T('ui.572') : T('ui.317')));
}
// Audit v1.0 UX P1-2: entity types, evidence kinds and the common relation
// kinds are internal enum words — never show them raw in the visible text
// (the raw value stays available in a collapsed <details> for troubleshooting).
function graphEntityTypeLabel(type) {
  const map = {
    person: T('ui.573'), thing: T('ui.1147'), place: T('ui.1148'), event: T('ui.1149'),
    project: T('ui.574'), topic: T('ui.554'), org: T('ui.575'),
  };
  return map[type] || T('ui.554');
}
/* ---- v2.48.0: 按类型分组的实体卡（人物卡/物品卡/地点卡/事件卡/项目卡/组织卡/话题卡）---- */
const GRAPH_TYPE_ORDER = ['person', 'thing', 'place', 'event', 'project', 'topic', 'org'];
function graphTypeCardLabel(type) {
  const map = {
    person: T('ui.1150'), thing: T('ui.1151'), place: T('ui.1152'), event: T('ui.1153'),
    project: T('ui.1154'), org: T('ui.1155'), topic: T('ui.1156'),
  };
  return map[type] || T('ui.1156');
}
function graphPersonForEntity(entity, people) {
  const norm = function (v) { return String(v === undefined || v === null ? '' : v).trim().toLowerCase(); };
  const names = [];
  if (entity && entity.canonicalName) names.push(norm(entity.canonicalName));
  if (entity && Array.isArray(entity.aliases)) for (let i = 0; i < entity.aliases.length; i++) names.push(norm(entity.aliases[i]));
  const list = Array.isArray(people) ? people : [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i] || {};
    const cands = [norm(p.displayName), norm(p.alias)];
    for (let j = 0; j < names.length; j++) if (names[j] && cands.indexOf(names[j]) !== -1) return p;
  }
  return null;
}
function focusPersonCard(personId) {
  showTab('it');
  let tries = 0;
  const timer = setInterval(function () {
    tries += 1;
    const nodes = document.querySelectorAll('[data-person-id]');
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('data-person-id') === String(personId)) {
        clearInterval(timer);
        nodes[i].scrollIntoView({ block: 'center', behavior: 'smooth' });
        nodes[i].style.outline = '2px solid var(--accent, #5b9bd5)';
        setTimeout(function () { nodes[i].style.outline = ''; }, 1600);
        return;
      }
    }
    if (tries > 40) clearInterval(timer);
  }, 100);
}
function focusEntityCard(entityId) {
  showTab('graph');
  let tries = 0;
  const timer = setInterval(function () {
    tries += 1;
    const nodes = document.querySelectorAll('[data-entity-id]');
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('data-entity-id') === String(entityId)) {
        clearInterval(timer);
        if (nodes[i].tagName === 'DETAILS') nodes[i].open = true;
        nodes[i].scrollIntoView({ block: 'center', behavior: 'smooth' });
        nodes[i].style.outline = '2px solid var(--accent, #5b9bd5)';
        setTimeout(function () { nodes[i].style.outline = ''; }, 1600);
        return;
      }
    }
    if (tries > 40) clearInterval(timer);
  }, 100);
}
function renderGraphEntityCard(e, rels, people, map) {
  const card = el('details', 'item');
  card.setAttribute('data-entity-id', String(e.id || ''));
  const head = el('summary', 'item-head');
  head.appendChild(el('b', null, String(e.canonicalName || T('ui.1130'))));
  // v2.51.0 审计 P2-8：/api/graph 只回 confirmed 实体 → 「已确认」徽章永远是同一句，
  // 「待确认」分支永不可达。只在非 confirmed 时打「待确认」徽章（若将来 API 带回候选）。
  if (e.status !== 'confirmed') head.appendChild(badge(T('ui.1157'), 'muted'));
  card.appendChild(head);
  if (Array.isArray(e.aliases) && e.aliases.length) {
    card.appendChild(el('div', 'hint', T('ui.615') + e.aliases.join(T('punct.listSep')) + T('punct.parenClose')));
  }
  let evidenceCount = 0;
  for (let i = 0; i < rels.length; i++) {
    const r = rels[i];
    if (Array.isArray(r.evidence)) evidenceCount += r.evidence.length;
    else if (Array.isArray(r.evidenceRefs)) evidenceCount += r.evidenceRefs.length;
  }
  card.appendChild(el('div', 'hint', T('ui.1159', { relations: rels.length, evidence: evidenceCount })));
  if ((e.type || '') === 'person') {
    const p = graphPersonForEntity(e, people);
    // v2.54.0：点开节点直接展开人物卡（称呼/关系/档位/备注/稳定·近期/最近见到）
    if (p) card.appendChild(personDetailCard(p));
  }
  for (let i = 0; i < rels.length; i++) {
    const r = rels[i];
    const item = el('div', 'item');
    item.appendChild(el('div', 'item-head', graphNameOf(map, r.fromEntityId) + ' — ' + graphRelationKindLabel(r.kind) + ' → ' + graphNameOf(map, r.toEntityId)));
    const evidence = Array.isArray(r.evidence) ? r.evidence : [];
    for (let j = 0; j < evidence.length; j++) item.appendChild(graphEvidenceRow(evidence[j]));
    if (evidence.length === 0) item.appendChild(el('div', 'hint', T('ui.617')));
    card.appendChild(item);
  }
  return card;
}
function graphRelationKindLabel(kind) {
  const raw = String(kind === undefined || kind === null ? '' : kind).trim();
  const map = {
    related_to: T('ui.576'), relates_to: T('ui.576'), relation: T('ui.576'), uses: T('ui.577'), use: T('ui.577'),
    works_on: T('ui.578'), works_at: T('ui.579'), belongs_to: T('ui.580'), part_of: T('ui.580'), member_of: T('ui.581'),
    located_in: T('ui.582'), lives_in: T('ui.583'), likes: T('ui.584'), loves: T('ui.584'), knows: T('ui.585'),
    friend: T('ui.586'), friends: T('ui.586'), colleague: T('ui.587'), family: T('ui.588'), owns: T('ui.589'),
    created_by: T('ui.590'), mentions: T('ui.591'), depends_on: T('ui.592'), prefers: T('ui.495'), supports: T('ui.491'),
    helps: T('ui.593'), studies: T('ui.594'), interested_in: T('ui.595'), participant_of: T('ui.578'),
  };
  if (!raw) return T('ui.596');
  if (map[raw.toLowerCase()]) return map[raw.toLowerCase()];
  if (/[\\u4e00-\\u9fff]/.test(raw)) return raw;
  return T('ui.596');
}
function graphRawDetails(raw) {
  const value = String(raw === undefined || raw === null ? '' : raw);
  if (!value) return null;
  const box = el('details');
  box.appendChild(el('summary', null, T('ui.597')));
  box.appendChild(el('div', null, value));
  return box;
}
function graphNameOf(map, id) {
  return map[id] ? map[id].canonicalName : T('ui.598') + String(id || '').slice(0, 12) + '…' + T('punct.parenClose');
}
function graphCandidateSummary(c) {
  const p = (c && c.payload) || {};
  if (c.kind === 'entity') {
    return (p.name || T('ui.599')) + ' · ' + graphEntityTypeLabel(p.type)
      + ((p.aliases && p.aliases.length) ? T('ui.600') + p.aliases.join(T('punct.listSep')) : '')
      + (p.linkToEntityId ? T('ui.601') : '');
  }
  if (c.kind === 'relation') {
    return (p.fromName || p.fromEntityId || '?') + ' → ' + (p.toName || p.toEntityId || '?') + ' · ' + graphRelationKindLabel(p.kind)
      + (p.conflictWithConfirmed ? T('ui.602') : '');
  }
  if (c.kind === 'merge') {
    const ids = Array.isArray(p.candidateEntityIds) ? p.candidateEntityIds.join(' / ') : '';
    return (p.sourceName || ids || p.alias || '?') + ' → ' + (p.targetName || T('ui.603'))
      + (p.reason === 'ambiguous_alias' ? T('ui.604') : '');
  }
  return T('ui.605');
}
function graphEvidenceText(entry) {
  const kind = typeof entry === 'string' ? '' : (entry.evidenceKind || entry.evidence_kind || '');
  const map = { episode: T('ui.373'), episode_mention: T('ui.511'), document: T('ui.606'), document_version: T('ui.607') };
  return map[kind] || T('ui.512');
}
function graphEvidenceRaw(entry) {
  if (typeof entry === 'string') return entry;
  return String(entry.evidenceKind || entry.evidence_kind || '') + ' · ' + String(entry.evidenceRef || entry.evidence_ref || '');
}
function graphEvidenceRow(entry) {
  const row = el('div', 'hint', T('ui.608') + graphEvidenceText(entry));
  const raw = graphEvidenceRaw(entry);
  if (raw && raw !== ' · ') {
    const detail = graphRawDetails(raw);
    if (detail) row.appendChild(detail);
  }
  return row;
}
/* ---- v2.47.0: 我的关系（以我为中心）—— 只读派生视图 ---- */
function selfBandLabel(band) {
  return band === 'owner_exclusive' ? T('ui.1275') : band === 'deeply_distant' ? T('ui.1266') : band === 'strongly_distant' ? T('ui.1265') : band === 'distant' ? T('ui.1264')
    : band === 'passing' ? T('ui.1105') : band === 'known' ? T('ui.1106') : band === 'familiar' ? T('ui.1107')
    : band === 'important' ? T('ui.1109') : band === 'unforgettable' ? T('ui.1110') : T('ui.1108');
}
/* ---- v2.69.0: 短期互动状态（avoidant/hurt/relaxed/lively/warm/close/affectionate）---- */
function selfInteractionBandLabel(band) {
  return band === 'avoidant' ? T('ui.1268') : band === 'hurt' ? T('ui.1269') : band === 'lively' ? T('ui.1271')
    : band === 'warm' ? T('ui.1272') : band === 'close' ? T('ui.1273') : band === 'affectionate' ? T('ui.1274')
    : T('ui.1270');
}
function selfEventKindLabel(kind) {
  return kind === 'thanks' ? T('ui.1120') : kind === 'apology' ? T('ui.1121') : kind === 'share_self' ? T('ui.1122')
    : kind === 'return_next_day' ? T('ui.1123') : kind === 'insult_joke' ? T('ui.1124') : kind === 'insult_real' ? T('ui.1125') : String(kind || '');
}
async function loadSelfRelations() {
  const box = document.getElementById('selfRelationsBody');
  if (!box) return;
  try {
    const data = await getJson('/api/self-relations');
    renderSelfRelations(data);
  } catch (error) { flash(T('ui.1145') + errorText(error), 'danger'); }
}
/* ---- v2.54.0: 统一的带表头表格 —— 关系区所有表都用它（thead/th scope=col） ---- */
function fillLifeCell(td, value) {
  if (value === undefined || value === null || value === '') { td.textContent = T('ui.1130'); return; }
  if (value instanceof Node) { td.appendChild(value); return; }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) fillLifeCell(td, value[i]);
    return;
  }
  td.appendChild(document.createTextNode(String(value)));
}
function lifeTable(columns, rows, emptyText) {
  const wrap = el('div', 'table-wrap');
  if (!Array.isArray(rows) || rows.length === 0) {
    if (emptyText !== undefined && emptyText !== null) wrap.appendChild(el('div', 'empty', String(emptyText)));
    return wrap;
  }
  const table = el('table', 'life-table');
  const thead = el('thead');
  const htr = el('tr');
  for (let i = 0; i < columns.length; i++) {
    const th = el('th');
    th.scope = 'col';
    if (columns[i].className) th.className = columns[i].className;
    th.textContent = columns[i].label === undefined || columns[i].label === null ? '' : String(columns[i].label);
    htr.appendChild(th);
  }
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  for (let r = 0; r < rows.length; r++) {
    const tr = el('tr');
    const row = rows[r] || {};
    for (let c = 0; c < columns.length; c++) {
      const td = el('td');
      if (columns[c].className) td.className = columns[c].className;
      fillLifeCell(td, Array.isArray(row) ? row[c] : row[columns[c].key]);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}
function personKvRow(label, value) {
  const row = el('div', 'kv');
  row.appendChild(el('b', null, String(label)));
  row.appendChild(el('span', null, String(value === undefined || value === null || value === '' ? T('ui.1130') : value)));
  return row;
}
/* 人物卡展开（点关系网节点 / 详情里用）：称呼、关系、档位、备注、稳定/近期、最近见到、事件 */
function personDetailCard(p, opts) {
  const o = opts || {};
  const card = el('div', 'person-detail');
  const head = el('div', 'item-meta');
  head.appendChild(el('b', null, String(p.displayName || p.alias || T('ui.1130'))));
  if (p.isOwner) head.appendChild(badge(T('ui.1098'), 'info'));
  if (p.band) head.appendChild(badge(selfBandLabel(p.displayBand || p.band), 'info'));
  card.appendChild(head);
  card.appendChild(personKvRow(T('ui.1202'), p.alias));
  card.appendChild(personKvRow(T('ui.1091'), p.relation));
  if (p.band) card.appendChild(personKvRow(T('ui.1203'), selfBandLabel(p.displayBand || p.band)));
  if (p.note) card.appendChild(personKvRow(T('ui.1094'), p.note));
  if (p.staticNote) card.appendChild(personKvRow(T('ui.1103'), p.staticNote));
  if (p.dynamicNote) card.appendChild(personKvRow(T('ui.1104'), p.dynamicNote));
  if (p.lastSeenAt) card.appendChild(personKvRow(T('ui.1219'), fmtTime(p.lastSeenAt)));
  if (typeof p.eventCount === 'number') card.appendChild(personKvRow(T('ui.1205'), String(p.eventCount)));
  const evs = Array.isArray(p.recentEvents) ? p.recentEvents : [];
  if (evs.length > 0) {
    const parts = [];
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i] || {};
      const sign = Number(ev.delta) > 0 ? '+' : '';
      parts.push(((ev.day ? String(ev.day) + ' ' : '') + selfEventKindLabel(ev.kind) + ' ' + sign + String(Number(ev.delta) || 0)).trim());
    }
    card.appendChild(personKvRow(T('ui.1220'), parts.join(T('punct.semicolon'))));
  }
  const btn = el('button', 'btn btn-sm', T('ui.1162'));
  btn.type = 'button';
  btn.onclick = function () { focusPersonCard(p.id); };
  card.appendChild(btn);
  if (o.note) card.appendChild(el('div', 'hint', String(o.note)));
  return card;
}
function renderSelfRelations(data) {
  const box = document.getElementById('selfRelationsBody');
  if (!box) return;
  clearNode(box);
  renderSelfRadial(data);
  const self = (data && data.self) || {};
  const people = (data && Array.isArray(data.people)) ? data.people : [];
  const prefs = (data && Array.isArray(data.preferences)) ? data.preferences : [];
  const sums = (data && Array.isArray(data.relationshipSummaries)) ? data.relationshipSummaries : [];
  const events = (data && Array.isArray(data.recentEvents)) ? data.recentEvents : [];
  const nameById = {};
  for (let i = 0; i < people.length; i++) nameById[people[i].id] = people[i].displayName || people[i].alias || people[i].id;

  const selfRow = el('div', 'item');
  const selfMeta = el('div', 'item-meta');
  selfMeta.appendChild(badge(T('ui.1136'), 'info'));
  selfMeta.appendChild(el('b', null, String(self.name || T('ui.1130'))));
  if (self.selfName) selfMeta.appendChild(el('span', 'hint', T('punct.parenOpen') + self.selfName + T('punct.parenClose')));
  selfRow.appendChild(selfMeta);
  if (self.tone) selfRow.appendChild(el('div', 'hint', String(self.tone)));
  box.appendChild(selfRow);

  // 人物表：人物 | 称呼 | 关系 | 档位 | 备注（稳定 · 近期）| 事件数 | 操作
  const peopleTitle = el('h3', null, T('ui.1137') + ' ');
  peopleTitle.appendChild(badge(String(people.length), 'muted'));
  box.appendChild(peopleTitle);
  const peopleCols = [
    { label: T('ui.1126') }, { label: T('ui.1202') }, { label: T('ui.1091') },
    { label: T('ui.1203') }, { label: T('ui.1204') }, { label: T('ui.1205'), className: 'num' },
    { label: T('ui.1206') },
  ];
  const peopleRows = people.map(function (p) {
    const nameCell = el('span');
    nameCell.appendChild(el('b', null, String(p.displayName || p.alias || T('ui.1130'))));
    if (p.isOwner) { nameCell.appendChild(document.createTextNode(' ')); nameCell.appendChild(badge(T('ui.1098'), 'info')); }
    const noteBits = [];
    if (p.staticNote) noteBits.push(T('ui.1217') + p.staticNote);
    if (p.dynamicNote) noteBits.push(T('ui.1218') + p.dynamicNote);
    const noteCell = el('span', null, noteBits.length ? noteBits.join(' · ') : T('ui.1130'));
    const actCell = el('span');
    const btn = el('button', 'btn btn-sm', T('ui.1162'));
    btn.type = 'button';
    btn.onclick = function () { focusPersonCard(p.id); };
    actCell.appendChild(btn);
    return [
      nameCell,
      p.alias ? String(p.alias) : T('ui.1130'),
      p.relation ? String(p.relation) : T('ui.1130'),
      p.band ? selfBandLabel(p.displayBand || p.band) : T('ui.1130'),
      noteCell,
      String(Number(p.eventCount) || 0),
      actCell,
    ];
  });
  box.appendChild(lifeTable(peopleCols, peopleRows, T('ui.1141')));

  // 喜好表：喜好 | 置信度 | 相关物品卡
  const prefsTitle = el('h3', null, T('ui.1138') + ' ');
  prefsTitle.appendChild(badge(String(prefs.length), 'muted'));
  box.appendChild(prefsTitle);
  const prefCols = [{ label: T('ui.1138') }, { label: T('ui.1215'), className: 'num' }, { label: T('ui.1216') }];
  const prefRows = prefs.map(function (pr) {
    const conf = pr.confidence === null || pr.confidence === undefined || !Number.isFinite(Number(pr.confidence))
      ? T('ui.1130') : Math.round(Number(pr.confidence) * 100) + '%';
    let thingCell = el('span', 'hint', '—');
    if (pr.thing && pr.thing.name) {
      thingCell = el('span');
      const link = el('button', 'btn btn-sm', T('ui.1163', { name: String(pr.thing.name) }));
      link.type = 'button';
      link.onclick = function () { focusEntityCard(pr.thing.id); };
      thingCell.appendChild(link);
    }
    return [String(pr.content || ''), conf, thingCell];
  });
  box.appendChild(lifeTable(prefCols, prefRows, T('ui.1142')));

  // 关系印象表：对象 | 摘要 | 依据数 | 需复核
  const sumsTitle = el('h3', null, T('ui.1139') + ' ');
  sumsTitle.appendChild(badge(String(sums.length), 'muted'));
  box.appendChild(sumsTitle);
  const sumCols = [{ label: T('ui.1207') }, { label: T('ui.1208') }, { label: T('ui.1209'), className: 'num' }, { label: T('ui.1210') }];
  const sumRows = sums.map(function (s) {
    let reviewCell = el('span', 'hint', '—');
    if (s.reviewNeeded) {
      reviewCell = el('span');
      reviewCell.appendChild(badge(T('ui.1210'), 'warn'));
      if (s.reviewNote) reviewCell.appendChild(document.createTextNode(' ' + String(s.reviewNote)));
    }
    return [
      String(s.target || T('ui.1130')),
      String(s.summary || ''),
      String(Number(s.evidenceCount) || 0),
      reviewCell,
    ];
  });
  box.appendChild(lifeTable(sumCols, sumRows, T('ui.1143')));

  // 关系事件表：日期 | 人物 | 类型 | 加减分 | 来源
  const evTitle = el('h3', null, T('ui.1140') + ' ');
  evTitle.appendChild(badge(String(events.length), 'muted'));
  box.appendChild(evTitle);
  const evCols = [{ label: T('ui.1211') }, { label: T('ui.1126') }, { label: T('ui.1212') }, { label: T('ui.1213'), className: 'num' }, { label: T('ui.1214') }];
  const evRows = events.map(function (ev) {
    const sign = Number(ev.delta) > 0 ? '+' : '';
    return [
      String(ev.day || (ev.createdAt ? fmtTime(ev.createdAt) : '')),
      String(nameById[ev.personId] || ev.personId || T('ui.1130')),
      selfEventKindLabel(ev.kind),
      sign + String(Number(ev.delta) || 0),
      ev.source === 'ui' ? T('ui.1117') : String(ev.source || ''),
    ];
  });
  box.appendChild(lifeTable(evCols, evRows, T('ui.1144')));
}
/* ---- v2.49.0: 图谱手写 SVG（无外部依赖；CSP 只放行 inline） ---- */
const SVG_NS = 'http' + '://www.w3.org/2000/svg';
let graphViewMode = 'graph';
let graphData = null;
let graphFilterType = null;
let graphSearchText = '';

function svgEl(tag, attrs, text) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const key in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, key) && attrs[key] !== undefined && attrs[key] !== null) {
        node.setAttribute(key, String(attrs[key]));
      }
    }
  }
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function graphNodeRadius(degree) { return 6 + Math.min(8, Math.sqrt(Math.max(0, Number(degree) || 0)) * 3); }
function graphLayout(nodes, links, width, height) {
  const n = nodes.length;
  const pos = [];
  for (let i = 0; i < n; i++) {
    let type = String(nodes[i].type || 'topic');
    if (GRAPH_TYPE_ORDER.indexOf(type) === -1) type = 'topic';
    const ti = GRAPH_TYPE_ORDER.indexOf(type);
    const angle = (Math.PI * 2 * ti / GRAPH_TYPE_ORDER.length) + (i % 4) * 0.18;
    const rad = Math.min(width, height) * 0.24 + (i % 5) * 9;
    pos.push({ x: width / 2 + Math.cos(angle) * rad, y: height / 2 + Math.sin(angle) * rad });
  }
  const k = 96;
  for (let step = 0; step < 60; step++) {
    const fx = new Array(n).fill(0);
    const fy = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x;
        let dy = pos[i].y - pos[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = (i - j) + 0.5; dy = (j - i) + 0.5; d2 = dx * dx + dy * dy; }
        const force = (k * k) / d2 * 0.5;
        fx[i] += dx * force; fy[i] += dy * force;
        fx[j] -= dx * force; fy[j] -= dy * force;
      }
      fx[i] += (width / 2 - pos[i].x) * 0.02;
      fy[i] += (height / 2 - pos[i].y) * 0.02;
    }
    for (let li = 0; li < links.length; li++) {
      const a = links[li].a; const b = links[li].b;
      const dx = pos[b].x - pos[a].x; const dy = pos[b].y - pos[a].y;
      const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const f = (d - k) * 0.02;
      fx[a] += (dx / d) * f; fy[a] += (dy / d) * f;
      fx[b] -= (dx / d) * f; fy[b] -= (dy / d) * f;
    }
    for (let i = 0; i < n; i++) {
      pos[i].x += Math.max(-24, Math.min(24, fx[i]));
      pos[i].y += Math.max(-24, Math.min(24, fy[i]));
      pos[i].x = Math.max(40, Math.min(width - 40, pos[i].x));
      pos[i].y = Math.max(30, Math.min(height - 30, pos[i].y));
    }
  }
  return pos;
}
function graphFilteredData(data) {
  const entities = (data && Array.isArray(data.entities)) ? data.entities : [];
  const relations = (data && Array.isArray(data.relations)) ? data.relations : [];
  const q = String(graphSearchText || '').trim().toLowerCase();
  const keep = {};
  const list = [];
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (!e || !e.id) continue;
    const type = String(e.type || 'topic');
    if (graphFilterType && type !== graphFilterType) continue;
    if (q) {
      const hay = (String(e.canonicalName || '') + ' ' + (Array.isArray(e.aliases) ? e.aliases.join(' ') : '')).toLowerCase();
      if (hay.indexOf(q) === -1) continue;
    }
    keep[e.id] = true;
    list.push(e);
  }
  const rels = [];
  for (let i = 0; i < relations.length; i++) {
    const r = relations[i];
    if (r && keep[r.fromEntityId] && keep[r.toEntityId]) rels.push(r);
  }
  return { entities: list, relations: rels };
}
function graphHighlight(index, nbr, edgeEls, nodeEls, edgeList, edgeLabels) {
  for (let i = 0; i < nodeEls.length; i++) {
    const on = index < 0 || i === index || (nbr[index] && nbr[index][i]);
    nodeEls[i].classList.toggle('dim', index >= 0 && !on);
    nodeEls[i].classList.toggle('hl', index >= 0 && on && i !== index);
  }
  for (let i = 0; i < edgeEls.length; i++) {
    const e = edgeList[i];
    const on = index >= 0 && (e.a === index || e.b === index);
    edgeEls[i].classList.toggle('dim', index >= 0 && !on);
    edgeEls[i].classList.toggle('hl', on);
    if (edgeLabels && edgeLabels[i]) edgeLabels[i].classList.toggle('hl', on);
  }
}
function selectGraphNode(entityId) {
  const box = document.getElementById('graphDetail');
  if (!box) return;
  clearNode(box);
  const data = graphData || {};
  const entities = Array.isArray(data.entities) ? data.entities : [];
  const relations = Array.isArray(data.relations) ? data.relations : [];
  let entity = null;
  for (let i = 0; i < entities.length; i++) if (entities[i] && entities[i].id === entityId) { entity = entities[i]; break; }
  if (!entity) { box.hidden = true; return; }
  const map = {};
  for (let i = 0; i < entities.length; i++) map[entities[i].id] = entities[i];
  const rels = [];
  for (let i = 0; i < relations.length; i++) {
    const r = relations[i];
    if (r && (r.fromEntityId === entityId || r.toEntityId === entityId)) rels.push(r);
  }
  const people = Array.isArray(data.people) ? data.people : [];
  box.hidden = false;
  const card = renderGraphEntityCard(entity, rels, people, map);
  try { card.open = true; } catch (ignored) { /* details.open is best effort */ }
  box.appendChild(card);
}
function renderGraphSvg() {
  const wrap = document.getElementById('graphSvgWrap');
  if (!wrap) return;
  clearNode(wrap);
  const data = graphData || {};
  const all = Array.isArray(data.entities) ? data.entities : [];
  if (all.length === 0) {
    const empty = el('div', 'empty', T('ui.1194'));
    const row = el('div', 'btn-row');
    const btn = el('button', 'btn btn-sm btn-primary', T('ui.1195'));
    btn.type = 'button';
    btn.onclick = function () { runGraphExtractNow(); };
    row.appendChild(btn);
    empty.appendChild(row);
    wrap.appendChild(empty);
    return;
  }
  const filtered = graphFilteredData(data);
  if (filtered.entities.length === 0) { wrap.appendChild(el('div', 'empty', T('ui.1193'))); return; }
  const W = 1200; const H = 720;
  const svg = svgEl('svg', {
    viewBox: '0 0 ' + W + ' ' + H, class: 'graph-svg', role: 'img',
    'aria-label': T('ui.1192', { nodes: filtered.entities.length, relations: filtered.relations.length }),
  });
  const idx = {};
  const deg = {};
  for (let i = 0; i < filtered.entities.length; i++) {
    idx[filtered.entities[i].id] = i;
    deg[filtered.entities[i].id] = 0;
  }
  const edgeList = [];
  for (let i = 0; i < filtered.relations.length; i++) {
    const r = filtered.relations[i];
    const a = idx[r.fromEntityId]; const b = idx[r.toEntityId];
    if (a === undefined || b === undefined || a === b) continue;
    edgeList.push({ a: a, b: b, rel: r });
    deg[r.fromEntityId] += 1; deg[r.toEntityId] += 1;
  }
  const pos = graphLayout(filtered.entities, edgeList, W, H);
  const nbr = [];
  for (let i = 0; i < filtered.entities.length; i++) nbr.push({});
  const edgeLayer = svgEl('g', { class: 'graph-edges' });
  const edgeEls = [];
  const edgeLabels = [];
  const edgeLabelLayer = svgEl('g', { class: 'graph-edge-labels' });
  for (let i = 0; i < edgeList.length; i++) {
    const e = edgeList[i];
    const line = svgEl('line', {
      x1: pos[e.a].x.toFixed(1), y1: pos[e.a].y.toFixed(1),
      x2: pos[e.b].x.toFixed(1), y2: pos[e.b].y.toFixed(1),
      class: 'gedge' + (e.rel.status === 'proposed' ? ' proposed' : ''),
    });
    line.appendChild(svgEl('title', null,
      String(filtered.entities[e.a].canonicalName || '') + ' — ' + graphRelationKindLabel(e.rel.kind)
      + ' → ' + String(filtered.entities[e.b].canonicalName || '')));
    edgeLayer.appendChild(line);
    edgeEls.push(line);
    // v2.54.0: 连线上写关系描述（kind 的短标签）；边多时只 hover 才亮出来。
    const kindText = graphRelationKindLabel(e.rel.kind);
    if (kindText) {
      const mx = (pos[e.a].x + pos[e.b].x) / 2;
      const my = (pos[e.a].y + pos[e.b].y) / 2;
      const el2 = svgEl('text', { x: mx.toFixed(1), y: (my - 4).toFixed(1), 'text-anchor': 'middle', class: 'gedge-label' }, kindText);
      edgeLabelLayer.appendChild(el2);
      edgeLabels.push(el2);
    }
    nbr[e.a][e.b] = true; nbr[e.b][e.a] = true;
  }
  svg.appendChild(edgeLayer);
  svg.appendChild(edgeLabelLayer);
  if (edgeList.length > 30) svg.setAttribute('class', 'graph-svg dense');
  const nodeLayer = svgEl('g', { class: 'graph-nodes' });
  const nodeEls = [];
  for (let i = 0; i < filtered.entities.length; i++) {
    const e = filtered.entities[i];
    let type = String(e.type || 'topic');
    if (GRAPH_TYPE_ORDER.indexOf(type) === -1) type = 'topic';
    const r = graphNodeRadius(deg[e.id]);
    const gnode = svgEl('g', {
      class: 'gnode g-' + type,
      transform: 'translate(' + pos[i].x.toFixed(1) + ',' + pos[i].y.toFixed(1) + ')',
      tabindex: '0', role: 'button', 'aria-label': String(e.canonicalName || ''),
    });
    gnode.appendChild(svgEl('circle', { r: r + 12, class: 'hit' }));
    gnode.appendChild(svgEl('circle', { r: r }));
    const label = String(e.canonicalName || '');
    gnode.appendChild(svgEl('text', { y: r + 14, 'text-anchor': 'middle', class: 'gnode-label' }, label.length > 10 ? label.slice(0, 10) + '…' : label));
    gnode.appendChild(svgEl('title', null, label + (e.status === 'confirmed' ? '' : ' (' + T('ui.1157') + ')')));
    gnode.addEventListener('mouseenter', function () { graphHighlight(i, nbr, edgeEls, nodeEls, edgeList, edgeLabels); });
    gnode.addEventListener('mouseleave', function () { graphHighlight(-1, nbr, edgeEls, nodeEls, edgeList, edgeLabels); });
    gnode.addEventListener('click', function () { selectGraphNode(e.id); });
    gnode.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectGraphNode(e.id); }
    });
    nodeLayer.appendChild(gnode);
    nodeEls.push(gnode);
  }
  svg.appendChild(nodeLayer);
  wrap.appendChild(svg);
}
function renderGraphTypeChips() {
  const box = document.getElementById('graphTypeChips');
  if (!box) return;
  clearNode(box);
  const entities = (graphData && Array.isArray(graphData.entities)) ? graphData.entities : [];
  const counts = {};
  for (let i = 0; i < entities.length; i++) {
    let t = String(entities[i].type || 'topic');
    if (GRAPH_TYPE_ORDER.indexOf(t) === -1) t = 'topic';
    counts[t] = (counts[t] || 0) + 1;
  }
  const all = el('button', 'chip-btn' + (graphFilterType ? '' : ' active'), T('ui.1190'));
  all.type = 'button';
  all.onclick = function () { graphFilterType = null; renderGraphView(); };
  box.appendChild(all);
  for (let i = 0; i < GRAPH_TYPE_ORDER.length; i++) {
    const type = GRAPH_TYPE_ORDER[i];
    if (!counts[type]) continue;
    const btn = el('button', 'chip-btn' + (graphFilterType === type ? ' active' : ''), graphEntityTypeLabel(type) + ' ' + counts[type]);
    btn.type = 'button';
    btn.onclick = function () { graphFilterType = (graphFilterType === type ? null : type); renderGraphView(); };
    box.appendChild(btn);
  }
}
function renderGraphView() {
  if (graphData) renderGraphSvg();
  renderGraphTypeChips();
}
function onGraphSearch(value) {
  graphSearchText = String(value || '');
  renderGraphView();
}
function resetGraphFilter() {
  graphFilterType = null;
  graphSearchText = '';
  const input = document.getElementById('graphSearch');
  if (input) input.value = '';
  renderGraphView();
}
function setGraphViewMode(mode) {
  graphViewMode = mode === 'list' ? 'list' : 'graph';
  const isList = graphViewMode === 'list';
  const wrap = document.getElementById('graphSvgWrap');
  const list = document.getElementById('graphEntities');
  const detail = document.getElementById('graphDetail');
  const hint = document.getElementById('graphHint');
  const chips = document.getElementById('graphTypeChips');
  const search = document.getElementById('graphSearch');
  const btn = document.getElementById('graphViewToggle');
  if (wrap) wrap.hidden = isList;
  if (chips) chips.hidden = isList;
  if (list) list.hidden = !isList;
  if (detail && isList) detail.hidden = true;
  if (hint) hint.hidden = isList;
  if (search) search.hidden = isList;
  if (btn) btn.textContent = isList ? T('ui.1187') : T('ui.1188');
}
function toggleGraphView() { setGraphViewMode(graphViewMode === 'list' ? 'graph' : 'list'); }
/* v2.54.0: 径向图节点展开 —— 点人物看完整人物卡，点物品看物品卡 */
function selfRelationShowPerson(p) {
  const box = document.getElementById('selfRelationsDetail');
  if (!box) return;
  clearNode(box);
  box.hidden = false;
  box.appendChild(personDetailCard(p));
}
function selfRelationShowThing(t) {
  const box = document.getElementById('selfRelationsDetail');
  if (!box) return;
  clearNode(box);
  box.hidden = false;
  const card = el('div', 'person-detail');
  card.appendChild(el('b', null, String(t.name || T('ui.1130'))));
  if (Array.isArray(t.aliases) && t.aliases.length) {
    card.appendChild(el('div', 'hint', T('ui.615') + t.aliases.join(T('punct.listSep')) + T('punct.parenClose')));
  }
  const btn = el('button', 'btn btn-sm', T('ui.1163', { name: String(t.name || '') }));
  btn.type = 'button';
  btn.onclick = function () { focusEntityCard(t.id); };
  card.appendChild(btn);
  box.appendChild(card);
}
function renderSelfRadial(data) {
  const wrap = document.getElementById('selfRelationsSvg');
  if (!wrap) return;
  clearNode(wrap);
  const detail = document.getElementById('selfRelationsDetail');
  if (detail) { detail.hidden = true; clearNode(detail); }
  const self = (data && data.self) || {};
  const people = (data && Array.isArray(data.people)) ? data.people : [];
  const prefs = (data && Array.isArray(data.preferences)) ? data.preferences : [];
  let things = (data && Array.isArray(data.things)) ? data.things.slice() : [];
  if (things.length === 0) {
    for (let i = 0; i < prefs.length; i++) {
      const t = prefs[i] && prefs[i].thing;
      if (t && t.name && !things.some(function (x) { return x && x.id === t.id; })) things.push({ id: t.id, name: t.name });
    }
  }
  if (people.length === 0 && things.length === 0) { wrap.appendChild(el('div', 'empty', T('ui.1197'))); return; }
  const W = 660; const H = 560; const cx = W / 2; const cy = H / 2;
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'graph-svg', role: 'img', 'aria-label': T('ui.1198') });
  // v2.69.1：owner 的展示档位「专属联结」放最外圈最前（ring 对应新值）。
  const order = ['owner_exclusive', 'unforgettable', 'important', 'close', 'familiar', 'known', 'passing', 'distant', 'strongly_distant', 'deeply_distant'];
  const ring = { owner_exclusive: 78, unforgettable: 96, important: 118, close: 140, familiar: 162, known: 184, passing: 206, distant: 228, strongly_distant: 250, deeply_distant: 272 };
  const sorted = people.slice().sort(function (a, b) {
    const ia = order.indexOf(a && (a.displayBand || a.band)); const ib = order.indexOf(b && (b.displayBand || b.band));
    return (ia === -1 ? 9 : ia) - (ib === -1 ? 9 : ib);
  });
  const edgeLayer = svgEl('g', { class: 'graph-edges' });
  const edgeLabelLayer = svgEl('g', { class: 'graph-edge-labels' });
  const nodeLayer = svgEl('g', { class: 'graph-nodes' });
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i] || {};
    const rad = ring[p.displayBand || p.band] || 150;
    const angle = -Math.PI / 2 + (i / Math.max(1, sorted.length)) * Math.PI * 2;
    const x = cx + Math.cos(angle) * rad;
    const y = cy + Math.sin(angle) * rad;
    edgeLayer.appendChild(svgEl('line', { x1: cx, y1: cy, x2: x.toFixed(1), y2: y.toFixed(1), class: 'gedge' }));
    // v2.54.0：连线上写关系（没有关系名就写档位名）
    const relText = p.relation ? String(p.relation) : (p.band ? selfBandLabel(p.displayBand || p.band) : '');
    if (relText) {
      edgeLabelLayer.appendChild(svgEl('text', {
        x: ((cx + x) / 2).toFixed(1), y: ((cy + y) / 2 - 4).toFixed(1),
        'text-anchor': 'middle', class: 'gedge-label',
      }, relText));
    }
    const name = String(p.displayName || p.alias || T('ui.1130'));
    const node = svgEl('g', {
      class: 'gnode g-person', transform: 'translate(' + x.toFixed(1) + ',' + y.toFixed(1) + ')',
      tabindex: '0', role: 'button', 'aria-label': name,
    });
    node.appendChild(svgEl('circle', { r: 18, class: 'hit' }));
    node.appendChild(svgEl('circle', { r: 10 }));
    node.appendChild(svgEl('text', { y: 25, 'text-anchor': 'middle', class: 'gnode-label' }, name.length > 8 ? name.slice(0, 8) + '…' : name));
    const tip = name + (p.band ? ' · ' + selfBandLabel(p.displayBand || p.band) : '') + (p.relation ? ' · ' + String(p.relation) : '');
    node.appendChild(svgEl('title', null, tip));
    node.addEventListener('click', function () { selfRelationShowPerson(p); });
    node.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selfRelationShowPerson(p); }
    });
    nodeLayer.appendChild(node);
  }
  for (let i = 0; i < things.length; i++) {
    const t = things[i] || {};
    const angle = -Math.PI / 2 + ((i + 0.5) / Math.max(1, things.length)) * Math.PI * 2;
    const rad = 232;
    const x = cx + Math.cos(angle) * rad;
    const y = cy + Math.sin(angle) * rad;
    edgeLayer.appendChild(svgEl('line', { x1: cx, y1: cy, x2: x.toFixed(1), y2: y.toFixed(1), class: 'gedge' }));
    edgeLabelLayer.appendChild(svgEl('text', {
      x: ((cx + x) / 2).toFixed(1), y: ((cy + y) / 2 - 4).toFixed(1),
      'text-anchor': 'middle', class: 'gedge-label',
    }, T('ui.1147')));
    const tn = String(t.name || '');
    const node = svgEl('g', {
      class: 'gnode g-thing', transform: 'translate(' + x.toFixed(1) + ',' + y.toFixed(1) + ')',
      tabindex: '0', role: 'button', 'aria-label': tn,
    });
    node.appendChild(svgEl('circle', { r: 16, class: 'hit' }));
    node.appendChild(svgEl('circle', { r: 8 }));
    node.appendChild(svgEl('text', { y: 22, 'text-anchor': 'middle', class: 'gnode-label' }, tn.length > 8 ? tn.slice(0, 8) + '…' : tn));
    node.appendChild(svgEl('title', null, tn));
    node.addEventListener('click', function () { selfRelationShowThing(t); });
    node.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selfRelationShowThing(t); }
    });
    nodeLayer.appendChild(node);
  }
  const center = svgEl('g', { class: 'gnode g-center', transform: 'translate(' + cx + ',' + cy + ')' });
  center.appendChild(svgEl('circle', { r: 28 }));
  center.appendChild(svgEl('text', { y: 46, 'text-anchor': 'middle', class: 'gnode-label' }, String(self.selfName || T('ui.1199'))));
  center.appendChild(svgEl('title', null, String(self.name || T('ui.1199'))));
  svg.appendChild(edgeLayer);
  svg.appendChild(edgeLabelLayer);
  svg.appendChild(nodeLayer);
  svg.appendChild(center);
  wrap.appendChild(svg);
}
/* ---- v2.49.0: 此刻的她（概览顶部状态面板，只读） ---- */
let nowBundle = null;
function nowClip(text, max) {
  const s = String(text === undefined || text === null ? '' : text).replace(/\\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}
async function loadNow() {
  const box = document.getElementById('card-now');
  if (!box) return;
  const results = await Promise.all([
    getJson('/api/identity').catch(function () { return null; }),
    getJson('/api/self-relations').catch(function () { return null; }),
    getJson('/api/mood').catch(function () { return null; }),
    getJson('/api/self-state').catch(function () { return null; }),
    getJson('/api/timeline?limit=8').catch(function () { return null; }),
    getJson('/api/initiatives').catch(function () { return null; }),
    getJson('/api/graph').catch(function () { return null; }),
    getJson('/api/status').catch(function () { return null; }),
  ]);
  nowBundle = { identity: results[0], relations: results[1], mood: results[2], selfState: results[3], timeline: results[4], initiatives: results[5], graph: results[6], status: results[7] };
  renderNow();
}
function renderNow() {
  const box = document.getElementById('card-now');
  if (!box || !nowBundle) return;
  const identity = (nowBundle.identity && nowBundle.identity.identity) || {};
  const voice = identity.voiceAndName || {};
  const relations = nowBundle.relations || {};
  const self = relations.self || {};
  const people = Array.isArray(relations.people) ? relations.people : [];
  let owner = null;
  for (let i = 0; i < people.length; i++) { if (people[i] && people[i].isOwner) { owner = people[i]; break; } }
  const mood = nowBundle.mood || {};
  const eff = mood.effective || {};
  const kinds = Array.isArray(eff.kinds) ? eff.kinds : [];
  const moodLabel = kinds.length > 0
    ? kinds.map(function (k) { return affectKindLabel(k && k.kind); }).join(T('punct.listSep'))
    : T('ui.1170');
  // v2.55.0: overview KPI cards (read-only numbers from existing APIs).
  const kpiPeople = document.getElementById('kpiPeople');
  if (kpiPeople) kpiPeople.textContent = String(Number(relations.counts && relations.counts.people) || 0);
  const kpiMemories = document.getElementById('kpiMemories');
  if (kpiMemories) {
    const sc = (nowBundle.status && nowBundle.status.counts) || {};
    kpiMemories.textContent = String(Number(sc.episodes) || 0);
  }
  const kpiEntities = document.getElementById('kpiEntities');
  if (kpiEntities) {
    const ge = (nowBundle.graph && Array.isArray(nowBundle.graph.entities)) ? nowBundle.graph.entities : [];
    kpiEntities.textContent = String(ge.length);
  }
  const kpiEvents = document.getElementById('kpiEvents');
  if (kpiEvents) kpiEvents.textContent = String(Number(relations.counts && relations.counts.events) || 0);
  const kpiMood = document.getElementById('kpiMood');
  if (kpiMood) { kpiMood.textContent = moodLabel; kpiMood.title = moodLabel; }
  const tl = (nowBundle.timeline && Array.isArray(nowBundle.timeline.items)) ? nowBundle.timeline.items : [];
  let diary = null; let refl = null;
  for (let i = 0; i < tl.length; i++) {
    if (!diary && tl[i] && tl[i].type === 'diary') diary = tl[i];
    if (!refl && tl[i] && tl[i].type === 'reflection') refl = tl[i];
  }
  const head = document.getElementById('nowHead');
  if (head) {
    clearNode(head);
    const nameLine = el('div', 'now-name');
    nameLine.appendChild(el('b', null, String(voice.name || self.name || T('ui.1130'))));
    const selfName = String(voice.selfName || self.selfName || '');
    if (selfName) nameLine.appendChild(document.createTextNode(T('punct.parenOpen') + selfName + T('punct.parenClose')));
    head.appendChild(nameLine);
    if (owner && owner.band) head.appendChild(badge(T('ui.1185', { band: selfBandLabel(owner.displayBand || owner.band) }), 'info'));
  }
  const badges = document.getElementById('nowBadges');
  if (badges) {
    clearNode(badges);
    badges.appendChild(badge(T('ui.1183'), 'muted'));
    badges.appendChild(badge(T('ui.1184', { mood: moodLabel }), 'info'));
    badges.appendChild(badge(diary ? T('ui.1181') : T('ui.1182'), diary ? 'ok' : 'muted'));
  }
  const moodBox = document.getElementById('nowMood');
  if (moodBox) {
    clearNode(moodBox);
    moodBox.appendChild(el('div', 'now-section-title', T('ui.1171')));
    if (kinds.length === 0) moodBox.appendChild(el('div', 'empty', T('ui.1170')));
    else {
      for (let i = 0; i < kinds.length; i++) {
        const k = kinds[i] || {};
        const row = el('div', 'mood-row');
        row.appendChild(el('span', 'mood-name', affectKindLabel(k.kind)));
        const bar = el('div', 'mood-bar');
        const fill = el('i');
        fill.style.width = Math.max(4, Math.min(100, Math.round((Number(k.intensity) || 0) * 100))) + '%';
        bar.appendChild(fill);
        row.appendChild(bar);
        moodBox.appendChild(row);
      }
    }
    const counts = mood.counts || {};
    moodBox.appendChild(el('div', 'hint', T('ui.1172', { core: Number(counts.core) || 0, scene: Number(counts.scene) || 0 })));
  }
  const relBox = document.getElementById('nowOwner');
  if (relBox) {
    clearNode(relBox);
    relBox.appendChild(el('div', 'now-section-title', T('ui.1173')));
    if (!owner) relBox.appendChild(el('div', 'empty', T('ui.1176')));
    else {
      // v2.54.0：关系块改成带表头的表（人物 | 档位 | 关系 | 最近事件）
      const evs = Array.isArray(owner.recentEvents) ? owner.recentEvents : [];
      let latest = T('ui.1175');
      if (evs.length > 0 && evs[0]) {
        const ev = evs[0];
        const when = String(ev.day || '').trim();
        latest = (when ? when + ' ' : '') + selfEventKindLabel(ev.kind);
      }
      const nameCell = el('span');
      nameCell.appendChild(el('b', null, String(owner.displayName || owner.alias || T('ui.1130'))));
      if (owner.isOwner) { nameCell.appendChild(document.createTextNode(' ')); nameCell.appendChild(badge(T('ui.1098'), 'info')); }
      relBox.appendChild(lifeTable(
        [{ label: T('ui.1126') }, { label: T('ui.1203') }, { label: T('ui.1091') }, { label: T('ui.1220') }],
        [[nameCell, owner.band ? selfBandLabel(owner.displayBand || owner.band) : T('ui.1130'), owner.relation ? String(owner.relation) : T('ui.1130'), latest]],
      ));
    }
  }
  const stateBox = document.getElementById('nowSelfState');
  if (stateBox) {
    clearNode(stateBox);
    stateBox.appendChild(el('div', 'now-section-title', T('ui.1177')));
    const layers = (nowBundle.selfState && Array.isArray(nowBundle.selfState.layers)) ? nowBundle.selfState.layers : [];
    const present = layers.filter(function (l) { return l && l.present && l.text; });
    if (present.length === 0) stateBox.appendChild(el('div', 'empty', T('ui.1178')));
    else {
      const take = present.slice(0, 2);
      for (let i = 0; i < take.length; i++) {
        const layer = take[i];
        const row = el('div', 'item');
        const meta = el('div', 'item-meta');
        meta.appendChild(badge(String(layer.label || layer.layer), 'info'));
        row.appendChild(meta);
        row.appendChild(el('div', 'item-content', nowClip(layer.text, 180)));
        stateBox.appendChild(row);
      }
    }
  }
  const tlBox = document.getElementById('nowTimeline');
  if (tlBox) {
    clearNode(tlBox);
    tlBox.appendChild(el('div', 'now-section-title', T('ui.1179')));
    if (!diary) tlBox.appendChild(el('div', 'empty', T('ui.1182')));
    else {
      const row = el('div', 'item');
      const meta = el('div', 'item-meta');
      if (diary.day) meta.appendChild(badge(String(diary.day), 'muted'));
      row.appendChild(meta);
      row.appendChild(el('div', 'item-content', nowClip(diary.text, 160)));
      tlBox.appendChild(row);
    }
    if (refl) {
      const row2 = el('div', 'item');
      row2.appendChild(el('div', 'now-section-title', T('ui.1180')));
      row2.appendChild(el('div', 'item-content', nowClip(refl.text, 160)));
      tlBox.appendChild(row2);
    }
  }
  const initBox = document.getElementById('nowInitiatives');
  if (initBox) {
    clearNode(initBox);
    const list = (nowBundle.initiatives && Array.isArray(nowBundle.initiatives.initiatives)) ? nowBundle.initiatives.initiatives : [];
    let pending = 0;
    for (let i = 0; i < list.length; i++) if (list[i] && list[i].status === 'proposed') pending += 1;
    if (pending > 0) initBox.appendChild(el('div', 'hint', T('ui.1186', { n: pending })));
    initBox.hidden = pending === 0;
  }
}

function applyGraphData(data) {
  graphData = data || { entities: [], relations: [], candidates: [], people: [] };
  renderGraph(graphData);
  renderGraphCard(graphData);
  renderGraphTypeChips();
  const entities = Array.isArray(graphData.entities) ? graphData.entities : [];
  if (entities.length === 0) setGraphViewMode('list');
  renderGraphSvg();
  const detail = document.getElementById('graphDetail');
  if (detail) detail.hidden = true;
}
async function loadGraph() {
  try {
    const data = await getJson('/api/graph');
    applyGraphData(data);
  } catch (error) { flash(T('ui.609') + errorText(error), 'danger'); }
}
function renderGraph(data) {
  const entities = (data && data.entities) || [];
  const relations = (data && data.relations) || [];
  const candidates = (data && data.candidates) || [];
  const map = {};
  for (let i = 0; i < entities.length; i++) map[entities[i].id] = entities[i];
  const status = document.getElementById('graphStatus');
  if (status) {
    status.textContent = T('ui.610') + entities.length + T('ui.611') + relations.length
      + T('ui.612') + ((data && data.pending) === null || (data && data.pending) === undefined ? candidates.length : data.pending)
      + T('ui.613');
  }
  const entBox = document.getElementById('graphEntities');
  if (entBox) {
    clearNode(entBox);
    if (entities.length === 0) {
      entBox.appendChild(el('div', 'empty', T('ui.614')));
      entBox.appendChild(el('p', 'hint', T('ui.1194')));
      const extRow = el('div', 'btn-row');
      const extBtn = el('button', 'btn btn-sm btn-primary', T('ui.1195'));
      extBtn.type = 'button';
      extBtn.onclick = function () { runGraphExtractNow(); };
      extRow.appendChild(extBtn);
      entBox.appendChild(extRow);
    } else {
      // v2.48.0：按类型分组卡片（人物卡/物品卡/地点卡/事件卡/项目卡/组织卡/话题卡）；空类型不显示。
      const people = (data && Array.isArray(data.people)) ? data.people : [];
      const relsByEntity = {};
      for (let i = 0; i < relations.length; i++) {
        const r = relations[i];
        if (r.fromEntityId) (relsByEntity[r.fromEntityId] = relsByEntity[r.fromEntityId] || []).push(r);
        if (r.toEntityId && r.toEntityId !== r.fromEntityId) (relsByEntity[r.toEntityId] = relsByEntity[r.toEntityId] || []).push(r);
      }
      for (let ti = 0; ti < GRAPH_TYPE_ORDER.length; ti++) {
        const type = GRAPH_TYPE_ORDER[ti];
        const group = [];
        for (let i = 0; i < entities.length; i++) {
          const t = String(entities[i].type || 'topic');
          const normalized = GRAPH_TYPE_ORDER.indexOf(t) === -1 ? 'topic' : t;
          if (normalized === type) group.push(entities[i]);
        }
        if (group.length === 0) continue;
        const block = el('div', 'graph-type-group');
        block.setAttribute('data-entity-group', type);
        const heading = el('h4', null, graphTypeCardLabel(type) + ' ');
        heading.appendChild(badge(String(group.length), 'muted'));
        block.appendChild(heading);
        for (let i = 0; i < group.length; i++) {
          block.appendChild(renderGraphEntityCard(group[i], relsByEntity[group[i].id] || [], people, map));
        }
        entBox.appendChild(block);
      }
    }
  }
  const relBox = document.getElementById('graphRelations');
  if (relBox) {
    clearNode(relBox);
    if (relations.length === 0) {
      relBox.appendChild(el('div', 'empty', T('ui.616')));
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
          card.appendChild(el('div', 'hint', T('ui.617')));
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
      candBox.appendChild(el('div', 'empty', T('ui.618')));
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
        if (refs.length === 0) card.appendChild(el('div', 'hint', T('ui.619')));
        card.appendChild(el('div', 'hint', T('ui.620')));
        const row = el('div', 'field-row');
        const okBtn = el('button', 'btn btn-primary btn-sm', T('ui.621'));
        okBtn.type = 'button';
        okBtn.disabled = refs.length === 0;
        okBtn.addEventListener('click', function () { acceptGraphCandidate(c.id); });
        const noBtn = el('button', 'btn btn-sm', T('ui.622'));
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
  if (res && res.ok) { flash(T('ui.623'), 'ok'); await loadGraph(); }
}
async function rejectGraphCandidate(id) {
  const res = await call('/api/graph/candidates/reject', 'POST', { id: id, reason: 'owner_rejected' });
  if (res && res.ok) { flash(T('ui.624'), 'ok'); await loadGraph(); }
}
async function mergeSelectedGraphEntities() {
  const src = document.getElementById('graphMergeSource');
  const tgt = document.getElementById('graphMergeTarget');
  const sourceEntityId = src ? src.value : '';
  const targetEntityId = tgt ? tgt.value : '';
  if (!sourceEntityId || !targetEntityId || sourceEntityId === targetEntityId) {
    flash(T('ui.625'), 'danger'); return;
  }
  const res = await call('/api/graph/entities/merge', 'POST', { sourceEntityId: sourceEntityId, targetEntityId: targetEntityId });
  if (res && res.ok) { flash(T('ui.626'), 'ok'); await loadGraph(); }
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
    const used = budget.used === null || budget.used === undefined ? T('ui.343') : budget.used;
    const cap = budget.cap === null || budget.cap === undefined ? T('ui.343') : budget.cap;
    status.textContent = T('ui.627') + (s.enabled === true ? T('ui.353') : T('ui.354'))
      + T('ui.628') + ((data && data.pending) === null || (data && data.pending) === undefined ? T('ui.343') : data.pending)
      + T('ui.629') + used + ' / ' + cap
      + (last ? T('ui.630') + (last.status || T('ui.343')) + (last.startedAt ? T('punct.parenOpen') + fmtTime(last.startedAt) + T('punct.parenClose') : '') : T('ui.631'));
  }
  const gates = document.getElementById('graphExtractionGates');
  if (gates) {
    // Audit v1.0 UX P1-2: no raw surface / budget-phase enum in the sentence;
    // keep the technical values under a collapsed details.
    const rawSurface = s.egressSurface || 'graph_extraction';
    const rawPhase = s.budgetPhase || 'graph_extract';
    gates.textContent = T('ui.632') + (seen ? T('ui.534') : T('ui.535'))
      + T('ui.633')
      + T('ui.634')
      + T('ui.635') + (s.dataScope || T('ui.343'));
    const raw = graphRawDetails('surface=' + rawSurface + T('ui.636') + rawPhase);
    if (raw) gates.appendChild(raw);
  }
}
async function refreshGraphCard() {
  try {
    const data = await getJson('/api/graph');
    applyGraphData(data);
  } catch (error) { flash(T('ui.637') + errorText(error), 'danger'); }
}
async function saveGraphExtractionSwitch(checked) {
  const res = await call('/api/settings/graph-extraction', 'POST', { enabled: checked === true });
  if (res && res.code === 'GRAPH_EXTRACTION_NOTICE_REQUIRED') {
    const notice = document.getElementById('graphNotice');
    if (notice) notice.hidden = false;
    flash(T('ui.638'), 'danger');
  }
  await refreshGraphCard();
}
async function ackGraphNotice() {
  const res = await call('/api/settings/graph-extraction', 'POST', { enabled: true, acknowledgeNotice: true });
  if (res && res.ok) flash(T('ui.639'), 'ok');
  await refreshGraphCard();
}
async function runGraphExtractNow() {
  const res = await call('/api/graph/extract', 'POST', {});
  if (res) {
    const note = res.skipped ? (T('ui.640') + res.skipped) : (res.status || T('ui.641'));
    flash(T('ui.642') + note + (res.written !== undefined ? T('ui.643') + res.written + T('ui.363') : ''), 'ok');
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
    if (items.length === 0) { box.appendChild(el('div', null, T('ui.644'))); return; }
    for (const guard of items) {
      const row = el('div', null);
      const label = guard.policy === 'private' ? T('ui.417') : T('ui.418');
      row.appendChild(badge(label, 'muted'));
      row.appendChild(document.createTextNode(' ' + (guard.target_kind === 'memory_entry' ? T('ui.645') : (guard.target_kind === 'episode' ? T('ui.646') : T('ui.647'))) + ' · ' + fmtTime(guard.updated_at || guard.created_at)));
      const btn = el('button', 'btn btn-sm', T('ui.648'));
      btn.type = 'button';
      btn.addEventListener('click', function () { revokeGuardFromUi(guard.id); });
      row.appendChild(document.createTextNode(' '));
      row.appendChild(btn);
      box.appendChild(row);
    }
  } catch (error) {
    clearNode(box);
    box.appendChild(el('div', null, T('ui.437') + errorText(error)));
  }
}
async function revokeGuardFromUi(id) {
  const auth = processAuthFields('d');
  // Audit v1.0 UX P2-11: the fields this reads live in the 维护 tab's
  // 「删除（危险区）」→「高级：C-08 授权绑定」 (dAuth / dSession / dEpoch);
  // there is no separate 「高级授权栏」.
  if (!auth) { flash(T('ui.649'), 'danger'); return; }
  const res = await call('/api/guards/' + encodeURIComponent(id) + '/revoke', 'POST', auth);
  if (res && res.ok === false) return;
  flash(T('ui.650'), 'ok');
  await loadGuards();
}
async function quietDryRun() {
  const res = await call('/api/sleep/dry-run', 'POST', {});
  if (res && res.ok) {
    const plan = res.plan || {};
    const input = plan.input || {};
    const candidates = Array.isArray(input.candidates) ? input.candidates.length : (Number(input.candidateCount) || 0);
    const calls = Number(plan.modelCalls ?? plan.budget?.maxModelCallsPerRun ?? 2);
    flash(T('ui.651') + candidates + T('ui.652') + calls + T('ui.653'), 'ok');
  }
}
async function quietRunNow() {
  await call('/api/sleep/run', 'POST', {});
  refreshSettings();
  loadObservability();
}
async function rebuildIndex() {
  const res = await call('/api/embeddings/rebuild', 'POST', {});
  if (res && res.ok) flash(T('ui.654'), 'ok');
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
    conn.className = 'badge badge-danger'; conn.textContent = T('ui.655');
    // Audit v1.0 UX P2-10 (same class as call()): never echo raw error.message
    // (paths / internal sentences) to the page; details go to the server log.
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('life-ui status failed:', error);
    }
    flash(T('ui.312'), 'danger');
    show(T('ui.656'));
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
    if (armedBtn) armedBtn.textContent = T('ui.657');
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
  if (name === 'overview') { status(); loadNow(); loadReconcile(); loadRecallQuality(); }
  else if (name === 'memories') { loadMemories(); loadEntries(); loadGroups(); loadRelationships(); loadSelfLayers(); }
  else if (name === 'timeline') loadTimeline();
  else if (name === 'governance') { status(); loadExpressions(); }
  else if (name === 'maintenance') { status(); loadGroups(); }
  else if (name === 'settings') { refreshSettings(); refreshGraphCard(); }
  else if (name === 'it') { refreshIdentityCard(); refreshIdentityProposals(); refreshInitiativeCard(); loadPeople(); loadRelationshipEvents(); }
  else if (name === 'docs') { loadDocs(); loadDocProposals(); }
  else if (name === 'graph') { loadGraph(); loadSelfRelations(); }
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

// v2.24: deep link from the DSH turn-tail bar ("打开记忆页" → 3210/#memories).
if (typeof location !== 'undefined' && String(location.hash || '') === '#memories') showTab('memories');

async function changeLocale(locale) {
  try {
    const data = await call('/api/settings/locale', 'POST', { locale: locale });
    if (data && data.ok) {
      document.documentElement.lang = data.locale === 'en' ? 'en' : 'zh-CN';
      location.reload();
    }
  } catch (error) { flash(T('ui.658') + errorText(error), 'danger'); }
}

/* ---- FR-49/FR-51: two-step import with a bound preview (keyboard path) ---- */
let importPreviewState = null;
let importDialogReturnFocus = null;
function readImportFile() {
  return new Promise(function (resolve, reject) {
    const input = document.getElementById('importFile');
    const file = input && input.files && input.files[0];
    if (!file) { reject(new Error(T('ui.659'))); return; }
    const reader = new FileReader();
    reader.onload = function () {
      try { resolve(JSON.parse(String(reader.result))); }
      catch (error) { reject(new Error(T('ui.660') + error.message)); }
    };
    reader.onerror = function () { reject(new Error(T('ui.661'))); };
    reader.readAsText(file);
  });
}
// Audit v1.0 UX P1-2: the readable import summary from import-preview.mjs
// carries internal words (schema / add / update / guard) and raw file-table
// keys. Translate them for the owner; keep the original line in a collapsed
// <details> for troubleshooting.
function importTableLabel(key) {
  const map = {
    episodes: T('ui.373'), candidates: T('ui.317'), diary: T('ui.318'), reflections: T('ui.319'), selfStates: T('ui.320'),
    memoryEntries: T('ui.369'), relationships: T('ui.323'), relationshipEvidence: T('ui.325'),
    affectMarkers: T('ui.662'), habitPatterns: T('ui.471'), processRuns: T('ui.352'), processQueue: T('ui.663'),
    processState: T('ui.664'), contextTags: T('ui.403'), contextVocab: T('ui.665'), groups: T('ui.666'),
    itemGroups: T('ui.667'), recallGuards: T('ui.668'), documents: T('ui.606'), documentVersions: T('ui.607'),
    documentsFts: T('ui.669'), documentProposals: T('ui.670'), entities: T('ui.444'), entityAliases: T('ui.671'),
    relations: T('ui.672'), relationEvidence: T('ui.325'), graphExtractionCandidates: T('ui.673'),
    graphExtractionRuns: T('ui.674'),
    people: T('ui.1126'), moodStates: T('ui.1127'),
  };
  return map[key] || T('ui.675');
}
function importSummaryLineText(line) {
  const raw = String(line === undefined || line === null ? '' : line);
  let m = /^schema\\s+(\\d+)\\s*→\\s*(\\d+)\\s*$/.exec(raw);
  if (m) return T('ui.676') + m[1] + ' → v' + m[2];
  m = /^add\\s+(\\d+)\\s*·\\s*update\\s+(\\d+)\\s*·\\s*conflict\\s+(\\d+)\\s*$/.exec(raw);
  if (m) return T('ui.677') + m[1] + T('ui.678') + m[2] + T('ui.679') + m[3] + T('ui.363');
  m = /^guard\\s+(\\d+)\\s*\\u6761$/.exec(raw);
  if (m) return T('ui.680') + m[1] + T('ui.363');
  return raw;
}
function renderImportSummary(data) {
  const box = document.getElementById('importPreviewSummary');
  if (!box) return;
  const lines = (data.summary && data.summary.lines) ? data.summary.lines : [];
  box.textContent = '';
  const title = el('div', null, T('ui.677') + data.add + T('ui.681') + data.update
    + T('ui.682') + data.skip_tombstoned + T('ui.683') + data.skip_purged
    + T('ui.684') + data.conflicts + T('ui.685') + data.guards);
  box.appendChild(title);
  const rawLines = [];
  for (const line of lines) {
    const shown = importSummaryLineText(line);
    box.appendChild(el('div', null, shown));
    if (shown !== String(line)) rawLines.push(String(line));
  }
  if (rawLines.length > 0) {
    const rawBox = el('details');
    rawBox.appendChild(el('summary', null, T('ui.597')));
    rawBox.appendChild(el('div', null, rawLines.join(T('punct.semicolon'))));
    box.appendChild(rawBox);
  }
  if (Array.isArray(data.summary && data.summary.conflicts)) {
    for (const conflict of data.summary.conflicts.slice(0, 8)) {
      box.appendChild(el('div', null, (conflict.title || T('ui.686')) + ' · ' + importTableLabel(conflict.table)
        + (conflict.at ? ' · ' + fmtTime(conflict.at) : '')));
    }
  }
  if (data.conflicts > 0) box.appendChild(el('div', null, T('ui.687')));
  if (liveRegion) liveRegion.textContent = title.textContent;
}
async function previewImport() {
  try {
    const data = await readImportFile();
    const sessionRef = value('importSession');
    const epochRaw = value('importEpoch');
    if (!sessionRef) { flash(T('ui.688'), 'danger'); return; }
    if (epochRaw === '' || !Number.isFinite(Number(epochRaw))) { flash(T('ui.689'), 'danger'); return; }
    const view = await call('/api/import/preview', 'POST', { data: data, sessionRef: sessionRef, epoch: Number(epochRaw) });
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (view && view.ok && view.previewId) {
      importPreviewState = { data: data, previewId: view.previewId, fileSha256: view.fileSha256, sessionRef: sessionRef, epoch: Number(epochRaw) };
      renderImportSummary(view);
      if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.focus(); }
      flash(T('ui.690'), 'ok');
    } else {
      importPreviewState = null;
      if (confirmBtn) confirmBtn.disabled = true;
      flash(T('ui.691') + ((view && view.code) || T('ui.692')), 'danger');
    }
  } catch (error) {
    importPreviewState = null;
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (confirmBtn) confirmBtn.disabled = true;
    flash(T('ui.693') + errorText(error), 'danger');
  }
}
function openImportDialog() {
  if (!importPreviewState) { flash(T('ui.694'), 'danger'); return; }
  const dialog = document.getElementById('importDialog');
  if (!dialog) return;
  importDialogReturnFocus = document.activeElement;
  const body = document.getElementById('importDialogBody');
  if (body) body.textContent = T('ui.695') + importPreviewState.previewId
    + T('ui.696');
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
  if (!importPreviewState) { closeImportDialog(); flash(T('ui.697'), 'danger'); return; }
  const authRef = value('importAuth');
  if (!authRef) { flash(T('ui.698'), 'danger'); return; }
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
      flash(T('ui.699') + (result.counts ? JSON.stringify(result.counts) : 'ok'), 'ok');
    } else {
      // PREVIEW_STALE / PREVIEW_HASH_MISMATCH / PREVIEW_CONSUMED: require a re-preview.
      importPreviewState = null;
      if (confirmBtn) confirmBtn.disabled = true;
      closeImportDialog();
      flash(T('ui.700') + ((result && result.code) || 'preview stale') + T('ui.701'), 'danger');
    }
  } catch (error) {
    importPreviewState = null;
    const confirmBtn = document.getElementById('importPreviewConfirm');
    if (confirmBtn) confirmBtn.disabled = true;
    closeImportDialog();
    flash(T('ui.702') + errorText(error), 'danger');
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
  return T('ui.388') + c.oldContent + T('ui.389') + c.newContent + T('punct.parenOpen') + (c.source === 'external' ? T('ui.384') : T('ui.385')) + (c.reason ? T('ui.703') + c.reason : '') + T('punct.comma') + fmtTime(c.createdAt) + T('punct.parenClose');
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
  target.appendChild(el('div', 'empty', label + T('punct.colon') + errorText(error)));
  vizShow(label + ': ' + (error && error.message ? error.message : error));
}
async function loadMemories() {
  setVizTab('memories');
  try {
    const groupSelect = document.getElementById('memoryGroupFilter');
    const group = groupSelect ? groupSelect.value : '';
    const data = await getJson('/api/memories?limit=20' + (group ? '&group=' + encodeURIComponent(group) : ''));
    const lines = [];
    const items = data.items || [];
    const quarantine = (data.quarantine && data.quarantine.diaryIds) || [];
    clearNode(vizCards);
    if (quarantine.length > 0) {
      lines.push(T('ui.704') + quarantine.join(', '));
      const note = el('div', 'notice');
      note.appendChild(badge(T('ui.705'), 'warn'));
      note.appendChild(el('span', null, T('ui.704') + quarantine.join(', ')));
      vizCards.appendChild(note);
    }
    for (const item of items) {
      const badges = [];
      if (item.quarantined) badges.push(T('ui.705'));
      if (!item.source_id) badges.push(T('ui.706'));
      if (item.uncertain) badges.push(T('ui.707'));
      lines.push('· ' + item.id + ' · ' + (item.role || 'memory') + ' · ' + fmtTime(item.created_at) + (badges.length ? ' [' + badges.join(' | ') + ']' : ''));
      lines.push(T('ui.708') + item.content);
      const card = el('article', 'item');
      card.setAttribute('data-search', item.id + ' ' + (item.content || '') + ' ' + (item.role || '') + ' ' + badges.join(' '));
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', item.id));
      meta.appendChild(el('span', null, roleLabel(item.role) + (item.kind ? ' / ' + kindLabel(item.kind) : '') + ' · ' + fmtTime(item.created_at)));
      if (item.quarantined) meta.appendChild(badge(T('ui.705'), 'warn'));
      if (!item.source_id) meta.appendChild(badge(T('ui.706'), 'muted'));
      if (item.uncertain) meta.appendChild(badge(T('ui.709'), 'warn'));
      if (Array.isArray(item.groups)) {
        for (const group of item.groups) meta.appendChild(badge(T('ui.380') + group.name, 'muted'));
      }
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', item.content));
      for (const c of item.corrections || []) {
        const text = correctionLine(c);
        lines.push('  ' + text);
        const corr = el('div', 'correction');
        corr.appendChild(badge(c.source === 'external' ? T('ui.384') : T('ui.385'), c.source === 'external' ? 'info' : 'muted'));
        corr.appendChild(document.createTextNode(' ' + text));
        card.appendChild(corr);
      }
      for (const conflict of item.conflicts || []) {
        const text = T('ui.710') + conflict.id + T('ui.711') + conflictStatusText(conflict.status) + (conflict.reason ? T('ui.712') + conflict.reason : '');
        lines.push('  ' + text);
        card.appendChild(el('div', 'conflict', text));
      }
      const actions = el('div', 'item-actions');
      const editBtn = el('button', 'btn btn-sm', T('ui.713'));
      editBtn.type = 'button';
      editBtn.addEventListener('click', function () { editMemory(item.id, item.content, card) });
      const removeBtn = el('button', 'btn btn-sm btn-danger', T('ui.657'));
      removeBtn.type = 'button';
      removeBtn.addEventListener('click', function () { deleteMemory(item.id, card, removeBtn) });
      actions.appendChild(editBtn);
      actions.appendChild(removeBtn);
      card.appendChild(actions);
      vizCards.appendChild(card);
    }
    if (items.length === 0) {
      lines.push(T('ui.714'));
      vizCards.appendChild(el('div', 'empty', T('ui.715')));
    }
    filterMemories();
    vizShow(lines.join('\\n'));
  } catch (error) { vizError(T('ui.716'), error, vizCards) }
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
        const day = item.createdAt ? new Date(Number(item.createdAt)).toLocaleDateString() : (item.day || T('ui.717'));
        if (day !== lastDay) { groupedBox.appendChild(el('div', 'viz-h', day)); lastDay = day; }
        const card = el('article', 'item');
        if (item.type === 'sleep') {
          card.appendChild(el('div', 'item-meta', T('ui.718') + fmtTime(item.createdAt) + ' · ' + processStatusText(item.status)));
          card.appendChild(el('div', 'item-content', T('ui.719') + (item.newKept === null || item.newKept === undefined ? 0 : item.newKept) + T('ui.362') + (item.archived === null || item.archived === undefined ? 0 : item.archived) + T('ui.363')));
          const expand = el('button', 'btn btn-sm', T('ui.720'));
          expand.type = 'button';
          expand.addEventListener('click', function () {
            getJson('/api/sleep/runs?limit=1').then(function (r) {
              const receipt = (r.items || [])[0] || {};
              card.appendChild(el('div', 'hint', T('ui.721') + processStatusText(receipt.status) + T('ui.722') + fmtTime(receipt.startedAt) + T('ui.723') + fmtTime(receipt.finishedAt)));
            }).catch(function () {});
          });
          card.appendChild(expand);
        } else {
          let itemMeta = (item.type === 'diary' ? T('ui.318') : T('ui.319')) + ' · ' + (item.day || fmtTime(item.createdAt));
          if (item.type === 'diary' && item.backfilled) {
            itemMeta += ' · ' + T('ui.1034', { date: item.createdAt ? new Date(Number(item.createdAt)).toLocaleDateString() : '' });
          }
          card.appendChild(el('div', 'item-meta', itemMeta));
          card.appendChild(el('div', 'item-content', item.text || ''));
        }
        groupedBox.appendChild(card);
      }
      if (feedItems.length === 0) {
        groupedBox.appendChild(el('div', 'empty', currentTimelineKind === 'sleep' ? T('ui.724') : T('ui.725')));
      }
      currentTimelineCount = start + feedItems.length;
      const totalNode = document.getElementById('timelineTotal');
      if (totalNode) totalNode.textContent = T('ui.726') + (data.total === null || data.total === undefined ? feedItems.length : data.total) + T('ui.363');
      const moreBtn = document.getElementById('timelineMore');
      if (moreBtn) moreBtn.hidden = !(Number(data.total || 0) > currentTimelineCount);
    }
    const quarantine = (data.quarantine && data.quarantine.diaryIds) || [];
    clearNode(box);
    box.appendChild(el('div', 'viz-h', T('ui.727')));
    lines.push(T('ui.728'));
    for (const d of data.diary || []) {
      const tags = [];
      if (d.quarantined) tags.push(T('ui.705'));
      tags.push((d.sourceRefs && d.sourceRefs.length) ? T('ui.729') + d.sourceRefs.join(', ') : T('ui.706'));
      if (d.referencedByReflections && d.referencedByReflections.length) tags.push(T('ui.730') + d.referencedByReflections.join(', '));
      lines.push('· ' + d.day + ' · ' + d.id + ' [' + tags.join(' | ') + ']');
      lines.push('  ' + d.text);
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', d.id));
      meta.appendChild(el('span', null, d.day));
      if (d.quarantined) meta.appendChild(badge(T('ui.705'), 'warn'));
      if (d.sourceRefs && d.sourceRefs.length) meta.appendChild(badge(T('ui.729') + d.sourceRefs.join(', '), 'info'));
      else meta.appendChild(badge(T('ui.706'), 'muted'));
      if (d.referencedByReflections && d.referencedByReflections.length) meta.appendChild(badge(T('ui.730') + d.referencedByReflections.join(', '), 'muted'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', d.text));
      box.appendChild(card);
    }
    if ((data.diary || []).length === 0) {
      box.appendChild(el('div', 'empty', T('ui.731')));
    }
    if (quarantine.length > 0) {
      lines.push(T('ui.704') + quarantine.join(', '));
      const note = el('div', 'notice');
      note.appendChild(badge(T('ui.705'), 'warn'));
      note.appendChild(el('span', null, T('ui.704') + quarantine.join(', ')));
      box.appendChild(note);
    }
    box.appendChild(el('div', 'viz-h', T('ui.732')));
    lines.push(T('ui.733'));
    for (const r of data.reflections || []) {
      const evidence = (r.evidenceRefs && r.evidenceRefs.length) ? r.evidenceRefs.join(', ') : (r.evidenceSource === 'unavailable' ? T('ui.734') : '—');
      lines.push('· ' + r.day + ' · ' + r.id + T('ui.735') + evidence + ']');
      lines.push('  ' + r.text);
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', r.id));
      meta.appendChild(el('span', null, r.day));
      meta.appendChild(badge(T('ui.736') + evidence, r.evidenceSource === 'unavailable' ? 'muted' : 'info'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', r.text));
      box.appendChild(card);
    }
    if ((data.reflections || []).length === 0) {
      box.appendChild(el('div', 'empty', T('ui.737')));
    }
    const selfStates = data.selfStates || [];
    if (selfStates.length > 0) {
      box.appendChild(el('div', 'viz-h', T('ui.320')));
      lines.push(T('ui.738'));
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
      lines.push(T('ui.329') + pending);
      const note = el('div', 'notice');
      note.appendChild(badge(T('ui.329') + pending, 'warn'));
      note.appendChild(el('span', null, T('ui.739')));
      box.appendChild(note);
    }
    vizShow(lines.join('\\n'));
  } catch (error) { vizError(T('ui.740'), error, box) }
}
async function loadExpressions() {
  setVizTab('expressions');
  const box = document.getElementById('govCards') || vizCards;
  try {
    const data = await getJson('/api/expressions?limit=20');
    const lines = [];
    clearNode(box);
    const note = el('div', 'notice', data.note || T('ui.741'));
    box.appendChild(note);
    lines.push(data.note || T('ui.741'));
    box.appendChild(el('div', 'viz-h', T('ui.742')));
    lines.push(T('ui.743'));
    const expressions = data.expressions || [];
    for (const x of expressions) {
      lines.push('· ' + x.id + ' · ' + (x.subjectExpression || '—') + ' · action=' + x.action + T('ui.744') + x.status + ' · scope=' + JSON.stringify(x.scope || {}) + ' · targets=' + JSON.stringify(x.targets || []));
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', x.id));
      meta.appendChild(badge(x.subjectExpression || '—', 'info'));
      meta.appendChild(badge('action=' + x.action, 'muted'));
      meta.appendChild(badge(T('ui.745') + x.status, x.status === 'active' ? 'ok' : 'muted'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', 'scope: ' + JSON.stringify(x.scope || {}) + ' · targets: ' + JSON.stringify(x.targets || [])));
      box.appendChild(card);
    }
    if (expressions.length === 0) {
      lines.push(T('ui.746'));
      box.appendChild(el('div', 'empty', T('ui.747')));
    }
    box.appendChild(el('div', 'viz-h', T('ui.748')));
    lines.push(T('ui.749'));
    const authorizations = data.authorizations || [];
    for (const x of authorizations) {
      lines.push('· ' + x.id + ' · action=' + x.action + T('ui.744') + x.status + ' · decision=' + (x.decisionCode || '—') + ' · scope=' + JSON.stringify(x.scope || {}) + ' · targets=' + JSON.stringify(x.targets || []) + ' · session=' + (x.grantorSessionRef || '—') + ' epoch=' + (x.grantorEpoch === null || x.grantorEpoch === undefined ? '—' : x.grantorEpoch));
      const card = el('article', 'item');
      const meta = el('div', 'item-meta');
      meta.appendChild(el('span', 'item-id', x.id));
      meta.appendChild(badge('action=' + x.action, 'info'));
      meta.appendChild(badge(T('ui.745') + x.status, x.status === 'active' ? 'ok' : 'muted'));
      meta.appendChild(badge('decision=' + (x.decisionCode || '—'), 'muted'));
      card.appendChild(meta);
      card.appendChild(el('div', 'item-content', 'scope: ' + JSON.stringify(x.scope || {}) + ' · targets: ' + JSON.stringify(x.targets || []) + ' · session: ' + (x.grantorSessionRef || '—') + ' · epoch: ' + (x.grantorEpoch === null || x.grantorEpoch === undefined ? '—' : x.grantorEpoch)));
      box.appendChild(card);
    }
    if (authorizations.length === 0) {
      lines.push(T('ui.750'));
      box.appendChild(el('div', 'empty', T('ui.751')));
    }
    vizShow(lines.join('\\n'));
  } catch (error) { vizError(T('ui.752'), error, box) }
}
function package() {
  // The health strip shows "上次备份"; refresh it once the backup returns.
  call('/api/package', 'POST', {}).then(function () { loadObservability() });
}
function verify() { call('/api/verify', 'POST', { path: value('verifyPath') }) }
function restorePackage() {
  const authRef = value('rAuth');
  if (!authRef) { flash(T('ui.753'), 'danger'); return; }
  const sessionRef = value('rSession');
  if (!sessionRef) { flash(T('ui.754'), 'danger'); return; }
  const epoch = parseEpochInput('rEpoch');
  if (epoch === null) { flash(T('ui.755'), 'danger'); return; }
  if (Number.isNaN(epoch)) { flash(T('ui.756'), 'danger'); return; }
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
    flash(T('ui.757'), 'danger');
    return;
  }
  const authRef = value('dAuth');
  if (!authRef) { flash(T('ui.758'), 'danger'); return; }
  const sessionRef = value('dSession');
  if (!sessionRef) { flash(T('ui.759'), 'danger'); return; }
  const epoch = parseEpochInput('dEpoch');
  if (epoch === null) { flash(T('ui.760'), 'danger'); return; }
  if (Number.isNaN(epoch)) { flash(T('ui.756'), 'danger'); return; }
  if (!delArmed) {
    delArmed = true;
    const delBtnNode = document.getElementById('delBtn');
    if (delBtnNode) delBtnNode.textContent = T('ui.761');
    flash(T('ui.762'), 'danger');
    return;
  }
  delArmed = false;
  const delBtnNode2 = document.getElementById('delBtn');
  if (delBtnNode2) delBtnNode2.textContent = T('ui.657');
  call('/api/delete-inventory', 'POST', {
    db: value('del') || ${JSON.stringify(effectiveDbPath)}, confirm: confirmation,
    authorizationRef: authRef, sessionRef: sessionRef, epoch: epoch,
  });
}
function cancelDelete() {
  delArmed = false;
  const delBtnNode = document.getElementById('delBtn');
  if (delBtnNode) delBtnNode.textContent = T('ui.657');
  flash(T('ui.763'), 'ok');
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
  if (!action) { flash(T('ui.764'), 'danger'); return; }
  const expiresRaw = value('authExpires');
  let expiresAt = Number(expiresRaw);
  if (expiresRaw !== '' && !Number.isFinite(expiresAt)) expiresAt = Date.parse(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    flash(T('ui.765'), 'danger');
    return;
  }
  const grantorSessionRef = value('authSession');
  if (!grantorSessionRef) { flash(T('ui.766'), 'danger'); return; }
  const grantorEpoch = parseEpochInput('authEpoch');
  if (grantorEpoch === null || Number.isNaN(grantorEpoch)) {
    flash(T('ui.767'), 'danger');
    return;
  }
  let scope = null;
  try { scope = JSON.parse(value('authScope') || 'null') } catch (error) { scope = null }
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    flash(T('ui.768'), 'danger');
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
  if (!to) { flash(T('ui.769'), 'danger'); return; }
  const payload = { to: to, reason: value('govReason') || 'ui-transition' };
  const authRef = value('govAuth');
  const highRisk = to === 'retired' || to === 'deleted' || (to === 'active' && currentLifecycleState !== 'seed');
  if (highRisk) {
    if (!authRef) {
      flash(T('ui.770'), 'danger');
      return;
    }
    if (!value('govSession')) {
      flash(T('ui.771'), 'danger');
      return;
    }
    const epoch = parseEpochInput('govEpoch');
    if (epoch === null || Number.isNaN(epoch)) {
      flash(T('ui.772'), 'danger');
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
  input.setAttribute('aria-label', T('ui.773'));
  input.rows = 4;
  editor.appendChild(input);
  const actions = el('div', 'item-editor-actions');
  const save = el('button', 'btn btn-sm btn-primary', T('ui.774'));
  save.type = 'button';
  const cancel = el('button', 'btn btn-sm', T('ui.775'));
  cancel.type = 'button';
  const note = el('span', 'muted small', T('ui.776'));
  const error = el('div', 'item-editor-error');
  error.hidden = true;
  const setSaving = function (saving) {
    save.disabled = saving;
    cancel.disabled = saving;
    save.textContent = saving ? T('ui.777') : T('ui.774');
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
      error.textContent = T('ui.778');
    }).catch(function (failure) {
      setSaving(false);
      error.hidden = false;
      error.textContent = T('ui.779') + (failure && failure.message ? failure.message : String(failure));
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
    button.textContent = T('ui.780');
    const previous = button.parentNode ? button.parentNode.querySelector('.memory-delete-cancel') : null;
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    const cancel = el('button', 'btn btn-sm memory-delete-cancel', T('ui.775'));
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      button.removeAttribute('data-armed');
      button.textContent = T('ui.657');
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
loadNow()
loadReconcile()
/* ---- v1.0 batch 3: 3210「资料」tab (FR-47; C-23) — owner only, no recall ---- */
let docEditId = null;
function docSnippetText(text) { return String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 120) }
function docAuthorLabel(author) { return author === 'owner' ? T('ui.781') : (author === 'agent_proposal' ? T('ui.782') : (author === 'import' ? T('ui.374') : String(author || ''))) }
function docStatusLabel(status) { return status === 'archived' ? T('ui.783') : (status === 'draft' ? T('ui.784') : T('ui.339')) }
function docOriginLabel(origin) { return origin === 'user_direct' ? T('ui.785') : (origin === 'agent_derived' ? T('ui.786') : (origin === 'external_untrusted' ? T('ui.787') : String(origin || ''))) }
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
  document.getElementById('docEditorTitle').textContent = T('ui.788');
  clearNode(document.getElementById('docVersions'));
}
function renderDocVersions(versions) {
  const box = document.getElementById('docVersions'); clearNode(box);
  box.appendChild(el('div', 'viz-h', T('ui.789')));
  if (!versions || !versions.length) { box.appendChild(el('div', 'hint', T('ui.790'))); return; }
  versions.forEach(function (v) {
    const row = el('div', 'notice');
    row.appendChild(el('span', null, 'v' + v.version + ' · ' + docAuthorLabel(v.author) + ' · ' + fmtTime(v.createdAt)));
    const view = el('button', 'btn btn-sm', T('ui.791')); view.type = 'button';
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
      flash(T('ui.792') + version + T('ui.793'), 'ok');
    }
  } catch (error) { flash(T('ui.794') + errorText(error), 'danger'); }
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
    document.getElementById('docEditorTitle').textContent = T('ui.795') + d.currentVersion + ' · ' + docOriginLabel(d.originType);
    renderDocVersions(data.versions || []);
  } catch (error) { flash(T('ui.796') + errorText(error), 'danger'); }
}
async function saveDoc() {
  const title = value('docTitle');
  const contentMd = document.getElementById('docContent').value;
  if (!title) { flash(T('ui.797'), 'danger'); return; }
  if (!contentMd.trim()) { flash(T('ui.798'), 'danger'); return; }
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
  card.appendChild(el('div', 'conflict', 'v' + item.currentVersion + T('ui.799') + fmtTime(item.updatedAt) + ' · ' + docOriginLabel(item.originType)));
  const actions = el('div', 'btn-row');
  const open = el('button', 'btn btn-sm', T('ui.800')); open.type = 'button';
  open.addEventListener('click', function () { enterDocEdit(item.id); });
  actions.appendChild(open);
  if (item.status === 'archived') {
    const restore = el('button', 'btn btn-sm', T('ui.407')); restore.type = 'button';
    restore.addEventListener('click', function () {
      call('/api/documents/' + encodeURIComponent(item.id) + '/restore', 'POST', {}).then(function (data) { if (data && data.ok) loadDocs(); });
    });
    actions.appendChild(restore);
  } else {
    const archive = el('button', 'btn btn-sm', T('ui.801')); archive.type = 'button';
    archive.addEventListener('click', function () {
      call('/api/documents/' + encodeURIComponent(item.id) + '/archive', 'POST', {}).then(function (data) { if (data && data.ok) loadDocs(); });
    });
    actions.appendChild(archive);
  }
  const del = el('button', 'btn btn-danger btn-sm', T('ui.657')); del.type = 'button';
  del.addEventListener('click', function () { deleteDoc(item.id, del); });
  actions.appendChild(del);
  card.appendChild(actions);
  return card;
}
function deleteDoc(id, button) {
  if (!button) return;
  if (button.getAttribute('data-armed') !== '1') {
    button.setAttribute('data-armed', '1');
    button.textContent = T('ui.761');
    return;
  }
  const fields = docAuthFields();
  if (!fields.authorizationRef || !fields.sessionRef || fields.epoch === null || !Number.isFinite(fields.epoch)) {
    flash(T('ui.802'), 'danger');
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
    if (empty) empty.textContent = items.length ? '' : T('ui.803');
    items.forEach(function (item) { box.appendChild(docCard(item)); });
  } catch (error) { flash(T('ui.804') + errorText(error), 'danger'); }
}
async function searchDocs() {
  const q = value('docSearchInput');
  const box = document.getElementById('docSearchResults');
  if (!box) return;
  clearNode(box);
  if (!q) { flash(T('ui.805'), 'danger'); return; }
  try {
    const data = await getJson('/api/documents/search?q=' + encodeURIComponent(q));
    const items = (data && data.items) || [];
    if (!items.length) { box.appendChild(el('div', 'hint', T('ui.806') + q + T('ui.807'))); return; }
    items.forEach(function (item) {
      const card = el('article', 'item');
      card.appendChild(el('b', null, item.title));
      card.appendChild(el('div', 'conflict', 'v' + item.currentVersion + ' · ' + fmtTime(item.updatedAt) + ' · ' + docOriginLabel(item.originType)));
      card.appendChild(el('div', 'hint', item.snippet || T('ui.808')));
      const open = el('button', 'btn btn-sm', T('ui.800')); open.type = 'button';
      open.addEventListener('click', function () { enterDocEdit(item.id); });
      card.appendChild(open);
      box.appendChild(card);
    });
  } catch (error) { flash(T('ui.809') + errorText(error), 'danger'); }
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
    if (empty) empty.textContent = items.length ? '' : T('ui.810');
    items.forEach(function (p) {
      const card = el('article', 'item');
      card.appendChild(el('b', null, p.title || T('ui.811')));
      card.appendChild(el('div', 'conflict', (p.documentId ? T('ui.812') : T('ui.788')) + (p.baseVersion !== null && p.baseVersion !== undefined ? T('ui.813') + p.baseVersion : '') + (p.reason ? ' · ' + p.reason : '')));
      card.appendChild(el('div', 'hint', docSnippetText(p.contentMd)));
      const actions = el('div', 'btn-row');
      const accept = el('button', 'btn btn-primary btn-sm', T('ui.814')); accept.type = 'button';
      accept.addEventListener('click', function () {
        call('/api/document-proposals/' + encodeURIComponent(p.id) + '/accept', 'POST', {}).then(function (data) {
          if (data && data.ok) { loadDocProposals(); loadDocs(); if (docEditId === (data.documentId || p.documentId)) enterDocEdit(docEditId); }
        });
      });
      const reject = el('button', 'btn btn-sm', T('ui.622')); reject.type = 'button';
      reject.addEventListener('click', function () {
        call('/api/document-proposals/' + encodeURIComponent(p.id) + '/reject', 'POST', {}).then(function (data) { if (data && data.ok) loadDocProposals(); });
      });
      actions.appendChild(accept); actions.appendChild(reject);
      card.appendChild(actions);
      box.appendChild(card);
    });
  } catch (error) { flash(T('ui.815') + errorText(error), 'danger'); }
}
</script></body></html>`
  }

  const server = createServer(async (req, res) => {
    const locale = resolveUiLocale({ root: sleepStateRoot, acceptLanguage: headerValue(req, 'accept-language') })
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
            hint: translate(locale, 'ui.833'),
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
            hint: translate(locale, 'ui.834'),
          })
        }
        if (!fetchSiteSameOrigin) {
          return json(res, 403, {
            ok: false, error: 'cross-site request rejected', code: 'UI_ORIGIN_FORBIDDEN',
            hint: translate(locale, 'ui.835'),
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
            hint: translate(locale, 'ui.836'),
          })
        }
        res.setHeader('content-security-policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        res.setHeader('x-frame-options', 'DENY')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        // Audit v1.0 UX P1-5 (lead decision): 3210 is Chinese-only for now.
        // The stored locale (ui-settings.locale) and the en dictionary remain
        // an internal capability, but the maintenance page always renders zh.
        return res.end(page(locale))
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
            hint: translate(locale, 'ui.837'),
          })
        }
        return json(res, 200, { ok: true, token: capability.token })
      }

      /* ---- Capability token gate: every API call (reads, exports, writes) ---- */
      const providedToken = requestToken(req)
      if (providedToken === null) {
        return json(res, 401, {
          ok: false, error: 'capability token is required', code: 'UI_TOKEN_REQUIRED',
          hint: translate(locale, 'ui.838'),
        })
      }
      if (!tokenMatches(capability.token, providedToken)) {
        return json(res, 403, {
          ok: false, error: 'capability token is invalid', code: 'UI_TOKEN_INVALID',
          hint: translate(locale, 'ui.839'),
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
          hint: translate(locale, 'ui.831'),
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, status())
      if (req.method === 'GET' && url.pathname === '/api/lifecycle') return json(res, 200, store.getLifecycle('default'))
      if (req.method === 'GET' && url.pathname === '/api/observability') {
        const subjectId = nonEmptyString(url.searchParams.get('subject')) ?? DEFAULT_SUBJECT
        return json(res, 200, computeObservability(store, {
          root: sleepStateRoot, now: Date.now(), subjectId, env: process.env,
          config: backgroundMainConfig,
        }))
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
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
      if (req.method === 'GET' && url.pathname === '/api/identity-proposals') {
        // v2.9.0 身份契约自提议：候选草案（新→旧，≤50）。
        let proposals = []
        const subjectId = readSubjectParam(url)
        try { proposals = listIdentityProposals(store.db, subjectId, { limit: 50 }) } catch { proposals = [] }
        return json(res, 200, { ok: true, proposals })
      }
      if (req.method === 'POST' && url.pathname === '/api/identity-proposal/create') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.identity-proposal.create')
        const result = await runWrite(ctx, {
          targetId: 'identity-proposal:new',
          snapshot: () => null,
          mutate: () => {
            const created = createIdentityProposal(store.db, {
              subjectId: ctx.subjectId, draft: payload.draft, summary: payload.summary ?? null,
              rationale: payload.rationale ?? null, now: Date.now(),
            })
            if (!created.ok) throw badRequest(created.code)
            if (!created.duplicate) {
              try { store.recordAudit(ctx.subjectId, 'identity_proposal_created', { id: created.id, summary: created.summary }) } catch {}
            }
            return created
          },
        })
        const row = store.db.prepare('SELECT * FROM identity_proposals WHERE id = ?').get(result.result?.id) ?? null
        return writeSuccess(res, result, { proposal: row, duplicate: Boolean(result.result?.duplicate) })
      }
      if (req.method === 'POST' && url.pathname === '/api/identity-proposal/decide') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.identity-proposal.decide')
        const id = typeof payload.id === 'string' ? payload.id : null
        if (!id) throw badRequest('id is required')
        const decision = payload.decision === 'approve' || payload.decision === 'reject' ? payload.decision : null
        if (!decision) throw badRequest('decision must be approve or reject')
        const result = await runWrite(ctx, {
          targetId: id,
          snapshot: () => {
            const row = store.db.prepare('SELECT id, status FROM identity_proposals WHERE id = ? AND subject_id = ?').get(id, ctx.subjectId)
            return row ?? null
          },
          mutate: () => {
            const decided = decideIdentityProposal(store, { id, subjectId: ctx.subjectId, decision, by: 'owner', now: Date.now() })
            if (!decided.ok) throw badRequest(decided.code)
            try {
              store.recordAudit(ctx.subjectId, decision === 'approve' ? 'identity_proposal_approved' : 'identity_proposal_rejected', {
                id, status: decided.status, contractId: decided.contractId ?? null, version: decided.version ?? null,
              })
            } catch { /* audit is best effort */ }
            return decided
          },
        })
        const row = store.db.prepare('SELECT * FROM identity_proposals WHERE id = ?').get(id) ?? null
        return writeSuccess(res, result, { proposal: row, decision: result.result ?? null })
      }
      if (req.method === 'GET' && url.pathname === '/api/identity') {
        // 2026-12-28 owner: read the active identity contract (name/voice/core).
        let contract = null
        try { contract = store.getIdentityContract(DEFAULT_SUBJECT) } catch { contract = null }
        return json(res, 200, { ok: true, identity: identityViewOf(contract) })
      }
      if (req.method === 'GET' && url.pathname === '/api/identity/avatar') {
        // v2.25.0: serve the avatar image named by the active contract
        // (filename only; read from the state root; token-gated like everything else).
        try {
          const contract = store.getIdentityContract(DEFAULT_SUBJECT)
          const name = String(contract?.voice_and_name?.avatar ?? '')
          if (!sleepStateRoot || !isSafeAvatarName(name)) return json(res, 404, { ok: false, error: 'avatar_missing' })
          const file = join(sleepStateRoot, name)
          if (!existsSync(file)) return json(res, 404, { ok: false, error: 'avatar_missing' })
          const bytes = readFileSync(file)
          const type = /\.png$/i.test(name) ? 'image/png' : (/\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg')
          res.writeHead(200, { 'content-type': type, 'content-length': bytes.length, 'cache-control': 'no-store' })
          return res.end(bytes)
        } catch { return json(res, 404, { ok: false, error: 'avatar_missing' }) }
      }
      if (req.method === 'POST' && url.pathname === '/api/identity/avatar') {
        // v2.26.0: upload a new identity picture (base64 data URL in JSON),
        // save it as identity-avatar.<ext> in the state root, keep the
        // contract's avatar filename in step (new contract version), then
        // try the local vision channel for an appearance description.
        const payload = await body(req)
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(payload?.dataUrl ?? ''))
        if (!match) throw badRequest('avatar_data_invalid')
        const mediaType = match[1]
        const data = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
        if (data.length === 0 || data.length > IDENTITY_IMAGE_MAX_BYTES) throw badRequest('avatar_too_large')
        const ext = mediaType === 'image/png' ? 'png' : (mediaType === 'image/webp' ? 'webp' : 'jpg')
        const magicOk = ext === 'png'
          ? (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47)
          : (ext === 'webp'
            ? (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP')
            : (data[0] === 0xff && data[1] === 0xd8))
        if (!magicOk) throw badRequest('avatar_format_invalid')
        if (!sleepStateRoot) throw badRequest('avatar_root_missing')
        const fileName = `identity-avatar.${ext}`
        const ctx = writeContext(req, payload, 'ui.identity.avatar')
        // v2.30.0: run the vision channel BEFORE the write so one contract
        // version records the new avatar and the recognised appearance together;
        // recognition failure leaves the old appearance in place (manual edit
        // in 3210 still possible) and reports appearanceError.
        let appearance = null
        let appearanceError = null
        try {
          const recognised = await describeIdentityAppearance({
            base64: data.toString('base64'), mediaType,
            url: process.env.LIFE_VISION_URL || undefined,
            key: process.env.LIFE_VISION_KEY || '',
          })
          if (recognised.ok) appearance = recognised.text
          else appearanceError = recognised.error
        } catch { appearanceError = 'vision_failed' }
        const current = (() => { try { return store.getIdentityContract(DEFAULT_SUBJECT) } catch { return null } })()
        const before = identityViewOf(current)
        const auditRef = `ui:identity-avatar:${Date.now()}`
        const result = await runWrite(ctx, {
          targetId: 'identity:default:avatar',
          snapshot: () => (before ? { version: before.version, hash: before.hash } : null),
          diff: () => ({ fields: appearance ? ['avatar', 'appearance'] : ['avatar'] }),
          mutate: () => {
            writeFileSync(join(sleepStateRoot, fileName), data, { mode: 0o600 })
            const voice = { ...(current?.voice_and_name ?? {}), avatar: fileName }
            if (appearance) voice.appearance = appearance
            const normalized = normalizeIdentityInput({ voiceAndName: voice }, current)
            if (!normalized.ok) throw badRequest(normalized.error)
            const created = store.createIdentityContract({
              subjectId: DEFAULT_SUBJECT,
              constitutionCore: normalized.value.constitutionCore,
              mustKeep: normalized.value.mustKeep,
              mayChange: normalized.value.mayChange,
              voiceAndName: normalized.value.voiceAndName,
              changePolicy: current?.change_policy ?? { coreChange: 'owner-approval' },
              approvedBy: 'owner',
              auditRef,
            })
            try {
              store.recordAudit(ctx.subjectId, 'identity_avatar_updated', {
                avatar: fileName, bytes: data.length, version: created.version,
                appearanceRecognized: Boolean(appearance),
              })
            } catch { /* audit is best effort */ }
            if (appearance) {
              try {
                store.recordAudit(ctx.subjectId, 'identity_appearance_recognized', {
                  version: created.version, appearance,
                })
              } catch { /* audit is best effort */ }
            }
            return created
          },
        })
        const after = (() => { try { return store.getIdentityContract(DEFAULT_SUBJECT) } catch { return null } })()
        return writeSuccess(res, result, { avatar: fileName, appearance, appearanceError, identity: identityViewOf(after) })
      }
      if (req.method === 'POST' && url.pathname === '/api/identity') {
        // 2026-12-28 owner: create the next identity contract version. Core /
        // must-keep changes are recorded as owner-approved with an audit ref
        // (createIdentityContract enforces that); every save writes an audit row.
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.identity.update')
        const current = (() => { try { return store.getIdentityContract(DEFAULT_SUBJECT) } catch { return null } })()
        const normalized = normalizeIdentityInput(payload, current)
        if (!normalized.ok) throw badRequest(normalized.error)
        const before = identityViewOf(current)
        const auditRef = `ui:identity:${Date.now()}`
        const result = await runWrite(ctx, {
          targetId: 'identity:default',
          snapshot: () => (before ? { version: before.version, hash: before.hash } : null),
          diff: () => ({ fields: ['voiceAndName', 'constitutionCore', 'mustKeep', 'mayChange'] }),
          mutate: () => {
            const created = store.createIdentityContract({
              subjectId: DEFAULT_SUBJECT,
              constitutionCore: normalized.value.constitutionCore,
              mustKeep: normalized.value.mustKeep,
              mayChange: normalized.value.mayChange,
              voiceAndName: normalized.value.voiceAndName,
              changePolicy: current?.change_policy ?? { coreChange: 'owner-approval' },
              approvedBy: 'owner',
              auditRef,
            })
            try {
              store.recordAudit(ctx.subjectId, 'identity_contract_updated', {
                version: created.version, contractId: created.contractId, contractHash: created.contractHash,
              })
            } catch { /* audit is best effort */ }
            return created
          },
        })
        const after = (() => { try { return store.getIdentityContract(DEFAULT_SUBJECT) } catch { return null } })()
        return writeSuccess(res, result, { identity: identityViewOf(after) })
      }
      if (req.method === 'GET' && url.pathname === '/api/people') {
        // v2.35.0: 人物档案（谁在跟它说话）——读取列表；owner 标记也在其中。
        let people = []
        try { people = listPeople(store.db, { subjectId: readSubjectParam(url) }) } catch { people = [] }
        // v2.68.0: 展示档位（普通用户上限 / owner 专属联结；只读展示，不改账本）。
        try {
          const relDisplay = resolveRelationDisplaySettings(readUiSettings(sleepStateRoot)?.relationDisplay ?? null, process.env)
          const subjectId = readSubjectParam(url)
          const interactions = listInteractionStates(store.db, { subjectId, now: Date.now() })
          people = people.map((p) => {
            const d = displayBandForPerson(p, { settings: relDisplay })
            const st = interactions[p.id] || null
            return {
              ...p, displayBand: d.id, displayBandLabel: d.name,
              // v2.69.0：短期互动状态 + 边界罚分（只读展示；没有行 → null）。
              interactionBand: st ? st.band : null,
              interactionLoad: st ? st.load : null,
              interactionBoundary: st ? (st.boundaryStage || '') : '',
              interactionBoundaryPoints: st ? st.boundaryPoints : 0,
            }
          })
        } catch { /* best effort */ }
        return json(res, 200, { ok: true, people })
      }
      if (req.method === 'GET' && url.pathname === '/api/people/recent-speaker') {
        // v2.63.0 / v2.65.0: 最近一次 QQ 私聊发送者——主用户表单「认领 openid」用。
        // 先看 capture/speaker-detected 事件；没有就回落到 qqbot model-prefs.json 的
        // c2c session 映射（qqbot 0.5.6 的 turn-meta 恒空，事件可能要重启后才出现）。
        const eventsLog = process.env.LIFE_EVENTS_LOG || join(homedir(), '.dsh', 'life', 'logs', 'events.ndjson')
        const fromEvents = readRecentSpeakerFromEvents(eventsLog)
        const fromPrefs = recentQqbotC2cSpeaker()
        const latest = fromEvents ?? fromPrefs
        return json(res, 200, {
          ok: true,
          externalId: latest?.externalId ?? null,
          displayName: latest?.displayName ?? null,
          at: latest?.at ?? null,
          source: latest?.source ?? null,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/people') {
        // v2.35.0: 新增/更新人物（同一 subject 只能有一个 owner，isOwner=true 会清掉旧的）。
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.people.upsert')
        const holder = { person: null }
        const result = await runWrite(ctx, {
          targetId: `people:${typeof payload.id === 'string' && payload.id ? payload.id : 'new'}`,
          snapshot: () => null,
          diff: () => ({ fields: ['displayName', 'externalId', 'externalIds', 'alias', 'relation', 'weight', 'note', 'staticNote', 'dynamicNote', 'isOwner'] }),
          mutate: () => {
            const saved = upsertPerson(store.db, {
              id: payload.id, subjectId: ctx.subjectId,
              externalId: payload.externalId, externalIds: payload.externalIds, displayName: payload.displayName, alias: payload.alias,
              relation: payload.relation, weight: payload.weight, note: payload.note, isOwner: payload.isOwner,
              staticNote: payload.staticNote, dynamicNote: payload.dynamicNote,
            })
            if (!saved.ok) throw badRequest(saved.code)
            holder.person = saved.person
            try {
              store.recordAudit(ctx.subjectId, 'person_updated', {
                personId: saved.person.id, created: saved.created, displayName: saved.person.displayName, isOwner: saved.person.isOwner,
              })
            } catch { /* audit is best effort */ }
            return saved
          },
        })
        return writeSuccess(res, result, { person: holder.person })
      }
      if (req.method === 'POST' && url.pathname === '/api/people/owner') {
        // v2.35.0: 把某个人物设为「我的账号」（owner）；其他 owner 自动清掉。
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.people.owner')
        const holder = { person: null }
        const result = await runWrite(ctx, {
          targetId: `people:${String(payload.id ?? '')}:owner`,
          snapshot: () => null,
          diff: () => ({ fields: ['isOwner'] }),
          mutate: () => {
            const saved = setPersonOwner(store.db, { id: payload.id, subjectId: ctx.subjectId })
            if (!saved.ok) throw badRequest(saved.code)
            holder.person = saved.person
            try { store.recordAudit(ctx.subjectId, 'person_owner_set', { personId: saved.person.id }) } catch { /* best effort */ }
            return saved
          },
        })
        return writeSuccess(res, result, { person: holder.person })
      }
      if (req.method === 'POST' && url.pathname === '/api/people/delete') {
        // v2.35.0: 删除一个人物档案（不影响 relationships 的印象摘要）。
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.people.delete')
        const holder = { id: null }
        const result = await runWrite(ctx, {
          targetId: `people:${String(payload.id ?? '')}:delete`,
          snapshot: () => null,
          mutate: () => {
            const gone = deletePerson(store.db, { id: payload.id, subjectId: ctx.subjectId })
            if (!gone.ok) throw badRequest(gone.code)
            holder.id = gone.id
            try { store.recordAudit(ctx.subjectId, 'person_deleted', { personId: gone.id }) } catch { /* best effort */ }
            return gone
          },
        })
        return writeSuccess(res, result, { deleted: holder.id })
      }
      if (req.method === 'GET' && url.pathname === '/api/relationship-events') {
        // v2.41.0 D4：关系事件账本（最近的加/扣 + 人物列表）。
        const subjectId = readSubjectParam(url)
        const personId = url.searchParams.get('personId') || null
        let events = []
        let people = []
        try { events = listRelationshipEvents(store.db, { subjectId, personId }) } catch { events = [] }
        try { people = listPeople(store.db, { subjectId }) } catch { people = [] }
        const view = events.map((row) => ({
          id: row.id, personId: row.person_id, kind: row.kind, delta: row.delta,
          evidenceRef: row.evidence_ref, day: row.day, source: row.source, createdAt: row.created_at,
        }))
        const peopleView = people.map((p) => ({ id: p.id, displayName: p.displayName }))
        return json(res, 200, { ok: true, events: view, people: peopleView })
      }
      if (req.method === 'POST' && url.pathname === '/api/relationship-events') {
        // v2.41.0 D4：手动记一条关系事件（3210 关系轨迹）。
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.relationship_events.record')
        const holder = { event: null }
        const result = await runWrite(ctx, {
          targetId: `relationship_events:${String(payload.personId ?? '')}:new`,
          snapshot: () => null,
          // v2.44.0 审计 P2-5：delta 由服务端按 kind 算（不再透传客户端任意 delta/evidenceRef）。
          diff: () => ({ fields: ['personId', 'kind'] }),
          mutate: () => {
            const saved = recordRelationshipEvent(store.db, {
              subjectId: ctx.subjectId, personId: payload.personId, kind: payload.kind,
              source: 'ui', now: Date.now(),
            })
            if (!saved.ok) throw badRequest(saved.code)
            holder.event = saved.event
            try {
              store.recordAudit(ctx.subjectId, 'relationship_event_recorded', {
                personId: saved.event.personId, kind: saved.event.kind, delta: saved.event.delta, inserted: saved.inserted,
              })
            } catch { /* audit is best effort */ }
            return saved
          },
        })
        return writeSuccess(res, result, { event: holder.event })
      }
      if (req.method === 'GET' && url.pathname === '/api/memory-reconcile') {
        // v2.8.0 记忆可信度对账：只读清单（被引用过 + 被纠正过；纠正后又被引用的算重点）。
        const subjectId = readSubjectParam(url)
        const days = Number(url.searchParams.get('days') ?? 7) || 7
        try {
          const report = reconcileMemories(store.db, { subjectId, now: Date.now(), days })
          let latestReport = null
          try { latestReport = latestReconcileReportView(store.db, subjectId) } catch { latestReport = null }
          return json(res, 200, { ...report, latestReport })
        } catch {
          return json(res, 200, { ok: false, error: 'reconcile_failed' })
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/recall-quality') {
        // v2.21.0: read-only recall quality summary for the overview card.
        const subjectId = readSubjectParam(url)
        const days = Number(url.searchParams.get('days') ?? 7) || 7
        try {
          const report = buildRecallQualityReport(store.db, { subjectId, now: Date.now(), days })
          return json(res, 200, report)
        } catch {
          return json(res, 200, { ok: false, error: 'recall_quality_failed' })
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/initiatives') {
        // v2.5.0 主动性 v1: list initiative proposals (newest first, max 50).
        let initiatives = []
        try { initiatives = listInitiatives(store.db, { subjectId: DEFAULT_SUBJECT, limit: 50 }) } catch { initiatives = [] }
        return json(res, 200, { ok: true, initiatives })
      }
      if (req.method === 'POST' && url.pathname === '/api/initiative/create') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.initiative.create')
        const result = await runWrite(ctx, {
          targetId: 'initiative:new',
          snapshot: () => null,
          mutate: () => {
            const created = createInitiative(store.db, {
              subjectId: ctx.subjectId, content: payload.content,
              kind: typeof payload.kind === 'string' ? payload.kind : 'speak', source: 'owner', now: Date.now(),
            })
            if (!created.ok) throw badRequest(created.code)
            if (!created.duplicate) {
              try { store.recordAudit(ctx.subjectId, 'initiative_created', { id: created.id, source: 'owner' }) } catch {}
            }
            return created
          },
        })
        const row = store.db.prepare('SELECT * FROM initiatives WHERE id = ?').get(result.result?.id) ?? null
        return writeSuccess(res, result, { initiative: row, duplicate: Boolean(result.result?.duplicate) })
      }
      if (req.method === 'POST' && url.pathname === '/api/initiative/decide') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.initiative.decide')
        const id = typeof payload.id === 'string' ? payload.id : null
        if (!id) throw badRequest('id is required')
        const decision = payload.decision === 'approve' || payload.decision === 'decline' ? payload.decision : null
        if (!decision) throw badRequest('decision must be approve or decline')
        const result = await runWrite(ctx, {
          targetId: id,
          snapshot: () => {
            const row = store.db.prepare('SELECT id, status FROM initiatives WHERE id = ? AND subject_id = ?').get(id, ctx.subjectId)
            return row ?? null
          },
          mutate: () => {
            const decided = decideInitiative(store.db, { id, subjectId: ctx.subjectId, decision, now: Date.now() })
            if (!decided.ok) throw badRequest(decided.code)
            try { store.recordAudit(ctx.subjectId, 'initiative_decided', { id, decision, status: decided.status }) } catch {}
            return decided
          },
        })
        const row = store.db.prepare('SELECT * FROM initiatives WHERE id = ?').get(id) ?? null
        return writeSuccess(res, result, { initiative: row })
      }
      if (req.method === 'POST' && url.pathname === '/api/initiative/generate') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.initiative.generate')
        const result = await runWrite(ctx, {
          targetId: 'initiative:generate',
          snapshot: () => null,
          mutate: () => {
            let relDisplay = null
            try { relDisplay = resolveRelationDisplaySettings(readUiSettings(sleepStateRoot)?.relationDisplay ?? null, process.env) } catch { relDisplay = null }
            const out = generateInitiatives(store.db, { subjectId: ctx.subjectId, now: Date.now(), settings: relDisplay })
            try { store.recordAudit(ctx.subjectId, 'initiative_generated', { created: out.created.length }) } catch {}
            return out
          },
        })
        return writeSuccess(res, result, { created: result.result?.created ?? [] })
      }
      if (req.method === 'GET' && url.pathname === '/api/workspace') {
        // v2.1 (FR-62 §4.4): read-only finite workspace projection for the
        // owner. No body text, no bare ids, no writes; switch off / not
        // migrated → `{enabled:false, items:[], conflictsOpen:0}`.
        const subjectId = readSubjectParam(url)
        const turnId = nonEmptyString(url.searchParams.get('turnId')) ?? null
        try {
          const result = assembleWorkspace({
            store, root: sleepStateRoot, subjectId, now: Date.now(), turnId, env: process.env,
          })
          return json(res, 200, { ok: true, ...result })
        } catch {
          return json(res, 200, { ok: true, enabled: false, items: [], conflictsOpen: 0 })
        }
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
              hint: translate(locale, 'ui.841'),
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
              hint: translate(locale, 'ui.842'),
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
            hint: translate(locale, 'ui.843'),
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
                translate(locale, 'ui.844'))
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
          // FR-60 §3.5: the raw habit row's `result` sidecar holds evidenceRefs;
          // never let the write-gate audit carry the row snapshot or cue/action.
          diff: () => ({}),
          mutate: () => {
            requireEntity(store, 'habit_patterns', id, ctx.subjectId, 'habit pattern')
            const removed = deleteHabitRowsWithTombstone({
              db: store.db, subjectId: ctx.subjectId, ids: [id],
              ledgerPath: defaultDeletionLedgerPath, hwmPath: defaultDeletionHwmPath,
              scope: 'habit_clear', transaction: false,
              audit: (count) => {
                try { store.recordAudit(ctx.subjectId, 'habit_cleared', { count }) } catch {}
              },
            })
            if (!removed.deleted) throw badRequest(`habit pattern ${id} was not deleted`, { id })
            return true
          },
        })
        return writeSuccess(res, result, { changed: Boolean(result.result) })
      }

      if (req.method === 'GET' && url.pathname === '/api/habits') {
        // FR-60 §3.5: owner-facing read-only habit list. Only the projection
        // leaves the server (no evidenceRefs / raw result / evidence text).
        const subjectId = readSubjectParam(url)
        let items = []
        try { items = (store.listHabitPatterns(subjectId) ?? []).map(habitRowSummary) } catch { items = [] }
        return json(res, 200, { ok: true, readonly: true, total: items.length, items })
      }

      if (req.method === 'POST' && url.pathname === '/api/habits/correct') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.habits.correct')
        const { id, kind } = payload
        if (kind !== 'wrong' && kind !== 'missed') throw badRequest('kind must be wrong or missed')
        if (typeof id !== 'string' || id.length === 0) throw badRequest('id is required')
        const result = await runWrite(ctx, {
          targetId: id,
          snapshot: () => findRow(store, 'habit_patterns', id),
          diff: () => ({}),
          mutate: () => {
            const row = findRow(store, 'habit_patterns', id)
            if (!row || row.subject_id !== ctx.subjectId) throw badRequest('habit pattern not found', { id })
            // Design §3.4: a guarded habit accepts no update at all (owner clear
            // is the only action); reject corrections server-side as well.
            const sidecar = parseHabitSidecar(row.result)
            if (sidecar?.guardTouched === true || sidecar?.evidenceState === 'guarded') {
              throw badRequest('guarded habit can only be cleared', { id })
            }
            const outcome = kind === 'wrong' ? 'corrected' : 'failure'
            if (!HABIT_OUTCOMES.includes(outcome)) throw badRequest('unsupported habit outcome')
            const before = Number(row.strength) || 0
            const next = applyHabitOutcome(row, outcome, { now: Date.now() })
            store.updateHabitStrength(id, { subjectId: ctx.subjectId, ...next })
            try {
              store.recordAudit(ctx.subjectId, outcome === 'corrected' ? 'habit_corrected' : 'habit_failed', {
                strengthBefore: before, strengthAfter: next.strength,
              })
            } catch { /* count-only audit is best effort */ }
            return { strengthBefore: before, strengthAfter: next.strength, outcome }
          },
        })
        const outcome = result.result ?? {}
        return writeSuccess(res, result, {
          changed: true, strengthBefore: outcome.strengthBefore, strengthAfter: outcome.strengthAfter,
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/decision/status') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.decision.status')
        const { id, status: decisionStatus, context, choice } = payload
        // v2.1 §4.3: process conflict tickets are resolved with a fixed
        // four-value choice on the existing endpoint. No free text is stored
        // and no new route/column/status enum is added.
        const isProcessConflict = typeof id === 'string' && (() => {
          try {
            const row = findRow(store, 'open_decisions', id)
            return row && row.subject_id === ctx.subjectId && row.provenance === CONFLICT_PROVENANCE
          } catch { return false }
        })()
        if (isProcessConflict) {
          if (!CONFLICT_CHOICES.includes(choice) || decisionStatus !== 'resolved') {
            throw uiError(400, 'CONFLICT_CHOICE_INVALID', 'choice must be one of adopt_a/adopt_b/keep_both/reject_both and status must be resolved', {
              allowed: [...CONFLICT_CHOICES],
            })
          }
        }
        const result = await runWrite(ctx, {
          targetId: typeof id === 'string' ? id : null,
          snapshot: () => (typeof id === 'string' ? findRow(store, 'open_decisions', id) : null),
          mutate: () => {
            requireEntity(store, 'open_decisions', id, ctx.subjectId, 'open decision')
            const row = findRow(store, 'open_decisions', id)
            if (row && row.provenance === CONFLICT_PROVENANCE) {
              const conflictContext = JSON.stringify({ choice, actor: 'owner' })
              const changed = store.updateOpenDecision(id, { status: decisionStatus, context: conflictContext })
              if (!changed) throw badRequest(`open decision ${id} was not updated`, { id })
              try {
                store.recordAudit(ctx.subjectId, 'process_conflict_resolved', { conflictHandle: id, choice })
              } catch { /* audit is best effort */ }
              return changed
            }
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
            hint: translate(locale, 'ui.845'),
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
            hint: translate(locale, 'ui.846'),
            details: { schemaFrom, schemaTo: CURRENT_SCHEMA_VERSION },
          })
        }
        const dataSha = hashImportData(data)
        if (payload.fileSha256 !== undefined && payload.fileSha256 !== null
          && (!isValidSha256(payload.fileSha256) || payload.fileSha256.toLowerCase() !== dataSha)) {
          return json(res, 409, {
            ok: false, code: 'PREVIEW_HASH_MISMATCH',
            error: 'fileSha256 does not match the submitted data',
            hint: translate(locale, 'ui.847'),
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
            hint: translate(locale, 'ui.848'),
          })
        }
        if (hashImportData(data) !== fileSha256) {
          return json(res, 409, {
            ok: false, code: 'PREVIEW_HASH_MISMATCH',
            error: 'uploaded file does not match the previewed sha256',
            hint: translate(locale, 'ui.849'),
          })
        }
        const rawSchema = payload.schemaVersion ?? payload.schema_from ?? payload.manifest?.schemaVersion ?? data.schemaVersion ?? 1
        const schemaFrom = Number.isSafeInteger(Number(rawSchema)) && Number(rawSchema) > 0 ? Number(rawSchema) : 1
        if (schemaFrom > CURRENT_SCHEMA_VERSION) {
          return json(res, 409, {
            ok: false, code: 'IMPORT_SCHEMA_TOO_NEW',
            error: `package schema v${schemaFrom} is newer than this build (v${CURRENT_SCHEMA_VERSION})`,
            hint: translate(locale, 'ui.846'),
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
            hint: translate(locale, 'ui.850'),
          })
        }
        const authorized = authorizeImportAction(authorizationRef, {
          subjectId: ctx.subjectId, action: 'imported', sessionRef, epoch: authEpoch, targets: [previewId],
        })
        if (!authorized) {
          return json(res, 403, {
            ok: false, code: 'IMPORT_AUTHORIZATION_REQUIRED',
            error: 'C-08 authorization is required to commit an import',
            hint: translate(locale, 'ui.851'),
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
            hint: translate(locale, 'ui.852'),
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
            hint: translate(locale, 'ui.853'),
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
              error: translate(locale, 'ui.854'),
              hint: translate(locale, 'ui.855'),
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
            error: translate(locale, 'ui.854'),
            hint: translate(locale, 'ui.856'),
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
              error: translate(locale, 'ui.857', { n: (business.conflicts ?? []).length }),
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
              hint: translate(locale, 'ui.858'),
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
      {
        const pinMatch = req.method === 'POST' ? /^\/api\/memory-entries\/([^/]+)\/pin$/.exec(url.pathname) : null
        if (pinMatch) {
          const payload = await body(req)
          const ctx = writeContext(req, payload, 'ui.memory-entry.pin')
          const id = decodeURIComponent(pinMatch[1])
          const pinTarget = findRow(store, 'memory_entries', id)
          if (!pinTarget || pinTarget.subject_id !== ctx.subjectId) {
            return json(res, 404, { ok: false, code: 'MEMORY_ENTRY_NOT_FOUND', error: `memory entry not found: ${id}` })
          }
          const result = await runWrite(ctx, {
            targetId: id,
            snapshot: () => findRow(store, 'memory_entries', id),
            mutate: () => pinMemoryEntry(store, id, { subjectId: ctx.subjectId, now: Date.now(), actor: 'owner' }),
          })
          const outcome = result.result ?? {}
          if (outcome.ok === false) {
            return json(res, 409, {
              ok: false, code: 'MEMORY_ENTRY_PIN_REJECTED',
              error: String(outcome.detail ?? outcome.reason ?? 'pin_rejected'),
            })
          }
          return writeSuccess(res, result, { changed: result.result?.changed === true })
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
            hint: translate(locale, 'ui.859'),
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
              hint: translate(locale, 'ui.860'),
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
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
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
      if (req.method === 'POST' && url.pathname === '/api/settings/habits') {
        // FR-60 §3.2: second-layer habit switch (ui-settings.habits.enabled,
        // default true) + one-time disclosure acknowledgement. Audit rows are
        // count/state only; no cue/action/evidence text.
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.habits')
        if (typeof payload.enabled !== 'boolean' && payload.acknowledgeNotice !== true) {
          throw badRequest('enabled must be a boolean')
        }
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const before = readHabitSwitch({ root: sleepStateRoot, env: process.env }).enabled
        const current = readUiSettings(sleepStateRoot)
        const enabled = typeof payload.enabled === 'boolean' ? payload.enabled : before
        let noticeSeenAt = Number(current.habits?.noticeSeenAt) > 0 ? Number(current.habits.noticeSeenAt) : null
        if (payload.acknowledgeNotice === true) noticeSeenAt = Date.now()
        writeUiSettings(sleepStateRoot, {
          habits: { enabled, ...(noticeSeenAt ? { noticeSeenAt } : {}) },
        })
        try {
          const issued = store.db.prepare(`SELECT 1 AS found FROM audit_log
            WHERE subject_id = ? AND event = 'habits_notice_issued' LIMIT 1`).get(ctx.subjectId)
          if (!issued && (enabled === true || payload.acknowledgeNotice === true)) {
            store.recordAudit(ctx.subjectId, 'habits_notice_issued', { version: 'habits-v1' })
          }
          if (before !== enabled || payload.acknowledgeNotice === true) {
            store.recordAudit(ctx.subjectId, 'habits_switch_changed', {
              from: before, to: enabled, notice: payload.acknowledgeNotice === true,
            })
          }
        } catch { /* audit is best effort */ }
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
        return json(res, 200, { ok: true, habits: view.habits })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/candidate-auto-review') {
        // v2.18: candidate auto-review level (off | A | AB), stored in ui settings
        // next to the other switches (the capture tick reads the same file).
        const payload = await body(req)
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const level = normalizeCandidateAutoReviewLevel(payload.level)
        const before = readUiSettings(sleepStateRoot).candidateAutoReview?.level ?? 'off'
        writeUiSettings(sleepStateRoot, { candidateAutoReview: { level } })
        try {
          store.recordAudit(DEFAULT_SUBJECT, 'candidate_auto_review_settings', { from: before, to: level })
        } catch { /* audit is best effort */ }
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
        return json(res, 200, { ok: true, candidateAutoReview: view.candidateAutoReview })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/recall-cooldown') {
        // v2.19.0: same-id recall cooldown window in hours (0 = off, default 24).
        // Stored in ui settings next to the other switches; capture reads the
        // same file at pre-step time.
        const payload = await body(req)
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const hours = normalizeRecallCooldownHours(payload.hours)
        const before = readUiSettings(sleepStateRoot).recallCooldown?.hours ?? 24
        writeUiSettings(sleepStateRoot, { recallCooldown: { hours } })
        try {
          store.recordAudit(DEFAULT_SUBJECT, 'recall_cooldown_settings', { from: before, to: hours })
        } catch { /* audit is best effort */ }
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
        return json(res, 200, { ok: true, recallCooldown: view.recallCooldown })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/recall-quality') {
        // v2.23.0: recall-quality gates (noise gate / uncertain tier / short-cue
        // floor / near-dup). Stored in ui settings; capture reads the same file.
        const payload = await body(req)
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const before = resolveRecallQualitySettings(readUiSettings(sleepStateRoot).recallQuality ?? null, process.env)
        const next = normalizeRecallQualitySettings({ ...before, ...(payload && typeof payload === 'object' ? payload : {}) })
        writeUiSettings(sleepStateRoot, { recallQuality: next })
        try {
          store.recordAudit(DEFAULT_SUBJECT, 'recall_quality_settings', { from: before, to: next })
        } catch { /* audit is best effort */ }
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
        return json(res, 200, { ok: true, recallQuality: view.recallQuality })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/emotion-memory-boost') {
        // v2.43.0: D5 情绪→记忆权重开关。只影响 episode-decay 的保留期；默认关。
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.settings.emotion_memory_boost')
        void ctx
        if (typeof payload.enabled !== 'boolean') throw badRequest('enabled must be a boolean')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const before = resolveEmotionMemoryBoost(readUiSettings(sleepStateRoot), process.env)
        writeUiSettings(sleepStateRoot, { emotionMemoryBoost: payload.enabled })
        const after = resolveEmotionMemoryBoost(readUiSettings(sleepStateRoot), process.env)
        try {
          store.recordAudit(DEFAULT_SUBJECT, 'emotion_memory_boost_settings', { from: before, to: after })
        } catch { /* audit is best effort */ }
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
        return json(res, 200, { ok: true, emotionMemoryBoost: view.emotionMemoryBoost })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/recall-governance') {
        // v2.57.0 注入治理三开关：工作模式 / 每会话字数预算 / 拉模式只读工具。
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        writeContext(req, payload, 'ui.settings.recall_governance')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const patch = {}
        if (payload.workMode !== undefined) {
          if (typeof payload.workMode !== 'boolean') throw badRequest('workMode must be a boolean')
          patch.recallWorkMode = payload.workMode
        }
        if (payload.sessionBudgetChars !== undefined) {
          const n = Number(payload.sessionBudgetChars)
          if (!Number.isFinite(n) || n < 0 || n > 200000) throw badRequest('sessionBudgetChars must be 0..200000')
          patch.recallSessionBudgetChars = Math.round(n)
        }
        if (payload.pullTool !== undefined) {
          if (typeof payload.pullTool !== 'boolean') throw badRequest('pullTool must be a boolean')
          patch.recallPullTool = payload.pullTool
        }
        if (Object.keys(patch).length === 0) throw badRequest('nothing to update')
        writeUiSettings(sleepStateRoot, patch)
        const view = publicSettings(sleepStateRoot, { env: process.env, config: backgroundMainConfig })
        try {
          store.recordAudit(DEFAULT_SUBJECT, 'recall_governance_settings', {
            workMode: view.recallGovernance?.workMode === true,
            sessionBudgetChars: view.recallGovernance?.sessionBudgetChars ?? null,
            pullTool: view.recallGovernance?.pullTool === true,
          })
        } catch { /* audit is best effort */ }
        return json(res, 200, { ok: true, recallGovernance: view.recallGovernance })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/workspace') {
        // v2.1 §4.4 (FR-62 kill switch): workspace.enabled only. Non-boolean
        // → 400; audit `workspace_switch_changed {from,to}` only on change.
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const ctx = writeContext(req, payload, 'ui.settings.workspace')
        if (typeof payload.enabled !== 'boolean') throw badRequest('enabled must be a boolean')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const before = resolveWorkspaceEnabled({ root: sleepStateRoot, env: process.env }).enabled
        writeUiSettings(sleepStateRoot, { workspace: { enabled: payload.enabled } })
        const after = resolveWorkspaceEnabled({ root: sleepStateRoot, env: process.env })
        if (before !== after.enabled) {
          try {
            store.recordAudit(ctx.subjectId, 'workspace_switch_changed', { from: before, to: after.enabled })
          } catch { /* audit is best effort */ }
        }
        return json(res, 200, { ok: true, workspace: { enabled: after.enabled, source: after.source } })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/hints') {
        // v2.1 §4.4/§6.1 (FR-64): independent hint switch, default off, one
        // one-time disclosure acknowledgement. Effective = hints ∧ workspace.
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const ctx = writeContext(req, payload, 'ui.settings.hints')
        if (typeof payload.enabled !== 'boolean') throw badRequest('enabled must be a boolean')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const current = readUiSettings(sleepStateRoot)
        const before = resolveHintsEnabled({ root: sleepStateRoot, env: process.env }).stored
        const currentSeenAt = Number(current.hints?.noticeSeenAt) > 0 ? Number(current.hints.noticeSeenAt) : null
        if (payload.enabled === true && currentSeenAt === null && payload.acknowledgeNotice !== true) {
          return json(res, 409, {
            ok: false, code: 'HINTS_NOTICE_REQUIRED', noticeRequired: true, noticeSeen: false,
            error: 'hints notice has not been acknowledged',
            hint: translate(locale, 'ui.935'),
          })
        }
        let noticeSeenAt = currentSeenAt
        if (payload.acknowledgeNotice === true) noticeSeenAt = Date.now()
        writeUiSettings(sleepStateRoot, {
          hints: { enabled: payload.enabled, ...(noticeSeenAt !== null ? { noticeSeenAt } : {}) },
        })
        try {
          const issued = store.db.prepare(`SELECT 1 AS found FROM audit_log
            WHERE subject_id = ? AND event = 'hints_notice_issued' LIMIT 1`).get(ctx.subjectId)
          if (!issued && (payload.enabled === true || payload.acknowledgeNotice === true)) {
            store.recordAudit(ctx.subjectId, 'hints_notice_issued', { version: 'hints-v1' })
          }
          if (before !== payload.enabled) {
            store.recordAudit(ctx.subjectId, 'hints_switch_changed', { from: before, to: payload.enabled })
          }
        } catch { /* audit is best effort */ }
        const view = resolveHintsEnabled({ root: sleepStateRoot, env: process.env })
        return json(res, 200, {
          ok: true,
          hints: {
            enabled: view.enabled,
            stored: view.stored,
            noticeSeenAt: view.noticeSeenAt,
            noticeSeen: view.noticeSeen,
            source: view.source,
            corrupt: view.corrupt,
          },
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/process-model') {
        // v2.1.1 §4.4/§5.1 (FR-63 B): separate switch + one-time disclosure
        // bound to the current (provider, model) target. Effective gate =
        // enabled ∧ resolveBackgroundModel() usable ∧ noticeFingerprint
        // matches sha256(provider|model|'process_model')[:16]. 409 until the
        // owner acknowledges the disclosure for this exact target.
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const ctx = writeContext(req, payload, 'ui.settings.process-model')
        if (payload.enabled === undefined && payload.perProcess === undefined) throw badRequest('enabled or perProcess is required')
        if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') throw badRequest('enabled must be a boolean')
        if (payload.perProcess !== undefined && !isPlainObject(payload.perProcess)) throw badRequest('perProcess must be an object')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const current = readUiSettings(sleepStateRoot)
        const beforeEnabled = current.processModel?.enabled === true
        const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : beforeEnabled
        // v2.2 §4.6: perProcess only accepts registry modelCall:true ids with
        // boolean values; non-boolean/unknown entries are dropped.
        const knownPerProcess = ['narrative', 'metacognition']
        const currentPer = isPlainObject(current.processModel?.perProcess) ? current.processModel.perProcess : {}
        let nextPerProcess = null
        if (payload.perProcess !== undefined || isPlainObject(current.processModel?.perProcess)) {
          nextPerProcess = {}
          for (const name of knownPerProcess) {
            const value = payload.perProcess !== undefined && Object.hasOwn(payload.perProcess, name)
              ? payload.perProcess[name]
              : currentPer[name]
            nextPerProcess[name] = value === true
          }
        }
        const beforeRes = resolveBackgroundModel({ settings: current, env: process.env, config: backgroundMainConfig, root: sleepStateRoot })
        const pair = processModelPair(beforeRes)
        if (nextEnabled === true && !pair) {
          return json(res, 409, {
            ok: false, code: 'PROCESS_MODEL_MODEL_REQUIRED', noticeRequired: false, noticeSeen: false,
            error: 'background model is off, invalid or unresolved; cannot enable the process model',
          })
        }
        const fp = pair ? processModelFingerprint(pair.provider, pair.model) : null
        const storedSeenAt = Number(current.processModel?.noticeSeenAt) > 0 ? Number(current.processModel.noticeSeenAt) : null
        const storedFp = typeof current.processModel?.noticeFingerprint === 'string' ? current.processModel.noticeFingerprint : null
        const alreadyDisclosed = storedSeenAt !== null && storedFp !== null && fp !== null && storedFp === fp
        const acknowledged = payload.acknowledgeNotice === true
        // v2.2 audit-v220 P1: every path that leaves the module effectively
        // ON at the current target — enable, perProcess-only update, or a
        // target change followed by off→on — needs a matching disclosure.
        // Without an explicit ack the request is refused and nothing is
        // written (so a stale/legacy fingerprint can never be re-bound).
        if (nextEnabled === true && !alreadyDisclosed && !acknowledged) {
          return json(res, 409, {
            ok: false, code: 'PROCESS_MODEL_NOTICE_REQUIRED', noticeRequired: true, noticeSeen: false,
            fingerprint: fp, provider: pair.provider, model: pair.model, target: `${pair.provider}/${pair.model}`,
            error: 'process model notice has not been acknowledged for the current provider/model',
          })
        }
        const before = beforeEnabled
        // v2.2 audit-v220 P1: only an explicit acknowledgement may write or
        // advance the disclosure (seenAt + fingerprint). Non-ack requests keep
        // the stored values byte-for-byte; a legacy v1 fingerprint is never
        // upgraded silently, it must be re-acknowledged for the v2 notice.
        const seenAt = acknowledged && fp !== null ? Date.now() : storedSeenAt
        const nextFp = acknowledged && fp !== null ? fp : storedFp
        writeUiSettings(sleepStateRoot, {
          processModel: {
            enabled: nextEnabled,
            ...(seenAt !== null ? { noticeSeenAt: seenAt } : {}),
            ...(nextFp !== null ? { noticeFingerprint: nextFp } : {}),
            ...(nextPerProcess !== null ? { perProcess: nextPerProcess } : {}),
          },
        })
        try {
          // One notice row per acknowledged target (a provider/model change
          // re-arms the disclosure and audits a fresh issue).
          if (payload.acknowledgeNotice === true && fp !== null && (storedSeenAt === null || storedFp !== fp)) {
            store.recordAudit(ctx.subjectId, 'process_model_notice_issued', {
              version: PROCESS_MODEL_NOTICE_VERSION, provider: pair.provider, model: pair.model, fingerprint: fp,
            })
          }
          if (before !== nextEnabled) {
            store.recordAudit(ctx.subjectId, 'process_model_switch_changed', { from: before, to: nextEnabled })
          }
        } catch { /* audit is best effort */ }
        const after = processModelTarget({
          root: sleepStateRoot, env: process.env, settings: readUiSettings(sleepStateRoot), config: backgroundMainConfig,
        })
        const noticeSeen = after.noticeSeen === true && after.expectedFingerprint !== null
          && after.noticeFingerprint === after.expectedFingerprint
        return json(res, 200, {
          ok: true,
          processModel: {
            enabled: after.enabled,
            perProcess: after.perProcess,
            noticeSeen,
            noticeSeenAt: after.noticeSeenAt,
            fingerprint: after.noticeFingerprint ?? fp,
            provider: after.provider,
            model: after.model,
            resolved: after.provider && after.model ? { provider: after.provider, model: after.model } : null,
            skipped: after.skipped,
            source: after.source,
          },
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/processes/model-probe') {
        // v2.1.1 §5.3 (FR-63 B): owner-explicit data-free probe. Fixed constant
        // prompt, no user data, output discarded; gate chain + budget + one
        // `background_model_call` audit row. Wrapped in the UI writer lease.
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const now = Number.isFinite(Number(payload.now)) ? Number(payload.now) : Date.now()
        const result = await withUiLease('ui.processes.model-probe', async (lease) => runProcessModelProbe({
          store, root: sleepStateRoot, env: process.env, subjectId,
          settings: readUiSettings(sleepStateRoot),
          config: backgroundMainConfig,
          model,
          // Always run the EgressGate: fall back to a fresh gate when the host
          // did not inject one (the gate is pure and fail-closed by itself).
          egressCoverage: egressCoverage ?? new EgressCoverageGate(),
          budget: new ModelBudget({ root: sleepStateRoot ?? undefined, env: process.env }),
          lease, now, runKey: nonEmptyString(payload.runKey) ?? null,
        }))
        return json(res, 200, { ok: result?.ok !== false, ...(result ?? {}) })
      }
      if (req.method === 'POST' && url.pathname === '/api/settings/background-model') {
        // FR-56 §4.1: background process model selection (follow-main / dsh /
        // off; default follow-main). Invalid input is rejected with
        // BACKGROUND_MODEL_INVALID (fail closed, never guessed); a real change
        // writes one `background_model_changed` audit row with field values
        // only (no message text, no secret). In v2.0.0 this changes no
        // existing background call — the only consumer is FR-63 (v2.1).
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        const ctx = writeContext(req, payload, 'ui.settings.background-model')
        if (!sleepStateRoot) throw badRequest('settings need a file-backed store')
        const current = readUiSettings(sleepStateRoot)
        const stored = normalizeBackgroundModelConfig(current.backgroundModel)
        const beforeRes = resolveBackgroundModel({ settings: current, env: process.env, config: backgroundMainConfig, root: sleepStateRoot })
        const beforeNoticeSeen = Number(current.backgroundModel?.noticeSeenAt) > 0
        if (payload.mode === undefined) {
          if (payload.acknowledgeNotice !== true) throw badRequest('mode is required')
          // Acknowledge-only: keep the stored selection and record the read time.
          const next = writeUiSettings(sleepStateRoot, {
            backgroundModel: { ...stored, noticeSeenAt: Date.now() },
          })
          if (!beforeNoticeSeen) {
            try {
              store.recordAudit(ctx.subjectId, 'background_model_changed', {
                from: beforeRes.current, to: beforeRes.current,
                provider: beforeRes.provider, model: beforeRes.model, noticeSeen: true,
              })
            } catch { /* audit is best effort */ }
          }
          return json(res, 200, {
            ok: true,
            backgroundModel: publicBackgroundModel(resolveBackgroundModel({
              settings: next, env: process.env, config: backgroundMainConfig, root: sleepStateRoot,
            })),
          })
        }
        const checked = validateBackgroundModelSelection({
          mode: payload.mode, provider: payload.provider, model: payload.model,
        })
        if (!checked.ok) {
          try {
            store.recordAudit(ctx.subjectId, 'background_model_invalid', { code: checked.code })
          } catch { /* audit is best effort */ }
          return json(res, 400, {
            ok: false, code: checked.code,
            error: 'invalid background model selection',
            hint: translate(locale, 'ui.926', { code: checked.code }),
          })
        }
        const noticeSeenAt = Number(stored.noticeSeenAt) > 0 ? Number(stored.noticeSeenAt) : Date.now()
        const section = {
          mode: checked.mode,
          ...(checked.mode === 'dsh' ? { provider: checked.provider, model: checked.model } : {}),
          noticeSeenAt,
        }
        const next = writeUiSettings(sleepStateRoot, { backgroundModel: section })
        const afterRes = resolveBackgroundModel({ settings: next, env: process.env, config: backgroundMainConfig, root: sleepStateRoot })
        if (beforeRes.current !== afterRes.current || !beforeNoticeSeen) {
          try {
            store.recordAudit(ctx.subjectId, 'background_model_changed', {
              from: beforeRes.current, to: afterRes.current,
              provider: afterRes.provider, model: afterRes.model, noticeSeen: true,
            })
          } catch { /* audit is best effort */ }
        }
        return json(res, 200, { ok: true, backgroundModel: publicBackgroundModel(afterRes) })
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
            hint: translate(locale, 'ui.861'),
          })
        }
        const embedConfig = resolveEmbedConfig(process.env, {})
        const jobId = `embed-rebuild:${randomUUID()}`
        rebuildJobs.set(jobId, { jobId, status: 'running', startedAt: Date.now(), embedded: 0, failed: 0, error: null })
        withUiLease('ui.embeddings.rebuild', async () => {
          if (!embedConfig.enabled) throw Object.assign(new Error(translate(locale, 'ui.862')), { code: 'EMBED_DISABLED' })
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
        const page = store.listCandidatesPage(readSubjectParam(url), {
          status: rawStatus || null, limit, offset, sort,
        })
        // v2.18: tier + reason for the candidate card (read-only; same classifier
        // the auto-review tick uses).
        page.items = (page.items || []).map((item) => {
          const verdict = classifyCandidate(item, { store })
          return { ...item, auto_tier: verdict.tier, auto_reason: verdict.reason }
        })
        return json(res, 200, page)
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
        // FR-46: `group` only narrows the list (display filter). It is never
        // passed to recall; an unknown group simply returns no entries.
        const group = (url.searchParams.get('group') ?? '').trim()
        const page = listEntries(store, subjectId, {
          q: q || undefined,
          kind: url.searchParams.get('kind') || null,
          tier: url.searchParams.get('tier') || null,
          group: group || undefined,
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
        // FR-46: group name badges for the list (display only).
        let entryGroups = new Map()
        try {
          entryGroups = store.listEntryGroups?.(subjectId, page.items.map((row) => row.id)) ?? new Map()
        } catch { entryGroups = new Map() }
        return json(res, 200, {
          ok: true, subject: subjectId, total: page.total, limit, offset, group: group || null,
          items: page.items.map((row) => ({
            ...publicEntry(row),
            guard_policy: guardByTarget.get(String(row.id)) ?? null,
            groups: entryGroups.get(String(row.id)) ?? [],
          })),
        })
      }
      /* ---- FR-46 / C-20: management groups — list filter, export scope and
         delete unit only. Never a recall gate; no `active` field. ---- */
      if (req.method === 'GET' && url.pathname === '/api/groups') {
        const subjectId = readSubjectParam(url)
        let items = []
        try {
          items = store.listGroups(subjectId).map((group) => {
            // Audit v1.0.1 P2-4: the member preview is a display-only read of
            // LIVE members of THIS subject. Tombstoned owners and legacy
            // cross-subject membership rows are neither listed nor previewed
            // (their content/tombstone state must not leak through this list).
            const members = (store.listGroupMembers?.(group.id, subjectId) ?? [])
              .filter((member) => member.live === true)
              .map((member) => {
                let preview = null
                try {
                  if (member.owner_kind === 'memory_entry') {
                    const row = store.getMemoryEntry?.(member.owner_id)
                    if (row && row.subject_id === subjectId && row.status !== 'tombstoned') {
                      preview = String(row.content ?? '').slice(0, 80)
                    }
                  } else if (member.owner_kind === 'episode') {
                    const row = store.getEpisode?.(member.owner_id)
                    if (row && row.subject_id === subjectId && Number(row.deleted) !== 1) {
                      preview = String(row.content ?? '').slice(0, 80)
                    }
                  } else if (member.owner_kind === 'entity') {
                    const row = store.db.prepare('SELECT canonical_name FROM entities WHERE id = ? AND subject_id = ?')
                      .get(member.owner_id, subjectId)
                    preview = String(row?.canonical_name ?? '')
                  }
                } catch { preview = null }
                return { owner_kind: member.owner_kind, owner_id: member.owner_id, live: true, preview }
              })
            return {
              id: group.id, name: group.name, sort_order: group.sort_order, created_at: group.created_at,
              member_count: members.length,
              members,
            }
          })
        } catch { items = [] }
        return json(res, 200, { ok: true, subject: subjectId, items })
      }
      if (req.method === 'POST' && url.pathname === '/api/groups') {
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.group.create')
        const name = String(payload.name ?? '').trim()
        if (!name || name.length > 40) throw badRequest('name must be 1..40 chars')
        const result = await runWrite(ctx, {
          targetId: name,
          snapshot: () => null,
          mutate: () => store.createGroup({ subjectId: ctx.subjectId, name, sortOrder: payload.sortOrder }),
        })
        const group = result.result?.group ?? null
        return writeSuccess(res, result, {
          created: result.result?.created === true,
          group: group ? { id: group.id, name: group.name, sort_order: group.sort_order, created_at: group.created_at } : null,
        })
      }
      {
        const groupItemsMatch = /^\/api\/groups\/([^/]+)\/items$/.exec(url.pathname)
        if (groupItemsMatch && (req.method === 'POST' || req.method === 'DELETE')) {
          const payload = await body(req)
          if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
          const groupId = decodeURIComponent(groupItemsMatch[1])
          const ctx = writeContext(req, payload, req.method === 'POST' ? 'ui.group.item.add' : 'ui.group.item.remove')
          const ownerKind = nonEmptyString(payload.ownerKind) ?? nonEmptyString(payload.owner_kind) ?? 'memory_entry'
          const ownerId = nonEmptyString(payload.ownerId) ?? nonEmptyString(payload.owner_id)
          if (!ownerId) throw badRequest('ownerId is required')
          if (!['memory_entry', 'episode', 'entity'].includes(ownerKind)) throw badRequest('unsupported ownerKind')
          const group = store.getGroup?.(groupId, ctx.subjectId) ?? null
          if (!group) {
            return json(res, 404, { ok: false, code: 'GROUP_NOT_FOUND', error: `group not found: ${groupId}` })
          }
          // Audit v1.0.1 P2-4: adding a member requires a live owner of this
          // subject. Missing / cross-subject / tombstoned owners are refused
          // before the write gate (defense in depth: store re-checks too).
          if (req.method === 'POST'
            && !(typeof store.isGroupOwnerLive === 'function' && store.isGroupOwnerLive(ownerKind, ownerId, ctx.subjectId))) {
            return json(res, 404, {
              ok: false, code: 'GROUP_OWNER_NOT_FOUND',
              error: `group member not found, not live or not in this subject: ${ownerKind}:${ownerId}`,
            })
          }
          const existed = (store.listGroupMembers?.(groupId, ctx.subjectId, { ownerKind }) ?? [])
            .some((member) => member.owner_id === ownerId)
          const result = await runWrite(ctx, {
            targetId: groupId,
            snapshot: () => store.listGroupMembers?.(groupId, ctx.subjectId) ?? [],
            mutate: () => (req.method === 'POST'
              ? store.addItemToGroup({ subjectId: ctx.subjectId, groupId, ownerKind, ownerId, now: Date.now() })
              : store.removeItemFromGroup({ subjectId: ctx.subjectId, groupId, ownerKind, ownerId })),
          })
          return writeSuccess(res, result, {
            group: { id: group.id, name: group.name }, ownerKind, ownerId,
            changed: req.method === 'POST' ? !existed : result.result === true,
          })
        }
        const groupDeleteMatch = req.method === 'DELETE' ? /^\/api\/groups\/([^/]+)$/.exec(url.pathname) : null
        if (groupDeleteMatch) {
          const payload = await body(req)
          if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
          const groupId = decodeURIComponent(groupDeleteMatch[1])
          const ctx = processDeleteContext(payload)
          try {
            const result = await withUiLease('ui.group.delete', async (lease) => store.deleteGroup(groupId, {
              subjectId: ctx.subjectId, actor: 'owner',
              authorization: ctx.authorization, ledger: ctx.ledger, lease, now: Date.now(),
            }))
            if (!result.ok) {
              return json(res, 404, { ok: false, code: 'GROUP_NOT_FOUND', error: 'group not found', hint: translate(locale, 'ui.863') })
            }
            return json(res, 200, { ok: true, ...result })
          } catch (error) {
            if (error?.code === 'GROUP_DELETE_LEDGER_REQUIRED') {
              return json(res, 409, { ok: false, code: error.code, error: error.message, hint: translate(locale, 'ui.864') })
            }
            return processPrivacyFailure(res, error)
          }
        }
      }
      {
        const entryMatch = req.method === 'GET' ? /^\/api\/memory-entries\/([^/]+)$/.exec(url.pathname) : null
        if (entryMatch) {
          const id = decodeURIComponent(entryMatch[1])
          const row = store.getMemoryEntry(id)
          if (!row || row.status === 'tombstoned') {
            return json(res, 404, {
              ok: false, code: 'MEMORY_ENTRY_NOT_FOUND', error: `memory entry not found: ${id}`,
              hint: translate(locale, 'ui.865'),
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
        // FR-46: `group` scopes the export to one group's members (and writes
        // the group id/name in the package); no group = the whole subject.
        // Audit v1.0.1 P2-5: the export subject follows `?subject=` like every
        // other read endpoint instead of being pinned to 'default'.
        const subjectId = readSubjectParam(url)
        const group = (url.searchParams.get('group') ?? '').trim()
        let exported
        try {
          exported = store.exportSubject(subjectId, group ? { group } : {})
        } catch (error) {
          if (error?.code === 'GROUP_NOT_FOUND') {
            return json(res, 404, {
              ok: false, code: 'GROUP_NOT_FOUND', error: `group not found: ${group}`,
              hint: translate(locale, 'ui.866'),
            })
          }
          throw error
        }
        try {
          store.recordAudit(subjectId, 'inferences_exported', {
            at: Date.now(),
            ...(exported.group ? { group: exported.group } : {}),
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
        // FR-46: optional group scope for the package (and its manifest).
        const group = nonEmptyString(payload.group) ?? nonEmptyString(payload.groupId) ?? null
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
              hint: translate(locale, 'ui.867'),
            })
          }
        }
        // Read-only for the DB (exportSubject); the package + audit are written
        // under the held writer lease so two exports cannot collide on files.
        let result
        try {
          result = await withUiLease('ui.export.package', async () => {
          const exported = store.exportSubject(ctx.subjectId, { includePrivate, ...(group ? { group } : {}) })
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
                ...(exported.group ? { group: exported.group } : {}),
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
            group: exported.group ?? null,
            generatedAt,
          }
          })
        } catch (error) {
          if (error?.code === 'GROUP_NOT_FOUND') {
            return json(res, 404, {
              ok: false, code: 'GROUP_NOT_FOUND', error: `group not found: ${group}`,
              hint: translate(locale, 'ui.868'),
            })
          }
          throw error
        }
        return json(res, 200, result)
      }
      if (req.method === 'GET' && url.pathname === '/api/audit/export') return json(res, 200, store.exportAudit('default'))
      if (req.method === 'GET' && url.pathname === '/api/habit-shadows') {
        // FR-38 (v0.9 batch 5): read-only shadow-habit list for the settings
        // page, labelled "仅记录". FR-60: label uses the safe projection; a
        // non-active row (insufficient / guarded) gets a placeholder instead
        // of cue/action. The raw row id and result sidecar are never returned.
        let rows = []
        try { rows = store.listHabitPatterns('default') } catch { rows = [] }
        const items = rows.map((row) => {
          const safe = habitRowSummary(row)
          const hidden = safe.evidenceState !== 'active'
          return {
            label: hidden
              ? translate(locale, safe.evidenceState === 'guarded' ? 'ui.905' : 'ui.904')
              : `${String(safe.cue ?? '')} → ${String(safe.action ?? '')}`,
            strength: safe.strength,
            useCount: safe.useCount,
            successCount: safe.successCount,
            failureCount: safe.failureCount,
            correctedCount: safe.correctedCount,
            evidenceState: safe.evidenceState,
            evidenceCount: safe.evidenceCount,
            lastOutcome: safe.lastOutcome,
            lastOutcomeAt: safe.lastOutcomeAt,
            lastUsedAt: safe.lastUsedAt,
          }
        })
        return json(res, 200, {
          ok: true, label: translate(locale, 'ui.869'), readonly: true, total: items.length, items,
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
      if (req.method === 'POST' && url.pathname === '/api/relationships') {
        // v2.10.0 关系长出来：owner 新建一个关系对象（target）。建好之后，
        // relationship 过程会在新 episode 提到这个名字时记 evidence。
        const payload = await body(req)
        const ctx = writeContext(req, payload, 'ui.relationship.create')
        const target = typeof payload.target === 'string' ? payload.target.trim().replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').slice(0, 40) : ''
        if (!target) throw badRequest('target is required')
        const result = await runWrite(ctx, {
          targetId: `relationship:${target}`,
          snapshot: () => null,
          mutate: () => {
            const existing = (store.listRelationships?.(ctx.subjectId) ?? []).find((row) => String(row.target) === target)
            if (existing) return { action: 'existing', id: existing.id, target }
            const created = upsertRelationship({
              store, subjectId: ctx.subjectId, target,
              evaluation: { action: 'created', proposedSummary: initialRelationshipSummary(target) },
              source: 'owner',
            })
            if (!created.written) throw badRequest(created.reason || 'relationship_create_failed')
            try { store.recordAudit(ctx.subjectId, 'relationship_created', { id: created.id, target }) } catch {}
            return created
          },
        })
        let items = []
        try { items = listRelationshipCards(store, ctx.subjectId) } catch { items = [] }
        const message = translate(resolveUiLocale({ root: sleepStateRoot, acceptLanguage: headerValue(req, 'accept-language') }), 'ui.1000')
        return writeSuccess(res, result, { ok: true, items, message })
      }
      if (req.method === 'GET' && url.pathname === '/api/self-state') {
        // FR-34/FR-39: the three live layers ("此刻与近来的我"), sanitized:
        // layer, version, first-person text, source label and source count;
        // never a bare row id. `?layer=` narrows to one layer.
        const subjectId = readSubjectParam(url)
        const requested = url.searchParams.get('layer')
        const layerNames = ['slow', 'mid', 'fast']
        const labels = { slow: translate(locale, 'ui.870'), mid: translate(locale, 'ui.871'), fast: translate(locale, 'ui.872') }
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
        const rawPerProcess = payload.perProcess
        if (rawPerProcess !== undefined && !isPlainObject(rawPerProcess)) throw badRequest('perProcess must be an object')
        // perProcess: only the five known names with boolean values; unknown
        // names are ignored and non-booleans dropped. Never writes `processes`.
        const perPatch = {}
        if (isPlainObject(rawPerProcess)) {
          for (const name of PROCESS_NAMES) {
            if (typeof rawPerProcess[name] === 'boolean') perPatch[name] = rawPerProcess[name]
          }
        }
        if (typeof wantsProcesses !== 'boolean' && typeof wantsHeartbeat !== 'boolean'
          && typeof wantsWriteback !== 'boolean' && Object.keys(perPatch).length === 0) {
          throw badRequest('nothing to change: provide processes, heartbeat, usedWriteback or perProcess')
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
              hint: translate(locale, 'ui.873'),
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
        if (isPlainObject(rawPerProcess)) patch.perProcess = perPatch
        const before = readProcessSwitches({ root: sleepStateRoot, env: process.env })
        const next = writeProcessSwitches(sleepStateRoot, patch, { actor: 'owner' })
        const resolved = readProcessSwitches({ root: sleepStateRoot, env: process.env })
        // v2.1: process_switch_changed only when a value actually changed;
        // perProcess writes one row per changed process. Boolean/name only.
        try {
          for (const field of ['processes', 'heartbeat', 'usedWriteback']) {
            if (before[field] !== resolved[field]) {
              store.recordAudit(ctx.subjectId, 'process_switch_changed', { field, from: before[field], to: resolved[field] })
            }
          }
          for (const name of Object.keys(perPatch)) {
            const from = Object.hasOwn(before.perProcess ?? {}, name) ? before.perProcess[name] : null
            const to = Object.hasOwn(resolved.perProcess ?? {}, name) ? resolved.perProcess[name] : null
            if (from !== to) {
              store.recordAudit(ctx.subjectId, 'process_switch_changed', { field: 'perProcess', process: name, from, to })
            }
          }
        } catch { /* audit is best effort */ }
        let status = null
        try { status = inferenceStatus({ store, root: sleepStateRoot, subjectId: ctx.subjectId, env: process.env }) } catch { status = null }
        const habitEnabled = readHabitSwitch({ root: sleepStateRoot, env: process.env }).enabled
        const enabled = Object.fromEntries(PROCESS_NAMES.map((name) => [
          name,
          processEnabled(name, resolved, name === 'habit' ? habitEnabled : undefined),
        ]))
        return json(res, 200, {
          ok: true,
          processes: resolved.processes === true,
          heartbeat: resolved.heartbeat === true,
          usedWriteback: resolved.usedWriteback === true,
          perProcess: resolved.perProcess ?? {},
          enabled,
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
              hint: translate(locale, 'ui.874'),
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
          // v2.1 §4.3: process conflict tickets never appear in the DSH panel
          // list (it only has a single "resolved" button; the owner resolves
          // them with the four-way choice in the 3210 workspace card).
          decisions: store.listOpenDecisions('default').filter((decision) => decision.provenance !== CONFLICT_PROVENANCE),
          sandbox: store.listSandboxItems('default'),
          habits: store.listHabitPatterns('default').map(habitRowSummary),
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
            error: translate(locale, 'ui.875'),
            code: 'BACKUP_VERIFY_FAILED',
            hint: translate(locale, 'ui.876'),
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
          let reason = translate(locale, 'ui.877')
          let status = 422
          if (/^backup missing:/.test(original)) { reason = translate(locale, 'ui.878'); status = 400 }
          else if (/integrity failed/i.test(original)) reason = translate(locale, 'ui.879')
          else if (/schema version missing/i.test(original)) reason = translate(locale, 'ui.880')
          return json(res, status, {
            ok: false,
            error: translate(locale, 'ui.881') + reason,
            code: 'BACKUP_VERIFY_FAILED',
            hint: translate(locale, 'ui.882'),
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
            hint: translate(locale, 'ui.883'),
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
            hint: translate(locale, 'ui.884'),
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
              hint: translate(locale, 'ui.885'),
              details: { db: dbTarget, subjectId: authSubjectId },
            })
          }
        }
        if (!liveLifecycle && !replayWithoutLiveDb) {
          return json(res, 409, {
            ok: false,
            error: `no lifecycle row for subject ${authSubjectId}; C-08 delete requires the live lifecycle epoch`,
            code: 'DELETE_LIFECYCLE_MISSING',
            hint: translate(locale, 'ui.886'),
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
              hint: translate(locale, 'ui.887'),
              details: { db: dbTarget, subjectId: authSubjectId },
            })
          }
          if (authEpoch !== liveEpoch) {
            return json(res, 403, {
              ok: false,
              error: 'C-08 delete authorization is missing, expired, revoked or out of scope; deletion refused',
              code: 'DELETE_AUTHORIZATION_EPOCH_MISMATCH',
              hint: deleteAuthorizationHint('DELETE_AUTHORIZATION_EPOCH_MISMATCH', locale),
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
            hint: deleteAuthorizationHint(failureCode, locale),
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
              ? deleteAuthorizationHint(error.code, locale)
              : (error.code === 'LEDGER_UNREADABLE' || error.code === 'TOMBSTONE_FAILED'
                ? translate(locale, 'ui.888')
                : translate(locale, 'ui.889'))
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
            translate(locale, 'ui.890'))
        }
        if (!targetPath) {
          throw uiError(400, 'INVALID_REQUEST', 'target is required (new database path; must not exist)', { field: 'target' },
            translate(locale, 'ui.891'))
        }
        if (!authorizationRef) {
          throw uiError(400, 'INVALID_REQUEST', 'authorizationRef is required (C-08 owner authorization)', { field: 'authorizationRef' },
            translate(locale, AUTHORIZATION_HINT_KEYS.restore))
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
            hint: translate(locale, 'ui.892'),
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
            hint: translate(locale, 'ui.893'),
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
            hint: translate(locale, 'ui.894'),
            details: { subjectId: restoreSubject },
          })
        }
        if (!liveLifecycle) {
          return json(res, 409, {
            ok: false,
            error: `no live lifecycle for subject ${restoreSubject}; restore requires the live lifecycle epoch`,
            code: 'RESTORE_LIVE_LIFECYCLE_MISSING',
            hint: translate(locale, 'ui.895'),
            details: { subjectId: restoreSubject },
          })
        }
        const liveEpoch = Number(liveLifecycle.epoch)
        if (!Number.isSafeInteger(liveEpoch) || liveEpoch < 0) {
          return json(res, 409, {
            ok: false,
            error: `live lifecycle epoch is invalid: ${liveLifecycle.epoch}`,
            code: 'RESTORE_LIVE_LIFECYCLE_INVALID',
            hint: translate(locale, 'ui.896'),
            details: { subjectId: restoreSubject },
          })
        }
        if (liveLifecycle.state === 'deleted') {
          return json(res, 409, {
            ok: false,
            error: 'the live subject lifecycle is deleted; a deleted subject cannot be restored',
            code: 'RESTORE_LIVE_SUBJECT_DELETED',
            hint: translate(locale, 'ui.897'),
            details: { subjectId: restoreSubject, liveState: liveLifecycle.state },
          })
        }
        if (callerEpoch !== liveEpoch) {
          return json(res, 403, {
            ok: false,
            error: 'caller epoch must equal the live lifecycle epoch; restore refused',
            code: 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH',
            hint: restoreAuthorizationHint('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', locale),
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
            hint: translate(locale, 'ui.823'),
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
                translate(locale, 'ui.895'))
            }
            const currentLiveEpoch = Number(currentLive.epoch)
            if (!Number.isSafeInteger(currentLiveEpoch) || currentLiveEpoch < 0) {
              throw uiError(409, 'RESTORE_LIVE_LIFECYCLE_INVALID',
                `live lifecycle epoch is invalid: ${currentLive.epoch}`,
                { subjectId: restoreSubject },
                translate(locale, 'ui.896'))
            }
            if (currentLive.state === 'deleted') {
              throw uiError(409, 'RESTORE_LIVE_SUBJECT_DELETED',
                'the live subject lifecycle is deleted; a deleted subject cannot be restored',
                { subjectId: restoreSubject, liveState: currentLive.state },
                translate(locale, 'ui.897'))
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
                restoreAuthorizationHint('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', locale))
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
                    translate(locale, 'ui.899'))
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
              hint: restoreAuthorizationHint(error.code, locale),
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
      if (req.method === 'GET' && url.pathname === '/api/self-relations') {
        // v2.47.0：「我的关系（以我为中心）」派生视图（只读）。
        const subjectId = readSubjectParam(url)
        let view = null
        try {
          // v2.69.1：关系档位用展示档位（owner → 专属联结）；传 relationDisplay 设置。
          const relDisplay = resolveRelationDisplaySettings(readUiSettings(sleepStateRoot)?.relationDisplay ?? null, process.env)
          view = buildSelfRelations(store, { subjectId, now: Date.now(), settings: relDisplay })
        } catch { view = null }
        if (!view) view = { self: { name: '', selfName: '', tone: '' }, people: [], preferences: [], relationshipSummaries: [], recentEvents: [], things: [], counts: { people: 0, preferences: 0, relationshipSummaries: 0, events: 0, things: 0 } }
        return json(res, 200, { ok: true, subject: subjectId, ...view })
      }
      /* ---- v2.58.0 会话级记忆档位（long/work/all）---- */
      if (req.method === 'GET' && url.pathname === '/api/session-memory-modes') {
        const subjectId = readSubjectParam(url)
        // v2.60.0: a single session can ask for its own mode (the DSH composer
        // control); without the row (or a bad one) it answers the default all.
        const wantedSession = nonEmptyString(url.searchParams.get('sessionId'))
        if (wantedSession) {
          let mode = 'all'
          try { mode = store.getSessionMemoryMode(wantedSession, subjectId) } catch { mode = 'all' }
          return json(res, 200, { ok: true, subject: subjectId, sessionId: wantedSession, mode, defaultMode: 'all' })
        }
        let modes = []
        try { modes = store.listSessionMemoryModes(subjectId, { limit: 50 }) } catch { modes = [] }
        return json(res, 200, { ok: true, subject: subjectId, modes, defaultMode: 'all' })
      }
      if (req.method === 'POST' && url.pathname === '/api/session-memory-modes') {
        const payload = await body(req)
        if (!isPlainObject(payload)) throw badRequest('request body must be a JSON object')
        writeContext(req, payload, 'ui.session_memory_modes')
        const subjectId = nonEmptyString(payload.subjectId) ?? DEFAULT_SUBJECT
        const sessionId = nonEmptyString(payload.sessionId)
        if (!sessionId) throw badRequest('sessionId is required')
        const mode = parseSessionMemoryMode(payload.mode)
        if (!mode) throw badRequest('mode must be long|work|all')
        let saved = null
        try {
          saved = store.setSessionMemoryMode({ subjectId, sessionId, mode, source: 'manual', now: Date.now() })
        } catch (error) {
          return json(res, 400, { ok: false, code: String(error?.code ?? 'session_memory_mode_error'), error: String(error?.message ?? error).slice(0, 200) })
        }
        try {
          store.recordAudit(subjectId, 'session_memory_mode_set', { sessionId, from: saved.previous, to: mode, via: 'ui' })
        } catch { /* audit is best effort */ }
        return json(res, 200, { ok: true, sessionId, mode, previous: saved.previous })
      }
      if (req.method === 'GET' && url.pathname === '/api/mood') {
        // v2.49.0：「此刻的她」状态面板用的只读心情视图（token 门同全局；无原文、无 evidence）。
        const subjectId = readSubjectParam(url)
        let view = null
        try { view = moodPanelView(store.db, { subjectId, now: Date.now() }) } catch { view = null }
        if (!view) {
          view = {
            effective: { intensity: 0, kind: null, kinds: [], layers: { core: 0, scene: 0 } },
            core: [], scene: [], counts: { core: 0, scene: 0 }, updatedAt: null, thresholds: null,
          }
        }
        return json(res, 200, { ok: true, subject: subjectId, ...view })
      }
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
          people: (() => { try { return store.listPeople(subjectId) || [] } catch { return [] } })(),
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
              hint: translate(locale, 'ui.900'),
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
      sendError(res, error, locale)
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
