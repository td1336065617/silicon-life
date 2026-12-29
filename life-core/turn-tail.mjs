/**
 * FR-23 / C-15 (v0.8 batch 5): turn memory bar data face.
 *
 * Reads the v3 recall trace for exactly one `(sessionId, turn)` and returns
 * COUNTS only (`{visible, recalled, injected, encoded, turnKey, traceId}`).
 * Never returns original text, titles, entry-id lists or scores. `turnKey`
 * must equal the trace's stored `turn_key`; a missing/mismatched key yields
 * `visible:false` — there is NO "latest turn" fallback.
 *
 * turnKey composition (verified against the DSH source, 2026-12-25):
 *   - `agent/pre-step` payload.turn === agent-loop `turn = phase.turn + 1`,
 *     which is the same number appended to `turn/start` and therefore the
 *     same value as the turnTail slot's `turn.turn` (TurnLocation.turn);
 *   - the slot owner `seq` is the closing assistant node seq, which does not
 *     exist at pre-step time, so it cannot be part of the trace key;
 *   - consequently `turnKey = sessionId + ':' + turn`, and the request `seq`
 *     is accepted but not part of the equality check.
 *
 * detail (`turnTailDetail`) resolves the trace's `selected` ids against the
 * current store and returns showcase cards (first-person impression sentence +
 * tier tag + source type). Raw ids / JSON / scores are never returned.
 */
import { createRecallTraceStore, loadRecallTrace } from './recall-trace.mjs'
import {
  impressionFor, sanitizeContent, IMPRESSION_TIERS, IMPRESSION_LABELS, IMPRESSION_TEXTS, impressionTag,
} from './trust-gate.mjs'

export const TURN_TAIL_MODES = Object.freeze(['silent', 'transparent', 'off'])
export const DEFAULT_TURN_TAIL_MODE = 'silent'
const SOURCE_TYPE_LABELS = Object.freeze({
  memory_entry: '长期记忆',
  episode: '原始片段',
  derived_summary: '整理摘要',
})

function normalizeTurnNumber(value) {
  if (value === null || value === undefined || value === '') return null
  // B13 (v0.8 audit): only non-negative integers are turns. A float ('3.9'),
  // an exponent ('3e0') or a negative number must be rejected rather than
  // silently truncated to a different turn.
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value) ? value : null
  }
  const text = String(value).trim()
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return Number.isSafeInteger(number) ? number : null
}

/** `sessionId:turn` key (null when either part is missing/invalid). */
export function turnTailKey(sessionId, turn) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  const t = normalizeTurnNumber(turn)
  if (!sid || t === null) return null
  return `${sid}:${t}`
}

/** Resolve the three-state mode from a settings object / env; default silent. */
export function resolveTurnTailMode(settings = {}, env = {}) {
  const raw = settings?.turnTail?.mode ?? settings?.turnTailMode
    ?? env?.LIFE_TURN_TAIL_MODE ?? DEFAULT_TURN_TAIL_MODE
  const mode = TURN_TAIL_MODES.includes(String(raw)) ? String(raw) : DEFAULT_TURN_TAIL_MODE
  if (mode !== 'off' && String(env?.LIFE_TURN_TAIL_ENABLED ?? '') === '0') return 'off'
  return mode
}

function emptyTail(turnKey, traceId = null) {
  return { visible: false, recalled: 0, injected: 0, encoded: 0, suppressed: 0, suppressedReasons: {}, turnKey, traceId }
}

/** v2.24: count of suppressed entries + reason histogram (always an object). */
function suppressedSummary(trace) {
  const list = Array.isArray(trace?.suppressed) ? trace.suppressed : []
  const reasons = {}
  for (const entry of list) {
    const reason = typeof entry?.reason === 'string' && entry.reason.length > 0 ? entry.reason : 'unspecified'
    reasons[reason] = (reasons[reason] ?? 0) + 1
  }
  return { suppressed: list.length, suppressedReasons: reasons }
}

function findTrace(store, { sessionId, turn, turnKey }) {
  if (!turnKey) return null
  const turnId = String(turn)
  // B5 (v0.8 audit): rows written before the capture fix stored a numeric
  // turn as TEXT '3.0' (SQLite TEXT affinity); accept both spellings.
  const acceptable = new Set([turnId, `${turnId}.0`])
  // Primary lookup: the id capture writes (`recall:<sessionId>:<turn>`).
  let trace = null
  try { trace = loadRecallTrace(store, `recall:${sessionId}:${turnId}`) } catch { trace = null }
  if (!trace) {
    // Still exact: only traces for this session+turn whose stored turn_key
    // equals the request key. Never "the latest trace".
    for (const candidate of acceptable) {
      try {
        const matches = createRecallTraceStore(store).list({ sessionId, turnId: candidate, limit: 5 })
        trace = matches.find((item) => item && item.turn_key === turnKey) ?? null
      } catch { trace = null }
      if (trace) break
    }
  }
  if (!trace) return null
  if (trace.sessionId !== sessionId || !acceptable.has(String(trace.turnId ?? ''))) return null
  if (typeof trace.turn_key !== 'string' || trace.turn_key !== turnKey) return null
  return trace
}

