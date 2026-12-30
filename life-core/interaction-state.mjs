/**
 * interaction-state.mjs — v2.69.0「短期互动状态 + 边界罚分」。
 *
 * 参考 ssh 服务器 AstrBot 插件 astrbot_plugin_private_companion 的
 * domains/affect/interaction_dynamics.py（interaction_dynamics.v1）：
 *   - 短期互动状态和长期好感分（people.weight 档位）分开：
 *     load 0..100、极性 -1/0/1、半衰期（默认 60 分钟；正向 120 分钟），
 *     每过一个半衰期 load 折半；
 *     负极性 load≥70 → avoidant、≥12 → hurt、否则 relaxed；
 *     正极性 base band 在 {lively,warm,close,affectionate} 且 load≥8 时保留，
 *     否则 relaxed；recoveryBand steady / recovering / reinforced。
 *   - settle：hurt 事件 load = min(100, base + max(20, intensity) * max(0.25, 1-base/140))；
 *     被 hurt 后 apology/comfort/praise/intimacy/play 按因子 0.35/0.25/0.12/0.20/0.10
 *     降 load（至少降 6 或 intensity*factor）；load≤0.5 → 极性归 0；
 *     正向事件 load = min(100, base*0.75 + max(10, intensity*0.65))，单次最多变一个正向带。
 *   - 存储：people_interaction_states（schema v19），一行 = 一个人；
 *     同一行还存边界罚分状态（boundary_points / level / cold_until / last_at / apology_count）。
 *
 * 边界罚分（AstrBot relationship_boundary_* 的 0-100 刻度版）：
 *   light 2 / mid 4 / severe 6 / bottom_line 10；
 *   道歉恢复比例 light 0.5 / mid 0.33 / severe 0.25 / bottom_line 0.2，同一违规最多认 3 次道歉；
 *   冷却 180 分钟（冷却期内不再叠加罚分）；分数累计到 2 / 6 / 12 分别进入
 *   「回避 / 禁止亲昵 / 要求反思」表达阶段；上限 30 分。
 *   罚分由 people-weight 在算 weight 时直接扣除（不破坏 v2.68 的 band_key 迟滞账本）。
 *
 * 只读文案（interactionToneLine）给 <life-tone>；不改记忆、不参与召回。
 */
export const INTERACTION_DYNAMICS_VERSION = 'interaction_dynamics.v1'

export const INTERACTION = Object.freeze({
  version: INTERACTION_DYNAMICS_VERSION,
  halfLifeMin: 60,
  positiveHalfLifeMin: 120,
  maxLoad: 100,
  avoidantThreshold: 70,
  hurtThreshold: 12,
  positiveMinLoad: 8,
  hurtBaseAdd: 20,
  hurtBaseScale: 140,
  hurtMinFactor: 0.25,
  recoveryMin: 6,
  positiveBaseKeep: 0.75,
  positiveBaseAdd: 10,
  positiveIntensityFactor: 0.65,
  positiveBandStep: 1,
  expireLoad: 0.5,
  recoveryFactors: Object.freeze({ apology: 0.35, comfort: 0.25, praise: 0.12, intimacy: 0.20, play: 0.10 }),
  positiveSequence: Object.freeze(['relaxed', 'lively', 'warm', 'close', 'affectionate']),
  negativeBands: Object.freeze(['avoidant', 'hurt']),
  positiveBands: Object.freeze(['lively', 'warm', 'close', 'affectionate']),
  toneMaxChars: 60,
})

/** 关系事件种类 → 互动状态结算（null = 不结算）。 */
export const RELATIONSHIP_INTERACTION = Object.freeze({
  insult_real: Object.freeze({ kind: 'hurt', band: 'hurt', intensity: 60 }),
  apology: Object.freeze({ kind: 'apology', band: 'warm', intensity: 40 }),
  thanks: Object.freeze({ kind: 'praise', band: 'warm', intensity: 30 }),
  share_self: Object.freeze({ kind: 'intimacy', band: 'lively', intensity: 30 }),
  return_next_day: Object.freeze({ kind: 'play', band: 'lively', intensity: 25 }),
  insult_joke: null,
})

