/**
 * candidate-auto-review.mjs — v2.18 candidate auto-review tiers.
 *
 * encoding_candidates come from the per-turn encoder (core.mjs). A manual
 * promotion (`POST /api/candidate/status` status=promoted) does NOT just flip a
 * flag: it runs the FR-20 gate `promoteCandidateToEntry()` (writes a
 * memory_entries row / dedupes into an existing one) and only then sets
 * status='promoted'. This module never invents a second path: tier A and a due
 * tier B call the very same promoteCandidateToEntry() + setCandidateStatus().
 *
 * Tiers (conservative; anything not clearly safe stays manual):
 *   A  effective trust 'trusted_user' + confidence >= 0.9
 *      + kind in {fact, preference, decision, goal}
 *      + no conflict / merge / identity flags  -> promote now
 *   B  same trust + kind + confidence in [0.7, 0.9) -> provisional: the row
 *      stays `candidate`, payload.auto_review = {tier:'B', state:'provisional',
 *      since, dueAt}. At dueAt, with no human rejection (a rejection would
 *      have changed status), it is promoted.
 *   C  everything else (untrusted source, other kind, low confidence,
 *      conflict/merge/identity flags, previously blocked) -> untouched.
 *
 * Levels: 'off' (default) | 'A' (only A) | 'AB' (A + B provisional).
 * Runs are idempotent: promoted rows leave `candidate`; B marks are stable
 * (state provisional + dueAt); a blocked row is remembered on its payload so
 * it is not re-attempted every tick.
 */
import {
  resolveCandidateEnvelope, effectiveEnvelopeTrust, promoteCandidateToEntry,
} from './memory-entries.mjs'

export const CANDIDATE_AUTO_REVIEW_LEVELS = Object.freeze(['off', 'A', 'AB'])
export const CANDIDATE_AUTO_REVIEW_KINDS = Object.freeze(['fact', 'preference', 'decision', 'goal'])
export const CANDIDATE_AUTO_REVIEW_LIMITS = Object.freeze({
  confidenceA: 0.9,
  confidenceB: 0.7,
  bHoldMs: 3 * 24 * 60 * 60 * 1000,
  maxPerRun: 100,
  // v2.38.0（fatfish「Anti-Sarcasm Corroboration」）：自动升级前，同一事实
  // 至少要来自 >= 2 个不同的 episode。单 episode 的只留候选（观察中）——
  // owner 手动确认（POST /api/candidate/status 走 promoteCandidateToEntry）不受此限。
  minCorroboratingEpisodes: 2,
})

/** Normalize a stored/entered level to one of off | A | AB (fail closed: off). */
export function normalizeCandidateAutoReviewLevel(level) {
  const value = String(level ?? '').trim()
  if (value === 'A' || value === 'a') return 'A'
  if (value === 'AB' || value === 'ab') return 'AB'
  return 'off'
}

function parsePayload(row) {
  const raw = row?.payload ?? row?.payload_json ?? null
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }
  return {}
}

function setCandidatePayload(store, id, payload, now) {
  store.db.prepare('UPDATE encoding_candidates SET payload_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(payload ?? {}), Number.isFinite(Number(now)) ? Number(now) : Date.now(), id)
}

/* ---- v2.38.0 跨 episode 佐证计数（只读、best effort） ---- */

function candidateEpisodeId(row) {
  const payload = parsePayload(row)
  const raw = row?.source_ref ?? row?.sourceRef ?? row?.episode_id ?? row?.episodeId
    ?? payload.source_ref ?? payload.sourceRef ?? payload.episode_id ?? payload.episodeId
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function normalizeCorroborationText(text) {
  return String(text ?? '').trim().toLowerCase()
    .replace(/[\s\u3000]+/g, ' ').replace(/[。．.!！?？]+$/, '').trim()
}

/**
 * Distinct episode ids that say the same thing (same normalized content),
 * across all encoding_candidates of one subject (any status except tombstoned/
 * deleted) — the candidate's own source episode counted once.
 * @returns {string[]}
 */
export function corroborationEpisodeIds(store, candidate, { subjectId = null } = {}) {
  const out = new Set()
  const key = normalizeCorroborationText(candidate?.content)
  if (!key) return []
  const own = candidateEpisodeId(candidate)
  if (own) out.add(own)
  const subject = subjectId ?? candidate?.subject_id ?? candidate?.subjectId ?? 'default'
  try {
    const rows = store?.db?.prepare(
      'SELECT id, content, source_ref, status, payload_json FROM encoding_candidates WHERE subject_id = ?',
    ).all(subject)
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row.status === 'tombstoned' || row.status === 'deleted') continue
      if (normalizeCorroborationText(row.content) !== key) continue
      const ep = candidateEpisodeId(row)
      if (ep) out.add(ep)
    }
  } catch { /* missing table/column → own source only */ }
  return [...out]
}

