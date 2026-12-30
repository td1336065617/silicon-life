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
import { bandForWeight, bandById, bandForWeightWithHysteresis, DEFAULT_WEIGHT, WEIGHT_MIN, WEIGHT_MAX, resolveRelationDisplaySettings } from './people-rules.mjs'

export const PEOPLE_LIMITS = Object.freeze({
  displayNameChars: 40,
  externalIdChars: 64,
  maxExternalIds: 8,
  aliasChars: 40,
  relationChars: 40,
  noteChars: 200,
  staticNoteChars: 200,
  dynamicNoteChars: 200,
  minWeight: WEIGHT_MIN,
  maxWeight: WEIGHT_MAX,
  maxPeople: 200,
})

/** v2.68.0 (schema v18): people.band_key exists? (old-schema test targets stay safe) */
function hasBandKeyColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(people)').all().some((col) => col.name === 'band_key')
  } catch { return false }
}

export const PEOPLE_CODES = Object.freeze({
  PERSON_NOT_FOUND: 'PERSON_NOT_FOUND',
  PERSON_NAME_REQUIRED: 'PERSON_NAME_REQUIRED',
  PERSON_NAME_TOO_LONG: 'PERSON_NAME_TOO_LONG',
  PERSON_EXTERNAL_REQUIRED: 'PERSON_EXTERNAL_REQUIRED',
  PERSON_EXTERNAL_TOO_LONG: 'PERSON_EXTERNAL_TOO_LONG',
  PERSON_EXTERNAL_LIMIT: 'PERSON_EXTERNAL_LIMIT',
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

/** v2.63.0 外部 ID 比较键：去空白后大小写不敏感（QQ 号纯数字、openid 十六进制串）。 */
function externalIdKey(value) {
  return cleanPersonText(value).toLowerCase()
}

/** v2.63.0：people 表有没有 external_ids_json 列（老 schema / 测试里 targetVersion<17 时没有）。 */
function hasExternalIdsColumn(db) {
  try {
    const cols = db.prepare('PRAGMA table_info(people)').all()
    return Array.isArray(cols) && cols.some((col) => col && col.name === 'external_ids_json')
  } catch { return false }
}

/** v2.63.0 读 people 行的额外外部 ID（external_ids_json：JSON 字符串数组；坏值当空）。 */
export function readPersonExternalIds(row) {
  const raw = row && typeof row === 'object' ? row.external_ids_json : row
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map((item) => cleanPersonText(item)).filter((item) => item.length > 0)
  } catch { return [] }
}

/**
 * v2.63.0 解析表单/调用方给的额外外部 ID：数组或逗号/分号/换行分隔的字符串。
 * 清洗、去空、按大小写不敏感去重；每个 ≤64 字，最多 maxExternalIds 个。
 * @returns {{ok:true, ids:string[]}|{ok:false, code:string}}
 */
export function normalizeExternalIdsInput(input) {
  let rawList = []
  if (Array.isArray(input)) rawList = input
  else if (typeof input === 'string') rawList = input.split(/[,，;；\n\r]+/)
  else if (input === null || input === undefined) rawList = []
  const ids = []
  const seen = new Set()
  for (const raw of rawList) {
    const id = cleanPersonText(raw)
    if (!id) continue
    if (id.length > PEOPLE_LIMITS.externalIdChars) return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_TOO_LONG }
    const key = externalIdKey(id)
    if (seen.has(key)) continue
    seen.add(key)
    ids.push(id)
  }
  if (ids.length > PEOPLE_LIMITS.maxExternalIds) return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_LIMIT }
  return { ok: true, ids }
}

