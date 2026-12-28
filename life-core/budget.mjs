/**
 * NFR-03 成本 / 递归上限（审计一般项 G1/G2）与窗口日记补写限速。
 *
 * 背景：后台模型调用（encode / consolidate / diary / reflection）没有硬上限，
 * 一个失控的循环、一个被频繁触发的 5 分钟定时器或 318 个历史未覆盖窗口的补写
 * 都可能把调用量放大。这里集中提供三样小东西，全部无外部依赖：
 *
 *  1. `ModelBudget`：按滚动窗口（默认 24h）统计调用次数与估算 token（无真实
 *     usage 时按 chars/4 估算；模型适配器给了 lastUsage 时可用 `settle` 回填
 *     真实 token）。另有按自然日的 phase 上限（consolidate / reflection 默认
 *     各 24 次）。超额不抛错，返回 `{ allowed:false, code:'budget_exceeded', ... }`
 *     并通过注入的 `log` 写 `capture/budget-skip`。状态持久化到
 *     `<root>/model-budget.json`（0600 原子写）。
 *  2. `BackfillLimiter`：窗口日记「补写」的日上限（默认 12）与最小间隔（默认
 *     60s）；状态持久化到 `<root>/diary-backfill.json`（0600 原子写）。
 *  3. 两个纯函数 `estimateTokens` / `tokensFromUsage`，供 core.mjs 与
 *     diary-policy.mjs 在模型调用前计费、调用后对账。
 *
 * 所有阈值都可由 options 或环境变量覆盖（options 优先）：
 *   LIFE_MODEL_BUDGET_WINDOW_MS / LIFE_MODEL_BUDGET_MAX_CALLS /
 *   LIFE_MODEL_BUDGET_MAX_TOKENS / LIFE_MODEL_BUDGET_MAX_CONSOLIDATIONS_PER_DAY /
 *   LIFE_MODEL_BUDGET_MAX_REFLECTIONS_PER_DAY /
 *   LIFE_MODEL_BUDGET_MAX_PROCESS_MODEL_PER_DAY /
 *   LIFE_DIARY_BACKFILL_MAX_PER_DAY / LIFE_DIARY_BACKFILL_MIN_INTERVAL_MS /
 *   LIFE_MAX_CANDIDATES_PER_ENCODE / LIFE_MAX_ENCODE_EPISODES_PER_RUN /
 *   LIFE_MAX_CONSOLIDATE_CANDIDATES
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MODEL_BUDGET_STATE_FILE = 'model-budget.json'
export const MODEL_BUDGET_STATE_VERSION = 1
export const BACKFILL_STATE_FILE = 'diary-backfill.json'
export const BACKFILL_STATE_VERSION = 1
export const BUDGET_SKIP_EVENT = 'capture/budget-skip'

export const DEFAULT_MODEL_BUDGET_LIMITS = Object.freeze({
  windowMs: 24 * 60 * 60 * 1000,
  maxCalls: 300,
  maxTokens: 500_000,
  maxConsolidationsPerDay: 24,
  maxReflectionsPerDay: 24,
  // FR-21: quiet-organize (sleep) model calls per calendar day, counted per
  // actual attempt (failures and retries each consume one call).
  maxSleepCallsPerDay: 6,
  // FR-22 local scope: rows/day for the local embedding backfill. The query
  // vectorization (1 row per recall pass) keeps a 1-row daily reserve.
  maxEmbedRowsPerDay: 2000,
  // v1.0 batch 4 (FR-54 / NFR-27): LLM graph extraction calls per calendar
  // day. Default 2; the extraction switch itself defaults to 0 (gate first).
  maxGraphExtractCallsPerDay: 2,
  // FR-56 §4.4 (v2.0.0) / 设计 v2.2 §4.4: budget scope for FR-63 background
  // process model calls (phase `process_model`). v2.2: default 3/day
  // (2 whitelisted processes × ≤1 local gate + 1 owner probe).
  maxProcessModelCallsPerDay: 3,
})

export const DEFAULT_LOOP_LIMITS = Object.freeze({
  maxCandidatesPerEncode: 50,
  maxEncodeEpisodesPerRun: 50,
  maxConsolidateCandidates: 120,
})

export const DEFAULT_BACKFILL_LIMITS = Object.freeze({
  maxPerDay: 12,
  minIntervalMs: 60_000,
})

function positiveIntOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function nonNegativeIntOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function envNumber(env, name, fallback, { allowZero = false } = {}) {
  if (!env || env[name] === undefined || env[name] === '') return fallback
  return allowZero
    ? nonNegativeIntOr(env[name], fallback)
    : positiveIntOr(env[name], fallback)
}

/** Local calendar day (`YYYY-MM-DD`) used for the per-day phase caps. */
export function localDayKey(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function windowLabel(windowMs) {
  if (windowMs === 24 * 60 * 60 * 1000) return '24h'
  if (windowMs % (60 * 60 * 1000) === 0) return `${windowMs / (60 * 60 * 1000)}h`
  if (windowMs % (60 * 1000) === 0) return `${windowMs / (60 * 1000)}m`
  return `${windowMs}ms`
}

/**
 * Estimate tokens from a string or any JSON-serialisable payload: chars / 4,
 * rounded up. Deterministic and cheap; never touches the network.
 */
export function estimateTokens(value) {
  let text
  if (typeof value === 'string') text = value
  else {
    try { text = JSON.stringify(value) ?? '' } catch { text = String(value ?? '') }
  }
  return Math.ceil(text.length / 4)
}

/**
 * Read token usage from a provider usage chunk. Accepts a total or
 * input/output pairs in camelCase or snake_case. Returns null when the object
 * carries no usable numbers (the caller then keeps the estimate).
 */
export function tokensFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const total = Number(usage.totalTokens ?? usage.total_tokens)
  if (Number.isFinite(total) && total >= 0) return Math.ceil(total)
  const input = Number(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens)
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.completion_tokens)
  if (Number.isFinite(input) || Number.isFinite(output)) {
    return Math.ceil((Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0))
  }
  return null
}

