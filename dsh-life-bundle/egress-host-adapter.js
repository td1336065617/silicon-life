/**
 * FR-15 DSH host egress-boundary adapter.
 *
 * This module adapts the *host* boundary (DSH, not life-core) to the unified
 * `EgressGate`. It records exactly which outbound surfaces a plugin can control
 * and leaves the rest as `not_controlled`; it never claims full satisfaction.
 *
 * Capability facts were verified against the running DSH 0.3.0-rc.4 through
 * `cordis_inspect` and the installed package sources:
 *
 *  - `session-telemetry/record` (waterfall) is the deployment redaction
 *    extension point for outbound Session telemetry. Returning without `next()`
 *    replaces the record; throwing withholds that one record fail-closed. The
 *    canonical session log is never rewritten. We register here.
 *  - `ctx.sessionLogDeepSeek.registerExclusion(predicate)` excludes the
 *    `dsh_session_log` request field for a request (sessionId / purpose). It is
 *    all-or-nothing and cannot redact content. We register only an exclusion.
 *  - `llm/stream` (waterfall) wraps every streaming model call, but a loop-built
 *    request is deep-frozen: listeners read it, never rewrite it. A long-lived
 *    bundle must NOT register a global interceptor that scans the request
 *    history: the 2026-12-23 incident showed it self-locks the session, and the
 *    H11 hard gate forbids it. We deliberately do not register it and report
 *    `main_conversation` as `not_controlled` (control belongs to entry
 *    admission, e.g. `/life-admit`).
 *  - `agent/error` is `emit` only (observe, cannot block); the telemetry copy of
 *    an error is covered by `session-telemetry/record`, but local error stacks
 *    and stderr/log files have no plugin-visible interception seam.
 *  - `ctx.productTelemetry.emit` has no interception or exclusion seam.
 *
 * Fail-closed rules implemented here:
 *   - a telemetry record is withheld (handler throws, host withholds the copy)
 *     when the gate denies it, when any unit is denied, when the mode is
 *     invalid, when the record cannot be fully inspected, or when the receipt
 *     sink fails;
 *   - `no_record` (and any configured exclusion modes) excludes the
 *     `dsh_session_log` upload; an invalid mode also excludes. This build has
 *     no zero-egress `local_only` mode: the default exclusion mode is
 *     `no_record`, matching capture's per-session `modeFor`;
 *   - a failed registration is reported as `not_controlled`, not as success;
 *   - receipts carry counts, lengths and SHA-256 digests only — never raw
 *     content, secrets or PII.
 *
 * No DSH imports: the module takes `ctx` (or a fake) so it is testable without
 * a running Harness, and importing it has no side effects.
 */
import { createHash, randomUUID } from 'node:crypto'
import { EgressCoverageGate, SURFACES } from '../life-core/egress-coverage.mjs'

export const HOST_COVERAGE_SCHEMA = 'life.egress.host.coverage.v1'
export const HOST_RECEIPT_SCHEMA = 'life.egress.host.receipt.v1'
export const HOST_DECLARATION_SCHEMA = 'life.egress.host.declaration.v1'
export const HOST_CAPABILITY_VERSION = 'dsh@0.3.0-rc.4'

