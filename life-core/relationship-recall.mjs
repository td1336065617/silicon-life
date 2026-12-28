/**
 * relationship-recall.mjs — v2.7.0「关系进召回」。
 *
 * 两件小事，都只围绕「关系」这一层：
 *   1) 召回加分：query 里提到了某个关系对象（target，如「小明」）时，把
 *      属于这段关系的证据条目（relationship_evidence.evidence_ref）在当前
 *      召回结果里 +0.08 分并重排——只动排序，不动召回语义的其他部分。
 *   2) 关系块：把「你认识谁 + 一句关系摘要」压成最多 4 行，供 capture 注入
 *      <life-relations>（打招呼用对名字）。
 *
 * 关系摘要本身来自 relationship-service 的固定模板（不含 id、不含原文）。
 */
export const RELATIONSHIP_RECALL = Object.freeze({
  boost: 0.08,
  maxRelationships: 8,
  maxTargetChars: 40,
  maxSummaryChars: 120,
  promptLines: 4,
})

function cleanText(value, max = 120) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * 关系证据 ref → 召回的 candidate key（'episode:<id>' / 'entry:<id>'）。裸 id 视作 episode。
 * relationship-service 写的 ref 形如 `episode:<id>#<hash8>`（v2.7 审计 P1：不剥哈希后缀
 * 会让 keyTargets 在真实证据上永不命中）——值一律取 `#` 之前的部分。
 */
export function normalizeRelationshipEvidenceKey(ref) {
  const raw = String(ref ?? '').trim()
  if (!raw) return null
  const match = /^(episode|entry|memory_entry):(.+)$/.exec(raw)
  if (match) {
    const value = match[2].split('#')[0].trim()
    if (!value) return null
    return `${match[1] === 'memory_entry' ? 'entry' : match[1]}:${value}`
  }
  const bare = raw.split('#')[0].trim()
  return bare ? `episode:${bare}` : null
}

/** 当前 subject 的关系对象（最多 8 条；target 必须非空）。 */
export function listRelationshipTerms(db, subjectId = 'default', { limit = RELATIONSHIP_RECALL.maxRelationships } = {}) {
  if (!db || typeof db.prepare !== 'function') return []
  let rows = []
  try {
    rows = db.prepare(`SELECT id, target, summary, evidence_count, review_needed, updated_at
      FROM relationships WHERE subject_id = ? ORDER BY review_needed DESC, updated_at DESC, id ASC LIMIT ?`)
      .all(subjectId, Number(limit) || RELATIONSHIP_RECALL.maxRelationships) ?? []
  } catch { return [] }
  const out = []
  for (const row of rows) {
    const target = cleanText(row.target, RELATIONSHIP_RECALL.maxTargetChars)
    if (!target) continue
    out.push({
      id: String(row.id),
      target,
      summary: cleanText(row.summary, RELATIONSHIP_RECALL.maxSummaryChars) || null,
      evidenceCount: Number(row.evidence_count) || 0,
      reviewNeeded: Number(row.review_needed) === 1,
    })
  }
  return out
}

/** query 里出现的关系对象（target ≥2 字，大小写不敏感的子串匹配）。 */
export function matchRelationshipTargets(query, terms = []) {
  const q = String(query ?? '').toLowerCase()
  if (!q) return []
  const matched = []
  for (const term of terms) {
    const target = String(term?.target ?? '').toLowerCase()
    if (target.length < 2) continue
    if (q.includes(target)) matched.push(term)
  }
  return matched
}

/**
 * query 命中关系对象 → 该关系的活跃证据 key 集合（key → target）。
 * 没有命中（或没有任何证据）时返回 null。
 */
export function relationshipRecallFor({ db, subjectId = 'default', query = '' } = {}) {
  if (!db || typeof db.prepare !== 'function') return null
  const terms = listRelationshipTerms(db, subjectId)
  if (terms.length === 0) return null
  const matched = matchRelationshipTargets(query, terms)
  if (matched.length === 0) return null
  const keyTargets = new Map()
  try {
    for (const term of matched) {
      const rows = db.prepare(`SELECT evidence_ref FROM relationship_evidence
        WHERE relationship_id = ? AND state = 'active' LIMIT 200`).all(term.id) ?? []
      for (const row of rows) {
        const key = normalizeRelationshipEvidenceKey(row.evidence_ref)
        if (key && !keyTargets.has(key)) keyTargets.set(key, term.target)
      }
    }
  } catch { /* evidence table missing: still report the match, but no keys */ }
  return { terms: matched, keyTargets, boost: RELATIONSHIP_RECALL.boost }
}

/** 关系块的行：摘要优先，没有摘要就只写称呼。最多 4 行。 */
export function relationshipLines(terms = [], { limit = RELATIONSHIP_RECALL.promptLines } = {}) {
  const lines = []
  for (const term of Array.isArray(terms) ? terms : []) {
    if (lines.length >= limit) break
    const line = cleanText(term?.summary || term?.target || '', RELATIONSHIP_RECALL.maxSummaryChars)
    if (line) lines.push(line)
  }
  return lines
}