/**
 * Resolve the rolling-window budget limits: options > env > defaults.
 * `maxCalls`/`maxTokens` may be 0 (meaning: never call the model).
 */
export function resolveModelBudgetLimits(options = {}, env = process.env) {
  const d = DEFAULT_MODEL_BUDGET_LIMITS
  const o = options ?? {}
  return {
    windowMs: positiveIntOr(o.windowMs, envNumber(env, 'LIFE_MODEL_BUDGET_WINDOW_MS', d.windowMs)),
    maxCalls: nonNegativeIntOr(o.maxCalls, envNumber(env, 'LIFE_MODEL_BUDGET_MAX_CALLS', d.maxCalls, { allowZero: true })),
    maxTokens: nonNegativeIntOr(o.maxTokens, envNumber(env, 'LIFE_MODEL_BUDGET_MAX_TOKENS', d.maxTokens, { allowZero: true })),
    maxConsolidationsPerDay: nonNegativeIntOr(
      o.maxConsolidationsPerDay,
      envNumber(env, 'LIFE_MODEL_BUDGET_MAX_CONSOLIDATIONS_PER_DAY', d.maxConsolidationsPerDay, { allowZero: true }),
    ),
    maxReflectionsPerDay: nonNegativeIntOr(
      o.maxReflectionsPerDay,
      envNumber(env, 'LIFE_MODEL_BUDGET_MAX_REFLECTIONS_PER_DAY', d.maxReflectionsPerDay, { allowZero: true }),
    ),
    maxSleepCallsPerDay: nonNegativeIntOr(
      o.maxSleepCallsPerDay,
      envNumber(env, 'LIFE_MODEL_BUDGET_MAX_SLEEP_CALLS_PER_DAY', d.maxSleepCallsPerDay, { allowZero: true }),
    ),
    maxEmbedRowsPerDay: nonNegativeIntOr(
      o.maxEmbedRowsPerDay,
      envNumber(env, 'LIFE_EMBED_MAX_ROWS_PER_DAY', d.maxEmbedRowsPerDay, { allowZero: true }),
    ),
    maxGraphExtractCallsPerDay: nonNegativeIntOr(
      o.maxGraphExtractCallsPerDay,
      envNumber(env, 'LIFE_MODEL_BUDGET_MAX_GRAPH_EXTRACTION_PER_DAY', d.maxGraphExtractCallsPerDay, { allowZero: true }),
    ),
    maxProcessModelCallsPerDay: nonNegativeIntOr(
      o.maxProcessModelCallsPerDay,
      envNumber(env, 'LIFE_MODEL_BUDGET_MAX_PROCESS_MODEL_PER_DAY', d.maxProcessModelCallsPerDay, { allowZero: true }),
    ),
  }
}