export function corroborationCount(store, candidate, opts = {}) {
  return corroborationEpisodeIds(store, candidate, opts).length
}

/**
 * Classify one candidate row into tier A / B / C with a machine-readable
 * reason. Pure read: never writes. `store` is needed to resolve the source
 * envelope (the episode behind source_ref), exactly like the FR-20 gate does.
 */
export function classifyCandidate(row, { store = null, limits = CANDIDATE_AUTO_REVIEW_LIMITS } = {}) {
  const payload = parsePayload(row)
  const kind = String(row?.kind ?? '').trim().toLowerCase()
  const confidence = Number(row?.confidence)
  const base = { kind, confidence: Number.isFinite(confidence) ? confidence : null }
  const fail = (reason, extra = {}) => ({ ...base, tier: 'C', reason, ...extra })

  if (!row || row.status !== 'candidate') return fail('not_candidate')
  if (row.tombstoned === true || payload.tombstoned === true || payload.deleted === true) return fail('tombstoned')
  if (payload.conflict === true || payload.needs_review === true
      || payload.merge === true || payload.supersede === true
      || payload.identity === true || payload.identity_proposal === true) {
    return fail('needs_human')
  }
  const auto = payload.auto_review
  if (auto && typeof auto === 'object' && auto.state === 'blocked') return fail('blocked_before')
  if (!CANDIDATE_AUTO_REVIEW_KINDS.includes(kind)) return fail('kind_not_auto')

  let envelope = null
  try {
    const episode = store && typeof store.getEpisode === 'function' && row.source_ref
      ? store.getEpisode(row.source_ref) : null
    const resolved = resolveCandidateEnvelope(store, row, episode, payload)
    envelope = resolved?.envelope ?? null
  } catch { envelope = null }
  const trust = effectiveEnvelopeTrust(envelope)
  if (trust !== 'trusted_user') return fail(trust ? `trust_${trust}` : 'envelope_missing', { trust: trust ?? null })

  if (!Number.isFinite(confidence)) return fail('confidence_missing', { trust })
  if (confidence >= limits.confidenceA) return { ...base, tier: 'A', reason: 'trusted_confident', trust }
  if (confidence >= limits.confidenceB) return { ...base, tier: 'B', reason: 'trusted_observe', trust }
  return fail('low_confidence', { trust })
}

/**
 * Dry-run plan: what would a run with this level do? Pure read.
 * Returns counts + id lists (ids are safe: no content leaves the store here).
 */
export function planCandidateAutoReview(store, {
  subjectId = 'default', level = 'off', now = Date.now(), limits = CANDIDATE_AUTO_REVIEW_LIMITS,
  minCorroboration = undefined,
} = {}) {
  const normalizedLevel = normalizeCandidateAutoReviewLevel(level)
  const enabled = normalizedLevel !== 'off'
  const rows = typeof store?.listCandidates === 'function' ? store.listCandidates(subjectId, 'candidate') : []
  const needEpisodes = Number.isInteger(Number(minCorroboration))
    ? Math.max(1, Number(minCorroboration))
    : Math.max(1, Number(limits?.minCorroboratingEpisodes ?? CANDIDATE_AUTO_REVIEW_LIMITS.minCorroboratingEpisodes))
  const plan = {
    enabled, level: normalizedLevel, now, total: rows.length,
    tiers: { A: 0, B: 0, C: 0 }, reasons: {},
    promote: [], promoteDue: [], markB: [], waiting: 0, manual: 0, blocked: 0,
    corroborationPending: [], minCorroboratingEpisodes: needEpisodes,
  }
  for (const row of rows) {
    const verdict = classifyCandidate(row, { store, limits })
    plan.tiers[verdict.tier] = (plan.tiers[verdict.tier] ?? 0) + 1
    plan.reasons[verdict.reason] = (plan.reasons[verdict.reason] ?? 0) + 1
    if (!enabled) { plan.manual += 1; continue }
    const auto = parsePayload(row).auto_review
    if (verdict.tier === 'A') {
      if (corroborationCount(store, row, { subjectId }) < needEpisodes) {
        plan.corroborationPending.push(row.id)
        continue
      }
      plan.promote.push(row.id)
      continue
    }
    if (verdict.tier === 'B') {
      if (normalizedLevel !== 'AB') { plan.manual += 1; continue }
      if (auto && auto.tier === 'B' && auto.state === 'provisional' && Number.isFinite(Number(auto.dueAt))) {
        if (Number(auto.dueAt) <= Number(now)) {
          if (corroborationCount(store, row, { subjectId }) < needEpisodes) plan.waiting += 1
          else plan.promoteDue.push(row.id)
        } else plan.waiting += 1
      } else {
        plan.markB.push(row.id)
      }
      continue
    }
    if (verdict.reason === 'blocked_before') plan.blocked += 1
    else plan.manual += 1
  }
  const cap = Math.max(0, Number(limits.maxPerRun) || 0)
  if (cap > 0) {
    let budget = cap
    if (plan.promote.length > budget) { plan.promote = plan.promote.slice(0, budget); budget = 0 } else budget -= plan.promote.length
    if (plan.promoteDue.length > budget) { plan.promoteDue = plan.promoteDue.slice(0, budget); budget = 0 } else budget -= plan.promoteDue.length
  }
  return plan
}

