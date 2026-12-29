/**
 * recall-quality-gate.mjs — v2.23.0 注入质量（写前/门前的确定性小工具）。
 *
 * 四个决定「这一轮该不该注入、注哪条」的纯函数，全部只读、确定性、无模型：
 *
 *  1) classifyCueNoise(cue) — 寒暄/纯确认/短指令/纯标点的 cue 不触发回忆。
 *     词表精确匹配（归一化后去空白/标点/符号、转小写），不是「短路」：正常
 *     短问题（「你是谁」「为什么」「护手霜」）不在表里，照常召回。
 *  2) relevanceFloorForCue(cue, settings) — 很短的 cue（默认 ≤8 字，归一化后）
 *     把 admission floor 从 0.50 抬到 0.62：短 cue 撞到无关内容的概率更高。
 *  3) filterUncertainCandidates(candidates, { allowUncertain }) — 印象分级里
 *     `uncertain`（模糊可能记混）默认不进注入，只有 owner 打开开关才放行；
 *     用的是 trust-gate.impressionFor 的同一套口径，不另造语义。
 *  4) dedupeNearDuplicates(candidates, { threshold }) — 注入前的近义/重复去重
 *     （tokenize + 数字串后的 Jaccard ≥ 0.7，同轮只留排名靠前的一条），补 24h 同 id
 *     冷却管不到「两条说的是同一件事」的情况。
 *
 * Settings live in `ui-settings.json` (`recallQuality.*`); env overrides:
 *   LIFE_RECALL_NOISE_GATE, LIFE_RECALL_ALLOW_UNCERTAIN,
 *   LIFE_RECALL_NEAR_DUPLICATE, LIFE_RECALL_SHORT_CUE_CHARS,
 *   LIFE_RECALL_SHORT_CUE_FLOOR
 *
 * Everything is best effort: bad input falls back to defaults, never throws.
 */
import { tokenize, impressionFor, GATE_ADMISSION_V1 } from './trust-gate.mjs'

export const RECALL_QUALITY_DEFAULTS = Object.freeze({
  noiseGate: true,
  allowUncertain: false,
  shortCueChars: 8,
  shortCueFloor: 0.62,
  nearDuplicate: true,
  // v2.38.0（参考 fatfish）：召回多样性（MMR）+ 别的对话窗口最近注入过的软衰减
  mmr: true,
  mmrLambda: 0.7,
  recentDecay: true,
  // v2.66.0 相关性门：
  // - semanticOnlyFloor：lexicalScore=0 时要求 semanticScore ≥ 该值（0=关）
  // - relativeGate：默认关（0）；启用如 0.70：存活池最高分 < 比例×过滤前最高分 → 不注入
  // - relativeGateLexExempt：存活项 lexicalScore ≥ 该值视为有词面支撑，不挡
  // - cooldownHighSimOverride：默认关；开则 sem≥0.85 或 lex≥0.3 的冷却条目可跨 24h 复注一次
  semanticOnlyFloor: 0.82,
  relativeGate: 0,
  relativeGateLexExempt: 0.3,
  cooldownHighSimOverride: false,
  cooldownHighSimSemFloor: 0.85,
  cooldownHighSimLexFloor: 0.3,
})

export const RECALL_QUALITY_LIMITS = Object.freeze({
  shortCueCharsMin: 1,
  shortCueCharsMax: 40,
  shortCueFloorMin: 0.5,
  shortCueFloorMax: 0.99,
  nearDuplicateJaccard: 0.7,
  nearDuplicateMinTokens: 3,
  mmrLambdaMin: 0.3,
  mmrLambdaMax: 0.95,
})

export const RECALL_QUALITY_ENV = Object.freeze({
  noiseGate: 'LIFE_RECALL_NOISE_GATE',
  allowUncertain: 'LIFE_RECALL_ALLOW_UNCERTAIN',
  nearDuplicate: 'LIFE_RECALL_NEAR_DUPLICATE',
  shortCueChars: 'LIFE_RECALL_SHORT_CUE_CHARS',
  shortCueFloor: 'LIFE_RECALL_SHORT_CUE_FLOOR',
  mmr: 'LIFE_RECALL_MMR',
  recentDecay: 'LIFE_RECALL_RECENT_DECAY',
  semanticOnlyFloor: 'LIFE_RECALL_SEMANTIC_ONLY_FLOOR',
  relativeGate: 'LIFE_RECALL_RELATIVE_GATE',
  relativeGateLexExempt: 'LIFE_RECALL_RELATIVE_GATE_LEX_EXEMPT',
  cooldownHighSimOverride: 'LIFE_RECALL_COOLDOWN_HIGH_SIM_OVERRIDE',
  cooldownHighSimSemFloor: 'LIFE_RECALL_COOLDOWN_HIGH_SIM_SEM_FLOOR',
  cooldownHighSimLexFloor: 'LIFE_RECALL_COOLDOWN_HIGH_SIM_LEX_FLOOR',
})