/** Resolve the loop/depth limits: options > env > defaults. */
export function resolveLoopLimits(options = {}, env = process.env) {
  const d = DEFAULT_LOOP_LIMITS
  const o = options ?? {}
  return {
    maxCandidatesPerEncode: positiveIntOr(
      o.maxCandidatesPerEncode,
      envNumber(env, 'LIFE_MAX_CANDIDATES_PER_ENCODE', d.maxCandidatesPerEncode),
    ),
    maxEncodeEpisodesPerRun: positiveIntOr(
      o.maxEncodeEpisodesPerRun,
      envNumber(env, 'LIFE_MAX_ENCODE_EPISODES_PER_RUN', d.maxEncodeEpisodesPerRun),
    ),
    maxConsolidateCandidates: positiveIntOr(
      o.maxConsolidateCandidates,
      envNumber(env, 'LIFE_MAX_CONSOLIDATE_CANDIDATES', d.maxConsolidateCandidates),
    ),
  }
}

/** Resolve the backfill rate limits: options > env > defaults. */
export function resolveBackfillLimits(options = {}, env = process.env) {
  const d = DEFAULT_BACKFILL_LIMITS
  const o = options ?? {}
  return {
    maxPerDay: nonNegativeIntOr(o.maxPerDay, envNumber(env, 'LIFE_DIARY_BACKFILL_MAX_PER_DAY', d.maxPerDay, { allowZero: true })),
    minIntervalMs: nonNegativeIntOr(o.minIntervalMs, envNumber(env, 'LIFE_DIARY_BACKFILL_MIN_INTERVAL_MS', d.minIntervalMs, { allowZero: true })),
  }
}

/**
 * Atomic 0600 JSON write under `dir`: sibling temp file (O_EXCL, 0600) + fsync
 * by close + rename over the target. Missing parent directories are created
 * 0700. Throws on failure; callers that must not fail (budget persistence)
 * catch and log.
 */
export function writePrivateJsonAtomic(dir, filename, value) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, filename)
  const tmp = join(dir, `.${filename}.${process.pid}.${randomUUID()}.tmp`)
  const body = JSON.stringify(value, null, 2) + '\n'
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try { chmodSync(tmp, 0o600) } catch { /* mode already set by open */ }
    renameSync(tmp, target)
    try { chmodSync(target, 0o600) } catch { /* best effort */ }
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* temp file may not exist */ }
    throw error
  }
  return target
}

/**
 * Rolling-window cost budget for background model calls.
 *
 * State file shape: `{ version: 1, updatedAt, entries: [{ id, at, phase, tokens }] }`.
 * Entries older than `windowMs` are pruned on load and on every consume. The
 * file is capped at `MAX_PERSISTED_ENTRIES` entries so a very high call limit
 * cannot make the state file unbounded.
 */
const MAX_PERSISTED_ENTRIES = 5000

