/**
 * recall-guard.mjs — v1.0 batch 2 (FR-45; C-22): the single hard boundary.
 *
 * A `recall_guards` row (`never_mention` or `private`) means the owner has
 * explicitly said "don't bring this up / keep this private". It is the only
 * hard filter in recall: tags, groups and scores can never block an item, a
 * guard always can. Guards run before scoring AND are re-read right before the
 * final message is assembled (fail closed: a failed re-read drops this turn's
 * memory injection entirely).
 *
 * This module is pure except `readGuardsFresh`, which delegates to the store
 * and deliberately lets errors escape so callers can refuse injection.
 */

export const GUARD_POLICIES = Object.freeze(['never_mention', 'private'])
export const GUARD_TARGET_KINDS = Object.freeze(['memory_entry', 'episode', 'entity', 'document', 'candidate'])
export const GUARD_EVENTS = Object.freeze({ set: 'context_guard_set', revoked: 'context_guard_revoked', readFailed: 'context_guard_read_failed' })
export const GUARD_READ_FAILED = 'guard_read_failed'

/** Deterministic merge key for a guard (C-22: restore merges by target). */
export function guardKey(guard) {
  const kind = String(guard?.target_kind ?? guard?.targetKind ?? '')
  const id = String(guard?.target_id ?? guard?.targetId ?? '')
  return `${kind}\u0000${id}`
}

/** Normalize one guard row (DB row or owner payload). */
export function normalizeGuard(guard) {
  if (!guard || typeof guard !== 'object') return null
  const policy = String(guard.policy ?? '')
  if (!GUARD_POLICIES.includes(policy)) return null
  const targetKind = String(guard.target_kind ?? guard.targetKind ?? 'memory_entry')
  const targetId = String(guard.target_id ?? guard.targetId ?? '')
  if (!targetId) return null
  const revokedAt = guard.revoked_at ?? guard.revokedAt ?? null
  return {
    id: guard.id ?? null,
    subject_id: guard.subject_id ?? guard.subjectId ?? 'default',
    target_kind: targetKind,
    target_id: targetId,
    policy,
    reason: guard.reason ?? null,
    authorization_ref: guard.authorization_ref ?? guard.authorizationRef ?? null,
    created_at: guard.created_at ?? guard.createdAt ?? null,
    updated_at: guard.updated_at ?? guard.updatedAt ?? null,
    revoked_at: revokedAt === null || revokedAt === undefined ? null : revokedAt,
  }
}

/** Active guards (not revoked) only. Input rows may be camelCase. */
export function activeGuards(guards = []) {
  const out = []
  for (const raw of Array.isArray(guards) ? guards : []) {
    const guard = normalizeGuard(raw)
    if (!guard || guard.revoked_at !== null) continue
    out.push(guard)
  }
  return out
}

/**
 * Fresh guard read for assembly-time recheck. Throws when the store cannot
 * answer (missing method / SQL error) — the caller must then refuse memory
 * injection for this turn instead of trusting a cached list.
 */
export function readGuardsFresh(store, subjectId = 'default') {
  if (!store || typeof store.readGuardsFresh !== 'function') {
    const error = new Error('recall guard store is unavailable')
    error.code = 'GUARD_READ_FAILED'
    throw error
  }
  const rows = store.readGuardsFresh(subjectId)
  if (!Array.isArray(rows)) {
    const error = new Error('recall guard read returned no list')
    error.code = 'GUARD_READ_FAILED'
    throw error
  }
  return activeGuards(rows)
}

function parseList(value) {
  if (value === null || value === undefined || value === '') return []
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : [value]
    } catch { return [value] }
  }
  return [value]
}

/**
 * Every identifier a recall item stands for: its own id, its derived/source
 * lineage (derived_from), supersedes and evidence refs (`episode:<id>` is
 * normalized to `<id>` so a guard on the episode also covers the entry).
 */
export function itemTargetIds(item) {
  const ids = new Set()
  if (!item || typeof item !== 'object') return ids
  const add = (value) => {
    if (value === null || value === undefined) return
    if (typeof value === 'object') {
      for (const key of ['id', 'entry_id', 'entryId', 'episode_id', 'episodeId', 'source_id', 'sourceId', 'ref', 'content_ref']) {
        if (value[key] !== undefined && value[key] !== null) add(value[key])
      }
      return
    }
    const text = String(value).trim()
    if (!text) return
    ids.add(text)
    const prefix = /^(?:episode|memory_entry|entry|episode_summary):(.+)$/.exec(text)
    if (prefix) ids.add(prefix[1])
  }
  add(item.id)
  for (const field of [
    'derived_from', 'derivedFrom', 'supersedes', 'supersedes_json', 'evidence_refs', 'evidenceRefs',
    'evidence_refs_json', 'source_refs', 'sourceRefs', 'source_ref', 'sourceRef', 'source_envelope_id',
  ]) {
    for (const value of parseList(item[field])) add(value)
  }
  return ids
}

/** Whether one item is hit by any active guard (kind-aware for documents). */
export function isGuarded(item, guards = []) {
  const list = activeGuards(guards)
  if (list.length === 0) return false
  const ids = itemTargetIds(item)
  if (ids.size === 0) return false
  const sourceKind = String(item?.source_kind ?? item?.sourceKind ?? item?.target_kind ?? 'memory_entry')
  for (const guard of list) {
    // A document guard only affects exports; documents never enter recall.
    if (guard.target_kind === 'document' && sourceKind !== 'document') continue
    if (ids.has(guard.target_id)) return true
  }
  return false
}

/**
 * Drop guarded items from a candidate/selected list. `suppressed[]` carries
 * only `{id, reason:'guard'}` — never content.
 */
export function filterGuarded(items = [], guards = []) {
  const kept = []
  const suppressed = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    if (isGuarded(item, guards)) {
      suppressed.push({ id: item.id ?? null, reason: 'guard' })
      continue
    }
    kept.push(item)
  }
  return { kept, suppressed }
}

/** Guard hit for a candidate about to be promoted (FR-16 must not produce one). */
export function candidateBlockedByGuard(candidate, guards = []) {
  if (!candidate) return false
  const proxy = {
    id: candidate.promotedEntryId ?? candidate.entryId ?? candidate.id,
    derived_from: candidate.derivedFrom ?? candidate.derived_from,
    evidence_refs: candidate.evidenceRefs ?? candidate.evidence_refs ?? candidate.evidence_refs_json,
    source_refs: candidate.sourceRefs ?? candidate.source_refs ?? candidate.sourceRef ?? candidate.source_ref,
  }
  return isGuarded(proxy, guards)
}

/**
 * Merge guards from a restore package (C-22): key = (target_kind, target_id);
 * the newer `updated_at` wins, and a newer revocation is kept (an old backup
 * never resurrects a later "don't mention"). Returns the merged list.
 */
export function mergeGuards(existing = [], incoming = []) {
  const map = new Map()
  for (const raw of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const guard = normalizeGuard(raw)
    if (!guard) continue
    const key = guardKey(guard)
    const prior = map.get(key)
    if (!prior) { map.set(key, guard); continue }
    const priorAt = Number(prior.updated_at ?? prior.created_at ?? 0)
    const nextAt = Number(guard.updated_at ?? guard.created_at ?? 0)
    if (nextAt > priorAt) map.set(key, guard)
  }
  return [...map.values()]
}
