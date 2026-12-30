/**
 * people-rules.mjs — v2.40.0「D1 关系档位 + 阶段规则」；v2.68.0 负分档 + 迟滞 + 展示档位.
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D1（memory_companion 六档 +
 * private_companion 的阶段字段名，只借设计不抄代码）：
 *   v2.68.0 起 weight = -100..100：
 *   -100~-51 极度疏离 / -50~-21 强烈疏离 / -20~-1 疏离 /
 *   0-9 路过 / 10-24 认识 / 25-44 熟人 / 45-64 亲近 / 65-84 很重要 / 85-100 刻骨
 *
 * 每档带：tone 一句（≤60 字）、称呼备选、proactiveCareLimit（每天主动关心上限）、
 * allowPlayfulJokes / allowFollowup / allowMemoryMention / allowDailyCare，以及衰减倍率
 * decayFactor（给 episode-decay 乘）。
 *
 * 只影响「语气 / 称呼 / 主动额度」——不改安全、授权、身份、事实。
 * 档位名在 3210 里按 i18n 键显示（ui.1105..ui.1110 + v2.68 负分三档 ui.1264..ui.1266）。
 *
 * v2.68.0 新增（借 AstrBot private_companion 设计）：
 *   - `bandForWeightWithHysteresis`：档位迟滞（默认 margin 5，0=关），落在 people.band_key；
 *   - `normalStageCap`：非 owner 展示档位上限（默认 close），展示档位不改账本；
 *   - `ownerExclusiveBand`：owner 的「专属联结」展示档（label/tone/addressStyle/proactive 6 上限）；
 *   - 全部只影响展示与额度，不授权限。
 */

