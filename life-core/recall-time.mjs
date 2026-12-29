/**
 * recall-time.mjs — v2.39.0 时间感知召回（validity window）.
 *
 * 参考 graphiti / mem0 / supermemory 的「有效窗口 / 时间感知检索」：
 *   - 事实（memory_entries）有 valid_from / valid_to：默认只放「现在有效」的
 *     （valid_from <= now 且 valid_to 为空或 > now）；
 *   - 问句里带「以前 / 上次 / 上周 / 昨天 / 当时…」→ 时间意图 `past`，放宽
 *     （不按有效窗口过滤，旧事实也放行）；
 *   - 问句里带「现在 / 目前 / 今天 / 最近…」→ 意图 `current`（默认）；
 *   - `expireDueEntries` 把 valid_to 到期的 active 临时事实置 `expired`
 *     （不删原文；expired 不再进 FTS 召回，因为 searchEntriesFts 只读 active）。
 * 纯函数 + 两个只读/单表 UPDATE 的 helper；best effort，坏数据静默降级。
 */
export const RECALL_TIME = Object.freeze({
  defaultIntent: 'current',
  intents: Object.freeze(['current', 'past']),
  pastKeywords: Object.freeze([
    '以前', '之前', '先前', '早前', '以往', '过去', '曾经', '原来', '起初', '当初', '当年',
    '上次', '上回', '上周', '上个月', '上月', '去年', '昨天', '前天', '前几天', '那天', '那次',
    '当时', '那时', '那时候', '小时候', '早些时候',
  ]),
  nowKeywords: Object.freeze(['现在', '当前', '目前', '如今', '眼下', '此刻', '今天', '这周', '本周', '最近', '刚刚', '刚才']),
  maxMatched: 5,
})

function clean(value) {
  return String(value ?? '').toLowerCase()
}

/**
 * 问句的时间意图：命中过去词 → `past`（放宽）；否则 `current`（默认，按有效窗口）。
 * @returns {{intent: 'current'|'past', matched: string[]}}
 */
export function detectTimeIntent(query) {
  const text = clean(query)
  if (!text) return { intent: RECALL_TIME.defaultIntent, matched: [] }
  const past = []
  for (const word of RECALL_TIME.pastKeywords) {
    if (text.includes(word)) {
      past.push(word)
      if (past.length >= RECALL_TIME.maxMatched) break
    }
  }
  if (past.length > 0) return { intent: 'past', matched: past }
  const now = []
  for (const word of RECALL_TIME.nowKeywords) {
    if (text.includes(word)) {
      now.push(word)
      if (now.length >= RECALL_TIME.maxMatched) break
    }
  }
  return { intent: 'current', matched: now }
}

export function normalizeTimeIntent(value) {
  return value === 'past' ? 'past' : RECALL_TIME.defaultIntent
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** v2.44.0 审计 P1-2：null/undefined/'' 视为缺省（不能 Number(null)=0）。 */
function nowOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 一条记忆在 now 时刻是否在有效窗口内（缺字段 = 一直有效）。 */
export function entryValidAt(row, now = Date.now()) {
  const at = nowOr(now, Date.now())
  const from = finiteOrNull(row?.valid_from ?? row?.validFrom)
  const to = finiteOrNull(row?.valid_to ?? row?.validTo)
  if (from !== null && from > at) return false
  if (to !== null && to <= at) return false
  return true
}

/**
 * 按时间窗过滤召回命中（只对 memory_entry；episode 原文不受影响）。
 *  - intent=`past` → 放宽：全部保留（旧事实也放行）；
 *  - intent=`current`（默认）→ 丢掉 valid_to <= now 的（`expired`）与
 *    valid_from > now 的（`not_yet_valid`）。
 * @returns {{kept: Array<object>, suppressed: Array<{id: string, reason: string}>, intent: string, matched: string[]}}
 */
export function filterHitsByTimeWindow(hits, { query = '', now = Date.now(), intent = null } = {}) {
  const list = Array.isArray(hits) ? hits : []
  const detected = intent ? { intent: normalizeTimeIntent(intent), matched: [] } : detectTimeIntent(query)
  const at = nowOr(now, Date.now())
  if (detected.intent === 'past') {
    // v2.44.0 审计 P2-2：past 只放宽 valid_to（过期也放行）；valid_from > now
    // 的「尚未生效」条目（例如迁移计划）仍然不放行。
    const kept = []
    const suppressed = []
    for (const hit of list) {
      if (!hit || typeof hit !== 'object') continue
      const kind = hit.source_kind ?? hit.sourceKind ?? null
      if (kind !== 'memory_entry') { kept.push(hit); continue }
      const from = finiteOrNull(hit.valid_from ?? hit.validFrom)
      if (from !== null && from > at) {
        suppressed.push({ id: String(hit.id), reason: 'not_yet_valid' })
        continue
      }
      kept.push(hit)
    }
    return { kept, suppressed, intent: detected.intent, matched: detected.matched }
  }
  const kept = []
  const suppressed = []
  for (const hit of list) {
    if (!hit || typeof hit !== 'object') continue
    const kind = hit.source_kind ?? hit.sourceKind ?? null
    if (kind !== 'memory_entry') { kept.push(hit); continue }
    const from = finiteOrNull(hit.valid_from ?? hit.validFrom)
    const to = finiteOrNull(hit.valid_to ?? hit.validTo)
    if (to !== null && to <= at) {
      suppressed.push({ id: String(hit.id), reason: 'expired' })
      continue
    }
    if (from !== null && from > at) {
      suppressed.push({ id: String(hit.id), reason: 'not_yet_valid' })
      continue
    }
    kept.push(hit)
  }
  return { kept, suppressed, intent: detected.intent, matched: detected.matched }
}

/**
 * 把 valid_to 到期的 active 临时事实置 `expired`（不删原文；expired 不再进 FTS 召回）。
 * 返回 { expired, ids }。幂等：第二次 0 条。
 */
export function expireDueEntries(db, { subjectId = 'default', now = Date.now() } = {}) {
  if (!db || typeof db.prepare !== 'function') return { expired: 0, ids: [] }
  const at = nowOr(now, Date.now())
  try {
    const rows = db.prepare(
      `SELECT id FROM memory_entries
       WHERE subject_id = ? AND status = 'active' AND valid_to IS NOT NULL AND valid_to <= ?
       ORDER BY id`,
    ).all(subjectId, at)
    if (!Array.isArray(rows) || rows.length === 0) return { expired: 0, ids: [] }
    const update = db.prepare("UPDATE memory_entries SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'active'")
    let expired = 0
    const ids = []
    for (const row of rows) {
      if (update.run(at, row.id).changes === 1) { expired += 1; ids.push(String(row.id)) }
    }
    return { expired, ids }
  } catch { return { expired: 0, ids: [] } }
}
