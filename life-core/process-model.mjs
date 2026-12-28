/**
 * process-model.mjs — v2.1.1 (FR-63, B minimal deliverable; C-33 partial).
 *
 * The FR-63 gate chain, written in a fixed order (any earlier "no" = 0 calls,
 * 0 egress, 0 audit):
 *
 *   1. `processModel.enabled` (ui-settings; default false; env
 *      LIFE_PROCESS_MODEL_ENABLED=0)
 *   2. `resolveBackgroundModel()`: mode `off` / invalid / unresolved
 *      `follow-main` → `skipped_model_config` (never guessed, never falls back)
 *   3. one-time disclosure: stored `noticeFingerprint` must equal
 *      `sha256(provider|model|'process_model')[:16]` → else `skipped_notice`
 *   4. EgressGate surface `process_model` (`mode:'record'`)
 *   5. budget phase `process_model` (default 2/day) — `tryConsume` BEFORE the
 *      call; over the cap → `skipped_budget`
 *   6. one model call (`maxRetries=0`) with a FIXED constant prompt that
 *      contains no user data, no memory and no process summary; the output is
 *      DISCARDED (never parsed, never stored)
 *   7. `settle(tokens)` and one `background_model_call` audit row inside
 *      `lease.commit('processModel:probe:'+runKey, …)`
 *
 * v2.1 only ships this data-free probe. Every registered process still has
 * `modelCall:false`, so no process has a real model-call path (real process
 * calls are v2.2 and explicitly not verified here). The probe writes no table
 * (`process_runs` included) and returns no output text.
 */
import { createHash } from 'node:crypto'
import { SURFACES } from './egress-coverage.mjs'
import { estimateTokens, localDayKey, tokensFromUsage } from './budget.mjs'
import { resolveBackgroundModel } from './background-model.mjs'
import {
  PROCESS_MODEL_NOTICE_VERSION, processModelFingerprint, resolveProcessModelGate,
} from './life-switches.mjs'

export { PROCESS_MODEL_NOTICE_VERSION }

export const PROCESS_MODEL_SURFACE = SURFACES.PROCESS_MODEL
export const PROCESS_MODEL_BUDGET_PHASE = 'process_model'
export const PROCESS_MODEL_AUDIT_EVENT = 'background_model_call'
export const PROCESS_MODEL_PROBE_VERSION = 'process_model-probe-v1'
/** 设计 v2.2 §4.2/§4.3: version constant of the real process model call. */
export const PROCESS_MODEL_CALL_VERSION = 'process-model-call-v1'

// Fixed constant probe: no memory, no process summary, no owner text.
export const PROCESS_MODEL_PROBE_PROMPT = 'LIFE probe v1: reply with the single token OK'
export const PROCESS_MODEL_PROBE_SYSTEM = 'Liveness probe only. Reply with the single token OK and nothing else.'
export const PROCESS_MODEL_PROBE_MAX_TOKENS = 16

export const PROCESS_MODEL_SKIPPED_CODES = Object.freeze([
  'skipped_disabled', 'skipped_model_config', 'skipped_notice', 'skipped_egress',
  'skipped_lease', 'skipped_no_model', 'skipped_budget', 'skipped_no_summary', 'duplicate',
])

export const PROCESS_MODEL_OUTCOMES = Object.freeze(['ok', 'empty', 'error'])
/** §4.4: outcomes that count toward callsToday and budget consumption. */
export const PROCESS_MODEL_CALL_OUTCOMES = Object.freeze(['ok', 'empty', 'error', 'invalid'])

/**
 * sha256(provider|model|maxTokens|'process-model-call-v1')[:16] — C-33
 * parameter fingerprint (v2.2 §4.6: the version-bearing call constant).
 */
export function processModelParamsFingerprint(provider, model, maxTokens = PROCESS_MODEL_PROBE_MAX_TOKENS) {
  return createHash('sha256')
    .update(`${String(provider ?? '')}|${String(model ?? '')}|${String(maxTokens ?? '')}|${PROCESS_MODEL_CALL_VERSION}`)
    .digest('hex')
    .slice(0, 16)
}

