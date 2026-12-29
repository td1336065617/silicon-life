/**
 * episode-decay.mjs — v2.22.0「记忆分层余项」：episode 衰减/归档 TTL。
 *
 * 长期记忆里 episode 不再是永久的：超过 N 天（默认 30）且「从未被用过」的
 * episode 归档（软删 + audit）；被用过的、还年轻的都留下。
 *
 * 「用过」的口径（任一算，宁保守勿误删）：
 *  - recall_traces 的 injected_ids_json / selected_ids_json 里出现过
 *  - diary_entries.source_refs_json（日记引用）
 *  - memory_entries.evidence_refs_json（{type:'episode', id} 或 'episode:<id>'）
 *  - episode_corrections.episode_id（被纠正）
 *  - relationship_evidence / relation_evidence 的 evidence_ref
 *  - encoding_candidates.source_ref（还有候选挂着）
 *  - context_tags（owner_kind='episode'）
 *
 * 纯只读 plan；apply 在一个事务里 deleteEpisode（软删 + FTS）→ audit_log
 * `episodes_decayed`（只计数，不落正文）。可重复执行（第二次 0 条）。
 */
import { randomUUID } from 'node:crypto'
import { decayFactorForSubject } from './people-rules.mjs'
import { emotionMemoryFactor, episodeEmotionIntensityMap } from './emotion-memory.mjs'

export const EPISODE_DECAY_DEFAULTS = Object.freeze({
  days: 30,
  maxDays: 3650,
  sampleSize: 20,
  // v2.39.0 衰减按使用加强：用过的 episode 保留期限 ×(1+使用次数)，封顶 5 倍；
  // 用过的也会在「上次使用 + days×倍率」之后过期（不是永久保留）。
  maxUsageMultiplier: 5,
})

function parseArray(text) {
  try {
    const value = JSON.parse(String(text ?? '[]'))
    return Array.isArray(value) ? value : []
  } catch { return [] }
}

function parseIdList(text) {
  return parseArray(text).filter((item) => typeof item === 'string' && item.length > 0)
}

/** 'episode:<id>#<hash8>' / '<id>' → '<id>'；不像 episode 引用就返回 null。 */
function episodeIdFromRef(ref) {
  let value = String(ref ?? '').trim()
  if (!value) return null
  if (!value.startsWith('episode:')) return null
  value = value.slice('episode:'.length)
  const hash = value.indexOf('#')
  if (hash >= 0) value = value.slice(0, hash)
  return value.length > 0 ? value : null
}

/**
 * v2.39.0：收集每个 episode 的「使用」记录（subject 内）。
 * @returns {Map<string, {count: number, lastUsedAt: number|null}>}
 */
export function collectEpisodeUsage(db, subjectId = 'default') {
  const usage = new Map()
  const touch = (id, at = null) => {
    if (typeof id !== 'string' || id.length === 0) return
    const cur = usage.get(id) ?? { count: 0, lastUsedAt: null }
    cur.count += 1
    const ts = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : null
    if (ts !== null && (cur.lastUsedAt === null || ts > cur.lastUsedAt)) cur.lastUsedAt = ts
    usage.set(id, cur)
  }
  try {
    // v2.44.0 审计 P2-4：按 subject 过滤（以前全表扫，多 subject 会串）。
    // subject_id 是 additive 列（ensureRecallTraceSchema 才加）：老库没有这列 → 退回旧查询。
    let traceRows
    try {
      traceRows = db.prepare('SELECT injected_ids_json, selected_ids_json, created_at FROM recall_traces WHERE subject_id = ?').all(subjectId)
    } catch {
      traceRows = db.prepare('SELECT injected_ids_json, selected_ids_json, created_at FROM recall_traces').all()
    }
    for (const row of traceRows) {
      // 一条 trace 里 injected 与 selected 常常是同一批 id：按 trace 去重后只算一次「使用」。
      const ids = new Set([...parseIdList(row.injected_ids_json), ...parseIdList(row.selected_ids_json)])
      for (const id of ids) touch(id, row.created_at)
    }
  } catch { /* pre-trace schema: ignore */ }
  try {
    for (const row of db.prepare('SELECT source_refs_json, created_at FROM diary_entries WHERE subject_id = ?').all(subjectId)) {
      for (const id of parseIdList(row.source_refs_json)) touch(id, row.created_at)
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT evidence_refs_json, created_at FROM memory_entries WHERE subject_id = ?').all(subjectId)) {
      for (const ref of parseArray(row.evidence_refs_json)) {
        if (ref && typeof ref === 'object' && ref.type === 'episode') touch(ref.id, row.created_at)
        else if (typeof ref === 'string') touch(ref.startsWith('episode:') ? episodeIdFromRef(ref) : ref, row.created_at)
      }
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare(`SELECT ec.episode_id AS episode_id, ec.created_at AS created_at
      FROM episode_corrections ec JOIN episodes e ON e.id = ec.episode_id WHERE e.subject_id = ?`).all(subjectId)) touch(row.episode_id, row.created_at)
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT evidence_ref, observed_at FROM relationship_evidence WHERE subject_id = ?').all(subjectId)) {
      touch(episodeIdFromRef(row.evidence_ref), row.observed_at)
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare("SELECT evidence_ref, observed_at FROM relation_evidence WHERE subject_id = ? AND (evidence_kind IS NULL OR evidence_kind = 'episode')").all(subjectId)) {
      touch(episodeIdFromRef(row.evidence_ref), row.observed_at)
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT source_ref, created_at FROM encoding_candidates WHERE subject_id = ?').all(subjectId)) {
      touch(typeof row.source_ref === 'string' ? row.source_ref : null, row.created_at)
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare("SELECT owner_id, updated_at FROM context_tags WHERE subject_id = ? AND owner_kind = 'episode'").all(subjectId)) {
      touch(row.owner_id, row.updated_at)
    }
  } catch { /* best effort */ }
  return usage
}

