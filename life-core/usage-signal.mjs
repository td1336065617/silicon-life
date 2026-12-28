/**
 * usage-signal.mjs — v0.9 batch 4 (FR-36 / C-15 v4 / C-11 增量).
 *
 * `usage_signal` is a **weak, verifiable "was mentioned" signal** (never
 * "was used"): it only asks whether the assistant reply reused a token that
 * came from exactly one injected long-term memory entry and from nowhere
 * else in this turn. It is deliberately conservative and deterministic:
 *
 *   - tokens come from `trust-gate.tokenize` (lowercased ASCII words / digits
 *     and CJK bigrams); stopwords and single characters are dropped, and
 *     reply-template tokens ("我记得" / "你之前说过" / ...) never count;
 *   - three conditions must hold: reply∩entry != ∅, the counted token does not
 *     appear in the user text, and (when system text is available) it does not
 *     appear in the system text. When system text cannot be obtained the
 *     signal records `system_checked:false`;
 *   - unique ownership: a token that appears in >= 2 injected items is dropped;
 *     after dropping, exactly one item must still have candidate tokens (v2.19.0:
 *     an episode may own a trace-only signal; only `memory_entries` carry the
 *     C-11 counters and receive writeback);
 *   - at most one item per turn (a tie yields no signal). No signal => nothing
 *     is written (no trace stage, no entry counter).
 *
 * `applyUsageSignal` is the ONLY writer of the three C-11 columns:
 * `usage_signal_count+1`, `last_usage_signal_at=now`, and the EMA
 * `usage_score <- 0.9*usage_score + 0.1`. It never touches `strength`, and it
 * only writes when the `LIFE_USED_WRITEBACK_ENABLED` switch is on (default 0:
 * trace only). Failures stay silent to callers.
 */
import { tokenize } from './trust-gate.mjs'
import { applyUsageSignalToEntry } from './memory-entries.mjs'

export const USAGE_SIGNAL_METHOD = 'reply_overlap'
export const USAGE_SIGNAL_LIMITS = Object.freeze({
  maxTokens: 5,
  maxTokenChars: 24,
  emaAlpha: 0.1,
  decayBeta: 0.35,
  uniqueOwnerOnly: true,
  maxPerTurn: 1,
})
export const USAGE_SIGNAL_REASONS = Object.freeze([
  'ok', 'no_injected', 'no_reply', 'no_unique_token', 'no_memory_entry', 'ambiguous',
])

/** Bigrams / words that carry no memory-specific information. */
const STOPWORDS = new Set([
  // zh function words (bigrams as produced by tokenize)
  '我们', '你们', '他们', '她们', '它们', '咱们', '大家', '这个', '那个', '这些', '那些',
  '这样', '那样', '这里', '那里', '这种', '那种', '什么', '怎么', '怎样', '为什', '就是',
  '不是', '还是', '但是', '可是', '而且', '因为', '所以', '如果', '虽然', '然后', '已经',
  '现在', '今天', '昨天', '明天', '之前', '以前', '以后', '时候', '一下', '一个', '一些',
  '一点', '自己', '可以', '可能', '应该', '需要', '知道', '觉得', '好像', '感觉', '确实',
  '真的', '其实', '非常', '特别', '比较', '有点', '很多', '不少', '没有', '不会', '不能',
  '不要', '不用', '还有', '以及', '或者', '关于', '对于', '的话', '是的', '对的', '好的',
  '谢谢', '嗯嗯', '哈哈', '一个', '这次', '那次', '这边', '那边', '多久', '多少',
  // en function words
  'the', 'and', 'for', 'are', 'was', 'were', 'with', 'this', 'that', 'have', 'has', 'had',
  'you', 'your', 'not', 'but', 'from', 'they', 'them', 'his', 'her', 'its', 'our', 'out',
  'all', 'can', 'will', 'just', 'like', 'about', 'into', 'over', 'than', 'then', 'once',
  'said', 'say', 'did', 'does', 'doing', 'been', 'being', 'would', 'could', 'should',
  'also', 'very', 'too', 'here', 'there', 'when', 'what', 'which', 'who', 'how', 'why',
  'because', 'while', 'after', 'before', 'more', 'most', 'some', 'any', 'each', 'other',
  'such', 'only', 'own', 'same', 'yes', 'ok', 'okay', 'well', 'now', 'still', 'even',
])