/** The audit/return whitelist: counts, ids and enums only (no prompt/text/secret). */
function auditPayload({ runKey, provider, model, maxTokens, tokens, egressRef, at, outcome }) {
  return {
    runKey,
    provider,
    model,
    paramsFingerprint: processModelParamsFingerprint(provider, model, maxTokens),
    tokens,
    egressRef,
    at,
    egressSurface: PROCESS_MODEL_SURFACE,
    budgetScope: PROCESS_MODEL_BUDGET_PHASE,
    outcome,
  }
}

function skipResult(skipped, extra = {}) {
  return {
    ok: true, ran: false, status: 'skipped', skipped,
    provider: null, model: null, tokens: 0, egressRef: null, runKey: null,
    ...extra,
  }
}

function readAuditRunKeys(store, subjectId) {
  try {
    const rows = store.db.prepare(
      `SELECT payload_json FROM audit_log
       WHERE subject_id = ? AND event = ? ORDER BY created_at ASC, rowid ASC`,
    ).all(subjectId, PROCESS_MODEL_AUDIT_EVENT)
    const keys = []
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json ?? '{}')
        if (typeof payload?.runKey === 'string' && payload.runKey.length > 0) keys.push(payload.runKey)
      } catch { /* malformed audit payload: ignore for dedupe */ }
    }
    return keys
  } catch {
    return []
  }
}

/** Parsed `background_model_call` audit rows (oldest first) for one subject. */
export function readProcessModelAuditRows(store, subjectId = 'default') {
  const out = []
  try {
    const rows = store.db.prepare(
      `SELECT created_at, payload_json FROM audit_log
       WHERE subject_id = ? AND event = ? ORDER BY created_at ASC, rowid ASC`,
    ).all(subjectId, PROCESS_MODEL_AUDIT_EVENT)
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json ?? '{}')
        if (payload && typeof payload === 'object') out.push({ createdAt: row.created_at ?? null, ...payload })
      } catch { /* malformed audit payload: ignore */ }
    }
  } catch { /* partial schema: no rows */ }
  return out
}

/**
 * Local per-process daily gate (§4.4): count today's rows for `kind:'process'`
 * with a counted outcome (ok/empty/error/invalid). `skipped_*` and `duplicate`
 * never count. Returns 0 when `process` is omitted (all processes).
 */
export function processModelCallsToday({ store, subjectId = 'default', process = null, now = Date.now() } = {}) {
  const day = localDayKey(now)
  let count = 0
  for (const payload of readProcessModelAuditRows(store, subjectId)) {
    if (payload.kind !== 'process') continue
    if (process !== null && payload.process !== process) continue
    if (!PROCESS_MODEL_CALL_OUTCOMES.includes(payload.outcome)) continue
    const at = Number(payload.at ?? payload.createdAt)
    if (!Number.isFinite(at) || localDayKey(at) !== day) continue
    count += 1
  }
  return count
}

/** Latest process-model call outcome (kind:'process'), or null. */
export function processModelLastOutcome({ store, subjectId = 'default' } = {}) {
  const rows = readProcessModelAuditRows(store, subjectId).filter((row) => row.kind === 'process')
  const last = rows[rows.length - 1]
  return last && typeof last.outcome === 'string' ? last.outcome : null
}

/** Next `probe:<subject>:<localDay>:<seq>` key (max existing seq for the day + 1). */
export function nextProcessModelProbeRunKey({ store, subjectId = 'default', now = Date.now() } = {}) {
  const prefix = `probe:${subjectId}:${localDayKey(now)}:`
  let max = 0
  for (const key of readAuditRunKeys(store, subjectId)) {
    if (!key.startsWith(prefix)) continue
    const seq = Number(key.slice(prefix.length))
    if (Number.isInteger(seq) && seq > max) max = seq
  }
  return `${prefix}${max + 1}`
}

/** Discovery/settings helper: target provider/model for the current selection. */
export function processModelPair(resolution) {
  if (!resolution || resolution.invalid === true) return null
  if (resolution.mode === 'dsh' && typeof resolution.provider === 'string'
    && typeof resolution.model === 'string' && resolution.provider && resolution.model) {
    return { provider: resolution.provider, model: resolution.model }
  }
  if (resolution.mode === 'follow-main' && resolution.resolved
    && typeof resolution.resolved.provider === 'string' && typeof resolution.resolved.model === 'string'
    && resolution.resolved.provider && resolution.resolved.model) {
    return { provider: resolution.resolved.provider, model: resolution.resolved.model }
  }
  return null
}

