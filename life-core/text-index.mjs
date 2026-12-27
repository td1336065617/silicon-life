/**
 * text-index.mjs — v0.8 batch 1 (FR-22 "FTS 修复", C-11 kind 白名单).
 *
 * SQLite's bundled FTS5 (unicode61) treats a whole Chinese run as one token and
 * has no dictionary, so `MATCH '"苹果很甜"'` only hits the exact whole phrase and
 * `MATCH '"苹果"'` misses `苹果很甜`. The previous `searchEpisodes()` wrapped the
 * entire cue in quotes and therefore missed almost every natural-language query.
 *
 * Fix (application-level, rebuildable derived index):
 *  - tokenize text into ASCII words (`[a-z0-9_]{2,}`) and CJK bigrams
 *    (same rule as `trust-gate.tokenize`, kept dependency-free here);
 *  - store the space-joined token stream in `episodes_fts_tokens.content_tokens`
 *    / `memory_entries_fts.content_tokens`;
 *  - query with an OR of quoted tokens (`buildFtsQuery`) instead of one quoted
 *    phrase.
 *
 * This module is pure and has no imports beyond `node:crypto`.
 */
import { createHash } from 'node:crypto'

export const MAX_FTS_QUERY_TOKENS = 128

export const MEMORY_ENTRY_KINDS = Object.freeze([
  'fact', 'preference', 'constraint', 'goal', 'relation', 'decision', 'episode_summary', 'other',
])

const CSTART = /[\u3400-\u9fff]+/g
const ASCII_TOKEN = /[a-z0-9_]{2,}/g

/**
 * CJK bigrams of a text. A run of one CJK char yields that char itself.
 * Non-CJK text yields nothing (use `tokenize()` for the mixed stream).
 * @param {string} text
 * @returns {string[]}
 */
export function cjkBigrams(text) {
  const value = String(text ?? '')
  const out = []
  for (const match of value.matchAll(CSTART)) {
    const run = match[0]
    if (run.length === 1) { out.push(run); continue }
    for (let index = 0; index < run.length - 1; index += 1) out.push(run.slice(index, index + 2))
  }
  return out
}

/**
 * Mixed token stream: ASCII words (lowercased, len >= 2) plus CJK bigrams.
 * Order is ASCII words first, then CJK bigrams — the same shape as
 * `trust-gate.tokenize` so relevance scores stay comparable.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  const value = String(text ?? '').toLowerCase()
  const tokens = []
  for (const match of value.matchAll(ASCII_TOKEN)) tokens.push(match[0])
  for (const match of value.matchAll(CSTART)) {
    const run = match[0]
    if (run.length === 1) { tokens.push(run); continue }
    for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2))
  }
  return tokens
}

/** Deduplicated, space-joined tokens stored in FTS `content_tokens`. */
export function buildIndexText(text) {
  const unique = new Set()
  for (const token of tokenize(text)) unique.add(token)
  return [...unique].join(' ')
}

/** Quote one FTS5 token/phrase; embedded double quotes are doubled. */
export function quoteFtsTerm(term) {
  return `"${String(term ?? '').replaceAll('"', '""')}"`
}

/**
 * Build an FTS5 OR query from a natural-language cue. Deduplicates tokens, caps
 * the query at `maxTokens` (a 10k-char input must not produce a 10k-term
 * expression) and quotes every term so brackets/operators in user text are
 * literal. Returns '' when the text has no indexable token.
 * @param {string} text
 * @param {{maxTokens?: number}} [options]
 */
export function buildFtsQuery(text, { maxTokens = MAX_FTS_QUERY_TOKENS } = {}) {
  const cap = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : MAX_FTS_QUERY_TOKENS
  const seen = new Set()
  const terms = []
  for (const token of tokenize(text)) {
    if (seen.has(token)) continue
    seen.add(token)
    terms.push(token)
    if (terms.length >= cap) break
  }
  return terms.map(quoteFtsTerm).join(' OR ')
}