/**
 * Reply templates: a reply built only from these phrases (or from stopwords)
 * is never a usage signal, even if a token happens to collide with an entry.
 */
const TEMPLATE_PHRASES = Object.freeze([
  '我记得', '我隐约记得', '我好像记得', '我记不清', '记不太清', '记不清了',
  '你之前说过', '你之前提过', '你以前说过', '你之前提到过', '你说过', '你提过', '你提到过',
  '印象中', '我印象里', '记忆里', '根据记忆', '好像有这么回事', '有点印象', '有这个印象',
  '这件事我记得', '这件事', '那件事', '那段我没印象', '这段我没印象', '我不太记得', '我不太确定',
])
const TEMPLATE_TOKENS = new Set(TEMPLATE_PHRASES.flatMap((phrase) => tokenize(phrase)))

/** Remove reply templates before tokenizing (avoids cross-boundary bigrams). */
function stripTemplates(text) {
  let value = String(text ?? '')
  for (const phrase of TEMPLATE_PHRASES) {
    if (value.includes(phrase)) value = value.split(phrase).join(' ')
  }
  return value
}

function replyTokens(replyText) {
  return signalTokens(stripTemplates(replyText))
}

function isContentToken(token) {
  if (typeof token !== 'string') return false
  // 去单字 + 去停用词 + 去模板词；过长的串不作为 token 落库（≤24 字）。
  if (token.length < 2) return false
  if (token.length > USAGE_SIGNAL_LIMITS.maxTokenChars) return false
  if (STOPWORDS.has(token)) return false
  if (TEMPLATE_TOKENS.has(token)) return false
  return true
}

/** Deduplicated content tokens of one text (same tokenizer as trust-gate). */
export function signalTokens(text) {
  const seen = new Set()
  for (const token of tokenize(text)) {
    if (isContentToken(token)) seen.add(token)
  }
  return [...seen]
}

/**
 * Reply∩entry tokens that are neither from the user text nor from the system
 * text. `system_checked` is true only when system text was actually supplied.
 *
 * @param {{replyText?:string, userText?:string, systemText?:string|null, entryText?:string}} input
 * @returns {{tokens:string[], overlap:number, system_checked:boolean}}
 */
export function overlapTokens({ replyText = '', userText = '', systemText = null, entryText = '' } = {}) {
  const reply = replyTokens(replyText)
  const systemChecked = typeof systemText === 'string'
  if (reply.length === 0) return { tokens: [], overlap: 0, system_checked: systemChecked }
  const entry = new Set(signalTokens(entryText))
  const user = new Set(signalTokens(userText))
  const system = systemChecked ? new Set(signalTokens(systemText)) : new Set()
  const out = []
  for (const token of reply) {
    if (!entry.has(token)) continue
    if (user.has(token)) continue // 只复述用户原词：不算
    if (systemChecked && system.has(token)) continue
    out.push(token)
  }
  const tokens = [...new Set(out)]
  return { tokens, overlap: tokens.length, system_checked: systemChecked }
}

/**
 * Pick at most one injected item (memory entry or episode; v2.19.0) whose
 * unique, non-user, non-system tokens appear in the reply. A tie (>= 2 items
 * with candidates) yields no signal. `kind` says which kind won; only a
 * memory_entry can be written back (episode signals are trace-only).
 *
 * @param {{replyText?:string, userText?:string, systemText?:string|null,
 *   injected?:Array<{id:string, content?:string, source_kind?:string}>}} input
 * @returns {{signal: object|null, entryId: string|null, reason: string}}
 */