export function processModelTarget({ root = null, env = process.env, settings = null, config = {} } = {}) {
  const resolution = resolveBackgroundModel({ root, settings, env, config })
  const gate = resolveProcessModelGate({ root, env, settings, model: resolution })
  return {
    resolution,
    enabled: gate.enabled === true,
    noticeSeen: gate.noticeSeen === true,
    noticeSeenAt: gate.noticeSeenAt ?? null,
    noticeFingerprint: gate.noticeFingerprint ?? null,
    provider: gate.provider ?? null,
    model: gate.model ?? null,
    expectedFingerprint: gate.expectedFingerprint ?? null,
    perProcess: {
      narrative: gate.perProcess?.narrative === true,
      metacognition: gate.perProcess?.metacognition === true,
    },
    skipped: gate.skipped ?? null,
    source: gate.source ?? 'default',
    corrupt: gate.corrupt === true,
  }
}

/**
 * Run one owner-explicit data-free probe. Returns `{ok, ran, status, skipped?,
 * outcome?, provider, model, tokens, egressRef, runKey, auditId?}` and never
 * throws for a gate "no" or a model failure.
 *
 * `model` is the model port (`{complete(prompt, system, surface), lastUsage}`)
 * already bound to the resolved provider/model. Without a model port the probe
 * fails closed as `skipped_no_model` before touching the budget (no call, no
 * charge, no audit); an unreachable/keyless provider (a port whose `complete`
 * throws) is audited as `outcome:'error'`.
 */