/** 边界罚分（0-100 刻度）。 */
export const BOUNDARY = Object.freeze({
  penalties: Object.freeze({ light: 2, mid: 4, severe: 6, bottom_line: 10 }),
  recoverRatios: Object.freeze({ light: 0.5, mid: 0.33, severe: 0.25, bottom_line: 0.2 }),
  coldMinutes: 180,
  // v2.69.0 复审（审计 P1-3）：罚分不再永久——每 180 分钟自然恢复 1 分（AstrBot violation_recovery_minutes_per_point）。
  recoverMinutesPerPoint: 180,
  apologyDuplicateLimit: 3,
  maxPoints: 30,
  stageAvoid: 2,
  stageForbid: 6,
  stageReflect: 12,
  severityOrder: Object.freeze(['light', 'mid', 'severe', 'bottom_line']),
  severityLabels: Object.freeze({ light: '轻', mid: '中', severe: '重', bottom_line: '底线' }),
})

const INTERACTION_TONE = Object.freeze({
  avoidant: '此刻有点回避，先收着点，别主动贴上去。',
  hurt: '此刻还有点受伤，语气放软些，别急着亲近。',
  relaxed: '',
  lively: '此刻心情轻快，可以活泼一点。',
  warm: '此刻心里暖暖的，可以亲近些。',
  close: '此刻关系很亲近，可以更放松些。',
  affectionate: '此刻特别想黏着对方，温柔一点。',
})

