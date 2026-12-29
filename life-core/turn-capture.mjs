/**
 * Turn-level capture — implementation doc §5.2 (`prePersistPolicy(turn,
 * toolCalls?)` -> bounded `units`) and overall design §3.1 step 4.
 *
 * Pure module: it takes the events of ONE turn and returns bounded,
 * deterministic, idempotent turn units. It never opens a database, never
 * imports DSH, never calls a model and never executes anything found in the
 * captured content. Every unit carries a C-10 SourceEnvelope (origin, trust,
 * sensitivity, scope, content hash) created by `trust-gate.mjs`.
 *
 * Input events follow DSH `session/event` shapes (`{type, seq, time, data}`):
 *   - `turn/start` / `turn/end`   boundaries (optional but recommended)
 *   - `user/message`              data = UserMessage (content blocks)
 *   - `assistant/message`         data = {turn, step, message}
 *   - `tool/call`                 data = {turn, step, callId, name, arguments}
 *   - `tool/result`               data = {turn, step, message, error?, meta?}
 *
 * Output units map directly onto `LifeStore.appendEpisode` rows (id,
 * subjectId, sessionId, turnId, seq, kind, role, content, sourceId, createdAt)
 * plus `envelope`. Callers persist with:
 *   store.addSource(toSourceRow(unit)); store.appendEpisode(toEpisodeRow(unit))
 * and run the whole turn in one single-writer transaction.
 *
 * Policy notes (documented assumptions):
 *   - Tool results are never `disabled`. Small outputs are kept verbatim;
 *     large outputs keep a bounded head+tail plus a truncation marker; when a
 *     turn has more tool results than the detail budget, the rest go into one
 *     compact summary unit (name, callId, status, size, hash) and, if even
 *     that list is full, a digest line. Metadata is always hashed in
 *     `stats.toolDigest`.
 *   - Explicit labels only for privacy: `[local_only]` / `<local_only>` /
 *     `【local_only】` and `[third_party_sensitive]` / `【第三方敏感】` /
 *     `[第三方敏感]` quarantine the message (metadata + hash, no content).
 *     `[sensitive]` / `【敏感】` raises envelope sensitivity.
 *   - Known credential patterns (provider keys, private keys, bearer tokens,
 *     `password=...`) are redacted in place and mark the unit `sensitive`.
 *     This is a best-effort rule set, not a claim to detect all private data
 *     (FR-15).
 *   - Injected harness context (`<system-reminder>`, `<life-recall>`,
 *     `<life-prospective>`, `<life-first-day>`, `<life-recovery>`,
 *     `<goal_round>`, `[METER`, ...) is dropped before it can become a user
 *     unit; the drop is recorded as metadata.
 *   - One completed turn should be captured once. Unit ids are deterministic
 *     (`session:turn:<turn>:<role>:<seq>`), so re-delivering the same
 *     turn/end or replaying the same events yields identical units and
 *     `appendEpisode` ignores duplicates. Progressive mid-turn capture is not
 *     supported for merged units (ids are based on the first contributing
 *     seq); call at turn end.
 */
import { createHash } from 'node:crypto'
import { createEnvelope } from './trust-gate.mjs'

export const TURN_CAPTURE_VERSION = 1

export const UNIT_KINDS = Object.freeze({
  USER: 'turn_user',
  ASSISTANT: 'turn_assistant',
  TOOL: 'turn_tool',
  TOOL_SUMMARY: 'turn_tool_summary',
})

/** Raw budget knobs; every value is a count of JS string code units unless noted. */
export const DEFAULT_BUDGET = Object.freeze({
  maxUnits: 12,
  maxTurnChars: 12000,
  maxUserChars: 3000,
  maxAssistantChars: 5000,
  maxToolChars: 3000,
  maxToolResultChars: 800,
  maxToolCallArgsChars: 200,
  maxToolUnits: 4,
  maxOverflowItems: 24,
  maxDroppedRefs: 20,
  maxQuarantineRefs: 20,
})

/** Local sandbox tools are agent-authored; everything else is untrusted. */
export const DEFAULT_TRUSTED_TOOLS = Object.freeze(['life_note', 'life_todo', 'life_reminder'])

/** Harness-injected user text that must never become a user memory unit. */
export const NOISE_PREFIXES = Object.freeze([
  '<system-reminder>',
  '<life-recall>',
  '<life-prospective>',
  '<life-first-day>',
  '<life-recovery>',
  '<goal_round>',
  '[V4.1-Flash State Anchor',
  '[Turn Delivery Gate]',
  '[METER',
  'You have made a run of tool calls',
  '[TEST]',
  'Agent lead sent a message',
  '<life-identity>',
  '<life-identity-image>',
  '<life-initiative>',
  '<life-tone>',
  '<life-relations>',
  'Agent Teams is available',
  'Background subagent ',
  'This is an automatically generated checkpoint',
  'MNEMON RUNTIME MEMORY SNAPSHOT',
  '[MNEMON]',
  '[SCHEDULE REMINDER BATCH]',
  '<goal_complete>',
])

/** Host/agent chatter that is not a plain prefix (regex). */
export const NOISE_PATTERNS = Object.freeze([
  /^Agent\s+\S[^\n]*\s+sent a message[:：]/i,
])

// v2.14.0: DSH can append this banner after real user text ("继续\n\nAgent Teams is available…").
const HOST_BANNER_SUFFIX = 'Agent Teams is available in this session.'
function stripHostBanner(text) {
  const source = String(text ?? '')
  const index = source.indexOf(HOST_BANNER_SUFFIX)
  if (index < 0) return source
  return source.slice(0, index).replace(/\s+$/, '')
}

const DEFAULT_TRUNCATION_MARKER = '\n…[已截断]…\n'
const SENSITIVITY_RANK = Object.freeze({ normal: 0, sensitive: 1, local_only: 2 })