export async function runProcessModelProbe({
  store, root = null, env = process.env, settings = null, config = {},
  subjectId = 'default', model = null, egressCoverage = null, budget = null, lease = null,
  now = Date.now(), runKey = null,
  maxTokens = PROCESS_MODEL_PROBE_MAX_TOKENS,
} = {}) {
  if (!store || !store.db) throw new TypeError('runProcessModelProbe requires a LifeStore')
  const ts = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now()

  // 1-3. switch → background model config → disclosure fingerprint.
  const resolution = resolveBackgroundModel({ root, settings, env, config })
  const gate = resolveProcessModelGate({ root, env, settings, model: resolution })
  if (gate.skipped) {
    return skipResult(gate.skipped, {
      reason: gate.skipped === 'skipped_model_config' ? 'model_unresolved_or_off' : gate.skipped,
      provider: gate.provider ?? null,
      model: gate.model ?? null,
    })
  }
  const provider = gate.provider
  const modelId = gate.model
  if (typeof provider !== 'string' || provider.length === 0 || typeof modelId !== 'string' || modelId.length === 0) {
    return skipResult('skipped_model_config', { reason: 'model_unresolved_or_off' })
  }

  // run_key: owner-supplied key must be unique within the probe audit rows.
  const key = typeof runKey === 'string' && runKey.trim() !== ''
    ? runKey.trim()
    : nextProcessModelProbeRunKey({ store, subjectId, now: ts })
  if (readAuditRunKeys(store, subjectId).includes(key)) {
    return skipResult('duplicate', { reason: 'run_key_exists', provider, model: modelId, runKey: key })
  }

  // 4. EgressGate — surface process_model, normal fixed-constant unit.
  if (!egressCoverage || typeof egressCoverage.decide !== 'function') {
    return skipResult('skipped_egress', { reason: 'egress_gate_missing', provider, model: modelId, runKey: key })
  }
  let decision = null
  try {
    decision = egressCoverage.decide({
      surface: PROCESS_MODEL_SURFACE,
      mode: 'record',
      units: [{
        id: 'process_model_probe', text: PROCESS_MODEL_PROBE_PROMPT,
        originType: 'system', trustLevel: 'system', sensitivity: 'normal', sourceKind: 'system',
      }],
    })
  } catch (error) {
    return skipResult('skipped_egress', {
      reason: 'egress_gate_error', provider, model: modelId, runKey: key,
      detail: String(error?.message ?? error).slice(0, 200),
    })
  }
  if (!decision || decision.allowed !== true) {
    return skipResult('skipped_egress', {
      reason: decision?.reason ?? 'egress_denied', provider, model: modelId, runKey: key,
    })
  }
  const egressRef = decision.receipt?.receiptId ?? null
  const outboundPrompt = Array.isArray(decision.outbound) && typeof decision.outbound[0] === 'string'
    ? decision.outbound[0] : PROCESS_MODEL_PROBE_PROMPT

  // Fail closed without a lease or a model port BEFORE charging the budget.
  if (!lease || typeof lease.commit !== 'function' || lease.held === false) {
    return skipResult('skipped_lease', { reason: 'lease_required', provider, model: modelId, runKey: key })
  }
  if (!model || typeof model.complete !== 'function') {
    return skipResult('skipped_no_model', { reason: 'model_port_missing', provider, model: modelId, runKey: key })
  }
  // Never silently switch provider/model: a port bound to another target than
  // the disclosed one fails closed (no call, no budget, 0 writes).
  if ((typeof model.provider === 'string' && model.provider !== '' && model.provider !== provider)
    || (typeof model.model === 'string' && model.model !== '' && model.model !== modelId)) {
    return skipResult('skipped_model_config', {
      reason: 'model_port_target_mismatch', provider, model: modelId, runKey: key,
    })
  }

  // 5. Budget phase process_model (default 2/day). Charged before the call.
  if (!budget || typeof budget.tryConsume !== 'function') {
    return skipResult('skipped_budget', { reason: 'budget_missing', provider, model: modelId, runKey: key })
  }
  const estimate = estimateTokens(outboundPrompt)
  const reservation = budget.tryConsume({ phase: PROCESS_MODEL_BUDGET_PHASE, tokens: estimate, now: ts })
  if (!reservation || reservation.allowed !== true) {
    return skipResult('skipped_budget', {
      reason: reservation?.reason ?? 'budget_exceeded', provider, model: modelId, runKey: key,
      budget: reservation ?? null,
    })
  }

  // 6. One call (maxRetries = 0 as configured by the caller's adapter); the
  // output is discarded — it is never parsed, returned or written anywhere.
  let outcome = 'ok'
  let failure = null
  try {
    const raw = await model.complete(outboundPrompt, PROCESS_MODEL_PROBE_SYSTEM, PROCESS_MODEL_SURFACE)
    if (raw === null || raw === undefined || String(raw).trim() === '') outcome = 'empty'
  } catch (error) {
    outcome = 'error'
    failure = String(error?.message ?? error ?? 'model_error').slice(0, 200)
  }
  const usageTokens = outcome === 'error'
    ? (tokensFromUsage(model.lastUsage) ?? 0)
    : (tokensFromUsage(model.lastUsage) ?? estimateTokens(outboundPrompt))
  // 7. settle + one audit row inside lease.commit (leased serialization).
  if (typeof budget.settle === 'function' && reservation.ticket) {
    try { budget.settle(reservation.ticket, usageTokens, { now: ts }) } catch { /* metering is best effort */ }
  }
  const payload = auditPayload({
    runKey: key, provider, model: modelId, maxTokens, tokens: usageTokens,
    egressRef, at: ts, outcome,
  })
  let auditId = null
  let duplicateCommit = false
  try {
    const committed = lease.commit(`processModel:probe:${key}`, () => {
      auditId = store.recordAudit(subjectId, PROCESS_MODEL_AUDIT_EVENT, payload)
      return { auditId }
    })
    if (committed && committed.duplicate === true) duplicateCommit = true
  } catch (error) {
    return {
      ok: false, ran: true, status: 'error', outcome,
      provider, model: modelId, tokens: usageTokens, egressRef, runKey: key,
      error: String(error?.message ?? error).slice(0, 200),
    }
  }
  return {
    ok: outcome !== 'error',
    ran: true,
    status: outcome === 'ok' ? 'completed' : outcome,
    outcome,
    provider,
    model: modelId,
    tokens: usageTokens,
    egressRef,
    runKey: key,
    auditId,
    ...(duplicateCommit ? { duplicateCommit: true } : {}),
    ...(failure ? { error: failure } : {}),
  }
}

/** Settings endpoint helper: disclosure fingerprint for a resolved target. */
export function processModelDisclosureFingerprint(provider, model) {
  return processModelFingerprint(provider, model)
}