export const HOST_HOOKS = Object.freeze({
  llmStream: Object.freeze({
    hook: 'llm/stream',
    kind: 'event',
    dispatch: 'waterfall',
    available: true,
    canObserve: true,
    canRewrite: false,
    canBlock: true,
    requestFrozen: true,
    safeToRegister: false,
    note: 'Wraps every streaming model call; loop-built options are deep-frozen, so a listener can only short-circuit/deny. Scanning the whole history self-locks the session (2026-12-23 incident); the H11 hard gate forbids a long-lived global interceptor.',
  }),
  telemetryRecord: Object.freeze({
    hook: 'session-telemetry/record',
    kind: 'event',
    dispatch: 'waterfall',
    available: true,
    canObserve: true,
    canRewrite: true,
    canBlock: true,
    requestFrozen: false,
    safeToRegister: true,
    note: 'Deployment redaction extension point for outbound Session telemetry. A throwing listener withholds that one record fail-closed; the canonical session log is never rewritten.',
  }),
  agentError: Object.freeze({
    hook: 'agent/error',
    kind: 'event',
    dispatch: 'emit',
    available: true,
    canObserve: true,
    canRewrite: false,
    canBlock: false,
    requestFrozen: false,
    safeToRegister: true,
    note: 'Observe-only; cannot stop error emission. The telemetry copy of an agent error is covered by session-telemetry/record.',
  }),
  agentPreStep: Object.freeze({
    hook: 'agent/pre-step',
    kind: 'event',
    dispatch: 'waterfall',
    available: true,
    canObserve: true,
    canRewrite: true,
    canBlock: true,
    requestFrozen: false,
    safeToRegister: false,
    note: 'Ingress (H11), not egress: the user message is already in the session log when it fires. Not registered by this adapter.',
  }),
  sessionLogExclusion: Object.freeze({
    hook: 'ctx.sessionLogDeepSeek.registerExclusion',
    kind: 'service',
    dispatch: 'sync-predicate',
    available: true,
    canObserve: false,
    canRewrite: false,
    canBlock: true,
    requestFrozen: false,
    safeToRegister: true,
    note: 'Excludes the dsh_session_log upload for one request (sessionId / purpose). All-or-nothing; cannot redact the uploaded content.',
  }),
  productTelemetry: Object.freeze({
    hook: 'ctx.productTelemetry.emit',
    kind: 'service',
    dispatch: 'emit',
    available: true,
    canObserve: false,
    canRewrite: false,
    canBlock: false,
    requestFrozen: false,
    safeToRegister: false,
    note: 'Host analytics sender; no plugin interception or exclusion seam.',
  }),
  logs: Object.freeze({
    hook: null,
    kind: 'none',
    dispatch: 'none',
    available: false,
    canObserve: false,
    canRewrite: false,
    canBlock: false,
    requestFrozen: false,
    safeToRegister: false,
    note: 'No plugin-visible log / error-stack serialization hook; host stderr and files are outside plugin control.',
  }),
})

export const HOST_SURFACES = Object.freeze([
  Object.freeze({ id: 'main_conversation', label: '主对话 / 所有模型调用', hook: 'llm/stream', hookKey: 'llmStream' }),
  Object.freeze({ id: 'dsh_telemetry', label: 'DSH session telemetry', hook: 'session-telemetry/record', hookKey: 'telemetryRecord' }),
  Object.freeze({ id: 'provider_session_log', label: 'provider session-log 上传', hook: 'ctx.sessionLogDeepSeek.registerExclusion', hookKey: 'sessionLogExclusion' }),
  Object.freeze({ id: 'host_product_telemetry', label: 'DSH product telemetry', hook: 'ctx.productTelemetry.emit', hookKey: 'productTelemetry' }),
  Object.freeze({ id: 'error_stack', label: '错误栈（本地/会话/UI）', hook: 'agent/error (emit only)', hookKey: 'agentError' }),
  Object.freeze({ id: 'logs', label: '日志（宿主 stderr/文件）', hook: null, hookKey: 'logs' }),
])

export const FAIL_CLOSED_DISCLOSURE =
  '宿主适配器只控制 session-telemetry/record 与 sessionLogDeepSeek 排除；主对话、product telemetry、错误栈与本地日志保持 not_controlled，不宣称 FR-15 全满足。'

export const FAIL_CLOSED_DECLARATION = Object.freeze({
  schema: HOST_DECLARATION_SCHEMA,
  principle: '未受控面如实记 not_controlled；控制失败或审计失败一律按最严格结果处理（扣留/排除），不伪造全满足。',
  controlledByAdapter: Object.freeze(['dsh_telemetry (intercepted)', 'provider_session_log (exclude-only, configured modes)']),
  notControlled: Object.freeze(['main_conversation', 'host_product_telemetry', 'error_stack', 'logs']),
  guarantees: Object.freeze([
    'session-telemetry/record 监听器注册成功后，每条出站副本按统一 EgressGate 脱敏；local_only / no_record / third_party / unknown 或审计失败会抛错，由宿主的 fail-closed 机制扣留该记录。',
    'sessionLogDeepSeek 排除谓词在 local_only（或配置的其他模式）下阻止 dsh_session_log 上传；谓词同步且无副作用。',
    '注册失败、钩子不可用或审计失败时，覆盖状态回到 not_controlled，上层 EgressGate 默认拒绝该面外发。',
  ]),
  notGuaranteed: Object.freeze([
    '不注册 llm/stream、agent/pre-step 或 agent/error 监听器；不扫描会话历史。',
    '主对话 / 原生 composer 出站不由本适配器控制；local_only 零出站需要入口准入（/life-admit）与统一 EgressGate 共同保证。',
    '错误栈文本、本地日志与 product telemetry 无插件可拦截缝，保持 not_controlled。',
    'DSH 规范会话日志与 provider 侧副本不被本适配器删除；session-log 上传仅按模式整包排除，不改写内容。',
    '第三方敏感只对显式标签（life.classification 等）有效，不承诺自动识别隐性第三方隐私。',
  ]),
  claimsFullCoverage: false,
})