/** Count episodes written for this session+turn (best effort: 0 when not derivable). */
function encodedCount(store, { sessionId, turn, subjectId }) {
  try {
    // B5: old writers stored '3.0' for turn 3; count both spellings.
    const base = String(turn).replace(/\.0+$/, '')
    const args = [sessionId, base, `${base}.0`]
    let sql = 'SELECT COUNT(*) AS n FROM episodes WHERE session_id = ? AND turn_id IN (?, ?) AND deleted = 0'
    if (subjectId) { sql += ' AND subject_id = ?'; args.push(subjectId) }
    return Number(store.db.prepare(sql).get(...args)?.n ?? 0)
  } catch { return 0 }
}

/**
 * GET /api/turn-tail data.
 * Returns exactly `{visible, recalled, injected, encoded, turnKey, traceId}`.
 */
export function buildTurnTail({ store, sessionId, turn, seq, subjectId = null } = {}) {
  const key = turnTailKey(sessionId, turn)
  void seq // accepted for forward compatibility; intentionally NOT part of the key
  if (!store || !key) return emptyTail(key)
  const trace = findTrace(store, { sessionId: String(sessionId).trim(), turn: normalizeTurnNumber(turn), turnKey: key })
  if (!trace) return emptyTail(key)
  if (subjectId && trace.subjectId && trace.subjectId !== subjectId) return emptyTail(key)
  const recalled = Array.isArray(trace.selected) ? trace.selected.length : 0
  const injected = Array.isArray(trace.injected) ? trace.injected.length : 0
  // B6 (v0.8 audit): the bar is about what actually reached the prompt.
  // Recalled-but-not-injected traces stay hidden.
  if (injected === 0) return emptyTail(key, trace.id)
  return {
    visible: true,
    recalled,
    injected,
    encoded: encodedCount(store, { sessionId: trace.sessionId, turn: trace.turnId, subjectId: trace.subjectId || subjectId }),
    ...suppressedSummary(trace),
    turnKey: key,
    traceId: trace.id,
  }
}

function checkedFor(trace, id) {
  for (const stage of ['checked', 'selected', 'injected']) {
    const hit = (trace?.[stage] ?? []).find((entry) => entry && entry.id === id)
    if (hit) return hit
  }
  return null
}

