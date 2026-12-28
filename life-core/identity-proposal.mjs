/**
 * identity-proposal.mjs — v2.9.0「身份契约自提议」。
 *
 * 《一个智慧生命还缺什么》A：它写一版候选（name / tone / core），owner 批准。
 * 身份契约本身仍然只有 owner 能改：本模块只多了一个「候选草案」层——
 *   draft（proposed）→ owner approve → 走 store.createIdentityContract（approvedBy=owner、auditRef）
 *   → 版本 +1、旧版 superseded；reject → 永远不生效。
 *
 * 表（schema v8，ensureV8Ddl）：
 *   identity_proposals(id, subject_id, draft_json, summary, rationale, status,
 *                      created_at, decided_at, decided_by, applied_contract_id)
 */
import { randomUUID } from 'node:crypto'

export const IDENTITY_PROPOSAL_LIMITS = Object.freeze({
  maxProposed: 3,
  summaryChars: 200,
  rationaleChars: 200,
  valueChars: 80,
  maxListItems: 20,
  dedupeWindowMs: 30 * 24 * 3600 * 1000,
})
export const IDENTITY_PROPOSAL_STATUSES = Object.freeze(['proposed', 'approved', 'rejected', 'superseded'])
export const IDENTITY_DRAFT_KEYS = Object.freeze(['voiceAndName', 'mayChange', 'constitutionCore', 'mustKeep'])

function clean(value, max = IDENTITY_PROPOSAL_LIMITS.valueChars) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/** 草稿清洗：只认四个键；空串/空数组=不改这项；其它键丢弃。 */
export function normalizeIdentityDraft(draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return null
  const out = {}
  const voice = draft.voiceAndName
  if (voice && typeof voice === 'object' && !Array.isArray(voice)) {
    const cleaned = {}
    for (const [key, value] of Object.entries(voice)) {
      if (typeof value !== 'string') continue
      const text = clean(value)
      const name = clean(key, 40).replace(/\s+/g, '')
      if (text && name) cleaned[name] = text
    }
    if (Object.keys(cleaned).length > 0) out.voiceAndName = cleaned
  }
  for (const key of ['mayChange', 'constitutionCore', 'mustKeep']) {
    if (!Array.isArray(draft[key])) continue
    const list = []
    for (const item of draft[key]) {
      if (typeof item !== 'string') continue
      const text = clean(item)
      if (text && !list.includes(text)) list.push(text)
      if (list.length >= IDENTITY_PROPOSAL_LIMITS.maxListItems) break
    }
    if (list.length > 0) out[key] = list
  }
  return Object.keys(out).length > 0 ? out : null
}

/** 人读的一句候选摘要（≤200 字）。 */
export function summarizeIdentityDraft(draft) {
  const parts = []
  const voice = draft?.voiceAndName ?? {}
  if (voice.name) parts.push(`名字：${voice.name}`)
  if (voice.selfName) parts.push(`自称：${voice.selfName}`)
  if (voice.tone) parts.push(`口吻：${voice.tone}`)
  if (Array.isArray(draft?.constitutionCore)) parts.push(`核心价值：${draft.constitutionCore.join('、')}`)
  if (Array.isArray(draft?.mustKeep)) parts.push(`必须保留：${draft.mustKeep.join('、')}`)
  if (Array.isArray(draft?.mayChange)) parts.push(`可变项：${draft.mayChange.join('、')}`)
  return parts.join(' · ').slice(0, IDENTITY_PROPOSAL_LIMITS.summaryChars)
}

export function listIdentityProposals(db, subjectId = 'default', { limit = 50, status = null } = {}) {
  const raw = Number(limit)
  const lim = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 200) : 50
  try {
    if (status) {
      return db.prepare('SELECT * FROM identity_proposals WHERE subject_id = ? AND status = ? ORDER BY created_at DESC, id DESC LIMIT ?')
        .all(subjectId, String(status), lim) ?? []
    }
    return db.prepare('SELECT * FROM identity_proposals WHERE subject_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(subjectId, lim) ?? []
  } catch { return [] }
}