const MAX_TELEMETRY_LEAVES = 2000
const MAX_TELEMETRY_DEPTH = 16
const DEFAULT_MAX_RECEIPTS = 200

const LABEL_KEYS = Object.freeze([
  'life.classification',
  'life.privacy',
  'life.sensitivity',
  'life.label',
  'life.egress.classification',
])

/** Error thrown to make the DSH telemetry coordinator withhold one record. */
export class HostEgressWithheldError extends Error {
  constructor(reason, detail = {}) {
    super(`host egress withheld: ${reason}`)
    this.name = 'HostEgressWithheldError'
    this.code = 'EGRESS_HOST_WITHHELD'
    this.reason = reason
    this.detail = detail && typeof detail === 'object' ? detail : {}
  }
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

function safeNow(now) {
  try {
    const value = typeof now === 'function' ? now() : Date.now()
    return Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

function safeErrorMessage(error) {
  try {
    return String(error?.message ?? error).slice(0, 300)
  } catch {
    return 'unprintable error'
  }
}

function digestOf(record) {
  try {
    return sha256(JSON.stringify(record))
  } catch {
    return null
  }
}

function byteLengthOf(record) {
  try {
    return Buffer.byteLength(JSON.stringify(record), 'utf8')
  } catch {
    return null
  }
}

function normalizeModeValue(value) {
  if (value == null) return null
  const raw = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!raw) return null
  if (['record', 'normal', 'default'].includes(raw)) return 'record'
  if (['no_record', 'norecord', 'no_persist', 'no_persistence'].includes(raw)) return 'no_record'
  if (['local_only', 'localonly', 'local'].includes(raw)) return 'local_only'
  return null
}

function normalizeExclusionModes(value) {
  if (value == null) return ['no_record']
  if (!Array.isArray(value)) return ['no_record']
  const modes = [...new Set(value.map(normalizeModeValue).filter(Boolean))]
  // An explicit but unrecognised setting fails closed to no_record (the only
  // exclusion mode this build actually emits).
  return modes.length > 0 ? modes : ['no_record']
}

function labelFromRecord(record) {
  const attributes = record?.attributes
  if (!attributes || typeof attributes !== 'object') return null
  for (const key of LABEL_KEYS) {
    const value = attributes[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/**
 * Collect every string leaf that would leave with a telemetry record, except
 * `sourceEvent` (the correlation envelope) and enum/control fields. Records that
 * cannot be fully traversed fail closed: we must not forward bytes we could not
 * inspect.
 */
export function collectTelemetryLeaves(record) {
  if (!record || typeof record !== 'object') throw new HostEgressWithheldError('INVALID_TELEMETRY_RECORD')
  const leaves = []
  const stack = new WeakSet()

  const push = (path, value) => {
    if (leaves.length >= MAX_TELEMETRY_LEAVES) throw new HostEgressWithheldError('TELEMETRY_RECORD_TOO_LARGE')
    leaves.push({ id: JSON.stringify(path), path, value })
  }

  const visit = (value, path, depth) => {
    if (typeof value === 'string') {
      push(path, value)
      return
    }
    if (value === null || typeof value !== 'object') return
    if (depth > MAX_TELEMETRY_DEPTH) throw new HostEgressWithheldError('TELEMETRY_RECORD_TOO_DEEP')
    if (stack.has(value)) throw new HostEgressWithheldError('TELEMETRY_RECORD_CYCLIC')
    stack.add(value)
    try {
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) visit(value[index], [...path, index], depth + 1)
        return
      }
      const prototype = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new HostEgressWithheldError('TELEMETRY_RECORD_UNINSPECTABLE')
      }
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key], depth + 1)
    } finally {
      stack.delete(value)
    }
  }

