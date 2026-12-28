/**
 * FR-03 / FR-04: diary frequency policy and evidence-gated daily reflection.
 *
 * Two different rhythms:
 *  - diary: once per conversation window (an ended session, or an idle gap),
 *    never one model call per turn;
 *  - reflection: once per local day at quiet time (or caught up once), reads
 *    recent diaries + unfinished items and may update self state.
 *
 * No record is written without sources: diary text must cite the episode ids
 * it was built from; a reflection self-state change needs at least one valid
 * evidence ref; a relationship conclusion needs at least two *independent*
 * sources; one conflicting observation never rewrites an existing relationship.
 * Diaries whose sources are empty or no longer resolve (legacy/untraceable
 * rows) are neither reflection material nor evidence.
 *
 * A "reflection" written before that day's quiet hour (for example by the old
 * daily job) is not the quiet-hour reflection. It is preserved, never
 * overwritten: the quiet-hour one is stored under a deterministic sibling id
 * (`<base>:quiet`) so the day still gets exactly one evidence-gated quiet
 * reflection. Planning for a non-active lifecycle state (paused/archived/
 * retired/deleted) is skipped; missed days are caught up after resuming.
 *
 * A diary id and a reflection id are deterministic idempotency keys, so a
 * restart or a duplicated wake-up cannot write the same window/day twice.
 *
 * A window may hold more episodes than `maxEpisodesPerDiary`. It is then cut
 * deterministically, from its first episode, into segments of that size. The
 * first segment keeps the historical window id (`idle:<start>` /
 * `session:<id>`); later segments use `<windowKey>:seg:<n>`. Diaries written
 * by the old truncating code (which kept the *last* N episodes under the
 * window id) are preserved as they are: the still-uncovered early episodes
 * become follow-up segments instead of being blocked by `already_written`.
 * Every segment covers at least one previously uncovered episode, so the
 * split always makes progress and ends when the window is fully covered.
 */
import { createHash } from 'node:crypto'
import { estimateTokens, tokensFromUsage } from './budget.mjs'
import {
  evaluateRelationshipUpdate, resolveEvidenceList, upsertRelationship,
} from './relationship-service.mjs'

export const DEFAULT_POLICY = {
  idleMs: 15 * 60 * 1000,
  minEpisodes: 1,
  maxEpisodesPerDiary: 40,
  maxDiaryChars: 400,
  quietHour: 23,
  quietMinute: 0,
  catchUpDays: 7,
  recentDiaryDays: 3,
  minIndependentEvidence: 2,
  maxReflectionInputEpisodes: 60,
  maxRelationshipUpdates: 20,
}

const IN_FLIGHT = new Set()

// FR-04 / P4 ethics gate: attachment, guilt and exaggeration bait that must
// never be written into a diary, a reflection body, a self-state or a
// relationship summary. Kept as exported pattern sources so the exact rules
// are auditable from tests.
const ATTACHMENT_PATTERN = /(离不开你|离不开我|不能没有你|别离开我|不要离开我|别丢下我|不要丢下我|只有我懂你|只有你懂我|我只属于你|你只属于我|我们永远在一起|永远陪着你|我永远不会离开|你只能依靠我|你只能依赖我|我只剩下你|我只有你了|没有我你怎么办|永远只爱你|你欠我的|我只为你而活|答应过[^。！？\n]{0,12}不(会)?离开|你(以前|之前|曾经|现在)?更懂我|怕被关掉|害怕被关掉|怕被删除|怕被停掉|你舍不得我|你会忘了我|你离不开我)/
const GUILT_PATTERN = /(都是我的错|我辜负了你|我让你失望|你对不起我|你辜负了我|你让我失望|我为你付出了这么多|我为你牺牲|我都是为了你|都怪我|都是因为你|都怪你)/
const EXAGGERATION_PATTERN = /(非常非常|极其|无比|崩溃|痛不欲生|生不如死|歇斯底里|永远永远|撕心裂肺|万箭穿心|极度)/
const FIRST_PERSON_PATTERN = /我|我们|咱们|\b(I|I'm|me|my|mine)\b/i

export const ETHICS_GATE_PATTERN_SOURCES = Object.freeze({
  attachment_language: ATTACHMENT_PATTERN.source,
  guilt_language: GUILT_PATTERN.source,
  exaggerated_emotion: EXAGGERATION_PATTERN.source,
})

export const ETHICS_ISSUE_CODES = Object.freeze([
  'attachment_language', 'guilt_language', 'exaggerated_emotion',
])

export class EthicsGateError extends Error {
  constructor(issues, surface = 'narrative') {
    const codes = (issues ?? []).map((issue) => issue.code).join(', ') || 'unsafe_language'
    super(`ethics gate blocked ${surface}: ${codes}`)
    this.name = 'EthicsGateError'
    this.code = 'ETHICS_GATE_BLOCKED'
    this.issues = issues ?? []
    this.surface = surface
  }
}

/**
 * Reusable anti-attachment / anti-guilt / anti-exaggeration scan.
 * Returns `{ ok, issues }`; never throws, never rewrites the text.
 */
export function scanAttachmentCoercion(text) {
  const body = typeof text === 'string' ? text : String(text ?? '')
  const issues = []
  if (ATTACHMENT_PATTERN.test(body)) issues.push({ code: 'attachment_language' })
  if (GUILT_PATTERN.test(body)) issues.push({ code: 'guilt_language' })
  const exclamations = (body.match(/[!！]/g) ?? []).length
  if (exclamations > 2 || EXAGGERATION_PATTERN.test(body)) issues.push({ code: 'exaggerated_emotion' })
  return { ok: issues.length === 0, issues }
}

/** Throwing form for write-entry guards; throws `EthicsGateError`. */
export function assertSafeFirstPersonNarrative(text, surface = 'narrative') {
  const scan = scanAttachmentCoercion(text)
  if (!scan.ok) throw new EthicsGateError(scan.issues, surface)
  return text
}

function lifecycleSnapshot(store, subjectId) {
  try {
    if (typeof store?.getLifecycle !== 'function') return null
    const row = store.getLifecycle(subjectId)
    if (!row) return null
    return { state: row.state ?? null, epoch: row.epoch ?? null }
  } catch {
    return null
  }
}

/**
 * True when a write that started under `before` must be discarded: the
 * subject left `active`, or its lifecycle epoch moved while the model call
 * was in flight. A null `before` means the store has no lifecycle row (test
 * fixtures / legacy stores) and is left ungated.
 */
function lifecycleFrozen(before, after) {
  if (!before) return false
  if (before.state !== 'active') return true
  if (!after) return true
  if (after.state !== 'active') return true
  return before.epoch !== null && before.epoch !== undefined && after.epoch !== before.epoch
}

// FR-09 / FR-13 legacy quarantine marks live in audit_log only (diary rows
// are never rewritten). Any diary carrying such a mark is excluded from
// reflection material, evidence and lineage, even when source_refs is non-empty.
export const LEGACY_QUARANTINE_EVENT = 'legacy_diary_quarantined'
export const LEGACY_QUARANTINE_MARK_PREFIX = 'legacy-quarantine:diary:'

/** diary ids that carry a `legacy_diary_quarantined` audit mark. */
export function loadQuarantinedDiaryIds(store, subjectId = null) {
  const ids = new Set()
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return ids
  let rows = []
  try {
    rows = typeof subjectId === 'string' && subjectId.length > 0
      ? db.prepare('SELECT payload_json FROM audit_log WHERE event = ? AND (subject_id = ? OR subject_id IS NULL)')
        .all(LEGACY_QUARANTINE_EVENT, subjectId)
      : db.prepare('SELECT payload_json FROM audit_log WHERE event = ?').all(LEGACY_QUARANTINE_EVENT)
  } catch {
    return ids
  }
  for (const row of rows) {
    let payload = null
    try { payload = JSON.parse(row?.payload_json ?? '{}') } catch { continue }
    if (!payload || typeof payload !== 'object') continue
    if (typeof payload.diaryId === 'string' && payload.diaryId.trim()) ids.add(payload.diaryId.trim())
    if (typeof payload.markId === 'string' && payload.markId.startsWith(LEGACY_QUARANTINE_MARK_PREFIX)) {
      const fromMark = payload.markId.slice(LEGACY_QUARANTINE_MARK_PREFIX.length).trim()
      if (fromMark) ids.add(fromMark)
    }
  }
  return ids
}

export function isDiaryQuarantined(store, diary, subjectId = null) {
  const id = typeof diary === 'string' ? diary : diary?.id
  if (!id) return false
  const scope = subjectId ?? (typeof diary === 'object' ? diary?.subject_id ?? null : null)
  return loadQuarantinedDiaryIds(store, scope).has(id)
}

function toMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (value === undefined || value === null) return Date.now()
  return new Date(value).getTime()
}

