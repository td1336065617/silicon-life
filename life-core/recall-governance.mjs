/**
 * recall-governance.mjs — v2.19.0 注入治理（同 id 冷却 + 纠正后降权）.
 *
 * Two deterministic, read-only helpers used by the recall path:
 *
 *  1) same-id cooldown — an id that reached the prompt (`recall_traces.injected`)
 *     inside the last `hours` is filtered out before the trust gate, so one
 *     memory cannot be shoved into every turn. The window lives in
 *     `ui-settings.json` (`recallCooldown.hours`, default 24, 0 = off) with the
 *     env override `LIFE_RECALL_COOLDOWN_HOURS`. The anchor is a wall-clock
 *     window (not "last K turns"): it is stable across restarts, independent
 *     of how chatty a session is, and easy to explain to the owner. A repeated
 *     question inside the window is still cooled — the answer from the first
 *     turn is already in the conversation context; the cooldown only stops the
 *     same memory being re-injected turn after turn.
 *  2) correction down-weight — episodes that have a row in
 *     `episode_corrections` get `hybridScore * 0.5` and are tagged `corrected`
 *     (`trust-gate` then stamps them `uncertain`, so they render as "模糊可能
 *     记混" and sink in the ranking). The row is still recallable on purpose:
 *     the correction record is how a wrong memory is re-read, not erased.
 *
 * Everything is best effort: a missing table/column (older schema) yields an
 * empty set instead of throwing.
 */

export const RECALL_COOLDOWN = Object.freeze({
  defaultHours: 24,
  maxHours: 168,
  envKey: 'LIFE_RECALL_COOLDOWN_HOURS',
})

export const RECALL_CORRECTION = Object.freeze({ downweight: 0.5 })

/** 0..168 h; invalid/missing → default (24). 0 means "off". */
export function normalizeRecallCooldownHours(value) {
  if (value === undefined || value === null || value === '') return RECALL_COOLDOWN.defaultHours
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return RECALL_COOLDOWN.defaultHours
  return Math.min(RECALL_COOLDOWN.maxHours, Math.round(n))
}

/** Settings section wins unless the env override is a valid number (>= 0). */
export function resolveRecallCooldownHours(section = null, env = process.env) {
  const raw = env?.[RECALL_COOLDOWN.envKey]
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return Math.min(RECALL_COOLDOWN.maxHours, Math.round(n))
  }
  const hours = section && typeof section === 'object' ? section.hours : undefined
  return normalizeRecallCooldownHours(hours)
}

/**
 * Ids injected inside the window (>= sinceMs), across recall traces of one
 * subject. v2.36.0: pass `sessionId` to scope the window to ONE conversation
 * (the cool-down is "same chat" by wall clock); omitting it keeps the old
 * subject-wide behaviour for callers that do not know their session. Reads the
 * stored trace (v5 `injected` stage); malformed rows are skipped, never thrown.
 *
 * @param {import('node:sqlite').DatabaseSync | null} db
 * @param {{subjectId?: string|null, sessionId?: string|null, sinceMs?: number, excludeTraceId?: string|null}} options
 * @returns {Set<string>}
 */
export function injectedWithinWindow(db, { subjectId = null, sessionId = null, sinceMs, excludeTraceId = null } = {}) {
  const out = new Set()
  const since = Number(sinceMs)
  if (!db || !Number.isFinite(since)) return out
  try {
    const clauses = ['created_at >= ?']
    const params = [since]
    if (subjectId) { clauses.push('subject_id = ?'); params.push(subjectId) }
    if (sessionId) { clauses.push('session_id = ?'); params.push(sessionId) }
    const rows = db.prepare(`SELECT id, trace_json FROM recall_traces WHERE ${clauses.join(' AND ')}`).all(...params)
    for (const row of rows) {
      if (excludeTraceId && row.id === excludeTraceId) continue
      let trace = null
      try { trace = JSON.parse(row.trace_json ?? 'null') } catch { continue }
      for (const item of Array.isArray(trace?.injected) ? trace.injected : []) {
        if (item && typeof item.id === 'string' && item.id.length > 0) out.add(item.id)
      }
    }
  } catch { /* partial schema */ }
  return out
}

/**
 * v2.66.0 冷却高相似覆盖用：同窗口内每个 id 被注入过的 trace 次数
 * （`excludeTraceId` 排除当前 trace）。返回 Map<id, count>；读失败退回空 Map。
 */
