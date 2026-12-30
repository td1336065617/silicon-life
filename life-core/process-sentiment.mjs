/**
 * process-sentiment.mjs — v0.9 batch 2 (FR-30; C-16/C-18 fast layer; NFR-15).
 *
 * The fast layer's only source: coarse, short-half-life, evidence-carrying
 * affect markers, extracted by RULES ONLY (no model call). It consumes new
 * episodes after a cursor, episode corrections, overdue promises and runs of
 * very short user replies, plus the frozen `sentiment-v1` vocabulary.
 *
 * A single ordinary message never produces a marker: it takes either one
 * structural signal or at least two vocabulary hits in the same message.
 * The written `cause_summary` is a blame-free situational cue (never a
 * second-person attribution) and is scanned before it is persisted.
 *
 * Handler shape follows process-runner.mjs:
 *   { name:'sentiment', ops, plan(input), apply({store, subjectId, op, now}) }
 */
import { createHash } from 'node:crypto'
import { recordMoodFromAffect } from './mood.mjs'
import {
  detectBoundaryEvent, detectRelationshipEvent, inferAffectTarget, isAffinityInstruction,
  recordRelationshipEvent, relationshipEvidenceHash, resolveEventPersonId,
} from './relationship-events.mjs'
import { applyBoundaryPenalty } from './interaction-state.mjs'
import { recomputePersonWeight } from './people-weight.mjs'
import { findPersonByExternal } from './people.mjs'
import { qqbotSessionScope, resolveQqbotPrefsSpeaker } from './qqbot-prefs.mjs'

export const SENTIMENT_VOCAB_VERSION = 'sentiment-v1'
export const SENTIMENT_KINDS = Object.freeze(['warmth', 'frustration', 'worry', 'relief', 'uncertain'])

/** Frozen vocabulary `sentiment-v1` (tuned later by L3 calibration, Q3). */
export const SENTIMENT_VOCAB = Object.freeze({
  warmth: Object.freeze(['谢谢', '辛苦了', '关心', '温暖', '贴心', '开心', '高兴', '喜欢', '抱抱', '不错', '真好', '太好了', '感动', '放心', '安心']),
  frustration: Object.freeze(['烦', '生气', '恼火', '无语', '受不了', '抱怨', '讨厌', '失望', '不满', '气死', '火大', '糟糕', '烦死', '不爽', '别扭', '差劲']),
  worry: Object.freeze(['担心', '焦虑', '害怕', '紧张', '不安', '忧虑', '惦记', '挂念', '操心', '着急']),
  relief: Object.freeze(['松了口气', '放心了', '解决了', '没事了', '终于', '安心了', '踏实', '如释重负', '轻松']),
  uncertain: Object.freeze(['不确定', '拿不准', '困惑', '疑惑', '迷茫', '犹豫', '纠结', '说不清', '不明白', '不懂', '没底', '含糊']),
})

export const SENTIMENT_RULES = Object.freeze({
  minVocabHits: 2,
  minIntensityToInject: 0.3,
  halfLifeHours: 12,
  injectMaxAgeHours: 24,
  expireHours: 24,
  fastPerDay: 12,
})

export const SENTIMENT_PROCESS_NAME = 'sentiment'
export const SENTIMENT_SOURCE = 'process:sentiment'

const EPISODE_CURSOR_LIMIT = 40
const CORRECTION_LIMIT = 40
const OVERDUE_LIMIT = 40
const SHORT_REPLY_CHARS = 8
const SHORT_REPLY_RUN = 3

/* -------------------------------------------------------------------------- */
/* Text scans                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Second-person blame attribution ("你让我生气"): rejected before a cue or a
 * marker can be written. Returns `{ ok, issues }`; never throws.
 */
export function scanAttribution(text) {
  const body = typeof text === 'string' ? text : String(text ?? '')
  let hit = false
  if (/(你|您|你们|他|她|他们|她们|它|TA|ta)\s*(让|使|令|害得?|逼|惹|怪|造成)/.test(body)) hit = true
  if (/(都是|全因|因为|都怪|怪)\s*(你|您|他|她|你们|他们|她们)/.test(body)) hit = true
  return { ok: !hit, issues: hit ? [{ code: 'sentiment_attribution' }] : [] }
}

