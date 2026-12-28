/**
 * diary-backfill.mjs — v2.17.0「日记止血」：积压盘点 + 死引用清理 + drain 循环 + HTTP 日记模型。
 *
 * 背景：v2.14.0 清理后 live 里有 223 条 episodes 还没被任何日记覆盖；旧的
 * planDiaryWindow 从最早窗口往后补、BackfillLimiter 12 篇/天，连着几天都在
 * 补 2026-12-24（100 篇日记 day=12-24）。v2.17.0 起 plan 先写最近窗口（today
 * first，见 diary-policy.mjs），本模块提供：
 *   - summarizeDiaryBackfill(db)：只读盘点——覆盖/未覆盖、按天、死引用、还差几篇；
 *   - pruneDeadDiaryRefs(db,{dryRun})：清 diary source_refs 里指向已删 episode 的引用；
 *   - drainDiaryBackfill(store,{model,now,max})：循环 plan→write 直到没有可写的；
 *   - createHttpDiaryModel({baseUrl,apiKey,model})：OpenAI 兼容 /chat/completions 的
 *     writeDiary 适配器（CLI drain 用；DSH 内的 capture 仍走它的 ctx 模型）。
 */
import { randomUUID } from 'node:crypto'
import { planDiaryWindow, writeDiaryForWindow, localDay } from './diary-policy.mjs'

function parseRefs(raw) {
  if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string')
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : []
  } catch { return [] }
}

/** 只读盘点：覆盖/未覆盖（按天）、死引用、模拟 plan 还差几篇。 */
export function summarizeDiaryBackfill(db, { subjectId = 'default', now = Date.now(), policy = {}, maxPlans = 500 } = {}) {
  const episodes = db.prepare(
    'SELECT id, session_id, created_at, content FROM episodes WHERE subject_id = ? AND deleted = 0 ORDER BY created_at',
  ).all(subjectId)
  const diaries = db.prepare('SELECT id, day, source_refs_json, created_at, text FROM diary_entries WHERE subject_id = ?').all(subjectId)
  const covered = new Set()
  for (const diary of diaries) for (const ref of parseRefs(diary.source_refs_json)) covered.add(ref)
  const activeIds = new Set(episodes.map((e) => e.id))
  let deadRefs = 0
  const deadRefIds = new Set()
  for (const diary of diaries) {
    for (const ref of parseRefs(diary.source_refs_json)) {
      if (activeIds.has(ref)) continue
      deadRefs += 1
      deadRefIds.add(ref)
    }
  }
  const uncoveredByDay = {}
  for (const episode of episodes) {
    if (covered.has(episode.id)) continue
    const day = localDay(episode.created_at)
    uncoveredByDay[day] = (uncoveredByDay[day] ?? 0) + 1
  }
  const sim = diaries.map((d) => ({ id: d.id, day: d.day, sourceRefs: parseRefs(d.source_refs_json), created_at: d.created_at }))
  const plans = []
  for (let i = 0; i < maxPlans; i += 1) {
    const plan = planDiaryWindow({ subjectId, now, episodes, existingDiaries: sim, policy })
    if (!plan.due) break
    plans.push({ day: plan.day ?? null, episodes: plan.episodeCount ?? 0, kind: plan.kind ?? 'idle' })
    sim.push({ id: plan.id, day: plan.day, sourceRefs: plan.episodeIds ?? [] })
  }
  return {
    episodes: episodes.length,
    diaries: diaries.length,
    covered: covered.size,
    coveredActive: episodes.filter((e) => covered.has(e.id)).length,
    uncovered: episodes.length - episodes.filter((e) => covered.has(e.id)).length,
    uncoveredByDay,
    deadRefs,
    deadRefIds: deadRefIds.size,
    plansPending: plans.length,
    planDays: [...new Set(plans.map((p) => p.day))].slice(0, 12),
    firstPlans: plans.slice(0, 8),
  }
}

