/**
 * initiative.mjs — v2.5.0「主动性 v1」：它想说的话（initiatives）。
 *
 * 目标：从「被动接话」到「它有一句想对你说的话」的最小合法闭环——
 *   来源（到期的牵挂 / 超时的未决 / owner 写下）→ proposed → **owner 批准** approved
 *   → 下一轮由 capture 注入一次 `<life-initiative>` → used；拒绝 → declined。
 *
 * v1 不做：不自动对外发消息、不自主行动、不调模型、不改身份/授权。
 * 只有 owner 批准过的那一条才会被注入。规则全部是本地 SQL，无网络。
 *
 * 表（schema v7，见 migrations.mjs ensureV7Ddl）：
 *   initiatives(id, subject_id, kind, content, reason, source, source_ref, status, created_at, decided_at, used_at)
 */
import { randomUUID } from 'node:crypto'
import { liveAffect } from './affect-channel.mjs'
import { displayBandForPerson, resolveRelationDisplaySettings } from './people-rules.mjs'

export const INITIATIVE_LIMITS = Object.freeze({
  contentChars: 160,
  reasonChars: 120,
  maxProposed: 5,
  maxAutoPer24h: 2,
  openDecisionAgeMs: 48 * 3600 * 1000,
  dedupeWindowMs: 30 * 24 * 3600 * 1000,
  autoWindowMs: 24 * 3600 * 1000,
  // v2.6.0 情绪→开口窄通道：活情绪 ≥ 0.6 时，一天最多额外提一条「想说」的提案。
  affectIntensity: 0.6,
  affectWindowMs: 24 * 3600 * 1000,
})

export const INITIATIVE_KINDS = Object.freeze(['speak', 'ask', 'do'])
export const INITIATIVE_STATUSES = Object.freeze(['proposed', 'approved', 'declined', 'used', 'expired'])
const CLOSED_PROSPECTIVE = new Set(['done', 'cancelled', 'completed', 'resolved', 'dismissed', 'expired'])