  const attributes = record.attributes
  if (attributes !== undefined && attributes !== null) {
    if (typeof attributes !== 'object' || Array.isArray(attributes)) {
      throw new HostEgressWithheldError('TELEMETRY_RECORD_UNINSPECTABLE')
    }
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === 'string') push(['attributes', key], value)
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, 'body')) visit(record.body, ['body'], 0)
  return leaves
}

function setByPath(target, path, value) {
  let cursor = target
  for (let index = 0; index < path.length - 1; index += 1) {
    cursor = cursor?.[path[index]]
    if (cursor === null || typeof cursor !== 'object') throw new HostEgressWithheldError('REDACTED_RECORD_REBUILD_FAILED')
  }
  if (cursor === null || typeof cursor !== 'object') throw new HostEgressWithheldError('REDACTED_RECORD_REBUILD_FAILED')
  cursor[path[path.length - 1]] = value
}

/**
 * Create a host egress-boundary adapter.
 *
 * @param {object} options
 * @param {object} [options.ctx] DSH plugin context (needs `on` and optionally `get`).
 * @param {object} [options.gate] an EgressCoverageGate shared with capture; one is created when absent.
 * @param {string} [options.mode] static egress mode: `record | no_record | local_only`.
 * @param {(context:{surface:string,sessionId:string|null,purpose:string|null}) => string} [options.modeFor]
 *   per-request mode resolver; overrides `mode`. An invalid/undefined return fails closed.
 * @param {string[]} [options.sessionLogExclusionModes] modes that exclude `dsh_session_log`; default `['no_record']`.
 * @param {(receipt:object) => void} [options.onReceipt] audit sink; a throwing sink withholds telemetry.
 * @param {number} [options.maxReceipts] bounded in-memory receipt ring; default 200.
 * @param {boolean} [options.registerLlmStream] accepted only to be refused; this adapter never registers `llm/stream`.
 * @param {() => number} [options.now]
 */
export function createHostEgressAdapter(options = {}) {
  return new HostEgressAdapter(options)
}

export class HostEgressAdapter {
  constructor(options = {}) {
    const settings = options && typeof options === 'object' ? options : {}
    this.ctx = settings.ctx ?? null
    this.now = typeof settings.now === 'function' ? settings.now : () => Date.now()
    this.gate = settings.gate ?? new EgressCoverageGate({ now: this.now, telemetryIntercepted: false })
    this.gateTelemetryBefore = Boolean(this.gate?.telemetryIntercepted)
    this.mode = settings.mode
    this.modeFor = typeof settings.modeFor === 'function' ? settings.modeFor : null
    this.sessionLogExclusionModes = normalizeExclusionModes(settings.sessionLogExclusionModes)
    this.onReceipt = typeof settings.onReceipt === 'function' ? settings.onReceipt : null
    this.maxReceipts = Number.isInteger(settings.maxReceipts) && settings.maxReceipts > 0
      ? settings.maxReceipts
      : DEFAULT_MAX_RECEIPTS
    this.adapterId = typeof settings.adapterId === 'string' && settings.adapterId ? settings.adapterId : 'dsh-host-egress'
    this.dshVersion = typeof settings.dshVersion === 'string' && settings.dshVersion ? settings.dshVersion : '0.3.0-rc.4'
    this.registerLlmStreamRequested = settings.registerLlmStream === true
    this.refusedLlmStream = false
    this.receiptsList = []
    this.sequence = 0
    this.registered = false
    this.disposed = false
    this.phase = 'unregistered'
    this.state = {
      telemetry: { status: 'not_controlled', reason: 'NOT_REGISTERED', disposer: null },
      sessionLog: { status: 'not_controlled', reason: 'NOT_REGISTERED', disposer: null, modes: [...this.sessionLogExclusionModes] },
    }
  }