export class ModelBudget {
  constructor({
    root = null,
    file = MODEL_BUDGET_STATE_FILE,
    limits = {},
    env = process.env,
    now = () => Date.now(),
    log = () => {},
  } = {}) {
    this.root = typeof root === 'string' && root.length > 0 ? root : null
    this.file = file
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.log = typeof log === 'function' ? log : () => {}
    this.limits = resolveModelBudgetLimits(limits, env)
    this.entries = []
    this.local = { embed: null }
    this.corrupt = false
    this.seq = 0
    this.loaded = false
    this._load()
  }

  path() {
    return this.root ? join(this.root, this.file) : null
  }

  _load() {
    this.loaded = true
    const path = this.path()
    if (!path) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return
      this.corrupt = true
      this.log('capture/budget-state-corrupt', { path, action: 'reset', message: String(error?.message ?? error).slice(0, 200) })
      return
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== MODEL_BUDGET_STATE_VERSION
      || !Array.isArray(parsed.entries)) {
      this.corrupt = true
      this.log('capture/budget-state-corrupt', { path, action: 'reset', message: 'invalid state shape' })
      return
    }
    this.entries = parsed.entries
      .filter((entry) => entry && Number.isFinite(Number(entry.at)) && typeof entry.phase === 'string')
      .map((entry) => ({
        id: String(entry.id ?? ''),
        at: Number(entry.at),
        phase: entry.phase,
        tokens: Math.max(0, Math.ceil(Number(entry.tokens) || 0)),
      }))
    const localEmbed = parsed.local && typeof parsed.local === 'object' ? parsed.local.embed : null
    if (localEmbed && typeof localEmbed === 'object' && typeof localEmbed.date === 'string') {
      this.local = {
        embed: {
          date: localEmbed.date,
          rows: Math.max(0, Math.floor(Number(localEmbed.rows) || 0)),
          cap: Math.max(0, Math.floor(Number(localEmbed.cap) || this.limits.maxEmbedRowsPerDay)),
          ms: Math.max(0, Math.floor(Number(localEmbed.ms) || 0)),
        },
      }
    }
    this._prune(this.now())
  }

  _prune(now) {
    const cutoff = now - this.limits.windowMs
    this.entries = this.entries.filter((entry) => entry.at > cutoff)
  }

  _persist() {
    const path = this.path()
    if (!path) return
    try {
      writePrivateJsonAtomic(dirname(path), this.file, {
        version: MODEL_BUDGET_STATE_VERSION,
        updatedAt: this.now(),
        entries: this.entries.slice(-MAX_PERSISTED_ENTRIES),
        local: this.local ?? { embed: null },
      })
    } catch (error) {
      this.log('capture/budget-persist-error', { path, message: String(error?.message ?? error).slice(0, 200) })
    }
  }

  _deny(reason, { phase, used, limit, window, windowMs, detail = null, at = null }) {
    const result = {
      allowed: false,
      code: 'budget_exceeded',
      reason,
      phase,
      used,
      limit,
      window,
      windowMs,
      at,
      ...(detail ? { detail } : {}),
    }
    // The event is the durable trace of why a model call was skipped. The
    // caller (capture) also surfaces the reason in its own summary event.
    this.log(BUDGET_SKIP_EVENT, {
      phase,
      used,
      limit,
      window,
      windowMs,
      reason,
      ...(detail ? { detail } : {}),
    })
    return result
  }

  /** Current usage inside the rolling window (plus per-phase counts for today). */
  usage(now = this.now()) {
    this._prune(now)
    const today = localDayKey(now)
    const byPhase = {}
    let tokens = 0
    for (const entry of this.entries) {
      tokens += entry.tokens
      if (localDayKey(entry.at) === today) byPhase[entry.phase] = (byPhase[entry.phase] ?? 0) + 1
    }
    return { calls: this.entries.length, tokens, byPhase, windowMs: this.limits.windowMs, day: today }
  }

  /**
   * Reserve one model call (`tokens` is the pre-call estimate). Returns
   * `{ allowed: true, ticket, ... }` or the budget_exceeded result (never
   * throws on an exceeded budget; persistence failures are logged only).
   */
  tryConsume({ phase = 'unknown', tokens = 0, now = this.now() } = {}) {
    if (!this.loaded) this._load()
    this._prune(now)
    const estimate = Math.max(0, Math.ceil(Number(tokens) || 0))
    const used = this.usage(now)
    const limit = {
      calls: this.limits.maxCalls,
      tokens: this.limits.maxTokens,
      ...(phase === 'consolidate' ? { perDay: this.limits.maxConsolidationsPerDay } : {}),
      ...(phase === 'reflection' ? { perDay: this.limits.maxReflectionsPerDay } : {}),
      ...(phase === 'sleep' ? { perDay: this.limits.maxSleepCallsPerDay } : {}),
      ...(phase === 'graph_extract' ? { perDay: this.limits.maxGraphExtractCallsPerDay } : {}),
      ...(phase === 'process_model' ? { perDay: this.limits.maxProcessModelCallsPerDay } : {}),
    }
    if (used.calls + 1 > this.limits.maxCalls || used.tokens + estimate > this.limits.maxTokens) {
      return this._deny(
        used.calls + 1 > this.limits.maxCalls ? 'max_calls' : 'max_tokens',
        {
          phase, used: { calls: used.calls, tokens: used.tokens }, limit,
          window: windowLabel(this.limits.windowMs), windowMs: this.limits.windowMs, at: now,
        },
      )
    }
    const phaseCap = phase === 'consolidate'
      ? this.limits.maxConsolidationsPerDay
      : phase === 'reflection' ? this.limits.maxReflectionsPerDay
        : phase === 'sleep' ? this.limits.maxSleepCallsPerDay
          : phase === 'graph_extract' ? this.limits.maxGraphExtractCallsPerDay
            : phase === 'process_model' ? this.limits.maxProcessModelCallsPerDay : null
    if (phaseCap !== null) {
      const dayCount = used.byPhase[phase] ?? 0
      if (dayCount + 1 > phaseCap) {
        return this._deny('daily_phase_limit', {
          phase,
          used: { calls: dayCount, tokens: used.tokens },
          limit: { calls: phaseCap, tokens: this.limits.maxTokens, perDay: phaseCap },
          window: 'day',
          windowMs: this.limits.windowMs,
          detail: { day: used.day, windowUsed: { calls: used.calls, tokens: used.tokens }, windowLimit: { calls: this.limits.maxCalls, tokens: this.limits.maxTokens } },
          at: now,
        })
      }
    }
    const id = `${now}-${++this.seq}-${randomUUID().slice(0, 8)}`
    this.entries.push({ id, at: now, phase, tokens: estimate })
    this._persist()
    return {
      allowed: true,
      ticket: id,
      phase,
      used: { calls: used.calls + 1, tokens: used.tokens + estimate },
      limit,
      window: windowLabel(this.limits.windowMs),
      windowMs: this.limits.windowMs,
    }
  }

  /**
   * Non-consuming budget check (no entry is added, nothing is persisted and
   * no `capture/budget-skip` event is logged). Mirrors the checks of
   * `tryConsume`: rolling window calls/tokens plus the per-day phase cap.
   * Used by sleep scheduling to answer "would a model call be allowed now?"
   * without charging the budget.
   */
  peek({ phase = 'unknown', tokens = 0, now = this.now() } = {}) {
    if (!this.loaded) this._load()
    this._prune(now)
    const estimate = Math.max(0, Math.ceil(Number(tokens) || 0))
    const used = this.usage(now)
    const phaseCap = phase === 'consolidate'
      ? this.limits.maxConsolidationsPerDay
      : phase === 'reflection' ? this.limits.maxReflectionsPerDay
        : phase === 'sleep' ? this.limits.maxSleepCallsPerDay
          : phase === 'graph_extract' ? this.limits.maxGraphExtractCallsPerDay
            : phase === 'process_model' ? this.limits.maxProcessModelCallsPerDay : null
    const limit = {
      calls: this.limits.maxCalls,
      tokens: this.limits.maxTokens,
      ...(phaseCap !== null ? { perDay: phaseCap } : {}),
    }
    if (used.calls + 1 > this.limits.maxCalls) {
      return { allowed: false, code: 'budget_exceeded', reason: 'max_calls', phase, used: { calls: used.calls, tokens: used.tokens }, limit, windowMs: this.limits.windowMs, at: now }
    }
    if (used.tokens + estimate > this.limits.maxTokens) {
      return { allowed: false, code: 'budget_exceeded', reason: 'max_tokens', phase, used: { calls: used.calls, tokens: used.tokens }, limit, windowMs: this.limits.windowMs, at: now }
    }
    if (phaseCap !== null) {
      const dayCount = used.byPhase[phase] ?? 0
      if (dayCount + 1 > phaseCap) {
        return { allowed: false, code: 'budget_exceeded', reason: 'daily_phase_limit', phase, used: { calls: dayCount, tokens: used.tokens }, limit, windowMs: this.limits.windowMs, day: used.day, at: now }
      }
    }
    return { allowed: true, phase, used: { calls: used.calls, tokens: used.tokens }, limit, windowMs: this.limits.windowMs, at: now }
  }

  /**
   * Reconcile a reserved entry with the real token usage reported by the
   * model adapter (`lastUsage`). A missing/unknown ticket is a no-op.
   */
  settle(ticket, tokens, { now = this.now() } = {}) {
    if (!ticket) return null
    const entry = this.entries.find((candidate) => candidate.id === ticket)
    if (!entry) return null
    const actual = Math.max(0, Math.ceil(Number(tokens) || 0))
    if (entry.tokens === actual) return { ticket, tokens: actual }
    entry.tokens = actual
    this._prune(now)
    this._persist()
    return { ticket, tokens: actual }
  }

  /**
   * Local scope usage for one calendar day (no model quota). Currently only
   * `embed` is defined: `{ date, rows, cap, ms }`.
   */
  localUsage(scope = 'embed', now = this.now()) {
    const today = localDayKey(now)
    const current = this.local?.[scope]
    const cap = this.limits.maxEmbedRowsPerDay
    if (!current || current.date !== today) return { date: today, rows: 0, cap, ms: 0 }
    return { date: current.date, rows: current.rows, cap, ms: current.ms }
  }

  /**
   * Record local work (rows + elapsed ms) without consuming any model quota.
   * Persisted to `model-budget.json.local.<scope>` = {date, rows, cap, ms}.
   * The day rolls over at local midnight; the cap is the configured daily
   * row limit (this method records, it does not throw on overrun — callers
   * check `localRowsRemaining`/`localUsage` first).
   */
  recordLocal(scope = 'embed', { rows = 0, ms = 0, now = this.now() } = {}) {
    if (scope !== 'embed') return null
    const today = localDayKey(now)
    const current = this.local?.embed
    const base = current && current.date === today ? current : { date: today, rows: 0, cap: this.limits.maxEmbedRowsPerDay, ms: 0 }
    const addRows = Math.max(0, Math.floor(Number(rows) || 0))
    const addMs = Math.max(0, Math.floor(Number(ms) || 0))
    const next = {
      date: today,
      rows: Math.min(Number.MAX_SAFE_INTEGER, base.rows + addRows),
      cap: this.limits.maxEmbedRowsPerDay,
      ms: Math.min(Number.MAX_SAFE_INTEGER, base.ms + addMs),
    }
    this.local = { ...(this.local ?? {}), embed: next }
    this._persist()
    return { ...next }
  }

  /** Drop all entries (used by tests/maintenance; persists the empty state). */
  reset() {
    this.entries = []
    this._persist()
    return this.usage()
  }
}