/** 单行安全文本：剥尖括号/控制字符、折叠空白（不会闭合注入标签）。 */
export function cleanInitiativeText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function listInitiatives(db, { subjectId = 'default', status = null, limit = 50 } = {}) {
  const raw = Number(limit)
  const lim = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 200) : 50
  if (status) {
    return db.prepare('SELECT * FROM initiatives WHERE subject_id = ? AND status = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(subjectId, String(status), lim)
  }
  return db.prepare('SELECT * FROM initiatives WHERE subject_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(subjectId, lim)
}

/**
 * 新建一条提案（owner 手写或自动来源都走这里）。
 * @returns {{ok:true,id:string,duplicate:boolean}|{ok:false,code:string}}
 */
export function createInitiative(db, {
  subjectId = 'default', content, reason = null, kind = 'speak',
  source = 'owner', sourceRef = null, now = Date.now(),
} = {}) {
  if (!INITIATIVE_KINDS.includes(kind)) return { ok: false, code: 'INITIATIVE_BAD_KIND' }
  const text = cleanInitiativeText(content)
  if (!text) return { ok: false, code: 'INITIATIVE_EMPTY' }
  if (text.length > INITIATIVE_LIMITS.contentChars) return { ok: false, code: 'INITIATIVE_TOO_LONG' }
  const why = reason == null ? null : (cleanInitiativeText(reason).slice(0, INITIATIVE_LIMITS.reasonChars) || null)
  const since = now - INITIATIVE_LIMITS.dedupeWindowMs
  const dup = db.prepare('SELECT id FROM initiatives WHERE subject_id = ? AND content = ? AND created_at >= ? LIMIT 1')
    .get(subjectId, text, since)
  if (dup) return { ok: true, duplicate: true, id: dup.id }
  if (sourceRef) {
    const same = db.prepare(`SELECT id FROM initiatives WHERE subject_id = ? AND source_ref = ?
      AND status IN ('proposed','approved') LIMIT 1`).get(subjectId, String(sourceRef))
    if (same) return { ok: true, duplicate: true, id: same.id }
  }
  const proposed = db.prepare("SELECT COUNT(*) AS n FROM initiatives WHERE subject_id = ? AND status = 'proposed'")
    .get(subjectId).n
  if (Number(proposed) >= INITIATIVE_LIMITS.maxProposed) return { ok: false, code: 'INITIATIVE_PROPOSED_LIMIT' }
  const id = `init:${randomUUID()}`
  db.prepare(`INSERT INTO initiatives
    (id, subject_id, kind, content, reason, source, source_ref, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`)
    .run(id, subjectId, kind, text, why, String(source), sourceRef == null ? null : String(sourceRef), now)
  return { ok: true, duplicate: false, id }
}

function autoCreatedToday(db, subjectId, now) {
  const since = now - INITIATIVE_LIMITS.autoWindowMs
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM initiatives
    WHERE subject_id = ? AND source IN ('prospective','open_decision') AND created_at >= ?`).get(subjectId, since).n) || 0
}

/**
 * 自动生成提案（本地规则）：到期的牵挂 → 一句问候；超时的未决 → 一句追问。
 * 每 24h 最多 maxAutoPer24h 条；同 source_ref / 同 content 去重；上限满即停。
 * @returns {{created:string[], skipped:number}}
 */
export function generateInitiatives(db, { subjectId = 'default', now = Date.now(), settings = null } = {}) {
  const created = []
  let skipped = 0
  let budget = Math.max(0, INITIATIVE_LIMITS.maxAutoPer24h - autoCreatedToday(db, subjectId, now))
  // v2.42.0 审计 P1-3: D1 的 proactiveCareLimit 接线——owner 的关系档位决定每天自动提案上限
  // （路过/认识 = 0，熟 = 1，亲近及以上 = 2）。没有 owner 行 / 缺表 → 沿用旧上限。
  try {
    const owner = db.prepare('SELECT weight, band_key FROM people WHERE subject_id = ? AND is_owner = 1 LIMIT 1').get(subjectId)
    if (owner) {
      // v2.69.1：owner 走展示档位（专属联结 → proactiveCareLimit 6，可被 relationDisplay settings 覆盖）。
      const rel = settings ?? resolveRelationDisplaySettings(null, process.env)
      const band = displayBandForPerson({ weight: owner.weight, bandKey: owner.band_key, isOwner: true }, { settings: rel, isOwner: true })
      budget = Math.min(budget, Math.max(0, Number(band.proactiveCareLimit) || 0))
    }
  } catch { /* best effort：people 表缺 → 旧行为 */ }
  if (budget > 0) {
  try {
    const rows = db.prepare(`SELECT id, content, due_at, status FROM prospective_items
      WHERE subject_id = ? AND due_at IS NOT NULL AND due_at <= ? AND content IS NOT NULL
      ORDER BY due_at ASC LIMIT 20`).all(subjectId, now)
    for (const row of rows) {
      if (budget <= 0) break
      if (CLOSED_PROSPECTIVE.has(String(row.status ?? ''))) { skipped += 1; continue }
      const snippet = cleanInitiativeText(row.content).slice(0, 60)
      if (!snippet) { skipped += 1; continue }
      const res = createInitiative(db, {
        subjectId, kind: 'speak',
        content: `之前记下的「${snippet}」还没了结，想问问你怎么样了。`,
        reason: '到期的牵挂', source: 'prospective', sourceRef: `prospective:${row.id}`, now,
      })
      if (res.ok && !res.duplicate) { created.push(res.id); budget -= 1 } else skipped += 1
    }
  } catch { /* prospective table missing on a bare test store */ }
  if (budget > 0) {
    try {
      const rows = db.prepare(`SELECT id, question FROM open_decisions
        WHERE subject_id = ? AND status = 'open' AND created_at <= ? AND question IS NOT NULL
        ORDER BY created_at ASC LIMIT 20`).all(subjectId, now - INITIATIVE_LIMITS.openDecisionAgeMs)
      for (const row of rows) {
        if (budget <= 0) break
        const snippet = cleanInitiativeText(row.question).slice(0, 60)
        if (!snippet) { skipped += 1; continue }
        const res = createInitiative(db, {
          subjectId, kind: 'ask',
          content: `上次那个问题「${snippet}」还悬着，你怎么看？`,
          reason: '悬着的未决', source: 'open_decision', sourceRef: `open:${row.id}`, now,
        })
        if (res.ok && !res.duplicate) { created.push(res.id); budget -= 1 } else skipped += 1
      }
    } catch { /* open_decisions missing on a bare test store */ }
  }
  }
  // v2.6.0 情绪→决策窄通道（只影响「要不要开口提一句」，仍需 owner 批准）：
  // 明显还活着的情绪 ≥ affectIntensity 时，一天最多额外生成一条 source='affect' 的提案。
  try {
    const recent = Number(db.prepare(`SELECT COUNT(*) AS n FROM initiatives
      WHERE subject_id = ? AND source = 'affect' AND created_at >= ?`).get(subjectId, now - INITIATIVE_LIMITS.affectWindowMs).n) || 0
    if (recent === 0) {
      const live = liveAffect({ db, subjectId, now })
      if (live && live.intensity >= INITIATIVE_LIMITS.affectIntensity) {
        const label = AFFECT_WORDS[live.kind] ?? '起伏'
        const res = createInitiative(db, {
          subjectId, kind: 'speak',
          content: `此刻我心里有点${label}——想跟你说说，你有空吗？`,
          reason: `活着的情绪（${label}）`, source: 'affect', sourceRef: `affect:${live.markerId}`, now,
        })
        if (res.ok && !res.duplicate) created.push(res.id); else skipped += 1
      }
    }
  } catch { /* affect table missing or unreadable: stays silent */ }

  return { created, skipped }
}

const AFFECT_WORDS = Object.freeze({ warmth: '暖', frustration: '烦', worry: '惦记', relief: '释然', uncertain: '没底' })

/** owner 审批：approve → approved；decline → declined（只允许对 proposed 操作）。 */
export function decideInitiative(db, { id, subjectId = 'default', decision, now = Date.now() } = {}) {
  if (decision !== 'approve' && decision !== 'decline') return { ok: false, code: 'INITIATIVE_BAD_DECISION' }
  const row = db.prepare('SELECT * FROM initiatives WHERE id = ? AND subject_id = ?').get(String(id), subjectId)
  if (!row) return { ok: false, code: 'INITIATIVE_NOT_FOUND' }
  if (row.status !== 'proposed') return { ok: false, code: 'INITIATIVE_NOT_PROPOSED' }
  const status = decision === 'approve' ? 'approved' : 'declined'
  db.prepare('UPDATE initiatives SET status = ?, decided_at = ? WHERE id = ?').run(status, now, row.id)
  return { ok: true, id: row.id, status }
}

/**
 * 取走一条已批准、尚未用过的提案：注入前调用；返回的行已标 used（一次性）。
 * @returns {object|null}
 */
export function takeApprovedInitiative(db, { subjectId = 'default', now = Date.now() } = {}) {
  const row = db.prepare(`SELECT * FROM initiatives
    WHERE subject_id = ? AND status = 'approved'
    ORDER BY decided_at ASC, created_at ASC, id ASC LIMIT 1`).get(subjectId)
  if (!row) return null
  db.prepare("UPDATE initiatives SET status = 'used', used_at = ? WHERE id = ? AND status = 'approved'").run(now, row.id)
  return { ...row, status: 'used', used_at: now }
}
