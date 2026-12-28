/**
 * memory-hygiene.mjs — v2.14.0「记忆卫生」：清理存量的 tool-role 与机器写作噪声 episodes。
 *
 * 背景：v1.0 的 turn capture 把 role=tool 的消息也写成 episode（turn_tool /
 * turn_tool_summary），live 里 734/1150 条都是 `[tool:bash …] ok args: {…}`；
 * 另有宿主/协调器的机器写作（Agent Teams 横幅、子代理消息、MNEMON 快照 …）。
 * v2.14.0 起 capture 不再写这些；本模块清存量：
 *   - tool_role：role=tool 或 kind ∈ {tool, turn_tool, turn_tool_summary}
 *   - host_noise：内容以 NOISE_PREFIXES / NOISE_PATTERNS 开头，或只含 Agent Teams 横幅
 * 纯只读 plan；apply 在一个事务里 deleteEpisode（软删 + FTS）+ 删对应 encoding_candidates +
 * 写 audit_log `memory_hygiene_cleaned`（只计数，不落正文）。可重复执行（第二次 0 条）。
 */
import { randomUUID } from 'node:crypto'
import { NOISE_PREFIXES, NOISE_PATTERNS } from './turn-capture.mjs'

export const MEMORY_HYGIENE_CATEGORIES = Object.freeze(['tool_role', 'host_noise'])
const HOST_BANNER = 'Agent Teams is available in this session.'

function stripBanner(text) {
  const source = String(text ?? '')
  const index = source.indexOf(HOST_BANNER)
  if (index < 0) return source
  return source.slice(0, index).replace(/\s+$/, '')
}

/** 分类一条 episode；不是噪声返回 null。 */
export function classifyHygieneEpisode(row) {
  if (!row) return null
  const role = String(row.role ?? '')
  const kind = String(row.kind ?? '')
  if (role === 'tool' || kind === 'tool' || kind === 'turn_tool' || kind === 'turn_tool_summary') return 'tool_role'
  const trimmed = String(row.content ?? '').trimStart()
  if (!trimmed) return null
  if (NOISE_PREFIXES.some((prefix) => prefix && trimmed.startsWith(prefix))) return 'host_noise'
  if (NOISE_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'host_noise'
  if (trimmed.includes(HOST_BANNER) && !stripBanner(trimmed).trim()) return 'host_noise'
  return null
}

/** 只读盘点：各类计数 + 总数（不返回任何正文）。 */
export function planMemoryHygiene(db, { subjectId = 'default' } = {}) {
  const rows = db.prepare('SELECT role, kind, content FROM episodes WHERE subject_id = ? AND deleted = 0').all(subjectId)
  const totals = { tool_role: 0, host_noise: 0, total: 0 }
  for (const row of rows) {
    const category = classifyHygieneEpisode(row)
    if (!category) continue
    totals[category] += 1
    totals.total += 1
  }
  return { totals }
}

/** 应用清理（调用方负责 WriterLease；本函数自己开事务；可重复执行）。 */
export function applyMemoryHygiene(store, { subjectId = 'default', now = Date.now() } = {}) {
  const db = store.db
  const rows = db.prepare('SELECT id, role, kind, content FROM episodes WHERE subject_id = ? AND deleted = 0').all(subjectId)
  const targets = []
  for (const row of rows) {
    const category = classifyHygieneEpisode(row)
    if (category) targets.push({ id: row.id, category })
  }
  if (targets.length === 0) return { episodes: 0, candidates: 0, toolRole: 0, hostNoise: 0, auditLogged: false }
  return store.transaction(() => {
    let episodes = 0
    let candidates = 0
    let toolRole = 0
    let hostNoise = 0
    for (const target of targets) {
      if (target.category === 'tool_role') toolRole += 1
      else hostNoise += 1
      if (store.deleteEpisode(target.id)) episodes += 1
      candidates += Number(db.prepare('DELETE FROM encoding_candidates WHERE subject_id = ? AND source_ref = ?')
        .run(subjectId, target.id).changes) || 0
    }
    db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`audit:${randomUUID()}`, subjectId, 'memory_hygiene_cleaned',
        JSON.stringify({ episodes, toolRole, hostNoise, candidates }), now)
    return { episodes, candidates, toolRole, hostNoise, auditLogged: true }
  })
}
