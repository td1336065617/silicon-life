/**
 * recall-scene.mjs — v2.53.0.
 *
 * 给 `<life-recall>` 的每条召回条目加一行很短的「何时 · 在哪 · 在做什么」抬头。
 * 人回忆时会分清「这事是什么时候、在做什么的时候发生的」；没有抬头的
 * 旧记忆里相似的标记（版本号、项目名、名字）容易跨场景混在一起。
 *
 * 只产文字标签（时间到天 + 时段，场景到名字），不碰正文，不落库。
 * 配置：ui-settings `recallScene`（false 关；默认开），env `LIFE_RECALL_SCENE`
 * 优先（0/false/off 关，1/true/on 开）。
 */
import { TIME_BAND_LABELS, timeBand } from './context.mjs'

/** 抬头总长上限（含 〔〕），保证 3 条条目 ~60 字，recall gate 1200 字预算有余量。 */
export const RECALL_SCENE_HEADER_MAX = 64
export const RECALL_SCENE_SETTING_KEY = 'recallScene'
/** 「在做」/场景名摘要的字数上限。 */
export const RECALL_SCENE_SNIPPET_MAX = 24

function asBool(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (['1', 'true', 'on', 'yes'].includes(v)) return true
    if (['0', 'false', 'off', 'no'].includes(v)) return false
  }
  if (value && typeof value === 'object' && typeof value.enabled === 'boolean') return value.enabled
  return null
}

/** 设置开关：env 优先，其次 ui-settings.recallScene（false / {enabled:false} 关）。默认开。 */
export function resolveRecallSceneEnabled({ settings = null, env = process.env } = {}) {
  const fromEnv = asBool(env?.LIFE_RECALL_SCENE)
  if (fromEnv !== null) return fromEnv
  const value = settings && typeof settings === 'object' ? settings.recallScene : undefined
  const fromSettings = asBool(value)
  if (fromSettings !== null) return fromSettings
  return true
}

/** 工作目录 basename（场景名）：`/home/x/硅基生命` → `硅基生命`。 */
export function sceneNameFromCwd(cwd) {
  if (typeof cwd !== 'string') return ''
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const base = trimmed.split(/[\\/]/).pop() ?? ''
  return cleanLabel(base, RECALL_SCENE_SNIPPET_MAX)
}

/** 把一段用户文本压成一行短摘要（去换行/多余空白，超长加 …）。 */
export function recallSceneSnippet(text, max = RECALL_SCENE_SNIPPET_MAX) {
  return cleanLabel(String(text ?? '').replace(/\s+/g, ' '), max)
}

function cleanLabel(value, max = RECALL_SCENE_SNIPPET_MAX) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const limit = Math.max(1, Number(max) || RECALL_SCENE_SNIPPET_MAX)
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function localDateParts(ms, tz) {
  const date = new Date(Number(ms))
  if (Number.isNaN(date.getTime())) return null
  if (typeof tz === 'string' && tz.trim().length > 0) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz.trim(), year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(date)
      const pick = (type) => Number(parts.find((part) => part.type === type)?.value)
      const y = pick('year'); const m = pick('month'); const d = pick('day')
      if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)) return { y, m, d }
    } catch { /* fall back to the host zone */ }
  }
  return { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() }
}

function dayNumber({ y, m, d }) {
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000)
}

function relativeDayLabel(diff) {
  if (!Number.isFinite(diff)) return ''
  if (diff <= 0) return '今天'
  if (diff === 1) return '昨天'
  if (diff === 2) return '前天'
  if (diff <= 30) return `约 ${diff} 天前`
  if (diff <= 365) return `约 ${Math.round(diff / 30)} 个月前`
  return `约 ${Math.round(diff / 365)} 年前`
}

/**
 * 时间标签：相对（今天/昨天/前天/约 N 天前/约 N 个月前）+ 绝对日期（MM-DD，
 * 跨年带年份）+ 时段（早上/上午/下午/晚上/深夜）。
 * @returns {{relative:string,date:string,band:string,label:string}|null}
 */
export function formatRecallTimeRef(createdAt, { now = Date.now(), tz } = {}) {
  if (createdAt === null || createdAt === undefined || createdAt === '') return null
  const created = Number(createdAt)
  if (!Number.isFinite(created)) return null
  const createdParts = localDateParts(created, tz)
  const nowParts = localDateParts(Number.isFinite(Number(now)) ? Number(now) : Date.now(), tz)
  if (!createdParts || !nowParts) return null
  const diff = dayNumber(nowParts) - dayNumber(createdParts)
  const relative = relativeDayLabel(diff)
  const sameYear = createdParts.y === nowParts.y
  const mm = String(createdParts.m).padStart(2, '0')
  const dd = String(createdParts.d).padStart(2, '0')
  const date = sameYear ? `${mm}-${dd}` : `${createdParts.y}-${mm}-${dd}`
  const band = TIME_BAND_LABELS[timeBand(created, tz)] ?? ''
  const label = [relative, `${date} ${band}`.trim()].filter(Boolean).join(' · ')
  return { relative, date, band, label }
}

/**
 * 条目抬头：`〔约 2 天前 · 12-27 晚上 · 工作目录 硅基生命记忆插件 · 在做：发布 v2.51〕`
 * 无时间、无场景、无「在做」时 → 返回 ''（调用方不加抬头）。
 */
export function buildRecallSceneHeader({
  createdAt = null, scene = '', doing = '', now = Date.now(), tz,
} = {}) {
  const parts = []
  const timeRef = formatRecallTimeRef(createdAt, { now, tz })
  if (timeRef?.label) parts.push(timeRef.label)
  const sceneText = cleanLabel(scene, RECALL_SCENE_SNIPPET_MAX)
  if (sceneText) parts.push(sceneText.startsWith('工作目录') ? sceneText : `场景 ${sceneText}`)
  const doingText = cleanLabel(doing, RECALL_SCENE_SNIPPET_MAX)
  if (doingText) parts.push(`在做：${doingText}`)
  if (parts.length === 0) return ''
  const inner = parts.join(' · ')
  const max = RECALL_SCENE_HEADER_MAX - 2
  return `〔${inner.length > max ? `${inner.slice(0, max - 1)}…` : inner}〕`
}

/**
 * trace 用：只记标签/时间（不记正文）。
 * @returns {{scene:string|null, time_ref:{relative:string,date:string,band:string}|null}}
 */
export function recallSceneTraceMeta({ createdAt = null, scene = '', now = Date.now(), tz } = {}) {
  const timeRef = formatRecallTimeRef(createdAt, { now, tz })
  const sceneText = cleanLabel(scene, RECALL_SCENE_SNIPPET_MAX)
  return {
    scene: sceneText || null,
    time_ref: timeRef ? { relative: timeRef.relative, date: timeRef.date, band: timeRef.band } : null,
  }
}
