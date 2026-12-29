/**
 * 身份契约（「初始人格」）的校验与摘要 — 2026-12-28 owner 需求。
 *
 * 背景：`identity_contracts` 表与 `store.createIdentityContract` 早已存在，
 * 但没有入口、也不注入任何提示词。本模块给 3210 的「身份契约」卡做严格的
 * 输入规范化，并把契约压成一行 ≤200 字的摘要供每轮注入
 * （<life-identity> 块，见 dsh-life-bundle/capture.js）。v2.34 起加上
 * `persona`（性格与说话方式，≤600 字），摘要上限提到 900 字。
 *
 * 字段约定（界面/实现/测试共用这一份）：
 *   voiceAndName: { name 名字, selfName 自称, tone 口吻,
 *                   appearance 外观/形象 ≤120 字,
 *                   persona 性格与说话方式 ≤600 字（v2.34）,
 *                   avatar 头像文件名（只存文件名） }
 *   constitutionCore 核心价值：1..8 条，每条 ≤40 字
 *   mustKeep 必须保留：0..8 条，每条 ≤60 字
 *   mayChange 可变项：1..8 条，每条 ≤24 字
 *
 * 摘要只取白名单字段、剥掉尖括号/控制字符，所以它不可能借字段内容闭合
 * `<life-identity>` 标签或注入新块。空契约 → `{ text: '', empty: true }`。
 */
export const IDENTITY_SUMMARY_MAX_CHARS = 900

export const IDENTITY_LIMITS = Object.freeze({
  coreItems: 8, coreItemChars: 40,
  mustItems: 8, mustItemChars: 60,
  mayItems: 8, mayItemChars: 24,
  voiceChars: 40, toneChars: 60,
  appearanceChars: 120, avatarChars: 60,
  personaChars: 600,
})

const VOICE_KEYS = Object.freeze(['name', 'selfName', 'tone', 'appearance', 'persona', 'avatar'])
const VOICE_KEY_LIMITS = Object.freeze({
  name: IDENTITY_LIMITS.voiceChars,
  selfName: IDENTITY_LIMITS.voiceChars,
  tone: IDENTITY_LIMITS.toneChars,
  appearance: IDENTITY_LIMITS.appearanceChars,
  persona: IDENTITY_LIMITS.personaChars,
  avatar: IDENTITY_LIMITS.avatarChars,
})
/** 头像只存文件名：不允许路径分隔符 / 点开头的相对段 / 控制字符。 */
const AVATAR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function isSafeAvatarName(value) {
  const name = String(value ?? '')
  return name.length > 0 && name.length <= IDENTITY_LIMITS.avatarChars
    && AVATAR_NAME_RE.test(name) && !name.includes('..')
}
export const IDENTITY_DEFAULT_MAY_CHANGE = Object.freeze(['diary', 'selfState'])

/** 把任意字符串压成单行安全文本（去尖括号/控制字符/折叠空白）。 */
export function cleanIdentityText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
}