/**
 * Rows still available for a local `embed` backfill today, after reserving
 * `reserve` rows (default 1) for foreground query vectorization. Returns null
 * when the budget object has no local accounting.
 */
export function localEmbedRowsRemaining(budget, { now, reserve = 1 } = {}) {
  if (!budget || typeof budget.localUsage !== 'function') return null
  const at = now ?? (typeof budget.now === 'function' ? budget.now() : Date.now())
  const usage = budget.localUsage('embed', at)
  return Math.max(0, usage.cap - usage.rows - Math.max(0, Math.floor(Number(reserve) || 0)))
}

/**
 * Daily cap + minimum interval for the scheduled window-diary writes
 * ("补写"). `allow(now)` is pure (does not consume); call `record(now)` after
 * a diary actually landed. State persists to `<root>/diary-backfill.json`.
 */
export class BackfillLimiter {
  constructor({
    root = null,
    file = BACKFILL_STATE_FILE,
    maxPerDay,
    minIntervalMs,
    options = {},
    env = process.env,
    now = () => Date.now(),
    log = () => {},
  } = {}) {
    this.root = typeof root === 'string' && root.length > 0 ? root : null
    this.file = file
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.log = typeof log === 'function' ? log : () => {}
    this.limits = resolveBackfillLimits(
      {
        ...options,
        ...(maxPerDay !== undefined ? { maxPerDay } : {}),
        ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
      },
      env,
    )
    this.state = { day: null, count: 0, lastAt: null }
    this._load()
  }