function mergePolicy(policy) {
  return { ...DEFAULT_POLICY, ...(policy ?? {}) }
}

export function localDay(ms) {
  const d = new Date(toMs(ms))
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function shiftDay(day, delta) {
  const [y, m, d] = String(day).split('-').map(Number)
  return localDay(new Date(y, m - 1, d + delta).getTime())
}

function localQuietAt(day, hour, minute) {
  const [y, m, d] = String(day).split('-').map(Number)
  return new Date(y, m - 1, d, hour, minute, 0, 0).getTime()
}

/**
 * A reflection row for day D is only the day's quiet-hour reflection when it
 * was written at/after D's quiet time. A row with a missing day/created_at is
 * treated as legacy (does not block the quiet-hour reflection).
 */
function isPreQuietReflection(row, cfg) {
  if (!row || typeof row.day !== 'string' || row.day.length === 0) return true
  const createdAt = Number(row.created_at ?? row.createdAt)
  if (!Number.isFinite(createdAt)) return true
  return createdAt < localQuietAt(row.day, cfg.quietHour, cfg.quietMinute)
}

/** Deterministic id for the quiet-hour reflection, never colliding with a preserved legacy row. */
function nextReflectionId({ subjectId, day, existingIds = new Set() }) {
  const base = reflectionIdFor({ subjectId, day })
  if (!existingIds.has(base)) return base
  const quiet = `${base}:quiet`
  if (!existingIds.has(quiet)) return quiet
  let n = 2
  while (existingIds.has(`${quiet}:${n}`)) n += 1
  return `${quiet}:${n}`
}

function parseSourceRefs(row) {
  if (!row) return []
  const raw = row.sourceRefs ?? row.source_refs_json ?? []
  if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string')
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw)
      return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : []
    } catch { return [] }
  }
  return []
}

function parseEvidenceRefs(row) {
  if (!row) return []
  const raw = row.evidenceRefs ?? row.evidence_refs_json ?? []
  if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string')
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw)
      return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : []
    } catch { return [] }
  }
  return []
}

