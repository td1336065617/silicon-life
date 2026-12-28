/**
 * 清理「子代理会话」被 capture 插件当记忆捕获的噪声（2026-12-28，owner 请求）。
 *
 * 背景：lead 为开发/审计/文档开了上百个子代理会话（`subagent`/delegate），
 * capture 把它们逐条录成了 episodes / encoding_candidates。它们不是用户的生活
 * 记忆，只是开发过程产物。
 *
 * 判定（只读，纯函数）：会话首条 episode（按 seq）——
 *   - 内容以 `Agent lead sent a message` 开头（子代理任务书），或
 *   - role === 'tool'（子代理续跑会话以工具消息开场）。
 * 其余会话（真实用户对话、mnemon 导入）一律不动。
 *
 * `applyAgentCaptureCleanup` 在 **一个事务** 内：
 *   1. 每个 episode 调 `store.deleteEpisode()`（软删 deleted=1 + 双 FTS 删除 +
 *      引用它的长期记忆墓碑）——episodes.deleted 本身就是导入/恢复路径的墓碑
 *      （见 import-preview.mjs:77），所以不需要回写 deletion ledger；
 *   2. 删除该会话的 encoding_candidates（派生，可重建）；
 *   3. 删除对应的 source_envelopes（`se:<episodeId>`）；
 *   4. 写 audit_log `agent_capture_cleaned`（仅计数，不落内容）。
 *
 * `--dry-run` 只读、不创建任何文件；apply 由 CLI 包在 WriterLease 里。
 */
import { randomUUID } from 'node:crypto'

export const AGENT_SESSION_MARKER = 'Agent lead sent a message'

/** 会话是否属于开发子代理（纯函数，只看首条 episode 的 role/kind/content）。 */
export function classifyAgentSession(firstRow) {
  if (!firstRow) return false
  const content = String(firstRow.content ?? '').trimStart()
  if (content.startsWith(AGENT_SESSION_MARKER)) return true
  const role = String(firstRow.role ?? '')
  const kind = String(firstRow.kind ?? '')
  return role === 'tool' || kind === 'tool' || kind === 'turn_tool'
}

/**
 * 只读盘点：返回 { targets: [{sessionId, episodes, candidates, envelopes}], totals }。
 * 不返回任何记忆正文。
 */
export function planAgentCaptureCleanup(db, { subjectId = 'default' } = {}) {
  const sessions = db.prepare('SELECT DISTINCT session_id AS sessionId FROM episodes WHERE subject_id = ?').all(subjectId)
  const targets = []
  for (const row of sessions) {
    const sessionId = row.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) continue
    const first = db.prepare(`SELECT role, kind, content FROM episodes
      WHERE subject_id = ? AND session_id = ? ORDER BY seq ASC, rowid ASC LIMIT 1`).get(subjectId, sessionId)
    if (!classifyAgentSession(first)) continue
    const episodes = Number(db.prepare(`SELECT COUNT(*) AS n FROM episodes
      WHERE subject_id = ? AND session_id = ? AND deleted = 0`).get(subjectId, sessionId).n) || 0
    const candidates = Number(db.prepare(`SELECT COUNT(*) AS n FROM encoding_candidates
      WHERE subject_id = ? AND source_ref LIKE ?`).get(subjectId, sessionId + '%').n) || 0
    const envelopes = Number(db.prepare('SELECT COUNT(*) AS n FROM source_envelopes WHERE id LIKE ?')
      .get('se:' + sessionId + '%').n) || 0
    if (episodes + candidates + envelopes === 0) continue // already clean (idempotent)
    targets.push({ sessionId, episodes, candidates, envelopes })
  }
  const totals = targets.reduce((acc, t) => ({
    sessions: acc.sessions + 1,
    episodes: acc.episodes + t.episodes,
    candidates: acc.candidates + t.candidates,
    envelopes: acc.envelopes + t.envelopes,
  }), { sessions: 0, episodes: 0, candidates: 0, envelopes: 0 })
  return { targets, totals }
}

/**
 * 应用清理（调用方负责 WriterLease；本函数自己开事务；可重复执行——第二次 0 条）。
 * @returns {{sessions:number, episodes:number, candidates:number, envelopes:number, auditLogged:boolean}}
 */
export function applyAgentCaptureCleanup(store, { subjectId = 'default', now = Date.now() } = {}) {
  const db = store.db
  const plan = planAgentCaptureCleanup(db, { subjectId })
  if (plan.targets.length === 0) {
    return { sessions: 0, episodes: 0, candidates: 0, envelopes: 0, auditLogged: false }
  }
  return store.transaction(() => {
    let episodes = 0
    let candidates = 0
    let envelopes = 0
    for (const target of plan.targets) {
      const rows = db.prepare(`SELECT id FROM episodes WHERE subject_id = ? AND session_id = ? AND deleted = 0`)
        .all(subjectId, target.sessionId)
      for (const row of rows) {
        if (store.deleteEpisode(row.id)) episodes += 1
      }
      candidates += Number(db.prepare('DELETE FROM encoding_candidates WHERE subject_id = ? AND source_ref LIKE ?')
        .run(subjectId, target.sessionId + '%').changes) || 0
      envelopes += Number(db.prepare('DELETE FROM source_envelopes WHERE id LIKE ?')
        .run('se:' + target.sessionId + '%').changes) || 0
    }
    db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`audit:${randomUUID()}`, subjectId, 'agent_capture_cleaned',
        JSON.stringify({ sessions: plan.targets.length, episodes, candidates, envelopes, dryRun: false }), now)
    return { sessions: plan.targets.length, episodes, candidates, envelopes, auditLogged: true }
  })
}