/** 收集「被用过」的 episode id 集合（subject 内）。 */
export function collectUsedEpisodeIds(db, subjectId = 'default') {
  return new Set(collectEpisodeUsage(db, subjectId).keys())
}

/** 只读盘点：counts + eligible id 列表（按 created_at 升序，最老的在前）。 */
export function planEpisodeDecay(db, {
  subjectId = 'default', now = Date.now(), days = EPISODE_DECAY_DEFAULTS.days, emotionBoost = false,
} = {}) {
  const dayCount = Math.min(EPISODE_DECAY_DEFAULTS.maxDays,
    Math.max(1, Number(days) || EPISODE_DECAY_DEFAULTS.days))
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  // v2.40.0 D2：owner 的关系档位 → 衰减倍率（0.55–2.4）。没有 owner/表 → 1（旧行为）。
  // 倍数乘在保留天数上：档位越高，记得越久（例如「刻骨」×2.4）；「路过」×0.55 淡得快。
  const decayFactor = decayFactorForSubject(db, subjectId)
  const effectiveDays = dayCount * decayFactor
  const cutoff = nowMs - effectiveDays * 86_400_000
  const usage = collectEpisodeUsage(db, subjectId)
  const emotionIntensities = emotionBoost ? episodeEmotionIntensityMap(db, { subjectId }) : null
  const rows = db.prepare('SELECT id, created_at FROM episodes WHERE subject_id = ? AND deleted = 0').all(subjectId)
  const eligible = []
  let keptRecent = 0
  let keptUsed = 0
  let emotionBoosted = 0
  for (const row of rows) {
    const createdAt = Number(row.created_at) || 0
    // v2.41.0 D5（v2.44.0 更正方向）：被情绪标记触发的 episode 保留期 ×(1 + 0.45×强度)
    // ——情绪越强记得越久（1.0–1.45）；没有标记 → 1（不变）。
    // 默认关（emotionBoost=false）→ 与旧行为完全一致。
    let rowDays = effectiveDays
    if (emotionBoost) {
      const intensity = emotionIntensities.get(row.id) ?? null
      if (intensity !== null) { rowDays = effectiveDays * emotionMemoryFactor(intensity); emotionBoosted += 1 }
    }
    if (createdAt >= nowMs - rowDays * 86_400_000) { keptRecent += 1; continue }
    const used = usage.get(row.id) ?? null
    if (used) {
      // v2.39.0：用过的 episode 不是永久保留——保留期 ×(1+次数)（封顶 maxUsageMultiplier），
      // 锚在「上次使用」（未知则按创建时间）。过了保留期才进 eligible。
      const multiplier = 1 + Math.min(
        EPISODE_DECAY_DEFAULTS.maxUsageMultiplier - 1,
        Math.max(0, Number(used.count) || 0),
      )
      const anchor = Math.max(createdAt, Number.isFinite(Number(used.lastUsedAt)) ? Number(used.lastUsedAt) : 0)
      if (nowMs < anchor + rowDays * multiplier * 86_400_000) { keptUsed += 1; continue }
    }
    eligible.push({ id: row.id, createdAt })
  }
  eligible.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)))
  const ids = eligible.map((item) => item.id)
  return {
    ok: true,
    subjectId,
    days: dayCount,
    decayFactor,
    effectiveDays: Math.round(effectiveDays * 100) / 100,
    emotionBoost: Boolean(emotionBoost),
    cutoff,
    counts: {
      active: rows.length,
      eligible: ids.length,
      keptRecent,
      keptUsed,
      used: usage.size,
      emotionBoosted,
    },
    sample: ids.slice(0, EPISODE_DECAY_DEFAULTS.sampleSize),
    ids,
  }
}

/** 应用归档（调用方负责 WriterLease；本函数自己开事务；可重复执行）。 */
export function applyEpisodeDecay(store, {
  subjectId = 'default', now = Date.now(), days = EPISODE_DECAY_DEFAULTS.days, emotionBoost = false,
} = {}) {
  const db = store.db
  const plan = planEpisodeDecay(db, { subjectId, now, days, emotionBoost })
  if (plan.counts.eligible === 0) {
    return { episodes: 0, auditLogged: false, counts: plan.counts, days: plan.days, cutoff: plan.cutoff }
  }
  return store.transaction(() => {
    let episodes = 0
    for (const id of plan.ids) {
      if (store.deleteEpisode(id)) episodes += 1
    }
    db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`audit:${randomUUID()}`, subjectId, 'episodes_decayed',
        JSON.stringify({ days: plan.days, cutoff: plan.cutoff, episodes, emotionBoost: plan.emotionBoost }),
        Number.isFinite(Number(now)) ? Number(now) : Date.now())
    return { episodes, auditLogged: true, counts: plan.counts, days: plan.days, cutoff: plan.cutoff }
  })
}