const LOCAL_ONLY_MARKER = /\[\s*local[_ -]?only\s*\]|<\s*\/?\s*local[_ -]?only\s*>|【\s*local[_ -]?only\s*】|^\s*local[_ -]?only\s*[:：]/i
const THIRD_PARTY_MARKER = /\[\s*third[_ -]?party(?:[_ -]?sensitive)?\s*\]|<\s*\/?\s*third[_ -]?party(?:[_ -]?sensitive)?\s*>|【\s*第三方敏感\s*】|\[\s*第三方敏感\s*\]|^\s*third[_ -]?party(?:[_ -]?sensitive)?\s*[:：]/i
const SENSITIVE_MARKER = /\[\s*sensitive\s*\]|<\s*\/?\s*sensitive\s*>|【\s*敏感\s*】|\[\s*敏感\s*\]|^\s*sensitive\s*[:：]/i

/** Known-secret rules. A best-effort MVP filter, not a privacy classifier. */
const SECRET_PATTERNS = Object.freeze([
  {
    label: 'private_key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:private_key]',
  },
  { label: 'api_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replace: () => '[REDACTED:api_key]' },
  { label: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replace: () => '[REDACTED:github_token]' },
  { label: 'aws_key', re: /\bAKIA[0-9A-Z]{16}\b/g, replace: () => '[REDACTED:aws_key]' },
  { label: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: () => '[REDACTED:slack_token]' },
  { label: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, replace: () => 'Bearer [REDACTED:bearer]' },
  {
    label: 'credential',
    re: /\b([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_]*)\s*[:=]\s*(['"]?)([^\s'"，,;\[\]]{8,})\2/gi,
    replace: (match, key) => `${key}=[REDACTED:credential]`,
  },
  {
    label: 'credential',
    re: /(密码|口令|密钥)\s*[:：]\s*(['"]?)([^\s'"，,;\[\]]{6,})\2/g,
    replace: (match, key) => `${key}：[REDACTED:credential]`,
  },
  { label: 'url_credentials', re: /\/\/[^/\s:@]+:[^/\s@]+@/g, replace: () => '//[REDACTED:credential]@' },
])

export class TurnCaptureError extends Error {
  constructor(message, code = 'TURN_CAPTURE_ERROR') {
    super(message)
    this.name = 'TurnCaptureError'
    this.code = code
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function hashValue(value) {
  return `sha256:${sha256Hex(value)}`
}

function toFiniteNumber(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function toIdString(value) {
  if (value == null) return null
  const text = String(value)
  return text.length > 0 ? text : null
}

function normalizeTurnId(value) {
  const text = toIdString(value)
  return text == null ? null : text
}

function safeJson(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value ?? null) } catch { return String(value) }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function maxSensitivity(values) {
  let result = 'normal'
  for (const value of values ?? []) {
    if ((SENSITIVITY_RANK[value] ?? 0) > (SENSITIVITY_RANK[result] ?? 0)) result = value
  }
  return result
}

function compareSeq(a, b) {
  const left = Number.isFinite(a) ? a : Number.POSITIVE_INFINITY
  const right = Number.isFinite(b) ? b : Number.POSITIVE_INFINITY
  if (left === right) return 0
  return left < right ? -1 : 1
}

/** Plain code-unit clipping without a marker (used for ids / headers). */
function clipText(value, limit) {
  const text = String(value ?? '')
  const cap = Math.max(0, Math.floor(limit))
  if (text.length <= cap) return text
  return text.slice(0, cap)
}

/**
 * Middle truncation: keeps the head and the tail inside `maxChars`
 * (including the marker). Returns the original length so callers can record
 * how much was actually captured.
 */
export function truncateMiddle(input, maxChars, marker = DEFAULT_TRUNCATION_MARKER) {
  const text = String(input ?? '')
  const cap = Number.isFinite(Number(maxChars)) ? Math.max(0, Math.floor(Number(maxChars))) : 0
  const originalChars = text.length
  if (cap <= 0) return { text: '', truncated: originalChars > 0, originalChars }
  if (originalChars <= cap) return { text, truncated: false, originalChars }
  const note = String(marker)
  if (cap <= note.length + 2) return { text: text.slice(0, cap), truncated: true, originalChars }
  const available = cap - note.length
  const headLength = Math.ceil(available * 0.6)
  const tailLength = available - headLength
  let head = text.slice(0, headLength)
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1)
  let tail = text.slice(originalChars - tailLength)
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1)
  return { text: `${head}${note}${tail}`, truncated: true, originalChars }
}

/**
 * Block types that are protocol/control data rather than captured content.
 * `reasoning` is deliberately not persisted; tool calls are captured from
 * their own `tool/call` events with name + arguments.
 */
const NON_CONTENT_BLOCK_TYPES = new Set(['reasoning', 'thinking', 'tool-call', 'tool-addition', 'tool-removal'])

/**
 * Extract text blocks and non-text block counts from a DSH message, a content
 * block array or a plain string. Attachments (image/file/unknown blocks)
 * become a small placeholder so their presence is remembered without
 * persisting the bytes; control blocks are ignored.
 */
export function extractMessageText(input) {
  const content = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input
      : input?.content
  if (typeof content === 'string') return { text: content, nonText: [] }
  if (!Array.isArray(content)) return { text: '', nonText: [] }
  const texts = []
  const counts = new Map()
  for (const block of content) {
    if (block == null) continue
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else if (NON_CONTENT_BLOCK_TYPES.has(block.type)) continue
    else {
      const type = String(block.type ?? 'unknown')
      counts.set(type, (counts.get(type) ?? 0) + 1)
    }
  }
  return {
    text: texts.join('\n'),
    nonText: [...counts.entries()].map(([type, count]) => ({ type, count })),
  }
}

function composeContent({ text, nonText }) {
  const parts = []
  if (text) parts.push(text)
  if (nonText && nonText.length > 0) {
    parts.push(`[非文本: ${nonText.map(({ type, count }) => `${type}×${count}`).join(', ')}]`)
  }
  return parts.join('\n')
}

/** Explicit-label detection. Bare words such as "local_only" do not match. */
export function detectSensitivityMarker(text) {
  const value = String(text ?? '')
  if (LOCAL_ONLY_MARKER.test(value)) return 'local_only'
  if (THIRD_PARTY_MARKER.test(value)) return 'third_party_sensitive'
  if (SENSITIVE_MARKER.test(value)) return 'sensitive'
  return null
}

/** Redact known credential patterns in place. Never throws on odd input. */
export function redactSecrets(input) {
  let text = String(input ?? '')
  let count = 0
  const labels = new Set()
  for (const pattern of SECRET_PATTERNS) {
    pattern.re.lastIndex = 0
    text = text.replace(pattern.re, (...args) => {
      count += 1
      labels.add(pattern.label)
      return typeof pattern.replace === 'function' ? pattern.replace(...args) : pattern.replace
    })
  }
  return { text, redacted: count > 0, count, labels: [...labels] }
}

function resolveBudget(input) {
  const budget = { ...DEFAULT_BUDGET }
  if (input && typeof input === 'object') {
    for (const key of Object.keys(DEFAULT_BUDGET)) {
      const value = toFiniteNumber(input[key])
      if (value != null) budget[key] = Math.max(0, Math.floor(value))
    }
  }
  return budget
}

function resolveNow(now) {
  if (typeof now === 'function') {
    const value = Number(now())
    return Number.isFinite(value) ? value : Date.now()
  }
  const value = toFiniteNumber(now)
  return value != null ? value : Date.now()
}

function isNoiseText(text, prefixes) {
  const trimmed = String(text ?? '').trimStart()
  if (!trimmed) return false
  if (prefixes.some((prefix) => prefix && trimmed.startsWith(prefix))) return true
  return NOISE_PATTERNS.some((pattern) => pattern.test(trimmed))
}

function makeEnvelope({ unitId, content, originType, trustLevel, sensitivity, capturedAt, scope, relationshipScope, expiresAt }) {
  return createEnvelope({
    id: `se:${unitId}`,
    content_ref: unitId,
    content,
    origin_type: originType,
    trust_level: trustLevel,
    sensitivity,
    scope,
    relationship_scope: relationshipScope,
    captured_at: capturedAt,
    expires_at: expiresAt ?? null,
    derived_from: [],
    conflict_ref: [],
  }, { now: capturedAt })
}

/**
 * Convert a unit (or a bare envelope) into a `LifeStore.addSource` row.
 * The store's columns are sourceKind/trust/sensitivity/scope/expiresAt/meta;
 * C-10 names are kept in `meta`.
 */
export function toSourceRow(input) {
  const envelope = input && typeof input === 'object' && input.envelope && typeof input.envelope === 'object'
    ? input.envelope
    : input
  if (!envelope || typeof envelope !== 'object') throw new TypeError('toSourceRow: envelope is required')
  return {
    id: envelope.id,
    sourceKind: envelope.origin_type,
    trust: envelope.trust_level,
    sensitivity: envelope.sensitivity,
    scope: envelope.scope,
    expiresAt: envelope.expires_at ?? null,
    meta: {
      content_ref: envelope.content_ref ?? null,
      content_hash: envelope.content_hash ?? null,
      relationship_scope: envelope.relationship_scope ?? null,
      envelope_hash: envelope.envelope_hash ?? null,
      captured_at: envelope.captured_at ?? null,
      derived_from: envelope.derived_from ?? [],
      conflict_ref: envelope.conflict_ref ?? [],
    },
  }
}

/** Convert a unit into a `LifeStore.appendEpisode` row. */
export function toEpisodeRow(unit) {
  if (!unit || typeof unit !== 'object') throw new TypeError('toEpisodeRow: unit is required')
  return {
    id: unit.id,
    subjectId: unit.subjectId,
    sessionId: unit.sessionId ?? null,
    turnId: unit.turnId ?? null,
    seq: Number.isFinite(unit.seq) ? unit.seq : null,
    kind: unit.kind,
    role: unit.role,
    content: unit.content,
    sourceId: unit.sourceId ?? null,
    createdAt: unit.createdAt,
  }
}

function buildToolContent(item, cap, { includeToolArgs, maxArgsChars }) {
  const max = Math.max(0, Math.floor(cap))
  const originalChars = (item.originalArgsChars ?? 0) + (item.originalResultChars ?? 0)
  if (max <= 0) return { content: '', truncated: originalChars > 0, originalChars }

  const status = !item.hasResult
    ? 'no result'
    : item.isError
      ? `error${item.errorCode ? `(${clipText(item.errorCode, 40)})` : ''}`
      : 'ok'
  const header = `[tool:${clipText(item.name || 'tool', 40)}${item.callId ? ` #${clipText(item.callId, 60)}` : ''}] ${status}`
  const lines = [header]
  let used = header.length
  let truncated = false

  if (includeToolArgs && item.argsText) {
    const room = Math.max(0, max - used - 1)
    const argCap = Math.min(maxArgsChars, Math.floor(room * 0.3))
    if (argCap > 0) {
      const clippedArgs = truncateMiddle(item.argsText, argCap)
      if (clippedArgs.truncated) truncated = true
      const line = `args: ${clippedArgs.text}`
      if (used + 1 + line.length <= max) {
        lines.push(line)
        used += 1 + line.length
      } else truncated = true
    } else if (room > 0) truncated = true
  }

  if (item.hasResult) {
    const room = Math.max(0, max - used - 1)
    if (room > 0) {
      const clippedResult = truncateMiddle(item.resultText || '(empty result)', room)
      if (clippedResult.truncated) truncated = true
      lines.push(clippedResult.text)
      used += 1 + clippedResult.text.length
    } else truncated = true
  } else {
    const line = '(no result captured)'
    if (used + 1 + line.length <= max) {
      lines.push(line)
      used += 1 + line.length
    } else truncated = true
  }

  let content = lines.join('\n')
  if (content.length > max) {
    content = truncateMiddle(content, max).text
    truncated = true
  }
  return { content, truncated, originalChars }
}

function buildToolSummary(items, { maxItems, cap }) {
  const sorted = [...items].sort((a, b) =>
    (Number(Boolean(b.isError)) - Number(Boolean(a.isError)))
    || compareSeq(a.seq, b.seq)
    || ((a._i ?? 0) - (b._i ?? 0)))
  const max = Math.max(0, Math.floor(cap))
  const limit = Math.max(0, Math.floor(maxItems))
  const header = `[tool results beyond per-turn detail budget: ${sorted.length}]`
  const lines = [header]
  let used = header.length
  const digestReserve = 48
  let listedCount = 0
  for (const item of sorted.slice(0, limit)) {
    const hash = String(item.resultHash ?? '').replace(/^sha256:/, '').slice(0, 10) || '----------'
    const callId = item.callId ? `#${clipText(item.callId, 12)}` : ''
    const name = clipText(item.name || 'tool', 16)
    const status = !item.hasResult ? 'pending' : item.isError ? 'error' : 'ok'
    const line = `- ${name}${callId} ${status} ${item.originalResultChars ?? 0}c ${hash}`
    // Keep room for a trailing digest line; never cut a metadata line in half.
    if (used + 1 + line.length + 1 + digestReserve > max) break
    lines.push(line)
    used += 1 + line.length
    listedCount += 1
  }
  const unlisted = sorted.slice(listedCount)
  const digested = unlisted.length
  if (digested > 0) {
    const digest = sha256Hex(stableStringify(unlisted.map((item) => ({
      seq: item.seq ?? null,
      callId: item.callId ?? null,
      name: item.name ?? null,
      hash: item.resultHash ?? null,
      chars: item.originalResultChars ?? 0,
      hasResult: Boolean(item.hasResult),
      isError: Boolean(item.isError),
    }))))
    const line = `+${digested} more, digest sha256:${digest.slice(0, 16)}`
    if (used + 1 + line.length <= max) {
      lines.push(line)
      used += 1 + line.length
    }
  }
  let content = lines.join('\n')
  let truncated = digested > 0
  if (content.length > max) {
    content = truncateMiddle(content, max).text
    truncated = true
  }
  return {
    content,
    truncated,
    digested,
    originalChars: sorted.reduce((sum, item) => sum + (item.originalArgsChars ?? 0) + (item.originalResultChars ?? 0), 0),
  }
}

/**
 * Capture one turn's events into bounded units.
 *
 * @param {Array} events DSH-like session events of one turn.
 * @param {Object} [options]
 * @param {string} [options.subjectId='default']
 * @param {string} [options.sessionId='session'] Stable session id used in unit ids.
 * @param {string|number} [options.turnId] Target turn; selected explicitly when events span turns.
 * @param {Object} [options.budget] Partial override of DEFAULT_BUDGET.
 * @param {string[]} [options.trustedTools] Tool names whose results are agent-authored.
 * @param {string[]} [options.noisePrefixes] Injected user-context prefixes to drop.
 * @param {string} [options.scope='local']
 * @param {string} [options.relationshipScope='owner']
 * @param {number|Function} [options.now]
 * @param {number|null} [options.expiresAt]
 * @param {boolean} [options.includeToolArgs=true]
 * @param {boolean} [options.includeToolUnits=false] v2.14.0 记忆卫生：tool 输出默认不成为 episode。
 * @returns {{version:number,turnId:string,sessionId:string,subjectId:string,startedAt:number|null,endedAt:number|null,endReason:string|null,units:Array,dropped:Array,quarantined:Array,stats:Object,fingerprint:string}}
 */
export function captureTurn(events, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const budget = resolveBudget(opts.budget)
  const nowMs = resolveNow(opts.now)
  const subjectId = opts.subjectId != null ? String(opts.subjectId) : 'default'
  const sessionId = opts.sessionId != null ? String(opts.sessionId) : 'session'
  const noisePrefixes = Array.isArray(opts.noisePrefixes) ? opts.noisePrefixes.map(String) : NOISE_PREFIXES
  const trustedTools = new Set((Array.isArray(opts.trustedTools) ? opts.trustedTools : DEFAULT_TRUSTED_TOOLS).map(String))
  const scope = opts.scope != null ? opts.scope : 'local'
  const relationshipScope = opts.relationshipScope != null ? opts.relationshipScope : 'owner'
  const expiresAt = toFiniteNumber(opts.expiresAt)
  const includeToolArgs = opts.includeToolArgs !== false
  const includeToolUnits = opts.includeToolUnits === true

  const stats = {
    eventCount: Array.isArray(events) ? events.length : 0,
    invalidEvents: 0,
    duplicateEvents: 0,
    boundaryEvents: 0,
    ignoredEvents: 0,
    userEvents: 0,
    assistantEvents: 0,
    toolCalls: 0,
    toolResults: 0,
    otherEvents: 0,
    emptyEvents: 0,
    byType: {},
    unitCount: 0,
    totalChars: 0,
    truncatedUnits: 0,
    redactedUnits: 0,
    toolResultsDetailed: 0,
    toolResultsSummarized: 0,
    toolResultsDigested: 0,
    toolResultsUnrepresented: 0,
    toolResultsQuarantined: 0,
    toolResultsExcluded: 0,
    toolDigest: null,
    droppedTotal: 0,
    droppedByReason: {},
    droppedRefsTruncated: 0,
    quarantinedCount: 0,
    quarantinedRefsTruncated: 0,
  }

  const units = []
  const dropped = []
  const quarantined = []
  let droppedTotal = 0
  let droppedRefsTruncated = 0
  let quarantinedTotal = 0
  let quarantinedRefsTruncated = 0
  let totalChars = 0

  const drop = (seq, type, reason) => {
    droppedTotal += 1
    stats.droppedByReason[reason] = (stats.droppedByReason[reason] ?? 0) + 1
    if (dropped.length < budget.maxDroppedRefs) dropped.push({ seq: seq ?? null, type, reason })
    else droppedRefsTruncated += 1
  }
  const quarantine = (entry) => {
    quarantinedTotal += 1
    if (quarantined.length < budget.maxQuarantineRefs) quarantined.push(entry)
    else quarantinedRefsTruncated += 1
  }

  // 1. Normalise input events.
  const raw = []
  if (Array.isArray(events)) {
    events.forEach((event, index) => {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
        stats.invalidEvents += 1
        return
      }
      const data = event.data && typeof event.data === 'object' ? event.data : event
      raw.push({
        index,
        type: event.type,
        data,
        seq: toFiniteNumber(event.seq ?? data.seq),
        time: toFiniteNumber(event.time ?? event.ts ?? event.timestamp ?? data.time ?? data.ts),
      })
    })
  } else if (events != null) {
    stats.invalidEvents += 1
  }

  // 2. Deduplicate exact re-deliveries by (type, seq), then order by seq.
  const seen = new Set()
  const ordered = []
  for (const item of raw) {
    if (item.seq != null) {
      const key = `${item.type}|${item.seq}`
      if (seen.has(key)) {
        stats.duplicateEvents += 1
        continue
      }
      seen.add(key)
    }
    ordered.push(item)
  }
  ordered.sort((a, b) => compareSeq(a.seq, b.seq) || (a.index - b.index))

  // 3. Assign each event to a turn (user/message carries no turn in DSH).
  let currentTurn = null
  const turnStarts = new Map()
  const turnEnds = new Map()
  for (const item of ordered) {
    stats.byType[item.type] = (stats.byType[item.type] ?? 0) + 1
    const data = item.data
    if (item.type === 'turn/start') {
      const turn = normalizeTurnId(data.turn ?? data.turnId ?? data.turn_id)
      currentTurn = turn
      item.turn = turn
      item.boundary = 'start'
      stats.boundaryEvents += 1
      if (turn != null && !turnStarts.has(turn)) turnStarts.set(turn, { time: item.time, seq: item.seq })
      continue
    }
    if (item.type === 'turn/end') {
      const turn = normalizeTurnId(data.turn ?? data.turnId ?? data.turn_id ?? currentTurn)
      item.turn = turn
      item.boundary = 'end'
      stats.boundaryEvents += 1
      if (turn != null && !turnEnds.has(turn)) {
        turnEnds.set(turn, { time: item.time, seq: item.seq, reason: toIdString(data.reason) })
      }
      currentTurn = null
      continue
    }
    const explicit = normalizeTurnId(data.turn ?? data.turnId ?? data.turn_id)
    if (explicit != null) {
      item.turn = explicit
      currentTurn = explicit
    } else item.turn = currentTurn
  }

  // 4. Resolve which turn this capture is for.
  const explicitTarget = opts.turnId != null && String(opts.turnId) !== '' ? String(opts.turnId) : null
  const contentTurns = new Set()
  const boundaryTurns = new Set()
  for (const item of ordered) {
    if (item.turn == null) continue
    if (item.boundary) boundaryTurns.add(item.turn)
    else if (!item.type.startsWith('step/')) contentTurns.add(item.turn)
  }
  let turnId
  if (explicitTarget != null) {
    turnId = explicitTarget
  } else if (contentTurns.size === 1) {
    turnId = [...contentTurns][0]
  } else if (contentTurns.size === 0) {
    const turns = new Set([...boundaryTurns])
    if (turns.size === 0) turnId = 'unknown'
    else if (turns.size === 1) turnId = [...turns][0]
    else throw new TurnCaptureError(`events span multiple turns (${[...turns].sort().join(', ')}); pass turnId`, 'MULTI_TURN')
  } else {
    throw new TurnCaptureError(`events span multiple turns (${[...contentTurns].sort().join(', ')}); pass turnId`, 'MULTI_TURN')
  }

  const kept = []
  for (const item of ordered) {
    if (item.boundary) continue
    if (item.turn == null || item.turn === 'unknown' || item.turn === turnId) kept.push(item)
    else stats.ignoredEvents += 1
  }

  const startInfo = turnStarts.get(turnId)
  const endInfo = turnEnds.get(turnId)
  let firstKeptTime = null
  for (const item of kept) {
    if (item.time == null) continue
    if (firstKeptTime == null || item.time < firstKeptTime) firstKeptTime = item.time
  }
  const startedAt = startInfo?.time ?? firstKeptTime ?? (ordered.length > 0 ? nowMs : null)
  const endedAt = endInfo?.time ?? null
  const endReason = endInfo?.reason ?? null

  // 5. Scan kept events into user/assistant/tool buckets.
  const userParts = []
  const assistantParts = []
  const toolCallRecords = []
  const toolResultRecords = []

  for (const item of kept) {
    const data = item.data
    if (item.type === 'user/message') {
      stats.userEvents += 1
      const message = data.message && (Array.isArray(data.message.content) || typeof data.message.content === 'string')
        ? data.message
        : data
      let content = composeContent(extractMessageText(message))
      if (!content.trim()) {
        stats.emptyEvents += 1
        drop(item.seq, item.type, 'empty')
        continue
      }
      if (isNoiseText(content, noisePrefixes)) {
        drop(item.seq, item.type, 'injected_context')
        continue
      }
      content = stripHostBanner(content)
      if (!content.trim()) {
        stats.emptyEvents += 1
        drop(item.seq, item.type, 'empty')
        continue
      }
      const marker = detectSensitivityMarker(content)
      if (marker === 'local_only' || marker === 'third_party_sensitive') {
        quarantine({
          seq: item.seq ?? null,
          type: item.type,
          role: 'user',
          reason: marker,
          origin_type: marker === 'third_party_sensitive' ? 'third_party_sensitive' : 'user_direct',
          trust_level: marker === 'third_party_sensitive' ? 'untrusted' : 'trusted_user',
          sensitivity: marker === 'local_only' ? 'local_only' : 'sensitive',
          content_hash: hashValue(content),
          chars: content.length,
        })
        continue
      }
      const redacted = redactSecrets(content)
      userParts.push({
        seq: item.seq,
        time: item.time,
        text: redacted.text,
        sensitivity: maxSensitivity([marker === 'sensitive' ? 'sensitive' : 'normal', redacted.redacted ? 'sensitive' : 'normal']),
        redacted: redacted.redacted,
      })
      continue
    }

    if (item.type === 'assistant/message') {
      stats.assistantEvents += 1
      const message = data.message && (Array.isArray(data.message.content) || typeof data.message.content === 'string')
        ? data.message
        : data
      const content = composeContent(extractMessageText(message))
      if (!content.trim()) {
        stats.emptyEvents += 1
        drop(item.seq, item.type, 'empty')
        continue
      }
      const marker = detectSensitivityMarker(content)
      if (marker === 'local_only' || marker === 'third_party_sensitive') {
        quarantine({
          seq: item.seq ?? null,
          type: item.type,
          role: 'assistant',
          reason: marker,
          origin_type: marker === 'third_party_sensitive' ? 'third_party_sensitive' : 'agent_derived',
          trust_level: marker === 'third_party_sensitive' ? 'untrusted' : 'derived',
          sensitivity: marker === 'local_only' ? 'local_only' : 'sensitive',
          content_hash: hashValue(content),
          chars: content.length,
        })
        continue
      }
      const redacted = redactSecrets(content)
      assistantParts.push({
        seq: item.seq,
        time: item.time,
        text: redacted.text,
        sensitivity: maxSensitivity([marker === 'sensitive' ? 'sensitive' : 'normal', redacted.redacted ? 'sensitive' : 'normal']),
        redacted: redacted.redacted,
      })
      continue
    }

    if (item.type === 'tool/call') {
      stats.toolCalls += 1
      let argsRaw = ''
      if (typeof data.arguments === 'string') argsRaw = data.arguments
      else if (data.arguments != null) argsRaw = safeJson(data.arguments)
      else if (typeof data.args === 'string') argsRaw = data.args
      else if (data.args != null) argsRaw = safeJson(data.args)
      toolCallRecords.push({
        seq: item.seq,
        time: item.time,
        callId: toIdString(data.callId ?? data.call_id ?? data.id),
        name: toIdString(data.name ?? data.toolName ?? data.tool_name) ?? 'tool',
        argsRaw,
      })
      continue
    }

    if (item.type === 'tool/result') {
      stats.toolResults += 1
      const message = data.message && (Array.isArray(data.message.content) || typeof data.message.content === 'string')
        ? data.message
        : (Array.isArray(data.content) || typeof data.content === 'string' ? data : null)
      const callId = toIdString(
        message?.toolCallId ?? message?.tool_call_id ?? message?.source?.callId ?? data.callId ?? data.call_id,
      )
      const resultText = composeContent(extractMessageText(message ?? data))
      const error = data.error
      const errorCode = error == null
        ? null
        : toIdString(typeof error === 'object' ? (error.code ?? error.name ?? error.reason ?? 'error') : error)
      const isError = Boolean(message?.isError ?? data.isError ?? error != null)
      toolResultRecords.push({
        seq: item.seq,
        time: item.time,
        callId,
        resultText,
        isError,
        errorCode,
      })
      continue
    }

    stats.otherEvents += 1
  }

  // 6. Pair tool calls with results; unpaired calls become pending tool items.
  const callById = new Map()
  for (const call of toolCallRecords) {
    if (call.callId != null && !callById.has(call.callId)) callById.set(call.callId, call)
  }
  const usedCalls = new Set()
  const rawToolItems = []
  for (const result of toolResultRecords) {
    const call = result.callId != null ? callById.get(result.callId) ?? null : null
    if (call) usedCalls.add(call)
    rawToolItems.push({
      seq: result.seq,
      callSeq: call?.seq ?? null,
      time: result.time ?? call?.time ?? null,
      callId: result.callId ?? call?.callId ?? null,
      name: call?.name ?? 'tool',
      argsRaw: call?.argsRaw ?? '',
      resultText: result.resultText,
      hasResult: true,
      isError: result.isError,
      errorCode: result.errorCode,
    })
  }
  for (const call of toolCallRecords) {
    if (usedCalls.has(call)) continue
    rawToolItems.push({
      seq: call.seq,
      callSeq: call.seq,
      time: call.time,
      callId: call.callId,
      name: call.name,
      argsRaw: call.argsRaw,
      resultText: '',
      hasResult: false,
      isError: false,
      errorCode: null,
    })
  }
  rawToolItems.forEach((item, index) => { item._i = index })
  rawToolItems.sort((a, b) => compareSeq(a.seq, b.seq) || (a._i - b._i))

  // 7. Pre-persist policy per tool item (explicit labels quarantine; secrets redact).
  const toolItems = []
  const toolLedger = []
  for (const rawItem of rawToolItems) {
    const combinedRaw = [rawItem.argsRaw, rawItem.resultText].filter(Boolean).join('\n')
    const marker = detectSensitivityMarker(combinedRaw)
    const trusted = trustedTools.has(rawItem.name)
    const originType = marker === 'third_party_sensitive'
      ? 'third_party_sensitive'
      : trusted ? 'agent_derived' : 'external_untrusted'
    const trustLevel = marker === 'third_party_sensitive'
      ? 'untrusted'
      : trusted ? 'derived' : 'untrusted'
    if (marker === 'local_only' || marker === 'third_party_sensitive') {
      const entry = {
        seq: rawItem.seq ?? null,
        type: 'tool/result',
        role: 'tool',
        reason: marker,
        origin_type: originType,
        trust_level: trustLevel,
        sensitivity: marker === 'local_only' ? 'local_only' : 'sensitive',
        content_hash: hashValue(combinedRaw),
        chars: combinedRaw.length,
        tool: { name: rawItem.name, call_id: rawItem.callId ?? null, call_seq: rawItem.callSeq ?? null },
      }
      quarantine(entry)
      toolLedger.push({
        seq: rawItem.seq ?? null, callId: rawItem.callId ?? null, name: rawItem.name,
        chars: combinedRaw.length, hash: entry.content_hash, quarantined: true,
      })
      continue
    }
    const redArgs = redactSecrets(rawItem.argsRaw)
    const redResult = redactSecrets(rawItem.resultText)
    const redacted = redArgs.redacted || redResult.redacted
    const sensitivity = maxSensitivity([
      marker === 'sensitive' ? 'sensitive' : 'normal',
      redacted ? 'sensitive' : 'normal',
    ])
    const item = {
      ...rawItem,
      argsText: redArgs.text,
      resultText: redResult.text,
      redacted,
      sensitivity,
      originType,
      trustLevel,
      originalArgsChars: rawItem.argsRaw.length,
      originalResultChars: rawItem.resultText.length,
      resultHash: hashValue(redResult.text),
    }
    toolItems.push(item)
    toolLedger.push({
      seq: item.seq ?? null, callId: item.callId ?? null, name: item.name,
      chars: combinedRaw.length, hash: item.resultHash, quarantined: false,
    })
  }
  stats.toolResultsQuarantined = Math.max(0, rawToolItems.length - toolItems.length)
  stats.toolDigest = hashValue(stableStringify(toolLedger))

  // 8. Allocate character budgets; user then assistant then tools.
  let remaining = budget.maxTurnChars
  const userBudget = userParts.length > 0 ? Math.min(budget.maxUserChars, remaining) : 0
  remaining -= userBudget
  const assistantBudget = assistantParts.length > 0 ? Math.min(budget.maxAssistantChars, remaining) : 0
  remaining -= assistantBudget
  const toolBudget = includeToolUnits && toolItems.length > 0 ? Math.min(budget.maxToolChars, remaining) : 0

  // 9. Build units. A helper keeps ids deterministic and enforces the total cap.
  const makeUnitId = (role, seq, callId) => {
    const seqKey = Number.isFinite(seq) ? String(seq) : 'na'
    if (role === 'tool') return `${sessionId}:turn:${turnId}:tool:${seqKey}${callId ? `:${callId}` : ''}`
    return `${sessionId}:turn:${turnId}:${role}:${seqKey}`
  }
  const pushUnit = (spec) => {
    if (units.length >= budget.maxUnits) return null
    const unitId = makeUnitId(spec.role, spec.seq, spec.extra?.tool?.callId ?? null)
    let content = spec.content
    if (!content) return null
    const room = budget.maxTurnChars - totalChars
    if (room <= 0) return null
    let truncated = Boolean(spec.truncated)
    if (content.length > room) {
      content = truncateMiddle(content, room).text
      truncated = true
    }
    const capturedAt = spec.capturedAt ?? startedAt ?? nowMs
    const envelope = makeEnvelope({
      unitId,
      content,
      originType: spec.originType,
      trustLevel: spec.trustLevel,
      sensitivity: spec.sensitivity,
      capturedAt,
      scope,
      relationshipScope,
      expiresAt,
    })
    const unit = {
      id: unitId,
      subjectId,
      sessionId,
      turnId,
      seq: Number.isFinite(spec.seq) ? spec.seq : null,
      seqs: (spec.seqs ?? []).filter((value) => Number.isFinite(value)),
      kind: spec.kind,
      role: spec.role,
      content,
      createdAt: capturedAt,
      sourceId: envelope.id,
      envelope,
      truncated,
      originalChars: spec.originalChars ?? content.length,
      redacted: Boolean(spec.redacted),
      sensitivity: envelope.sensitivity,
    }
    if (spec.extra) Object.assign(unit, spec.extra)
    units.push(unit)
    totalChars += content.length
    return unit
  }

  // 9a. User unit (all real user messages of the turn merged, bounded).
  if (userParts.length > 0) {
    const rawText = userParts.map((part) => part.text).join('\n\n')
    let added = null
    if (budget.maxUnits > 0 && userBudget > 0) {
      const clipped = truncateMiddle(rawText, userBudget)
      added = pushUnit({
        role: 'user',
        kind: UNIT_KINDS.USER,
        seq: userParts[0].seq,
        seqs: userParts.map((part) => part.seq),
        content: clipped.text,
        truncated: clipped.truncated,
        originalChars: rawText.length,
        redacted: userParts.some((part) => part.redacted),
        sensitivity: maxSensitivity(userParts.map((part) => part.sensitivity)),
        originType: 'user_direct',
        trustLevel: 'trusted_user',
        capturedAt: userParts[0].time ?? startedAt ?? nowMs,
      })
    }
    if (!added) {
      for (const part of userParts) drop(part.seq, 'user/message', 'budget')
    }
  }

  // 9b. Assistant unit (all assistant text of the turn merged, bounded).
  if (assistantParts.length > 0) {
    const rawText = assistantParts.map((part) => part.text).join('\n\n')
    let added = null
    if (assistantBudget > 0 && units.length < budget.maxUnits) {
      const clipped = truncateMiddle(rawText, assistantBudget)
      added = pushUnit({
        role: 'assistant',
        kind: UNIT_KINDS.ASSISTANT,
        seq: assistantParts[0].seq,
        seqs: assistantParts.map((part) => part.seq),
        content: clipped.text,
        truncated: clipped.truncated,
        originalChars: rawText.length,
        redacted: assistantParts.some((part) => part.redacted),
        sensitivity: maxSensitivity(assistantParts.map((part) => part.sensitivity)),
        originType: 'agent_derived',
        trustLevel: 'derived',
        capturedAt: assistantParts[0].time ?? startedAt ?? nowMs,
      })
    }
    if (!added) {
      for (const part of assistantParts) drop(part.seq, 'assistant/message', 'budget')
    }
  }

  // 9c. Tool units: error-prioritised detail + one overflow summary.
  // v2.14.0 记忆卫生：tool 输出不是记忆——默认不建 tool 单元，只记统计。
  if (toolItems.length > 0 && !includeToolUnits) {
    stats.toolResultsExcluded = toolItems.length
  }
  if (includeToolUnits && toolItems.length > 0) {
    const slots = Math.max(0, budget.maxUnits - units.length)
    if (slots <= 0 || toolBudget <= 0) {
      stats.toolResultsUnrepresented = toolItems.length
      for (const item of toolItems) drop(item.seq, 'tool/result', 'budget')
    } else {
      let detailedCount = 0
      let includeSummary = false
      if (toolItems.length <= slots && toolItems.length <= budget.maxToolUnits) {
        detailedCount = toolItems.length
        includeSummary = false
      } else {
        detailedCount = Math.min(budget.maxToolUnits, Math.max(0, slots - 1))
        includeSummary = toolItems.length > detailedCount
      }

      const ranked = [...toolItems].sort((a, b) =>
        (Number(Boolean(b.isError)) - Number(Boolean(a.isError)))
        || compareSeq(a.seq, b.seq)
        || (a._i - b._i))
      const chosen = new Set(ranked.slice(0, detailedCount))
      let detailedItems = toolItems.filter((item) => chosen.has(item))
      let overflowItems = toolItems.filter((item) => !chosen.has(item))

      let summaryReserve = includeSummary
        ? Math.min(Math.floor(toolBudget * 0.5), 1500)
        : 0
      let perDetailCap = detailedCount > 0
        ? Math.min(budget.maxToolResultChars, Math.floor((toolBudget - summaryReserve) / detailedCount))
        : 0
      if (detailedCount > 0 && perDetailCap <= 0) {
        detailedItems = []
        overflowItems = [...toolItems]
        includeSummary = true
        detailedCount = 0
        perDetailCap = 0
      }
      const summaryCap = includeSummary
        ? Math.max(0, toolBudget - perDetailCap * detailedCount)
        : 0

      if (!includeSummary && overflowItems.length > 0) {
        for (const item of overflowItems) drop(item.seq, 'tool/result', 'budget')
        stats.toolResultsUnrepresented += overflowItems.length
        overflowItems = []
      }

      for (const item of detailedItems) {
        if (units.length >= budget.maxUnits) {
          drop(item.seq, 'tool/result', 'budget')
          stats.toolResultsUnrepresented += 1
          continue
        }
        const built = buildToolContent(item, perDetailCap, {
          includeToolArgs,
          maxArgsChars: budget.maxToolCallArgsChars,
        })
        if (!built.content) {
          drop(item.seq, 'tool/result', 'budget')
          stats.toolResultsUnrepresented += 1
          continue
        }
        const unit = pushUnit({
          role: 'tool',
          kind: UNIT_KINDS.TOOL,
          seq: item.seq,
          seqs: [item.callSeq, item.seq],
          content: built.content,
          truncated: built.truncated,
          originalChars: built.originalChars,
          redacted: item.redacted,
          sensitivity: item.sensitivity,
          originType: item.originType,
          trustLevel: item.trustLevel,
          capturedAt: item.time ?? startedAt ?? nowMs,
          extra: {
            tool: {
              name: item.name,
              callId: item.callId ?? null,
              isError: Boolean(item.isError),
              hasResult: Boolean(item.hasResult),
              errorCode: item.errorCode ?? null,
            },
          },
        })
        if (unit) stats.toolResultsDetailed += 1
        else {
          drop(item.seq, 'tool/result', 'budget')
          stats.toolResultsUnrepresented += 1
        }
      }

      if (includeSummary && overflowItems.length > 0) {
        if (summaryCap > 0 && units.length < budget.maxUnits) {
          const built = buildToolSummary(overflowItems, {
            maxItems: budget.maxOverflowItems,
            cap: summaryCap,
          })
          const allTrusted = overflowItems.every((item) => item.originType === 'agent_derived')
          const unit = pushUnit({
            role: 'tool',
            kind: UNIT_KINDS.TOOL_SUMMARY,
            seq: overflowItems[0].seq,
            seqs: overflowItems.map((item) => item.seq),
            content: built.content,
            truncated: built.truncated,
            originalChars: built.originalChars,
            redacted: overflowItems.some((item) => item.redacted),
            sensitivity: maxSensitivity(overflowItems.map((item) => item.sensitivity)),
            originType: 'agent_derived',
            trustLevel: allTrusted ? 'derived' : 'untrusted',
            capturedAt: overflowItems[overflowItems.length - 1].time ?? startedAt ?? nowMs,
          })
          if (unit) {
            stats.toolResultsSummarized = overflowItems.length
            stats.toolResultsDigested = built.digested
          } else {
            for (const item of overflowItems) drop(item.seq, 'tool/result', 'budget')
            stats.toolResultsUnrepresented += overflowItems.length
          }
        } else {
          for (const item of overflowItems) drop(item.seq, 'tool/result', 'budget')
          stats.toolResultsUnrepresented += overflowItems.length
        }
      }
    }
  }

  // 10. Final stats + deterministic fingerprint.
  stats.unitCount = units.length
  stats.totalChars = totalChars
  stats.truncatedUnits = units.filter((unit) => unit.truncated).length
  stats.redactedUnits = units.filter((unit) => unit.redacted).length
  stats.droppedTotal = droppedTotal
  stats.droppedRefsTruncated = droppedRefsTruncated
  stats.quarantinedCount = quarantinedTotal
  stats.quarantinedRefsTruncated = quarantinedRefsTruncated

  const fingerprint = `sha256:${sha256Hex(stableStringify({
    version: TURN_CAPTURE_VERSION,
    turnId,
    units: units.map((unit) => ({
      id: unit.id,
      content: unit.content,
      envelope_hash: unit.envelope.envelope_hash,
    })),
  }))}`

  return {
    version: TURN_CAPTURE_VERSION,
    turnId,
    sessionId,
    subjectId,
    startedAt,
    endedAt,
    endReason,
    units,
    dropped,
    quarantined,
    stats,
    fingerprint,
  }
}