function view(row) {
  if (!row) return null
  return {
    id: row.id,
    subjectId: row.subject_id,
    externalId: row.external_id ?? null,
    // v2.63.0（schema v17）：主 external_id 之外的额外外部 ID（QQ 号 + openid 并存）。
    externalIds: readPersonExternalIds(row),
    displayName: row.display_name ?? '',
    alias: row.alias ?? null,
    relation: row.relation ?? null,
    weight: row.weight === null || row.weight === undefined ? null : Number(row.weight),
    // v2.40.0：档位名（i18n 键 ui.1105..ui.1110 / v2.68 负分档 ui.1264..ui.1266）与自动权重来源（manual|auto）。
    // v2.68.0 (schema v18)：band 优先取账本里的 band_key（迟滞落档结果），老行/空值按 weight 现算。
    ...(() => {
      const weightNum = row.weight === null || row.weight === undefined ? null : Number(row.weight)
      const stored = typeof row.band_key === 'string' ? row.band_key : ''
      const band = (stored && bandById(stored)) || bandForWeight(weightNum === null ? DEFAULT_WEIGHT : weightNum)
      return { band: band.id, bandKey: stored || band.id, bandLabel: band.name }
    })(),
    weightSource: row.weight_source ?? 'auto',
    weightParts: (() => { try { return row.weight_parts_json ? JSON.parse(row.weight_parts_json) : null } catch { return null } })(),
    weightUpdatedAt: row.weight_updated_at === null || row.weight_updated_at === undefined ? null : Number(row.weight_updated_at),
    note: row.note ?? null,
    staticNote: row.static_note ?? null,
    dynamicNote: row.dynamic_note ?? null,
  isOwner: Number(row.is_owner) === 1,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  // v2.46.0（schema v13）：最近一次见到这个人（初遇自动建档 touch；遗忘阈值锚点）。
  lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined ? null : Number(row.last_seen_at),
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
  // v2.63.0：先按主 ID 精确查（有索引），没命中再按「额外 ID + 大小写规整」扫。
  const direct = db.prepare('SELECT * FROM people WHERE subject_id = ? AND external_id = ?').get(subjectId, ext)
  if (direct) return view(direct)
  const key = externalIdKey(ext)
  let rows = []
  try { rows = db.prepare('SELECT * FROM people WHERE subject_id = ?').all(subjectId) } catch { return null }
  for (const row of rows) {
    const ids = [row.external_id].concat(readPersonExternalIds(row)).filter(Boolean)
    if (ids.some((id) => externalIdKey(id) === key)) return view(row)
  }
  return null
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

/** v2.46.0 遗忘机制阈值：低档（weight < 25，即路过/认识）+ 久未见到。 */
export const PEOPLE_PRUNE = Object.freeze({
  lowWeightMax: 25,
  passingDays: 30,
  knownDays: 90,
})

const DAY_MS = 24 * 3600 * 1000

/**
 * v2.46.0 初遇自动建档：按说话人 external_id（QQ 号）查 people。
 *   - 没有 → 新建一张「只有名字」的卡（display_name 用拿到的名字，没名字用外部 ID；
 *     其余字段 NULL = 未知），返回 created:true；
 *   - 已有 → 更新 display_name（owner 不改名）与 last_seen_at；created:false。
 * 不碰 owner 的其他字段、不碰 weight/备注。
 */
export function ensurePersonForSpeaker(db, {
  subjectId = 'default', externalId, displayName = '', now = Date.now(), initialWeight,
} = {}) {
  const sid = String(subjectId || 'default')
  const ext = cleanPersonText(externalId)
  if (!ext) return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_REQUIRED }
  if (ext.length > PEOPLE_LIMITS.externalIdChars) return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_TOO_LONG }
  const nameIn = cleanPersonText(displayName).slice(0, PEOPLE_LIMITS.displayNameChars)
  const existing = findPersonByExternal(db, { subjectId: sid, externalId: ext })
  if (existing) {
    const nextName = existing.isOwner ? existing.displayName : (nameIn || existing.displayName)
    try {
      db.prepare('UPDATE people SET display_name = ?, last_seen_at = ?, updated_at = ? WHERE subject_id = ? AND id = ?')
        .run(nextName, now, now, sid, existing.id)
    } catch { /* old schema without last_seen_at: keep going */ }
    return { ok: true, created: false, person: getPerson(db, { id: existing.id, subjectId: sid }) }
  }
  const count = Number(db.prepare('SELECT COUNT(*) AS n FROM people WHERE subject_id = ?').get(sid)?.n ?? 0)
  if (count >= PEOPLE_LIMITS.maxPeople) return { ok: false, code: PEOPLE_CODES.PERSON_LIMIT }
  const newId = `person:${randomUUID()}`
  // v2.68.0：新人物卡带初始好感度（initialWeight 默认 10 → 认识档），不是 NULL/默认 50 亲近。
  // 调用方（capture）可传 settings/env 解析后的 initialWeight；缺省回退 env+默认。
  const seedRaw = Number(initialWeight)
  const seedWeight = Number.isFinite(seedRaw)
    ? Math.max(WEIGHT_MIN, Math.min(WEIGHT_MAX, Math.round(seedRaw)))
    : resolveRelationDisplaySettings(null, process.env).initialWeight
  if (hasBandKeyColumn(db)) {
    db.prepare(`INSERT INTO people (id, subject_id, external_id, display_name, alias, relation, weight, note,
      static_note, dynamic_note, is_owner, weight_source, weight_updated_at, created_at, updated_at, last_seen_at, band_key)
      VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, 0, 'initial', ?, ?, ?, ?, ?)`)
      .run(newId, sid, ext, nameIn || ext, seedWeight, now, now, now, now, bandForWeight(seedWeight).id)
  } else {
    db.prepare(`INSERT INTO people (id, subject_id, external_id, display_name, alias, relation, weight, note,
      static_note, dynamic_note, is_owner, weight_source, weight_updated_at, created_at, updated_at, last_seen_at)
      VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 0, 'auto', NULL, ?, ?, ?)`)
      .run(newId, sid, ext, nameIn || ext, now, now, now)
  }
  return { ok: true, created: true, person: getPerson(db, { id: newId, subjectId: sid }) }
}