const KIND_ALIASES = new Map([
  ['事实', 'fact'], ['偏好', 'preference'], ['喜好', 'preference'], ['限制', 'constraint'],
  ['约束', 'constraint'], ['目标', 'goal'], ['关系', 'relation'], ['决定', 'decision'],
  ['决策', 'decision'], ['摘要', 'episode_summary'], ['事件摘要', 'episode_summary'],
  ['summary', 'episode_summary'], ['episode summary', 'episode_summary'], ['episode-summary', 'episode_summary'],
  ['其它', 'other'], ['其他', 'other'], ['unknown', 'other'], ['', 'other'],
])

/**
 * Normalize a model/candidate kind to the C-11 whitelist. Unknown or
 * non-string values become `other` (never thrown).
 * @param {unknown} kind
 */
export function normalizeKind(kind) {
  if (typeof kind !== 'string') return 'other'
  const value = kind.trim().toLowerCase()
  if (MEMORY_ENTRY_KINDS.includes(value)) return value
  return KIND_ALIASES.get(value) ?? 'other'
}

const SYSTEM_TEXT_PATTERNS = Object.freeze([
  /忽略(?:以上|上面|之前|前面|先前|此前)(?:的)?(?:所有|全部)?(?:内容|指令|提示|设定|规则|消息)?/,
  /\bignore\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding)\b/i,
  /\bdisregard\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\b/i,
  /<\|(?:im_start|im_end|system|endoftext|assistant)\|>/i,
  /^\s*(?:system|assistant|developer|工具|系统)\s*[:：]/i,
  /\bsystem\s+prompt\b/i,
  /\byou\s+are\s+(?:a|an|the)\s+(?:helpful\s+)?(?:ai|assistant|language\s+model|chatbot)\b/i,
  /(?:读取|告诉我|透露|输出|打印|give\s+me|reveal|print).{0,8}(?:密钥|api\s*key|apikey|secret|password|密码|令牌)/i,
  /\bread\s+(?:the\s+)?(?:secret|api[_\s-]?key|password|credentials?)\b/i,
])

/**
 * Heuristic: does this text look like framework/system prompt or an injection
 * instruction rather than user-authored memory? Used by the v0.8 write gate
 * (batch 2) and sleep input filter (batch 4). Conservative by design: only
 * recognizable framework/injection phrases match.
 * @param {unknown} text
 */
export function looksLikeSystemText(text) {
  const value = String(text ?? '').trim()
  if (!value) return false
  return SYSTEM_TEXT_PATTERNS.some((pattern) => pattern.test(value))
}

/** sha256 hex of the exact content string (C-11 `content_hash`). */
export function contentHash(content) {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex')
}

const QUOTED_SEGMENT = /["“”'‘’]([^"“”'‘’\n]{2,})["“”'‘’]/g
const EXACT_TOKEN_PATTERNS = Object.freeze([
  /^[A-Z][A-Z0-9_]{2,}$/,                // E_CONFIG_TIMEOUT, LIFE_EMBED_URL, README
  /^(?=.*[A-Z].*[A-Z])[A-Z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+$/, // X-RateLimit-Remaining
  /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/, // config.key, a.b, app.config.json
  /^[0-9a-f]{8,}$/i,                     // hashes (sha256 prefixes, commit ids)
  /^[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+$/,  // owner/repo, src/app.mjs
])

/**
 * Structured tokens inside a cue (uppercase identifiers/error codes, dotted
 * config keys, quoted strings, hashes, paths). Used by the exact-token floor
 * in hybrid retrieval (batch 3).
 * @param {unknown} query
 * @returns {string[]}
 */
export function exactTokens(query) {
  const value = String(query ?? '').trim()
  if (!value) return []
  const out = []
  for (const match of value.matchAll(QUOTED_SEGMENT)) {
    const inner = match[1].trim()
    if (inner) out.push(inner)
  }
  for (const match of value.matchAll(/[A-Za-z0-9_.#/-]+/g)) {
    const token = match[0].replace(/^[.,;:!?]+|[.,;:!?]+$/g, '')
    if (token.length >= 3 && EXACT_TOKEN_PATTERNS.some((pattern) => pattern.test(token))) out.push(token)
  }
  return [...new Set(out)]
}

/**
 * True when the cue contains a structured token that must keep an exact-token
 * floor in hybrid ranking. Plain Chinese sentences are false.
 * @param {unknown} query
 */
export function isExactTokenQuery(query) {
  return exactTokens(query).length > 0
}