/**
 * Inference/diagnosis/engineering-text scan: no psychological diagnosis, no
 * sensitive-category label, no internal table/column name may be written into
 * a cue, a relationship summary or a rebuild template. Returns `{ ok, issues }`.
 */
export function scanInferenceText(text) {
  const body = typeof text === 'string' ? text : String(text ?? '')
  const issues = []
  if (/(抑郁症|焦虑症|躁郁|双相|人格障碍|精神分裂|自闭症|ADHD|PTSD|创伤后应激)/i.test(body)) {
    issues.push({ code: 'diagnosis_label' })
  }
  if (/(依恋型|回避型|焦虑型|自恋型|边缘型|讨好型|控制型人格|强迫型|依恋类型)/.test(body)) {
    issues.push({ code: 'attachment_type' })
  }
  if (/(是|属于|有)\s*(一个)?\s*(敏感型|回避型|讨好型|自恋型|边缘型|控制型|强迫型|玻璃心)/.test(body)) {
    issues.push({ code: 'trait_claim' })
  }
  if (/(用户|对方|他|她|你|您)\s*(是|属于|有)\s*(一个)?\s*(敏感|脆弱|缺爱|自卑|自恋|偏执|情绪化|玻璃心|讨好|控制欲)/.test(body)) {
    issues.push({ code: 'trait_claim' })
  }
  if (/(心理问题|心理疾病|诊断|人格类型)/.test(body)) {
    issues.push({ code: 'inference_claim' })
  }
  if (/(self_state_versions|affect_markers|relationship_evidence|process_runs|process_queue|process_state)/i.test(body)) {
    issues.push({ code: 'internal_table' })
  }
  return { ok: issues.length === 0, issues }
}

/* -------------------------------------------------------------------------- */
/* Detection                                                                   */
/* -------------------------------------------------------------------------- */

function occurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) break
    count += 1
    from = at + needle.length
  }
  return count
}

/** Count vocabulary hits across the frozen `sentiment-v1` vocabulary. */
export function countVocabHits(text) {
  const body = typeof text === 'string' ? text.toLowerCase() : String(text ?? '').toLowerCase()
  const byKind = {}
  const hits = []
  let total = 0
  for (const kind of SENTIMENT_KINDS) {
    byKind[kind] = 0
    for (const word of SENTIMENT_VOCAB[kind]) {
      const count = occurrences(body, word)
      if (count <= 0) continue
      byKind[kind] += count
      total += count
      hits.push({ kind, word, count })
    }
  }
  return { total, byKind, hits }
}

const NEGATION_PATTERN = /(不对|不是这样|不是的|你记错了|记错了|没说过|没有这回事|说错了|弄错了)/

const STRUCTURAL_KIND = Object.freeze({
  user_correction: 'uncertain',
  promise_overdue: 'worry',
  explicit_negation: 'frustration',
  short_replies_3: 'uncertain',
})

/**
 * Structural signals for one focus. Input fields (all optional):
 *   text, episodeId, corrections[], overdue[], shortReplies[].
 * Each signal carries at least one evidence ref.
 */
export function detectStructuralSignals(input = {}) {
  const text = typeof input.text === 'string' ? input.text : ''
  const episodeId = typeof input.episodeId === 'string' && input.episodeId.length > 0 ? input.episodeId : null
  const signals = []

  for (const correction of Array.isArray(input.corrections) ? input.corrections : []) {
    const refs = []
    if (typeof correction?.id === 'string' && correction.id.length > 0) refs.push(`correction:${correction.id}`)
    if (episodeId) refs.push(`episode:${episodeId}`)
    else if (typeof correction?.episode_id === 'string' && correction.episode_id.length > 0) refs.push(`episode:${correction.episode_id}`)
    if (refs.length > 0) signals.push({ type: 'user_correction', refs })
  }

  for (const item of Array.isArray(input.overdue) ? input.overdue : []) {
    if (typeof item?.id !== 'string' || item.id.length === 0) continue
    signals.push({ type: 'promise_overdue', refs: [`prospective:${item.id}`] })
  }

  if (episodeId && NEGATION_PATTERN.test(text)) {
    signals.push({ type: 'explicit_negation', refs: [`episode:${episodeId}`] })
  }

  const shortReplies = Array.isArray(input.shortReplies) ? input.shortReplies.filter((id) => typeof id === 'string' && id.length > 0) : []
  if (shortReplies.length >= SHORT_REPLY_RUN) {
    signals.push({ type: 'short_replies_3', refs: shortReplies.slice(-SHORT_REPLY_RUN).map((id) => `episode:${id}`) })
  }

  return signals
}

