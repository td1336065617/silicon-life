/**
 * episode-gists.mjs — v2.50.0 回忆分层：一条 episode 的「总结/经验」层。
 *
 * 人的回忆有两种：回忆到经验（教训/总结）和回忆到具体内容（原话/细节）。
 * 这里只负责 **存储与读取** gist；「这次该带哪一层」由 recall-granularity.mjs
 * 按问句决定：
 *   - detail  → 带原文
 *   - gist    → 带 gist（没有就回退原文）
 *   - default → 有 gist 就带 gist + 一句「需要原话可以问」
 *
 * 生成路径：有模型时（encode 的 extractCandidates 同时产出 kind='episode_summary'
 * 的候选，由 core.encodeEpisode 写入本表）；没有模型时不硬造 gist——没有就
 * 回退原文。也允许手动 recordEpisodeGist（3210/人工确认后续可接）。
 */
import { randomUUID } from 'node:crypto'

export const EPISODE_GIST_KINDS = Object.freeze(['summary', 'lesson', 'other'])
export const EPISODE_GIST_LIMITS = Object.freeze({ maxTextChars: 240, maxPerEpisode: 2, minTextChars: 2 })
/** 选 gist 时的优先级（同一 episode 有多条时）：教训 > 总结 > 其他。 */
export const EPISODE_GIST_PRIORITY = Object.freeze({ lesson: 0, summary: 1, other: 2 })

export class EpisodeGistError extends Error {
  constructor(code, message = '') {
    super(message || code)
    this.name = 'EpisodeGistError'
    this.code = code
  }
}

export function normalizeGistKind(kind) {
  const value = String(kind ?? '').trim().toLowerCase()
  return EPISODE_GIST_KINDS.includes(value) ? value : 'summary'
}

/** Clean a gist text: collapse whitespace, strip angle brackets (prompt hygiene), cap length. */
export function cleanGistText(value, max = EPISODE_GIST_LIMITS.maxTextChars) {
  const text = String(value ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim()
  if (text.length === 0) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function parseRefs(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.length > 0)
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.length > 0) : []
  } catch { return [] }
}

function tableExists(db) {
  return Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'episode_gists'").get())
}

/**
 * Record (insert or update) one gist for an episode.
 * - kind normalized to summary|lesson|other
 * - same (subject, episode, kind) → text/confidence updated, status back to active
 * - at most EPISODE_GIST_LIMITS.maxPerEpisode distinct kinds per episode
 * @returns {{ok: boolean, id?: string, kind?: string, created?: boolean, updated?: boolean, reason?: string}}
 */
export function recordEpisodeGist(db, {
  subjectId = 'default', episodeId, kind = 'summary', text, confidence = 0.5,
  evidenceRefs = [], now = Date.now(), id = null,
} = {}) {
  if (!db || typeof db.prepare !== 'function') throw new EpisodeGistError('EPISODE_GIST_DB_REQUIRED', 'db is required')
  if (!tableExists(db)) return { ok: false, reason: 'gist_table_missing' }
  if (typeof episodeId !== 'string' || episodeId.length === 0) return { ok: false, reason: 'episode_required' }
  const clean = cleanGistText(text)
  if (clean.length < EPISODE_GIST_LIMITS.minTextChars) return { ok: false, reason: 'empty_text' }
  const episode = db.prepare('SELECT id, subject_id FROM episodes WHERE id = ?').get(episodeId)
  if (!episode || episode.subject_id !== subjectId) return { ok: false, reason: 'episode_not_found' }
  const normalizedKind = normalizeGistKind(kind)
  const refs = [...new Set([...(Array.isArray(evidenceRefs) ? evidenceRefs : []).filter((r) => typeof r === 'string'), `episode:${episodeId}`])]
  const refsJson = JSON.stringify(refs)
  const conf = Number.isFinite(Number(confidence)) ? Math.max(0, Math.min(1, Number(confidence))) : 0.5
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const rows = db.prepare('SELECT id, kind FROM episode_gists WHERE subject_id = ? AND episode_id = ?').all(subjectId, episodeId)
  const same = rows.find((row) => row.kind === normalizedKind)
  if (same) {
    db.prepare(`UPDATE episode_gists SET text = ?, confidence = ?, evidence_refs_json = ?, status = 'active', updated_at = ?
      WHERE id = ?`).run(clean, conf, refsJson, ts, same.id)
    return { ok: true, id: same.id, kind: normalizedKind, created: false, updated: true }
  }
  if (rows.length >= EPISODE_GIST_LIMITS.maxPerEpisode) return { ok: false, reason: 'max_gists_per_episode' }
  const gistId = typeof id === 'string' && id.length > 0 ? id : `gist:${randomUUID()}`
  db.prepare(`INSERT INTO episode_gists
    (id, subject_id, episode_id, kind, text, confidence, evidence_refs_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`).run(
    gistId, subjectId, episodeId, normalizedKind, clean, conf, refsJson, ts, ts)
  return { ok: true, id: gistId, kind: normalizedKind, created: true, updated: false }
}

