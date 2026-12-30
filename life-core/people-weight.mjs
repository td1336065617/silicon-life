/**
 * people-weight.mjs — v2.40.0「D2 weight 自动计算 + 手动覆写 + 每日上限」。
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D2（memory_companion 的
 * person_weight 四维 25/35/20/20 + 用户修正；persona_mind 每日净变动 cap ±1.5）：
 *
 *   广度 breadth 25：提到这个人的 episode 条数（displayName / alias LIKE；v2.69 起按内容去重）
 *   深度 depth   35：提到这个人的 active memory_entries 条数（v2.69 起按内容去重）
 *   时间 time    20：认识多少天（person.created_at 起，90 天封顶）
 *   关系 bond    20：v2.41.0 起用 D4 的 relationship_events 正向事件数（delta>0）；
 *                    老数据（open_decisions / relationship_evidence）不再计入
 *
 * v2.69.0 情感系统升级（照 AstrBot private_companion 的 relationship_decay_* 思路）：
 *   自然回落三段式（0-100 刻度版）：宽限 3 天（不变）；第 4–7 天每天 -1；
 *   第 8–14 天每天 -2；第 15 天起每天 -3；回落最多到 0，不穿到负分。
 *   （v2.40 的「≤15% 折扣」被它替换；idleDiscount 字段保留为「回落占比」0..1。）
 *   边界罚分（people_interaction_states.boundary_points，见 interaction-state.mjs）：
 *   直接从 auto weight 里扣，可以扣进负分档（疏离/强烈疏离/极度疏离）。
 *   自动权重防刷：breadth/depth 的计数按内容去重（同内容/刷自己名字不重复加分）。
 *
 * 每天净变动 cap ±1.5：同一本地日里，auto 算出的 weight 相对上次最多挪 1.5；
 * 自然回落 / 边界罚分 / 硬封顶这三类「明确的下降」不受这个 cap 限制。
 * 手动滑杆 → people.weight_source = 'manual'（由 people.upsertPerson 写），
 * 交还自动算（weight null）→ weight_source = 'auto'，下次 sleep 重算。
 *
 * 只读计算 + 一次 UPDATE；所有缺表/缺列都 best effort 降级。
 */
import { clampWeight, bandForWeightWithHysteresis, normalizeHysteresisMargin, resolveRelationDisplaySettings } from './people-rules.mjs'
import { positiveRelationshipEventCount } from './relationship-events.mjs'
import { BOUNDARY } from './interaction-state.mjs'

export const PERSON_WEIGHT = Object.freeze({
  breadthMax: 25,
  depthMax: 35,
  timeMax: 20,
  bondMax: 20,
  breadthTarget: 25,
  depthTarget: 10,
  timeDays: 90,
  bondTarget: 10,
  // v2.69.0：自然回落三段式（宽限 3 天 → 4–7 天 -1/天 → 8–14 天 -2/天 → 15 天起 -3/天）。
  idleFreeDays: 3,
  idleEarlyDays: 7,
  idleMiddleDays: 14,
  idleEarlyPerDay: 1,
  idleMiddlePerDay: 2,
  idleLatePerDay: 3,
  dailyCap: 1.5,
  dayMs: 86_400_000,
})

/** v2.69.0：自然回落点数（按未互动天数，0-100 刻度）。 */
export function idleDecayPointsForDays(days) {
  const d = Number(days)
  if (!Number.isFinite(d) || d <= PERSON_WEIGHT.idleFreeDays) return 0
  let points = 0
  const earlyEnd = Math.min(d, PERSON_WEIGHT.idleEarlyDays)
  if (earlyEnd > PERSON_WEIGHT.idleFreeDays) points += (earlyEnd - PERSON_WEIGHT.idleFreeDays) * PERSON_WEIGHT.idleEarlyPerDay
  const middleEnd = Math.min(d, PERSON_WEIGHT.idleMiddleDays)
  if (middleEnd > PERSON_WEIGHT.idleEarlyDays) points += (middleEnd - PERSON_WEIGHT.idleEarlyDays) * PERSON_WEIGHT.idleMiddlePerDay
  if (d > PERSON_WEIGHT.idleMiddleDays) points += (d - PERSON_WEIGHT.idleMiddleDays) * PERSON_WEIGHT.idleLatePerDay
  return Math.round(points * 100) / 100
}