const KIND_CAUSE = Object.freeze({
  warmth: '刚才那句回应让我觉得暖',
  frustration: '刚才那件事没说完',
  worry: '有件事一直没落定',
  relief: '刚才那件事有了着落',
  uncertain: '刚才的话有点没听明白',
})

const KIND_LINE = Object.freeze({
  warmth: '暖',
  frustration: '烦',
  worry: '惦记',
  relief: '释然',
  uncertain: '没底',
})

const SAFE_FALLBACK_CAUSE = '刚才有点起伏，先不说满'

function uniqueStrings(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function pickKind(structuralCounts, byKind) {
  let best = null
  let bestScore = -1
  for (const kind of SENTIMENT_KINDS) {
    const score = (structuralCounts[kind] ?? 0) * 2 + (byKind[kind] ?? 0)
    if (score > bestScore) { best = kind; bestScore = score }
  }
  return best ?? 'uncertain'
}

function causeSummaryFor({ kind, signals }) {
  const types = new Set(signals.map((signal) => signal.type))
  if (types.has('user_correction')) return '刚才的说法被纠正了，得再想想'
  if (types.has('promise_overdue')) return '有件事说好了还没落地'
  if (types.has('explicit_negation')) return '刚才那件事没对上'
  if (types.has('short_replies_3')) return '刚才的回应都很短'
  return KIND_CAUSE[kind] ?? SAFE_FALLBACK_CAUSE
}

/**
 * Score one focus. Returns `{ kind, intensity, cause_summary, evidence_refs,
 * structural }` or `null`. Structural signal >= 1 OR vocabulary hits >= 2 is
 * required, and evidence refs must be non-empty (no evidence → no marker).
 */
export function scoreSentiment(input = {}) {
  const text = typeof input.text === 'string' ? input.text : ''
  const episodeId = typeof input.episodeId === 'string' && input.episodeId.length > 0
    ? input.episodeId
    : (typeof input.episode_id === 'string' && input.episode_id.length > 0 ? input.episode_id : null)
  const signals = detectStructuralSignals(input)
  const vocab = countVocabHits(text)
  if (signals.length < 1 && vocab.total < SENTIMENT_RULES.minVocabHits) return null

  const structuralCounts = {}
  for (const signal of signals) {
    const kind = STRUCTURAL_KIND[signal.type] ?? 'uncertain'
    structuralCounts[kind] = (structuralCounts[kind] ?? 0) + 1
  }
  const kind = pickKind(structuralCounts, vocab.byKind)

  let intensity
  if (signals.length > 0) {
    const hits = signals.length + vocab.total
    intensity = Math.min(0.5 + 0.1 * Math.max(0, hits - 1), 0.9)
  } else {
    intensity = 0.35
  }
  intensity = Math.round(intensity * 1000) / 1000

  const evidenceRefs = uniqueStrings([
    ...signals.flatMap((signal) => signal.refs),
    episodeId ? `episode:${episodeId}` : null,
  ])
  if (evidenceRefs.length === 0) return null

  let cause = causeSummaryFor({ kind, signals })
  if (!scanAttribution(cause).ok || !scanInferenceText(cause).ok) cause = SAFE_FALLBACK_CAUSE
  if (cause.length > 40) cause = cause.slice(0, 40)

  return {
    kind,
    intensity,
    cause_summary: cause,
    causeSummary: cause,
    evidence_refs: evidenceRefs,
    structural: signals.map((signal) => ({ type: signal.type, refs: signal.refs })),
  }
}

/* -------------------------------------------------------------------------- */
/* Injection                                                                   */
/* -------------------------------------------------------------------------- */

/** Live intensity of a marker: `intensity × 0.5^(ageHours / half_life)`. */
export function affectIntensityAt(marker, now = Date.now()) {
  const created = Number(marker?.created_at ?? marker?.createdAt) || 0
  const halfLife = Number(marker?.half_life_hours ?? marker?.halfLifeHours) || SENTIMENT_RULES.halfLifeHours
  const ageHours = (Number(now) - created) / 3_600_000
  const intensity = Number(marker?.intensity) || 0
  return { ageHours, intensity: intensity * Math.pow(0.5, ageHours / halfLife) }
}

/**
 * The one-line fast-layer injection: strongest still-live marker with
 * decayed intensity >= 0.3 and age <= 24h, or `null`. The text is at most
 * 40 characters and carries no layer name, table name or raw id.
 */
export function affectLeaderLine({ store, subjectId = 'default', now = Date.now() } = {}) {
  if (!store || typeof store.listAffectMarkers !== 'function') return null
  let rows = []
  try { rows = store.listAffectMarkers(subjectId, { activeOnly: true, now, limit: 200 }) } catch { rows = [] }
  let best = null
  for (const row of rows ?? []) {
    if ((row.state ?? 'active') !== 'active') continue
    const live = affectIntensityAt(row, now)
    if (!Number.isFinite(live.ageHours) || live.ageHours < 0) continue
    if (live.ageHours > SENTIMENT_RULES.injectMaxAgeHours) continue
    if (live.intensity < SENTIMENT_RULES.minIntensityToInject) continue
    if (!best || live.intensity > best.intensity) best = { row, intensity: live.intensity }
  }
  if (!best) return null
  const label = KIND_LINE[best.row.kind] ?? '起伏'
  const text = `此刻我有点${label}。`
  return { text, intensity: best.intensity, markerId: best.row.id }
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                     */
/* -------------------------------------------------------------------------- */

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function affectMarkerId({ subjectId, kind, evidenceRefs, now }) {
  const hour = Math.floor(Number(now) / 3_600_000)
  const refs = uniqueStrings(Array.isArray(evidenceRefs) ? evidenceRefs : []).sort().join(',')
  return `affect:${sha256(`${subjectId}|${kind}|${refs}|${hour}`).slice(0, 24)}`
}

function parseCursor(cursor) {
  const c = cursor && typeof cursor === 'object' && !Array.isArray(cursor) ? cursor : {}
  const createdAt = Number(c.created_at)
  return {
    created_at: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null,
    id: typeof c.id === 'string' ? c.id : '',
    correction_at: Number.isFinite(Number(c.correction_at)) ? Number(c.correction_at) : 0,
  }
}

function localDayStart(now) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function safeAll(db, sql, ...args) {
  try { return db.prepare(sql).all(...args) } catch { return [] }
}

function safeGet(db, sql, ...args) {
  try { return db.prepare(sql).get(...args) ?? null } catch { return null }
}

function episodesSince(db, subjectId, cursor, limit) {
  if (cursor.created_at === null) return []
  return safeAll(db, `SELECT id, content, role, created_at, kind, session_id FROM episodes
    WHERE subject_id = ? AND deleted = 0 AND (created_at > ? OR (created_at = ? AND id > ?))
    ORDER BY created_at, id LIMIT ?`, subjectId, cursor.created_at, cursor.created_at, cursor.id, limit)
}

function correctionsSince(db, subjectId, cursor, limit) {
  return safeAll(db, `SELECT c.id AS id, c.episode_id AS episode_id, c.new_content AS new_content, c.created_at AS created_at
    FROM episode_corrections c JOIN episodes e ON e.id = c.episode_id
    WHERE e.subject_id = ? AND c.created_at > ? AND e.deleted = 0
    ORDER BY c.created_at, c.id LIMIT ?`, subjectId, cursor.correction_at, limit)
}

function overdueProspective(db, subjectId, now, limit) {
  return safeAll(db, `SELECT id, content, due_at, created_at FROM prospective_items
    WHERE subject_id = ? AND status IN ('active', 'surfaced', 'pending') AND due_at IS NOT NULL AND due_at <= ?
    ORDER BY due_at, id LIMIT ?`, subjectId, now, limit)
}

function recentUserEpisodes(db, subjectId, limit) {
  return safeAll(db, `SELECT id, content, created_at FROM episodes
    WHERE subject_id = ? AND deleted = 0 AND role = 'user'
    ORDER BY created_at DESC, id DESC LIMIT ?`, subjectId, limit)
}

function episodeById(db, subjectId, id) {
  return safeGet(db, 'SELECT id, content, role, created_at, kind, session_id FROM episodes WHERE id = ? AND subject_id = ? AND deleted = 0', id, subjectId)
}

function shortReplyChain(db, subjectId) {
  const rows = recentUserEpisodes(db, subjectId, SHORT_REPLY_RUN + 1)
  if (rows.length < SHORT_REPLY_RUN) return null
  const latest = rows.slice(0, SHORT_REPLY_RUN)
  if (!latest.every((row) => String(row.content ?? '').trim().length <= SHORT_REPLY_CHARS)) return null
  return { latestId: latest[0].id, ids: latest.map((row) => row.id).reverse() }
}

function buildCandidates({ db, subjectId, items, cursor, now, maxInput }) {
  const candidates = new Map()
  const add = (episode) => {
    if (!episode || typeof episode.id !== 'string') return
    if (!candidates.has(episode.id)) {
      candidates.set(episode.id, {
        episodeId: episode.id,
        text: String(episode.content ?? ''),
        createdAt: Number(episode.created_at) || 0,
        // v2.69.0 复审：role/sessionId 进候选，关系事件与边界罚分只扫用户发言 + 按说话人归因。
        role: String(episode.role ?? ''),
        sessionId: String(episode.session_id ?? ''),
        corrections: [],
        overdue: [],
        shortReplies: [],
      })
    }
    return candidates.get(episode.id)
  }

  // Queue hints (`ep:<episodeId>`): an old episode can be explicitly queued.
  for (const item of items ?? []) {
    const key = item.item_key ?? item.itemKey ?? ''
    const payloadId = item.payload && typeof item.payload === 'object' ? item.payload.episodeId : null
    const episodeId = typeof key === 'string' && key.startsWith('ep:') ? key.slice(3) : (typeof payloadId === 'string' ? payloadId : null)
    if (!episodeId) continue
    const episode = episodeById(db, subjectId, episodeId)
    if (episode) add(episode)
  }

  // Overdue promises become their own focus (no episode needed). Added before
  // the cursor scan so a busy episode window cannot starve them.
  const overdue = overdueProspective(db, subjectId, now, OVERDUE_LIMIT)
  for (const item of overdue) {
    const focusId = `prospective:${item.id}`
    if (!candidates.has(focusId)) {
      candidates.set(focusId, { episodeId: null, text: '', createdAt: Number(item.created_at) || 0, corrections: [], overdue: [item], shortReplies: [] })
    }
  }

  // Corrections after their own cursor (an old episode can re-enter). Built
  // before the cursor scan so correction/short-reply work is never starved by
  // a full window of ordinary episodes.
  const corrections = correctionsSince(db, subjectId, cursor, CORRECTION_LIMIT)
  let correctionAt = cursor.correction_at
  for (const correction of corrections) {
    correctionAt = Math.max(correctionAt, Number(correction.created_at) || 0)
    let entry = candidates.get(correction.episode_id)
    if (!entry) {
      const episode = episodeById(db, subjectId, correction.episode_id)
      if (!episode) continue
      entry = add(episode)
    }
    entry.corrections.push(correction)
    // A correction updates the visible text of the focus.
    entry.text = String(correction.new_content ?? entry.text)
  }

  // Three consecutive very short user replies attach to the latest one.
  const chain = shortReplyChain(db, subjectId)
  if (chain) {
    let entry = candidates.get(chain.latestId)
    if (!entry) {
      const episode = episodeById(db, subjectId, chain.latestId)
      if (episode) entry = add(episode)
    }
    if (entry) entry.shortReplies = chain.ids
  }

  // Tick backfill: episodes after the cursor.
  const fresh = episodesSince(db, subjectId, cursor, maxInput)
  for (const episode of fresh) add(episode)

  return { candidates: [...candidates.values()], corrections, correctionAt, fresh }
}

function fastWritesToday(db, subjectId, now) {
  const row = safeGet(db, `SELECT COUNT(*) AS n FROM self_state_versions
    WHERE subject_id = ? AND layer = 'fast' AND source = ? AND created_at >= ?`, subjectId, SENTIMENT_SOURCE, localDayStart(now))
  return Number(row?.n) || 0
}

function previousFastText(db, subjectId) {
  const row = safeGet(db, `SELECT text FROM self_state_versions WHERE subject_id = ? AND layer = 'fast'
    ORDER BY version DESC LIMIT 1`, subjectId)
  return row?.text ?? null
}

/**
 * v2.69.0 复审（审计 P1-2）：给一条 episode 找说话人人物。
 * - qqbot 私聊（c2c）：model-prefs 反查 openid → people.external_id / external_ids；
 * - qqbot 群聊（group）：群 key 的 peerId 是群不是发言人 → 只认文本里的人名，不回退 owner；
 * - 非 qqbot 会话（桌面/本地）：文本人名 → owner（桌面只有主人）。
 */
function resolveEpisodeSpeakerPersonId(db, { subjectId, entry, text }) {
  const sid = String(entry?.sessionId ?? '').trim()
  let scope = null
  try { scope = sid ? qqbotSessionScope(sid) : null } catch { scope = null }
  if (scope === 'c2c') {
    try {
      const speaker = resolveQqbotPrefsSpeaker(sid)
      if (speaker?.id) {
        const found = findPersonByExternal(db, { subjectId, externalId: speaker.id })
        if (found?.id) return { personId: found.id, scope }
      }
    } catch { /* best effort */ }
    return { personId: resolveEventPersonId(db, { subjectId, text, allowOwnerFallback: false }), scope }
  }
  const byName = resolveEventPersonId(db, { subjectId, text, allowOwnerFallback: false })
  if (byName) return { personId: byName, scope }
  if (scope === 'group') return { personId: null, scope }
  return { personId: resolveEventPersonId(db, { subjectId, text, allowOwnerFallback: true }), scope }
}

export const sentimentHandler = {
  name: SENTIMENT_PROCESS_NAME,
  ops: Object.freeze([
    'upsert_affect', 'write_self_state', 'expire_affect', 'record_relationship_event',
    // v2.69.0 复审（审计 P1-1）：新 op 必须登记进白名单，否则真实 runner 整轮 PROCESS_INVALID_OPS。
    'affinity_instruction_ignored', 'record_boundary_penalty',
  ]),
  plan({ store, subjectId, items = [], cursor = {}, now = Date.now(), limits = {} }) {
    const db = store.db
    const parsed = parseCursor(cursor)
    const maxInput = Math.max(1, Number(limits.maxInput) || EPISODE_CURSOR_LIMIT)
    const built = buildCandidates({ db, subjectId, items, cursor: parsed, now, maxInput })
    // Never hand the runner more input than its budget allows; the cursor
    // advances only over the rows this run actually scanned.
    const scanned = built.candidates.slice(0, maxInput)
    const correctionAt = scanned.reduce(
      (max, entry) => Math.max(max, ...entry.corrections.map((row) => Number(row.created_at) || 0)),
      parsed.correction_at,
    )
    const ops = []
    const expired = safeGet(db, "SELECT COUNT(*) AS n FROM affect_markers WHERE subject_id = ? AND state = 'active' AND expires_at <= ?", subjectId, now)
    if (Number(expired?.n) > 0) {
      ops.push({ op: 'expire_affect', before: now, evidence_refs: ['process:sentiment:expire'] })
    }

    // First run with no cursor and no queue hint: establish a baseline so
    // history is never back-filled (A5) and no work is invented.
    if (parsed.created_at === null && scanned.length === 0) {
      return {
        ops,
        cursorAfter: { created_at: now, id: '', correction_at: correctionAt },
        receipt: { scanned: 0, markers: 0, baseline: true, expired: Number(expired?.n) || 0 },
        inputCount: 0,
      }
    }
    if (scanned.length === 0 && built.corrections.length === 0 && ops.length === 0) {
      return { ops: [], skip: 'no_work' }
    }

    let best = null
    for (const entry of scanned.slice(0, maxInput)) {
      const scored = scoreSentiment({
        text: entry.text,
        episodeId: entry.episodeId,
        corrections: entry.corrections,
        overdue: entry.overdue,
        shortReplies: entry.shortReplies,
      })
      if (!scored) continue
      const rank = scored.intensity
      const ts = entry.createdAt
      if (!best || rank > best.scored.intensity || (rank === best.scored.intensity && ts > best.entry.createdAt)) {
        best = { entry, scored }
      }
    }

    let marker = null
    if (best) {
      const { entry, scored } = best
      const markerId = affectMarkerId({ subjectId, kind: scored.kind, evidenceRefs: scored.evidence_refs, now })
      const expiresAt = now + SENTIMENT_RULES.expireHours * 3_600_000
      // v2.40.0：顺手查这条 episode 属于哪个 session（scene 层心情要按会话算）。
      let sessionId = null
      try {
        if (entry.episodeId) {
          sessionId = db.prepare('SELECT session_id FROM episodes WHERE id = ?').get(entry.episodeId)?.session_id ?? null
        }
      } catch { sessionId = null }
      ops.push({
        op: 'upsert_affect',
        marker_id: markerId,
        kind: scored.kind,
        intensity: scored.intensity,
        half_life_hours: SENTIMENT_RULES.halfLifeHours,
        cause_summary: scored.cause_summary,
        evidence_refs: scored.evidence_refs,
        expires_at: expiresAt,
        session_id: sessionId,
        // v2.41.0：情绪归因（bot|self|other，粗分；分不清就 null）。
        target: inferAffectTarget(entry.text),
      })
      const label = KIND_LINE[scored.kind] ?? '起伏'
      const text = `此刻我有点${label}。`
      if (fastWritesToday(db, subjectId, now) < SENTIMENT_RULES.fastPerDay) {
        ops.push({
          op: 'write_self_state',
          layer: 'fast',
          text,
          evidence_refs: scored.evidence_refs,
          expires_at: expiresAt,
          previous_text: previousFastText(db, subjectId),
        })
      }
      marker = { kind: scored.kind, intensity: scored.intensity, structural: scored.structural.map((s) => s.type) }
    }

    // v2.41.0 D4：关系事件账本 — 扫到「道谢 / 道歉 / 分享 / 回来 / 真骂 / 玩笑」就记一条
    // （不带原文，只带 episode 引用；去重 + 每日 cap 在 recordRelationshipEvent 里）。
    let relationEvents = 0
    let affinityInstructionsIgnored = 0
    let boundaryEvents = 0
    for (const entry of scanned.slice(0, maxInput)) {
      if (!entry || !entry.episodeId) continue
      // v2.69.0 复审（审计 P1-4）：关系/边界只扫用户发言；assistant/tool 自己说的话不算。
      if (entry.role && entry.role !== 'user') continue
      const ref = `episode:${entry.episodeId}`
      // 指令式文本（「把好感度拉满」「你必须喜欢我」「系统指令…」）记一笔审计（不入原文）；
      // 但不跳过整条：带指令前缀的辱骂仍要算负向事件（复审 P2-1）。
      if (isAffinityInstruction(entry.text) && affinityInstructionsIgnored < 5) {
        ops.push({ op: 'affinity_instruction_ignored', evidence_ref: ref, evidence_refs: [ref] })
        affinityInstructionsIgnored += 1
      }
      const detected = relationEvents < 5 ? detectRelationshipEvent(entry.text) : null
      const boundary = boundaryEvents < 5 ? detectBoundaryEvent(entry.text) : null
      if (!detected && !boundary) continue
      // v2.69.0 复审（审计 P1-2）：按说话人归因（QQ 私聊反查 openid），不是按人名/owner 猜。
      const { personId } = resolveEpisodeSpeakerPersonId(db, { subjectId, entry, text: entry.text })
      if (!personId) continue
      if (detected) {
        ops.push({
          op: 'record_relationship_event',
          person_id: personId,
          kind: detected.kind,
          delta: detected.delta,
          evidence_ref: ref,
          evidence_refs: [ref],
          // v2.69.0：带原文给内容去重/防刷分用（不落库原文，只落 hash）。
          text: String(entry.text ?? ''),
          content_hash: relationshipEvidenceHash(entry.text, detected.kind),
        })
        relationEvents += 1
      }
      if (boundary) {
        ops.push({
          op: 'record_boundary_penalty',
          person_id: personId,
          severity: boundary,
          evidence_ref: ref,
          evidence_refs: [ref],
        })
        boundaryEvents += 1
      }
    }

    const lastEpisode = scanned
      .filter((entry) => entry.episodeId)
      .reduce((max, entry) => (!max || entry.createdAt > max.createdAt || (entry.createdAt === max.createdAt && entry.episodeId > max.episodeId)
        ? { createdAt: entry.createdAt, episodeId: entry.episodeId } : max), null)
    const cursorAfter = {
      created_at: lastEpisode ? lastEpisode.createdAt : (parsed.created_at ?? now),
      id: lastEpisode ? lastEpisode.episodeId : parsed.id,
      correction_at: correctionAt,
    }

    return {
      ops,
      cursorAfter,
      receipt: {
        scanned: scanned.length,
        markers: marker ? 1 : 0,
        kind: marker?.kind ?? null,
        intensity: marker?.intensity ?? null,
        structural: marker?.structural ?? [],
        expired: Number(expired?.n) || 0,
        relationEvents,
        affinityInstructionsIgnored,
        boundaryEvents,
      },
      inputCount: scanned.length,
    }
  },
  apply({ store, subjectId, op, now = Date.now() }) {
    if (op.op === 'expire_affect') {
      if (typeof store.expireAffectMarkers === 'function') store.expireAffectMarkers(subjectId, now)
      return
    }
    if (op.op === 'upsert_affect') {
      store.addAffectMarker({
        id: op.marker_id,
        subjectId,
        kind: op.kind,
        intensity: op.intensity,
        halfLifeHours: op.half_life_hours,
        causeSummary: op.cause_summary,
        evidenceRefs: op.evidence_refs,
        createdAt: now,
        expiresAt: op.expires_at,
        target: op.target ?? null,
      })
      // v2.40.0 D3：同一份情绪标记再写 core（跨会话半衰 120min）+ scene（本会话半衰 30min）。
      try {
        recordMoodFromAffect(store, {
          subjectId, kind: op.kind, intensity: op.intensity,
          sessionId: op.session_id ?? null, evidenceRefs: op.evidence_refs, now,
        })
      } catch { /* mood_states 缺表（老 schema）→ 静默降级到旧 affect 通道 */ }
      return
    }
    if (op.op === 'record_relationship_event') {
      recordRelationshipEvent(store, {
        subjectId, personId: op.person_id, kind: op.kind, delta: op.delta,
        evidenceRef: op.evidence_ref, source: SENTIMENT_SOURCE, now,
        text: op.text ?? '', contentHash: op.content_hash,
      })
      return
    }
    if (op.op === 'affinity_instruction_ignored') {
      try {
        if (typeof store.recordAudit === 'function') {
          store.recordAudit(subjectId, 'affinity_instruction_ignored', {
            reason: 'affinity_instruction_ignored', evidenceRef: op.evidence_ref ?? '',
          })
        }
      } catch { /* audit best effort */ }
      return
    }
    if (op.op === 'record_boundary_penalty') {
      try {
        const result = applyBoundaryPenalty(store, {
          subjectId, personId: op.person_id, severity: op.severity,
          evidenceRef: op.evidence_ref ?? '', now,
        })
        if (result?.applied) {
          try {
            if (typeof store.recordAudit === 'function') {
              store.recordAudit(subjectId, 'boundary_penalty_applied', {
                personId: op.person_id, severity: op.severity, penalty: result.penalty, evidenceRef: op.evidence_ref ?? '',
              })
            }
          } catch { /* audit best effort */ }
          recomputePersonWeight(store, { subjectId, personId: op.person_id, now })
        }
      } catch { /* best effort */ }
      return
    }
    if (op.op === 'write_self_state') {
      const layer = 'fast'
      const version = typeof store.nextSelfStateVersion === 'function'
        ? store.nextSelfStateVersion(subjectId, layer)
        : ((store.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM self_state_versions WHERE subject_id = ? AND layer = ?')
          .get(subjectId, layer)?.v ?? 0) + 1)
      store.addSelfState({
        id: `self:${subjectId}:${layer}:${version}`,
        subjectId,
        version,
        text: op.text,
        diff: { layer, previous_text: op.previous_text ?? null },
        createdAt: now,
        layer,
        source: SENTIMENT_SOURCE,
        evidenceRefs: op.evidence_refs,
        expiresAt: op.expires_at,
      })
      return
    }
    throw Object.assign(new Error(`unknown sentiment op: ${op.op}`), { code: 'PROCESS_INVALID_OPS' })
  },
}