function ruleSnapshot(level, limits, now) {
  return {
    level,
    confidenceA: limits.confidenceA,
    confidenceB: limits.confidenceB,
    kinds: [...CANDIDATE_AUTO_REVIEW_KINDS],
    bHoldMs: limits.bHoldMs,
    minCorroboratingEpisodes: Number(limits?.minCorroboratingEpisodes
      ?? CANDIDATE_AUTO_REVIEW_LIMITS.minCorroboratingEpisodes),
    at: now,
  }
}

/**
 * Apply the plan. Only writes on a non-'off' level; every promotion goes
 * through promoteCandidateToEntry() (FR-20 gate, same as a human click) and
 * then setCandidateStatus('promoted'). Gate rejections leave the candidate
 * untouched and are remembered as payload.auto_review.state='blocked'.
 * Idempotent: a second run on the same data makes no changes.
 */
export function runCandidateAutoReview(store, {
  subjectId = 'default', level = 'off', now = Date.now(), limits = CANDIDATE_AUTO_REVIEW_LIMITS,
  minCorroboration = undefined,
} = {}) {
  const plan = planCandidateAutoReview(store, { subjectId, level, now, limits, minCorroboration })
  const result = {
    ...plan, applied: plan.enabled,
    promoted: [], promotedDue: [], markedB: [], blockedNow: [], corroborationMarked: [], errors: 0,
  }
  if (!plan.enabled) return result
  if (!store || typeof store.getCandidate !== 'function') return result
  const rule = ruleSnapshot(plan.level, limits, now)

  const promoteOne = (id, tier) => {
    const row = store.getCandidate(id)
    if (!row || row.status !== 'candidate') return
    let promoted
    try {
      promoted = typeof store.transaction === 'function'
        ? store.transaction(() => promoteCandidateToEntry(store, row, { now }))
        : promoteCandidateToEntry(store, row, { now })
    } catch (error) {
      result.errors += 1
      try {
        store.recordAudit(subjectId, 'candidate_auto_error', {
          candidateId: id, tier, message: String(error?.message ?? error).slice(0, 300), rule,
        })
      } catch { /* audit is best effort */ }
      return
    }
    if (promoted && promoted.ok) {
      store.setCandidateStatus(id, 'promoted')
      if (typeof store.recordAudit === 'function') {
        store.recordAudit(subjectId, 'candidate_auto_promoted', {
          candidateId: id, tier, kind: row.kind, confidence: Number(row.confidence),
          entryId: promoted.entryId ?? promoted.entry?.id ?? null,
          action: promoted.action ?? null, duplicate: promoted.duplicate === true, rule,
        })
      }
      if (tier === 'B') result.promotedDue.push(id)
      else result.promoted.push(id)
      return
    }
    const reason = promoted?.reason ?? 'promote_failed'
    const payload = parsePayload(row)
    setCandidatePayload(store, id, {
      ...payload,
      auto_review: { tier, state: 'blocked', reason, blockedAt: now },
    }, now)
    if (typeof store.recordAudit === 'function') {
      store.recordAudit(subjectId, 'candidate_auto_blocked', { candidateId: id, tier, reason, rule })
    }
    result.blockedNow.push({ id, reason })
  }

  for (const id of plan.promote) promoteOne(id, 'A')
  for (const id of plan.promoteDue) promoteOne(id, 'B')

  for (const id of plan.markB) {
    const row = store.getCandidate(id)
    if (!row || row.status !== 'candidate') continue
    const payload = parsePayload(row)
    setCandidatePayload(store, id, {
      ...payload,
      auto_review: {
        tier: 'B', state: 'provisional', since: now,
        dueAt: Number(now) + Number(limits.bHoldMs), level: plan.level,
      },
    }, now)
    result.markedB.push(id)
  }

  // v2.38.0: 单 episode 佐证的 tier A 只标记「观察中」，不升级。
  for (const id of plan.corroborationPending) {
    const row = store.getCandidate(id)
    if (!row || row.status !== 'candidate') continue
    const payload = parsePayload(row)
    if (payload.auto_review && payload.auto_review.state === 'corroboration_pending') continue
    const episodes = corroborationEpisodeIds(store, row, { subjectId })
    setCandidatePayload(store, id, {
      ...payload,
      auto_review: {
        tier: 'A', state: 'corroboration_pending', since: now,
        episodes: episodes.length, episodeIds: episodes.slice(0, 8),
        need: plan.minCorroboratingEpisodes, level: plan.level,
      },
    }, now)
    result.corroborationMarked.push(id)
    if (typeof store.recordAudit === 'function') {
      store.recordAudit(subjectId, 'candidate_auto_corroboration_pending', {
        candidateId: id, episodes: episodes.length, need: plan.minCorroboratingEpisodes, rule,
      })
    }
  }

  const changed = result.promoted.length + result.promotedDue.length + result.markedB.length
    + result.corroborationMarked.length
  if (changed > 0 && typeof store.recordAudit === 'function') {
    store.recordAudit(subjectId, 'candidate_auto_review', {
      level: plan.level,
      promoted: result.promoted.length,
      promotedDue: result.promotedDue.length,
      markedB: result.markedB.length,
      corroborationPending: result.corroborationMarked.length,
      blocked: result.blockedNow.length,
      total: plan.total,
      tiers: plan.tiers,
      rule,
    })
  }
  return result
}