export function createIdentityProposal(db, {
  subjectId = 'default', draft, summary = null, rationale = null, now = Date.now(),
} = {}) {
  const normalized = normalizeIdentityDraft(draft)
  if (!normalized) return { ok: false, code: 'IDENTITY_DRAFT_EMPTY' }
  const text = summary ? clean(summary, IDENTITY_PROPOSAL_LIMITS.summaryChars) : summarizeIdentityDraft(normalized)
  if (!text) return { ok: false, code: 'IDENTITY_DRAFT_EMPTY' }
  const forWhat = rationale ? clean(rationale, IDENTITY_PROPOSAL_LIMITS.rationaleChars) : null
  const since = now - IDENTITY_PROPOSAL_LIMITS.dedupeWindowMs
  const dup = db.prepare(`SELECT id FROM identity_proposals
    WHERE subject_id = ? AND summary = ? AND created_at >= ? LIMIT 1`).get(subjectId, text, since)
  if (dup) return { ok: true, duplicate: true, id: dup.id }
  const proposed = Number(db.prepare("SELECT COUNT(*) AS n FROM identity_proposals WHERE subject_id = ? AND status = 'proposed'")
    .get(subjectId).n) || 0
  if (proposed >= IDENTITY_PROPOSAL_LIMITS.maxProposed) return { ok: false, code: 'IDENTITY_PROPOSAL_LIMIT' }
  const id = `idp:${randomUUID()}`
  db.prepare(`INSERT INTO identity_proposals
    (id, subject_id, draft_json, summary, rationale, status, created_at) VALUES (?, ?, ?, ?, ?, 'proposed', ?)`)
    .run(id, subjectId, JSON.stringify(normalized), text, forWhat, now)
  return { ok: true, duplicate: false, id, summary: text }
}

/**
 * owner 决定：approve → 以「现契约 + draft 覆盖」创建新版本（approvedBy=owner, auditRef）；
 * reject → 永远不生效。只允许对 proposed 操作。
 */
export function decideIdentityProposal(store, {
  id, subjectId = 'default', decision, by = 'owner', now = Date.now(),
} = {}) {
  if (decision !== 'approve' && decision !== 'reject') return { ok: false, code: 'IDENTITY_PROPOSAL_BAD_DECISION' }
  // v2.13.0 审计 A-5：批准只能由 owner 做（不信任调用方传的 by 身份，只认 owner）。
  if (String(by) !== 'owner') return { ok: false, code: 'IDENTITY_PROPOSAL_NOT_OWNER' }
  const db = store?.db
  const row = db?.prepare('SELECT * FROM identity_proposals WHERE id = ? AND subject_id = ?').get(String(id), subjectId)
  if (!row) return { ok: false, code: 'IDENTITY_PROPOSAL_NOT_FOUND' }
  if (row.status !== 'proposed') return { ok: false, code: 'IDENTITY_PROPOSAL_NOT_PROPOSED' }
  if (decision === 'reject') {
    db.prepare("UPDATE identity_proposals SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ?")
      .run(now, String(by), row.id)
    return { ok: true, id: row.id, status: 'rejected' }
  }
  const current = store.getIdentityContract(subjectId)
  if (!current) return { ok: false, code: 'IDENTITY_CONTRACT_MISSING' }
  let draft = {}
  try { draft = JSON.parse(row.draft_json) ?? {} } catch { draft = {} }
  draft = normalizeIdentityDraft(draft) ?? {}
  // v2.13.0 审计 A-4：契约创建 + 提案状态更新必须在同一个事务里——
  // 否则「契约已建、UPDATE 失败」会留下一条还能再批的 proposed（版本 +1 两次）。
  const created = store.transaction(() => {
    const contract = store.createIdentityContract({
      subjectId,
      constitutionCore: draft.constitutionCore ?? current.constitution_core,
      mustKeep: draft.mustKeep ?? current.must_keep,
      mayChange: draft.mayChange ?? current.may_change,
      voiceAndName: { ...(current.voice_and_name ?? {}), ...(draft.voiceAndName ?? {}) },
      changePolicy: current.change_policy ?? { coreChange: 'owner-approval' },
      approvedBy: 'owner',
      auditRef: `identity-proposal:${row.id}`,
    })
    db.prepare(`UPDATE identity_proposals SET status = 'approved', decided_at = ?, decided_by = ?, applied_contract_id = ?
      WHERE id = ?`).run(now, 'owner', contract.contractId, row.id)
    return contract
  })
  return { ok: true, id: row.id, status: 'approved', contractId: created.contractId, version: created.version, contractHash: created.contractHash }
}