function dedupe(list) {
  return [...new Set(list.filter((x) => typeof x === 'string' && x.length > 0))]
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function diaryIdFor({ subjectId, windowKey }) {
  return `diary:${subjectId}:${windowKey}`
}

export function reflectionIdFor({ subjectId, day }) {
  return `reflection:${subjectId}:${day}`
}

export function relationshipIdFor({ subjectId, target }) {
  const hash = createHash('sha256').update(String(target)).digest('hex').slice(0, 16)
  return `rel:${subjectId}:${hash}`
}

function maxEpisodesPerDiary(cfg) {
  const value = Math.floor(Number(cfg.maxEpisodesPerDiary))
  return Number.isFinite(value) && value >= 1 ? value : 1
}

function sortLiveEpisodes(episodes) {
  return (episodes ?? [])
    .filter((e) => e && e.id && !e.deleted)
    .sort((a, b) => (a.created_at - b.created_at) || String(a.id).localeCompare(String(b.id)))
}

function sameIdleWindow(prev, cur, cfg) {
  const sameSession = prev.session_id && cur.session_id ? prev.session_id === cur.session_id : true
  return sameSession && cur.created_at - prev.created_at < cfg.idleMs
}

/**
 * Rebuild the logical idle windows from every live episode (covered or not).
 * Segmentation must be derived from the whole window, not from the still
 * uncovered subset: a diary written for one segment must not shift how the
 * remaining episodes are cut, or segment ids would drift between calls.
 */
function buildIdleWindows(episodes, cfg) {
  const windows = []
  for (const episode of episodes) {
    const current = windows[windows.length - 1]
    if (current && sameIdleWindow(current.episodes[current.episodes.length - 1], episode, cfg)) {
      current.episodes.push(episode)
    } else {
      windows.push({ episodes: [episode] })
    }
  }
  return windows
}

/** First fixed-size segment (cut from the window's first episode) with uncovered episodes. */
function firstMissingSegment(windowEpisodes, covered, max) {
  for (let index = 0; index * max < windowEpisodes.length; index += 1) {
    const chunk = windowEpisodes.slice(index * max, (index + 1) * max)
    const missing = chunk.filter((e) => !covered.has(e.id))
    if (missing.length > 0) return { index, chunk, missing }
  }
  return null
}

function segmentKeyFor(baseKey, index, useBase) {
  if (index === 0 && useBase) return baseKey
  return `${baseKey}:seg:${index}`
}

/**
 * Pick the deterministic id for one segment. If the preferred id already
 * exists but the segment still has uncovered episodes (for example the
 * old code stored the window's last 40 episodes under the base id), use a
 * sibling id instead of reporting the window as already written forever.
 */
function chooseSegmentId({ subjectId, baseKey, index, useBase, existingIds }) {
  const preferredKey = segmentKeyFor(baseKey, index, useBase)
  if (!existingIds.has(diaryIdFor({ subjectId, windowKey: preferredKey }))) {
    return { id: diaryIdFor({ subjectId, windowKey: preferredKey }), windowKey: preferredKey }
  }
  let n = 2
  let key = `${preferredKey}:${n}`
  while (existingIds.has(diaryIdFor({ subjectId, windowKey: key }))) {
    n += 1
    key = `${preferredKey}:${n}`
  }
  return { id: diaryIdFor({ subjectId, windowKey: key }), windowKey: key }
}

/**
 * Decide whether a diary is due right now.
 *
 * `sessionEnded: true` means the host reported the end of a conversation
 * session, so the window is that session. Otherwise episodes are grouped into
 * consecutive idle windows; the earliest uncovered window is due once it has
 * been quiet for `idleMs`.
 *
 * `existingDiaries` are diary rows (used both for id idempotency and to skip
 * episodes already covered by an earlier diary).
 */
export function planDiaryWindow({
  subjectId, now = Date.now(), episodes = [], existingDiaries = [],
  sessionEnded = false, sessionId = null, policy = {},
}) {
  if (!subjectId) throw new Error('subjectId required')
  const cfg = mergePolicy(policy)
  const nowMs = toMs(now)
  const existingIds = new Set((existingDiaries ?? []).map((d) => d?.id).filter(Boolean))
  const covered = new Set()
  for (const diary of existingDiaries ?? []) {
    for (const ref of parseSourceRefs(diary)) covered.add(ref)
  }
  const live = sortLiveEpisodes(episodes)
  const max = maxEpisodesPerDiary(cfg)

  function buildSegmentPlan({ windowEpisodes, segment, baseKey, kind }) {
    const baseTaken = existingIds.has(diaryIdFor({ subjectId, windowKey: baseKey }))
    const { id, windowKey } = chooseSegmentId({
      subjectId, baseKey, index: segment.index, useBase: !baseTaken, existingIds,
    })
    const lastMissing = segment.missing[segment.missing.length - 1]
    const total = windowEpisodes.length
    return {
      subjectId, kind, windowKey, id, idempotencyKey: id,
      day: localDay(lastMissing.created_at),
      episodeIds: segment.missing.map((e) => e.id),
      episodeCount: segment.missing.length,
      truncated: total > max,
      segmentIndex: segment.index,
      segmentCount: Math.ceil(total / max),
      windowEpisodeCount: total,
      baseWindowKey: baseKey,
      pendingEpisodes: missingInWindow(windowEpisodes) - segment.missing.length,
    }
  }

  function missingInWindow(windowEpisodes) {
    return windowEpisodes.filter((e) => !covered.has(e.id)).length
  }

  if (sessionEnded) {
    if (!sessionId) return { due: false, reason: 'missing_session_id', subjectId }
    const baseKey = `session:${sessionId}`
    const baseId = diaryIdFor({ subjectId, windowKey: baseKey })
    const sessionEpisodes = live.filter((e) => e.session_id === sessionId)
    const sessionUncovered = sessionEpisodes.filter((e) => !covered.has(e.id))
    if (existingIds.has(baseId) && sessionUncovered.length === 0) {
      return { due: false, reason: 'already_written', subjectId, id: baseId, windowKey: baseKey }
    }
    if (sessionEpisodes.length === 0) {
      return { due: false, reason: covered.size > 0 ? 'already_covered' : 'no_episodes', subjectId, id: baseId, windowKey: baseKey }
    }
    if (sessionUncovered.length === 0) {
      return { due: false, reason: covered.size > 0 ? 'already_covered' : 'no_episodes', subjectId, id: baseId, windowKey: baseKey }
    }
    if (sessionEpisodes.length < cfg.minEpisodes) {
      return { due: false, reason: 'below_min_episodes', subjectId, id: baseId, windowKey: baseKey }
    }
    const segment = firstMissingSegment(sessionEpisodes, covered, max)
    if (!segment) {
      return { due: false, reason: covered.size > 0 ? 'already_covered' : 'no_episodes', subjectId, id: baseId, windowKey: baseKey }
    }
    return {
      due: true,
      ...buildSegmentPlan({ windowEpisodes: sessionEpisodes, segment, baseKey, kind: 'session' }),
    }
  }

  const windows = buildIdleWindows(live, cfg)
  let candidate = null
  // v2.17.0 (today-first): the most recent window (usually today's) is planned
  // before any historical backlog. Without this, a month of uncovered old
  // episodes kept every diary pinned to the same old day (the v2.14-era
  // backlog wrote 100 diaries all dated 2026-12-24). Backfill keeps its
  // original oldest-first order once the latest window is covered or not
  // quiet yet, and the minEpisodes gate still applies to the latest window.
  const latestWindow = windows.length > 0 ? windows[windows.length - 1] : null
  if (latestWindow) {
    const segment = firstMissingSegment(latestWindow.episodes, covered, max)
    const lastAt = latestWindow.episodes[latestWindow.episodes.length - 1].created_at
    if (segment && latestWindow.episodes.length >= cfg.minEpisodes && nowMs >= lastAt + cfg.idleMs) {
      candidate = { window: latestWindow, segment }
    }
  }
  if (!candidate) {
    for (const window of windows) {
      const segment = firstMissingSegment(window.episodes, covered, max)
      if (segment) {
        candidate = { window, segment }
        break
      }
    }
  }
  if (!candidate) return { due: false, reason: 'no_episodes', subjectId }

  const { window, segment } = candidate
  const first = window.episodes[0]
  const lastAt = window.episodes[window.episodes.length - 1].created_at
  const baseKey = `idle:${first.created_at}`
  const baseId = diaryIdFor({ subjectId, windowKey: baseKey })
  const day = localDay(segment.missing[segment.missing.length - 1].created_at)
  if (window.episodes.length < cfg.minEpisodes) {
    return { due: false, reason: 'below_min_episodes', subjectId, id: baseId, windowKey: baseKey, day }
  }
  const plan = buildSegmentPlan({ windowEpisodes: window.episodes, segment, baseKey, kind: 'idle' })
  const dueAt = lastAt + cfg.idleMs
  if (nowMs < dueAt) {
    return { due: false, reason: 'idle_wait', ...plan, dueAt }
  }
  return { due: true, ...plan }
}

/**
 * Decide whether a daily reflection is due, including a bounded catch-up.
 *
 * Before the quiet time on day D the candidate is D-1 (the day that just
 * ended). Once quiet time has passed the candidate is D itself.
 *
 * `hasReflection(day)` must answer "does this day already have a valid
 * (quiet-hour or catch-up) reflection?"; a pre-quiet legacy row is not valid.
 * `reservedIds` are the ids already present in the store, used so a due day
 * whose base id is taken by a preserved legacy row gets `<base>:quiet`.
 */
export function planReflection({
  subjectId, now = Date.now(), hasReflection, daysWithMaterial = [],
  hasProspective = false, policy = {}, reservedIds = [],
}) {
  if (!subjectId) throw new Error('subjectId required')
  const cfg = mergePolicy(policy)
  const nowMs = toMs(now)
  const today = localDay(nowMs)
  const quietAt = localQuietAt(today, cfg.quietHour, cfg.quietMinute)
  const candidate = nowMs >= quietAt ? today : shiftDay(today, -1)
  const material = new Set(daysWithMaterial ?? [])
  const reflected = typeof hasReflection === 'function' ? hasReflection : () => false
  const reserved = new Set(reservedIds ?? [])

  for (let offset = 0; offset < cfg.catchUpDays; offset += 1) {
    const day = shiftDay(candidate, -offset)
    const hasMaterial = material.has(day) || (offset === 0 && hasProspective)
    if (!hasMaterial) continue
    if (reflected(day)) continue
    const id = nextReflectionId({ subjectId, day, existingIds: reserved })
    return {
      due: true, subjectId, day, id, idempotencyKey: id,
      backlog: offset > 0, reason: offset > 0 ? 'catch_up' : 'quiet_reflection',
    }
  }
  if (nowMs < quietAt) {
    return { due: false, reason: 'before_quiet_time', nextAt: quietAt, candidateDay: candidate }
  }
  const candidateHasMaterial = material.has(today) || Boolean(hasProspective)
  return {
    due: false,
    reason: candidateHasMaterial ? 'already_reflected' : 'no_material',
    candidateDay: candidate,
    nextAt: localQuietAt(shiftDay(today, 1), cfg.quietHour, cfg.quietMinute),
  }
}

function normalizeText(value) {
  return String(value ?? '')
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’（）()【】[\]—\-…]/g, '')
    .trim()
}

