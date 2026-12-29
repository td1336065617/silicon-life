/**
 * session-modes.mjs — v2.58.0 会话级记忆档位（三档）。
 *
 * 每个会话窗口自己选这一档允许哪类记忆进 <life-recall>：
 *   - long  「长期记忆」     memory_entries + episodes 原文（不用 gist 替代）
 *   - work  「工作经验记忆」 只用 gist 层（episode_gists：总结/教训/其他）；
 *                            命中的 episode 没有 gist 就**不注入**（不回退原文），
 *                            memory_entries 也不进
 *   - all   「全部记忆」     两者都允许（默认，保持现有行为）
 *
 * 存储：life.db 的 session_memory_modes 表（schema v16），PK 为
 * (subject_id, session_id)。没有行 = 默认 all（不写默认行，不制造状态）。
 *
 * 一切都是 best effort：缺表/坏行按「默认 all」处理，绝不抛到召回主链。
 */
import { randomUUID } from 'node:crypto'

export const SESSION_MEMORY_MODES = Object.freeze(['long', 'work', 'all'])
export const DEFAULT_SESSION_MEMORY_MODE = 'all'
/** 中文显示名（命令与 3210 共用；i18n 另有键，这里只作兜底标签）。 */
export const SESSION_MEMORY_MODE_LABELS = Object.freeze({
  long: '长期记忆',
  work: '工作经验记忆',
  all: '全部记忆',
})
/** 允许的来源。manual = 主人显式切换；default = 未设置过（读时兜底，不落库）。 */
export const SESSION_MEMORY_MODE_SOURCES = Object.freeze(['manual', 'default'])

export class SessionMemoryModeError extends Error {
  constructor(code, message = '') {
    super(message || code)
    this.name = 'SessionMemoryModeError'
    this.code = code
  }
}

/** 宽松解析（命令/NLU 友好）：接受英文 mode 与中文别名；无法识别 → null。 */
export function parseSessionMemoryMode(value) {
  if (value === null || value === undefined) return null
  const raw = String(value).trim().toLowerCase()
  if (raw.length === 0) return null
  if (raw === 'long' || raw === 'long_term' || raw === 'longterm' || raw === '长期' || raw === '长期记忆') return 'long'
  if (raw === 'work' || raw === 'experience' || raw === 'gist' || raw === 'working' || raw === '经验' || raw === '工作经验' || raw === '工作经验记忆') return 'work'
  if (raw === 'all' || raw === '全部' || raw === '全部记忆') return 'all'
  return null
}

/** 规范化为三档之一；非法/缺失 → 默认 all（读路径用）。 */
export function normalizeSessionMemoryMode(value) {
  return parseSessionMemoryMode(value) ?? DEFAULT_SESSION_MEMORY_MODE
}

export function sessionMemoryModeLabel(mode) {
  return SESSION_MEMORY_MODE_LABELS[normalizeSessionMemoryMode(mode)] ?? SESSION_MEMORY_MODE_LABELS.all
}

export function isValidSessionMemoryMode(value) {
  return SESSION_MEMORY_MODES.includes(value)
}

function tableExists(db) {
  try {
    return Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'session_memory_modes'").get())
  } catch { return false }
}

/**
 * 读一个会话的档位。没有行 / 缺表 / 坏行 → 默认 'all'（不抛）。
 * @returns {'long'|'work'|'all'}
 */
export function getSessionMemoryMode(db, { subjectId = 'default', sessionId } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof sessionId !== 'string' || sessionId.length === 0) {
    return DEFAULT_SESSION_MEMORY_MODE
  }
  // 单条 SELECT + catch：表不存在/坏行都落默认 all（每轮 pre-step 只花一次查询）。
  try {
    const row = db.prepare(
      'SELECT mode FROM session_memory_modes WHERE subject_id = ? AND session_id = ?',
    ).get(subjectId, sessionId)
    return normalizeSessionMemoryMode(row?.mode)
  } catch { return DEFAULT_SESSION_MEMORY_MODE }
}

/**
 * 写一个会话的档位（upsert）。校验 mode 必须合法、sessionId 非空。
 * 返回 { subjectId, sessionId, mode, previous, changed, source, updatedAt }。
 */