/**
 * v2.46.0 遗忘机制：删掉「不重要、没信息、久未见」的人物卡。
 * 条件（全部满足才删）：
 *   - 不是 owner；
 *   - weight 不是 NULL 且 < lowWeightMax（路过/认识档；NULL = 交还自动、默认档 = 亲近，不算）；
 *   - 没有任何具体信息：alias / relation / note / static_note / dynamic_note 全空；
 *   - 没有 relationship_events；没有关联的 memory_entries（evidence_refs_json 含这个人，或活跃记忆内容里出现他的名字/别名）；
 *   - 久未见：路过 30 天 / 认识 90 天（锚点 last_seen_at || created_at；不拿 updated_at 兜底——
 *     内部 UPDATE 会刷它；手动编辑由 upsertPerson 刷新 last_seen_at，初遇建档写 last_seen_at/created_at）。
 * 硬删 + 返回被忘掉的人（调用方写 audit person_forgotten）。
 */
export function prunePeople(db, { subjectId = 'default', now = Date.now(), thresholds = {} } = {}) {
  const out = { pruned: 0, forgotten: [] }
  if (!db || typeof db.prepare !== 'function') return out
  const lowMax = Number.isFinite(Number(thresholds.lowWeightMax)) ? Number(thresholds.lowWeightMax) : PEOPLE_PRUNE.lowWeightMax
  const passingDays = Number.isFinite(Number(thresholds.passingDays)) ? Number(thresholds.passingDays) : PEOPLE_PRUNE.passingDays
  const knownDays = Number.isFinite(Number(thresholds.knownDays)) ? Number(thresholds.knownDays) : PEOPLE_PRUNE.knownDays
  let rows = []
  try { rows = db.prepare('SELECT * FROM people WHERE subject_id = ? AND (is_owner IS NULL OR is_owner = 0)').all(subjectId) } catch { return out }
  for (const row of Array.isArray(rows) ? rows : []) {
    const w = row.weight === null || row.weight === undefined ? null : Number(row.weight)
    if (w === null || !Number.isFinite(w) || w >= lowMax) continue
    const band = bandForWeight(w)
    const hasInfo = [row.alias, row.relation, row.note, row.static_note, row.dynamic_note]
      .some((v) => typeof v === 'string' && v.trim().length > 0)
    if (hasInfo) continue
    let linked = 0
    try { linked = Number(db.prepare('SELECT COUNT(*) AS n FROM relationship_events WHERE subject_id = ? AND person_id = ?').get(subjectId, row.id)?.n ?? 0) } catch { linked = 0 }
    if (linked > 0) continue
    // 用带引号的 JSON 字段值匹配，避免 id 前缀撞车（person:test-1 命中 person:test-10）。
    try { linked = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE subject_id = ? AND evidence_refs_json LIKE ?').get(subjectId, `%"${row.id}"%`)?.n ?? 0) } catch { linked = 0 }
    if (linked > 0) continue
    // v2.51.0 审计 P2-1：生产路径不写 person evidence_refs，只查上面那条会恒为 0。
    // 与 people-weight 的口径一致：名字/别名（≥2 字）出现在活跃记忆内容里 → 保留。
    const terms = []
    for (const raw of [row.display_name, row.alias]) {
      const term = String(raw ?? '').trim()
      if (term.length >= 2 && !terms.includes(term)) terms.push(term)
    }
    for (const term of terms) {
      const like = '%' + term.replace(/[\\%_]/g, (m) => '\\' + m) + '%'
      try {
        linked += Number(db.prepare("SELECT COUNT(*) AS n FROM memory_entries WHERE subject_id = ? AND status = 'active' AND content LIKE ? ESCAPE '\\'").get(subjectId, like)?.n ?? 0)
      } catch { /* best effort：缺 status 列的老库退回仅 evidence_refs 检查 */ }
    }
    if (linked > 0) continue
    // v2.51.0 审计 P1-1 / P2-2：锚点 = 最近被见到（last_seen_at），没被见过就按建档时间。
    // 不拿 updated_at 当兜底（weight 重算/其它内部 UPDATE 会刷它）；手动编辑由
    // upsertPerson 刷新 last_seen_at（见下），所以「刚改过的卡」不会被忘。
    const lastSeen = Number(row.last_seen_at) || 0
    const created = Number(row.created_at) || 0
    const last = lastSeen > 0 ? lastSeen : created
    if (!Number.isFinite(last) || last <= 0) continue
    const days = band.id === 'known' ? knownDays : passingDays
    if (now - last < days * DAY_MS) continue
    try {
      db.prepare('DELETE FROM people WHERE subject_id = ? AND id = ?').run(subjectId, row.id)
      // v2.69.0：遗忘人物时互动状态行（短期状态 + 边界罚分）一起清掉（缺表 best effort）。
      try { db.prepare('DELETE FROM people_interaction_states WHERE subject_id = ? AND person_id = ?').run(subjectId, row.id) } catch { /* 老 schema */ }
      out.pruned += 1
      out.forgotten.push({ id: row.id, subjectId, displayName: row.display_name ?? '', band: band.id })
    } catch { /* best effort */ }
  }
  return out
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
  id = null, subjectId = 'default', externalId, externalIds, displayName, alias, relation, weight, note,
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
  }

  // v2.63.0：额外外部 ID（external_ids_json）。undefined 保持原值；字符串按逗号/换行拆分。
  let extras = current ? (current.externalIds ?? []) : []
  if (externalIds !== undefined) {
    const normalized = normalizeExternalIdsInput(externalIds)
    if (!normalized.ok) return { ok: false, code: normalized.code }
    extras = normalized.ids
  }
  // 额外 ID 与主 ID 相同 → 从额外里去掉（主 ID 优先）；额外里按大小写不敏感去重。
  const extKey = ext ? externalIdKey(ext) : null
  const seenKeys = new Set()
  extras = extras.filter((id) => {
    const key = externalIdKey(id)
    if (!key || (extKey && key === extKey) || seenKeys.has(key)) return false
    seenKeys.add(key)
    return true
  })

  // 冲突：同一 subject 内，主 ID 与额外 ID 都不能和别人的任何 ID 撞（大小写不敏感）。
  if (ext || extras.length > 0) {
    const mine = new Set([ext, ...extras].filter(Boolean).map(externalIdKey))
    let others = []
    try { others = db.prepare('SELECT id, external_id, external_ids_json FROM people WHERE subject_id = ? AND id <> ?')
      .all(sid, current ? current.id : '') } catch {
      try { others = db.prepare('SELECT id, external_id FROM people WHERE subject_id = ? AND id <> ?')
        .all(sid, current ? current.id : '') } catch { others = [] }
    }
    for (const row of others) {
      const theirs = [row.external_id].concat(readPersonExternalIds(row)).filter(Boolean)
      if (theirs.some((id) => mine.has(externalIdKey(id)))) {
        return { ok: false, code: PEOPLE_CODES.PERSON_EXTERNAL_CONFLICT }
      }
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
      if (!Number.isInteger(n) || n < PEOPLE_LIMITS.minWeight || n > PEOPLE_LIMITS.maxWeight) return { ok: false, code: PEOPLE_CODES.PERSON_WEIGHT_INVALID }
      weightOut = n
      weightSourceOut = 'manual'
      weightUpdatedOut = now
    }
  }
  // v2.68.0：新人物卡（非 owner）没指定 weight → 写初始好感度 initialWeight（默认 10 认识档），source='initial'。
  const creatingOwner = isOwner === true || isOwner === 1 || isOwner === '1'
  if (!current && weight === undefined && !creatingOwner) {
    weightOut = resolveRelationDisplaySettings(null, process.env).initialWeight
    weightSourceOut = 'initial'
    weightUpdatedOut = now
  }
  let ownerOut = current ? current.isOwner : false
  // v2.68.0 (schema v18): 账本档位 band_key。手动改权重→直接按 weight 落档；weight 空→沿用旧档或默认档。
  let bandKeyOut = current && typeof current.bandKey === 'string' && current.bandKey ? current.bandKey : null
  const hasBandCol = hasBandKeyColumn(db)
  if (hasBandCol) {
    if (weightOut === null || weightOut === undefined) bandKeyOut = bandKeyOut ?? bandForWeight(DEFAULT_WEIGHT).id
    else bandKeyOut = bandForWeight(Number(weightOut)).id
  }
  if (isOwner !== undefined) ownerOut = isOwner === true || isOwner === 1 || isOwner === '1'

  if (!current) {
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM people WHERE subject_id = ?').get(sid)?.n ?? 0)
    if (count >= PEOPLE_LIMITS.maxPeople) return { ok: false, code: PEOPLE_CODES.PERSON_LIMIT }
  }
  if (ownerOut) {
    db.prepare('UPDATE people SET is_owner = 0, updated_at = ? WHERE subject_id = ? AND is_owner = 1 AND id <> ?')
      .run(now, sid, current ? current.id : '')
  }

  const hasExtCol = hasExternalIdsColumn(db)
  if (current) {
    if (hasExtCol) {
      db.prepare(`UPDATE people SET external_id = ?, external_ids_json = ?, display_name = ?, alias = ?, relation = ?, weight = ?, note = ?,
        static_note = ?, dynamic_note = ?, is_owner = ?, weight_source = ?, weight_updated_at = ?, updated_at = ?,
        last_seen_at = ? WHERE subject_id = ? AND id = ?`)
        .run(ext, JSON.stringify(extras), nameIn, aliasOut, relationOut, weightOut, noteOut, staticNoteOut, dynamicNoteOut, ownerOut ? 1 : 0,
          weightSourceOut, weightUpdatedOut, now, now, sid, current.id)
    } else {
      db.prepare(`UPDATE people SET external_id = ?, display_name = ?, alias = ?, relation = ?, weight = ?, note = ?,
        static_note = ?, dynamic_note = ?, is_owner = ?, weight_source = ?, weight_updated_at = ?, updated_at = ?,
        last_seen_at = ? WHERE subject_id = ? AND id = ?`)
        .run(ext, nameIn, aliasOut, relationOut, weightOut, noteOut, staticNoteOut, dynamicNoteOut, ownerOut ? 1 : 0,
          weightSourceOut, weightUpdatedOut, now, now, sid, current.id)
    }
    if (hasBandCol && bandKeyOut) {
      try { db.prepare('UPDATE people SET band_key = ? WHERE subject_id = ? AND id = ?').run(bandKeyOut, sid, current.id) } catch { /* best effort */ }
    }
    return { ok: true, created: false, person: getPerson(db, { id: current.id, subjectId: sid }) }
  }
  const newId = `person:${randomUUID()}`
  if (hasExtCol) {
    db.prepare(`INSERT INTO people (id, subject_id, external_id, external_ids_json, display_name, alias, relation, weight, note,
      static_note, dynamic_note, is_owner, weight_source, weight_updated_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(newId, sid, ext, JSON.stringify(extras), nameIn, aliasOut, relationOut, weightOut, noteOut, staticNoteOut, dynamicNoteOut, ownerOut ? 1 : 0,
        weightSourceOut, weightUpdatedOut, now, now)
  } else {
    db.prepare(`INSERT INTO people (id, subject_id, external_id, display_name, alias, relation, weight, note,
      static_note, dynamic_note, is_owner, weight_source, weight_updated_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(newId, sid, ext, nameIn, aliasOut, relationOut, weightOut, noteOut, staticNoteOut, dynamicNoteOut, ownerOut ? 1 : 0,
        weightSourceOut, weightUpdatedOut, now, now)
  }
  if (hasBandCol && bandKeyOut) {
    try { db.prepare('UPDATE people SET band_key = ? WHERE subject_id = ? AND id = ?').run(bandKeyOut, sid, newId) } catch { /* best effort */ }
  }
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
  // v2.69.0：人物删了，互动状态行（短期状态 + 边界罚分）也一起清掉，别留孤儿行被导出。
  try { db.prepare('DELETE FROM people_interaction_states WHERE subject_id = ? AND person_id = ?').run(subjectId, current.id) } catch { /* 老 schema 缺表 */ }
  return { ok: true, deleted: true, id: current.id }
}