  /**
   * Register only the safe host hooks:
   *   - `session-telemetry/record` redaction/withhold listener;
   *   - `sessionLogDeepSeek.registerExclusion` predicate.
   * Never registers `llm/stream` or any history-scanning listener. Idempotent.
   */
  register() {
    if (this.disposed) return this.coverage()
    if (this.registered) return this.coverage()
    this.registered = true
    this.phase = 'registered'
    this._registerTelemetry()
    this._registerSessionLogExclusion()
    if (this.registerLlmStreamRequested) {
      // Refuse explicitly: the request is recorded, the listener is never mounted.
      this.refusedLlmStream = true
      try {
        this._audit({
          type: 'register',
          surface: 'main_conversation',
          decision: 'refused',
          reason: 'LLM_STREAM_REGISTRATION_REFUSED_BY_POLICY',
        })
      } catch {
        // The refusal still stands; coverage reports it.
      }
    }
    return this.coverage()
  }

  /** Dispose registered hooks and restore the gate's prior telemetry flag. */
  async dispose() {
    if (this.disposed) return this.coverage()
    this.disposed = true
    this.phase = 'disposed'
    const pending = []
    for (const key of ['telemetry', 'sessionLog']) {
      const disposer = this.state[key]?.disposer
      if (typeof disposer === 'function') {
        try {
          const result = disposer()
          if (result && typeof result.then === 'function') pending.push(result.catch(() => {}))
        } catch {
          // A failing disposer cannot keep an adapter alive; coverage goes not_controlled.
        }
      }
    }
    if (typeof this.gate?.setTelemetryIntercepted === 'function') {
      this.gate.setTelemetryIntercepted(this.gateTelemetryBefore === true)
    }
    this.state.telemetry = { status: 'not_controlled', reason: 'ADAPTER_DISPOSED', disposer: null }
    this.state.sessionLog = { status: 'not_controlled', reason: 'ADAPTER_DISPOSED', disposer: null, modes: [...this.sessionLogExclusionModes] }
    await Promise.allSettled(pending)
    return this.coverage()
  }

  /**
   * Decide whether the DeepSeek session-log upload must be excluded for a
   * request. Synchronous and side-effect free (required by DSH); an invalid mode
   * or a throwing resolver excludes (fail-closed).
   */
  shouldExcludeSessionLog(request = {}) {
    const safe = request && typeof request === 'object' ? request : {}
    const mode = this._modeFor({
      surface: 'provider_session_log',
      sessionId: safe.sessionId ?? safe.session_id ?? null,
      purpose: safe.purpose ?? null,
    })
    if (mode == null) return true
    return this.sessionLogExclusionModes.includes(mode)
  }