/** List active gists for a set of episodes (or a whole subject when episodeIds is omitted). */
export function listEpisodeGists(db, { subjectId = 'default', episodeIds = null, activeOnly = true, limit = 500 } = {}) {
  if (!db || typeof db.prepare !== 'function' || !tableExists(db)) return []
  const ids = Array.isArray(episodeIds) ? episodeIds.filter((id) => typeof id === 'string' && id.length > 0) : null
  if (ids && ids.length === 0) return []
  const statusClause = activeOnly ? "AND status = 'active'" : ''
  const capped = Math.max(1, Math.min(Number(limit) || 500, 2000))
  try {
    if (!ids) {
      return db.prepare(`SELECT * FROM episode_gists WHERE subject_id = ? ${statusClause}
        ORDER BY episode_id, created_at, id LIMIT ?`).all(subjectId, capped)
    }
    const placeholders = ids.map(() => '?').join(',')
    return db.prepare(`SELECT * FROM episode_gists WHERE subject_id = ? AND episode_id IN (${placeholders}) ${statusClause}
      ORDER BY episode_id, created_at, id LIMIT ?`).all(subjectId, ...ids, capped)
  } catch { return [] }
}

/** Pick the single best gist for an episode: lesson > summary > other, newest first within a kind. */
export function pickGist(rows = []) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.text === 'string' && row.text.length > 0)
  if (list.length === 0) return null
  return [...list].sort((a, b) => {
    const pa = EPISODE_GIST_PRIORITY[a.kind] ?? 9
    const pb = EPISODE_GIST_PRIORITY[b.kind] ?? 9
    if (pa !== pb) return pa - pb
    return (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0)
  })[0]
}

/** Map episodeId → best gist `{ id, kind, text, confidence, updatedAt }` (read-only, best effort). */
export function bestGistsForEpisodes(db, { subjectId = 'default', episodeIds = [] } = {}) {
  const map = new Map()
  const rows = listEpisodeGists(db, { subjectId, episodeIds })
  const byEpisode = new Map()
  for (const row of rows) {
    if (!byEpisode.has(row.episode_id)) byEpisode.set(row.episode_id, [])
    byEpisode.get(row.episode_id).push(row)
  }
  for (const [episodeId, list] of byEpisode) {
    const best = pickGist(list)
    if (best) map.set(episodeId, {
      id: best.id, kind: best.kind, text: best.text, confidence: best.confidence, updatedAt: best.updated_at,
    })
  }
  return map
}

/** Delete every gist of one episode (used when an episode is removed). Returns removed row count. */
export function deleteEpisodeGistsForEpisode(db, { subjectId = 'default', episodeId } = {}) {
  if (!db || typeof db.prepare !== 'function' || !tableExists(db)) return 0
  const result = db.prepare('DELETE FROM episode_gists WHERE subject_id = ? AND episode_id = ?').run(subjectId, episodeId)
  return Number(result.changes) || 0
}

export { parseRefs as parseGistRefs }
