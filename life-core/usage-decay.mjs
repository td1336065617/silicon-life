/**
 * usage-decay.mjs — v2.39.0 衰减按使用加强.
 *
 * 参考 agentmemory（Ebbinghaus 衰减、常访问加强）/ ai-memory（用过的记忆衰减更慢）：
 * 条目衰减的半衰期不再固定 30 天，而是按 `recall_count` / `unique_query_count` /
 * `usage_score` / `last_recalled_at` 拉长（封顶 maxHalfLifeDays）：
 *   - 没被召回过的条目：30 天（和以前一样）；
 *   - 召回过的：每次 recall_count +10 天（最多 6 次）、每个 unique_query +5 天（最多 4 个）、
 *     usage_score×30 天、最近 30 天内还被召回过的再 +30 天；
 *   - 封顶 180 天。
 * 纯函数、确定性、best effort：缺字段就当没用过。
 */
export const USAGE_DECAY = Object.freeze({
  baseHalfLifeDays: 30,
  maxHalfLifeDays: 180,
  perRecallDays: 10,
  maxRecallCountBonus: 6,
  perUniqueQueryDays: 5,
  maxUniqueQueryBonus: 4,
  perUsageScoreDays: 30,
  recentRecallWindowDays: 30,
  recentRecallBonusDays: 30,
  dayMs: 86_400_000,
})

function nonNegative(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * Effective half-life (days) for one memory entry.
 * @param {object} row memory_entries row (recall_count / unique_query_count / usage_score / last_recalled_at)
 * @param {{ now?: number }} [options]
 */
export function usageHalfLifeDays(row, { now = Date.now() } = {}) {
  if (!row || typeof row !== 'object') return USAGE_DECAY.baseHalfLifeDays
  let days = USAGE_DECAY.baseHalfLifeDays
  const recall = Math.min(USAGE_DECAY.maxRecallCountBonus, nonNegative(row.recall_count))
  const unique = Math.min(USAGE_DECAY.maxUniqueQueryBonus, nonNegative(row.unique_query_count))
  const usageScore = Math.min(1, nonNegative(row.usage_score))
  days += recall * USAGE_DECAY.perRecallDays
  days += unique * USAGE_DECAY.perUniqueQueryDays
  days += usageScore * USAGE_DECAY.perUsageScoreDays
  const last = Number(row.last_recalled_at)
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  if (Number.isFinite(last) && last > 0 && nowMs - last <= USAGE_DECAY.recentRecallWindowDays * USAGE_DECAY.dayMs) {
    days += USAGE_DECAY.recentRecallBonusDays
  }
  return Math.min(USAGE_DECAY.maxHalfLifeDays, Math.round(days * 100) / 100)
}

/**
 * Decayed strength after `ageDays` days: strength * 0.5 ** (ageDays / halfLifeDays).
 * Rounds to 6 decimals (same as the sleep sweep did before).
 */
export function decayedStrength(strength, ageDays, halfLifeDays = USAGE_DECAY.baseHalfLifeDays) {
  const base = Number.isFinite(Number(strength)) ? Number(strength) : 1
  const age = Math.max(0, Number.isFinite(Number(ageDays)) ? Number(ageDays) : 0)
  const half = Number.isFinite(Number(halfLifeDays)) && Number(halfLifeDays) > 0
    ? Number(halfLifeDays) : USAGE_DECAY.baseHalfLifeDays
  return Math.round(base * (0.5 ** (age / half)) * 1e6) / 1e6
}