export function pickUsageSignal({ replyText = '', userText = '', systemText = null, injected = [] } = {}) {
  const items = (Array.isArray(injected) ? injected : [])
    .filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0)
  if (items.length === 0) return { signal: null, entryId: null, reason: 'no_injected' }
  if (replyTokens(replyText).length === 0) return { signal: null, entryId: null, reason: 'no_reply' }
  const systemChecked = typeof systemText === 'string'

  const perItem = items.map((item) => {
    const scan = overlapTokens({
      replyText,
      userText,
      systemText,
      entryText: String(item.content ?? item.text ?? ''),
    })
    const kind = String(item.source_kind ?? item.sourceKind ?? 'episode')
    return { id: item.id, kind, tokens: scan.tokens }
  })

  // Unique ownership across ALL injected items (entries and episodes alike).
  const owners = new Map()
  for (const item of perItem) {
    for (const token of item.tokens) owners.set(token, (owners.get(token) ?? 0) + 1)
  }
  const candidates = []
  for (const item of perItem) {
    const unique = item.tokens.filter((token) => owners.get(token) === 1)
    if (unique.length > 0) candidates.push({ id: item.id, kind: item.kind, tokens: unique })
  }
  if (candidates.length === 0) return { signal: null, entryId: null, reason: 'no_unique_token' }
  if (candidates.length > 1) return { signal: null, entryId: null, reason: 'ambiguous' }
  const owner = candidates[0]
  // v2.19.0: episodes may own a trace-level signal too (source_kind tells the
  // caller). The C-11 counters live on memory entries only, so writeback keeps
  // requiring memory_entry; an episode signal is trace-only.
  const tokens = owner.tokens.slice(0, USAGE_SIGNAL_LIMITS.maxTokens)
  return {
    signal: {
      method: USAGE_SIGNAL_METHOD,
      tokens,
      overlap: owner.tokens.length,
      system_checked: systemChecked,
      source_kind: owner.kind,
    },
    entryId: owner.id,
    kind: owner.kind,
    reason: 'ok',
  }
}

/**
 * Write the C-11 usage counters for one memory entry (caller holds the writer
 * lease / transaction). Returns `{ok, applied, reason}`; never throws.
 *
 * - `signal === null` (or no tokens) => nothing written;
 * - `writeback !== true` => trace-only (nothing written to the entry);
 * - the entry must be an injected, active memory entry of this subject;
 * - `strength` is never modified.
 */
export function applyUsageSignal({
  store, subjectId = null, trace = null, entryId = null, signal = null, writeback = false, now = Date.now(),
} = {}) {
  try {
    if (!signal || !Array.isArray(signal.tokens) || signal.tokens.length === 0) {
      return { ok: true, applied: false, reason: 'no_signal' }
    }
    if (writeback !== true) return { ok: true, applied: false, reason: 'writeback_disabled' }
    if (typeof entryId !== 'string' || entryId.length === 0) return { ok: true, applied: false, reason: 'no_entry' }
    if (trace && Array.isArray(trace.injected) && !trace.injected.some((item) => item?.id === entryId)) {
      return { ok: true, applied: false, reason: 'not_injected' }
    }
    if (typeof store?.recordMemoryEntryUsageSignal !== 'function') {
      return { ok: false, applied: false, reason: 'store_unsupported' }
    }
    const row = typeof store?.getMemoryEntry === 'function' ? store.getMemoryEntry(entryId) : null
    if (!row || row.status !== 'active') return { ok: true, applied: false, reason: 'entry_not_active' }
    if (subjectId && row.subject_id && row.subject_id !== subjectId) {
      return { ok: true, applied: false, reason: 'subject_mismatch' }
    }
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
    const result = applyUsageSignalToEntry(store, entryId, {
      now: at, alpha: USAGE_SIGNAL_LIMITS.emaAlpha, subjectId: subjectId ?? null,
    })
    if (!result) return { ok: true, applied: false, reason: 'entry_not_active' }
    return { ok: true, applied: true, reason: 'ok', entryId, ...result }
  } catch (error) {
    return { ok: false, applied: false, reason: 'error', error: String(error?.message ?? error).slice(0, 200) }
  }
}
