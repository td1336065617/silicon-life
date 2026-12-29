/**
 * qqbot-prefs.mjs — v2.65.0（QQ 机器人 peer→session 映射的只读小工具）
 *
 * 背景：qqbot 0.5.6 的 `turnContext` 没有接线，`qqbot:turn-meta` 系统上下文
 * 永远是空的（`lib/prompt/install.js` 里 `entry.turnContext?.()?.turnMetaText ?? ''`）。
 * capture 的发送者检测因此只剩群聊正文的 `[昵称 (openid)]` 标签可用。
 *
 * qqbot 仍把 peer→sessionId 的映射写在 `~/.dsh-qqbot/model-prefs.json`：
 *
 *   { "sessionIds": { "qqbot:<appId>:<scope>:<peerId>": "session-…" }, … }
 *
 * 私聊（scope = c2c）的 peerId 就是发送者的 openid；群聊（scope = group）的
 * peerId 是群 openid，不是发送者，所以这里只把 c2c 当成发送者。
 *
 * 全部只读、纯函数（路径可覆盖）；缺文件/坏 JSON/非 qqbot 的 key 一律返回
 * null，不抛。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Override for the model-prefs.json path (tests / non-default installs). */
export const QQBOT_PREFS_ENV = 'QQBOT_PREFS'
/** Override for the DSH sessions root used to date a session (tests). */
export const DSH_SESSIONS_ENV = 'LIFE_DSH_SESSIONS'

/** Default model-prefs.json path; `QQBOT_PREFS` wins when set (trimmed, non-empty). */
export function qqbotPrefsPath(env = process.env) {
  const fromEnv = typeof env?.[QQBOT_PREFS_ENV] === 'string' ? env[QQBOT_PREFS_ENV].trim() : ''
  return fromEnv || join(homedir(), '.dsh-qqbot', 'model-prefs.json')
}

/**
 * Parse a qqbot session key `qqbot:<appId>:<scope>:<peerId>`.
 * Only the qqbot namespace is accepted. Returns { appId, scope, peerId } | null.
 */
export function parseQqbotSessionKey(key) {
  if (typeof key !== 'string') return null
  const match = /^qqbot:([^:]+):(c2c|group):(.+)$/.exec(key)
  if (!match) return null
  const peerId = match[3].trim()
  if (!peerId) return null
  return { appId: match[1], scope: match[2], peerId }
}

/** Read the `sessionIds` object of model-prefs.json. Missing/bad → null, never throws. */
export function readQqbotSessionIds(prefsPath = qqbotPrefsPath()) {
  try {
    if (typeof prefsPath !== 'string' || !prefsPath) return null
    const parsed = JSON.parse(readFileSync(prefsPath, 'utf8'))
    const ids = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.sessionIds : null
    if (!ids || typeof ids !== 'object' || Array.isArray(ids)) return null
    return ids
  } catch {
    return null
  }
}

/**
 * Map a DSH sessionId back to its private-chat peer (the sender openid).
 * Only `c2c` keys count: a `group` key's peerId is the group, not the speaker
 * (group turns resolve the sender from the message tag instead).
 *
 * @returns {{ id: string, name: string, source: 'qqbot-prefs-c2c' } | null}
 */
export function resolveQqbotPrefsSpeaker(sessionId, prefsPath = qqbotPrefsPath()) {
  const sid = String(sessionId ?? '').trim()
  if (!sid) return null
  const ids = readQqbotSessionIds(prefsPath)
  if (!ids) return null
  for (const key of Object.keys(ids)) {
    if (String(ids[key] ?? '') !== sid) continue
    const parsed = parseQqbotSessionKey(key)
    if (!parsed) continue
    if (parsed.scope !== 'c2c') return null
    return { id: parsed.peerId, name: '', source: 'qqbot-prefs-c2c' }
  }
  return null
}

/**
 * v2.65.0（审计 P1-1）：qqbot 场景 `'c2c' | 'group' | null`（不在映射里 → null）。
 * 正文里的 `[昵称 (openid)]` 只在该 session 的 key 是 `:group:` 时才能当身份用。
 */
export function qqbotSessionScope(sessionId, prefsPath = qqbotPrefsPath()) {
  const sid = String(sessionId ?? '').trim()
  if (!sid) return null
  const ids = readQqbotSessionIds(prefsPath)
  if (!ids) return null
  for (const key of Object.keys(ids)) {
    if (String(ids[key] ?? '') !== sid) continue
    const parsed = parseQqbotSessionKey(key)
    return parsed ? parsed.scope : null
  }
  return null
}

/** Latest mtime (ms) of a session's files under the DSH sessions root; null when absent. */
export function qqbotSessionActivityAt(sessionsRoot, sessionId) {
  try {
    const sid = String(sessionId ?? '').trim()
    if (!sid || typeof sessionsRoot !== 'string' || !sessionsRoot) return null
    let best = null
    let workspaces = []
    try { workspaces = readdirSync(sessionsRoot) } catch { return null }
    for (const workspace of workspaces) {
      const dir = join(sessionsRoot, workspace, sid)
      let dirStat = null
      try { dirStat = statSync(dir) } catch { continue }
      const file = join(dir, 'session.v4.jsonl.zstd')
      let at = null
      try { at = statSync(file).mtimeMs } catch { at = dirStat.mtimeMs }
      if (at !== null && (best === null || at > best)) best = at
    }
    return best
  } catch {
    return null
  }
}

/**
 * Most recently active private-chat peer from the qqbot session map, for the
 * 3210 「从最近私聊认领 openid」 button. Activity comes from the DSH session
 * directory's mtime (workspace layout differs, so the whole tree is scanned).
 * With no observable session dirs only a single unambiguous c2c mapping is
 * returned; multiple undated mappings are ambiguous → null.
 *
 * @returns {{ externalId: string, displayName: string, at: number | null, source: 'qqbot-prefs-c2c' } | null}
 */
export function recentQqbotC2cSpeaker({
  prefsPath = qqbotPrefsPath(),
  sessionsRoot = process.env?.[DSH_SESSIONS_ENV]?.trim() || join(homedir(), '.dsh', 'sessions'),
} = {}) {
  const ids = readQqbotSessionIds(prefsPath)
  if (!ids) return null
  const candidates = []
  for (const key of Object.keys(ids)) {
    const parsed = parseQqbotSessionKey(key)
    if (!parsed || parsed.scope !== 'c2c') continue
    const sessionId = String(ids[key] ?? '').trim()
    if (!sessionId) continue
    candidates.push({
      externalId: parsed.peerId,
      at: qqbotSessionActivityAt(sessionsRoot, sessionId),
    })
  }
  if (candidates.length === 0) return null
  const dated = candidates.filter((c) => typeof c.at === 'number' && Number.isFinite(c.at))
  if (dated.length === 0) {
    if (candidates.length !== 1) return null
    return { externalId: candidates[0].externalId, displayName: '', at: null, source: 'qqbot-prefs-c2c' }
  }
  dated.sort((a, b) => b.at - a.at)
  return { externalId: dated[0].externalId, displayName: '', at: dated[0].at, source: 'qqbot-prefs-c2c' }
}
