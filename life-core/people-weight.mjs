/**
 * people-weight.mjs — v2.40.0「D2 weight 自动计算 + 手动覆写 + 每日上限」。
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D2（memory_companion 的
 * person_weight 四维 25/35/20/20 + idle 折扣 ≤15% 不归零 + 用户修正；
 * persona_mind 每日净变动 cap ±1.5；只借设计不抄代码）：
 *
 *   广度 breadth 25：提到这个人的 episode 条数（displayName / alias LIKE）
 *   深度 depth   35：提到这个人的 active memory_entries 条数（要紧/刻骨）
 *   时间 time    20：认识多少天（person.created_at 起，90 天封顶）
 *   关系 bond    20：v2.41.0 起用 D4 的 relationship_events 正向事件数（delta>0）；
 *                    老数据（open_decisions / relationship_evidence）不再计入
 *   idle 折扣    ≤15%：超过 14 天没有互动才开始扣，最多扣到 85%（不归零）。
 *
 * 每天净变动 cap ±1.5：同一本地日里，auto 算出的 weight 相对上次最多挪 1.5。
 * 手动滑杆 → people.weight_source = 'manual'（由 people.upsertPerson 写），
 * 交还自动算（weight null）→ weight_source = 'auto'，下次 sleep 重算。
 *
 * 只读计算 + 一次 UPDATE；所有缺表/缺列都 best effort 降级。
 */
import { clampWeight, bandForWeightWithHysteresis, normalizeHysteresisMargin, resolveRelationDisplaySettings } from './people-rules.mjs'
import { positiveRelationshipEventCount } from './relationship-events.mjs'

export const PERSON_WEIGHT = Object.freeze({
  breadthMax: 25,
  depthMax: 35,
  timeMax: 20,
  bondMax: 20,
  breadthTarget: 25,
  depthTarget: 10,
  timeDays: 90,
  bondTarget: 10,
  idleFreeDays: 14,
  idleWindowDays: 30,
  idleMaxDiscount: 0.15,
  dailyCap: 1.5,
  dayMs: 86_400_000,
})

function escLike(text) {
  return String(text ?? '').replace(/[\\%_]/g, (ch) => '\\' + ch)
}

function countWhere(db, sql, params) {
  try { return Number(db.prepare(sql).get(...params)?.n ?? 0) } catch { return 0 }
}

function lastAtWhere(db, sql, params) {
  try { return Number(db.prepare(sql).get(...params)?.t ?? 0) || 0 } catch { return 0 }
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
 * @returns {{weight:number, parts:{breadth:number,depth:number,time:number,bond:number}, idleDiscount:number, mentions:{episodes:number, entries:number}, idleDays:number}}
 */
export function computePersonWeight(db, { subjectId = 'default', person = null, now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const terms = personMatchTerms(person)
  let episodes = 0
  let entries = 0
  let lastAt = 0
  for (const term of terms) {
    const like = `%${escLike(term)}%`
    episodes += countWhere(db, "SELECT COUNT(*) AS n FROM episodes WHERE subject_id = ? AND deleted = 0 AND content LIKE ? ESCAPE '\\'", [subjectId, like])
    entries += countWhere(db, "SELECT COUNT(*) AS n FROM memory_entries WHERE subject_id = ? AND status = 'active' AND content LIKE ? ESCAPE '\\'", [subjectId, like])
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

  // idle 折扣：超过 idleFreeDays 没互动才开始扣，最多 idleMaxDiscount（15%），不归零。
  // v2.42.0 审计 P2-2: idle 锚点不能被自身 UPDATE 的 updated_at 重置——
  // 有 episode 提到就用最近那次，没有就用 created_at（认识多久）。
  const anchor = lastAt > 0 ? lastAt : created
  const idleDays = anchor > 0 ? Math.max(0, (nowMs - anchor) / PERSON_WEIGHT.dayMs) : 0
  const idleRatio = idleDays <= PERSON_WEIGHT.idleFreeDays ? 0
    : Math.max(0, Math.min(1, (idleDays - PERSON_WEIGHT.idleFreeDays) / PERSON_WEIGHT.idleWindowDays))
  const idleDiscount = Math.round(PERSON_WEIGHT.idleMaxDiscount * idleRatio * 1000) / 1000
  const weight = clampWeight(raw * (1 - idleDiscount))
  return { weight, parts, idleDiscount, idleDays: Math.round(idleDays * 10) / 10, mentions: { episodes, entries }, daysKnown: Math.round(daysKnown * 10) / 10 }
}

function localDayKey(ms) {
  const d = new Date(Number(ms) || 0)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/**
 * 重算一个 subject 下所有 auto 人物的 weight（sleep 夜间作业调用）。
 * manual 的跳过；同一本地日里净变动封顶 dailyCap（±1.5）。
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
  const hasBandKey = (() => { try { return db.prepare('PRAGMA table_info(people)').all().some((c) => c.name === 'band_key') } catch { return false } })()
  const results = []
  for (const row of rows) {
    if (String(row.weight_source ?? 'auto') === 'manual') continue
    // v2.42.0 审计 P1-2: owner 不参与 auto weight（保持 weight NULL → 默认档 50 亲近）。
    // 若之前有 auto 算出来的旧 weight，清回 NULL；manual 的 owner 在上面的 continue 已跳过。
    if (Number(row.is_owner) === 1) {
      if (row.weight !== null && row.weight !== undefined) {
        try {
          db.prepare('UPDATE people SET weight = NULL, weight_source = ?, weight_parts_json = NULL, weight_updated_at = ? WHERE subject_id = ? AND id = ?')
            .run('auto', nowMs, subjectId, row.id)
        } catch { /* best effort */ }
      }
      continue
    }
    const person = {
      id: row.id, displayName: row.display_name ?? '', alias: row.alias ?? '',
      createdAt: Number(row.created_at) || 0, updatedAt: Number(row.updated_at) || 0,
    }
    const calc = computePersonWeight(db, { subjectId, person, now: nowMs })
    const prev = row.weight === null || row.weight === undefined ? null : Number(row.weight)
    const prevAt = Number(row.weight_updated_at) || 0
    let next = calc.weight
    if (prev !== null && prevAt > 0 && localDayKey(prevAt) === localDayKey(nowMs)) {
      const cap = PERSON_WEIGHT.dailyCap
      // 整数封顶：prev=10、cap=1.5 → 上界 11（floor）、下界 9（ceil）——净变动不超过 1.5。
      next = Math.max(Math.ceil(prev - cap), Math.min(Math.floor(prev + cap), Math.round(next)))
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
    } catch { continue }
    try {
      if (typeof store.recordAudit === 'function') {
        store.recordAudit(subjectId, 'person_weight_recomputed', {
          personId: row.id, weight: next, previous: prev, parts: calc.parts, idleDiscount: calc.idleDiscount,
        })
      }
    } catch { /* audit best effort */ }
    results.push({ id: row.id, weight: next, previous: prev, parts: calc.parts, idleDiscount: calc.idleDiscount })
  }
  return { ok: true, updated: results.length, results }
}
