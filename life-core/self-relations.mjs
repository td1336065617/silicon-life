/**
 * self-relations.mjs — v2.47.0「我的关系（以我为中心）」派生视图.
 *
 * 只读：不写表、不抽实体。把「我」放在中心，从现有数据汇总出来：
 *   - identity 契约：名字 / 自称 / 口吻（self）
 *   - people 人物卡：关系、称呼、档位（people-rules）、备注（static/dynamic）、
 *     每人的关系事件计数 / 最近一条
 *   - relationship_events：最近 ≤20 条
 *   - relationships：关系印象摘要（目标、摘要、依据条数、复核提示）
 *   - memory_entries：kind='preference' 的偏好条目（C-11 白名单里的 preference；
 *     不按 content 猜）
 * 世界图（entities/relations）只放其他事物；自己不入图——这里是「我—X」的
 * 派生视图，不是抽出来的实体图。缺表 / 坏数据一律静默降级为空列表（best effort）。
 */

import { listPeople } from './people.mjs'
import { listRelationshipEvents } from './relationship-events.mjs'
import { displayBandForPerson } from './people-rules.mjs'

export const SELF_RELATIONS_LIMITS = Object.freeze({
  maxPeople: 60,
  maxPreferences: 20,
  maxRecentEvents: 20,
  maxSummaries: 20,
  maxRecentPerPerson: 3,
  maxThings: 40,
})

function cleanText(value, max = 240) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function eventView(row) {
  return {
    id: String(row?.id ?? ''),
    personId: row?.person_id ?? null,
    kind: cleanText(row?.kind, 40),
    delta: numOrNull(row?.delta) ?? 0,
    day: row?.day ?? null,
    source: row?.source ?? null,
    evidenceRef: row?.evidence_ref ?? null,
    createdAt: numOrNull(row?.created_at),
  }
}

/**
 * @param {object} store  LifeStore（只读使用 .db / getIdentityContract / listPeople）
 * @param {{subjectId?: string, now?: number, limits?: object}} [options]
 */
