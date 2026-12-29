/**
 * recall-diversity.mjs — v2.38.0 召回多样性（MMR）+ 最近注入过软衰减.
 *
 * 参考 iMMIQ/fatfish SPEC §9 的「3-Way Hybrid Recall → RRF → Rerank → MMR
 * diversity + anti-repeat decay」：
 *   1) mmrSelect(hits, {limit, lambda}) —— 贪心最大边际相关：每条候选的
 *      MMR 分 = lambda * 相关度 − (1 − lambda) * 与已选条目的最大 token
 *      Jaccard 相似度。让「意思相近的两条」不会一起塞进提示（比现有的
 *      Jaccard 0.7 硬去重细一档：它是「降权」，不是「踢掉」）。
 *   2) applyRecentInjectedDecay(ranked, recentIds, {factor}) —— 在别的对话
 *      窗口里最近注入过的 id 乘一个软系数（默认 0.7），仍然可召回、只是
 *      排后；同窗口的硬冷却由 v2.36 的 recall-governance 管。
 * 全部纯函数、只读、确定性、best effort。
 */
import { tokenize } from './trust-gate.mjs'

export const RECALL_DIVERSITY = Object.freeze({
  mmrLambda: 0.7,
  mmrLambdaMin: 0.3,
  mmrLambdaMax: 0.95,
  minTokens: 2,
})

function tokensFor(content) {
  try {
    const text = String(content ?? '')
    const digits = text.match(/[0-9]+/g) ?? []
    return new Set([...tokenize(text), ...digits])
  } catch { return new Set() }
}

export function jaccardSets(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

function relevanceOf(item) {
  const raw = Number(item?.hybridScore ?? item?.score ?? item?.relNorm ?? 0)
  return Number.isFinite(raw) ? raw : 0
}

/**
 * Greedy MMR selection. Returns the selected items in MMR order (same objects,
 * no mutation apart from none). Items without content/tokens fall back to
 * pure relevance.
 */
export function mmrSelect(items, {
  limit = 0, lambda = RECALL_DIVERSITY.mmrLambda,
  contentOf = (item) => item?.content,
  relevance = relevanceOf,
} = {}) {
  const pool = (Array.isArray(items) ? items : []).filter(Boolean)
  const want = Number.isInteger(limit) && limit > 0 ? limit : pool.length
  const lam = Number.isFinite(Number(lambda))
    ? Math.min(RECALL_DIVERSITY.mmrLambdaMax, Math.max(RECALL_DIVERSITY.mmrLambdaMin, Number(lambda)))
    : RECALL_DIVERSITY.mmrLambda
  if (pool.length <= want) return pool.slice()
  const remaining = pool.map((item) => ({ item, tokens: tokensFor(contentOf(item)), rel: relevance(item) }))
  const selected = []
  const selectedTokens = []
  while (selected.length < want && remaining.length > 0) {
    let bestIndex = 0
    let bestScore = -Infinity
    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i]
      let maxSim = 0
      if (cand.tokens.size >= RECALL_DIVERSITY.minTokens) {
        for (const other of selectedTokens) {
          if (other.size < RECALL_DIVERSITY.minTokens) continue
          const sim = jaccardSets(cand.tokens, other)
          if (sim > maxSim) maxSim = sim
        }
      }
      const score = lam * cand.rel - (1 - lam) * maxSim
      if (score > bestScore) { bestScore = score; bestIndex = i }
    }
    const chosen = remaining.splice(bestIndex, 1)[0]
    selected.push(chosen.item)
    selectedTokens.push(chosen.tokens)
  }
  return selected
}

/**
 * Multiply the hybrid score of items recently injected in ANOTHER conversation
 * by `factor` (soft demotion; never removes them). Mutates `ranked` in place.
 * Items get `recentInjected: true` so traces can explain the demotion.
 * @returns {number} how many items were touched
 */
export function applyRecentInjectedDecay(ranked, recentIds, {
  factor = 0.7, scoreKeys = ['hybridScore', 'score'],
} = {}) {
  if (!Array.isArray(ranked) || !(recentIds instanceof Set) || recentIds.size === 0) return 0
  const f = Number.isFinite(Number(factor)) ? Math.min(1, Math.max(0.05, Number(factor))) : 0.7
  let touched = 0
  for (const row of ranked) {
    if (!row || typeof row !== 'object') continue
    const id = row.owner_id ?? row.id
    if (typeof id !== 'string' || !recentIds.has(id)) continue
    let changed = false
    for (const key of scoreKeys) {
      if (Number.isFinite(Number(row[key]))) { row[key] = Number(row[key]) * f; changed = true }
    }
    if (changed) { row.recentInjected = true; touched += 1 }
  }
  return touched
}