function finite(value, fallback = 0) {
  if (typeof value === 'boolean') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clampLoad(value) {
  return Math.max(0, Math.min(INTERACTION.maxLoad, finite(value)))
}

function clampHalfLife(value, fallback = INTERACTION.halfLifeMin) {
  const n = finite(value, fallback)
  if (n <= 0) return fallback
  return Math.max(1, Math.min(24 * 60, n))
}

function round4(value) {
  return Math.round(finite(value) * 10000) / 10000
}

function bandIndex(band) {
  return INTERACTION.positiveSequence.indexOf(String(band || 'relaxed'))
}

function severityRank(severity) {
  const i = BOUNDARY.severityOrder.indexOf(String(severity || ''))
  return i < 0 ? -1 : i
}

/** 空状态（没有行时按 relaxed 0 处理）。 */
export function emptyInteractionState({ subjectId = 'default', personId = '' } = {}) {
  return {
    subjectId: String(subjectId || 'default'),
    personId: String(personId || ''),
    band: 'relaxed',
    load: 0,
    peakIntensity: 0,
    polarity: 0,
    halfLifeMin: INTERACTION.halfLifeMin,
    decayStartedAt: 0,
    updatedAt: 0,
    boundaryPoints: 0,
    boundaryLevel: '',
    boundaryColdUntil: 0,
    boundaryLastAt: 0,
    boundaryApologyCount: 0,
  }
}

function rowToState(row) {
  if (!row) return null
  return {
    subjectId: row.subject_id ?? 'default',
    personId: row.person_id ?? '',
    band: row.band ?? 'relaxed',
    load: finite(row.load),
    peakIntensity: finite(row.peak_intensity),
    polarity: Math.max(-1, Math.min(1, Math.round(finite(row.polarity)))),
    halfLifeMin: clampHalfLife(row.half_life_min, INTERACTION.halfLifeMin),
    decayStartedAt: finite(row.decay_started_at),
    updatedAt: finite(row.updated_at),
    boundaryPoints: Math.max(0, finite(row.boundary_points)),
    boundaryLevel: typeof row.boundary_level === 'string' ? row.boundary_level : '',
    boundaryColdUntil: finite(row.boundary_cold_until),
    boundaryLastAt: finite(row.boundary_last_at),
    boundaryApologyCount: Math.max(0, Math.round(finite(row.boundary_apology_count))),
  }
}

/**
 * 衰减 + 带切换投影（纯函数）。
 * @param {object} state 行状态（camelCase）
 * @param {number} now 毫秒
 */
export function projectInteractionState(state, now = Date.now()) {
  const s = state && typeof state === 'object' ? state : {}
  const current = clampLoad(s.load)
  const peak = Math.max(current, clampLoad(s.peakIntensity === undefined ? current : s.peakIntensity))
  const started = Math.max(0, finite(s.decayStartedAt, finite(s.updatedAt, 0)))
  const t = Math.max(started, finite(now, started))
  const halfLifeMin = clampHalfLife(s.halfLifeMin, INTERACTION.halfLifeMin)
  const load = current * 0.5 ** (Math.max(0, t - started) / (halfLifeMin * 60000))
  const rawPolarity = Math.round(finite(s.polarity, 0))
  const polarity = rawPolarity > 0 ? 1 : rawPolarity < 0 ? -1 : 0
  const storedBand = typeof s.band === 'string' && s.band ? s.band : 'relaxed'
  let band = 'relaxed'
  if (polarity < 0) {
    band = load >= INTERACTION.avoidantThreshold ? 'avoidant' : load >= INTERACTION.hurtThreshold ? 'hurt' : 'relaxed'
  } else if (polarity > 0 && INTERACTION.positiveSequence.includes(storedBand) && load >= INTERACTION.positiveMinLoad) {
    band = storedBand
  }
  let recoveryBand = 'steady'
  if (load > INTERACTION.expireLoad && load < peak * 0.9) recoveryBand = 'recovering'
  else if (peak > 0 && load >= peak * 0.98) recoveryBand = 'reinforced'
  const remaining = load > 1 ? halfLifeMin * 60000 * Math.log2(load) : 0
  // v2.69.0 复审：边界罚分按「每 recoverMinutesPerPoint 分钟恢复 1 分」自然衰减（从上次违规/恢复起算）。
  const rawBoundary = Math.max(0, finite(s.boundaryPoints))
  const boundaryLast = finite(s.boundaryLastAt)
  const boundaryPoints = rawBoundary <= 0 || boundaryLast <= 0
    ? rawBoundary
    : Math.max(0, rawBoundary - Math.floor(Math.max(0, t - boundaryLast) / (BOUNDARY.recoverMinutesPerPoint * 60000)))
  const boundaryDecayed = rawBoundary > boundaryPoints
  return {
    version: INTERACTION_DYNAMICS_VERSION,
    band,
    baseBand: storedBand,
    load: round4(load),
    peakIntensity: round4(peak),
    polarity,
    halfLifeMin,
    decayStartedAt: started,
    recoveryBand,
    expiresAt: remaining > 0 ? t + remaining : 0,
    updatedAt: finite(s.updatedAt),
    // 边界罚分：自然恢复（见上）+ 道歉恢复；点数归零后等级也清掉。
    boundaryPoints,
    boundaryLevel: boundaryPoints > 0 && typeof s.boundaryLevel === 'string' ? s.boundaryLevel : '',
    boundaryStage: boundaryStage(boundaryPoints),
    boundaryColdUntil: finite(s.boundaryColdUntil),
    // 衰减过的投影把起点移到 now：这样再落库（settle/upsert）不会重复扣。
    boundaryLastAt: boundaryDecayed ? t : finite(s.boundaryLastAt),
    boundaryApologyCount: Math.max(0, Math.round(finite(s.boundaryApologyCount))),
  }
}

/**
 * 结算一次互动事件（纯函数）。
 * @param {object} existing 现有状态（缺省 = 空状态）
 * @param {{requestedBand?:string,eventKind?:string,intensity?:number,now?:number}} options
 */
export function settleInteractionState(existing, { requestedBand = 'relaxed', eventKind = 'neutral', intensity = 0, now = Date.now() } = {}) {
  const base = existing && typeof existing === 'object' ? existing : {}
  const prior = projectInteractionState(base, now)
  const cur = finite(now, Date.now())
  const kind = String(eventKind || 'neutral').trim().toLowerCase()
  const reqBand = String(requestedBand || 'relaxed')
  const priorLoad = finite(prior.load)
  const priorPol = prior.polarity
  const evInt = Math.max(0, Math.min(INTERACTION.maxLoad, finite(intensity)))
  let load = priorLoad
  let polarity = priorPol
  let baseBand = prior.baseBand || 'relaxed'
  let halfLifeMin = prior.halfLifeMin
  let changed = false

  if (kind === 'hurt' && INTERACTION.negativeBands.includes(reqBand)) {
    const start = priorPol < 0 ? priorLoad : 0
    load = Math.min(INTERACTION.maxLoad, start + Math.max(INTERACTION.hurtBaseAdd, evInt) * Math.max(INTERACTION.hurtMinFactor, 1 - start / INTERACTION.hurtBaseScale))
    polarity = -1
    baseBand = reqBand
    halfLifeMin = INTERACTION.halfLifeMin
    changed = true
  } else if (priorPol < 0 && Object.prototype.hasOwnProperty.call(INTERACTION.recoveryFactors, kind)) {
    const factor = INTERACTION.recoveryFactors[kind]
    load = Math.max(0, priorLoad - Math.max(INTERACTION.recoveryMin, evInt * factor))
    polarity = load > INTERACTION.expireLoad ? -1 : 0
    baseBand = prior.baseBand || 'hurt'
    halfLifeMin = prior.halfLifeMin
    changed = true
  } else if (INTERACTION.positiveBands.includes(reqBand)) {
    const start = priorPol > 0 ? priorLoad : 0
    load = Math.min(INTERACTION.maxLoad, start * INTERACTION.positiveBaseKeep + Math.max(INTERACTION.positiveBaseAdd, evInt * INTERACTION.positiveIntensityFactor))
    polarity = 1
    const priorBand = priorPol > 0 && bandIndex(prior.baseBand) >= 0 ? prior.baseBand : 'relaxed'
    const priorIndex = bandIndex(priorBand)
    const requestedIndex = Math.max(0, bandIndex(reqBand))
    const nextIndex = Math.max(priorIndex - INTERACTION.positiveBandStep, Math.min(priorIndex + INTERACTION.positiveBandStep, requestedIndex))
    baseBand = INTERACTION.positiveSequence[nextIndex]
    halfLifeMin = INTERACTION.positiveHalfLifeMin
    changed = true
  } else {
    // 中性事件（或无法归属的请求带）→ 原样返回（但先把衰减后的值固化到 now）
    return { ...prior, updatedAt: prior.updatedAt }
  }

  if (!changed) return { ...prior, updatedAt: prior.updatedAt }
  const peak = polarity === priorPol ? Math.max(load, finite(prior.peakIntensity)) : load
  const raw = {
    band: baseBand,
    load,
    peakIntensity: peak,
    polarity,
    halfLifeMin,
    decayStartedAt: cur,
    updatedAt: cur,
    boundaryPoints: prior.boundaryPoints,
    boundaryLevel: prior.boundaryLevel,
    boundaryColdUntil: prior.boundaryColdUntil,
    boundaryLastAt: prior.boundaryLastAt,
    boundaryApologyCount: prior.boundaryApologyCount,
  }
  return projectInteractionState(raw, cur)
}

/** 互动状态一句（≤60 字）→ 给 <life-tone>；relaxed 无句。 */
export function interactionToneLine(projection) {
  const band = projection && projection.band ? String(projection.band) : 'relaxed'
  return String(INTERACTION_TONE[band] ?? '').slice(0, INTERACTION.toneMaxChars)
}

/** 边界阶段：'' / avoid / forbid / reflect（按当前未恢复的罚分）。 */
export function boundaryStage(points) {
  const p = Math.max(0, finite(points))
  if (p >= BOUNDARY.stageReflect) return 'reflect'
  if (p >= BOUNDARY.stageForbid) return 'forbid'
  if (p >= BOUNDARY.stageAvoid) return 'avoid'
  return ''
}

/** 边界阶段的一句语气提示（≤60 字）；没有阶段 → ''。 */
export function boundaryToneLine(pointsOrState) {
  const points = pointsOrState && typeof pointsOrState === 'object' ? pointsOrState.boundaryPoints : pointsOrState
  const stage = boundaryStage(points)
  if (stage === 'reflect') return '你刚让对方不舒服了，先别急着亲近，想想怎么道歉。'
  if (stage === 'forbid') return '现在别用亲昵称呼和玩笑，先收着点。'
  if (stage === 'avoid') return '先收着点，别太主动亲近。'
  return ''
}

/* -------------------------------------------------------------------------- */
/* DB 辅助（缺表/缺列时全部 best effort 返回 null / 空）                          */
/* -------------------------------------------------------------------------- */

function dbOf(handle) {
  return handle && handle.db && typeof handle.db.prepare === 'function' ? handle.db : handle
}

export function interactionTableReady(db) {
  try {
    return Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'people_interaction_states'").get())
  } catch { return false }
}

/** 读一行（未投影）。没有 → null。 */
export function getInteractionState(handle, { subjectId = 'default', personId = '' } = {}) {
  const db = dbOf(handle)
  if (!db || typeof db.prepare !== 'function' || !personId) return null
  try {
    const row = db.prepare('SELECT * FROM people_interaction_states WHERE subject_id = ? AND person_id = ?').get(String(subjectId || 'default'), String(personId))
    return rowToState(row)
  } catch { return null }
}

/** 写一行（upsert）。缺表/参数不合法 → false。 */
export function upsertInteractionState(handle, state) {
  const db = dbOf(handle)
  if (!db || typeof db.prepare !== 'function' || !state || !state.personId) return false
  const now = finite(state.updatedAt, Date.now())
  try {
    db.prepare(`INSERT INTO people_interaction_states
      (subject_id, person_id, band, load, peak_intensity, polarity, half_life_min, decay_started_at, updated_at,
       boundary_points, boundary_level, boundary_cold_until, boundary_last_at, boundary_apology_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(subject_id, person_id) DO UPDATE SET
        band = excluded.band, load = excluded.load, peak_intensity = excluded.peak_intensity,
        polarity = excluded.polarity, half_life_min = excluded.half_life_min,
        decay_started_at = excluded.decay_started_at, updated_at = excluded.updated_at,
        boundary_points = excluded.boundary_points, boundary_level = excluded.boundary_level,
        boundary_cold_until = excluded.boundary_cold_until, boundary_last_at = excluded.boundary_last_at,
        boundary_apology_count = excluded.boundary_apology_count`)
      .run(
        String(state.subjectId || 'default'), String(state.personId), String(state.band || 'relaxed'),
        clampLoad(state.load), clampLoad(state.peakIntensity), Math.max(-1, Math.min(1, Math.round(finite(state.polarity)))),
        clampHalfLife(state.halfLifeMin, INTERACTION.halfLifeMin), finite(state.decayStartedAt), now,
        Math.max(0, finite(state.boundaryPoints)), String(state.boundaryLevel || ''),
        finite(state.boundaryColdUntil), finite(state.boundaryLastAt), Math.max(0, Math.round(finite(state.boundaryApologyCount))),
      )
    return true
  } catch { return false }
}

/**
 * 关系事件 → 互动状态结算 + 道歉对边界罚分的恢复。
 * @returns {object|null} 结算后的投影状态（缺表 → null）
 */
export function recordRelationshipInteraction(handle, { subjectId = 'default', personId = '', relationshipKind = '', intensity = undefined, now = Date.now() } = {}) {
  const db = dbOf(handle)
  if (!db || !personId) return null
  const mapping = Object.prototype.hasOwnProperty.call(RELATIONSHIP_INTERACTION, relationshipKind)
    ? RELATIONSHIP_INTERACTION[relationshipKind]
    : null
  if (!mapping) return null
  const existing = getInteractionState(db, { subjectId, personId })
  const prev = existing || emptyInteractionState({ subjectId, personId })
  const evIntensity = intensity === undefined || intensity === null ? mapping.intensity : finite(intensity, mapping.intensity)
  const settled = settleInteractionState(prev, {
    requestedBand: mapping.band, eventKind: mapping.kind, intensity: evIntensity, now,
  })
  let next = settled
  // apology：同时尝试恢复边界罚分（每个违规最多认 BOUNDARY.apologyDuplicateLimit 次）
  if (relationshipKind === 'apology' && settled.boundaryPoints > 0 && prev.boundaryApologyCount < BOUNDARY.apologyDuplicateLimit) {
    const level = settled.boundaryLevel || 'mid'
    const ratio = BOUNDARY.recoverRatios[level] ?? BOUNDARY.recoverRatios.mid
    const original = BOUNDARY.penalties[level] ?? BOUNDARY.penalties.mid
    const points = Math.max(0, settled.boundaryPoints - original * ratio)
    next = {
      ...settled,
      boundaryPoints: points,
      boundaryLevel: points <= 0 ? '' : settled.boundaryLevel,
      boundaryApologyCount: prev.boundaryApologyCount + 1,
      boundaryColdUntil: settled.boundaryColdUntil,
      // 恢复也要重置衰减起点，否则下次读取会从老起点再扣一次。
      boundaryLastAt: finite(now, Date.now()),
      updatedAt: finite(now, Date.now()),
    }
  }
  const ok = upsertInteractionState(db, {
    subjectId, personId, ...next,
    decayStartedAt: next.decayStartedAt ?? finite(now, Date.now()), updatedAt: finite(now, Date.now()),
  })
  return ok ? { ...next, subjectId, personId } : null
}

/**
 * 应用一次边界罚分（冷却期内不重复叠加；返回 applied / skipped）。
 */
export function applyBoundaryPenalty(handle, { subjectId = 'default', personId = '', severity = 'mid', evidenceRef = '', now = Date.now() } = {}) {
  const db = dbOf(handle)
  if (!db || !personId) return { ok: false, applied: false, code: 'no_person' }
  if (severityRank(severity) < 0) return { ok: false, applied: false, code: 'bad_severity' }
  const existing = getInteractionState(db, { subjectId, personId })
  const prev = existing || emptyInteractionState({ subjectId, personId })
  const nowMs = finite(now, Date.now())
  const projected = projectInteractionState(prev, nowMs)
  if (prev.boundaryColdUntil > nowMs) {
    return { ok: true, applied: false, code: 'cold', state: projected }
  }
  const penalty = BOUNDARY.penalties[severity]
  const points = Math.min(BOUNDARY.maxPoints, projected.boundaryPoints + penalty)
  const level = severityRank(severity) >= severityRank(projected.boundaryLevel) ? severity : (projected.boundaryLevel || severity)
  const next = {
    ...prev,
    boundaryPoints: points,
    boundaryLevel: level,
    boundaryColdUntil: nowMs + BOUNDARY.coldMinutes * 60000,
    boundaryLastAt: nowMs,
    boundaryApologyCount: 0,
    updatedAt: nowMs,
  }
  const ok = upsertInteractionState(db, next)
  if (!ok) return { ok: false, applied: false, code: 'write_failed' }
  return { ok: true, applied: true, penalty, severity, state: projectInteractionState(next, nowMs), evidenceRef: String(evidenceRef ?? '').slice(0, 160) }
}

/** 读所有互动状态（投影后）→ { [personId]: projection }。缺表 → {}。 */
export function listInteractionStates(handle, { subjectId = 'default', now = Date.now() } = {}) {
  const db = dbOf(handle)
  if (!db || typeof db.prepare !== 'function') return {}
  let rows = []
  try { rows = db.prepare('SELECT * FROM people_interaction_states WHERE subject_id = ?').all(String(subjectId || 'default')) } catch { return {} }
  const out = {}
  for (const row of rows) {
    const state = rowToState(row)
    if (!state || !state.personId) continue
    out[state.personId] = projectInteractionState(state, now)
  }
  return out
}

/** 某人的互动状态（投影后）；没有行 → null（不做默认补行）。 */
export function interactionStateForPerson(handle, { subjectId = 'default', personId = '', now = Date.now() } = {}) {
  const state = getInteractionState(handle, { subjectId, personId })
  if (!state) return null
  const proj = projectInteractionState(state, now)
  return { ...proj, boundaryStage: boundaryStage(proj.boundaryPoints) }
}

/**
 * 给 <life-tone> 用的一句：优先边界阶段提示，否则互动带提示；都没有 → ''。
 */
export function interactionToneLineForPerson(handle, { subjectId = 'default', personId = '', now = Date.now() } = {}) {
  const state = getInteractionState(handle, { subjectId, personId })
  if (!state) return ''
  const proj = projectInteractionState(state, now)
  const boundary = boundaryToneLine(proj.boundaryPoints)
  if (boundary) return boundary.slice(0, INTERACTION.toneMaxChars)
  return interactionToneLine(proj)
}

/** 纯统计：给测试/排查用 — 目前罚分 + 阶段 + 冷却到何时。 */
export function boundarySummary(state) {
  const p = state && typeof state === 'object' ? state : {}
  const points = Math.max(0, finite(p.boundaryPoints))
  return {
    points,
    level: typeof p.boundaryLevel === 'string' ? p.boundaryLevel : '',
    stage: boundaryStage(points),
    coldUntil: finite(p.boundaryColdUntil),
    lastAt: finite(p.boundaryLastAt),
    apologyCount: Math.max(0, Math.round(finite(p.boundaryApologyCount))),
  }
}