/** 清 diary source_refs 里指向已删/缺失 episode 的引用（dryRun 默认 true，不写库）。 */
export function pruneDeadDiaryRefs(db, { subjectId = 'default', dryRun = true, now = Date.now() } = {}) {
  const active = new Set(db.prepare('SELECT id FROM episodes WHERE subject_id = ? AND deleted = 0').all(subjectId).map((r) => r.id))
  const rows = db.prepare('SELECT id, source_refs_json FROM diary_entries WHERE subject_id = ?').all(subjectId)
  const updates = []
  let removed = 0
  for (const row of rows) {
    const refs = parseRefs(row.source_refs_json)
    const keep = refs.filter((ref) => active.has(ref))
    if (keep.length === refs.length) continue
    removed += refs.length - keep.length
    updates.push({ id: row.id, refs: keep })
  }
  if (!dryRun) {
    const stmt = db.prepare('UPDATE diary_entries SET source_refs_json = ?, updated_at = ? WHERE id = ?')
    for (const update of updates) stmt.run(JSON.stringify(update.refs), now, update.id)
  }
  return { diaries: rows.length, touched: updates.length, removed }
}

/**
 * drain：反复 plan→write 直到没有可写的窗口（或失败/达到 max）。
 * 复用 diary-policy 的 planDiaryWindow / writeDiaryForWindow（含校验、生命周期、
 * 事务与 addDiary）。失败即停（避免对同一 plan 死循环），返回最后结果。
 */
export async function drainDiaryBackfill(store, {
  subjectId = 'default', now = Date.now(), model, policy = {}, max = 500,
} = {}) {
  if (!model || typeof model.writeDiary !== 'function') throw new Error('drainDiaryBackfill requires a model.writeDiary')
  const written = []
  const failures = []
  let lastReason = null
  let attempted = 0
  const RETRYABLE = new Set(['validation_failed', 'model_error'])
  for (let i = 0; i < max; i += 1) {
    const episodes = typeof store.listEpisodes === 'function' ? store.listEpisodes(subjectId) : []
    const existingDiaries = typeof store.listDiaries === 'function' ? store.listDiaries(subjectId) : []
    const plan = planDiaryWindow({ subjectId, now, episodes, existingDiaries, policy })
    if (!plan.due) { lastReason = plan.reason ?? 'not_due'; break }
    let result = null
    // v2.17.0: a model retry is cheap compared with a stalled backlog; a
    // validation_failed (e.g. the model copied a 24-char run of the source
    // text) or a transient model_error gets up to 3 fresh samples.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      attempted += 1
      result = await writeDiaryForWindow({ store, model, subjectId, plan, now, policy })
      if (result.written) break
      if (!RETRYABLE.has(result.reason)) break
    }
    if (!result?.written) {
      failures.push({ day: plan.day ?? null, reason: result?.reason ?? 'unknown', id: plan.id ?? null })
      lastReason = result?.reason ?? 'write_failed'
      break
    }
    written.push({ id: result.id, day: result.day, episodes: Array.isArray(result.sourceRefs) ? result.sourceRefs.length : 0 })
  }
  return { attempted, written: written.length, failures, lastReason, items: written }
}

/** OpenAI 兼容 /chat/completions 的 writeDiary 适配器（CLI drain 用）。 */
export function createHttpDiaryModel({ baseUrl, apiKey, model = 'deepseek-v4.1-flash-1214', timeoutMs = 60000 } = {}) {
  if (!baseUrl || !apiKey) throw new Error('createHttpDiaryModel requires baseUrl and apiKey')
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`
  return {
    async writeDiary({ day, episodes = [] }) {
      const prompt = `写一段第一人称日记，必须出现“我”，300字以内，有选择、不逐字复述、不强化依恋或负罪感。日期 ${day}。材料：\n${episodes.map((e) => `- ${e.content}`).join('\n')}`
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.8,
          max_tokens: 1200,
          messages: [
            { role: 'system', content: '你是日记作者。只写日记正文。' },
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`diary model HTTP ${res.status}`)
      const data = await res.json()
      const text = data?.choices?.[0]?.message?.content
      if (typeof text !== 'string' || text.trim().length === 0) throw new Error('diary model returned no text')
      return text.trim()
    },
  }
}

/** 写一条 diary_backfill audit（只计数，不落正文）。 */
export function recordDiaryBackfillAudit(store, { subjectId = 'default', now = Date.now(), payload = {} } = {}) {
  store.db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(`audit:${randomUUID()}`, subjectId, 'diary_backfill_drained', JSON.stringify(payload), now)
}