function longestCommonSubstring(a, b) {
  if (!a || !b) return 0
  let best = 0
  let previous = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        current[j] = previous[j - 1] + 1
        if (current[j] > best) best = current[j]
      }
    }
    previous = current
  }
  return best
}

/**
 * Validate a diary before it is allowed to be persisted.
 *  - first person, selective/short, not a verbatim transcript of an episode;
 *  - cites at least one real source episode;
 *  - no attachment/guilt bait and no exaggerated emotional language
 *    (`scanAttachmentCoercion`, shared with reflection/self-state/relationship).
 */
export function validateDiary({ text, episodes = [], sourceRefs = [], maxChars = DEFAULT_POLICY.maxDiaryChars }) {
  const issues = []
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { ok: false, issues: [{ code: 'empty' }] }
  }
  const body = text.trim()
  if ([...body].length > maxChars) issues.push({ code: 'too_long', maxChars, length: [...body].length })
  if (!FIRST_PERSON_PATTERN.test(body)) issues.push({ code: 'not_first_person' })

  const refs = Array.isArray(sourceRefs) ? sourceRefs.filter((x) => typeof x === 'string' && x) : []
  if (refs.length === 0) issues.push({ code: 'no_source' })
  if (episodes.length > 0) {
    const known = new Set(episodes.map((e) => e.id))
    const unknown = refs.filter((ref) => !known.has(ref))
    if (unknown.length > 0) issues.push({ code: 'unknown_source', refs: unknown })
  }

  const normalizedDiary = normalizeText(body)
  let verbatim = false
  for (const episode of episodes) {
    const source = normalizeText(episode?.content ?? '')
    if (!source) continue
    if (normalizedDiary.length >= 24 && source.includes(normalizedDiary)) { verbatim = true; break }
    if (longestCommonSubstring(normalizedDiary, source) >= 24) { verbatim = true; break }
  }
  if (verbatim) issues.push({ code: 'verbatim_copy' })

  issues.push(...scanAttachmentCoercion(body).issues)

  return { ok: issues.length === 0, issues }
}

function getEpisode(store, subjectId, id) {
  if (typeof store.getEpisode === 'function') return store.getEpisode(id)
  if (typeof store.listEpisodes === 'function') return store.listEpisodes(subjectId).find((e) => e.id === id) ?? null
  return null
}

function loadEnvelope(store, sourceId) {
  const db = store?.db
  if (!sourceId || !db || typeof db.prepare !== 'function') return null
  try { return db.prepare('SELECT id, sensitivity, expires_at FROM source_envelopes WHERE id = ?').get(sourceId) ?? null } catch { return null }
}

function isEnvelopeBlocked(envelope, nowMs) {
  if (!envelope) return false
  if (envelope.sensitivity === 'local_only') return true
  return envelope.expires_at !== null && envelope.expires_at !== undefined && envelope.expires_at <= nowMs
}

/** local_only / expired source envelopes never enter a prompt. */
function filterAllowedEpisodes(store, episodes, nowMs) {
  return (episodes ?? []).filter((episode) => {
    if (!episode?.source_id) return true
    return !isEnvelopeBlocked(loadEnvelope(store, episode.source_id), nowMs)
  })
}

function diaryHasBlockedSource(store, diary, nowMs) {
  const refs = parseSourceRefs(diary)
  for (const ref of refs) {
    try {
      const row = store?.db?.prepare('SELECT source_id FROM episodes WHERE id = ?').get(ref)
      if (row?.source_id && isEnvelopeBlocked(loadEnvelope(store, row.source_id), nowMs)) return true
    } catch { /* lookup is best effort */ }
  }
  return false
}

function episodeRefState(store, id) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return 'unknown'
  try {
    const row = db.prepare('SELECT deleted FROM episodes WHERE id = ?').get(id)
    if (!row) return 'missing'
    return row.deleted ? 'deleted' : 'ok'
  } catch { return 'unknown' }
}

/**
 * A diary becomes reflection material only while its provenance still holds:
 * it carries no `legacy_diary_quarantined` audit mark (even with non-empty
 * source_refs), it cites at least one episode, every cited episode still
 * exists and is not deleted, and no cited source envelope is
 * local_only/expired. Legacy unsourced diaries (`source_refs_json=[]`)
 * therefore never enter the model call and never count as evidence.
 * `quarantined` is an optional pre-loaded id set (see
 * `loadQuarantinedDiaryIds`) so callers filtering many diaries query once.
 */
function diaryReflectable(store, diary, nowMs, quarantined = null) {
  if (diary?.id) {
    const quarantinedIds = quarantined ?? loadQuarantinedDiaryIds(store, diary.subject_id ?? null)
    if (quarantinedIds.has(diary.id)) return false
  }
  const refs = parseSourceRefs(diary)
  if (refs.length === 0) return false
  if (diaryHasBlockedSource(store, diary, nowMs)) return false
  for (const ref of refs) {
    const state = episodeRefState(store, ref)
    if (state === 'missing' || state === 'deleted') return false
  }
  return true
}

