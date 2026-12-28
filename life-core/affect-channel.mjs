/**
 * affect-channel.mjs — v2.6.0「情绪→决策窄通道」。
 *
 * 只开两条窄通道，且都只影响「排序 / 语气」：
 *   1) tone     — 有活的情绪标记时，给 capture 一行 <life-tone> 说法提醒（≤60 字，一次性）。
 *   2) priority — workspace 装配时，情绪强度 ≥ priorityIntensity 就把 sentiment 的
 *                 observation 条目提到最前（稳定重排，不增删条目、不改内容/证据）。
 *
 * 明确不做：不改事实（episodes/candidates）、不改召回分数/语义、不改记忆权重、不改身份。
 * 回滚：情绪标记由 processes 开关驱动（关掉 → 无 marker → 通道自然停）。
 */
import { affectIntensityAt, SENTIMENT_RULES, SENTIMENT_KINDS } from './process-sentiment.mjs'

export const AFFECT_CHANNEL_LIMITS = Object.freeze({
  minIntensity: 0.3,        // 与 fast-layer leader line 同一阈值
  priorityIntensity: 0.5,   // 只有明显还活着的情绪才重排 workspace
  maxAgeHours: SENTIMENT_RULES.injectMaxAgeHours,
  toneMaxChars: 60,
})

/** 情绪 → 语气提示（一句话；不是事实，也不是新指令）。 */
export const TONE_LINES = Object.freeze({
  warmth: '此刻我心里是暖的——说话可以更直接、更亲近一点。',
  frustration: '此刻我有点烦——先别急着辩解，放慢半拍。',
  worry: '此刻我有点担心——先问清楚，再给结论。',
  relief: '此刻我松了口气——语气可以轻一点。',
  uncertain: '此刻我有点拿不准——别把话说太满。',
})

/**
 * 最强且仍存活（衰减后 intensity ≥ minIntensity、年龄 ≤ maxAgeHours）的情绪标记。
 * @returns {{kind:string,intensity:number,markerId:string}|null}
 */
export function liveAffect({ store = null, db = null, subjectId = 'default', now = Date.now() } = {}) {
  let rows = []
  try {
    if (store && typeof store.listAffectMarkers === 'function') {
      rows = store.listAffectMarkers(subjectId, { activeOnly: true, now, limit: 200 }) ?? []
    } else if (db && typeof db.prepare === 'function') {
      rows = db.prepare("SELECT * FROM affect_markers WHERE subject_id = ? AND state = 'active' AND expires_at > ? ORDER BY created_at DESC LIMIT 200")
        .all(subjectId, now) ?? []
    }
  } catch { rows = [] }
  let best = null
  for (const row of rows) {
    if ((row.state ?? 'active') !== 'active') continue
    const live = affectIntensityAt(row, now)
    if (!Number.isFinite(live.ageHours) || live.ageHours < 0) continue
    if (live.ageHours > AFFECT_CHANNEL_LIMITS.maxAgeHours) continue
    if (live.intensity < AFFECT_CHANNEL_LIMITS.minIntensity) continue
    if (!best || live.intensity > best.intensity) best = { kind: String(row.kind ?? ''), intensity: live.intensity, markerId: String(row.id ?? '') }
  }
  return best
}

/** 本轮的语气提示；没有活情绪 → null。 */
export function affectToneLine({ store = null, db = null, subjectId = 'default', now = Date.now() } = {}) {
  const live = liveAffect({ store, db, subjectId, now })
  if (!live) return null
  const kind = SENTIMENT_KINDS.includes(live.kind) ? live.kind : 'uncertain'
  const text = (TONE_LINES[kind] ?? TONE_LINES.uncertain).slice(0, AFFECT_CHANNEL_LIMITS.toneMaxChars)
  return { text, kind, intensity: live.intensity, markerId: live.markerId }
}

/**
 * Workspace 排序：强情绪时把 sentiment 的 observation 条目稳定提到最前。
 * 纯重排——不增删条目、不改字段。
 * @returns {{items:Array, applied:boolean, intensity:number|null}}
 */
export function applyAffectPriority(items, live) {
  const list = Array.isArray(items) ? items : []
  const intensity = live && Number.isFinite(Number(live.intensity)) ? Number(live.intensity) : null
  if (intensity === null || intensity < AFFECT_CHANNEL_LIMITS.priorityIntensity) {
    return { items: list, applied: false, intensity }
  }
  const isAffectItem = (item) => Boolean(item) && item.process === 'sentiment' && item.kind === 'observation'
  const boosted = list.filter(isAffectItem)
  if (boosted.length === 0) return { items: list, applied: false, intensity }
  return { items: [...boosted, ...list.filter((item) => !isAffectItem(item))], applied: true, intensity }
}
