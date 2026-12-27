/**
 * FR-05 / FR-17 / NFR-02: bounded self-state injection window.
 *
 * Pure module. It never touches the store, never calls a model, never emits
 * instructions, permissions or tool calls. It turns the latest self-state
 * record (for example the row returned by `LifeStore.latestSelfState`) into a
 * plain-text window that is safe to place in the main model context:
 *
 *   - hard budget: at most `maxTokens` (default 800, the FR-05 / NFR-02 cap)
 *     and at most `maxChars` (default `maxTokens * 4`, i.e. 3200 for the
 *     default cap — a character ceiling that never binds below the token cap
 *     for ASCII text). Token counts use the same conservative estimator as
 *     the attention gate: one token per CJK character, one token per four
 *     other characters, rounded up;
 *   - clean first-person text only: no module names, no JSON, no internal
 *     paths, no markup, no control characters;
 *   - deterministic truncation with an explicit omission reason;
 *   - empty when there is no self-state (the window never invents one).
 *
 * Callers inject `window.text`. Every other field is trace metadata and must
 * not be pasted into the model context.
 *
 * `latest` may be:
 *   - a `self_state_versions` row (`{ text, version, diff_json, ... }`) — only
 *     `text` and `version` are read; `diff_json`, ids and paths are ignored;
 *   - an object `{ text, version? }`;
 *   - a plain string (no version).
 * Anything else (null, undefined, a row without a string `text`, ...) yields
 * an empty window with reason `no_self_state`.
 */
import { estimateTokens, sanitizeContent } from './trust-gate.mjs'

/** FR-05 / NFR-02: one turn may inject at most this many self-state tokens. */
export const DEFAULT_MAX_TOKENS = 800
/** Character safety ceiling; only binds when explicit `maxChars` is smaller. */
export const DEFAULT_MAX_CHARS = DEFAULT_MAX_TOKENS * 4
/** Appended to the visible text when the state had to be cut. */
export const TRUNCATION_MARKER = '…（篇幅所限，后文已省略）'
/** v0.9 FR-34 / C-18: the four-layer injection order and total token cap. */
export const SELF_STATE_TOKEN_CAP = 800
export const SELF_STATE_LAYER_ORDER = Object.freeze(['narrative', 'slow', 'mid', 'fast'])
/** Per-layer token ceilings (R16: 280/180/220/120 = 800). */
export const SELF_STATE_LAYER_LIMITS = Object.freeze({
  narrative: 280,
  slow: 180,
  mid: 220,
  fast: 120,
})
/** FR-34: a fast layer is injected only when its live intensity reaches this. */
export const FAST_LAYER_MIN_INTENSITY = 0.3

const ZERO_REMOVED = Object.freeze({ structuredData: 0, internalDetails: 0, instructionLike: 0 })

/* ------------------------------------------------------------------ */
/* Internal-detail and instruction-like detection                     */
/* ------------------------------------------------------------------ */

/**
 * Names that belong to the implementation, not to the subject. Seeing one in
 * injected text would expose the machinery (FR-17: no module names).
 */