/**
 * Undo one automatic promotion: flip the candidate back to 'candidate' and, if
 * this candidate INSERTED the memory entry (action='inserted'), tombstone that
 * entry. A 'deduped' promotion only merged evidence into an existing entry;
 * that cannot be safely un-merged, so the entry is kept and reported.
 * Returns { ok, ... } — never throws on a missing row.
 */
export function undoCandidateAutoPromotion(store, candidateId, { subjectId = null, now = Date.now() } = {}) {
  const row = typeof store?.getCandidate === 'function' ? store.getCandidate(candidateId) : null
  if (!row) return { ok: false, reason: 'candidate_not_found' }
  if (row.status !== 'promoted') return { ok: false, reason: 'not_promoted', status: row.status }
  const subject = subjectId ?? row.subject_id ?? 'default'

  let record = null
  try {
    const audits = store.db.prepare(`SELECT payload_json, created_at FROM audit_log
      WHERE event = 'candidate_auto_promoted' AND subject_id = ? ORDER BY created_at DESC LIMIT 500`).all(subject)
    for (const a of audits) {
      let payload = null
      try { payload = JSON.parse(a.payload_json) } catch { continue }
      if (payload && payload.candidateId === candidateId) { record = payload; break }
    }
  } catch { record = null }
  if (!record) return { ok: false, reason: 'not_auto_promoted' }

  const entryId = record.entryId ?? null
  const action = record.action ?? null
  let entryTombstoned = false
  let entryKept = false
  if (entryId) {
    const entry = typeof store.getMemoryEntry === 'function' ? store.getMemoryEntry(entryId) : null
    if (action === 'inserted' && entry && entry.status !== 'tombstoned') {
      store.updateMemoryEntry(entryId, { status: 'tombstoned', updated_at: now })
      entryTombstoned = true
      if (typeof store.recordAudit === 'function') {
        store.recordAudit(subject, 'memory_entry_tombstoned', {
          entryId, reason: 'candidate_auto_undo', candidateId,
        })
      }
    } else if (action === 'deduped') {
      entryKept = true
    }
  }

  store.setCandidateStatus(candidateId, 'candidate')
  const payload = parsePayload(row)
  setCandidatePayload(store, candidateId, {
    ...payload,
    auto_review: { ...(payload.auto_review && typeof payload.auto_review === 'object' ? payload.auto_review : {}), state: 'undone', undoneAt: now },
  }, now)
  if (typeof store.recordAudit === 'function') {
    store.recordAudit(subject, 'candidate_auto_undo', {
      candidateId, entryId, action, entryTombstoned, entryKept,
    })
  }
  return { ok: true, candidateId, entryId, action, entryTombstoned, entryKept }
}