export function injectedCountsWithinWindow(db, { subjectId = null, sessionId = null, sinceMs, excludeTraceId = null } = {}) {
  const out = new Map()
  const since = Number(sinceMs)
  if (!db || !Number.isFinite(since)) return out
  try {
    const clauses = ['created_at >= ?']
    const params = [since]
    if (subjectId) { clauses.push('subject_id = ?'); params.push(subjectId) }
    if (sessionId) { clauses.push('session_id = ?'); params.push(sessionId) }
    const rows = db.prepare(`SELECT id, trace_json FROM recall_traces WHERE ${clauses.join(' AND ')}`).all(...params)
    for (const row of rows) {
      if (excludeTraceId && row.id === excludeTraceId) continue
      let trace = null
      try { trace = JSON.parse(row.trace_json ?? 'null') } catch { continue }
      for (const item of Array.isArray(trace?.injected) ? trace.injected : []) {
        if (item && typeof item.id === 'string' && item.id.length > 0) {
          out.set(item.id, (out.get(item.id) ?? 0) + 1)
        }
      }
    }
  } catch { /* partial schema */ }
  return out
}

/**
 * v2.38.0 最近注入软衰减用：同一个 subject 内、**别的对话窗口**（session）最近
 * 注入过的 id 集合（= 全 subject 窗口 − 当前 session 窗口）。当前 session 的
 * 冷却由 v2.36 的 injectedWithinWindow(sessionId) 硬拦；这里只给别的窗口的
 * 命中做软降权（×0.7），仍然可召回。没有 sessionId 时退化成全 subject 集合。
 */
export function injectedInOtherSessions(db, { subjectId = null, sessionId = null, sinceMs } = {}) {
  const all = injectedWithinWindow(db, { subjectId, sinceMs })
  if (!sessionId || all.size === 0) return all
  const same = injectedWithinWindow(db, { subjectId, sessionId, sinceMs })
  for (const id of same) all.delete(id)
  return all
}

/** Episode ids that have at least one correction row (this subject only). */
export function correctedEpisodeIds(db, subjectId = null) {
  const out = new Set()
  if (!db) return out
  try {
    const rows = subjectId
      ? db.prepare(`SELECT DISTINCT c.episode_id AS id FROM episode_corrections c
          JOIN episodes e ON e.id = c.episode_id WHERE e.subject_id = ?`).all(subjectId)
      : db.prepare('SELECT DISTINCT episode_id AS id FROM episode_corrections').all()
    for (const row of rows) {
      if (typeof row.id === 'string' && row.id.length > 0) out.add(row.id)
    }
  } catch { /* older schema */ }
  return out
}

/**
 * Multiply the hybrid score of corrected episode rows by RECALL_CORRECTION
 * downweight and tag them `corrected`; mutates the ranked rows in place and
 * returns how many were touched.
 */
export function downweightCorrected(ranked, correctedIds) {
  if (!Array.isArray(ranked) || !(correctedIds instanceof Set) || correctedIds.size === 0) return 0
  let touched = 0
  for (const row of ranked) {
    if (!row || row.owner_type !== 'episode' || !correctedIds.has(row.owner_id)) continue
    row.hybridScore = Number(row.hybridScore) * RECALL_CORRECTION.downweight
    row.corrected = true
    touched += 1
  }
  return touched
}

/* ------------------------------------------------------------------ *
 * v2.57.0 注入治理 2.0：
 *   - 工作模式：干活回合把召回压到 0–1 条、更小预算（不污染上下文）。
 *   - 每会话总量预算：注入字数超过窗口上限就跳过（trace: session_budget）。
 *   - 拉模式工具开关：life_recall 只读工具（默认关）。
 * Everything is best effort and deterministic (no clock / no network).
 * ------------------------------------------------------------------ */

export const RECALL_WORK_MODE = Object.freeze({
  defaultEnabled: true,
  envKey: 'LIFE_RECALL_WORK_MODE',
  workMaxItems: 1,
  workMaxChars: 300,
  workMaxTokens: 200,
  recentMessageWindow: 12,
  codeCueMinChars: 60,
})

/**
 * 编码/命令类长句的特征：代码围栏、命令行工具、代码关键字、文件后缀、
 * 多级路径。短闲聊即使带上「git」这种词也不算（要 ≥ codeCueMinChars）。
 */
