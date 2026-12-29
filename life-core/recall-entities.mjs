/**
 * recall-entities.mjs — v2.39.0 实体信号进检索打分（graph entity boost）.
 *
 * 参考 hindsight / agentmemory / MemOS 的「entity linking 进召回打分」：
 *   - query 里提到已确认实体（entities.status='confirmed' 的 canonical_name 或
 *     entity_aliases 别名出现在问句里）→ 命中实体的记忆/原文获得一路 `entityScore`
 *     （与 BM25/语义并列，加在 hybridScore 上，最多 +0.10）；
 *   - 证据链：已确认 relation 的 relation_evidence（evidence_kind='episode'）指向的
 *     原文 episode 也算命中；trace 记 `entityHits`（只记 alias/entityId，不记正文）。
 * 只读、确定性、best effort：缺表/缺列/坏数据静默返回「没有匹配」。
 */
export const ENTITY_RECALL = Object.freeze({
  boostPerEntity: 0.05,
  maxBoost: 0.10,
  maxEntities: 5,
  maxAliasRows: 5000,
})

function lower(value) {
  return String(value ?? '').trim().toLowerCase()
}

/**
 * Find confirmed entities whose canonical name or alias appears in the query.
 * @returns {Array<{alias: string, entityId: string, canonicalName: string, type: string}>}
 */
export function findQueryEntities(db, { subjectId = 'default', query = '' } = {}) {
  const text = lower(query)
  if (!text || !db || typeof db.prepare !== 'function') return []
  try {
    const rows = db.prepare(
      `SELECT ea.alias AS alias, e.id AS entity_id, e.canonical_name AS canonical_name, e.type AS type
         FROM entity_aliases ea
         JOIN entities e ON e.id = ea.entity_id
        WHERE ea.subject_id = ? AND e.subject_id = ? AND e.status = 'confirmed'
        ORDER BY LENGTH(ea.alias) DESC, ea.alias, e.id
        LIMIT ?`,
    ).all(subjectId, subjectId, ENTITY_RECALL.maxAliasRows)
    const byEntity = new Map()
    for (const row of rows ?? []) {
      const alias = lower(row.alias)
      const name = lower(row.canonical_name)
      let hit = null
      if (alias.length >= 2 && text.includes(alias)) hit = String(row.alias)
      else if (name.length >= 2 && text.includes(name)) hit = String(row.canonical_name)
      if (!hit) continue
      const entityId = String(row.entity_id)
      if (byEntity.has(entityId)) continue
      byEntity.set(entityId, {
        alias: hit, entityId, canonicalName: String(row.canonical_name ?? ''), type: String(row.type ?? ''),
      })
      if (byEntity.size >= ENTITY_RECALL.maxEntities) break
    }
    return [...byEntity.values()]
  } catch { return [] }
}

function episodeIdFromRef(ref) {
  const value = String(ref ?? '').trim()
  if (!value.startsWith('episode:')) return null
  let id = value.slice('episode:'.length)
  const hash = id.indexOf('#')
  if (hash >= 0) id = id.slice(0, hash)
  return id.length > 0 ? id : null
}

/**
 * Episode ids whose confirmed relations point at one of the matched entities
 * (relation_evidence.evidence_kind='episode'). Empty on any schema gap.
 * @returns {Set<string>}
 */
export function evidenceEpisodeIdsForEntities(db, { subjectId = 'default', entityIds = [] } = {}) {
  const out = new Set()
  const ids = [...new Set((Array.isArray(entityIds) ? entityIds : []).filter(Boolean))].slice(0, ENTITY_RECALL.maxEntities)
  if (ids.length === 0 || !db || typeof db.prepare !== 'function') return out
  try {
    const marks = ids.map(() => '?').join(', ')
    const rows = db.prepare(
      `SELECT DISTINCT re.evidence_ref AS evidence_ref
         FROM relation_evidence re
         JOIN relations r ON r.id = re.relation_id
        WHERE r.subject_id = ? AND r.status = 'confirmed' AND re.state = 'active'
          AND re.evidence_kind = 'episode'
          AND (r.from_entity_id IN (${marks}) OR r.to_entity_id IN (${marks}))`,
    ).all(subjectId, ...ids, ...ids)
    for (const row of rows ?? []) {
      const id = episodeIdFromRef(row.evidence_ref)
      if (id) out.add(id)
    }
  } catch { /* older schema: no graph tables */ }
  return out
}

/**
 * Add entity signal to ranked/hit rows in place. A row matches when its content
 * contains a matched entity's alias/canonical name, or (for episodes) when a
 * confirmed relation's evidence points at it.
 * Sets `entityHits` (aliases) and `entityScore`, and adds it to `hybridScore`
 * (clamped 0..1) when those fields exist. Returns touched count.
 * @returns {number}
 */
export function applyEntityBoost(rows, matches = [], { evidenceEpisodeIds = new Set() } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const entities = Array.isArray(matches) ? matches.slice(0, ENTITY_RECALL.maxEntities) : []
  if (list.length === 0 || entities.length === 0) return 0
  let touched = 0
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    // v2.44.0 审计 P1-1：_recallHybrid 交给这里的行没有顶层 content（只有
    // ftsHit / vecHit.content）；sync 行有 content。两路兼容。
    const content = lower(row.content ?? row.ftsHit?.content ?? row.vecHit?.content)
    const kind = row.source_kind ?? row.sourceKind ?? null
    const hits = []
    for (const entity of entities) {
      const alias = lower(entity.alias)
      const name = lower(entity.canonicalName)
      const byContent = (alias.length >= 2 && content.includes(alias)) || (name.length >= 2 && content.includes(name))
      const byEvidence = kind === 'episode' && evidenceEpisodeIds instanceof Set && evidenceEpisodeIds.has(String(row.id ?? row.owner_id ?? ''))
      if (byContent || byEvidence) hits.push(String(entity.alias || entity.canonicalName || entity.entityId))
    }
    if (hits.length === 0) continue
    const unique = [...new Set(hits)]
    const score = Math.min(ENTITY_RECALL.maxBoost, ENTITY_RECALL.boostPerEntity * unique.length)
    row.entityHits = unique
    row.entityScore = score
    if (Number.isFinite(Number(row.hybridScore))) {
      const next = Math.min(1, Math.max(0, Number(row.hybridScore) + score))
      row.hybridScore = next
      if (Number.isFinite(Number(row.score))) row.score = next
    }
    touched += 1
  }
  return touched
}
