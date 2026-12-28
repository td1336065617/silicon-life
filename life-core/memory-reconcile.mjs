/**
 * memory-reconcile.mjs — v2.8.0「记忆可信度对账」。
 *
 * 《一个智慧生命还缺什么》E：每周把「被引用过的记忆」和「被纠正过的记忆」列出来审，
 * 防「越记越错」。纯只读（SELECT only）：不写表、不改召回、不改信任。
 *
 *  - referenced: 窗口内 recall_traces 的 injected/selected 里出现过的 episode（按次数排序；
 *    corrected 标记它是否被纠正过）
 *  - corrected: 窗口内的 episode_corrections（旧文/新文/原因/谁改），并算出
 *    `referencedAfter`——纠正之后又被召回注入过几次（>0 是复核重点）
 */
export const MEMORY_RECONCILE_LIMITS = Object.freeze({
  defaultDays: 7,
  maxDays: 90,
  maxTraces: 500,
  maxItems: 50,
  snippetChars: 80,
})

function parseIdList(text) {
  try {
    const value = JSON.parse(String(text ?? '[]'))
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.length > 0) : []
  } catch { return [] }
}

function snippet(text, max = MEMORY_RECONCILE_LIMITS.snippetChars) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function reconcileMemories(db, { subjectId = 'default', now = Date.now(), days = MEMORY_RECONCILE_LIMITS.defaultDays } = {}) {
  if (!db || typeof db.prepare !== 'function') return { ok: false, error: 'db_required' }
  const windowDays = Math.min(MEMORY_RECONCILE_LIMITS.maxDays, Math.max(1, Number(days) || MEMORY_RECONCILE_LIMITS.defaultDays))
  const since = Number(now) - windowDays * 86_400_000

  let traceRows = []
  try {
    traceRows = db.prepare(`SELECT injected_ids_json, selected_ids_json, created_at FROM recall_traces
      WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?`).all(since, MEMORY_RECONCILE_LIMITS.maxTraces) ?? []
  } catch { traceRows = [] }
  const traces = traceRows.map((row) => ({
    at: Number(row.created_at) || 0,
    // v2.13.0 审计 P2（A-2/C-1）：真实 trace 的 injected 与 selected 是同一批 id——
    // 每个 trace 内先去重再计数，否则 recallCount 恰好 ×2。
    ids: [...new Set([...parseIdList(row.injected_ids_json), ...parseIdList(row.selected_ids_json)])],
  }))
  const counts = new Map()
  for (const trace of traces) for (const id of trace.ids) counts.set(id, (counts.get(id) ?? 0) + 1)

  let correctionRows = []
  try {
    correctionRows = db.prepare(`SELECT c.episode_id, c.old_content, c.new_content, c.reason, c.corrected_by, c.created_at, e.subject_id
      FROM episode_corrections c LEFT JOIN episodes e ON e.id = c.episode_id
      WHERE c.created_at >= ? AND (e.deleted IS NULL OR e.deleted = 0)
      ORDER BY c.created_at DESC LIMIT ?`).all(since, MEMORY_RECONCILE_LIMITS.maxItems * 4) ?? []
  } catch { correctionRows = [] }
  correctionRows = correctionRows.filter((row) => row.subject_id == null || row.subject_id === subjectId)

  const correctedByEpisode = new Map()
  for (const row of correctionRows) if (!correctedByEpisode.has(row.episode_id)) correctedByEpisode.set(row.episode_id, row)

  let episodeStmt = null
  // v2.13.0 审计 P2（A-3）：软删的 episode 不进 referenced / corrected 名单。
  try { episodeStmt = db.prepare('SELECT id, subject_id, content FROM episodes WHERE id = ? AND deleted = 0') } catch { episodeStmt = null }

  const referenced = []
  for (const [id, recallCount] of counts) {
    let row = null
    try { row = episodeStmt ? episodeStmt.get(id) : null } catch { row = null }
    if (!row || row.subject_id !== subjectId) continue
    referenced.push({ id, content: snippet(row.content), recallCount, corrected: correctedByEpisode.has(id) })
  }
  referenced.sort((a, b) => b.recallCount - a.recallCount || String(a.id).localeCompare(String(b.id)))

  const corrected = correctionRows.map((row) => ({
    episodeId: row.episode_id,
    oldContent: snippet(row.old_content),
    newContent: snippet(row.new_content),
    reason: row.reason ?? null,
    correctedBy: row.corrected_by ?? null,
    at: Number(row.created_at) || 0,
    referencedAfter: traces.filter((trace) => trace.at > (Number(row.created_at) || 0) && trace.ids.includes(row.episode_id)).length,
  }))

  const referencedTop = referenced.slice(0, MEMORY_RECONCILE_LIMITS.maxItems)
  const correctedTop = corrected.slice(0, MEMORY_RECONCILE_LIMITS.maxItems)
  return {
    ok: true,
    windowDays,
    generatedAt: Number(now),
    referenced: referencedTop,
    corrected: correctedTop,
    totals: {
      referenced: referenced.length,
      corrected: corrected.length,
      correctedStillRecalled: corrected.filter((item) => item.referencedAfter > 0).length,
      referencedAndCorrected: referenced.filter((item) => item.corrected).length,
    },
  }
}