export function buildSelfRelations(store, { subjectId = 'default', now = Date.now(), limits = SELF_RELATIONS_LIMITS, settings = null } = {}) {
  const db = store && store.db ? store.db : null
  const lim = { ...SELF_RELATIONS_LIMITS, ...(limits && typeof limits === 'object' ? limits : {}) }
  const self = { name: '', selfName: '', tone: '' }
  const people = []
  const preferences = []
  const relationshipSummaries = []
  let recentEvents = []

  // 1) identity contract（名字 / 自称 / 口吻）
  try {
    const contract = typeof store?.getIdentityContract === 'function' ? store.getIdentityContract(subjectId) : null
    const voice = contract && contract.voice_and_name && typeof contract.voice_and_name === 'object' ? contract.voice_and_name : {}
    self.name = cleanText(voice.name, 80)
    self.selfName = cleanText(voice.selfName, 40)
    self.tone = cleanText(voice.tone, 120)
  } catch { /* partial schema */ }

  // 2) relationship_events：最近 ≤20 条 + 每人计数 / 最近一条
  try {
    const rows = db ? listRelationshipEvents(db, { subjectId, limit: lim.maxRecentEvents }) : []
    recentEvents = (Array.isArray(rows) ? rows : []).slice(0, lim.maxRecentEvents).map(eventView)
  } catch { recentEvents = [] }

  const eventsByPerson = new Map()
  for (const ev of recentEvents) {
    if (!ev.personId) continue
    const bucket = eventsByPerson.get(ev.personId) || []
    bucket.push(ev)
    eventsByPerson.set(ev.personId, bucket)
  }
  const countsByPerson = new Map()
  try {
    if (db) {
      const rows = db.prepare(
        'SELECT person_id, COUNT(*) AS n, MAX(created_at) AS last FROM relationship_events WHERE subject_id = ? GROUP BY person_id',
      ).all(subjectId)
      for (const r of Array.isArray(rows) ? rows : []) {
        if (r?.person_id) countsByPerson.set(r.person_id, { count: Number(r.n) || 0, lastAt: numOrNull(r.last) })
      }
    }
  } catch { /* partial schema */ }

  // 3) people（人物卡；档位名用 people-rules 的六档）
  try {
    const rows = typeof store?.listPeople === 'function'
      ? store.listPeople(subjectId)
      : (db ? listPeople(db, { subjectId }) : [])
    for (const p of Array.isArray(rows) ? rows.slice(0, lim.maxPeople) : []) {
      let band = null
      // v2.69.1：关系档位统一用展示档位解析（owner → 专属联结；普通用户按 v2.68 封顶）。
      try { band = displayBandForPerson(p, { settings }) } catch { band = null }
      const stats = countsByPerson.get(p.id) || { count: 0, lastAt: null }
      people.push({
        id: p.id,
        displayName: cleanText(p.displayName, 80) || cleanText(p.alias, 80),
        alias: cleanText(p.alias, 80) || null,
        relation: cleanText(p.relation, 80) || null,
        band: band ? band.id : null,
        bandName: band ? band.name : null,
        weight: numOrNull(p.weight),
        weightSource: p.weightSource ?? 'auto',
        staticNote: cleanText(p.staticNote, 200) || null,
        dynamicNote: cleanText(p.dynamicNote, 200) || null,
        isOwner: Boolean(p.isOwner),
        eventCount: stats.count,
        lastEventAt: stats.lastAt,
        recentEvents: (eventsByPerson.get(p.id) || []).slice(0, lim.maxRecentPerPerson),
      })
    }
  } catch { /* partial schema */ }

  // 4) relationships（关系印象摘要）
  try {
    if (db) {
      const rows = db.prepare(
        'SELECT target, summary, evidence_count, review_needed, review_note, updated_at FROM relationships WHERE subject_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?',
      ).all(subjectId, lim.maxSummaries)
      for (const r of Array.isArray(rows) ? rows : []) {
        relationshipSummaries.push({
          target: cleanText(r.target, 80),
          summary: cleanText(r.summary, 200),
          evidenceCount: numOrNull(r.evidence_count) ?? 0,
          reviewNeeded: Number(r.review_needed) === 1,
          reviewNote: cleanText(r.review_note, 120) || null,
          updatedAt: numOrNull(r.updated_at),
        })
      }
    }
  } catch { /* partial schema */ }

  // 5) memory_entries：偏好类（kind='preference'，active；不按 content 猜）
  try {
    if (db) {
      const rows = db.prepare(
        "SELECT id, content, confidence, importance, updated_at FROM memory_entries WHERE subject_id = ? AND status = 'active' AND kind = 'preference' ORDER BY COALESCE(importance, 0) DESC, updated_at DESC, id DESC LIMIT ?",
      ).all(subjectId, lim.maxPreferences)
      for (const r of Array.isArray(rows) ? rows : []) {
        preferences.push({
          id: String(r.id ?? ''),
          content: cleanText(r.content, 240),
          confidence: numOrNull(r.confidence),
          importance: numOrNull(r.importance),
          updatedAt: numOrNull(r.updated_at),
        })
      }
    }
  } catch { /* partial schema */ }

  // 6) v2.48.0：物品卡（type='thing' 的已确认实体）——偏好里命中名字/别名的显示为物品卡链接；
  //    对不上不硬连（thing 只有名字/别名，不写新表）。
  let things = []
  try {
    if (db) {
      const rows = db.prepare(
        "SELECT id, canonical_name FROM entities WHERE subject_id = ? AND type = 'thing' AND status = 'confirmed' ORDER BY canonical_name, id LIMIT ?",
      ).all(subjectId, lim.maxThings)
      const aliasStmt = db.prepare('SELECT alias FROM entity_aliases WHERE subject_id = ? AND entity_id = ? ORDER BY alias')
      things = (Array.isArray(rows) ? rows : []).map((r) => ({
        id: String(r.id ?? ''),
        name: cleanText(r.canonical_name, 120),
        aliases: aliasStmt.all(subjectId, r.id).map((a) => cleanText(a.alias, 120)).filter(Boolean),
      }))
    }
  } catch { things = [] }
  for (const pref of preferences) {
    // v2.51.0 审计 P2-6：1 字物品名（如「鱼」）会命中任何含该字的偏好 → 至少 2 字才连。
    const hit = things.find((t) => [t.name, ...(t.aliases || [])].some((n) => typeof n === 'string' && n.length >= 2 && pref.content.includes(n)))
    if (hit) pref.thing = { id: hit.id, name: hit.name }
  }

  return {
    self,
    people,
    preferences,
    relationshipSummaries,
    recentEvents,
    things,
    counts: {
      people: people.length,
      preferences: preferences.length,
      relationshipSummaries: relationshipSummaries.length,
      events: recentEvents.length,
      things: things.length,
    },
    generatedAt: now,
  }
}
