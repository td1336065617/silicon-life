/**
 * mood.mjs — v2.40.0「D3 心情分层 core / scene + 具名情绪 ≤3 + 回基线」。
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D3（hindsight 的 mental models、
 * persona_mind 的 core/scene 两段 + 回基线，只借设计不抄代码）：
 *   core  跨会话：半衰 120 分钟（"今天大概有点…"的余温）
 *   scene 会话内：半衰 30 分钟（"这会儿有点…"）
 *   effective = 0(基线) + 0.35×core + 0.65×scene
 *   多情绪递减合成：total = total + (1 - total) × score × 0.9；同时具名 ≤3 条
 *
 * 来源：沿用 process-sentiment 的 SENTIMENT 词表（sentimentHandler.apply 写
 * affect_markers 时顺手写 core + scene 两行）；轻模型自评是可选项、默认关。
 * 注入：<life-tone> 改读 effectiveMood（≤60 字，不回写记忆）。
 *
 * 旧 affect_markers / affect-channel 不动（兼容）；mood_states 缺表时全部降级成 null。
 */
import { randomUUID } from 'node:crypto'

// 与 affect-channel.TONE_LINES 同一套话术（不 import 它，避免 process-sentiment → mood → affect-channel → process-sentiment 的循环）。
const MOOD_TONE_LINES = Object.freeze({
  warmth: '此刻我心里是暖的——说话可以更直接、更亲近一点。',
  frustration: '此刻我有点烦——先别急着辩解，放慢半拍。',
  worry: '此刻我有点担心——先问清楚，再给结论。',
  relief: '此刻我松了口气——语气可以轻一点。',
  uncertain: '此刻我有点拿不准——别把话说太满。',
})

export const MOOD = Object.freeze({
  coreHalfLifeMin: 120,
  sceneHalfLifeMin: 30,
  coreWeight: 0.35,
  sceneWeight: 0.65,
  composeGain: 0.9,
  // 两个阈值（v2.44.0 审计 P2-3 对齐口径）：
  //   namedMinIntensity 0.15 → effectiveMood 的具名情绪列表（≤3 条）收录门槛
  //   minIntensity 0.3       → moodToneLine（<life-tone> 输出）门槛
  namedMinIntensity: 0.15,
  minIntensity: 0.3,
  maxKinds: 3,
  toneMaxChars: 60,
  coreTtlHours: 24,
  sceneTtlHours: 8,
  dayMs: 86_400_000,
})

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

export function halfLifeMinFor(layer) {
  return layer === 'core' ? MOOD.coreHalfLifeMin : MOOD.sceneHalfLifeMin
}

/** 一条 mood_states 行按半衰期衰减后的强度（0..1）。 */
export function decayedMoodIntensity(row, now = Date.now()) {
  if (!row) return 0
  const base = clamp01(row.intensity)
  const created = Number(row.created_at) || 0
  const ageMin = Math.max(0, (Number(now) - created) / 60_000)
  const hl = Number(row.half_life_min) > 0 ? Number(row.half_life_min) : halfLifeMinFor(row.layer)
  return base * (0.5 ** (ageMin / hl))
}

/**
 * 写一行 mood_states（core 或 scene）。返回 id 或 null（缺表/参数不合法）。
 */
