/**
 * FR-24 (v0.8 batch 5): read-only observability / health summary + the
 * batch-5 settings bridge (`ui-settings.json`).
 *
 * Everything here is read-only except `writeUiSettings` (used by the 3210
 * settings page). Missing files/tables yield `null` fields so the UI can show
 * "未知" instead of inventing values. No raw memory text leaves this module
 * (goals are shortened to a short sentence; traces/entries only produce
 * counts and timestamps).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { embeddingStatus, resolveEmbedConfig } from './embeddings.mjs'
import { DEFAULT_SLEEP_POLICY, readSleepNoticeSeen, readSleepState, sanitizeSleepReceipt } from './sleep.mjs'
import { estimateTokens, sanitizeContent } from './trust-gate.mjs'
import {
  normalizeRecallCooldownHours, RECALL_COOLDOWN,
  resolveRecallWorkModeEnabled, resolveRecallSessionBudgetChars, resolveRecallPullToolEnabled,
  normalizeRecallSessionBudgetChars, RECALL_SESSION_BUDGET,
} from './recall-governance.mjs'
import { normalizeRecallQualitySettings, resolveRecallQualitySettings } from './recall-quality-gate.mjs'
import { normalizeRelationDisplaySettings, resolveRelationDisplaySettings } from './people-rules.mjs'
import { resolveEmotionMemoryBoost } from './emotion-memory.mjs'
import { resolveModelBudgetLimits } from './budget.mjs'
import { PROCESS_LIMITS, PROCESS_NAMES, readProcessSwitches, processEnabled } from './process-runner.mjs'
import { PROCESSES, registryEntry } from './process-registry.mjs'
import { readHabitSwitch } from './habit-switch.mjs'
import { habitRowSummary } from './habit-strength.mjs'
import { readHeartbeatState } from './heartbeat.mjs'
import { LOCALES, resolveLocale } from './i18n.mjs'
import { normalizeCandidateAutoReviewLevel } from './candidate-auto-review.mjs'
import {
  normalizeWorkspaceSettings, normalizeHintsSettings, normalizeProcessModelSettings,
  resolveWorkspaceEnabled, resolveHintsEnabled, resolveProcessModelGate,
} from './life-switches.mjs'
import { assembleWorkspace } from './process-workspace.mjs'
import { processModelCallsToday, processModelLastOutcome } from './process-model.mjs'
import {
  resolveContextEnabled, resolveContextAutotagEnabled, resolveContextTraceEnabled,
} from './context.mjs'
import {
  normalizeBackgroundModelConfig, resolveBackgroundModel, publicBackgroundModel,
} from './background-model.mjs'

export const UI_SETTINGS_FILE = 'ui-settings.json'
export const UI_SETTINGS_VERSION = 1
export const BACKUP_STATE_FILE = 'backup-policy-state.json'
export const MODEL_BUDGET_FILE = 'model-budget.json'
export const DEFAULT_SELF_STATE_TOKENS = 800
export const DEFAULT_TURN_TAIL_MODE = 'silent'

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readJson(path) {
  try {
    if (!path || !existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return isPlain(parsed) ? parsed : null
  } catch { return null }
}

function normalizeSettings(raw) {
  const input = isPlain(raw) ? raw : {}
  const out = { version: UI_SETTINGS_VERSION }
  const quiet = isPlain(input.quietOrganize) ? input.quietOrganize : {}
  out.quietOrganize = {}
  if (typeof quiet.enabled === 'boolean') out.quietOrganize.enabled = quiet.enabled
  if (Number.isFinite(Number(quiet.noticeSeenAt)) && Number(quiet.noticeSeenAt) > 0) out.quietOrganize.noticeSeenAt = Number(quiet.noticeSeenAt)
  const turnTail = isPlain(input.turnTail) ? input.turnTail : {}
  out.turnTail = {}
  if (['silent', 'transparent', 'off'].includes(turnTail.mode)) out.turnTail.mode = turnTail.mode
  const embed = isPlain(input.embed) ? input.embed : {}
  out.embed = {}
  if (typeof embed.enabled === 'boolean') out.embed.enabled = embed.enabled
  // v1.0 batch 2: context activation switches + one-time auto-tag notice.
  const context = isPlain(input.context) ? input.context : {}
  out.context = {}
  for (const key of ['enabled', 'autotag', 'trace']) {
    if (typeof context[key] === 'boolean') out.context[key] = context[key]
  }
  if (Number.isFinite(Number(context.noticeSeenAt)) && Number(context.noticeSeenAt) > 0) {
    out.context.noticeSeenAt = Number(context.noticeSeenAt)
  }
  // FR-60 §3.2: second-layer habit switch (default true) + notice timestamp.
  const habits = isPlain(input.habits) ? input.habits : {}
  out.habits = {}
  if (typeof habits.enabled === 'boolean') out.habits.enabled = habits.enabled
  if (Number.isFinite(Number(habits.noticeSeenAt)) && Number(habits.noticeSeenAt) > 0) {
    out.habits.noticeSeenAt = Number(habits.noticeSeenAt)
  }
  // FR-56 §4.1: background process model selection (three values, fail closed
  // on invalid input; invalid values are preserved so GET /api/settings can
  // flag `invalid:true` instead of silently rewriting them).
  out.backgroundModel = normalizeBackgroundModelConfig(input.backgroundModel)
  // v2.1: workspace / hints / processModel sections (single validator in
  // life-switches.mjs; always present, empty object when unset).
  out.workspace = normalizeWorkspaceSettings(input.workspace)
  out.hints = normalizeHintsSettings(input.hints)
  out.processModel = normalizeProcessModelSettings(input.processModel)
  // v1.0 batch 5 (FR-50): interface locale (zh default, en fallback). Only the
  // two supported locales are persisted; anything else falls back to default.
  if (typeof input.locale === 'string' && LOCALES.includes(input.locale.trim().toLowerCase())) {
    out.locale = input.locale.trim().toLowerCase()
  }
  // v2.18: candidate auto-review level: off | A | AB (default off, fail closed).
  const autoReview = isPlain(input.candidateAutoReview) ? input.candidateAutoReview : {}
  out.candidateAutoReview = { level: normalizeCandidateAutoReviewLevel(autoReview.level) }
  // v2.19.0: same-id recall cooldown window (hours; 0 = off, default 24).
  const cooldown = isPlain(input.recallCooldown) ? input.recallCooldown : {}
  out.recallCooldown = { hours: normalizeRecallCooldownHours(cooldown.hours) }
  // v2.23.0: recall-quality gates (cue noise / uncertain tier / short-cue floor / near-dup).
  const recallQuality = isPlain(input.recallQuality) ? input.recallQuality : {}
  out.recallQuality = normalizeRecallQualitySettings(recallQuality)
  // v2.68.0: 关系展示设置（普通用户上限 / 初始好感度 / 迟滞 / 专属联结文案）.
  out.relationDisplay = normalizeRelationDisplaySettings(input.relationDisplay)
  // v2.43.0: D5 emotion → memory boost (default off; only affects episode-decay).
  if (typeof input.emotionMemoryBoost === 'boolean') out.emotionMemoryBoost = input.emotionMemoryBoost
  // v2.53.0: 回忆条目「何时 · 在哪 · 在做什么」抬头开关（默认开；false 关）。
  if (typeof input.recallScene === 'boolean') out.recallScene = input.recallScene
  else if (isPlain(input.recallScene) && typeof input.recallScene.enabled === 'boolean') out.recallScene = { enabled: input.recallScene.enabled }
  // v2.57.0: 注入治理 2.0 —— 工作模式（默认开）、每会话字数预算（默认 4000）、拉模式工具（默认关）。
  if (typeof input.recallWorkMode === 'boolean') out.recallWorkMode = input.recallWorkMode
  else if (isPlain(input.recallWorkMode) && typeof input.recallWorkMode.enabled === 'boolean') out.recallWorkMode = { enabled: input.recallWorkMode.enabled }
  out.recallSessionBudgetChars = normalizeRecallSessionBudgetChars(input.recallSessionBudgetChars)
  if (typeof input.recallPullTool === 'boolean') out.recallPullTool = input.recallPullTool
  if (Number.isFinite(Number(input.updatedAt))) out.updatedAt = Number(input.updatedAt)
  return out
}

/** Read `ui-settings.json` under root (missing/corrupt -> empty defaults). */
export function readUiSettings(root) {
  const raw = root ? readJson(join(root, UI_SETTINGS_FILE)) : null
  return normalizeSettings(raw)
}