export function setSessionMemoryMode(db, {
  subjectId = 'default', sessionId, mode, source = 'manual', now = Date.now(),
} = {}) {
  if (!db || typeof db.prepare !== 'function') throw new SessionMemoryModeError('SESSION_MODE_DB_REQUIRED', 'db is required')
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new SessionMemoryModeError('SESSION_MODE_SESSION_REQUIRED', 'sessionId is required')
  }
  const sid = sessionId.trim()
  if (!isValidSessionMemoryMode(mode)) {
    throw new SessionMemoryModeError('SESSION_MODE_INVALID', `invalid session memory mode: ${String(mode)}`)
  }
  if (!tableExists(db)) throw new SessionMemoryModeError('SESSION_MODE_TABLE_MISSING', 'session_memory_modes table is missing (schema < v16?)')
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const src = SESSION_MEMORY_MODE_SOURCES.includes(source) ? source : 'manual'
  const previous = getSessionMemoryMode(db, { subjectId, sessionId: sid })
  const existing = db.prepare(
    'SELECT mode FROM session_memory_modes WHERE subject_id = ? AND session_id = ?',
  ).get(subjectId, sid)
  if (existing) {
    db.prepare(`UPDATE session_memory_modes SET mode = ?, source = ?, updated_at = ?
      WHERE subject_id = ? AND session_id = ?`).run(mode, src, ts, subjectId, sid)
  } else {
    db.prepare(`INSERT INTO session_memory_modes
      (id, subject_id, session_id, mode, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), subjectId, sid, mode, src, ts, ts)
  }
  return { subjectId, sessionId: sid, mode, previous, changed: previous !== mode, source: src, updatedAt: ts }
}

/** 删掉某个会话的档位行 → 回到默认 all。 */
export function clearSessionMemoryMode(db, { subjectId = 'default', sessionId } = {}) {
  if (!db || typeof db.prepare !== 'function' || !tableExists(db)) return { deleted: 0 }
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { deleted: 0 }
  const result = db.prepare('DELETE FROM session_memory_modes WHERE subject_id = ? AND session_id = ?')
    .run(subjectId, sessionId)
  return { deleted: Number(result?.changes) || 0 }
}

/** 最近有过 episode 的会话（用于 3210 列出可切换的窗口）。resilient：老库可能没有 episodes。 */
function recentSentenceSessions(db, { subjectId, limit }) {
  try {
    return db.prepare(`SELECT session_id AS sessionId, MAX(created_at) AS lastActivityAt, COUNT(*) AS episodeCount
      FROM episodes WHERE subject_id = ? AND session_id IS NOT NULL AND session_id != ''
      AND (deleted IS NULL OR deleted = 0)
      GROUP BY session_id ORDER BY lastActivityAt DESC LIMIT ?`).all(subjectId, limit)
  } catch { return [] }
}

/**
 * 列会话档位（已知行 + 最近会话的默认行合并）。只读，用于 3210 的会话记忆档位卡。
 * @returns {Array<{sessionId, mode, source, updatedAt, lastActivityAt, episodeCount}>}
 */
export function listSessionMemoryModes(db, { subjectId = 'default', limit = 50 } = {}) {
  const cap = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(200, Math.trunc(Number(limit)))) : 50
  const out = new Map()
  try {
    if (db && tableExists(db)) {
      const rows = db.prepare(`SELECT session_id, mode, source, updated_at FROM session_memory_modes
        WHERE subject_id = ? ORDER BY updated_at DESC LIMIT ?`).all(subjectId, cap)
      for (const row of rows) {
        out.set(row.session_id, {
          sessionId: row.session_id,
          mode: normalizeSessionMemoryMode(row.mode),
          source: SESSION_MEMORY_MODE_SOURCES.includes(row.source) ? row.source : 'manual',
          updatedAt: Number(row.updated_at) || null,
          lastActivityAt: null,
          episodeCount: 0,
        })
      }
    }
  } catch { /* partial schema */ }
  for (const row of recentSentenceSessions(db, { subjectId, limit: cap })) {
    const sid = String(row?.sessionId ?? '')
    if (!sid) continue
    const existing = out.get(sid)
    if (existing) {
      existing.lastActivityAt = Number(row.lastActivityAt) || null
      existing.episodeCount = Number(row.episodeCount) || 0
    } else if (out.size < cap) {
      out.set(sid, {
        sessionId: sid,
        mode: DEFAULT_SESSION_MEMORY_MODE,
        source: 'default',
        updatedAt: null,
        lastActivityAt: Number(row.lastActivityAt) || null,
        episodeCount: Number(row.episodeCount) || 0,
      })
    }
  }
  return [...out.values()]
}
