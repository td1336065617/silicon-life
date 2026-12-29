/**
 * people.mjs — v2.35.0「关系系统 v2」：人物档案（谁在跟它说话）。
 *
 * 表（schema v9，见 migrations.mjs ensureV9Ddl）：
 *   people(id, subject_id, external_id, display_name, alias, relation, weight, note, is_owner,
 *          static_note, dynamic_note, created_at, updated_at)
 * v2.39.0（schema v10）：static_note（稳定：称呼/关系/口味）+ dynamic_note（近期活动）两段化。
 *
 * 与 relationships 的关系：
 *   - relationships：从对话里归纳出来的「关系印象」（摘要 + 证据），由 diary-policy / relationship process 写；
 *   - people：人物档案（称呼、关系阶段、分量、备注、owner 标记）——人这一侧的资料。
 *   两者互不改写；people 不改 relationships 的任何语义。
 *
 * owner：同一 subject 最多一个 is_owner=1（数据库部分唯一索引兜底，setOwner 前先清掉旧的）。
 * weight：0–100，NULL = 交还自动算（现在只存着，不改召回/衰减 —— v2.36 再说）。
 * QQ 接法（将来，还没接）：QQ 插件把 sender 的 QQ 号带进消息 meta →
 *   resolvePersonBySpeaker(db, { subjectId, speakerId }) 按 external_id 查 person；
 *   is_owner=1 的那个就是「我」。
 */
import { randomUUID } from 'node:crypto'
import { bandForWeight, DEFAULT_WEIGHT } from './people-rules.mjs'

export const PEOPLE_LIMITS = Object.freeze({
  displayNameChars: 40,
  externalIdChars: 64,
  aliasChars: 40,
  relationChars: 40,
  noteChars: 200,
  staticNoteChars: 200,
  dynamicNoteChars: 200,
  maxWeight: 100,
  maxPeople: 200,
})

export const PEOPLE_CODES = Object.freeze({
  PERSON_NOT_FOUND: 'PERSON_NOT_FOUND',
  PERSON_NAME_REQUIRED: 'PERSON_NAME_REQUIRED',
  PERSON_NAME_TOO_LONG: 'PERSON_NAME_TOO_LONG',
  PERSON_EXTERNAL_TOO_LONG: 'PERSON_EXTERNAL_TOO_LONG',
  PERSON_ALIAS_TOO_LONG: 'PERSON_ALIAS_TOO_LONG',
  PERSON_RELATION_TOO_LONG: 'PERSON_RELATION_TOO_LONG',
  PERSON_NOTE_TOO_LONG: 'PERSON_NOTE_TOO_LONG',
  PERSON_STATIC_NOTE_TOO_LONG: 'PERSON_STATIC_NOTE_TOO_LONG',
  PERSON_DYNAMIC_NOTE_TOO_LONG: 'PERSON_DYNAMIC_NOTE_TOO_LONG',
  PERSON_WEIGHT_INVALID: 'PERSON_WEIGHT_INVALID',
  PERSON_EXTERNAL_CONFLICT: 'PERSON_EXTERNAL_CONFLICT',
  PERSON_LIMIT: 'PERSON_LIMIT',
})

/** 单行安全文本：剥尖括号/控制字符、折叠空白（和 identity 摘要同一口径，不闭合注入标签）。 */
export function cleanPersonText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
}