function truncatedContent(text, max = 160) {
  const clean = sanitizeContent(text)
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/**
 * GET /api/turn-tail/detail data (token-protected at the route).
 * One showcase card per trace `selected` entry; `total === selected.length`.
 */
export function turnTailDetail({ store, traceId, subjectId = null } = {}) {
  if (!store || typeof traceId !== 'string' || traceId.trim().length === 0) {
    return { ok: false, code: 'TURN_TRACE_REQUIRED', items: [], total: 0 }
  }
  let trace = null
  try { trace = loadRecallTrace(store, traceId) } catch { trace = null }
  if (!trace) return { ok: false, code: 'TURN_TRACE_NOT_FOUND', items: [], total: 0 }
  if (subjectId && trace.subjectId && trace.subjectId !== subjectId) {
    return { ok: false, code: 'TURN_TRACE_NOT_FOUND', items: [], total: 0 }
  }
  const selected = Array.isArray(trace.selected) ? trace.selected : []
  const items = selected.map((entry) => {
    const id = entry?.id
    const checked = checkedFor(trace, id) ?? {}
    let row = null
    let kind = checked.source_kind ?? 'episode'
    try {
      const memory = typeof store.getMemoryEntry === 'function' ? store.getMemoryEntry(id) : null
      if (memory && memory.status !== 'tombstoned') {
        row = memory
        kind = memory.derivation === 'derived_summary' ? 'derived_summary' : 'memory_entry'
      } else {
        const episode = typeof store.getEpisode === 'function' ? store.getEpisode(id) : null
        if (episode && Number(episode.deleted) !== 1) { row = episode; kind = 'episode' }
      }
    } catch { row = null }
    if (!row) {
      return {
        tier: 'uncertain',
        tierLabel: impressionFor({ source_kind: kind }).label,
        tag: '[memory:tier=uncertain]',
        impression: '这条记忆已经不在了（来源已删除）',
        sourceType: SOURCE_TYPE_LABELS[kind] ?? '原始片段',
        unavailable: true,
      }
    }
    const scored = impressionFor({
      source_kind: kind,
      derivation: row.derivation ?? 'direct',
      strength: row.strength,
      semanticScore: checked.semanticScore,
      exact: checked.exact === true || row.exact === true,
      lexicalScore: checked.lexicalScore ?? checked.relNorm,
      corrected: checked.corrected === true,
      conflict: checked.flags?.includes?.('conflict_unresolved_included') === true,
    })
    // B4 (v0.8 audit): prefer the tier stored in the trace (per-item first,
    // then the trace-level stamp) so the detail card can never disagree with
    // what the gate decided at capture time.
    const storedTier = IMPRESSION_TIERS.includes(checked.tier) ? checked.tier
      : (IMPRESSION_TIERS.includes(trace.impression?.tier) ? trace.impression.tier : null)
    const tier = storedTier ?? scored.tier
    return {
      tier,
      tierLabel: IMPRESSION_LABELS[tier] ?? scored.label,
      tag: impressionTag(tier) ?? scored.tag,
      impression: `${IMPRESSION_TEXTS[tier] ?? scored.text}「${truncatedContent(row.content)}」`,
      sourceType: SOURCE_TYPE_LABELS[kind] ?? '原始片段',
      unavailable: false,
    }
  })
  // v1.0 batch 2 / trace v5: the "情境" section of the trace page. v3/v4
  // rows have no `context` → `null` and the UI shows 「未记录」.
  const context = trace.context
    ? {
      version: trace.context.version ?? null,
      applied: trace.context.applied === true,
      reason: trace.context.reason ?? null,
      score: Number.isFinite(Number(trace.context.score)) ? Number(trace.context.score) : null,
      query: trace.context.query ?? null,
      dims: Array.isArray(trace.context.dims) ? trace.context.dims : [],
    }
    : null
  const suppressedList = Array.isArray(trace.suppressed) ? trace.suppressed : []
  const suppressedCounts = {}
  for (const entry of suppressedList) {
    const reason = typeof entry?.reason === 'string' && entry.reason.length > 0 ? entry.reason : 'unspecified'
    suppressedCounts[reason] = (suppressedCounts[reason] ?? 0) + 1
  }
  return {
    ok: true, traceId: trace.id, total: items.length, items, context,
    reason: trace.reason ?? null,
    suppressedCount: suppressedList.length,
    suppressedReasons: suppressedCounts,
    suppressed: suppressedList
      .filter((entry) => entry && entry.reason)
      .map((entry) => ({ id: entry.id ?? null, reason: entry.reason })),
  }
}

/** Redacted trace list for GET /api/recall-traces (no cue text, no ids of content). */
export function redactRecallTrace(trace) {
  if (!trace || typeof trace !== 'object') return null
  return {
    traceId: trace.id,
    sessionId: trace.sessionId ?? null,
    turnId: trace.turnId ?? null,
    turnKey: trace.turn_key ?? null,
    createdAt: trace.createdAt ?? null,
    checked: Array.isArray(trace.checked) ? trace.checked.length : 0,
    selected: Array.isArray(trace.selected) ? trace.selected.length : 0,
    injected: Array.isArray(trace.injected) ? trace.injected.length : 0,
    reason: trace.reason ?? null,
    routes: trace.routes ?? null,
    degrade: trace.degrade ?? null,
    hybridVersion: trace.hybridVersion ?? null,
    impression: trace.impression ?? null,
    // v0.9 FR-36 / C-15 v4: read-only weak usage signal (never "used").
    // Bounded reply∩entry tokens only; the UI wording is "被提到过（弱信号）".
    usageSignal: trace.usage_signal
      ? {
        method: trace.usage_signal.method ?? 'reply_overlap',
        tokens: Array.isArray(trace.usage_signal.tokens) ? trace.usage_signal.tokens.slice(0, 5) : [],
        overlap: Number(trace.usage_signal.overlap ?? 0) || 0,
        system_checked: trace.usage_signal.system_checked === true,
      }
      : null,
    // v1.0 batch 2 / trace v5: context activation. `null` for v3/v4 rows —
    // the trace page then shows 「未记录」 instead of inventing a value.
    context: trace.context
      ? {
        version: trace.context.version ?? null,
        applied: trace.context.applied === true,
        reason: trace.context.reason ?? null,
        score: Number.isFinite(Number(trace.context.score)) ? Number(trace.context.score) : null,
        query: trace.context.query ?? null,
        dims: Array.isArray(trace.context.dims) ? trace.context.dims : [],
      }
      : null,
  }
}