  path() {
    return this.root ? join(this.root, this.file) : null
  }

  _load() {
    const path = this.path()
    if (!path) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return
      this.log('capture/diary-backfill-state-corrupt', { path, action: 'reset', message: String(error?.message ?? error).slice(0, 200) })
      return
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== BACKFILL_STATE_VERSION) {
      this.log('capture/diary-backfill-state-corrupt', { path, action: 'reset', message: 'invalid state shape' })
      return
    }
    this.state = {
      day: typeof parsed.day === 'string' ? parsed.day : null,
      count: Math.max(0, Math.floor(Number(parsed.count) || 0)),
      lastAt: Number.isFinite(Number(parsed.lastAt)) ? Number(parsed.lastAt) : null,
    }
  }

  _roll(now) {
    const day = localDayKey(now)
    if (this.state.day !== day) {
      this.state.day = day
      this.state.count = 0
    }
    return day
  }

  _persist() {
    const path = this.path()
    if (!path) return
    try {
      writePrivateJsonAtomic(dirname(path), this.file, {
        version: BACKFILL_STATE_VERSION,
        updatedAt: this.now(),
        day: this.state.day,
        count: this.state.count,
        lastAt: this.state.lastAt,
      })
    } catch (error) {
      this.log('capture/diary-backfill-persist-error', { path, message: String(error?.message ?? error).slice(0, 200) })
    }
  }

  snapshot(now = this.now()) {
    this._roll(now)
    return { ...this.state, maxPerDay: this.limits.maxPerDay, minIntervalMs: this.limits.minIntervalMs }
  }

  /** Can one more backfill run at `now`? Pure; does not consume the budget. */
  allow(now = this.now()) {
    const day = this._roll(now)
    const used = this.state.count
    const limit = this.limits.maxPerDay
    const base = { used, limit, day }
    if (used >= limit) {
      return { allowed: false, reason: 'daily_cap', ...base, nextAllowedAt: null, retryAfterMs: null }
    }
    const lastAt = this.state.lastAt
    if (lastAt !== null && now - lastAt < this.limits.minIntervalMs) {
      const nextAllowedAt = lastAt + this.limits.minIntervalMs
      return {
        allowed: false,
        reason: 'min_interval',
        ...base,
        nextAllowedAt,
        retryAfterMs: nextAllowedAt - now,
      }
    }
    return { allowed: true, reason: null, ...base, nextAllowedAt: null, retryAfterMs: 0 }
  }

  /** Record one landed backfill. Returns the new count/limit. */
  record(now = this.now()) {
    const day = this._roll(now)
    this.state.count += 1
    this.state.lastAt = now
    this._persist()
    return { used: this.state.count, limit: this.limits.maxPerDay, day }
  }
}
