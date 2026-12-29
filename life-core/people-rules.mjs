/**
 * people-rules.mjs — v2.40.0「D1 关系档位 + 阶段规则」。
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D1（memory_companion 六档 +
 * private_companion 的阶段字段名，只借设计不抄代码）：
 *   0-9 路过 / 10-24 认识 / 25-44 熟人 / 45-64 亲近 / 65-84 很重要 / 85-100 刻骨
 *
 * 每档带：tone 一句（≤60 字）、称呼备选、proactiveCareLimit（每天主动关心上限）、
 * allowPlayfulJokes / allowFollowup / allowMemoryMention，以及衰减倍率
 * decayFactor（0.55–2.4，给 episode-decay 乘）。
 *
 * 只影响「语气 / 称呼 / 主动额度」——不改安全、授权、身份、事实。
 * 档位名在 3210 里按 i18n 键显示（ui.1105..ui.1110），数字只留在手动/高级里。
 */

/** 档位定义（按 weight 升序；weight=null 时按 DEFAULT_WEIGHT 落档）。 */
export const RELATION_BANDS = Object.freeze([
  Object.freeze({
    id: 'passing', min: 0, max: 9, name: '路过', nameKey: 'ui.1105',
    tone: '只是路过的人：客气、简短，不多问也不多说。',
    address: ['你', '这位'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: false, allowMemoryMention: false,
    decayFactor: 0.55,
  }),
  Object.freeze({
    id: 'known', min: 10, max: 24, name: '认识', nameKey: 'ui.1106',
    tone: '认识的人：友好有礼，还不到掏心窝。',
    address: ['你', '这位'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: true, allowMemoryMention: false,
    decayFactor: 0.7,
  }),
  Object.freeze({
    id: 'familiar', min: 25, max: 44, name: '熟人', nameKey: 'ui.1107',
    tone: '熟人：可以随口聊两句，偶尔开个玩笑。',
    address: ['你', '老朋友'],
    proactiveCareLimit: 1, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    decayFactor: 0.9,
  }),
  Object.freeze({
    id: 'close', min: 45, max: 64, name: '亲近', nameKey: 'ui.1108',
    tone: '亲近的人：说话放松、直接一点，可以惦记。',
    address: ['你', '用户酱'],
    proactiveCareLimit: 2, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    decayFactor: 1.2,
  }),
  Object.freeze({
    id: 'important', min: 65, max: 84, name: '很重要', nameKey: 'ui.1109',
    tone: '很重要的人：多上心、多问一句，会主动惦记。',
    address: ['你', '用户酱'],
    proactiveCareLimit: 3, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    decayFactor: 1.6,
  }),
  Object.freeze({
    id: 'unforgettable', min: 85, max: 100, name: '刻骨', nameKey: 'ui.1110',
    tone: '刻骨的人：一直放在心上，什么都会多留意。',
    address: ['你', '用户酱'],
    proactiveCareLimit: 4, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    decayFactor: 2.4,
  }),
])

/** weight 为空（auto 还没算）时的落档：亲近（45-64）=> weight 50。 */
export const DEFAULT_WEIGHT = 50

export function clampWeight(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_WEIGHT
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_WEIGHT
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** weight（0-100，null/NaN → 默认 50）→ 档位对象。 */
export function bandForWeight(weight) {
  const w = clampWeight(weight)
  for (const band of RELATION_BANDS) {
    if (w >= band.min && w <= band.max) return band
  }
  return RELATION_BANDS[RELATION_BANDS.length - 1]
}

export function bandById(id) {
  return RELATION_BANDS.find((band) => band.id === id) ?? null
}

/** 一位人物（people 行/视图）→ 档位（weight 为空按默认档）。 */
export function personBand(person) {
  const w = person && typeof person === 'object' ? person.weight : null
  return bandForWeight(w === null || w === undefined ? DEFAULT_WEIGHT : w)
}

/** 档位 → episode 衰减倍率（0.55–2.4）。 */
export function decayFactorForWeight(weight) {
  return bandForWeight(weight).decayFactor
}

/**
 * 主体级衰减倍率：取 owner（is_owner=1）的 weight 落档；没有 owner / 没有表 → 1（旧行为）。
 * 只读、best effort。
 * @param {object} db
 * @param {string} subjectId
 */
export function decayFactorForSubject(db, subjectId = 'default') {
  try {
    const row = db.prepare('SELECT weight FROM people WHERE subject_id = ? AND is_owner = 1 LIMIT 1').get(subjectId)
    if (!row) return 1
    // weight NULL = 交还自动算：按默认档（亲近）算，而不是跳过（否则新 owner 永远 1）。
    // v2.42.0 审计 P1-2: owner 的衰减倍率保底 1.2（亲近档），不会被算到「路过」那一档（0.55）。
    const factor = decayFactorForWeight(row.weight === null || row.weight === undefined ? DEFAULT_WEIGHT : row.weight)
    return Math.max(1.2, factor)
  } catch { return 1 }
}

/** 阶段 tone 一句（≤60 字，给 <life-tone> 用）。 */
export function bandToneLine(band) {
  const b = band && typeof band === 'object' ? band : bandForWeight(DEFAULT_WEIGHT)
  return String(b.tone ?? '').slice(0, 60)
}