function view(row) {
  if (!row) return null
  return {
    id: row.id,
    subjectId: row.subject_id,
    externalId: row.external_id ?? null,
    displayName: row.display_name ?? '',
    alias: row.alias ?? null,
    relation: row.relation ?? null,
    weight: row.weight === null || row.weight === undefined ? null : Number(row.weight),
    // v2.40.0：档位名（i18n 键 ui.1105..ui.1110）与自动权重来源（manual|auto）。
    band: bandForWeight(row.weight === null || row.weight === undefined ? DEFAULT_WEIGHT : Number(row.weight)).id,
    weightSource: row.weight_source ?? 'auto',
    weightParts: (() => { try { return row.weight_parts_json ? JSON.parse(row.weight_parts_json) : null } catch { return null } })(),
    weightUpdatedAt: row.weight_updated_at === null || row.weight_updated_at === undefined ? null : Number(row.weight_updated_at),
    note: row.note ?? null,
    staticNote: row.static_note ?? null,
    dynamicNote: row.dynamic_note ?? null,
    isOwner: Number(row.is_owner) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function listPeople(db, { subjectId = 'default', limit = PEOPLE_LIMITS.maxPeople } = {}) {
  const raw = Number(limit)
  const lim = Number.isInteger(raw) && raw > 0 ? Math.min(raw, PEOPLE_LIMITS.maxPeople) : PEOPLE_LIMITS.maxPeople
  return db.prepare(
    'SELECT * FROM people WHERE subject_id = ? ORDER BY is_owner DESC, weight IS NULL, weight DESC, updated_at DESC, id DESC LIMIT ?',
  ).all(subjectId, lim).map(view)
}

export function getPerson(db, { id, subjectId = 'default' } = {}) {
  if (typeof id !== 'string' || id.trim().length === 0) return null
  const row = db.prepare('SELECT * FROM people WHERE subject_id = ? AND id = ?').get(subjectId, id.trim())
  return view(row)
}

export function findPersonByExternal(db, { subjectId = 'default', externalId } = {}) {
  const ext = cleanPersonText(externalId)
  if (!ext) return null
  const row = db.prepare('SELECT * FROM people WHERE subject_id = ? AND external_id = ?').get(subjectId, ext)
  return view(row)
}

export function getOwner(db, { subjectId = 'default' } = {}) {
  const row = db.prepare('SELECT * FROM people WHERE subject_id = ? AND is_owner = 1 LIMIT 1').get(subjectId)
  return view(row)
}

/**
 * v2.35.0：按「说话人」找人物 —— 给将来的 QQ 插件用（消息 meta 带 sender QQ 号时）。
 * 现在没有接 QQ；这个函数只是把「按 external_id 查 people」的口径固定下来。
 */
export function resolvePersonBySpeaker(db, { subjectId = 'default', speakerId } = {}) {
  return findPersonByExternal(db, { subjectId, externalId: speakerId })
}

function tooLong(text, max, code) {
  return text.length > max ? { ok: false, code } : null
}

/**
 * 新建或更新一位人物。
 *  - 给了 id → 更新那一位；没给 → 新建（id 由 randomUUID 生成）。
 *  - externalId 可空；非空时同一 subject 内唯一（冲突返回 PERSON_EXTERNAL_CONFLICT）。
 *  - isOwner=true 会先把同一 subject 的其它 owner 清掉（保证只有一个 owner）。
 *  - weight：null = 自动算；数字必须在 0..100 的整数。
 * @returns {{ok:true, person:object, created:boolean}|{ok:false, code:string}}
 */
export function upsertPerson(db, {
  id = null, subjectId = 'default', externalId, displayName, alias, relation, weight, note,
  staticNote, dynamicNote, isOwner, now = Date.now(),
} = {}) {
  const sid = String(subjectId || 'default')
  let current = null
  if (typeof id === 'string' && id.trim().length > 0) {
    current = getPerson(db, { id, subjectId: sid })
    if (!current) return { ok: false, code: PEOPLE_CODES.PERSON_NOT_FOUND }
  }

  const nameIn = displayName === undefined ? (current ? current.displayName : '') : cleanPersonText(displayName)
  if (!nameIn) return { ok: false, code: PEOPLE_CODES.PERSON_NAME_REQUIRED }
  const too = tooLong(nameIn, PEOPLE_LIMITS.displayNameChars, PEOPLE_CODES.PERSON_NAME_TOO_LONG)
  if (too) return too

  let ext = null
  if (externalId === undefined) ext = current ? current.externalId : null
  else {
    ext = cleanPersonText(externalId) || null
    if (ext && ext.length > PEOPLE_LIMITS.externalIdChars) return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_TOO_LONG }
    if (ext) {
      const clash = db.prepare('SELECT id FROM people WHERE subject_id = ? AND external_id = ? AND id <> ?')
        .get(sid, ext, current ? current.id : '')
      if (clash) return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_CONFLICT }
    }
  }

  let aliasOut = current ? current.alias : null
  if (alias !== undefined) {
    aliasOut = cleanPersonText(alias) || null
    const t = aliasOut && aliasOut.length > PEOPLE_LIMITS.aliasChars ? { ok: false, code: PEOPLE_CODES.PERSON_ALIAS_TOO_LONG } : null
    if (t) return t
  }
  let relationOut = current ? current.relation : null
  if (relation !== undefined) {
    relationOut = cleanPersonText(relation) || null
    const t = relationOut && relationOut.length > PEOPLE_LIMITS.relationChars ? { ok: false, code: PEOPLE_CODES.PERSON_RELATION_TOO_LONG } : null
    if (t) return t
  }
  let noteOut = current ? current.note : null
  if (note !== undefined) {
    noteOut = cleanPersonText(note) || null
    const t = noteOut && noteOut.length > PEOPLE_LIMITS.noteChars ? { ok: false, code: PEOPLE_CODES.PERSON_NOTE_TOO_LONG } : null
    if (t) return t
  }
  let staticNoteOut = current ? current.staticNote : null
  if (staticNote !== undefined) {
    staticNoteOut = cleanPersonText(staticNote) || null
    const t = staticNoteOut && staticNoteOut.length > PEOPLE_LIMITS.staticNoteChars
      ? { ok: false, code: PEOPLE_CODES.PERSON_STATIC_NOTE_TOO_LONG } : null
    if (t) return t
  }
  let dynamicNoteOut = current ? current.dynamicNote : null
  if (dynamicNote !== undefined) {
    dynamicNoteOut = cleanPersonText(dynamicNote) || null
    const t = dynamicNoteOut && dynamicNoteOut.length > PEOPLE_LIMITS.dynamicNoteChars
      ? { ok: false, code: PEOPLE_CODES.PERSON_DYNAMIC_NOTE_TOO_LONG } : null
    if (t) return t
  }
  let weightOut = current ? current.weight : null
  let weightSourceOut = current ? (current.weightSource ?? 'auto') : 'auto'
  let weightUpdatedOut = current ? (current.weightUpdatedAt ?? null) : null
  if (weight !== undefined) {
    if (weight === null || weight === '') { weightOut = null; weightSourceOut = 'auto' }
    else {
      const n = Number(weight)
      if (!Number.isInteger(n) || n < 0 || n > PEOPLE_LIMITS.maxWeight) return { ok: false, code: PEOPLE_CODES.PERSON_WEIGHT_INVALID }
      weightOut = n
      weightSourceOut = 'manual'
      weightUpdatedOut = now
    }
  }
  let ownerOut = current ? current.isOwner : false
  if (isOwner !== undefined) ownerOut = isOwner === true || isOwner === 1 || isOwner === '1'

  if (!current) {
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM people WHERE subject_id = ?').get(sid)?.n ?? 0)
    if (count >= PEOPLE_LIMITS.maxPeople) return { ok: false, code: PEOPLE_CODES.PERSON_LIMIT }
  }
  if (ownerOut) {
    db.prepare('UPDATE people SET is_owner = 0, updated_at = ? WHERE subject_id = ? AND is_owner = 1 AND id <> ?')
      .run(now, sid, current ? current.id : '')
  }

  if (current) {
    db.prepare(`UPDATE people SET external_id = ?, display_name = ?, alias = ?, relation = ?, weight = ?, note = ?,
      static_note = ?, dynamic_note = ?, is_owner = ?, weight_source = ?, weight_updated_at = ?, updated_at = ? WHERE subject_id = ? AND id = ?`)
      .run(ext, nameIn, aliasOut, relationOut, weightOut, noteOut, staticNoteOut, dynamicNoteOut, ownerOut ? 1 : 0,
        weightSourceOut, weightUpdatedOut, now, sid, current.id)
    return { ok: true, created: false, person: getPerson(db, { id: current.id, subjectId: sid }) }
  }
  const newId = `person:${randomUUID()}`
  db.prepare(`INSERT INTO people (id, subject_id, external_id, display_name, alias, relation, weight, note,
    static_note, dynamic_note, is_owner, weight_source, weight_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newId, sid, ext, nameIn, aliasOut, relationOut, weightOut, noteOut, staticNoteOut, dynamicNoteOut, ownerOut ? 1 : 0,
      weightSourceOut, weightUpdatedOut, now, now)
  return { ok: true, created: true, person: getPerson(db, { id: newId, subjectId: sid }) }
}

/** 把这一个人设为「我」：同一 subject 的其他 owner 先清掉。 */
export function setPersonOwner(db, { id, subjectId = 'default', now = Date.now() } = {}) {
  const current = getPerson(db, { id, subjectId })
  if (!current) return { ok: false, code: PEOPLE_CODES.PERSON_NOT_FOUND }
  return upsertPerson(db, { id: current.id, subjectId, isOwner: true, now })
}

export function deletePerson(db, { id, subjectId = 'default' } = {}) {
  const current = getPerson(db, { id, subjectId })
  if (!current) return { ok: false, code: PEOPLE_CODES.PERSON_NOT_FOUND }
  db.prepare('DELETE FROM people WHERE subject_id = ? AND id = ?').run(subjectId, current.id)
  return { ok: true, deleted: true, id: current.id }
}
