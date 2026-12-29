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

export const EPISODE_DECAY_DEFAULTS = Object.freeze({
  days: 30,
  maxDays: 3650,
  sampleSize: 20,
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

/** 收集「被用过」的 episode id 集合（subject 内）。 */
export function collectUsedEpisodeIds(db, subjectId = 'default') {
  const used = new Set()
  const add = (id) => { if (typeof id === 'string' && id.length > 0) used.add(id) }
  try {
    for (const row of db.prepare('SELECT injected_ids_json, selected_ids_json FROM recall_traces').all()) {
      for (const id of parseIdList(row.injected_ids_json)) add(id)
      for (const id of parseIdList(row.selected_ids_json)) add(id)
    }
  } catch { /* pre-trace schema: ignore */ }
  try {
    for (const row of db.prepare('SELECT source_refs_json FROM diary_entries WHERE subject_id = ?').all(subjectId)) {
      for (const id of parseIdList(row.source_refs_json)) add(id)
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT evidence_refs_json FROM memory_entries WHERE subject_id = ?').all(subjectId)) {
      for (const ref of parseArray(row.evidence_refs_json)) {
        if (ref && typeof ref === 'object' && ref.type === 'episode') add(ref.id)
        else if (typeof ref === 'string') add(ref.startsWith('episode:') ? episodeIdFromRef(ref) : ref)
      }
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT episode_id FROM episode_corrections').all()) add(row.episode_id)
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT evidence_ref FROM relationship_evidence WHERE subject_id = ?').all(subjectId)) {
      add(episodeIdFromRef(row.evidence_ref))
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare("SELECT evidence_ref FROM relation_evidence WHERE subject_id = ? AND (evidence_kind IS NULL OR evidence_kind = 'episode')").all(subjectId)) {
      add(episodeIdFromRef(row.evidence_ref))
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare('SELECT source_ref FROM encoding_candidates WHERE subject_id = ?').all(subjectId)) {
      add(typeof row.source_ref === 'string' ? row.source_ref : null)
    }
  } catch { /* best effort */ }
  try {
    for (const row of db.prepare("SELECT owner_id FROM context_tags WHERE subject_id = ? AND owner_kind = 'episode'").all(subjectId)) {
      add(row.owner_id)
    }
  } catch { /* best effort */ }
  return used
}

/** 只读盘点：counts + eligible id 列表（按 created_at 升序，最老的在前）。 */
export function planEpisodeDecay(db, {
  subjectId = 'default', now = Date.now(), days = EPISODE_DECAY_DEFAULTS.days,
} = {}) {
  const dayCount = Math.min(EPISODE_DECAY_DEFAULTS.maxDays,
    Math.max(1, Number(days) || EPISODE_DECAY_DEFAULTS.days))
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const cutoff = nowMs - dayCount * 86_400_000
  const used = collectUsedEpisodeIds(db, subjectId)
  const rows = db.prepare('SELECT id, created_at FROM episodes WHERE subject_id = ? AND deleted = 0').all(subjectId)
  const eligible = []
  let keptRecent = 0
  let keptUsed = 0
  for (const row of rows) {
    const createdAt = Number(row.created_at) || 0
    if (createdAt >= cutoff) { keptRecent += 1; continue }
    if (used.has(row.id)) { keptUsed += 1; continue }
    eligible.push({ id: row.id, createdAt })
  }
  eligible.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)))
  const ids = eligible.map((item) => item.id)
  return {
    ok: true,
    subjectId,
    days: dayCount,
    cutoff,
    counts: {
      active: rows.length,
      eligible: ids.length,
      keptRecent,
      keptUsed,
      used: used.size,
    },
    sample: ids.slice(0, EPISODE_DECAY_DEFAULTS.sampleSize),
    ids,
  }
}

/** 应用归档（调用方负责 WriterLease；本函数自己开事务；可重复执行）。 */
export function applyEpisodeDecay(store, {
  subjectId = 'default', now = Date.now(), days = EPISODE_DECAY_DEFAULTS.days,
} = {}) {
  const db = store.db
  const plan = planEpisodeDecay(db, { subjectId, now, days })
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
        JSON.stringify({ days: plan.days, cutoff: plan.cutoff, episodes }), Number.isFinite(Number(now)) ? Number(now) : Date.now())
    return { episodes, auditLogged: true, counts: plan.counts, days: plan.days, cutoff: plan.cutoff }
  })
}
