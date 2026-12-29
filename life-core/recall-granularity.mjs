/**
 * recall-granularity.mjs — v2.50.0 回忆粒度：原文 or 总结/经验（gist）。
 *
 * 用户：「人的回忆分两种：回忆到经验 vs 回忆到具体内容。部分事情可以分层：
 * 原始记录和总结。具体带回总结还是原始记录，应该看内容和需求判断」。
 *
 * 这里只做「问句 → 想要哪一层」和「给定 gist/原文 → 选哪段文字」两个纯函数：
 *   - detail  （原话/原文/当时/具体/细节/哪句…）→ 带原文
 *   - gist    （教训/经验/总结/为什么/以后注意/怎么办/后来…）→ 带 gist，没有就回退原文
 *   - default （其他）→ 有 gist 就带 gist + 一句「需要原话可以问」；没有就原文
 *
 * 召回侧在 capture.js 的 candidates 构建处调用；gist 文本来自 episode-gists.mjs
 * 的 bestGistsForEpisodes。没有 gist 的条目保持原样（原文），不会凭空编总结。
 */

export const RECALL_GRANULARITIES = Object.freeze(['detail', 'gist', 'default'])

/** 标签（显示在召回条目的引文里）：gist 按 kind 区分「经验」「总结」；detail 标「原文」。 */
export const RECALL_GRANULARITY_LABELS = Object.freeze({
  detail: '（原文）',
  lesson: '（经验）',
  summary: '（总结）',
  other: '（总结）',
})

/** detail 词：问「当时具体怎样」→ 带原文。 */
export const RECALL_DETAIL_CUES = Object.freeze([
  '原话', '原文', '逐字', '一字不差', '复述', '哪句', '哪句话', '怎么说', '怎么说的',
  '当时说', '当时讲', '当时问', '当时答', '当时怎么', '细节', '具体说', '具体是', '具体怎么',
  '具体内容', '具体细节', '说了什么', '讲了什么', '聊了什么', '原原本本',
])
/** gist 词：问「教训/后来/为什么」→ 带总结或经验。 */
export const RECALL_GIST_CUES = Object.freeze([
  '教训', '经验', '总结', '为什么', '以后注意', '以后要', '下次注意', '下次要', '怎么办',
  '后来', '学到了', '道理', '反思', '吸取', '启示', '怎么回事', '之后怎么样', '之后怎么',
])

/** 问句 → 粒度。detail 优先（同一句里既有「当时」又有「为什么」时，具体内容更精确）。 */
export function detectGranularity(cue) {
  const text = String(cue ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
  if (text.length === 0) return { intent: 'default', matched: null }
  const detailHit = RECALL_DETAIL_CUES.find((word) => text.includes(word))
  if (detailHit) return { intent: 'detail', matched: detailHit }
  const gistHit = RECALL_GIST_CUES.find((word) => text.includes(word))
  if (gistHit) return { intent: 'gist', matched: gistHit }
  return { intent: 'default', matched: null }
}

/** 标签：gist 按 kind 选「（经验）」或「（总结）」；detail 用「（原文）」。 */
export function granularityLabel(kind, intent = 'default') {
  if (intent === 'detail') return RECALL_GRANULARITY_LABELS.detail
  if (kind === 'lesson') return RECALL_GRANULARITY_LABELS.lesson
  return RECALL_GRANULARITY_LABELS.summary
}

/**
 * 给定一条 episode 的 gist 与原文，按 intent 选要带回来的文字。
 * @returns {{content: string, usedGist: boolean, label: string|null, hint: boolean, granularity: string}}
 *   - detail 且没有 gist → 原文原样（无标签）
 *   - detail 且有 gist → 「（原文）」+ 原文
 *   - gist/default 且有 gist → 「（经验）」/「（总结）」+ gist；default 带 hint（需要原话可以问）
 *   - 没有 gist → 原文原样，usedGist=false
 */
export function pickRecallGranularity({ gist = null, raw = '', intent = 'default' } = {}) {
  const rawText = String(raw ?? '')
  const normalizedIntent = RECALL_GRANULARITIES.includes(intent) ? intent : 'default'
  const hasGist = Boolean(gist && typeof gist.text === 'string' && gist.text.trim().length > 0)
  if (!hasGist) {
    return { content: rawText, usedGist: false, label: null, hint: false, granularity: 'raw' }
  }
  if (normalizedIntent === 'detail') {
    const label = RECALL_GRANULARITY_LABELS.detail
    return { content: `${label}${rawText}`, usedGist: false, label: '原文', hint: false, granularity: 'detail' }
  }
  const label = granularityLabel(gist.kind, normalizedIntent)
  return {
    content: `${label}${String(gist.text).trim()}`,
    usedGist: true,
    label: gist.kind === 'lesson' ? '经验' : '总结',
    hint: normalizedIntent === 'default',
    granularity: 'gist',
  }
}

/** default（或 gist）模式下用过 gist 时，追加到 <life-recall> 标签行的那句提示。 */
export const RECALL_GIST_HINT_TAG = '（想听当时原话可以问）'