/** Shallow-merge the known sections and write atomically (0600). */
export function writeUiSettings(root, patch = {}, { now = Date.now() } = {}) {
  if (!root) throw new Error('ui settings root is required')
  const current = readUiSettings(root)
  const next = normalizeSettings({
    ...current,
    quietOrganize: { ...current.quietOrganize, ...(isPlain(patch.quietOrganize) ? patch.quietOrganize : {}) },
    turnTail: { ...current.turnTail, ...(isPlain(patch.turnTail) ? patch.turnTail : {}) },
    embed: { ...current.embed, ...(isPlain(patch.embed) ? patch.embed : {}) },
    context: { ...current.context, ...(isPlain(patch.context) ? patch.context : {}) },
    habits: { ...current.habits, ...(isPlain(patch.habits) ? patch.habits : {}) },
    workspace: { ...current.workspace, ...(isPlain(patch.workspace) ? patch.workspace : {}) },
    hints: { ...current.hints, ...(isPlain(patch.hints) ? patch.hints : {}) },
    processModel: { ...current.processModel, ...(isPlain(patch.processModel) ? patch.processModel : {}) },
    candidateAutoReview: { ...current.candidateAutoReview, ...(isPlain(patch.candidateAutoReview) ? patch.candidateAutoReview : {}) },
    recallCooldown: { ...current.recallCooldown, ...(isPlain(patch.recallCooldown) ? patch.recallCooldown : {}) },
    recallQuality: { ...current.recallQuality, ...(isPlain(patch.recallQuality) ? patch.recallQuality : {}) },
    relationDisplay: { ...current.relationDisplay, ...(isPlain(patch.relationDisplay) ? patch.relationDisplay : {}) },
    // v2.43.0: D5 情绪→记忆权重开关（布尔；只在 episode-decay 生效）.
    ...(patch.emotionMemoryBoost !== undefined ? { emotionMemoryBoost: patch.emotionMemoryBoost } : {}),
    // v2.53.0: 回忆场景/时间抬头开关（布尔或 {enabled}；默认开）.
    ...(patch.recallScene !== undefined
      ? { recallScene: isPlain(patch.recallScene) ? { ...patch.recallScene } : patch.recallScene }
      : {}),
    // v2.57.0: 注入治理三开关.
    ...(patch.recallWorkMode !== undefined
      ? { recallWorkMode: isPlain(patch.recallWorkMode) ? { ...patch.recallWorkMode } : patch.recallWorkMode }
      : {}),
    ...(patch.recallSessionBudgetChars !== undefined ? { recallSessionBudgetChars: patch.recallSessionBudgetChars } : {}),
    ...(patch.recallPullTool !== undefined ? { recallPullTool: patch.recallPullTool } : {}),
    // FR-56: the section is complete as sent (mode + provider/model/notice);
    // replacement keeps stale provider/model from leaking across mode changes.
    ...(patch.backgroundModel !== undefined
      ? { backgroundModel: isPlain(patch.backgroundModel) ? patch.backgroundModel : {} }
      : {}),
    ...(patch.locale !== undefined ? { locale: patch.locale } : {}),
    updatedAt: now,
  })
  const path = join(root, UI_SETTINGS_FILE)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
  return next
}

/**
 * v1.0 batch 5: the 3210 UI locale. Stored `ui-settings.locale` wins; the
 * browser's Accept-Language is only a first-visit suggestion and is never
 * persisted. Unknown values resolve to zh (default).
 */