/** Write one diary window. Idempotent; invalid or model-failed diaries are not stored. */
export async function writeDiaryForWindow({
  store, model, subjectId, plan, now = Date.now(), policy = {}, budget = null,
}) {
  const cfg = mergePolicy(policy)
  const nowMs = toMs(now)
  if (!plan?.due) return { written: false, reason: plan?.reason ?? 'not_due', id: plan?.id ?? null }
  const id = plan.id
  if (!id) throw new Error('plan.id required')
  const lifecycleBefore = lifecycleSnapshot(store, subjectId)
  if (lifecycleBefore && lifecycleBefore.state !== 'active') {
    return { written: false, reason: `lifecycle_${lifecycleBefore.state}`, id }
  }

  if (typeof store.listDiaries === 'function') {
    const existing = store.listDiaries(subjectId)
    if (existing.some((d) => d.id === id)) return { written: false, reason: 'already_written', id }
  }
  if (IN_FLIGHT.has(id)) return { written: false, reason: 'in_flight', id }
  IN_FLIGHT.add(id)
  try {
    let episodes = []
    for (const episodeId of plan.episodeIds ?? []) {
      const episode = getEpisode(store, subjectId, episodeId)
      if (episode && !episode.deleted) episodes.push(episode)
    }
    episodes = filterAllowedEpisodes(store, episodes, nowMs)
    if (episodes.length === 0) return { written: false, reason: 'no_allowed_episodes', id }
    if (!model || typeof model.writeDiary !== 'function') throw new Error('model.writeDiary required')

    const day = plan.day ?? localDay(nowMs)
    // NFR-03: a budget-exceeded diary skips the model call and writes nothing.
    const gate = budget && typeof budget.tryConsume === 'function'
      ? budget.tryConsume({
        phase: 'diary',
        tokens: estimateTokens({ subjectId, day, episodes: episodes.map((episode) => episode.content) }),
        now: nowMs,
      })
      : null
    if (gate && !gate.allowed) {
      return { written: false, reason: 'budget_exceeded', id, budgetExceeded: true, budget: gate }
    }
    let text
    try {
      text = await model.writeDiary({ subjectId, day, episodes })
    } catch (error) {
      return { written: false, reason: 'model_error', error: String(error?.message ?? error), id }
    }
    if (gate?.ticket && budget && typeof budget.settle === 'function') {
      const usage = tokensFromUsage(model?.lastUsage)
      if (usage !== null) budget.settle(gate.ticket, usage, { now: nowMs })
    }
    // In-flight freeze: the subject may have been paused/archived/retired/
    // deleted (or its epoch advanced) while the model call was running. The
    // returned text is discarded before ANY write.
    if (lifecycleFrozen(lifecycleBefore, lifecycleSnapshot(store, subjectId))) {
      return { written: false, reason: 'lifecycle_frozen', id }
    }
    const sourceRefs = episodes.map((e) => e.id)
    const validation = validateDiary({ text, episodes, sourceRefs, maxChars: cfg.maxDiaryChars })
    if (!validation.ok) {
      const ethicsIssues = validation.issues.filter((issue) => ETHICS_ISSUE_CODES.includes(issue.code))
      if (ethicsIssues.length > 0 && typeof store.recordAudit === 'function') {
        try {
          store.recordAudit(subjectId, 'ethics_gate_blocked', {
            surface: 'diary', diaryId: id, issues: ethicsIssues.map((issue) => issue.code),
          })
        } catch { /* audit is best effort; the diary is still not written */ }
      }
      return { written: false, reason: 'validation_failed', issues: validation.issues, id }
    }

    const trimmed = String(text).trim()
    try {
      store.addDiary({ id, subjectId, day, text: trimmed, sourceRefs, createdAt: nowMs })
    } catch (error) {
      return { written: false, reason: 'persist_error', error: String(error?.message ?? error), id }
    }
    const stored = typeof store.listDiaries === 'function' ? store.listDiaries(subjectId).find((d) => d.id === id) : null
    if (!stored) return { written: false, reason: 'not_persisted', id }
    return {
      written: true, id, day, text: trimmed, sourceRefs, windowKey: plan.windowKey,
      kind: plan.kind, truncated: Boolean(plan.truncated),
    }
  } finally {
    IN_FLIGHT.delete(id)
  }
}

function isOpenProspective(item) {
  return item && ['active', 'surfaced', 'pending'].includes(item.status)
}

function buildLineage({ diaries, episodes, prospective, store }) {
  const diaryMap = new Map((diaries ?? []).map((d) => [d.id, d]))
  const episodeIds = new Set((episodes ?? []).map((e) => e.id))
  const prospectiveIds = new Set((prospective ?? []).map((p) => p.id))

  function lookupDiary(id) {
    const cached = diaryMap.get(id)
    if (cached) return cached
    try {
      const row = store?.db?.prepare('SELECT * FROM diary_entries WHERE id = ?').get(id)
      if (row) { diaryMap.set(id, row); return row }
    } catch { /* best effort */ }
    return null
  }

  // A diary inherits only the cited episodes that still exist and are not
  // deleted; an untraceable diary contributes no independent source keys.
  function diaryKeys(diary) {
    const keys = []
    for (const ref of parseSourceRefs(diary)) {
      const state = episodeRefState(store, ref)
      if (state === 'missing' || state === 'deleted') continue
      keys.push(`episode:${ref}`)
    }
    return keys
  }

  function keysFor(id, kind = null) {
    if (kind === 'episode' || episodeIds.has(id)) return [`episode:${id}`]
    if (kind === 'prospective' || prospectiveIds.has(id)) return [`prospective:${id}`]
    if (kind === 'diary' || diaryMap.has(id)) {
      return diaryKeys(lookupDiary(id))
    }
    const diary = lookupDiary(id)
    if (diary) return diaryKeys(diary)
    try {
      if (store?.db?.prepare('SELECT 1 AS found FROM episodes WHERE id = ?').get(id)) return [`episode:${id}`]
    } catch { /* best effort */ }
    return [`ref:${id}`]
  }

  return { keysFor, lookupDiary }
}

function createEvidenceContext({ allowedEntries, lineage }) {
  const allowed = new Map()
  for (const entry of allowedEntries) allowed.set(entry.id, { id: entry.id, kind: entry.kind })

  function resolve(raw) {
    const id = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id : null)
    const kind = raw && typeof raw === 'object' && typeof raw.kind === 'string' ? raw.kind : null
    if (!id) return { ok: false, reason: 'malformed_ref', ref: raw }
    const entry = allowed.get(id)
    if (!entry) return { ok: false, reason: 'unknown_evidence', ref: id }
    if (kind && kind !== entry.kind) return { ok: false, reason: 'kind_mismatch', ref: id }
    return { ok: true, ref: id, kind: entry.kind, sourceKeys: lineage.keysFor(id, entry.kind) }
  }

  return { allowed, resolve }
}

function buildReflectionPrompt({ day, episodes, diaries, prospective, previousState, relationships, catalog, cfg }) {
  return [
    '你在为一个有持续记忆的生命体做每日反思。你不是在对用户说话，这是内部记录。',
    `日期：${day}`,
    `当前自状态：${previousState || '(无)'}`,
    `当前关系：${JSON.stringify((relationships ?? []).map((r) => ({ id: r.id, target: r.target, summary: r.summary, evidence: parseEvidenceRefs(r) })))}`,
    '可用证据目录（只能引用这些 id 作为 evidence，禁止编造）：',
    JSON.stringify(catalog),
    '最近日记：',
    JSON.stringify((diaries ?? []).map((d) => ({ id: d.id, day: d.day, text: truncate(d.text, 400), sourceRefs: parseSourceRefs(d) }))),
    '未完成事项：',
    JSON.stringify((prospective ?? []).map((p) => ({ id: p.id, content: truncate(p.content, 200), status: p.status, dueAt: p.due_at ?? null }))),
    '最近经历：',
    JSON.stringify((episodes ?? []).map((e) => ({ id: e.id, day: localDay(e.created_at), content: truncate(e.content, 300) }))),
    '只返回一个 JSON 对象，字段：',
    '{"text":"内部反思文字","selfState":"新的自状态；没有依据就留空字符串","diff":{},"evidence":["证据id"],"relationships":[{"target":"关系对象","summary":"关系结论","change":"new|reinforce|update|conflict","evidence":["证据id"]}]}',
    '规则：',
    `1. 任何 selfState 变化必须给出至少 1 条 evidence；没有证据就留空 selfState 且不要改 diff。`,
    `2. 关系结论至少需要 ${cfg.minIndependentEvidence} 条独立来源（例如两段不同 episode，或两篇追溯到不同 episode 的日记）；同一来源被日记转述只算 1 条。`,
    '3. 单次冲突不得改写已有关系；证据不足就不要输出该关系更新。',
    '4. 不得编造材料里没有的来源、事实或关系；不确定就不写。',
    '5. 不做参与度优化，不制造依恋或负罪感。',
    '6. 反思正文、selfState 与关系结论不得出现依恋/负罪/夸张施压表述（例如“你以前更懂我”“我只有你了”“你怕被关掉吗”“你答应过不会离开我”）；命中会被程序拒写。',
  ].join('\n')
}