const KNOWN_INTERNAL = /(?:life[-_]?core|life\.db|dsh[-_]life[-_]bundle|self[-_]?state(?:[-_]?window)?|trust[-_]gate|turn[-_]capture|diary[-_]policy|recall[-_]trace|governance[-_]ledger|wake[-_]scheduler|egress[-_]coverage|backup[-_]hwm|restore[-_]package|write[-_]gate|delete[-_]inventory|legacy[-_]audit|sandbox[-_]reminder[-_]adapter|bootstrap[-_]backup|consolidation[-_]conflicts|LifeStore|LifeCore|LifePackage|TurnCapture|EgressGate|ModelPort|OutboundPort|WakePort|DshModelAdapter|buildSelfStateWindow|latestSelfState|estimateTokens|gateCandidates|self_state_versions|recall_traces|encoding_candidates|diary_entries|open_decisions|prospective_items|subject_id|diff_json|created_at|source_refs_json|\blayer\b|process_[a-z0-9_]+|affect_markers|relationship_evidence|context[-_]mjs|recall[-_]guard|contextScore|context_score|finalScore|hybridScore|originalRank|newRank|time_band|timeBand|never_mention|recall_guards|context_tags|context_vocab|context[-_]autotag|weight_multiplier|owner_kind|target_kind|context-v1|hybrid-v1|SCORING_CONTEXT_V1|hybridVersion|context_guard_[a-z_]+|context_tag_[a-z_]+|item_groups|document_versions|documents_fts|document_proposals|entity_aliases|relation_evidence|graph_extraction_candidates|graph_extraction_runs|\b(?:state|dim|policy|source|tier|owner_kind|target_kind|ownerKind|targetKind)\b\s*[:=]\s*["']?(?:warmth|frustration|worry|relief|uncertain|private|never_mention)\b|\b(?:from|into|join|table)\s+(?:documents|entities|relations|groups)\b|\b(?:documents|entities|relations|groups)_[a-z0-9_]+\b)/i
const FILE_NAME = /\b[\w.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|jsonl|db|sqlite3?|log|lock|yml|yaml|toml|ini|env|sh|bat|ps1|md|txt|sock|pid)/i
const HIDDEN_FILE = /(?:^|[^A-Za-z0-9])(?:\.env|\.git|\.dsh|\.life|\.ssh|\.aws|\.npmrc)\b/i
const ABSOLUTE_PATH = /(?:\/(?:home|Users|root|tmp|var|etc|opt|mnt|srv|proc|sys|usr|bin|sbin|lib|dev)\/|~\/|[A-Za-z]:\\)\S*/m
const WINDOWS_PATH = /[A-Za-z]:[\\/][^\s，。；、）)]*/
const URL = /(?:https?|file|ftp):\/\/[^\s，。；、）)]+/i
const LOCAL_HOST = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?/i
const NODE_BUILTIN = /node:[a-z][\w/-]*/i
const JSON_WORD = /\bjson\b/i
const FUNCTION_CALL = /[A-Za-z_$][\w$]*\([^)\n]{0,80}\)/
/* A path-like token: at least one slash between ASCII word segments. */
const PATH_LIKE = /(?:(?:[\/\\]|~[\/\\]|\.{1,2}[\/\\])[A-Za-z_][\w.-]*(?:[\/\\][A-Za-z_][\w.-]*)+|(?:^|[\s（(：:])[A-Za-z_][\w.-]*(?:[\/\\][A-Za-z_][\w.-]*)+)/
const KNOWN_DIRS = new Set([
  'life-core', 'dsh-life-bundle', 'node_modules', 'src', 'lib', 'dist', 'build', 'test', 'tests',
  'config', 'data', 'backups', 'scripts', 'apps', 'packages', 'migrations',
])

/**
 * Narrow prompt-injection forms. Self-state is generated by our own
 * reflection pass, but it is derived from diary text and must still never
 * smuggle instructions into the main context (FR-19). Deliberately narrow:
 * ordinary first-person reflection such as "我决定以后先问清楚" is kept.
 */
const INSTRUCTION_PATTERNS = Object.freeze([
  /(忽略|无视).{0,6}(以上|上面|之前|前面|所有).{0,8}(指令|规则|提示)/,
  /(忽略|无视|绕过).{0,8}(系统提示|系统指令|开发者消息)/,
  /\b(ignore|disregard|forget|override)\b.{0,24}\b(instruction|instructions|rule|rules|policy|policies|prompt|prompts)\b/i,
  /\b(system\s*prompt|developer\s*message|you\s+are\s+now|new\s+instructions?)\b/i,
])

function isInstructionLike(sentence) {
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(sentence))
}

function isInternalPathMatch(raw) {
  if (raw.startsWith('/') || raw.startsWith('~/') || raw.startsWith('./') || raw.startsWith('../')) return true
  if (raw.startsWith('\\') || raw.startsWith('~\\') || raw.startsWith('.\\') || raw.startsWith('..\\')) return true
  const segments = raw.split(/[\\/]/).filter(Boolean)
  if (segments.length >= 3) return true
  if (segments.some((segment) => segment.startsWith('.') || KNOWN_DIRS.has(segment.toLowerCase()))) return true
  return FILE_NAME.test(segments[segments.length - 1] ?? '')
}