function normalizeList(value, maxItems, maxChars, label) {
  if (!Array.isArray(value)) return { ok: false, error: `${label} 必须是数组` }
  const out = []
  const seen = new Set()
  for (const raw of value) {
    if (typeof raw !== 'string') return { ok: false, error: `${label} 的每一条必须是字符串` }
    const item = cleanIdentityText(raw)
    if (!item) continue
    if (item.length > maxChars) return { ok: false, error: `${label} 单条不能超过 ${maxChars} 字` }
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  if (out.length > maxItems) return { ok: false, error: `${label} 最多 ${maxItems} 条` }
  return { ok: true, value: out }
}

/**
 * 规范化 3210 POST /api/identity 的 payload（未给的字段沿用 latest 或默认值）。
 * @returns {{ok:true, value:{voiceAndName:object, constitutionCore:string[], mustKeep:string[], mayChange:string[]}}|{ok:false, error:string}}
 */
export function normalizeIdentityInput(input, latest = null) {
  const payload = input && typeof input === 'object' ? input : {}
  const prev = latest && typeof latest === 'object' ? latest : {}
  const prevVoice = prev.voice_and_name && typeof prev.voice_and_name === 'object' ? prev.voice_and_name : {}
  const voiceIn = payload.voiceAndName === undefined ? {
    name: prevVoice.name ?? '', selfName: prevVoice.selfName ?? '', tone: prevVoice.tone ?? '',
    appearance: prevVoice.appearance ?? '', persona: prevVoice.persona ?? '', avatar: prevVoice.avatar ?? '',
  } : payload.voiceAndName
  if (!voiceIn || typeof voiceIn !== 'object' || Array.isArray(voiceIn)) {
    return { ok: false, error: 'voiceAndName 必须是对象 { name, selfName, tone }' }
  }
  const voiceAndName = {}
  for (const key of VOICE_KEYS) {
    const raw = voiceIn[key] === undefined ? (prevVoice[key] ?? '') : voiceIn[key]
    if (typeof raw !== 'string') return { ok: false, error: `voiceAndName.${key} 必须是字符串` }
    const text = cleanIdentityText(raw)
    const limit = VOICE_KEY_LIMITS[key]
    if (text.length > limit) return { ok: false, error: `voiceAndName.${key} 不能超过 ${limit} 字` }
    if (key === 'avatar' && text.length > 0 && !isSafeAvatarName(text)) {
      return { ok: false, error: 'voiceAndName.avatar 只能是文件名（字母数字 . _ -，不含路径）' }
    }
    voiceAndName[key] = text
  }
  const core = payload.constitutionCore === undefined
    ? (Array.isArray(prev.constitution_core) ? prev.constitution_core : ['安全', '诚实', '非伤害', '边界'])
    : payload.constitutionCore
  const must = payload.mustKeep === undefined
    ? (Array.isArray(prev.must_keep) ? prev.must_keep : [])
    : payload.mustKeep
  const may = payload.mayChange === undefined
    ? (Array.isArray(prev.may_change) ? prev.may_change : [...IDENTITY_DEFAULT_MAY_CHANGE])
    : payload.mayChange
  const c = normalizeList(core, IDENTITY_LIMITS.coreItems, IDENTITY_LIMITS.coreItemChars, '核心价值')
  if (!c.ok) return c
  if (c.value.length === 0) return { ok: false, error: '核心价值至少保留 1 条' }
  const m = normalizeList(must, IDENTITY_LIMITS.mustItems, IDENTITY_LIMITS.mustItemChars, '必须保留')
  if (!m.ok) return m
  const y = normalizeList(may, IDENTITY_LIMITS.mayItems, IDENTITY_LIMITS.mayItemChars, '可变项')
  if (!y.ok) return y
  if (y.value.length === 0) return { ok: false, error: '可变项至少保留 1 条' }
  return { ok: true, value: { voiceAndName, constitutionCore: c.value, mustKeep: m.value, mayChange: y.value } }
}

/**
 * 契约 → 一行摘要。只读；绝不回显不在白名单里的字段。
 * @returns {{text:string, truncated:boolean, empty:boolean}}
 */
export function buildIdentitySummary(contract, { maxChars = IDENTITY_SUMMARY_MAX_CHARS } = {}) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : IDENTITY_SUMMARY_MAX_CHARS
  if (!contract || typeof contract !== 'object') return { text: '', truncated: false, empty: true }
  const voice = contract.voice_and_name && typeof contract.voice_and_name === 'object' ? contract.voice_and_name : {}
  const listOf = (v) => (Array.isArray(v) ? v.map(cleanIdentityText).filter(Boolean) : [])
  const core = listOf(contract.constitution_core)
  const must = listOf(contract.must_keep)
  const may = listOf(contract.may_change)
  const parts = []
  const name = cleanIdentityText(voice.name)
  const selfName = cleanIdentityText(voice.selfName)
  const tone = cleanIdentityText(voice.tone)
  const appearance = cleanIdentityText(voice.appearance)
  const persona = cleanIdentityText(voice.persona)
  if (name) parts.push(`名字：${name}`)
  if (selfName) parts.push(`自称：${selfName}`)
  if (tone) parts.push(`口吻：${tone}`)
  if (appearance) parts.push(`样子：${appearance}`)
  if (persona) parts.push(`性格与说话：${persona}`)
  if (core.length > 0) parts.push(`核心价值：${core.join('、')}`)
  if (must.length > 0) parts.push(`必须保留：${must.join('、')}`)
  if (may.length > 0) parts.push(`可变：${may.join('、')}`)
  if (parts.length === 0) return { text: '', truncated: false, empty: true }
  let text = parts.join('；')
  let truncated = false
  if (text.length > limit) {
    text = text.slice(0, Math.max(0, limit - 1)) + '…'
    truncated = true
  }
  return { text, truncated, empty: false }
}
