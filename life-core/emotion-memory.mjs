/**
 * emotion-memory.mjs — v2.41.0「D5 情绪 → 记忆权重（弱耦合，默认关）」。
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D5（persona_mind 公式
 * 0.55 + 0.45×情绪强度，只到这个程度；不动事实/身份；开关默认关、可逆）：
 * v2.44.0 审计 P1-5 更正方向——v2.41 把 0.55–1.0 的因子直接乘在保留期上，
 * 「有情绪的 episode 反而更早归档」；改为放大保留期：1 + 0.45×强度（1.0–1.45）。
 *   - 只对「被情绪标记触发的 episode」（affect_markers.evidence_refs 里有
 *     episode:<id>）乘 1 + 0.45×强度，再乘进 episode 的保留期（衰减）。
 *   - 没有情绪标记的 episode → 系数 1（不变）。
 *   - 开关：env `LIFE_EMOTION_MEMORY_BOOST`（1/true/on）优先；否则 settings
 *     `emotionMemoryBoost`（布尔）；都没有 → 关。
 *
 * 只在 episode-decay（保留期）生效，不改内容、不改事实、不改身份。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const EMOTION_MEMORY = Object.freeze({
  base: 1,
  span: 0.45,
  envKey: 'LIFE_EMOTION_MEMORY_BOOST',
  settingKey: 'emotionMemoryBoost',
})

const TRUE_VALUES = new Set(['1', 'true', 'on', 'yes', 'y'])

/** 任意输入 → 布尔（默认 false）。 */
export function normalizeEmotionMemoryBoost(value) {
  if (value === true || value === 1) return true
  if (typeof value === 'string') return TRUE_VALUES.has(value.trim().toLowerCase())
  return false
}

/** env 优先，其次 settings（null/undefined → 关）。 */
export function resolveEmotionMemoryBoost(settings = null, env = process.env) {
  const raw = env?.[EMOTION_MEMORY.envKey]
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') return normalizeEmotionMemoryBoost(raw)
  if (settings && typeof settings === 'object') {
    return normalizeEmotionMemoryBoost(settings[EMOTION_MEMORY.settingKey] ?? settings.emotionMemoryBoost ?? false)
  }
  return false
}

/**
 * 这个 episode 被情绪标记触发过吗？→ 最大强度（0..1）或 null（没有）。
 * 只读、best effort；缺表 → null。
 */
export function episodeEmotionIntensity(db, episodeId, { subjectId = null } = {}) {
  if (!db || typeof db.prepare !== 'function' || !episodeId) return null
  let rows = []
  try {
    rows = subjectId
      ? db.prepare('SELECT evidence_refs_json, intensity FROM affect_markers WHERE subject_id = ?').all(subjectId)
      : db.prepare('SELECT evidence_refs_json, intensity FROM affect_markers').all()
  } catch { return null }
  const needle = `episode:${episodeId}`
  let max = null
  for (const row of Array.isArray(rows) ? rows : []) {
    let refs = []
    try { refs = JSON.parse(row.evidence_refs_json ?? '[]') } catch { refs = [] }
    if (!Array.isArray(refs) || !refs.includes(needle)) continue
    const iv = Number(row.intensity)
    if (Number.isFinite(iv) && (max === null || iv > max)) max = iv
  }
  return max
}

/**
 * v2.44.0 审计 P2-4：一次扫 subject 的 affect_markers → Map<episodeId, maxIntensity>，
 * 避免 planEpisodeDecay 对每个 episode 都全表扫一次（O(episodes×markers)）。
 */
export function episodeEmotionIntensityMap(db, { subjectId = 'default' } = {}) {
  const out = new Map()
  if (!db || typeof db.prepare !== 'function') return out
  let rows = []
  try { rows = db.prepare('SELECT evidence_refs_json, intensity FROM affect_markers WHERE subject_id = ?').all(subjectId) } catch { return out }
  for (const row of Array.isArray(rows) ? rows : []) {
    let refs = []
    try { refs = JSON.parse(row.evidence_refs_json ?? '[]') } catch { refs = [] }
    if (!Array.isArray(refs)) continue
    const iv = Number(row.intensity)
    if (!Number.isFinite(iv)) continue
    for (const ref of refs) {
      if (typeof ref !== 'string' || !ref.startsWith('episode:')) continue
      const id = ref.slice('episode:'.length)
      if (!id) continue
      const cur = out.get(id)
      if (cur === undefined || iv > cur) out.set(id, iv)
    }
  }
  return out
}

/** v2.44.0：1 + 0.45×强度（放大保留期，1.0–1.45）；没有强度（null）→ 1（不变）。 */
export function emotionMemoryFactor(intensity) {
  if (intensity === null || intensity === undefined) return 1
  const n = Number(intensity)
  if (!Number.isFinite(n)) return 1
  const c = Math.max(0, Math.min(1, n))
  return Math.round((EMOTION_MEMORY.base + EMOTION_MEMORY.span * c) * 1000) / 1000
}

export const EMOTION_MEMORY_SETTINGS_ENV = 'LIFE_UI_SETTINGS'

/**
 * v2.43.0：CLI 读 ui-settings.json（默认 `<db 同目录>/ui-settings.json`，或
 * env LIFE_UI_SETTINGS）。读不到 / 坏 JSON → null（不抛；调用方按「关」处理）。
 * 只读这一个布尔开关，不把整份 settings 交给调用方。
 */
export function readEmotionMemorySettings(dbPath, { env = process.env } = {}) {
  const override = env?.[EMOTION_MEMORY_SETTINGS_ENV]
  const file = override && String(override).trim() !== ''
    ? String(override)
    : (dbPath ? join(dirname(String(dbPath)), 'ui-settings.json') : null)
  if (!file || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return typeof parsed.emotionMemoryBoost === 'boolean' ? { emotionMemoryBoost: parsed.emotionMemoryBoost } : null
  } catch { return null }
}