/** 档位定义（按 weight 升序；weight=null 时按 DEFAULT_WEIGHT 落档）。 */
export const RELATION_BANDS = Object.freeze([
  Object.freeze({
    id: 'deeply_distant', min: -100, max: -51, name: '极度疏离', nameKey: 'ui.1266',
    tone: '明显保持距离，只做必要、克制且尊重边界的回应。',
    address: ['你'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: false, allowMemoryMention: false,
    allowDailyCare: false, decayFactor: 0.25,
  }),
  Object.freeze({
    id: 'strongly_distant', min: -50, max: -21, name: '强烈疏离', nameKey: 'ui.1265',
    tone: '关系处于明显降温期，优先稳住边界和基本礼貌。',
    address: ['你'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: false, allowMemoryMention: false,
    allowDailyCare: false, decayFactor: 0.35,
  }),
  Object.freeze({
    id: 'distant', min: -20, max: -1, name: '疏离', nameKey: 'ui.1264',
    tone: '保持自然但不过分熟络，避免擅自使用亲昵称呼。',
    address: ['你'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: false, allowMemoryMention: false,
    allowDailyCare: false, decayFactor: 0.45,
  }),
  Object.freeze({
    id: 'passing', min: 0, max: 9, name: '路过', nameKey: 'ui.1105',
    tone: '只是路过的人：客气、简短，不多问也不多说。',
    address: ['你', '这位'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: false, allowMemoryMention: false,
    allowDailyCare: false, decayFactor: 0.55,
  }),
  Object.freeze({
    id: 'known', min: 10, max: 24, name: '认识', nameKey: 'ui.1106',
    tone: '认识的人：友好有礼，还不到掏心窝。',
    address: ['你', '这位'],
    proactiveCareLimit: 0, allowPlayfulJokes: false, allowFollowup: true, allowMemoryMention: false,
    allowDailyCare: false, decayFactor: 0.7,
  }),
  Object.freeze({
    id: 'familiar', min: 25, max: 44, name: '熟人', nameKey: 'ui.1107',
    tone: '熟人：可以随口聊两句，偶尔开个玩笑。',
    address: ['你', '老朋友'],
    proactiveCareLimit: 1, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    allowDailyCare: true, decayFactor: 0.9,
  }),
  Object.freeze({
    id: 'close', min: 45, max: 64, name: '亲近', nameKey: 'ui.1108',
    tone: '亲近的人：说话放松、直接一点，可以惦记。',
    address: ['你', '用户酱'],
    proactiveCareLimit: 2, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    allowDailyCare: true, decayFactor: 1.2,
  }),
  Object.freeze({
    id: 'important', min: 65, max: 84, name: '很重要', nameKey: 'ui.1109',
    tone: '很重要的人：多上心、多问一句，会主动惦记。',
    address: ['你', '用户酱'],
    proactiveCareLimit: 3, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    allowDailyCare: true, decayFactor: 1.6,
  }),
  Object.freeze({
    id: 'unforgettable', min: 85, max: 100, name: '刻骨', nameKey: 'ui.1110',
    tone: '刻骨的人：一直放在心上，什么都会多留意。',
    address: ['你', '用户酱'],
    proactiveCareLimit: 4, allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true,
    allowDailyCare: true, decayFactor: 2.4,
  }),
])

/** weight 为空（auto 还没算）时的落档：亲近（45-64）=> weight 50。 */
export const DEFAULT_WEIGHT = 50
export const WEIGHT_MIN = -100
export const WEIGHT_MAX = 100

export function clampWeight(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_WEIGHT
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_WEIGHT
  return Math.max(WEIGHT_MIN, Math.min(WEIGHT_MAX, Math.round(n)))
}

/** weight（-100..100，null/NaN → 默认 50）→ 档位对象。 */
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

export function bandIndexById(id) {
  return RELATION_BANDS.findIndex((band) => band.id === id)
}

/* ---- v2.68.0: 档位迟滞 ---- */

export const BAND_HYSTERESIS = Object.freeze({
  defaultMargin: 5,
  minMargin: 0,
  maxMargin: 20,
})

export function normalizeHysteresisMargin(value, fallback = BAND_HYSTERESIS.defaultMargin) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(BAND_HYSTERESIS.minMargin, Math.min(BAND_HYSTERESIS.maxMargin, Math.round(n)))
}

/**
 * 带迟滞的落档（v2.68.0；同 AstrBot relationship_stage_for_score 思路）：
 *   - 升级：weight 必须 ≥ 下一档 min + margin 才换档；不够就留在上一档；
 *   - 降级：weight 必须 ≤ 当前档 min - margin 才换档；否则留在当前档。
 * previousBandId 为空/未知 → 直接按 weight 落档（首次）。
 * margin 0 = 关（等价 bandForWeight）。
 */
export function bandForWeightWithHysteresis(weight, previousBandId = '', margin = BAND_HYSTERESIS.defaultMargin) {
  const w = clampWeight(weight)
  const raw = bandForWeight(w)
  const prevIndex = bandIndexById(String(previousBandId ?? ''))
  const rawIndex = bandIndexById(raw.id)
  if (prevIndex < 0 || rawIndex < 0 || rawIndex === prevIndex) return raw
  const m = normalizeHysteresisMargin(margin)
  if (m <= 0) return raw
  if (rawIndex > prevIndex) {
    const enterScore = RELATION_BANDS[prevIndex + 1].min + m
    if (w < enterScore) return RELATION_BANDS[prevIndex]
  } else {
    const exitScore = RELATION_BANDS[prevIndex].min - m
    if (w > exitScore) return RELATION_BANDS[prevIndex]
  }
  return raw
}

/* ---- v2.68.0: 展示档位（普通用户上限 + owner 专属联结；不改账本） ---- */

export const RELATION_DISPLAY_DEFAULTS = Object.freeze({
  normalStageCap: 'close',
  initialWeight: 10,
  hysteresisMargin: BAND_HYSTERESIS.defaultMargin,
  ownerExclusiveLabel: '专属联结',
  ownerExclusiveTone: '温暖、亲近、稳定',
  ownerExclusiveAddressStyle: '优先使用已确认的专属称呼',
  ownerExclusiveProactiveLimit: 6,
})

/** AstrBot 阶段名 → 我们的 band id（普通用户正向上限用）。 */
export const NORMAL_STAGE_CAP_ALIASES = Object.freeze({
  known: 'known',
  familiar: 'familiar',
  close: 'close',
  important: 'important',
  unforgettable: 'unforgettable',
  intimate: 'important',
  deeply_bonded: 'unforgettable',
})

export function normalizeNormalStageCap(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  const mapped = NORMAL_STAGE_CAP_ALIASES[raw]
  if (mapped && bandById(mapped)) return mapped
  return RELATION_DISPLAY_DEFAULTS.normalStageCap
}

function relationDisplayText(value, limit, fallback) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return fallback
  return text.slice(0, limit)
}

function relationDisplayInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function relationDisplayWeight(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(WEIGHT_MIN, Math.min(WEIGHT_MAX, Math.round(n)))
}

/** ui-settings.json 的 relationDisplay 小节归一化（未知/非法 → 默认）。 */
export function normalizeRelationDisplaySettings(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return {
    normalStageCap: normalizeNormalStageCap(src.normalStageCap),
    initialWeight: relationDisplayWeight(src.initialWeight, RELATION_DISPLAY_DEFAULTS.initialWeight),
    hysteresisMargin: normalizeHysteresisMargin(src.hysteresisMargin),
    ownerExclusiveLabel: relationDisplayText(src.ownerExclusiveLabel, 20, RELATION_DISPLAY_DEFAULTS.ownerExclusiveLabel),
    ownerExclusiveTone: relationDisplayText(src.ownerExclusiveTone, 60, RELATION_DISPLAY_DEFAULTS.ownerExclusiveTone),
    ownerExclusiveAddressStyle: relationDisplayText(src.ownerExclusiveAddressStyle, 60, RELATION_DISPLAY_DEFAULTS.ownerExclusiveAddressStyle),
    ownerExclusiveProactiveLimit: relationDisplayInt(src.ownerExclusiveProactiveLimit, 0, 30, RELATION_DISPLAY_DEFAULTS.ownerExclusiveProactiveLimit),
  }
}

const RELATION_DISPLAY_ENV = Object.freeze({
  normalStageCap: 'LIFE_RELATION_NORMAL_STAGE_CAP',
  initialWeight: 'LIFE_RELATION_INITIAL_WEIGHT',
  hysteresisMargin: 'LIFE_RELATION_HYSTERESIS_MARGIN',
  ownerExclusiveLabel: 'LIFE_RELATION_OWNER_EXCLUSIVE_LABEL',
  ownerExclusiveTone: 'LIFE_RELATION_OWNER_EXCLUSIVE_TONE',
  ownerExclusiveAddressStyle: 'LIFE_RELATION_OWNER_EXCLUSIVE_ADDRESS_STYLE',
  ownerExclusiveProactiveLimit: 'LIFE_RELATION_OWNER_EXCLUSIVE_PROACTIVE_LIMIT',
})

/** 有效设置：env 覆盖 settings（空串/非法 → 沿用 settings/默认）。 */
export function resolveRelationDisplaySettings(section = null, env = process.env) {
  const base = normalizeRelationDisplaySettings(section)
  const e = env && typeof env === 'object' ? env : {}
  if (typeof e[RELATION_DISPLAY_ENV.normalStageCap] === 'string' && e[RELATION_DISPLAY_ENV.normalStageCap].trim() !== '') {
    base.normalStageCap = normalizeNormalStageCap(e[RELATION_DISPLAY_ENV.normalStageCap])
  }
  if (e[RELATION_DISPLAY_ENV.initialWeight] !== undefined && String(e[RELATION_DISPLAY_ENV.initialWeight]).trim() !== '') {
    base.initialWeight = relationDisplayWeight(e[RELATION_DISPLAY_ENV.initialWeight], base.initialWeight)
  }
  if (e[RELATION_DISPLAY_ENV.hysteresisMargin] !== undefined && String(e[RELATION_DISPLAY_ENV.hysteresisMargin]).trim() !== '') {
    base.hysteresisMargin = normalizeHysteresisMargin(e[RELATION_DISPLAY_ENV.hysteresisMargin], base.hysteresisMargin)
  }
  if (typeof e[RELATION_DISPLAY_ENV.ownerExclusiveLabel] === 'string' && e[RELATION_DISPLAY_ENV.ownerExclusiveLabel].trim() !== '') {
    base.ownerExclusiveLabel = relationDisplayText(e[RELATION_DISPLAY_ENV.ownerExclusiveLabel], 20, base.ownerExclusiveLabel)
  }
  if (typeof e[RELATION_DISPLAY_ENV.ownerExclusiveTone] === 'string' && e[RELATION_DISPLAY_ENV.ownerExclusiveTone].trim() !== '') {
    base.ownerExclusiveTone = relationDisplayText(e[RELATION_DISPLAY_ENV.ownerExclusiveTone], 60, base.ownerExclusiveTone)
  }
  if (typeof e[RELATION_DISPLAY_ENV.ownerExclusiveAddressStyle] === 'string' && e[RELATION_DISPLAY_ENV.ownerExclusiveAddressStyle].trim() !== '') {
    base.ownerExclusiveAddressStyle = relationDisplayText(e[RELATION_DISPLAY_ENV.ownerExclusiveAddressStyle], 60, base.ownerExclusiveAddressStyle)
  }
  if (e[RELATION_DISPLAY_ENV.ownerExclusiveProactiveLimit] !== undefined && String(e[RELATION_DISPLAY_ENV.ownerExclusiveProactiveLimit]).trim() !== '') {
    base.ownerExclusiveProactiveLimit = relationDisplayInt(e[RELATION_DISPLAY_ENV.ownerExclusiveProactiveLimit], 0, 30, base.ownerExclusiveProactiveLimit)
  }
  return base
}

/** owner 的「专属联结」展示档（只用于展示/额度；不是账本档位）。 */
export function ownerExclusiveBand(settings = {}) {
  const s = normalizeRelationDisplaySettings(settings)
  return {
    id: 'owner_exclusive', min: WEIGHT_MAX + 1, max: WEIGHT_MAX + 1,
    name: s.ownerExclusiveLabel, nameKey: '',
    tone: s.ownerExclusiveTone,
    address: [s.ownerExclusiveAddressStyle], addressStyle: s.ownerExclusiveAddressStyle,
    proactiveCareLimit: s.ownerExclusiveProactiveLimit,
    allowPlayfulJokes: true, allowFollowup: true, allowMemoryMention: true, allowDailyCare: true,
    // v2.69.1：owner 的 episode 保留倍率按「专属联结」给足——沿用「刻骨」的 2.4（用户：亲密度别还是老一套）。
    decayFactor: 2.4,
  }
}

/** 展示档位封顶：超出 normalStageCap 的档位 → 返回 cap 档（负数档不会超上限）。 */
export function capBandForDisplay(band, capId = RELATION_DISPLAY_DEFAULTS.normalStageCap) {
  const b = band && typeof band === 'object' ? band : bandForWeight(DEFAULT_WEIGHT)
  const cap = bandById(normalizeNormalStageCap(capId))
  if (!cap) return b
  const i = bandIndexById(b.id)
  const c = bandIndexById(cap.id)
  if (i < 0 || c < 0 || i <= c) return b
  return cap
}

/**
 * 按人物算「展示档位」（v2.68.0）：
 *   - owner → 专属联结（ownerExclusiveBand）；
 *   - 其他人 → 按 weight + bandKey 迟滞落档，再按 normalStageCap 封顶。
 * 只读展示；不改 people.weight / band_key。
 */
export function displayBandForPerson(person, { settings = {}, isOwner = null, hysteresisMargin } = {}) {
  const s = normalizeRelationDisplaySettings(settings)
  const owner = isOwner === null
    ? Boolean(person && (person.isOwner === true || person.is_owner === true || Number(person.is_owner) === 1))
    : Boolean(isOwner)
  if (owner) return ownerExclusiveBand(s)
  const w = person && typeof person === 'object' ? person.weight : null
  // v2.68.0：新卡/未算出 auto weight（NULL）按 initialWeight 展示（默认 10=认识档），不是 DEFAULT_WEIGHT=50。
  const weight = w === null || w === undefined ? s.initialWeight : w
  const prevKey = person && typeof person === 'object' ? String(person.bandKey ?? person.band_key ?? '') : ''
  const margin = hysteresisMargin === undefined ? s.hysteresisMargin : normalizeHysteresisMargin(hysteresisMargin)
  const base = prevKey ? bandForWeightWithHysteresis(weight, prevKey, margin) : bandForWeight(weight)
  return capBandForDisplay(base, s.normalStageCap)
}

/** 一位人物（people 行/视图）→ 档位（weight 为空按默认档）。 */
export function personBand(person) {
  const w = person && typeof person === 'object' ? person.weight : null
  return bandForWeight(w === null || w === undefined ? DEFAULT_WEIGHT : w)
}

/** 档位 → episode 衰减倍率（0.25–2.4）。 */
export function decayFactorForWeight(weight) {
  return bandForWeight(weight).decayFactor
}

/**
 * 主体级衰减倍率：取 owner（is_owner=1）的 weight 落档；没有 owner / 没有表 → 1（旧行为）。
 * 只读、best effort。
 * @param {object} db
 * @param {string} subjectId
 */
export function decayFactorForSubject(db, subjectId = 'default', { settings = null } = {}) {
  try {
    const row = db.prepare('SELECT weight, band_key, is_owner FROM people WHERE subject_id = ? AND is_owner = 1 LIMIT 1').get(subjectId)
    if (!row) return 1
    // v2.69.1：owner 走展示档位（专属联结 → decayFactor 2.4），不再按 weight 落旧档（刻骨 2.4 / 亲近 1.5…）。
    // v2.42.0 审计 P1-2: owner 的衰减倍率仍保底 1.2，不会被算到「路过」那一档（0.55）。
    const band = displayBandForPerson({ weight: row.weight, bandKey: row.band_key, isOwner: true }, { settings, isOwner: true })
    const factor = Number(band?.decayFactor) || decayFactorForWeight(row.weight === null || row.weight === undefined ? DEFAULT_WEIGHT : row.weight)
    return Math.max(1.2, factor)
  } catch { return 1 }
}

/** 阶段 tone 一句（≤60 字，给 <life-tone> 用）。 */
export function bandToneLine(band) {
  const b = band && typeof band === 'object' ? band : bandForWeight(DEFAULT_WEIGHT)
  return String(b.tone ?? '').slice(0, 60)
}