  /**
   * Process one outbound telemetry record. Returns the redacted record, or
   * throws `HostEgressWithheldError` (the host coordinator then withholds it).
   * The input record is never mutated; `sourceEvent` is preserved.
   */
  handleTelemetryRecord(record) {
    const sessionId = record?.sourceEvent?.sessionId ?? record?.attributes?.['session.id'] ?? null
    const mode = this._modeFor({ surface: 'dsh_telemetry', sessionId, purpose: 'telemetry' })
    if (mode == null) return this._withhold('UNSUPPORTED_MODE', { sessionId, mode: null }, record)
    if (!record || typeof record !== 'object') return this._withhold('INVALID_TELEMETRY_RECORD', { sessionId, mode }, null)
    if (record.channel !== 'ledger' && record.channel !== 'ops') {
      return this._withhold('UNSUPPORTED_TELEMETRY_CHANNEL', { sessionId, mode }, record)
    }

    let leaves
    try {
      leaves = collectTelemetryLeaves(record)
    } catch (error) {
      const reason = error instanceof HostEgressWithheldError ? error.reason : 'TELEMETRY_RECORD_UNINSPECTABLE'
      return this._withhold(reason, { sessionId, mode }, record)
    }

    if (leaves.length === 0) {
      // Numeric-only metadata carries no text to redact; still honour modes that
      // forbid telemetry egress.
      if (mode === 'local_only' || mode === 'no_record') {
        return this._withhold(mode === 'local_only' ? 'LOCAL_ONLY_BLOCKED' : 'NO_RECORD_NOT_PERSISTED', { sessionId, mode }, record)
      }
      this._audit({
        type: 'telemetry_record',
        surface: 'dsh_telemetry',
        decision: 'allow',
        reason: 'NO_TEXT_LEAVES',
        mode,
        sessionId,
        counts: { total: 0, allowed: 0, redacted: 0, denied: 0 },
        digest: digestOf(record),
        bytes: byteLengthOf(record),
      })
      return record
    }

    const label = labelFromRecord(record)
    const units = leaves.map((leaf) => ({
      id: leaf.id,
      text: leaf.value,
      classification: label ?? 'normal',
    }))

    let result
    try {
      result = this.gate.check({ surface: SURFACES.TELEMETRY, mode, sessionId, purpose: 'telemetry', units })
    } catch {
      return this._withhold('GATE_INTERNAL_ERROR', { sessionId, mode }, record)
    }
    if (!result || result.allowed !== true) {
      return this._withhold(result?.receipt?.reason ?? 'GATE_DENIED', {
        sessionId,
        mode,
        gateReceiptId: result?.receipt?.receiptId ?? null,
        counts: result?.receipt?.counts ?? null,
      }, record)
    }

    const decisions = Array.isArray(result.units) ? result.units : []
    if (decisions.length !== leaves.length || decisions.some((unit) => unit.action === 'deny' || typeof unit.text !== 'string')) {
      // A record leaves as one unit of egress: a partial denial withholds the whole record.
      return this._withhold('PARTIAL_DENY_WITHHOLDS_RECORD', {
        sessionId,
        mode,
        gateReceiptId: result.receipt?.receiptId ?? null,
        counts: result.receipt?.counts ?? null,
      }, record)
    }

    let output
    try {
      output = structuredClone(record)
      for (let index = 0; index < leaves.length; index += 1) setByPath(output, leaves[index].path, decisions[index].text)
    } catch {
      return this._withhold('REDACTED_RECORD_REBUILD_FAILED', { sessionId, mode }, record)
    }

    const counts = result.receipt?.counts ?? null
    this._audit({
      type: 'telemetry_record',
      surface: 'dsh_telemetry',
      decision: counts && counts.redacted > 0 ? 'redacted' : 'allow',
      reason: result.reason ?? 'ALLOWED',
      reasons: Array.isArray(result.reasons) ? [...result.reasons] : [],
      mode,
      sessionId,
      gateReceiptId: result.receipt?.receiptId ?? null,
      counts,
      digest: digestOf(record),
      bytes: byteLengthOf(record),
    })
    return output
  }

  /** In-memory receipt ring (metadata only). */
  receipts() {
    return [...this.receiptsList]
  }

  /** Current coverage and honest FR-15 host-boundary claim. */
  coverage() {
    const surfaces = HOST_SURFACES.map((definition) => {
      const state = this._surfaceState(definition.id)
      const hook = HOST_HOOKS[definition.hookKey]
      const surface = {
        id: definition.id,
        label: definition.label,
        hook: definition.hook,
        hookKind: hook.kind,
        dispatch: hook.dispatch,
        hookAvailable: hook.available,
        safeToRegister: hook.safeToRegister,
        canRewrite: hook.canRewrite,
        canBlock: hook.canBlock,
        status: state.status,
        controlled: state.controlled,
        reason: state.reason,
        failClosed: state.failClosed === true,
        note: hook.note,
      }
      if (state.modes) surface.modeGated = [...state.modes]
      if (state.error) surface.error = state.error
      return surface
    })
    const controlledSurfaces = surfaces.filter((surface) => surface.controlled).map((surface) => surface.id)
    const uncontrolledSurfaces = surfaces.filter((surface) => !surface.controlled).map((surface) => surface.id)
    const claimsFullHostCoverage = uncontrolledSurfaces.length === 0
    let gateClaimsFullCoverage = null
    try {
      gateClaimsFullCoverage = typeof this.gate?.coverage === 'function'
        ? this.gate.coverage().fr15?.claimsFullCoverage === true
        : null
    } catch {
      gateClaimsFullCoverage = null
    }
    return {
      schema: HOST_COVERAGE_SCHEMA,
      adapterId: this.adapterId,
      phase: this.phase,
      at: safeNow(this.now),
      host: {
        dshVersion: this.dshVersion,
        capabilityVersion: HOST_CAPABILITY_VERSION,
        capabilitySource: 'cordis_inspect + installed packages (dsh-session-telemetry, dsh-session-log-deepseek, dsh-llm)',
        ...this._probeServices(),
      },
      surfaces,
      controlledSurfaces,
      uncontrolledSurfaces,
      fr15: {
        mainConversation: 'not_controlled',
        dshTelemetry: this._surfaceState('dsh_telemetry').status,
        providerSessionLog: this._surfaceState('provider_session_log').status,
        errorStack: 'not_controlled',
        logs: 'not_controlled',
        controlledSurfaces,
        uncontrolledSurfaces,
        claimsFullHostCoverage,
        claimsFullFr15: false,
        gateClaimsFullCoverage,
        // The shared gate's simplified claim assumes model surfaces are covered;
        // this adapter reports the narrower host truth, so flag any overstatement.
        gateClaimOverstatesHostControl: gateClaimsFullCoverage === true && claimsFullHostCoverage === false,
        disclosure: FAIL_CLOSED_DISCLOSURE,
      },
      gate: {
        telemetryIntercepted: Boolean(this.gate?.telemetryIntercepted),
        hostTelemetryDisabled: Boolean(this.gate?.hostTelemetryDisabled),
      },
      declaration: FAIL_CLOSED_DECLARATION,
    }
  }