const CODE_CUE_RE = /```|\b(?:npm|pnpm|yarn|git|node|python3?|pip|pytest|systemctl|journalctl|grep|rg|sed|awk|curl|bash|tsc|vitest|jest|make|docker)\b|\b(?:function|const|let|class|import|export|async|await|return)\b|=>|\.(?:js|mjs|cjs|ts|tsx|jsx|py|json|yml|yaml|sh|sql|css|html)\b|(?:^|\s)[\w.-]+\/[\w./-]+/

function envFlag(env, key, fallback) {
  const raw = env?.[key]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (['1', 'true', 'on', 'yes'].includes(value)) return true
  if (['0', 'false', 'off', 'no'].includes(value)) return false
  return fallback
}

/** 工作模式开关：env 优先 → ui-settings.recallWorkMode（bool 或 {enabled}）→ 默认开。 */
export function resolveRecallWorkModeEnabled({ settings = null, env = process.env } = {}) {
  const section = settings && typeof settings === 'object' ? settings.recallWorkMode : undefined
  let fromSettings = RECALL_WORK_MODE.defaultEnabled
  if (typeof section === 'boolean') fromSettings = section
  else if (section && typeof section === 'object' && typeof section.enabled === 'boolean') fromSettings = section.enabled
  return envFlag(env, RECALL_WORK_MODE.envKey, fromSettings)
}

function messageHasToolCall(message) {
  if (!message || typeof message !== 'object') return false
  if (message.role === 'tool') return true
  if (message.role !== 'assistant') return false
  const content = message.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && (block.type === 'tool-call' || block.type === 'tool_call')) return true
    }
  }
  return Array.isArray(message.toolCalls) && message.toolCalls.length > 0
}

/**
 * 判定这一轮是不是「干活回合」。
 * - 最近 12 条消息里有 tool 结果 / assistant tool-call → work（recent_tool）
 * - 当前 cue 是编码/命令类长句（≥60 字）→ work（cue_code）
 * - 都没有 → chat（none）。信号不够时保守地当 chat（不误伤闲聊召回）。
 *
 * @param {{messages?: Array<object>, cue?: string}} input
 * @returns {{work: boolean, reason: 'recent_tool'|'cue_code'|'none', signals: {toolMessages: number, codeCue: boolean}}}
 */
export function detectWorkTurn({ messages = [], cue = '' } = {}) {
  const list = Array.isArray(messages) ? messages.slice(-RECALL_WORK_MODE.recentMessageWindow) : []
  let toolMessages = 0
  for (const message of list) {
    if (messageHasToolCall(message)) toolMessages += 1
  }
  const text = String(cue ?? '')
  const codeCue = text.length >= RECALL_WORK_MODE.codeCueMinChars && CODE_CUE_RE.test(text)
  const work = toolMessages > 0 || codeCue
  return {
    work,
    reason: toolMessages > 0 ? 'recent_tool' : (codeCue ? 'cue_code' : 'none'),
    signals: { toolMessages, codeCue },
  }
}

export const RECALL_SESSION_BUDGET = Object.freeze({
  defaultChars: 4000,
  maxChars: 200000,
  windowHours: 2,
  envKey: 'LIFE_RECALL_SESSION_BUDGET_CHARS',
})

/** 0..200000 字；非法/缺省 → 4000；0 = 关。 */
export function normalizeRecallSessionBudgetChars(value) {
  if (value === undefined || value === null || value === '') return RECALL_SESSION_BUDGET.defaultChars
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return RECALL_SESSION_BUDGET.defaultChars
  return Math.min(RECALL_SESSION_BUDGET.maxChars, Math.round(n))
}

/** env 优先 → ui-settings.recallSessionBudgetChars → 默认 4000 字 / 2 小时。 */
export function resolveRecallSessionBudgetChars({ settings = null, env = process.env } = {}) {
  const raw = env?.[RECALL_SESSION_BUDGET.envKey]
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return Math.min(RECALL_SESSION_BUDGET.maxChars, Math.round(n))
  }
  const section = settings && typeof settings === 'object' ? settings.recallSessionBudgetChars : undefined
  return normalizeRecallSessionBudgetChars(section)
}

/**
 * 一个会话在窗口内已经注入过多少字（sum of trace.budget.usedChars）。
 * 老 trace 没有 usedChars 时按 injected[].chars 求和；再没有就按 0。
 */
export function sessionInjectedChars(db, { subjectId = null, sessionId = null, sinceMs } = {}) {
  let total = 0
  const since = Number(sinceMs)
  if (!db || !Number.isFinite(since)) return 0
  try {
    const clauses = ['created_at >= ?']
    const params = [since]
    if (subjectId) { clauses.push('subject_id = ?'); params.push(subjectId) }
    if (sessionId) { clauses.push('session_id = ?'); params.push(sessionId) }
    const rows = db.prepare(`SELECT trace_json FROM recall_traces WHERE ${clauses.join(' AND ')}`).all(...params)
    for (const row of rows) {
      let trace = null
      try { trace = JSON.parse(row.trace_json ?? 'null') } catch { continue }
      const usedChars = Number(trace?.budget?.usedChars)
      if (Number.isFinite(usedChars) && usedChars > 0) { total += usedChars; continue }
      if (Array.isArray(trace?.injected)) {
        for (const item of trace.injected) total += Number(item?.chars) || 0
      }
    }
  } catch { /* partial schema */ }
  return total
}

/** 拉模式只读工具 life_recall 的开关（默认关；env LIFE_RECALL_PULL_TOOL 可覆盖）。 */
export function resolveRecallPullToolEnabled({ settings = null, env = process.env } = {}) {
  const section = settings && typeof settings === 'object' ? settings.recallPullTool : undefined
  let fromSettings = false
  if (typeof section === 'boolean') fromSettings = section
  else if (section && typeof section === 'object' && typeof section.enabled === 'boolean') fromSettings = section.enabled
  return envFlag(env, 'LIFE_RECALL_PULL_TOOL', fromSettings)
}