export function resolveUiLocale({ root = null, settings = null, acceptLanguage = null } = {}) {
  const current = settings ?? (root ? readUiSettings(root) : normalizeSettings({}))
  return resolveLocale(current?.locale, { acceptLanguage })
}

/** Quiet-organize enabled: settings file > capture config > env; null when unset. */
export function resolveQuietOrganizeEnabled({ settings = null, config = null, env = process.env } = {}) {
  const fromSettings = settings?.quietOrganize?.enabled
  if (typeof fromSettings === 'boolean') return fromSettings
  const fromConfig = config?.sleep?.enabled
  if (typeof fromConfig === 'boolean') return fromConfig
  const raw = env?.LIFE_SLEEP_ENABLED
  if (raw === undefined || raw === null || raw === '') return null
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase())
}

/** Local semantic index enabled: settings file > env; default true. */
export function resolveSemanticSearchEnabled({ settings = null, env = process.env } = {}) {
  const fromSettings = settings?.embed?.enabled
  if (typeof fromSettings === 'boolean') return fromSettings
  const raw = env?.LIFE_EMBED_ENABLED
  if (raw === undefined || raw === null || raw === '') return true
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase())
}

export function resolveTurnTailMode({ settings = null, env = process.env } = {}) {
  const fromSettings = settings?.turnTail?.mode
  const raw = ['silent', 'transparent', 'off'].includes(fromSettings)
    ? fromSettings
    : (['silent', 'transparent', 'off'].includes(env?.LIFE_TURN_TAIL_MODE) ? env.LIFE_TURN_TAIL_MODE : DEFAULT_TURN_TAIL_MODE)
  if (raw !== 'off' && String(env?.LIFE_TURN_TAIL_ENABLED ?? '') === '0') return 'off'
  return raw
}