  // --- internals -----------------------------------------------------------

  _probeServices() {
    const result = { telemetryBackendMounted: null, sessionLogServiceMounted: null }
    const ctx = this.ctx
    if (ctx && typeof ctx.get === 'function') {
      try {
        result.telemetryBackendMounted = ctx.get('sessionTelemetry') != null
      } catch {
        result.telemetryBackendMounted = null
      }
      try {
        result.sessionLogServiceMounted = ctx.get('sessionLogDeepSeek') != null
      } catch {
        result.sessionLogServiceMounted = null
      }
    }
    return result
  }

  _modeFor(context) {
    if (this.modeFor) {
      try {
        return normalizeModeValue(this.modeFor(context))
      } catch {
        return null
      }
    }
    if (this.mode !== undefined) return normalizeModeValue(this.mode)
    return 'record'
  }

  _surfaceState(id) {
    if (id === 'main_conversation') {
      return {
        status: 'not_controlled',
        controlled: false,
        reason: this.refusedLlmStream ? 'LLM_STREAM_REGISTRATION_REFUSED_BY_POLICY' : 'LLM_STREAM_NOT_REGISTERED_BY_POLICY',
      }
    }
    if (id === 'dsh_telemetry') {
      const state = this.state.telemetry
      return {
        status: state.status,
        controlled: state.status === 'intercepted',
        reason: state.reason,
        failClosed: state.status === 'intercepted',
        ...(state.error ? { error: state.error } : {}),
      }
    }
    if (id === 'provider_session_log') {
      const state = this.state.sessionLog
      return {
        status: state.status,
        controlled: state.status === 'excluded',
        reason: state.reason,
        failClosed: state.status === 'excluded',
        ...(state.status === 'excluded' ? { modes: [...this.sessionLogExclusionModes] } : {}),
        ...(state.error ? { error: state.error } : {}),
      }
    }
    if (id === 'host_product_telemetry') return { status: 'not_controlled', controlled: false, reason: 'NO_INTERCEPTION_SEAM' }
    if (id === 'error_stack') return { status: 'not_controlled', controlled: false, reason: 'ERROR_HOOK_OBSERVE_ONLY' }
    if (id === 'logs') return { status: 'not_controlled', controlled: false, reason: 'NO_LOG_INTERCEPTION_SEAM' }
    return { status: 'not_controlled', controlled: false, reason: 'UNKNOWN_SURFACE' }
  }

  _registerTelemetry() {
    const ctx = this.ctx
    if (!ctx || typeof ctx.on !== 'function') {
      this.state.telemetry = { status: 'not_controlled', reason: 'HOST_CONTEXT_UNAVAILABLE', disposer: null }
      return
    }
    let disposer
    try {
      disposer = ctx.on('session-telemetry/record', (record, next) => {
        const current = typeof next === 'function' ? next() : record
        return this.handleTelemetryRecord(current)
      })
    } catch (error) {
      this.state.telemetry = { status: 'not_controlled', reason: 'TELEMETRY_HOOK_REGISTRATION_FAILED', disposer: null, error: safeErrorMessage(error) }
      return
    }
    try {
      this._audit({
        type: 'register',
        surface: 'dsh_telemetry',
        decision: 'registered',
        reason: 'TELEMETRY_LISTENER_REGISTERED',
      })
    } catch (error) {
      if (typeof disposer === 'function') {
        try {
          disposer()
        } catch {
          // Best effort rollback; the surface is reported not_controlled below.
        }
      }
      this.state.telemetry = { status: 'not_controlled', reason: 'AUDIT_SINK_FAILED', disposer: null, error: safeErrorMessage(error) }
      return
    }
    if (typeof this.gate?.setTelemetryIntercepted === 'function') this.gate.setTelemetryIntercepted(true)
    this.state.telemetry = {
      status: 'intercepted',
      reason: 'TELEMETRY_LISTENER_REGISTERED',
      disposer: typeof disposer === 'function' ? disposer : null,
    }
  }