export function recordMoodState(db, {
  subjectId = 'default', layer, kind, intensity, sessionId = null, evidenceRefs = [], now = Date.now(),
} = {}) {
  if (!db || (layer !== 'core' && layer !== 'scene')) return null
  // v2.42.0 审计 P2-3: scene 必须有 session_id；缺了就不写（不能变成跨会话可见的心情）。
  if (layer === 'scene' && !sessionId) return null
  const type = String(kind ?? '').trim()
  if (!type) return null
  const iv = clamp01(intensity)
  if (iv <= 0) return null
  const hl = halfLifeMinFor(layer)
  const ttlHours = layer === 'core' ? MOOD.coreTtlHours : MOOD.sceneTtlHours
  const id = `mood:${randomUUID()}`
  try {
    db.prepare(`INSERT INTO mood_states (id, subject_id, layer, kind, intensity, half_life_min,
        session_id, evidence_refs_json, created_at, updated_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, String(subjectId || 'default'), layer, type, Math.round(iv * 1000) / 1000, hl,
        layer === 'scene' ? (sessionId ?? null) : null, JSON.stringify(Array.isArray(evidenceRefs) ? evidenceRefs : []),
        Number(now), Number(now), Number(now) + ttlHours * 3_600_000)
    return id
  } catch { return null }
}

/**
 * 情绪标记（kind + intensity）→ core + scene 两行 mood_states。
 * @returns {{core:string|null, scene:string|null}}
 */
export function recordMoodFromAffect(store, { subjectId = 'default', kind, intensity, sessionId = null, evidenceRefs = [], now = Date.now() } = {}) {
  const db = store?.db ?? store
  return {
    core: recordMoodState(db, { subjectId, layer: 'core', kind, intensity, sessionId, evidenceRefs, now }),
    scene: recordMoodState(db, { subjectId, layer: 'scene', kind, intensity, sessionId, evidenceRefs, now }),
  }
}

/**
 * 当前有效心情：effective = 0 + 0.35×core + 0.65×scene，多情绪递减合成、具名 ≤3。
 * @returns {{intensity:number, kind:string|null, kinds:Array<{kind:string,intensity:number}>, layers:{core:number, scene:number}}}
 */
export function effectiveMood(db, { subjectId = 'default', sessionId = null, now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  let rows = []
  try {
    if (!db || typeof db.prepare !== 'function') return { intensity: 0, kind: null, kinds: [], layers: { core: 0, scene: 0 } }
    rows = sessionId
      ? db.prepare(`SELECT * FROM mood_states WHERE subject_id = ? AND (expires_at IS NULL OR expires_at > ?)
          AND (layer = 'core' OR session_id = ?)`).all(subjectId, nowMs, sessionId)
      : db.prepare("SELECT * FROM mood_states WHERE subject_id = ? AND (expires_at IS NULL OR expires_at > ?) AND layer = 'core'")
        .all(subjectId, nowMs)
  } catch { rows = [] }
  const core = new Map()
  const scene = new Map()
  let coreMax = 0
  let sceneMax = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.layer === 'scene' && (!sessionId || row.session_id !== sessionId)) continue
    const live = decayedMoodIntensity(row, nowMs)
    if (live < 0.05) continue
    const kind = String(row.kind ?? '')
    if (!kind) continue
    if (row.layer === 'core') { core.set(kind, Math.max(core.get(kind) ?? 0, live)); coreMax = Math.max(coreMax, live) }
    else { scene.set(kind, Math.max(scene.get(kind) ?? 0, live)); sceneMax = Math.max(sceneMax, live) }
  }
  const kinds = new Set([...core.keys(), ...scene.keys()])
  const scored = [...kinds].map((kind) => ({
    kind,
    intensity: clamp01(MOOD.coreWeight * (core.get(kind) ?? 0) + MOOD.sceneWeight * (scene.get(kind) ?? 0)),
  })).filter((item) => item.intensity >= MOOD.namedMinIntensity)
  scored.sort((a, b) => b.intensity - a.intensity || a.kind.localeCompare(b.kind))
  const top = scored.slice(0, MOOD.maxKinds)
  let total = 0
  for (const item of top) total = total + (1 - total) * item.intensity * MOOD.composeGain
  total = Math.round(total * 1000) / 1000
  return {
    intensity: total,
    kind: top[0]?.kind ?? null,
    kinds: top.map((item) => ({ kind: item.kind, intensity: Math.round(item.intensity * 1000) / 1000 })),
    layers: { core: Math.round(coreMax * 1000) / 1000, scene: Math.round(sceneMax * 1000) / 1000 },
  }
}

/**
 * <life-tone> 用的语气提示：优先读 effectiveMood（v2.40.0），没有活心情 → null。
 * @returns {{text:string, kind:string, intensity:number, source:'mood'}|null}
 */
export function moodToneLine({ store = null, db = null, subjectId = 'default', sessionId = null, now = Date.now() } = {}) {
  const handle = db ?? store?.db ?? null
  const eff = effectiveMood(handle, { subjectId, sessionId, now })
  if (!eff.kind || eff.intensity < MOOD.minIntensity) return null
  const base = MOOD_TONE_LINES[eff.kind] ?? MOOD_TONE_LINES.uncertain
  return {
    text: String(base).slice(0, MOOD.toneMaxChars),
    kind: eff.kind,
    intensity: eff.intensity,
    source: 'mood',
  }
}

/**
 * v2.42.0 审计 P2-4: 清掉过期的 mood_states 行（expires_at <= now）。
 * 只删过期行；不删审计、不改历史记录。返回 { pruned }。
 */
export function pruneExpiredMoodStates(db, { subjectId = 'default', now = Date.now() } = {}) {
  if (!db || typeof db.prepare !== 'function') return { pruned: 0 }
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  try {
    const result = db.prepare('DELETE FROM mood_states WHERE subject_id = ? AND expires_at IS NOT NULL AND expires_at <= ?')
      .run(subjectId, at)
    return { pruned: Number(result.changes) || 0 }
  } catch { return { pruned: 0 } }
}

/**
 * v2.49.0: 「此刻的她」状态面板用的只读心情视图（GET /api/mood）。
 * - effective 走 effectiveMood（没有 sessionId 时只算跨会话的 core 层；
 *   scene 层是会话内的，不混进全局的 effective）。
 * - core / scene 只是最近的非过期行（≤12 条/层），字段白名单：
 *   不含 evidence_refs_json、不含任何原文。
 */
export function moodPanelView(db, { subjectId = 'default', now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const effective = effectiveMood(db, { subjectId, now: nowMs })
  const core = []
  const scene = []
  try {
    if (db && typeof db.prepare === 'function') {
      // v2.52.0 审计 P2-6/P2-7：每层各自 LIMIT，避免单条跨层 LIMIT 80 被一层吃满、饿死另一层。
      const layerQuery = `SELECT id, layer, kind, intensity, half_life_min, session_id, created_at, expires_at
        FROM mood_states WHERE subject_id = ? AND layer = ? AND (expires_at IS NULL OR expires_at > ?)
        ORDER BY created_at DESC LIMIT ?`
      const rows = [
        ...db.prepare(layerQuery).all(subjectId, 'core', nowMs, 60),
        ...db.prepare(layerQuery).all(subjectId, 'scene', nowMs, 60),
      ]
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || !row.kind) continue
        const live = Math.round(decayedMoodIntensity(row, nowMs) * 1000) / 1000
        if (live < 0.05) continue
        const item = {
          id: String(row.id ?? ''),
          layer: row.layer === 'scene' ? 'scene' : 'core',
          kind: String(row.kind),
          intensity: Math.round(clamp01(row.intensity) * 1000) / 1000,
          live,
          halfLifeMin: Number(row.half_life_min) || halfLifeMinFor(row.layer),
          createdAt: Number(row.created_at) || null,
          expiresAt: Number(row.expires_at) || null,
        }
        if (item.layer === 'core' && core.length < 12) core.push(item)
        else if (item.layer === 'scene' && scene.length < 12) scene.push(item)
      }
    }
  } catch { /* mood_states missing: empty lists, never invent rows */ }
  let updatedAt = null
  for (const item of core.concat(scene)) {
    if (item.createdAt && (updatedAt === null || item.createdAt > updatedAt)) updatedAt = item.createdAt
  }
  return {
    effective,
    core,
    scene,
    counts: { core: core.length, scene: scene.length },
    updatedAt,
    thresholds: { named: MOOD.namedMinIntensity, tone: MOOD.minIntensity },
  }
}