function escLike(text) {
  return String(text ?? '').replace(/[\\%_]/g, (ch) => '\\' + ch)
}

function countWhere(db, sql, params) {
  try { return Number(db.prepare(sql).get(...params)?.n ?? 0) } catch { return 0 }
}

function lastAtWhere(db, sql, params) {
  try { return Number(db.prepare(sql).get(...params)?.t ?? 0) || 0 } catch { return 0 }
}

/** v2.69.0：边界罚分（people_interaction_states.boundary_points，按 180min/分自然恢复）；缺表 → 0。 */
function boundaryPenaltyFor(db, subjectId, personId, nowMs = Date.now()) {
  if (!personId) return 0
  try {
    const row = db.prepare('SELECT boundary_points, boundary_last_at FROM people_interaction_states WHERE subject_id = ? AND person_id = ?').get(subjectId, String(personId))
    const points = Number(row?.boundary_points)
    if (!Number.isFinite(points) || points <= 0) return 0
    const lastAt = Number(row?.boundary_last_at) || 0
    const steps = lastAt > 0 ? Math.floor(Math.max(0, nowMs - lastAt) / (BOUNDARY.recoverMinutesPerPoint * 60000)) : 0
    return Math.max(0, Math.round((points - steps) * 100) / 100)
  } catch { return 0 }
}

/** 这个人能用的匹配词（displayName / alias，≥2 字；去重）。 */
export function personMatchTerms(person) {
  const out = []
  const seen = new Set()
  for (const raw of [person?.displayName, person?.alias]) {
    const term = String(raw ?? '').trim()
    if (term.length < 2 || seen.has(term)) continue
    seen.add(term)
    out.push(term)
  }
  return out
}

/**
 * 四维自动权重（纯读、确定性）。
 * @returns {{weight:number, parts:{breadth:number,depth:number,time:number,bond:number}, boundaryPenalty:number, idleDecayPoints:number, idleDiscount:number, mentions:{episodes:number, entries:number}, idleDays:number}}
 */