/**
 * 寒暄 / 纯确认 / 「接着来」类短指令（归一化后比较：去空白、标点、符号，转小写）。
 * 只放「不含信息、不需要回忆」的话；「你是谁」「为什么」「护手霜」这类真问题不进表。
 */
export const CUE_NOISE_WORDS = Object.freeze([
  // 中文：确认 / 应答 / 继续 / 寒暄
  '好', '好的', '好滴', '好嘞', '好哒', '好呀', '行', '行吧', '行啊', '嗯', '嗯嗯', '嗯好', '嗯哪',
  '哦', '噢', '喔', '啊', '额', '呃', '对', '对的', '对呀', '是', '是的', '是啊', '可以', '可以啊',
  '没问题', '继续', '接着', '接着说', '然后', '然后呢', '收到', '明白', '明白了', '知道', '知道了',
  '了解', '谢谢', '谢了', '多谢', '辛苦', '辛苦了', '哈哈', '哈哈哈', '呵呵', '嘿', '在吗', '你好',
  '您好', '早', '早上好', '晚安', '拜拜', '再见', '没错', '算了', '不用了', '不必了', '好嘞谢谢',
  '嗯好的', '好的谢谢', '收到谢谢',
  // English: ack / continue / greeting
  'ok', 'okay', 'okk', 'k', 'kk', 'yes', 'yep', 'yeah', 'yup', 'no', 'nope', 'sure', 'thanks',
  'thankyou', 'thx', 'ty', 'goon', 'continue', 'next', 'keepgoing', 'goahead', 'carryon', 'proceed',
  'gotit', 'gotcha', 'fine', 'cool', 'nice', 'lol', 'haha', 'hi', 'hello', 'hey', 'morning',
  'goodnight', 'bye', 'alright', 'allright', 'good', 'understood', 'okthanks', 'thankyouverymuch',
])