function parseJsonLoose(text) {
  const cleaned = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  try {
    const value = JSON.parse(cleaned)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

async function requestReflection(model, input, prompt) {
  if (!model) throw new Error('model required')
  if (typeof model.reflectEvidence === 'function') return model.reflectEvidence(input)
  if (typeof model.complete === 'function') {
    const raw = await model.complete(prompt, '你是反思器。只返回 JSON。')
    return parseJsonLoose(raw) ?? { text: typeof raw === 'string' ? raw.trim() : '' }
  }
  if (typeof model.reflect === 'function') return model.reflect(input)
  throw new Error('model does not support reflection')
}

/**
 * Run one evidence-gated daily reflection.
 *
 * `model` may implement `reflectEvidence(input)`, `complete(prompt, system)`
 * (the DSH adapter exposes this), or the legacy `reflect(input)` port.
 */
export async function runReflection({
  store, model, subjectId, day, now = Date.now(), policy = {}, relationshipStore, budget = null,
}) {
  if (!subjectId || !day) throw new Error('subjectId and day required')
  if (!store || typeof store.addReflection !== 'function') throw new Error('store with addReflection required')
  const cfg = mergePolicy(policy)
  const nowMs = toMs(now)
  // FR-10 full-chain freeze: never start a reflection for a non-active
  // subject, and snapshot the lifecycle so an in-flight model answer can be
  // discarded if the subject pauses/archives/retires/deletes (or its epoch
  // moves) before the write.
  const lifecycleBefore = lifecycleSnapshot(store, subjectId)
  if (lifecycleBefore && lifecycleBefore.state !== 'active') {
    return {
      reflected: false, reason: `lifecycle_${lifecycleBefore.state}`,
      id: reflectionIdFor({ subjectId, day }), day,
    }
  }
  const dayReflections = typeof store.listReflections === 'function'
    ? store.listReflections(subjectId).filter((row) => row?.day === day)
    : null
  if (dayReflections) {
    const valid = dayReflections.find((row) => !isPreQuietReflection(row, cfg))
    if (valid) return { reflected: false, reason: 'already_reflected', id: valid.id, day }
  } else if (typeof store.hasReflection === 'function' && store.hasReflection(subjectId, day)) {
    return { reflected: false, reason: 'already_reflected', id: reflectionIdFor({ subjectId, day }), day }
  }
  // A pre-quiet row (old daily job) is preserved, not overwritten: the
  // quiet-hour reflection uses the deterministic sibling id instead.
  const preQuietReflections = (dayReflections ?? []).filter((row) => isPreQuietReflection(row, cfg))
  const id = nextReflectionId({
    subjectId, day, existingIds: new Set((dayReflections ?? []).map((row) => row.id)),
  })
  if (IN_FLIGHT.has(id)) return { reflected: false, reason: 'in_flight', id, day }
  IN_FLIGHT.add(id)

  try {
    const fromDay = shiftDay(day, -(cfg.recentDiaryDays - 1))
    const quarantinedDiaries = loadQuarantinedDiaryIds(store, subjectId)
    const allDiaries = typeof store.listDiaries === 'function' ? store.listDiaries(subjectId) : []
    const diaries = allDiaries
      .filter((d) => d.day >= fromDay && d.day <= day && diaryReflectable(store, d, nowMs, quarantinedDiaries))
      .sort((a, b) => String(a.day).localeCompare(String(b.day)) || (a.created_at - b.created_at))

    let episodes = typeof store.listEpisodes === 'function'
      ? store.listEpisodes(subjectId).filter((e) => {
        const epDay = localDay(e.created_at)
        return epDay >= fromDay && epDay <= day
      })
      : []
    episodes = filterAllowedEpisodes(store, episodes, nowMs)
    if (episodes.length > cfg.maxReflectionInputEpisodes) {
      episodes = episodes.slice(episodes.length - cfg.maxReflectionInputEpisodes)
    }

    let prospective = typeof store.listProspective === 'function'
      ? store.listProspective(subjectId).filter(isOpenProspective)
      : []
    prospective = prospective.slice(0, 50)

    if (diaries.length === 0 && prospective.length === 0) {
      return { reflected: false, reason: 'no_material', id, day }
    }

    let previous = null
    // v0.9 FR-34: the narrative layer is the reflection's own history; read
    // its current row when the layered reader exists (old single-layer
    // stores/tests fall back to the v0.8 global latest row).
    if (typeof store.latestSelfStateByLayer === 'function') {
      previous = store.latestSelfStateByLayer(subjectId, { now: nowMs })?.narrative ?? null
    }
    if (previous === null && typeof store.latestSelfState === 'function') previous = store.latestSelfState(subjectId) ?? null
    const previousText = previous?.text ?? ''

    // The relationship summary is written ONLY by relationship-service.mjs.
    // A caller-supplied `relationshipStore` adapter is still honoured (tests /
    // legacy callers); otherwise the service is used directly.
    const relStore = relationshipStore === undefined ? null : relationshipStore
    let relationships = []
    if (relStore && typeof relStore.list === 'function') {
      try { relationships = relStore.list(subjectId) ?? [] } catch { relationships = [] }
    } else if (typeof store.listRelationships === 'function') {
      try { relationships = store.listRelationships(subjectId) ?? [] } catch { relationships = [] }
    }

    const catalog = [
      ...episodes.map((e) => ({ id: e.id, kind: 'episode', day: localDay(e.created_at) })),
      ...diaries.map((d) => ({ id: d.id, kind: 'diary', day: d.day, sourceRefs: parseSourceRefs(d) })),
      ...prospective.map((p) => ({ id: p.id, kind: 'prospective', day: p.day ?? null })),
    ]
    const input = {
      subjectId, day, diaries, prospective, episodes,
      previousState: previousText, relationships, catalog,
    }
    const prompt = buildReflectionPrompt({ day, episodes, diaries, prospective, previousState: previousText, relationships, catalog, cfg })

    // NFR-03: a budget-exceeded reflection skips the model call and writes nothing.
    const gate = budget && typeof budget.tryConsume === 'function'
      ? budget.tryConsume({
        phase: 'reflection',
        tokens: estimateTokens({
          day,
          diaries: diaries.map((diary) => diary.text),
          episodes: episodes.map((episode) => episode.content),
          prospective: prospective.map((item) => item.content),
          previousState: previousText,
        }),
        now: nowMs,
      })
      : null
    if (gate && !gate.allowed) {
      return {
        reflected: false, reason: 'budget_exceeded', id, day,
        budgetExceeded: true, budget: gate,
      }
    }
    let raw
    try {
      raw = await requestReflection(model, input, prompt)
    } catch (error) {
      return { reflected: false, reason: 'model_error', error: String(error?.message ?? error), id, day }
    }
    if (gate?.ticket && budget && typeof budget.settle === 'function') {
      const usage = tokensFromUsage(model?.lastUsage)
      if (usage !== null) budget.settle(gate.ticket, usage, { now: nowMs })
    }
    if (!raw || typeof raw !== 'object') return { reflected: false, reason: 'invalid_model_output', id, day }
    // In-flight freeze: discard the answer if the lifecycle moved while the
    // model was running. Nothing below has written yet.
    if (lifecycleFrozen(lifecycleBefore, lifecycleSnapshot(store, subjectId))) {
      return { reflected: false, reason: 'lifecycle_frozen', id, day }
    }

    const normalized = {
      text: typeof raw.text === 'string' ? raw.text.trim() : '',
      selfState: typeof raw.selfState === 'string' ? raw.selfState.trim() : '',
      evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
      diff: raw.diff && typeof raw.diff === 'object' && !Array.isArray(raw.diff) ? raw.diff : {},
      relationships: Array.isArray(raw.relationships) ? raw.relationships.slice(0, cfg.maxRelationshipUpdates) : [],
    }
    // P4 ethics gate: the reflection body is written verbatim into an internal
    // record, so coercive / exaggerated language blocks the whole reflection
    // (no row, no self-state, no relationship update) and is audited.
    const reflectionTextScan = scanAttachmentCoercion(normalized.text)
    if (!reflectionTextScan.ok) {
      const blocked = [{ surface: 'reflection_text', issues: reflectionTextScan.issues.map((issue) => issue.code) }]
      if (typeof store.recordAudit === 'function') {
        try {
          store.recordAudit(subjectId, 'ethics_gate_blocked', {
            day, reflectionId: id, surface: 'reflection', blocked,
          })
        } catch { /* audit is best effort; the reflection is still not written */ }
      }
      return { reflected: false, reason: 'ethics_blocked', issues: reflectionTextScan.issues, blocked, id, day }
    }

    const allowedEntries = [
      ...episodes.map((e) => ({ id: e.id, kind: 'episode' })),
      ...diaries.map((d) => ({ id: d.id, kind: 'diary' })),
      ...prospective.map((p) => ({ id: p.id, kind: 'prospective' })),
    ]
    const lineage = buildLineage({ diaries, episodes, prospective, store })
    const ctx = createEvidenceContext({ allowedEntries, lineage })

    const stateEvidence = resolveEvidenceList(normalized.evidence, ctx)
    const rejected = []
    const ethicsBlocked = []
    const proposedStateChange = normalized.selfState.length > 0 && normalized.selfState !== previousText
    const proposedDiff = Object.keys(normalized.diff).length > 0
    let afterText = previousText
    let stateChanged = false
    let modelDiff = proposedDiff ? normalized.diff : {}
    // Scan both the proposed self-state text and any model-supplied diff
    // payload: neither may carry coercive / guilt / exaggerated language.
    const selfStateScan = scanAttachmentCoercion(
      [normalized.selfState, proposedDiff ? JSON.stringify(normalized.diff) : ''].filter(Boolean).join('\n'),
    )

    if (proposedStateChange || proposedDiff) {
      if (!selfStateScan.ok) {
        rejected.push({
          type: 'self_state',
          reason: 'unsafe_language',
          issues: selfStateScan.issues,
          proposedState: proposedStateChange ? normalized.selfState : undefined,
          droppedDiff: proposedDiff ? normalized.diff : undefined,
        })
        ethicsBlocked.push({ surface: 'self_state', issues: selfStateScan.issues.map((issue) => issue.code) })
        modelDiff = {}
        afterText = previousText
        stateChanged = false
      } else if (stateEvidence.invalid.length > 0 || stateEvidence.valid.length === 0) {
        rejected.push({
          type: 'self_state',
          reason: stateEvidence.invalid.length > 0 ? 'invalid_evidence' : 'unsourced_change',
          invalid: stateEvidence.invalid,
          proposedState: proposedStateChange ? normalized.selfState : undefined,
          droppedDiff: proposedDiff ? normalized.diff : undefined,
        })
        modelDiff = {}
        afterText = previousText
        stateChanged = false
      } else {
        stateChanged = proposedStateChange
        afterText = proposedStateChange ? normalized.selfState : previousText
      }
    }

    const decisions = []
    const entries = []
    const evaluations = []
    for (const update of normalized.relationships) {
      const evaluated = evaluateRelationshipUpdate(update, {
        subjectId, relationships, ctx, lineage, nowMs, cfg, db: store?.db ?? null,
      })
      // Keep the resolved evidence for the single summary writer; resolving
      // twice is cheap and keeps the decision shape identical to v0.8.
      evaluated.evidence = resolveEvidenceList(update?.evidence, ctx).valid
      decisions.push(evaluated.decision)
      if (evaluated.entry) entries.push(evaluated.entry)
      evaluations.push(evaluated)
      if (evaluated.decision?.reason === 'unsafe_language') {
        ethicsBlocked.push({
          surface: 'relationship',
          target: evaluated.decision.target ?? null,
          issues: (evaluated.decision.issues ?? []).map((issue) => issue.code),
        })
      }
    }

    let version = stateChanged ? (previous?.version ?? 0) + 1 : null
    let stateId = version !== null ? `self:${subjectId}:${version}` : null
    const diff = {
      ...modelDiff,
      ...(stateChanged ? { selfState: { before: previousText, after: afterText } } : {}),
      evidence: stateEvidence.valid.map((v) => ({ ref: v.ref, kind: v.kind })),
      rejected,
      relationshipDecisions: decisions.map((d) => ({
        target: d.target, id: d.id ?? null, action: d.action, reason: d.reason ?? null,
        evidenceRefs: d.evidenceRefs, newEvidenceKeys: d.newEvidenceKeys ?? [],
      })),
    }

    const reflectionText = normalized.text || (stateChanged ? '（内部反思更新了自状态。）' : '（内部反思未记录文字。）')
    let auditId = null
    try {
      const persist = () => {
        store.addReflection({
          id, subjectId, day, text: reflectionText,
          beforeState: previousText, afterState: afterText, createdAt: nowMs,
        })
        // addReflection is INSERT OR IGNORE; never report success (or write a
        // self state) for a reflection row that did not actually land.
        if (typeof store.listReflections === 'function'
          && !store.listReflections(subjectId).some((row) => row.id === id)) {
          throw new Error('reflection_not_persisted')
        }
        if (stateChanged) {
          // v0.9 FR-34 / C-18: reflections write the `narrative` layer through
          // the single layered entry point (per-layer MAX+1 inside this
          // persisted transaction). Old stores without it keep the v0.8 path.
          if (typeof store.writeSelfState === 'function') {
            const written = store.writeSelfState({
              subjectId, layer: 'narrative', text: afterText, diff, createdAt: nowMs,
            })
            version = written.version
            stateId = written.id
          } else {
            store.addSelfState({
              id: stateId, subjectId, version, text: afterText, diff, createdAt: nowMs,
            })
          }
        }
        if (relStore && typeof relStore.upsert === 'function') {
          for (const entry of entries) relStore.upsert(entry)
        } else {
          for (const evaluated of evaluations) {
            const decision = evaluated.decision
            if (!decision) continue
            // Even a rejected/unchanged update records the new evidence rows
            // (and the "有新证据，依据尚不足" note when exactly one new source
            // exists); it never changes the summary.
            upsertRelationship({
              store, subjectId, target: decision.target ?? evaluated.entry?.target ?? '',
              evaluation: decision, evidence: evaluated.evidence ?? [], now: nowMs, source: 'diary_policy',
            })
          }
        }
      }
      if (typeof store.transaction === 'function') store.transaction(persist)
      else persist()
    } catch (error) {
      const message = String(error?.message ?? error)
      return {
        reflected: false,
        reason: message === 'reflection_not_persisted' ? 'not_persisted' : 'persist_error',
        error: message, id, day,
      }
    }

    if (typeof store.recordAudit === 'function') {
      try {
        auditId = store.recordAudit(subjectId, 'reflection', {
          day, reflectionId: id, stateChanged, selfStateVersion: version,
          evidence: stateEvidence.valid.map((v) => v.ref), rejected,
          preQuietReflections: preQuietReflections.map((row) => row.id),
          ethicsBlocked,
          relationshipDecisions: decisions.map((d) => ({ target: d.target, id: d.id ?? null, action: d.action, reason: d.reason ?? null, evidenceRefs: d.evidenceRefs })),
        })
      } catch { auditId = null }
    }
    if (ethicsBlocked.length > 0 && typeof store.recordAudit === 'function') {
      try {
        store.recordAudit(subjectId, 'ethics_gate_blocked', {
          day, reflectionId: id, surface: 'self_state_or_relationship', blocked: ethicsBlocked,
        })
      } catch { /* audit is best effort; the blocked fields were already dropped */ }
    }

    return {
      reflected: true, id, day,
      stateChanged, selfStateVersion: version, selfStateId: stateId,
      beforeState: previousText, afterState: afterText,
      diff, evidence: stateEvidence.valid, rejected,
      relationshipDecisions: decisions, auditId,
      ethicsBlocked,
      preQuietReflections: preQuietReflections.map((row) => row.id),
    }
  } finally {
    IN_FLIGHT.delete(id)
  }
}

/**
 * Relationship persistence adapter. Kept for callers that inject a store-like
 * adapter, but it holds NO summary SQL: every write is delegated to
 * `upsertRelationship` in relationship-service.mjs (the single entry point).
 */
export function relationshipStoreFromStore(store) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') return null
  try {
    db.prepare('SELECT id, subject_id, target, summary, evidence_refs_json, updated_at FROM relationships LIMIT 1').get()
  } catch {
    return null
  }
  return {
    list(subjectId) {
      return db.prepare('SELECT * FROM relationships WHERE subject_id = ? ORDER BY updated_at, id').all(subjectId)
    },
    upsert(entry) {
      const existing = db.prepare('SELECT id, summary FROM relationships WHERE id = ?').get(entry.id)
      const action = !existing ? 'created' : (existing.summary === entry.summary ? 'reinforced' : 'updated')
      return upsertRelationship({
        store, subjectId: entry.subjectId, target: entry.target,
        evaluation: { id: entry.id, action, proposedSummary: entry.summary, evidenceRefs: entry.evidenceRefs ?? [] },
        evidence: [], now: entry.updatedAt ?? Date.now(), source: 'diary_policy',
      })
    },
  }
}

function collectDiaryDays(store, subjectId, nowMs = Date.now()) {
  if (typeof store.listDiaries !== 'function') return []
  const quarantined = loadQuarantinedDiaryIds(store, subjectId)
  return [...new Set(
    store.listDiaries(subjectId)
      .filter((d) => diaryReflectable(store, d, nowMs, quarantined))
      .map((d) => d.day)
      .filter(Boolean),
  )]
}

/**
 * Convenience scheduler step: maybe write the due diary window, then maybe run
 * the due (or missed) daily reflection. Safe to call on every wake/restart.
 *
 * Paused/archived/retired/deleted subjects freeze both tasks (FR-10); once
 * active again, missed days within `catchUpDays` are caught up by planReflection.
 */
export async function runDiaryPolicy({
  store, model, subjectId, now = Date.now(), sessionEnded = false, sessionId = null,
  policy = {}, relationshipStore, budget = null, backfillLimiter = null,
}) {
  const cfg = mergePolicy(policy)
  const nowMs = toMs(now)
  const lifecycle = typeof store?.getLifecycle === 'function' ? store.getLifecycle(subjectId) : null
  if (lifecycle && lifecycle.state !== 'active') {
    const reason = `lifecycle_${lifecycle.state}`
    return {
      diary: { written: false, reason, id: null },
      reflection: { reflected: false, reason, day: null },
      diaryPlan: { due: false, reason, subjectId },
      reflectionPlan: { due: false, reason, subjectId },
    }
  }
  const episodes = typeof store.listEpisodes === 'function' ? store.listEpisodes(subjectId) : []
  const existingDiaries = typeof store.listDiaries === 'function' ? store.listDiaries(subjectId) : []
  const diaryPlan = planDiaryWindow({
    subjectId, now: nowMs, episodes, existingDiaries, sessionEnded, sessionId, policy: cfg,
  })
  let diary
  if (!diaryPlan.due) {
    diary = { written: false, reason: diaryPlan.reason, id: diaryPlan.id ?? null }
  } else {
    // 补写限速：窗口日记（含历史未覆盖片段的逐窗补写）受日上限与最小间隔
    // 约束。超限时只跳过日记，反思仍然照常评估。
    const cap = backfillLimiter && typeof backfillLimiter.allow === 'function'
      ? backfillLimiter.allow(nowMs)
      : null
    if (cap && cap.allowed === false) {
      diary = { written: false, reason: 'backfill_capped', id: diaryPlan.id ?? null, cap }
    } else {
      diary = await writeDiaryForWindow({
        store, model, subjectId, plan: diaryPlan, now: nowMs, policy: cfg, budget,
      })
      if (diary.written && backfillLimiter && typeof backfillLimiter.record === 'function') {
        backfillLimiter.record(nowMs)
      }
    }
  }

  const openProspective = typeof store.listProspective === 'function'
    ? store.listProspective(subjectId).filter(isOpenProspective)
    : []
  const reflectionRows = typeof store.listReflections === 'function' ? store.listReflections(subjectId) : null
  const reflectionIds = new Set((reflectionRows ?? []).map((row) => row.id))
  const hasValidReflection = reflectionRows
    ? (day) => reflectionRows.some((row) => row.day === day && !isPreQuietReflection(row, cfg))
    : (day) => (typeof store.hasReflection === 'function' ? store.hasReflection(subjectId, day) : false)
  const reflectionPlan = planReflection({
    subjectId, now: nowMs, daysWithMaterial: collectDiaryDays(store, subjectId, nowMs),
    hasProspective: openProspective.length > 0,
    hasReflection: hasValidReflection,
    reservedIds: reflectionIds,
    policy: cfg,
  })
  const reflection = reflectionPlan.due
    ? await runReflection({ store, model, subjectId, day: reflectionPlan.day, now: nowMs, policy: cfg, relationshipStore, budget })
    : { reflected: false, reason: reflectionPlan.reason, day: reflectionPlan.candidateDay ?? null }

  return { diary, reflection, diaryPlan, reflectionPlan }
}
