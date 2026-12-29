/**
 * memory-tiers.mjs — v2.22.0「记忆分层余项」：语义层优先召回 + 近期情景入口。
 *
 * 语义层（memory_entries，derivation='direct' && injectable=1）是沉淀过的东西；
 * 情景层（episodes）是对话原文。hybrid 打分本身不区分两者，所以这里在
 * `_recallHybrid` 排序前补一层很轻的优先级：
 *   - memory_entry：hybridScore +0.06（标 semanticLayer）
 *   - episode 且 created_at 在 72h 内：hybridScore +0.02（标 recentEpisode）
 * 只影响排序；不改召回范围、内容、证据，不把 episode 踢出去（近期原文永远有入口）。
 * trace 里 source_kind 本来就分得清；capture 另把 semantic_layer / recent_episode
 * 记进 entry.flags。
 */
export const MEMORY_TIER_PRIORITY = Object.freeze({
  semanticBoost: 0.06,
  recentEpisodeWindowMs: 72 * 60 * 60 * 1000,
  recentEpisodeBoost: 0.02,
})

function clampScore(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

/**
 * 就地在 ranked 行上加权并打标，返回被改动的行数。
 * @param {Array<object>} rows   hybridRank 的行（需要 source_kind + hybridScore；episode 需 createdAt）
 * @param {{ now?: number, priority?: object }} [options]
 */
export function applyMemoryTierPriority(rows, { now = Date.now(), priority = MEMORY_TIER_PRIORITY } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const cfg = priority && typeof priority === 'object' ? priority : MEMORY_TIER_PRIORITY
  const semanticBoost = Number.isFinite(Number(cfg.semanticBoost))
    ? Number(cfg.semanticBoost) : MEMORY_TIER_PRIORITY.semanticBoost
  const recentBoost = Number.isFinite(Number(cfg.recentEpisodeBoost))
    ? Number(cfg.recentEpisodeBoost) : MEMORY_TIER_PRIORITY.recentEpisodeBoost
  const windowMs = Number(cfg.recentEpisodeWindowMs) > 0
    ? Number(cfg.recentEpisodeWindowMs) : MEMORY_TIER_PRIORITY.recentEpisodeWindowMs
  let touched = 0
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const kind = row.source_kind ?? row.sourceKind ?? null
    if (kind === 'memory_entry') {
      row.hybridScore = clampScore(clampScore(row.hybridScore) + semanticBoost)
      row.semanticLayer = true
      touched += 1
      continue
    }
    if (kind !== 'episode') continue
    const createdAt = Number(row.createdAt ?? row.created_at)
    if (!Number.isFinite(createdAt) || createdAt <= 0) continue
    const ageMs = nowMs - createdAt
    if (ageMs < 0 || ageMs > windowMs) continue
    row.hybridScore = clampScore(clampScore(row.hybridScore) + recentBoost)
    row.recentEpisode = true
    touched += 1
  }
  return touched
}