/** 归一化：小写 + 去掉空白 / 标点 / 符号（emoji 属于 \p{S}）。 */
export function normalizeCueText(value) {
  return String(value ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

const NOISE_SET = new Set(CUE_NOISE_WORDS.map((word) => normalizeCueText(word)).filter(Boolean))

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function numberInRange(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Normalize one `recallQuality` section (missing / invalid → defaults, fail closed). */
export function normalizeRecallQualitySettings(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return {
    noiseGate: boolOr(source.noiseGate, RECALL_QUALITY_DEFAULTS.noiseGate),
    allowUncertain: boolOr(source.allowUncertain, RECALL_QUALITY_DEFAULTS.allowUncertain),
    shortCueChars: Math.round(numberInRange(
      source.shortCueChars, RECALL_QUALITY_LIMITS.shortCueCharsMin, RECALL_QUALITY_LIMITS.shortCueCharsMax,
      RECALL_QUALITY_DEFAULTS.shortCueChars,
    )),
    shortCueFloor: numberInRange(
      source.shortCueFloor, RECALL_QUALITY_LIMITS.shortCueFloorMin, RECALL_QUALITY_LIMITS.shortCueFloorMax,
      RECALL_QUALITY_DEFAULTS.shortCueFloor,
    ),
    nearDuplicate: boolOr(source.nearDuplicate, RECALL_QUALITY_DEFAULTS.nearDuplicate),
    mmr: boolOr(source.mmr, RECALL_QUALITY_DEFAULTS.mmr),
    mmrLambda: numberInRange(
      source.mmrLambda, RECALL_QUALITY_LIMITS.mmrLambdaMin, RECALL_QUALITY_LIMITS.mmrLambdaMax,
      RECALL_QUALITY_DEFAULTS.mmrLambda,
    ),
    recentDecay: boolOr(source.recentDecay, RECALL_QUALITY_DEFAULTS.recentDecay),
    semanticOnlyFloor: numberInRange(
      source.semanticOnlyFloor, 0, 1, RECALL_QUALITY_DEFAULTS.semanticOnlyFloor,
    ),
    relativeGate: numberInRange(source.relativeGate, 0, 1, RECALL_QUALITY_DEFAULTS.relativeGate),
    relativeGateLexExempt: numberInRange(
      source.relativeGateLexExempt, 0, 1, RECALL_QUALITY_DEFAULTS.relativeGateLexExempt,
    ),
    cooldownHighSimOverride: boolOr(
      source.cooldownHighSimOverride, RECALL_QUALITY_DEFAULTS.cooldownHighSimOverride,
    ),
    cooldownHighSimSemFloor: numberInRange(
      source.cooldownHighSimSemFloor, 0, 1, RECALL_QUALITY_DEFAULTS.cooldownHighSimSemFloor,
    ),
    cooldownHighSimLexFloor: numberInRange(
      source.cooldownHighSimLexFloor, 0, 1, RECALL_QUALITY_DEFAULTS.cooldownHighSimLexFloor,
    ),
  }
}

function envBool(env, key) {
  const raw = env?.[key]
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const lower = String(raw).trim().toLowerCase()
  if (['0', 'false', 'off', 'no', 'false'].includes(lower)) return false
  if (['1', 'true', 'on', 'yes'].includes(lower)) return true
  return undefined
}

function envNumber(env, key) {
  const raw = env?.[key]
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

/** Settings section + env overrides → effective settings (env wins, tokens valid). */
export function resolveRecallQualitySettings(section = null, env = process.env) {
  const base = normalizeRecallQualitySettings(section ?? {})
  const next = { ...base }
  const noiseGate = envBool(env, RECALL_QUALITY_ENV.noiseGate)
  if (noiseGate !== undefined) next.noiseGate = noiseGate
  const allowUncertain = envBool(env, RECALL_QUALITY_ENV.allowUncertain)
  if (allowUncertain !== undefined) next.allowUncertain = allowUncertain
  const nearDuplicate = envBool(env, RECALL_QUALITY_ENV.nearDuplicate)
  if (nearDuplicate !== undefined) next.nearDuplicate = nearDuplicate
  const mmr = envBool(env, RECALL_QUALITY_ENV.mmr)
  if (mmr !== undefined) next.mmr = mmr
  const recentDecay = envBool(env, RECALL_QUALITY_ENV.recentDecay)
  if (recentDecay !== undefined) next.recentDecay = recentDecay
  const shortCueChars = envNumber(env, RECALL_QUALITY_ENV.shortCueChars)
  if (shortCueChars !== undefined) {
    next.shortCueChars = Math.round(numberInRange(
      shortCueChars, RECALL_QUALITY_LIMITS.shortCueCharsMin, RECALL_QUALITY_LIMITS.shortCueCharsMax,
      RECALL_QUALITY_DEFAULTS.shortCueChars,
    ))
  }
  const shortCueFloor = envNumber(env, RECALL_QUALITY_ENV.shortCueFloor)
  if (shortCueFloor !== undefined) {
    next.shortCueFloor = numberInRange(
      shortCueFloor, RECALL_QUALITY_LIMITS.shortCueFloorMin, RECALL_QUALITY_LIMITS.shortCueFloorMax,
      RECALL_QUALITY_DEFAULTS.shortCueFloor,
    )
  }
  const semanticOnlyFloor = envNumber(env, RECALL_QUALITY_ENV.semanticOnlyFloor)
  if (semanticOnlyFloor !== undefined) {
    next.semanticOnlyFloor = numberInRange(semanticOnlyFloor, 0, 1, RECALL_QUALITY_DEFAULTS.semanticOnlyFloor)
  }
  const relativeGate = envNumber(env, RECALL_QUALITY_ENV.relativeGate)
  if (relativeGate !== undefined) {
    next.relativeGate = numberInRange(relativeGate, 0, 1, RECALL_QUALITY_DEFAULTS.relativeGate)
  }
  const relativeGateLexExempt = envNumber(env, RECALL_QUALITY_ENV.relativeGateLexExempt)
  if (relativeGateLexExempt !== undefined) {
    next.relativeGateLexExempt = numberInRange(
      relativeGateLexExempt, 0, 1, RECALL_QUALITY_DEFAULTS.relativeGateLexExempt,
    )
  }
  const cooldownHighSimOverride = envBool(env, RECALL_QUALITY_ENV.cooldownHighSimOverride)
  if (cooldownHighSimOverride !== undefined) next.cooldownHighSimOverride = cooldownHighSimOverride
  const cooldownHighSimSemFloor = envNumber(env, RECALL_QUALITY_ENV.cooldownHighSimSemFloor)
  if (cooldownHighSimSemFloor !== undefined) {
    next.cooldownHighSimSemFloor = numberInRange(
      cooldownHighSimSemFloor, 0, 1, RECALL_QUALITY_DEFAULTS.cooldownHighSimSemFloor,
    )
  }
  const cooldownHighSimLexFloor = envNumber(env, RECALL_QUALITY_ENV.cooldownHighSimLexFloor)
  if (cooldownHighSimLexFloor !== undefined) {
    next.cooldownHighSimLexFloor = numberInRange(
      cooldownHighSimLexFloor, 0, 1, RECALL_QUALITY_DEFAULTS.cooldownHighSimLexFloor,
    )
  }
  return next
}

/**
 * 该不该回忆：cue 是不是「寒暄 / 纯确认 / 短指令 / 纯标点」。
 * @returns {{ noise: boolean, reason: string|null }}
 */
export function classifyCueNoise(cue) {
  const raw = typeof cue === 'string' ? cue.trim() : ''
  if (!raw) return { noise: true, reason: 'empty' }
  const normalized = normalizeCueText(raw)
  if (!normalized) return { noise: true, reason: 'punctuation_only' }
  if (NOISE_SET.has(normalized)) return { noise: true, reason: 'ack' }
  return { noise: false, reason: null }
}

/** 短 cue 抬高 admission floor；长 cue 返回基础门槛 0.50。 */
export function relevanceFloorForCue(cue, settings = {}) {
  const base = GATE_ADMISSION_V1.minRelevance
  const normalized = normalizeCueText(cue)
  const length = Array.from(normalized).length
  if (length === 0) return base
  const shortChars = Number.isFinite(Number(settings.shortCueChars))
    ? Number(settings.shortCueChars)
    : RECALL_QUALITY_DEFAULTS.shortCueChars
  if (length > shortChars) return base
  const floor = Number.isFinite(Number(settings.shortCueFloor))
    ? Number(settings.shortCueFloor)
    : RECALL_QUALITY_DEFAULTS.shortCueFloor
  return Math.min(RECALL_QUALITY_LIMITS.shortCueFloorMax, Math.max(base, floor))
}

/**
 * uncertain 档（模糊可能记混）默认不注入，owner 打开 allowUncertain 才放行。
 * 返回 { kept, suppressed: [{ id, reason: 'uncertain_tier' }] }。
 */
export function filterUncertainCandidates(candidates, { allowUncertain = false } = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  if (allowUncertain) return { kept: list.slice(), suppressed: [] }
  const kept = []
  const suppressed = []
  for (const item of list) {
    if (!item) continue
    let tier = 'uncertain'
    try { tier = impressionFor(item).tier } catch { tier = 'uncertain' }
    if (tier === 'uncertain') suppressed.push({ id: item.id, reason: 'uncertain_tier' })
    else kept.push(item)
  }
  return { kept, suppressed }
}

function tokensFor(content) {
  try {
    const text = String(content ?? '')
    // tokenize() drops single digits; keep digit runs so "事项1" and "事项2"
    // are not judged near-duplicates of each other.
    const digits = text.match(/[0-9]+/g) ?? []
    return new Set([...tokenize(text), ...digits])
  } catch { return new Set() }
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

/**
 * 同轮近义去重：token Jaccard ≥ threshold 的后一条丢掉（保留排名靠前的那条）。
 * 内容完全相同的（Jaccard=1）也在这里被挡一层（gate 自己还有 duplicate_content）。
 * 返回 { kept, suppressed: [{ id, reason: 'near_duplicate' }] }。
 */
export function dedupeNearDuplicates(candidates, {
  threshold = RECALL_QUALITY_LIMITS.nearDuplicateJaccard,
  minTokens = RECALL_QUALITY_LIMITS.nearDuplicateMinTokens,
} = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const kept = []
  const keptTokens = []
  const suppressed = []
  for (const item of list) {
    if (!item) continue
    const tokens = tokensFor(item.content)
    let duplicate = false
    if (tokens.size >= minTokens) {
      for (const other of keptTokens) {
        if (other.size < minTokens) continue
        if (jaccard(tokens, other) >= threshold) { duplicate = true; break }
      }
    }
    if (duplicate) {
      suppressed.push({ id: item.id, reason: 'near_duplicate' })
      continue
    }
    kept.push(item)
    keptTokens.push(tokens)
  }
  return { kept, suppressed }
}

/**
 * v2.66.0 语义单独弱相关门：lexicalScore === 0 时要求 semanticScore ≥ floor。
 * - exact 命中永不挡；缺 semanticScore（只用 FTS 的老候选）不挡；
 * - floor ≤ 0 / 非数字 → 关闭，原样返回；
 * - 返回 { kept, suppressed: [{ id, reason: 'semantic_only_weak' }] }。
 */
export function filterSemanticOnlyWeak(candidates, { floor = RECALL_QUALITY_DEFAULTS.semanticOnlyFloor } = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const threshold = Number(floor)
  if (!Number.isFinite(threshold) || threshold <= 0) return { kept: list.slice(), suppressed: [] }
  const kept = []
  const suppressed = []
  for (const item of list) {
    if (!item) continue
    if (item.exact === true) { kept.push(item); continue }
    const semRaw = item.semanticScore
    const lexRaw = item.lexicalScore
    const sem = semRaw === null || semRaw === undefined || semRaw === '' ? NaN : Number(semRaw)
    const lex = lexRaw === null || lexRaw === undefined || lexRaw === '' ? 0 : Number(lexRaw)
    const hasSem = Number.isFinite(sem)
    const hasLex = Number.isFinite(lex)
    if (hasSem && (!hasLex || lex <= 0) && sem < threshold) {
      suppressed.push({ id: String(item.id ?? ''), reason: 'semantic_only_weak' })
      continue
    }
    kept.push(item)
  }
  return { kept, suppressed }
}

/**
 * v2.66.0 冷却高相似覆盖：该条目是否够「高相似」（sem≥0.85 或 lex≥0.3），
 * 够的话可在 24h 冷却内跨窗复注一次（maxRepeats=1，由 capture 的计数把关）。
 */
export function isHighSimCooldownOverride(candidate, settings = {}) {
  const semFloor = Number.isFinite(Number(settings.cooldownHighSimSemFloor))
    ? Number(settings.cooldownHighSimSemFloor)
    : RECALL_QUALITY_DEFAULTS.cooldownHighSimSemFloor
  const lexFloor = Number.isFinite(Number(settings.cooldownHighSimLexFloor))
    ? Number(settings.cooldownHighSimLexFloor)
    : RECALL_QUALITY_DEFAULTS.cooldownHighSimLexFloor
  const c = candidate ?? {}
  const sem = Number(c.semanticScore)
  const lex = Number(c.lexicalScore)
  if (Number.isFinite(sem) && sem >= semFloor) return true
  if (Number.isFinite(lex) && lex >= lexFloor) return true
  return false
}

/**
 * v2.66.0 相对门（默认关，settings.relativeGate=0）：
 * 冷却/质量/语义门之后存活池最高分 < ratio × 过滤前最高分 → 本轮不注入（宁缺毋滥）。
 * 例外：存活项 lexicalScore ≥ relativeGateLexExempt（默认 0.3）视为有词面支撑，不挡。
 */
export function shouldBlockWeakAfterCooldown({
  survivorTopScore, preFilterTopScore, survivorLexicalScore, settings = {},
} = {}) {
  const ratio = Number(settings.relativeGate)
  if (!Number.isFinite(ratio) || ratio <= 0) return false
  const pre = Number(preFilterTopScore)
  const post = Number(survivorTopScore)
  if (!Number.isFinite(pre) || pre <= 0) return false
  if (!Number.isFinite(post) || post <= 0) return false
  const exempt = Number.isFinite(Number(settings.relativeGateLexExempt))
    ? Number(settings.relativeGateLexExempt)
    : RECALL_QUALITY_DEFAULTS.relativeGateLexExempt
  const lex = Number(survivorLexicalScore)
  if (Number.isFinite(lex) && lex >= exempt) return false
  return post < ratio * pre
}