function localDayStart(now) {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function nextQuietWindow(now, quietMinuteOfDay = DEFAULT_SLEEP_POLICY.quietMinuteOfDay) {
  const minute = Number.isFinite(Number(quietMinuteOfDay)) ? Math.max(0, Math.min(1439, Math.trunc(Number(quietMinuteOfDay)))) : 1410
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  const target = date.getTime() + minute * 60 * 1000
  return target > now ? target : target + 24 * 60 * 60 * 1000
}

function backupSummary(root) {
  // B1 (v0.8 audit): capture writes the backup policy state under
  // `<root>/backups/backup-policy-state.json`; reading only `<root>/` made the
  // health summary report "未知" forever in production. Accept both (the root
  // copy is a legacy fallback).
  const state = root
    ? (readJson(join(root, 'backups', BACKUP_STATE_FILE)) ?? readJson(join(root, BACKUP_STATE_FILE)))
    : null
  if (!state) return { lastAt: null, ok: null, consecutiveFailures: null, encrypted: null }
  const runs = Array.isArray(state.runs) ? state.runs : []
  // B14 (v0.8 audit): runs are stored newest-first (`unshift`); the latest run
  // is runs[0], not the last element.
  const lastRun = runs.length > 0 && isPlain(runs[0]) ? runs[0] : null
  const lastAt = Number(state.lastSuccessAt ?? state.lastAttemptAt ?? lastRun?.finishedAt ?? lastRun?.at)
  const failures = Number.isFinite(Number(state.consecutiveFailures)) ? Number(state.consecutiveFailures) : 0
  const encrypted = typeof lastRun?.encrypted === 'boolean' ? lastRun.encrypted
    : (typeof state.encrypted === 'boolean' ? state.encrypted : null)
  return {
    lastAt: Number.isFinite(lastAt) && lastAt > 0 ? lastAt : null,
    ok: state.lastSuccessAt != null ? failures === 0 : null,
    consecutiveFailures: failures,
    encrypted,
  }
}

function budgetSummary(root, now) {
  const state = root ? readJson(join(root, MODEL_BUDGET_FILE)) : null
  if (!state) return { date: null, calls: null, estTokens: null, cap: null, byScope: null, localEmbed: null }
  const entries = Array.isArray(state.entries) ? state.entries.filter(isPlain) : []
  const cutoff = now - 24 * 60 * 60 * 1000
  const window = entries.filter((entry) => Number(entry.at) > cutoff)
  const byScope = {}
  let estTokens = 0
  for (const entry of window) {
    const phase = String(entry.phase ?? 'unknown')
    byScope[phase] = (byScope[phase] ?? 0) + 1
    estTokens += Math.max(0, Number(entry.tokens) || 0)
  }
  const date = (() => {
    const d = new Date(now)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  })()
  // B7 (v0.8 audit): the 24h call cap is the same limit the budget uses
  // (env LIFE_MODEL_BUDGET_MAX_CALLS / resolveModelBudgetLimits), never a
  // hardcoded 300.
  const limits = (() => {
    try { return resolveModelBudgetLimits({}, process.env).maxCalls } catch { return null }
  })()
  const localEmbed = isPlain(state.local?.embed)
    ? { date: state.local.embed.date ?? null, rows: Number(state.local.embed.rows) || 0, cap: Number(state.local.embed.cap) || 2000 }
    : null
  return {
    date,
    calls: window.length,
    estTokens,
    cap: limits,
    byScope,
    localEmbed,
  }
}

function leaseSummary(store, now) {
  try {
    const row = store.db.prepare('SELECT epoch, lease_id, expires_at FROM writer_lease WHERE slot = 1').get()
    if (!row) return { epoch: null, ok: null }
    return {
      epoch: Number(row.epoch) || 0,
      ok: Boolean(row.lease_id) && Number(row.expires_at) > now,
    }
  } catch { return { epoch: null, ok: null } }
}

function traceSummary(store, now) {
  let today = null
  let last = null
  let pendingAudit = null
  try {
    const start = localDayStart(now)
    const row = store.db.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM recall_traces WHERE created_at >= ?').get(start)
    today = Number(row?.n) || 0
    const latest = store.db.prepare('SELECT MAX(created_at) AS last FROM recall_traces').get()
    last = Number(latest?.last) > 0 ? Number(latest.last) : null
  } catch { today = null; last = null }
  try {
    if (typeof store.listConsolidationRetries === 'function') {
      const rows = store.listConsolidationRetries('default', 'pending')
      pendingAudit = Array.isArray(rows) ? rows.length : 0
    }
  } catch { pendingAudit = null }
  return { today, last, pendingAudit }
}

function sleepSummary(store, root, subjectId, now, settings, env) {
  const cached = root ? readSleepState(root) : { exists: false, corrupt: false, state: null }
  const state = cached?.state ?? {}
  let lastRunAt = Number(state.lastAttemptAt) > 0 ? Number(state.lastAttemptAt) : null
  let lastStatus = state.lastStatus ?? null
  let noticeSeen = false
  try {
    noticeSeen = readSleepNoticeSeen(store, subjectId, { root }).seen === true
  } catch { noticeSeen = false }
  const configNoticeAt = Number(settings?.quietOrganize?.noticeSeenAt ?? 0)
  if (Number.isFinite(configNoticeAt) && configNoticeAt > 0) noticeSeen = true
  let cursor = isPlain(state.cursor) ? state.cursor : null
  let consecutiveFailures = Number.isFinite(Number(state.consecutiveFailures)) ? Number(state.consecutiveFailures) : null
  let watermark = null
  let receipt = null
  try {
    const page = typeof store.listSleepRuns === 'function'
      ? store.listSleepRuns(subjectId, { limit: 1, offset: 0 })
      : { items: [] }
    const row = page.items?.[0] ?? null
    receipt = row ? sanitizeSleepReceipt(row) : null
    if (receipt) {
      lastRunAt = Number(receipt.finishedAt ?? receipt.startedAt ?? lastRunAt) || lastRunAt
      lastStatus = lastStatus ?? receipt.status ?? null
      watermark = receipt.watermarkAfter ?? null
      cursor = isPlain(receipt.cursor) && Object.keys(receipt.cursor).length > 0 ? receipt.cursor : cursor
    }
  } catch { receipt = null }
  if (watermark === null) {
    try {
      const wm = store.db.prepare("SELECT * FROM sleep_watermarks WHERE subject_id = ? LIMIT 1").get(subjectId)
      if (wm) watermark = wm.watermark_ts ?? null
    } catch { watermark = null }
  }
  const quietMinute = (() => {
    const raw = env?.LIFE_SLEEP_QUIET_MINUTE_OF_DAY
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 && n < 1440 ? Math.trunc(n) : DEFAULT_SLEEP_POLICY.quietMinuteOfDay
  })()
  return {
    lastRunAt,
    lastStatus,
    watermark,
    cursor,
    nextWindow: nextQuietWindow(now, quietMinute),
    consecutiveFailures,
    noticeSeen,
    receipt: receipt ? {
      runId: receipt.runId,
      status: receipt.status,
      newKept: Number(receipt.decisions?.applied?.add ?? receipt.newIds?.length ?? 0) || 0,
      archived: Number(receipt.decisions?.applied?.archive ?? 0) || 0,
      finishedAt: receipt.finishedAt ?? null,
    } : null,
  }
}

function embedSummary(store, config, env, settings) {
  const resolved = resolveEmbedConfig(env, config?.embed && isPlain(config.embed) ? config.embed : {})
  const model = resolved.model
  const dim = resolved.dim
  let status = null
  let coverage = null
  let lastError = null
  try {
    const info = embeddingStatus(store, { model, dim })
    status = info.status ?? null
    coverage = info.coverage === null || info.coverage === undefined ? null : Number(info.coverage)
    lastError = info.lastError ?? null
  } catch { status = null }
  return {
    model: model ?? null,
    dim: dim ?? null,
    coverage,
    status,
    lastError,
    enabled: resolveSemanticSearchEnabled({ settings, env }),
  }
}

function goalItems(store, subjectId, now) {
  try {
    const page = store.listMemoryEntries(subjectId, { status: 'active', kind: 'goal', limit: 100, offset: 0 })
    const items = []
    for (const row of page.items ?? []) {
      const validTo = row.valid_to === null || row.valid_to === undefined ? null : Number(row.valid_to)
      if (validTo !== null && Number.isFinite(validTo) && validTo <= now) continue
      const clean = sanitizeContent(row.content)
      items.push({
        id: row.id,
        content: clean.length > 60 ? `${clean.slice(0, 60)}…` : clean,
        valid_to: validTo,
        truncated: clean.length > 60,
      })
      if (items.length >= 2) break
    }
    return { items, total: page.total ?? items.length }
  } catch { return { items: [], total: null } }
}

function quietOrganizeSummary(sleep, settings, env) {
  const last = sleep.receipt ?? null
  return {
    lastRunAt: last?.finishedAt ?? sleep.lastRunAt ?? null,
    lastStatus: last?.status ?? sleep.lastStatus ?? null,
    newKept: last ? last.newKept : null,
    archived: last ? last.archived : null,
    status: sleep.lastStatus ?? last?.status ?? null,
    enabled: resolveQuietOrganizeEnabled({ settings, env }),
  }
}

/**
 * v0.9 NFR-18: process runner visibility. Missing state rows are `null`
 * (rendered as "未知"); nothing here returns raw input/output text or ids.
 */
function processSummary(store, root, subjectId, env) {
  let switches = { processes: null, heartbeat: null, usedWriteback: null, perProcess: null, sources: null, corrupt: false }
  try {
    const resolved = readProcessSwitches({ root, env })
    switches = {
      processes: resolved.processes,
      heartbeat: resolved.heartbeat,
      usedWriteback: resolved.usedWriteback,
      perProcess: resolved.perProcess ?? null,
      sources: resolved.sources,
      corrupt: resolved.corrupt === true,
    }
  } catch { /* unreadable switch file: keep null (未知) */ }
  let habitEnabled = null
  try { habitEnabled = readHabitSwitch({ root, env }).enabled } catch { habitEnabled = null }
  const items = PROCESS_NAMES.map((process) => {
    const entry = registryEntry(process)
    let enabled = null
    try {
      enabled = switches.processes === null
        ? null
        : processEnabled(process, {
          processes: switches.processes,
          perProcess: switches.perProcess ?? {},
        }, process === 'habit' ? habitEnabled : undefined)
    } catch { enabled = null }
    return {
      process,
      processVersion: entry?.version ?? null,
      enabled,
      lastRunAt: null,
      lastStatus: null,
      paused: null,
      consecutiveFailures: null,
    }
  })
  try {
    const rows = store.db.prepare('SELECT process, last_run_at, last_status, consecutive_failures, paused FROM process_state WHERE subject_id = ?').all(subjectId)
    const byProcess = new Map(rows.map((row) => [row.process, row]))
    for (const item of items) {
      const row = byProcess.get(item.process)
      if (!row) continue
      item.lastRunAt = Number.isFinite(Number(row.last_run_at)) && Number(row.last_run_at) > 0 ? Number(row.last_run_at) : null
      item.lastStatus = row.last_status ?? null
      item.paused = Number(row.paused) === 1
      item.consecutiveFailures = Number(row.consecutive_failures) || 0
    }
  } catch { /* process_state not migrated yet: every item stays 未知 */ }
  return {
    enabled: switches.processes,
    perProcess: switches.perProcess,
    sources: switches.sources,
    corrupt: switches.corrupt,
    items,
    // Declared-only entries are visible by name/version and report that their
    // gate is the pre-existing one (never the `processes` switch).
    declared: PROCESSES.filter((entry) => entry.kind === 'declared').map((entry) => ({
      process: entry.id, processVersion: entry.version, kind: 'declared', gate: 'existing', enabled: null,
    })),
  }
}

function heartbeatSummary(store, root, subjectId, env, now) {
  let enabled = null
  try { enabled = readProcessSwitches({ root, env }).heartbeat } catch { enabled = null }
  const bucketMs = Number(PROCESS_LIMITS.bucketMs) || 300000
  const nextBucket = (Math.floor(now / bucketMs) + 1) * bucketMs
  let lastTickAt = null
  let ok = null
  try {
    const meta = store.db.prepare('SELECT last_tick_at, last_tick_outcome FROM wake_scheduler_meta WHERE subject_id = ?').get(subjectId)
    if (meta && Number.isFinite(Number(meta.last_tick_at)) && Number(meta.last_tick_at) > 0) {
      lastTickAt = Number(meta.last_tick_at)
      const outcome = String(meta.last_tick_outcome ?? '')
      ok = ['ok', 'succeeded', 'completed', 'done', 'no_work'].includes(outcome)
        ? true
        : (['failed', 'error'].includes(outcome) ? false : null)
    }
  } catch { /* wake scheduler tables are lazy-created: unknown */ }
  // FR-37: the heartbeat failure counter/pause lives in heartbeat-state.json.
  // A missed tick never advances the meta outcome, so the state file is the
  // authoritative "unhealthy" signal; missing/corrupt file stays unknown.
  let paused = null
  let consecutiveFailures = null
  try {
    const cached = root ? readHeartbeatState(root) : { state: {} }
    const state = cached?.corrupt ? {} : (cached?.state ?? {})
    if (Number.isFinite(Number(state.consecutiveFailures))) consecutiveFailures = Number(state.consecutiveFailures) || 0
    if (typeof state.paused === 'boolean') paused = state.paused
    if (paused === true || (consecutiveFailures !== null && consecutiveFailures > 0)) ok = false
  } catch { /* state file unreadable: leave unknown */ }
  return { enabled, lastTickAt, ok, nextBucket, paused, consecutiveFailures }
}

/**
 * FR-38: read-only "shadow habits" view. Text-free: no cue/action text, no
 * bare row id (opaque handle only). The owner-facing labelled list lives on
 * the settings page; observability only reports counts/strength/timestamps.
 */
function habitSummary(store, subjectId, { root = null, env = process.env, now = Date.now() } = {}) {
  const label = '影子习惯（仅记录）'
  let rows = []
  try {
    rows = store.db.prepare(`SELECT id, cue, action, result, strength, use_count, success_count, failure_count, corrected_count,
      last_outcome, last_outcome_at, last_used_at, updated_at
      FROM habit_patterns WHERE subject_id = ? ORDER BY strength DESC, last_used_at DESC`).all(subjectId)
  } catch {
    return { label, readonly: true, total: null, enabled: null, lastRun: null, noiseSkipped: null, items: [] }
  }
  const items = rows.slice(0, 50).map((row, index) => {
    const safe = habitRowSummary(row)
    return {
      handle: `habit-shadow-${index + 1}`,
      strength: safe.strength,
      useCount: safe.useCount,
      successCount: safe.successCount,
      failureCount: safe.failureCount,
      correctedCount: safe.correctedCount,
      state: safe.evidenceState,
      evidenceCount: safe.evidenceCount,
      lastOutcome: safe.lastOutcome,
      lastOutcomeAt: safe.lastOutcomeAt,
      lastUsedAt: safe.lastUsedAt,
      updatedAt: row.updated_at ?? null,
    }
  })
  let enabled = null
  try {
    const switches = readProcessSwitches({ root, env })
    enabled = processEnabled('habit', switches, readHabitSwitch({ root, env }).enabled)
  } catch { enabled = null }
  let lastRun = null
  let noiseSkipped = null
  try {
    const run = store.db.prepare(`SELECT status, finished_at, output_json FROM process_runs
      WHERE process = 'habit' AND subject_id = ? ORDER BY finished_at DESC LIMIT 1`).get(subjectId)
    if (run) {
      lastRun = { status: run.status ?? null, finishedAt: run.finished_at ?? null }
      try {
        const receipt = JSON.parse(run.output_json ?? '{}')
        if (receipt && typeof receipt === 'object' && Number.isFinite(Number(receipt.noiseSkipped))) {
          noiseSkipped = Number(receipt.noiseSkipped)
        }
      } catch { noiseSkipped = null }
    }
  } catch { lastRun = null; noiseSkipped = null }
  return { label, readonly: true, total: rows.length, enabled, lastRun, noiseSkipped, items }
}

function usageSignalSummary(store, root, env, now) {
  let writebackEnabled = null
  try { writebackEnabled = readProcessSwitches({ root, env }).usedWriteback } catch { writebackEnabled = null }
  let signalsToday = null
  try {
    const row = store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE usage_signal_count > 0 AND last_usage_signal_at >= ?').get(localDayStart(now))
    signalsToday = Number(row?.n) || 0
  } catch { signalsToday = null }
  return { writebackEnabled, signalsToday }
}

/**
 * FR-56 §4.4: background-model observability. `current` is `follow-main`,
 * `off` or `<provider>/<model>`; `follow-main` also carries `resolved`
 * (the plugin config main chain). Audit rows are projected onto a fixed
 * field whitelist (no message text, no prompt, no secret).
 */
function backgroundModelSummary(store, root, subjectId, env, config, settings) {
  let resolution
  try {
    resolution = resolveBackgroundModel({
      settings: settings ?? (root ? readUiSettings(root) : null), env, config, root,
    })
  } catch {
    resolution = resolveBackgroundModel({ settings: { backgroundModel: { mode: '' } }, env: {}, config, root })
  }
  let lastSwitch = null
  let lastError = resolution.invalid ? { at: null, code: resolution.code } : null
  try {
    if (store?.db?.prepare) {
      const sw = store.db.prepare(
        `SELECT payload_json, created_at FROM audit_log
         WHERE subject_id = ? AND event = 'background_model_changed'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(subjectId)
      if (sw) {
        let payload = {}
        try { payload = JSON.parse(sw.payload_json ?? '{}') } catch {}
        lastSwitch = {
          at: sw.created_at ?? null,
          from: typeof payload.from === 'string' ? payload.from : null,
          to: typeof payload.to === 'string' ? payload.to : null,
          provider: typeof payload.provider === 'string' ? payload.provider : null,
          model: typeof payload.model === 'string' ? payload.model : null,
          noticeSeen: payload.noticeSeen === true,
        }
      }
      const err = store.db.prepare(
        `SELECT payload_json, created_at FROM audit_log
         WHERE subject_id = ? AND event = 'background_model_invalid'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(subjectId)
      if (err) {
        let payload = {}
        try { payload = JSON.parse(err.payload_json ?? '{}') } catch {}
        lastError = {
          at: err.created_at ?? null,
          code: typeof payload.code === 'string' ? payload.code : 'BACKGROUND_MODEL_INVALID',
        }
      }
    }
  } catch { /* partial schema: leave nulls */ }
  let processModelGate
  try {
    processModelGate = resolveProcessModelGate({ root, env, model: resolution })
  } catch {
    processModelGate = { enabled: false, noticeSeen: false, source: 'default', corrupt: false, skipped: 'skipped_disabled' }
  }
  return {
    current: resolution.current,
    resolved: resolution.resolved ?? null,
    invalid: resolution.invalid === true,
    source: resolution.source,
    lastSwitch,
    lastError,
    // v2.1 NFR-33 / v2.2 §4.7: the FR-63 switch shape + per-process opt-in,
    // today's counted process calls and the latest process-call outcome.
    processModel: {
      enabled: processModelGate.enabled === true,
      noticeSeen: processModelGate.noticeSeen === true,
      perProcess: {
        narrative: processModelGate.perProcess?.narrative === true,
        metacognition: processModelGate.perProcess?.metacognition === true,
      },
      callsToday: (() => {
        try { return processModelCallsToday({ store, subjectId }) } catch { return null }
      })(),
      lastOutcome: (() => {
        try { return processModelLastOutcome({ store, subjectId }) } catch { return null }
      })(),
    },
  }
}

/**
 * v2.1 NFR-33: workspace read-model counts (never any item text). Uses the
 * same assembly as GET /api/workspace so the two views cannot disagree.
 */
function workspaceSummary(store, root, subjectId, env, now) {
  try {
    const result = assembleWorkspace({ store, root, subjectId, now, env })
    if (result.enabled !== true) {
      return { enabled: false, total: null, byKind: null, conflictsOpen: null }
    }
    const byKind = {}
    for (const item of result.items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1
    return {
      enabled: true,
      total: result.items.length,
      byKind,
      conflictsOpen: Number(result.conflictsOpen) || 0,
    }
  } catch {
    return { enabled: null, total: null, byKind: null, conflictsOpen: null }
  }
}

/**
 * NFR-26: document source counts only. `docs{count}` never carries a
 * "recallable" flag — documents are not a recall source (FR-53 withdrawn),
 * and no document title/body/row id leaves this summary.
 */
function docsSummary(store, subjectId) {
  try {
    const row = store.db.prepare(
      "SELECT COUNT(*) AS n FROM documents WHERE subject_id = ? AND status IN ('draft', 'active')",
    ).get(subjectId)
    return { count: Number(row?.n) || 0 }
  } catch { return { count: null } }
}

function graphExtractionEnabledFrom(root, settings, env) {
  if (typeof settings?.graphExtraction?.enabled === 'boolean') return settings.graphExtraction.enabled
  // v1.0 batch 4: the owner switch lives in graph-extraction-state.json next
  // to its one-time disclosure (not in ui-settings; ui-settings shape is
  // unchanged on purpose).
  const state = root ? readJson(join(root, 'graph-extraction-state.json')) : null
  if (typeof state?.enabled === 'boolean') return state.enabled
  const raw = env?.LIFE_GRAPH_EXTRACTION_ENABLED
  if (raw === undefined || raw === null || raw === '') return false
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase())
}

function graphExtractionBudget(root, env, now) {
  const cap = resolveModelBudgetLimits({}, env).maxGraphExtractCallsPerDay
  let used = null
  if (root) {
    const raw = readJson(join(root, MODEL_BUDGET_FILE))
    if (raw && Array.isArray(raw.entries)) {
      const today = new Date(now)
      const dayKey = (entry) => {
        const at = Number(entry?.at)
        if (!Number.isFinite(at)) return null
        const d = new Date(at)
        return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
      }
      const key = `${today.getFullYear()}-${today.getMonth()}-${today.getDate()}`
      used = raw.entries.filter((entry) => entry && entry.phase === 'graph_extract' && dayKey(entry) === key).length
    }
  }
  return { phase: 'graph_extract', window: 'day', used, cap }
}

function graphDisclosureSummary(store, root, subjectId) {
  const stateFile = root ? readJson(join(root, 'graph-extraction-state.json')) : null
  const stateSeen = Number(stateFile?.noticeSeenAt) > 0
  const provider = typeof stateFile?.provider === 'string' ? stateFile.provider : null
  const model = typeof stateFile?.model === 'string' ? stateFile.model : null
  let auditSeen = false
  try {
    const rows = store.db.prepare(
      "SELECT payload_json FROM audit_log WHERE subject_id = ? AND event = 'graph_extraction_disclosure_seen' ORDER BY created_at DESC LIMIT 20",
    ).all(subjectId)
    auditSeen = rows.some((row) => {
      try {
        const payload = JSON.parse(row.payload_json ?? '{}')
        return (payload.provider ?? null) === provider && (payload.model ?? null) === model
      } catch { return false }
    })
  } catch { auditSeen = false }
  return { seen: stateSeen && auditSeen, seenAt: stateSeen ? Number(stateFile.noticeSeenAt) : null, provider, model }
}

/**
 * FR-48 / FR-54: graph health summary. Confirmed entities/edges only, counts
 * and timestamps only — no candidate payload, no memory/document text and no
 * bare row ids. Missing tables/files yield null ("未知" in the UI).
 */
function graphSummary(store, root, subjectId, env, settings, now) {
  let entities = null
  let confirmedEdges = null
  let pending = null
  let lastRun = null
  try {
    entities = Number(store.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE subject_id = ? AND status = 'confirmed'").get(subjectId)?.n) || 0
    confirmedEdges = Number(store.db.prepare("SELECT COUNT(*) AS n FROM relations WHERE subject_id = ? AND status = 'confirmed'").get(subjectId)?.n) || 0
    pending = Number(store.db.prepare("SELECT COUNT(*) AS n FROM graph_extraction_candidates WHERE subject_id = ? AND status = 'proposed'").get(subjectId)?.n) || 0
    const last = store.db.prepare(
      'SELECT status, trigger, started_at, finished_at, tokens FROM graph_extraction_runs WHERE subject_id = ? ORDER BY started_at DESC, id DESC LIMIT 1',
    ).get(subjectId)
    if (last) {
      lastRun = {
        status: last.status ?? null,
        trigger: last.trigger ?? null,
        startedAt: last.started_at ?? null,
        finishedAt: last.finished_at ?? null,
        tokens: Number(last.tokens) || 0,
      }
    }
  } catch { /* partial schema: leave nulls */ }
  return {
    entities,
    confirmedEdges,
    extraction: {
      enabled: graphExtractionEnabledFrom(root, settings, env),
      pending,
      lastRun,
      budget: graphExtractionBudget(root, env, now),
      disclosure: graphDisclosureSummary(store, root, subjectId),
    },
  }
}

/**
 * NFR-26: context activation health. Counts and timestamps only — never tag
 * values, guard ids, query text or trace payloads. Missing tables/files leave
 * `null` ("未知" in the UI).
 */
function contextSummary(store, root, subjectId, env, settings, now) {
  let tagsCount = null
  let guardsCount = null
  let lastApplied = null
  let lastDegrade = null
  try {
    tagsCount = Number(store.db.prepare(
      "SELECT COUNT(*) AS n FROM context_tags WHERE subject_id = ? AND state = 'active'",
    ).get(subjectId)?.n) || 0
  } catch { tagsCount = null }
  try {
    guardsCount = Number(store.db.prepare(
      'SELECT COUNT(*) AS n FROM recall_guards WHERE subject_id = ? AND revoked_at IS NULL',
    ).get(subjectId)?.n) || 0
  } catch { guardsCount = null }
  try {
    const rows = store.db.prepare(
      "SELECT trace_json, created_at FROM recall_traces WHERE trace_json IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 50",
    ).all()
    for (const row of rows) {
      let trace = null
      try { trace = JSON.parse(row.trace_json) } catch { continue }
      const ctx = trace?.context
      if (!ctx || typeof ctx !== 'object') continue
      const at = Number(row.created_at) > 0 ? Number(row.created_at) : null
      if (ctx.applied === true && lastApplied === null) lastApplied = at
      if (ctx.applied === false && typeof ctx.reason === 'string' && ctx.reason !== 'disabled' && lastDegrade === null) {
        lastDegrade = { at, reason: ctx.reason }
      }
      if (lastApplied !== null && lastDegrade !== null) break
    }
  } catch { /* partial schema: leave nulls */ }
  return {
    enabled: resolveContextEnabled({ settings, env }),
    tagsCount,
    guardsCount,
    lastApplied,
    lastDegrade,
  }
}

/**
 * Aggregate the health summary for GET /api/observability.
 * @returns {object} read-only summary; every missing source is `null`.
 */
export function computeObservability(store, {
  root = null, now = Date.now(), subjectId = 'default', env = process.env, config = {},
} = {}) {
  const settings = root ? readUiSettings(root) : normalizeSettings({})
  const sleep = sleepSummary(store, root, subjectId, now, settings, env)
  const selfState = (() => {
    try {
      const latest = typeof store.latestSelfState === 'function' ? store.latestSelfState(subjectId) : null
      const text = latest?.text ?? latest?.content ?? null
      const capRaw = Number(env?.LIFE_SELF_STATE_MAX_TOKENS)
      const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.trunc(capRaw) : DEFAULT_SELF_STATE_TOKENS
      return { tokens: text === null ? null : estimateTokens(text), cap }
    } catch { return { tokens: null, cap: DEFAULT_SELF_STATE_TOKENS } }
  })()
  return {
    ok: true,
    subjectId,
    now,
    backup: backupSummary(root),
    budget: budgetSummary(root, now),
    selfState,
    traces: traceSummary(store, now),
    lease: leaseSummary(store, now),
    sleep,
    embed: embedSummary(store, config, env, settings),
    quietOrganize: quietOrganizeSummary(sleep, settings, env),
    processes: processSummary(store, root, subjectId, env),
    heartbeat: heartbeatSummary(store, root, subjectId, env, now),
    usageSignal: usageSignalSummary(store, root, env, now),
    habits: habitSummary(store, subjectId, { root, env, now }),
    model: backgroundModelSummary(store, root, subjectId, env, config, settings),
    docs: docsSummary(store, subjectId),
    graph: graphSummary(store, root, subjectId, env, settings, now),
    context: contextSummary(store, root, subjectId, env, settings, now),
    workspace: workspaceSummary(store, root, subjectId, env, now),
    goals: goalItems(store, subjectId, now),
    turnTail: { mode: resolveTurnTailMode({ settings, env }) },
    settings,
  }
}

/** Sanitized public settings view for GET /api/settings (no filesystem paths). */
export function publicSettings(root, { env = process.env, config = {} } = {}) {
  const settings = root ? readUiSettings(root) : normalizeSettings({})
  const graphState = root ? readJson(join(root, 'graph-extraction-state.json')) : null
  const graphNoticeSeenAt = Number(graphState?.noticeSeenAt) > 0 ? Number(graphState.noticeSeenAt) : null
  return {
    locale: resolveLocale(settings.locale),
    quietOrganize: {
      enabled: resolveQuietOrganizeEnabled({ settings, config, env }),
      noticeSeen: (() => {
        try { return null } catch { return null }
      })(),
      noticeSeenAt: settings.quietOrganize?.noticeSeenAt ?? null,
    },
    turnTail: { mode: resolveTurnTailMode({ settings, env }) },
    embed: { enabled: resolveSemanticSearchEnabled({ settings, env }) },
    graphExtraction: {
      enabled: graphExtractionEnabledFrom(root, settings, env),
      noticeSeenAt: graphNoticeSeenAt,
      provider: typeof graphState?.provider === 'string' ? graphState.provider : null,
      model: typeof graphState?.model === 'string' ? graphState.model : null,
    },
    context: {
      enabled: resolveContextEnabled({ settings, env }),
      autotag: resolveContextAutotagEnabled({ settings, env }),
      noticeSeenAt: settings.context?.noticeSeenAt ?? null,
      trace: resolveContextTraceEnabled({ settings, env }),
    },
    habits: {
      enabled: (() => {
        try {
          const fromSettings = settings?.habits?.enabled
          if (typeof fromSettings === 'boolean') return fromSettings
          const raw = env?.LIFE_HABIT_ENABLED
          if (raw !== undefined && raw !== null && raw !== '') {
            return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase())
          }
          return true
        } catch { return true }
      })(),
      noticeSeenAt: settings.habits?.noticeSeenAt ?? null,
    },
    // FR-56 §4.1: three-value background process model selection. Invalid
    // selections are reported (`invalid:true`, effective mode `off`) instead
    // of being silently rewritten.
    backgroundModel: publicBackgroundModel(resolveBackgroundModel({ settings, env, config, root })),
    // v2.1 §4.4: three new switches. Effective views, defaults all false.
    workspace: (() => {
      const view = resolveWorkspaceEnabled({ root, env })
      return { enabled: view.enabled, source: view.source, corrupt: view.corrupt }
    })(),
    hints: (() => {
      const view = resolveHintsEnabled({ root, env })
      return {
        enabled: view.enabled,
        stored: view.stored,
        noticeSeenAt: view.noticeSeenAt,
        noticeSeen: view.noticeSeen,
        source: view.source,
        corrupt: view.corrupt,
      }
    })(),
    processModel: (() => {
      // v2.1.1 §4.4/§5.1: effective view for the FR-63 switch. The background
      // model resolution is passed so the disclosure fingerprint can be
      // compared with the current (provider, model) target.
      const resolution = resolveBackgroundModel({ settings, env, config, root })
      const view = resolveProcessModelGate({ root, env, settings, model: resolution })
      return {
        enabled: view.enabled,
        perProcess: {
          narrative: view.perProcess?.narrative === true,
          metacognition: view.perProcess?.metacognition === true,
        },
        noticeSeenAt: view.noticeSeenAt,
        noticeSeen: view.noticeSeen,
        fingerprint: view.noticeFingerprint,
        provider: view.provider,
        model: view.model,
        skipped: view.skipped,
        source: view.source,
        corrupt: view.corrupt,
      }
    })(),
    // v2.18: candidate auto-review level (off | A | AB).
    candidateAutoReview: { level: settings.candidateAutoReview?.level ?? 'off' },
    // v2.19.0: same-id recall cooldown window (hours; 0 = off).
    recallCooldown: { hours: settings.recallCooldown?.hours ?? RECALL_COOLDOWN.defaultHours },
    // v2.23.0: recall-quality gates (effective view; env override wins).
    recallQuality: resolveRecallQualitySettings(settings.recallQuality ?? null, env),
    // v2.68.0: 关系展示设置（有效视图；env 覆盖 wins）.
    relationDisplay: resolveRelationDisplaySettings(settings.relationDisplay ?? null, env),
    // v2.43.0: D5 emotion → memory boost (effective view; env override wins).
    emotionMemoryBoost: resolveEmotionMemoryBoost(settings, env),
    // v2.57.0: 注入治理 2.0 —— 工作模式 / 每会话字数预算 / 拉模式工具（有效视图，env 优先）.
    recallGovernance: {
      workMode: resolveRecallWorkModeEnabled({ settings, env }),
      sessionBudgetChars: resolveRecallSessionBudgetChars({ settings, env }),
      windowHours: RECALL_SESSION_BUDGET.windowHours,
      pullTool: resolveRecallPullToolEnabled({ settings, env }),
    },
  }
}