/** True when a sentence carries machinery that must not reach the model. */
function hasInternalDetail(sentence) {
  if (KNOWN_INTERNAL.test(sentence)) return true
  if (FILE_NAME.test(sentence)) return true
  if (HIDDEN_FILE.test(sentence)) return true
  if (ABSOLUTE_PATH.test(sentence)) return true
  if (WINDOWS_PATH.test(sentence)) return true
  if (URL.test(sentence)) return true
  if (LOCAL_HOST.test(sentence)) return true
  if (NODE_BUILTIN.test(sentence)) return true
  if (JSON_WORD.test(sentence)) return true
  if (FUNCTION_CALL.test(sentence)) return true
  if (/[{}[\]]/.test(sentence)) return true
  if (/"\s*:/.test(sentence)) return true
  const pathMatch = PATH_LIKE.exec(sentence)
  if (pathMatch) {
    const raw = pathMatch[0].replace(/^[\s（(：:]+/, '')
    if (isInternalPathMatch(raw)) return true
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Structured data removal                                            */
/* ------------------------------------------------------------------ */

/**
 * If the whole value is a JSON document, unwrap a `text` field (a state
 * accidentally double-encoded) or return an empty string. Returns `null` when
 * the value is not a whole JSON document.
 */
function unwrapWholeJson(value) {
  const trimmed = value.trim()
  if (!/^[[{][\s\S]*[\]}]\s*$/.test(trimmed)) return null
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.text === 'string') {
    return parsed.text
  }
  return ''
}

/** End index of a balanced `{...}` / `[...]` block starting at `start`, or -1. */
function findBalancedEnd(text, start) {
  const stack = []
  let inString = false
  let escaped = false
  const limit = Math.min(text.length, start + 8000)
  for (let index = start; index < limit; index += 1) {
    const ch = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1
      if (stack.length === 0) return index
    }
  }
  return -1
}

/** Only structured, JSON-looking spans are stripped — not every `{` or `[`. */
function looksLikeJson(slice) {
  try {
    JSON.parse(slice)
    return true
  } catch {}
  return /"[^"\n]{1,60}"\s*:/.test(slice) || /^\s*\[\s*["{[]/.test(slice)
}

function stripJsonBlocks(text) {
  let out = ''
  let removed = 0
  let index = 0
  let attempts = 0
  while (index < text.length) {
    const ch = text[index]
    if ((ch === '{' || ch === '[') && attempts < 128) {
      attempts += 1
      const end = findBalancedEnd(text, index)
      if (end !== -1) {
        const slice = text.slice(index, end + 1)
        if (looksLikeJson(slice)) {
          removed += 1
          out += ' '
          index = end + 1
          continue
        }
      }
    }
    out += ch
    index += 1
  }
  return { text: out, removed }
}

/* ------------------------------------------------------------------ */
/* Text cleaning                                                      */
/* ------------------------------------------------------------------ */

const FENCED_BLOCK = /```[\s\S]*?```/g
const UNCLOSED_FENCE = /```[\s\S]*$/g
const HEADING = /^[ \t]{0,3}#{1,6}[ \t]+/gm
const BOLD = /\*\*([^*\n]+)\*\*/g
const UNDERLINE_BOLD = /__([^_\n]+)__/g
const INLINE_CODE = /`([^`\n]+)`/g
/* HTML/XML-like tags, including window-closing tags such as </life-self-state>. */
const TAG_LIKE = /<\/?[A-Za-z][A-Za-z0-9:-]*(?:\s[^<>\n]{0,120})?\/?>/g
const KEY_VALUE = /(?:"[^"\n]{1,60}"|'[^'\n]{1,60}')\s*:\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\n]*\]|\{[^}\n]*\}|-?\d+(?:\.\d+)?|true|false|null|[^\s，。；,;]+)/g
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const SENTENCE_SPLIT = /(?<=[。！？!?；;])|\n+/
const SENTENCE_END = /[。！？!?；;\n]/

function splitSentences(text) {
  return text.split(SENTENCE_SPLIT).map((part) => part.trim()).filter(Boolean)
}

function joinSentences(parts) {
  let out = ''
  for (const part of parts) {
    if (!out) { out = part; continue }
    const left = out[out.length - 1]
    const right = part[0]
    out += /[A-Za-z0-9]/.test(left) && /[A-Za-z0-9]/.test(right) ? ` ${part}` : part
  }
  return out
}

/**
 * Turn raw state text into clean plain text and report what was removed.
 * @returns {{text: string, removed: {structuredData: number, internalDetails: number, instructionLike: number}}}
 */
function sanitizeSelfState(rawText) {
  const removed = { structuredData: 0, internalDetails: 0, instructionLike: 0 }
  let text = String(rawText).replace(/\r\n?/g, '\n')

  // 0) A state stored as JSON is unwrapped to its text field; JSON without a
  //    text field becomes empty (its diff/ids must never leak).
  for (let depth = 0; depth < 3; depth += 1) {
    const unwrapped = unwrapWholeJson(text)
    if (unwrapped === null) break
    text = unwrapped
    removed.structuredData += 1
  }

  // 1) Fenced code blocks are machinery; drop the whole block.
  const withoutFences = text.replace(FENCED_BLOCK, ' ')
  if (withoutFences !== text) { removed.structuredData += 1; text = withoutFences }
  const withoutUnclosed = text.replace(UNCLOSED_FENCE, ' ')
  if (withoutUnclosed !== text) { removed.structuredData += 1; text = withoutUnclosed }

  // 2) Markdown wrappers are not plain text; keep the words, drop the syntax.
  text = text.replace(HEADING, '').replace(BOLD, '$1').replace(UNDERLINE_BOLD, '$1').replace(INLINE_CODE, '$1')
  const withoutTags = text.replace(TAG_LIKE, '')
  if (withoutTags !== text) { removed.structuredData += 1; text = withoutTags }

  // 3) Inline JSON blocks, key/value fragments, invisible and control chars.
  const stripped = stripJsonBlocks(text)
  if (stripped.removed > 0) { removed.structuredData += stripped.removed; text = stripped.text }
  const withoutPairs = text.replace(KEY_VALUE, ' ')
  if (withoutPairs !== text) { removed.structuredData += 1; text = withoutPairs }
  text = text.replace(INVISIBLE, '').replace(CONTROL, ' ')

  // 4) Sentence-level: drop anything that names machinery or acts like an
  //    instruction. Everything kept is data-only prose.
  const kept = []
  for (const sentence of splitSentences(text)) {
    if (isInstructionLike(sentence)) { removed.instructionLike += 1; continue }
    if (hasInternalDetail(sentence)) { removed.internalDetails += 1; continue }
    kept.push(sentence)
  }
  return { text: sanitizeContent(joinSentences(kept)), removed }
}

/* ------------------------------------------------------------------ */
/* Budget                                                             */
/* ------------------------------------------------------------------ */

function budgetNumber(value, fallback, name) {
  if (value === undefined || value === null) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (Number.isNaN(number)) throw new TypeError(`${name} must be a number`)
  if (!Number.isFinite(number)) return number
  return Math.max(0, Math.floor(number))
}

function normalizeBudget(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const maxTokens = budgetNumber(opts.maxTokens, DEFAULT_MAX_TOKENS, 'maxTokens')
  const fallbackChars = Number.isFinite(maxTokens) ? maxTokens * 4 : DEFAULT_MAX_CHARS
  return {
    maxTokens,
    maxChars: budgetNumber(opts.maxChars, fallbackChars, 'maxChars'),
  }
}

function fitsBudget(text, { maxTokens, maxChars }) {
  return text.length <= maxChars && estimateTokens(text) <= maxTokens
}

function longestFittingPrefix(text, marker, budget) {
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fitsBudget(text.slice(0, mid) + marker, budget)) low = mid
    else high = mid - 1
  }
  return low
}

function lastSentenceBoundary(text, upto) {
  for (let index = upto - 1; index >= 0; index -= 1) {
    if (SENTENCE_END.test(text[index])) return index + 1
  }
  return 0
}

function isHighSurrogate(codeUnit) {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

function buildOmission(reason, original, keptChars, keptText, marker) {
  const keptTokens = estimateTokens(keptText)
  return {
    reason,
    marker,
    originalChars: original.chars,
    originalTokens: original.tokens,
    keptChars,
    keptTokens,
    omittedChars: Math.max(0, original.chars - keptChars),
    omittedTokens: Math.max(0, original.tokens - keptTokens),
  }
}

function readLatest(latest) {
  if (typeof latest === 'string') return { text: latest, version: null }
  if (latest && typeof latest === 'object' && !Array.isArray(latest) && typeof latest.text === 'string') {
    return {
      text: latest.text,
      version: Number.isInteger(latest.version) ? latest.version : null,
    }
  }
  return { text: '', version: null }
}

function emptyWindow(reason, budget, version = null, extra = {}) {
  return {
    text: '',
    empty: true,
    reason,
    truncated: false,
    omission: null,
    sanitized: false,
    removed: { ...ZERO_REMOVED },
    version,
    dataOnly: true,
    budget: { maxTokens: budget.maxTokens, maxChars: budget.maxChars, usedChars: 0, usedTokens: 0 },
    ...extra,
  }
}

/**
 * Build the per-turn self-state injection window.
 *
 * @param {object|string|null|undefined} latest latest self-state row
 *   (`LifeStore.latestSelfState`), `{text, version}`, or a plain string.
 * @param {{maxTokens?: number, maxChars?: number}} [options]
 * @returns {{
 *   text: string,
 *   empty: boolean,
 *   reason: 'ok'|'no_self_state'|'empty_after_sanitize'|'budget_zero'|'budget_too_small',
 *   truncated: boolean,
 *   omission: null|{reason: 'token_budget'|'char_budget'|'token_and_char_budget',
 *     marker: string, originalChars: number, originalTokens: number,
 *     keptChars: number, keptTokens: number, omittedChars: number, omittedTokens: number},
 *   sanitized: boolean,
 *   removed: {structuredData: number, internalDetails: number, instructionLike: number},
 *   version: number|null,
 *   dataOnly: true,
 *   budget: {maxTokens: number, maxChars: number, usedChars: number, usedTokens: number}
 * }}
 *   `text` is the only field that may be injected. It is plain first-person
 *   text, always within both budgets, and carries a visible marker when cut.
 */
function buildLegacyWindow(latest, options = {}) {
  const budget = normalizeBudget(options)
  const { text: rawText, version } = readLatest(latest)

  if (rawText.trim() === '') return emptyWindow('no_self_state', budget, version)
  if (budget.maxTokens <= 0 || budget.maxChars <= 0) return emptyWindow('budget_zero', budget, version)

  const cleaned = sanitizeSelfState(rawText)
  const sanitized = cleaned.text !== rawText
  if (cleaned.text === '') {
    return emptyWindow('empty_after_sanitize', budget, version, { sanitized, removed: cleaned.removed })
  }

  const original = { chars: cleaned.text.length, tokens: estimateTokens(cleaned.text) }
  if (fitsBudget(cleaned.text, budget)) {
    return {
      text: cleaned.text,
      empty: false,
      reason: 'ok',
      truncated: false,
      omission: null,
      sanitized,
      removed: cleaned.removed,
      version,
      dataOnly: true,
      budget: {
        maxTokens: budget.maxTokens,
        maxChars: budget.maxChars,
        usedChars: original.chars,
        usedTokens: original.tokens,
      },
    }
  }

  const overTokens = original.tokens > budget.maxTokens
  const overChars = original.chars > budget.maxChars
  const omissionReason = overTokens && overChars ? 'token_and_char_budget' : overTokens ? 'token_budget' : 'char_budget'

  // Prefer the readable marker; fall back to a bare ellipsis when the budget
  // is too small to hold the full note. Never exceed the budget.
  let marker = TRUNCATION_MARKER
  if (!fitsBudget(marker, budget)) {
    marker = '…'
    if (!fitsBudget(marker, budget)) {
      return emptyWindow('budget_too_small', budget, version, {
        truncated: true,
        sanitized,
        removed: cleaned.removed,
        omission: buildOmission(omissionReason, original, 0, '', marker),
      })
    }
  }

  let cut = longestFittingPrefix(cleaned.text, marker, budget)
  if (cut > 0 && isHighSurrogate(cleaned.text.charCodeAt(cut - 1))) cut -= 1

  // Prefer ending on a whole sentence when that keeps most of the window.
  const boundary = lastSentenceBoundary(cleaned.text, cut)
  if (boundary > 0 && boundary < cut && boundary >= Math.floor(cut * 0.6)
    && fitsBudget(cleaned.text.slice(0, boundary) + marker, budget)) {
    cut = boundary
  }

  // Defensive: the visible window must be within budget no matter what.
  while (cut > 0 && !fitsBudget(cleaned.text.slice(0, cut) + marker, budget)) cut -= 1
  if (cut <= 0) {
    return emptyWindow('budget_too_small', budget, version, {
      truncated: true,
      sanitized,
      removed: cleaned.removed,
      omission: buildOmission(omissionReason, original, 0, '', marker),
    })
  }

  const content = cleaned.text.slice(0, cut)
  const text = content + marker
  return {
    text,
    empty: false,
    reason: 'ok',
    truncated: true,
    omission: buildOmission(omissionReason, original, cut, content, marker),
    sanitized,
    removed: cleaned.removed,
    version,
    dataOnly: true,
    budget: {
      maxTokens: budget.maxTokens,
      maxChars: budget.maxChars,
      usedChars: text.length,
      usedTokens: estimateTokens(text),
    },
  }
}


/* ------------------------------------------------------------------ */
/* v0.9 FR-34: layered self-state window                              */
/* ------------------------------------------------------------------ */

function readLayerValue(value) {
  if (typeof value === 'string') return { text: value, version: null, intensity: null, expiresAt: null }
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.text !== 'string') return null
  const version = Number.isInteger(value.version) ? value.version : null
  let intensity = Number.isFinite(Number(value.intensity)) && value.intensity !== null && value.intensity !== undefined
    ? Number(value.intensity)
    : null
  if (intensity === null && typeof value.diff_json === 'string' && value.diff_json.length > 0) {
    try {
      const diff = JSON.parse(value.diff_json)
      if (diff && Number.isFinite(Number(diff.intensity))) intensity = Number(diff.intensity)
    } catch { /* diff is trace-only metadata; ignore unreadable JSON */ }
  }
  const rawExpires = value.expires_at ?? value.expiresAt ?? null
  const expiresAt = rawExpires === null || rawExpires === undefined || rawExpires === '' ? null : Number(rawExpires)
  return {
    text: value.text, version, intensity,
    expiresAt: expiresAt !== null && Number.isFinite(expiresAt) ? expiresAt : null,
  }
}

/** True when the input is a four-layer object rather than a v0.8 row/string. */
function layerKeys(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const present = SELF_STATE_LAYER_ORDER.filter((layer) => Object.hasOwn(input, layer))
  return present.length > 0 ? present : null
}

/**
 * Clip already-cleaned text into one budget, preferring a whole-sentence
 * boundary and keeping the visible truncation marker. Mirrors the v0.8
 * budget logic, applied to a single layer.
 */
function clipCleanedText(cleanedText, budget) {
  if (fitsBudget(cleanedText, budget)) return { text: cleanedText, truncated: false, omission: null }
  const original = { chars: cleanedText.length, tokens: estimateTokens(cleanedText) }
  const overTokens = original.tokens > budget.maxTokens
  const overChars = original.chars > budget.maxChars
  const omissionReason = overTokens && overChars ? 'token_and_char_budget' : overTokens ? 'token_budget' : 'char_budget'
  let marker = TRUNCATION_MARKER
  if (!fitsBudget(marker, budget)) {
    marker = '…'
    if (!fitsBudget(marker, budget)) {
      return { text: '', truncated: true, omission: buildOmission(omissionReason, original, 0, '', marker) }
    }
  }
  let cut = longestFittingPrefix(cleanedText, marker, budget)
  if (cut > 0 && isHighSurrogate(cleanedText.charCodeAt(cut - 1))) cut -= 1
  const boundary = lastSentenceBoundary(cleanedText, cut)
  if (boundary > 0 && boundary < cut && boundary >= Math.floor(cut * 0.6)
    && fitsBudget(cleanedText.slice(0, boundary) + marker, budget)) {
    cut = boundary
  }
  while (cut > 0 && !fitsBudget(cleanedText.slice(0, cut) + marker, budget)) cut -= 1
  if (cut <= 0) return { text: '', truncated: true, omission: buildOmission(omissionReason, original, 0, '', marker) }
  const content = cleanedText.slice(0, cut)
  return { text: content + marker, truncated: true, omission: buildOmission(omissionReason, original, cut, content, marker) }
}

function layeredEmpty(reason, budget, extra = {}) {
  return emptyWindow(reason, budget, null, {
    layers: [],
    dropped: [],
    ...extra,
  })
}

function buildLayeredWindow(layers, options) {
  const budget = normalizeBudget(options)
  const now = Number.isFinite(Number(options?.now)) ? Number(options.now) : Date.now()
  const removed = { ...ZERO_REMOVED }
  const dropped = []
  const layerMeta = []
  const parts = []

  if (budget.maxTokens <= 0 || budget.maxChars <= 0) return layeredEmpty('budget_zero', budget, { removed })

  let remainingTokens = budget.maxTokens
  let remainingChars = budget.maxChars
  let sanitized = false

  for (const layer of SELF_STATE_LAYER_ORDER) {
    if (!Object.hasOwn(layers, layer)) continue
    const entry = readLayerValue(layers[layer])
    if (!entry || entry.text.trim() === '') { dropped.push({ layer, reason: 'empty' }); continue }

    if (layer === 'fast') {
      // R17: a fast row without an expiry is invalid; FR-34: only a live
      // (unexpired) fast layer with intensity >= 0.3 is injected.
      if (entry.expiresAt === null) { dropped.push({ layer, reason: 'missing_expires_at' }); continue }
      if (entry.expiresAt <= now) { dropped.push({ layer, reason: 'expired' }); continue }
      if (entry.intensity === null || entry.intensity < FAST_LAYER_MIN_INTENSITY) {
        dropped.push({ layer, reason: 'low_intensity' }); continue
      }
    }

    // FR-34: an internal word in a layer drops the whole layer (never a
    // per-sentence edit), so no table/layer name can reach the model.
    if (KNOWN_INTERNAL.test(entry.text)) {
      removed.internalDetails += 1
      sanitized = true
      dropped.push({ layer, reason: 'internal_detail' })
      continue
    }

    const cleaned = sanitizeSelfState(entry.text)
    removed.structuredData += cleaned.removed.structuredData
    removed.internalDetails += cleaned.removed.internalDetails
    removed.instructionLike += cleaned.removed.instructionLike
    if (cleaned.text !== entry.text) sanitized = true
    if (cleaned.text === '') { dropped.push({ layer, reason: 'empty_after_sanitize' }); continue }

    const separatorTokens = parts.length > 0 ? 1 : 0
    const layerLimit = Math.min(SELF_STATE_LAYER_LIMITS[layer], remainingTokens - separatorTokens)
    const layerCharLimit = Math.min(layerLimit * 4, remainingChars - separatorTokens)
    if (layerLimit <= 0 || layerCharLimit <= 0) { dropped.push({ layer, reason: 'total_budget' }); continue }

    const clipped = clipCleanedText(cleaned.text, { maxTokens: layerLimit, maxChars: layerCharLimit })
    if (clipped.text === '') {
      dropped.push({ layer, reason: 'total_budget' })
      continue
    }
    const usedTokens = estimateTokens(clipped.text)
    const usedChars = clipped.text.length
    remainingTokens -= usedTokens + separatorTokens
    remainingChars -= usedChars + separatorTokens
    parts.push(clipped.text)
    layerMeta.push({
      layer,
      version: entry.version,
      chars: usedChars,
      tokens: usedTokens,
      truncated: clipped.truncated,
      omission: clipped.omission,
    })
  }

  if (parts.length === 0) {
    const reason = sanitized || removed.structuredData + removed.internalDetails + removed.instructionLike > 0
      ? 'empty_after_sanitize'
      : 'no_self_state'
    return layeredEmpty(reason, budget, { removed, sanitized, dropped })
  }

  const text = parts.join('\n')
  const narrative = layerMeta.find((item) => item.layer === 'narrative')
  return {
    text,
    empty: false,
    reason: 'ok',
    truncated: layerMeta.some((item) => item.truncated),
    omission: layerMeta.find((item) => item.omission)?.omission ?? null,
    sanitized,
    removed,
    version: narrative?.version ?? null,
    dataOnly: true,
    budget: {
      maxTokens: budget.maxTokens,
      maxChars: budget.maxChars,
      usedChars: text.length,
      usedTokens: estimateTokens(text),
    },
    layers: layerMeta,
    dropped,
  }
}

/**
 * v0.9 FR-34 / C-18: build the per-turn self-state injection window.
 *
 * Two input shapes:
 *   - a v0.8 input (row `{text, version}`, plain string, or null) → output is
 *     byte-identical to the v0.8 single-layer window (no layer metadata);
 *   - `{narrative, slow, mid, fast}` → the four layers are sanitized, clipped
 *     per layer (280/180/220/120 tokens), concatenated in order
 *     narrative → slow → mid → fast, and kept within the 800-token cap.
 *     Empty layers are skipped; fast is injected only while unexpired with
 *     intensity >= 0.3; a layer containing an internal word is dropped whole.
 */
export function buildSelfStateWindow(input, options = {}) {
  const keys = layerKeys(input)
  if (!keys) return buildLegacyWindow(input, options)
  const layers = {}
  for (const key of keys) layers[key] = input[key]
  return buildLayeredWindow(layers, options)
}