  _registerSessionLogExclusion() {
    const ctx = this.ctx
    let service = null
    try {
      service = ctx && typeof ctx.get === 'function' ? ctx.get('sessionLogDeepSeek') : ctx?.sessionLogDeepSeek
    } catch {
      service = null
    }
    if (!service || typeof service.registerExclusion !== 'function') {
      this.state.sessionLog = { status: 'not_controlled', reason: 'SESSION_LOG_SERVICE_ABSENT', disposer: null, modes: [...this.sessionLogExclusionModes] }
      return
    }
    let disposer
    try {
      disposer = service.registerExclusion((request) => this.shouldExcludeSessionLog(request))
    } catch (error) {
      this.state.sessionLog = { status: 'not_controlled', reason: 'SESSION_LOG_REGISTRATION_FAILED', disposer: null, error: safeErrorMessage(error), modes: [...this.sessionLogExclusionModes] }
      return
    }
    try {
      this._audit({
        type: 'register',
        surface: 'provider_session_log',
        decision: 'registered',
        reason: 'UPLOAD_EXCLUSION_REGISTERED',
        modes: [...this.sessionLogExclusionModes],
      })
    } catch (error) {
      if (typeof disposer === 'function') {
        try {
          const result = disposer()
          if (result && typeof result.then === 'function') result.catch(() => {})
        } catch {
          // Best effort rollback.
        }
      }
      this.state.sessionLog = { status: 'not_controlled', reason: 'AUDIT_SINK_FAILED', disposer: null, error: safeErrorMessage(error), modes: [...this.sessionLogExclusionModes] }
      return
    }
    this.state.sessionLog = {
      status: 'excluded',
      reason: 'UPLOAD_EXCLUSION_REGISTERED',
      disposer: typeof disposer === 'function' ? disposer : null,
      modes: [...this.sessionLogExclusionModes],
    }
  }

  _audit(entry) {
    const receipt = {
      schema: HOST_RECEIPT_SCHEMA,
      adapterId: this.adapterId,
      receiptId: `host-egress:${++this.sequence}:${randomUUID()}`,
      at: safeNow(this.now),
      ...entry,
    }
    this.receiptsList.push(receipt)
    if (this.receiptsList.length > this.maxReceipts) {
      this.receiptsList.splice(0, this.receiptsList.length - this.maxReceipts)
    }
    if (this.onReceipt) {
      try {
        this.onReceipt(receipt)
      } catch (error) {
        throw new HostEgressWithheldError('AUDIT_SINK_FAILED', { message: safeErrorMessage(error) })
      }
    }
    return receipt
  }

  _withhold(reason, meta = {}, record = null) {
    let finalReason = reason
    try {
      this._audit({
        type: 'telemetry_record',
        surface: 'dsh_telemetry',
        decision: 'withheld',
        reason,
        reasons: [reason],
        mode: meta.mode ?? null,
        sessionId: meta.sessionId ?? null,
        gateReceiptId: meta.gateReceiptId ?? null,
        counts: meta.counts ?? null,
        digest: digestOf(record),
        bytes: byteLengthOf(record),
      })
    } catch (error) {
      finalReason = error instanceof HostEgressWithheldError ? error.reason : 'AUDIT_SINK_FAILED'
    }
    const detail = {}
    if (meta.gateReceiptId) detail.gateReceiptId = meta.gateReceiptId
    if (finalReason !== reason) detail.originalReason = reason
    throw new HostEgressWithheldError(finalReason, detail)
  }
}

export default createHostEgressAdapter