export function computePersonWeight(db, { subjectId = 'default', person = null, now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const terms = personMatchTerms(person)
  let episodes = 0
  let entries = 0
  let lastAt = 0
  for (const term of terms) {
    const like = `%${escLike(term)}%`
    // v2.69.0 防刷：同一条内容只算一次（COUNT(DISTINCT content)），刷自己名字不重复加分。
    episodes += countWhere(db, "SELECT COUNT(DISTINCT content) AS n FROM episodes WHERE subject_id = ? AND deleted = 0 AND content LIKE ? ESCAPE '\\'", [subjectId, like])
    entries += countWhere(db, "SELECT COUNT(DISTINCT content) AS n FROM memory_entries WHERE subject_id = ? AND status = 'active' AND content LIKE ? ESCAPE '\\'", [subjectId, like])
    lastAt = Math.max(lastAt, lastAtWhere(db, "SELECT MAX(created_at) AS t FROM episodes WHERE subject_id = ? AND deleted = 0 AND content LIKE ? ESCAPE '\\'", [subjectId, like]))
  }
  const created = Number(person?.createdAt ?? 0) || 0
  const daysKnown = created > 0 ? Math.max(0, (nowMs - created) / PERSON_WEIGHT.dayMs) : 0
  // v2.41.0 D4：关系分改用「关系事件账本」的正向事件数（道谢/道歉/分享/回来…）。
  const bondCount = positiveRelationshipEventCount(db, { subjectId, personId: person?.id ?? '' })

  const ratio = (n, target) => Math.max(0, Math.min(1, n / target))
  const parts = {
    breadth: Math.round(PERSON_WEIGHT.breadthMax * ratio(episodes, PERSON_WEIGHT.breadthTarget) * 100) / 100,
    depth: Math.round(PERSON_WEIGHT.depthMax * ratio(entries, PERSON_WEIGHT.depthTarget) * 100) / 100,
    time: Math.round(PERSON_WEIGHT.timeMax * ratio(daysKnown, PERSON_WEIGHT.timeDays) * 100) / 100,
    bond: Math.round(PERSON_WEIGHT.bondMax * ratio(bondCount, PERSON_WEIGHT.bondTarget) * 100) / 100,
  }
  const raw = parts.breadth + parts.depth + parts.time + parts.bond

  // 自然回落（v2.69.0 三段式）。锚点：有 episode 提到就用最近那次，没有就用 created_at（认识多久）。
  // v2.42.0 审计 P2-2: idle 锚点不能被自身 UPDATE 的 updated_at 重置。
  const anchor = lastAt > 0 ? lastAt : created
  const idleDays = anchor > 0 ? Math.max(0, (nowMs - anchor) / PERSON_WEIGHT.dayMs) : 0
  const idleDecayPoints = idleDecayPointsForDays(idleDays)
  const idleDiscount = raw > 0 ? Math.min(1, Math.round((idleDecayPoints / raw) * 1000) / 1000) : 0
  const afterIdle = Math.max(0, raw - idleDecayPoints)
  const boundaryPenalty = boundaryPenaltyFor(db, subjectId, person?.id ?? '', nowMs)
  const weight = clampWeight(Math.round(afterIdle - boundaryPenalty))
  return {
    weight, parts, boundaryPenalty, idleDecayPoints, idleDiscount,
    idleDays: Math.round(idleDays * 10) / 10, mentions: { episodes, entries }, daysKnown: Math.round(daysKnown * 10) / 10,
  }
}

function localDayKey(ms) {
  const d = new Date(Number(ms) || 0)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function hasBandKeyColumn(db) {
  try { return db.prepare('PRAGMA table_info(people)').all().some((c) => c.name === 'band_key') } catch { return false }
}

function recomputeOneRow({ db, store, row, subjectId, nowMs, bandMargin, hasBandKey }) {
  if (String(row.weight_source ?? 'auto') === 'manual') return null
  // v2.42.0 审计 P1-2: owner 不参与 auto weight（保持 weight NULL → 默认档 50 亲近）。
  // 若之前有 auto 算出来的旧 weight，清回 NULL；manual 的 owner 在上面的 continue 已跳过。
  if (Number(row.is_owner) === 1) {
    if (row.weight !== null && row.weight !== undefined) {
      try {
        db.prepare('UPDATE people SET weight = NULL, weight_source = ?, weight_parts_json = NULL, weight_updated_at = ? WHERE subject_id = ? AND id = ?')
          .run('auto', nowMs, subjectId, row.id)
      } catch { /* best effort */ }
    }
    return null
  }
  const person = {
    id: row.id, displayName: row.display_name ?? '', alias: row.alias ?? '',
    createdAt: Number(row.created_at) || 0, updatedAt: Number(row.updated_at) || 0,
  }
  const calc = computePersonWeight(db, { subjectId, person, now: nowMs })
  const prev = row.weight === null || row.weight === undefined ? null : Number(row.weight)
  const prevAt = Number(row.weight_updated_at) || 0
  let next = calc.weight
  // v2.69.0 复审（审计 P2-2）：日 cap 只约束「向上漂移」（±1.5 的上半）；
  // 自然回落与边界罚分是确定的下降，不受 cap 限制，也不连带放开同日的正向漂移。
  if (prev !== null && prevAt > 0 && localDayKey(prevAt) === localDayKey(nowMs) && next > prev) {
    const cap = PERSON_WEIGHT.dailyCap
    next = Math.min(Math.floor(prev + cap), next)
  }
  next = clampWeight(next)
  // v2.68.0 (schema v18): 迟滞落档写 band_key（账本；不写回 weight 以外的东西）。
  const nextBandKey = hasBandKey ? bandForWeightWithHysteresis(next, row.band_key ?? '', bandMargin).id : null
  try {
    // v2.51.0 审计 P1-1：权重重算只写 weight_updated_at，不写 updated_at。
    // updated_at 是「人/卡被手动改过」的锚点，prunePeople 拿它当久未更新的兜底；
    // 若这里刷 updated_at，同一次 sleep 里紧随其后的 4b5 遗忘就永远看到「刚见过」。
    if (hasBandKey && nextBandKey) {
      db.prepare('UPDATE people SET weight = ?, weight_source = ?, weight_parts_json = ?, weight_updated_at = ?, band_key = ? WHERE subject_id = ? AND id = ?')
        .run(next, 'auto', JSON.stringify(calc.parts), nowMs, nextBandKey, subjectId, row.id)
    } else {
      db.prepare('UPDATE people SET weight = ?, weight_source = ?, weight_parts_json = ?, weight_updated_at = ? WHERE subject_id = ? AND id = ?')
        .run(next, 'auto', JSON.stringify(calc.parts), nowMs, subjectId, row.id)
    }
  } catch { return null }
  try {
    if (typeof store.recordAudit === 'function') {
      store.recordAudit(subjectId, 'person_weight_recomputed', {
        personId: row.id, weight: next, previous: prev, parts: calc.parts,
        idleDiscount: calc.idleDiscount, idleDecayPoints: calc.idleDecayPoints, boundaryPenalty: calc.boundaryPenalty,
      })
    }
  } catch { /* audit best effort */ }
  return {
    id: row.id, weight: next, previous: prev, parts: calc.parts, idleDiscount: calc.idleDiscount,
    idleDecayPoints: calc.idleDecayPoints, boundaryPenalty: calc.boundaryPenalty,
  }
}

/**
 * 重算一个 subject 下所有 auto 人物的 weight（sleep 夜间作业调用）。
 * manual 的跳过；同一本地日里净变动封顶 dailyCap（±1.5；回落/边界罚分不受限）。
 * @returns {{ok:boolean, updated:number, results:Array}}
 */
export function recomputePersonWeights(store, { subjectId = 'default', now = Date.now(), hysteresisMargin } = {}) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return { ok: false, updated: 0, results: [] }
  let rows = []
  try { rows = db.prepare('SELECT * FROM people WHERE subject_id = ?').all(subjectId) } catch { return { ok: false, updated: 0, results: [] } }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const bandMargin = hysteresisMargin === undefined
    ? resolveRelationDisplaySettings(null, process.env).hysteresisMargin
    : normalizeHysteresisMargin(hysteresisMargin)
  const hasBandKey = hasBandKeyColumn(db)
  const results = []
  for (const row of rows) {
    const result = recomputeOneRow({ db, store, row, subjectId, nowMs, bandMargin, hasBandKey })
    if (result) results.push(result)
  }
  return { ok: true, updated: results.length, results }
}

/**
 * v2.69.0：只重算一个人（边界罚分/道歉恢复后立即生效用）。
 * @returns {{ok:boolean, updated:number, result?:object}}
 */
export function recomputePersonWeight(store, { subjectId = 'default', personId = '', now = Date.now(), hysteresisMargin } = {}) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function' || !personId) return { ok: false, updated: 0 }
  let row = null
  try { row = db.prepare('SELECT * FROM people WHERE subject_id = ? AND id = ?').get(subjectId, String(personId)) } catch { return { ok: false, updated: 0 } }
  if (!row) return { ok: false, updated: 0 }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const bandMargin = hysteresisMargin === undefined
    ? resolveRelationDisplaySettings(null, process.env).hysteresisMargin
    : normalizeHysteresisMargin(hysteresisMargin)
  const result = recomputeOneRow({ db, store, row, subjectId, nowMs, bandMargin, hasBandKey: hasBandKeyColumn(db) })
  return result ? { ok: true, updated: 1, result } : { ok: true, updated: 0 }
}
