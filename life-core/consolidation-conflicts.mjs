/**
 * FR-16 conflict arbitration & tombstone-aware consolidation.
 *
 * Layers on the existing `encoding_candidates` / `episodes` tables without
 * touching `index.mjs` or `core.mjs`:
 *  - candidate payloads may carry conflict / preference metadata:
 *      {
 *        preferred: true,                 // preferred version of a claim
 *        current: true,                   // current version of a claim
 *        resolution: 'current',           // explicit adjudication
 *        supersedes: ['c1', ...],         // candidates this one replaces
 *        superseded_by: 'c2',             // reverse pointer
 *        conflict_key: 'user:name',       // same key => same claim slot
 *        conflict_ref: ['c9', ...],       // explicit conflict targets
 *        tombstoned: true,                // candidate-level tombstone
 *        version: 2, source_version: 'ep-1@3'
 *      }
 *  - conflicts are persisted in the dedicated `consolidation_conflicts`
 *    table (created on first use). Unresolved groups never silently overwrite
 *    each other: no member is promoted, content is untouched, active members
 *    move to `conflict` status until adjudicated.
 *  - tombstones win over consolidation: candidates sourced from deleted
 *    episodes, ledger tombstone targets (candidate id / source ref), or
 *    payload-tombstoned candidates are filtered out before any model call
 *    and marked `tombstoned`.
 *  - every status change keeps a before/after snapshot in `state_versions`
 *    with its `source_ref` and conflict id (version / source record).
 *
 * Candidate statuses used by this module:
 *   candidate -> promoted | rejected | superseded | conflict | tombstoned
 *   conflict  -> promoted | superseded (via resolveConflict)
 */

import { createHash } from 'node:crypto'

export const CANDIDATE_STATUS = Object.freeze({
  CANDIDATE: 'candidate',
  PROMOTED: 'promoted',
  REJECTED: 'rejected',
  SUPERSEDED: 'superseded',
  CONFLICT: 'conflict',
  TOMBSTONED: 'tombstoned',
})

export const CONFLICT_STATUS = Object.freeze({
  RESOLVED: 'resolved',
  UNRESOLVED: 'unresolved',
})

const EXPLICIT_RESOLUTIONS = new Set(['preferred', 'current', 'resolved'])

const BLOCKING_TOMBSTONE_REASONS = new Set([
  'candidate_tombstoned',
  'candidate_status_tombstoned',
  'tombstone_target',
  'tombstone_target_source',
  'source_episode_deleted',
  'source_missing',
])

/* ------------------------------------------------------------------ */
/* Small helpers                                                        */
/* ------------------------------------------------------------------ */

function parseJson(text, fallback) {
  if (text == null) return fallback
  if (typeof text === 'object') return text
  try {
    const value = JSON.parse(String(text))
    return value ?? fallback
  } catch {
    return fallback
  }
}

function asArray(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== null && item !== undefined && String(item).trim() !== '').map((item) => String(item).trim())
  }
  if (typeof value === 'string' && value.trim() !== '') return [value.trim()]
  return []
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))]
}

function numberOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function clockOf(now) {
  if (typeof now === 'function') return now()
  if (Number.isFinite(now)) return now
  return Date.now()
}

/** Digest for content identity (does not expose the text itself). */
export function contentDigest(content) {
  return createHash('sha256').update(String(content ?? '')).digest('hex').slice(0, 16)
}

/** Whitespace / case normalisation used for duplicate detection only. */
export function normalizeContent(content) {
  return String(content ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/* ------------------------------------------------------------------ */
/* Candidate normalisation                                              */
/* ------------------------------------------------------------------ */

export function normalizeCandidate(row) {
  if (row?.normalizedCandidate === true) return row
  const rawRow = row?.row ?? row ?? {}
  const payload = parseJson(rawRow.payload_json ?? rawRow.payloadJson ?? rawRow.payload, {})
  const safePayload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const status = typeof rawRow.status === 'string' && rawRow.status ? rawRow.status : CANDIDATE_STATUS.CANDIDATE
  const content = rawRow.content ?? ''
  const version = numberOr(safePayload.version ?? safePayload.candidate_version ?? safePayload.candidateVersion, 1)
  return {
    normalizedCandidate: true,
    id: String(rawRow.id ?? ''),
    subjectId: rawRow.subject_id ?? rawRow.subjectId ?? null,
    kind: rawRow.kind ?? safePayload.kind ?? 'fact',
    content,
    normalizedContent: normalizeContent(content),
    status,
    confidence: numberOr(rawRow.confidence ?? safePayload.confidence, 0),
    sourceRef: firstString(rawRow.source_ref, rawRow.sourceRef, safePayload.source_ref, safePayload.sourceRef),
    createdAt: numberOr(rawRow.created_at ?? rawRow.createdAt, 0),
    preferred: safePayload.preferred === true,
    current: safePayload.current === true || safePayload.is_current === true || safePayload.isCurrent === true,
    resolution: (() => {
      const value = firstString(safePayload.resolution, safePayload.resolution_status, safePayload.resolutionStatus)
      return value ? value.toLowerCase() : null
    })(),
    supersedes: asArray(safePayload.supersedes ?? safePayload.superseded ?? safePayload.supersedes_ids ?? safePayload.supersedesIds),
    supersededBy: firstString(safePayload.superseded_by, safePayload.supersededBy),
    conflictKey: firstString(safePayload.conflict_key, safePayload.conflictKey, safePayload.claim_key, safePayload.claimKey),
    conflictRefs: asArray(safePayload.conflict_ref ?? safePayload.conflictRef ?? safePayload.conflicts_with ?? safePayload.conflictsWith),
    tombstoned: safePayload.tombstoned === true || safePayload.deleted === true,
    version,
    sourceVersion: firstString(safePayload.source_version, safePayload.sourceVersion),
    targetRef: firstString(safePayload.target_ref, safePayload.targetRef),
    payload: safePayload,
    row: rawRow,
  }
}

/** Stable, content-bearing snapshot kept in version / conflict evidence. */
export function candidateSnapshot(input) {
  const candidate = normalizeCandidate(input)
  return {
    id: candidate.id,
    kind: candidate.kind,
    content: candidate.content,
    contentHash: contentDigest(candidate.content),
    status: candidate.status,
    confidence: candidate.confidence,
    sourceRef: candidate.sourceRef,
    version: candidate.version,
  }
}

/* ------------------------------------------------------------------ */
/* Tombstones                                                           */
/* ------------------------------------------------------------------ */

/**
 * Accepts the shapes used by the ledger / backup helpers:
 *  - ['id1', ...]
 *  - [{ kind: 'tombstone', targets: ['c1'], seq, ... }]
 *  - [{ id, target_ref, episodeId, candidateId, sourceRef, ... }]
 *  - { candidateIds: [...], episodeIds: [...], sourceRefs: [...] }
 * Returns a Set of blocked ids / refs.
 */
export function collectTombstoneTargets(tombstones = []) {
  const targets = new Set()
  const add = (value) => {
    if (typeof value === 'string') {
      if (value.trim() !== '') targets.add(value.trim())
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) add(item)
      return
    }
    if (value && typeof value === 'object') {
      for (const key of ['id', 'target_ref', 'targetRef', 'target', 'episodeId', 'episode_id', 'candidateId', 'candidate_id', 'sourceRef', 'source_ref']) {
        add(value[key])
      }
      for (const key of ['targets', 'blocked_ids', 'blockedIds', 'episodeIds', 'episode_ids', 'candidateIds', 'candidate_ids', 'sourceRefs', 'source_refs']) {
        add(value[key])
      }
    }
  }
  add(tombstones)
  return targets
}

/**
 * Reasons a candidate must be filtered. `source_unverified` is a warning for
 * missing source rows (legacy imports): it only blocks when `strictSource`
 * is true, preserving compatibility with the old `consolidate` behaviour
 * that only excluded candidates whose episode row is marked deleted.
 */
export function candidateTombstoneReasons(input, options = {}) {
  const { getEpisode = null, tombstoneSet = null, tombstones = [], strictSource = false } = options
  const candidate = normalizeCandidate(input)
  const targets = new Set()
  if (tombstoneSet instanceof Set) for (const value of tombstoneSet) targets.add(value)
  else for (const value of collectTombstoneTargets(tombstoneSet ?? [])) targets.add(value)
  for (const value of collectTombstoneTargets(tombstones)) targets.add(value)

  const reasons = []
  if (candidate.tombstoned) reasons.push('candidate_tombstoned')
  if (candidate.status === CANDIDATE_STATUS.TOMBSTONED) reasons.push('candidate_status_tombstoned')
  if (targets.has(candidate.id)) reasons.push('tombstone_target')
  if (candidate.sourceRef && targets.has(candidate.sourceRef)) reasons.push('tombstone_target_source')
  if (candidate.targetRef && targets.has(candidate.targetRef)) reasons.push('tombstone_target')
  if (candidate.sourceRef) {
    if (typeof getEpisode === 'function') {
      const episode = getEpisode(candidate.sourceRef)
      if (episode && Number(episode.deleted) === 1) reasons.push('source_episode_deleted')
      else if (!episode) reasons.push(strictSource ? 'source_missing' : 'source_unverified')
    } else if (strictSource) {
      reasons.push('source_missing')
    }
  }
  return uniqueStrings(reasons)
}

export function isBlockingTombstoneReasons(reasons = []) {
  return reasons.some((reason) => BLOCKING_TOMBSTONE_REASONS.has(reason))
}

/**
 * Split candidates into active / tombstoned / unverified buckets.
 * Returns normalised candidates (`candidate.row` keeps the raw DB row).
 */
export function filterTombstonedCandidates(candidates = [], options = {}) {
  const { getEpisode = null, tombstoneSet = null, tombstones = [], strictSource = false } = options
  const targets = new Set()
  if (tombstoneSet instanceof Set) for (const value of tombstoneSet) targets.add(value)
  else for (const value of collectTombstoneTargets(tombstoneSet ?? [])) targets.add(value)
  for (const value of collectTombstoneTargets(tombstones)) targets.add(value)

  const active = []
  const tombstoned = []
  const unverified = []
  for (const input of candidates) {
    const candidate = normalizeCandidate(input)
    const reasons = candidateTombstoneReasons(candidate, { getEpisode, tombstoneSet: targets, strictSource })
    if (isBlockingTombstoneReasons(reasons)) {
      tombstoned.push({ candidate, reasons })
    } else {
      active.push(candidate)
      if (reasons.includes('source_unverified')) unverified.push({ candidate, reasons })
    }
  }
  return { active, tombstoned, unverified }
}

/* ------------------------------------------------------------------ */
/* Conflict detection                                                   */
/* ------------------------------------------------------------------ */

/**
 * Group candidates that compete for the same claim.
 *
 * Links: equal `conflictKey`; `conflictRefs` / `supersedes` / `supersededBy`
 * pointing at another member (by candidate id, sourceRef or targetRef).
 * Refs that match nothing are external conflicts; refs that match a
 * tombstoned id are recorded as tombstoned (deleted evidence, no competition).
 * A component whose members all carry identical normalised content is a
 * duplicate, not a conflict.
 *
 * Returns { conflicts: [{ members, memberIds, externalRefs, tombstonedRefs, reason }],
 *           duplicates: [{ members }] }
 */
export function detectConflictGroups(inputs = [], options = {}) {
  const { tombstonedIds = [] } = options
  const members = inputs.map((item) => normalizeCandidate(item))
  const tombstoned = tombstonedIds instanceof Set ? tombstonedIds : new Set(collectTombstoneTargets(tombstonedIds))

  const parent = members.map((_, index) => index)
  const find = (index) => {
    let current = index
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]]
      current = parent[current]
    }
    return current
  }
  const union = (a, b) => {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA !== rootB) parent[rootA] = rootB
  }

  const byRef = new Map()
  const addRef = (ref, index) => {
    if (typeof ref !== 'string' || ref === '') return
    if (!byRef.has(ref)) byRef.set(ref, [])
    const list = byRef.get(ref)
    if (!list.includes(index)) list.push(index)
  }
  for (const [index, member] of members.entries()) {
    addRef(member.id, index)
    addRef(member.sourceRef, index)
    addRef(member.targetRef, index)
  }
  const refTargets = (ref) => byRef.get(ref) ?? []

  const conflictKeys = new Map()
  const externalById = new Map()
  const tombstonedRefById = new Map()
  const noteExternal = (member, ref, kind) => {
    if (!externalById.has(member.id)) externalById.set(member.id, [])
    externalById.get(member.id).push({ candidateId: member.id, ref, kind })
  }
  const noteTombstonedRef = (member, ref, kind) => {
    if (!tombstonedRefById.has(member.id)) tombstonedRefById.set(member.id, [])
    tombstonedRefById.get(member.id).push({ candidateId: member.id, ref, kind })
  }

  for (const [index, member] of members.entries()) {
    if (member.conflictKey) {
      if (!conflictKeys.has(member.conflictKey)) conflictKeys.set(member.conflictKey, [])
      conflictKeys.get(member.conflictKey).push(index)
    }
    for (const ref of member.conflictRefs) {
      const targets = refTargets(ref)
      if (targets.length > 0) {
        for (const target of targets) if (target !== index) union(index, target)
      } else if (tombstoned.has(ref)) noteTombstonedRef(member, ref, 'conflict_ref')
      else noteExternal(member, ref, 'conflict_ref')
    }
    for (const ref of member.supersedes) {
      for (const target of refTargets(ref)) if (target !== index) union(index, target)
      // An absent `supersedes` target is not a conflict: nothing live to compete with.
    }
    if (member.supersededBy) {
      const ref = member.supersededBy
      const targets = refTargets(ref)
      if (targets.length > 0) {
        for (const target of targets) if (target !== index) union(index, target)
      } else if (tombstoned.has(ref)) noteTombstonedRef(member, ref, 'superseded_by')
      else noteExternal(member, ref, 'superseded_by')
    }
  }
  for (const indexes of conflictKeys.values()) {
    for (let i = 1; i < indexes.length; i += 1) union(indexes[0], indexes[i])
  }

  const components = new Map()
  for (const [index, member] of members.entries()) {
    const root = find(index)
    if (!components.has(root)) components.set(root, [])
    components.get(root).push(member)
  }

  const conflicts = []
  const duplicates = []
  for (const component of components.values()) {
    const contents = new Set(component.map((member) => member.normalizedContent))
    const externalRefs = component.flatMap((member) => externalById.get(member.id) ?? [])
    const tombstonedRefs = component.flatMap((member) => tombstonedRefById.get(member.id) ?? [])
    if (component.length > 1 && contents.size === 1 && externalRefs.length === 0) {
      duplicates.push({ members: component })
      continue
    }
    if (component.length === 1 && externalRefs.length === 0 && tombstonedRefs.length === 0) continue
    conflicts.push({
      members: component,
      memberIds: component.map((member) => member.id),
      externalRefs,
      tombstonedRefs,
      reason: contents.size > 1 ? 'content_conflict' : externalRefs.length > 0 ? 'external_conflict' : 'tombstoned_conflict',
    })
  }
  conflicts.sort((a, b) => a.memberIds.slice().sort().join('\u0000').localeCompare(b.memberIds.slice().sort().join('\u0000')))
  duplicates.sort((a, b) => a.members.map((m) => m.id).sort().join('\u0000').localeCompare(b.members.map((m) => m.id).sort().join('\u0000')))
  return { conflicts, duplicates }
}

/* ------------------------------------------------------------------ */
/* Conflict resolution                                                  */
/* ------------------------------------------------------------------ */

function explicitResolution(member) {
  if (member.preferred === true) return 'preferred'
  if (member.current === true) return 'current'
  if (member.resolution && EXPLICIT_RESOLUTIONS.has(member.resolution)) return 'resolution'
  return null
}

function dominanceEdges(members) {
  const edges = new Map(members.map((member) => [member.id, new Set()]))
  const matches = (other, ref) => other.id === ref || (other.sourceRef !== null && other.sourceRef === ref)
  for (const member of members) {
    for (const ref of member.supersedes) {
      for (const other of members) {
        if (other.id !== member.id && matches(other, ref)) edges.get(member.id).add(other.id)
      }
    }
    if (member.supersededBy) {
      for (const other of members) {
        if (other.id !== member.id && matches(other, member.supersededBy)) edges.get(other.id).add(member.id)
      }
    }
  }
  return edges
}

function reachable(edges, from, to) {
  const seen = new Set()
  const stack = [...(edges.get(from) ?? [])]
  while (stack.length > 0) {
    const next = stack.pop()
    if (next === to) return true
    if (seen.has(next)) continue
    seen.add(next)
    for (const target of edges.get(next) ?? []) stack.push(target)
  }
  return false
}

function hasDominanceCycle(edges) {
  const state = new Map()
  const visit = (node) => {
    state.set(node, 1)
    for (const next of edges.get(node) ?? []) {
      const nextState = state.get(next)
      if (nextState === 1) return true
      if (!nextState && visit(next)) return true
    }
    state.set(node, 2)
    return false
  }
  for (const node of edges.keys()) {
    if (!state.get(node) && visit(node)) return true
  }
  return false
}

/**
 * Decide one conflict group.
 *
 * Winning signals (same vocabulary as trust-gate's injection conflict logic):
 *   preferred === true | current === true | resolution in
 *   {current, preferred, resolved} | dominating every other member via
 *   `supersedes` / `superseded_by` (transitively).
 *
 * Exactly one winner resolves the group; zero or several winners leave it
 * unresolved (fail-closed). Unresolved external refs always block.
 *
 * Returns { status, reason, winnerId, winnerIds, loserIds }.
 */
export function resolveConflictGroup(group = {}) {
  const members = (group.members ?? []).map((member) => normalizeCandidate(member))
  const externalRefs = group.externalRefs ?? []
  const tombstonedRefs = group.tombstonedRefs ?? []
  const base = { status: CONFLICT_STATUS.UNRESOLVED, reason: 'no_resolution', winnerId: null, winnerIds: [], loserIds: [] }

  if (externalRefs.length > 0) return { ...base, reason: 'external_conflict_unresolved' }
  if (members.length === 0) return { ...base, reason: 'empty_group' }

  if (members.length === 1) {
    const only = members[0]
    const explicit = explicitResolution(only)
    if (explicit) return { status: CONFLICT_STATUS.RESOLVED, reason: explicit, winnerId: only.id, winnerIds: [only.id], loserIds: [] }
    if (only.supersedes.length > 0) return { status: CONFLICT_STATUS.RESOLVED, reason: 'supersedes', winnerId: only.id, winnerIds: [only.id], loserIds: [] }
    if (tombstonedRefs.length > 0) return { status: CONFLICT_STATUS.RESOLVED, reason: 'tombstoned_conflict', winnerId: only.id, winnerIds: [only.id], loserIds: [] }
    return { ...base, reason: 'external_conflict_unresolved' }
  }

  const edges = dominanceEdges(members)
  const dominatesAll = (member) => members.every((other) => other.id === member.id || reachable(edges, member.id, other.id))
  const winners = members.filter((member) => explicitResolution(member) !== null || dominatesAll(member))

  if (winners.length === 1) {
    const winner = winners[0]
    return {
      status: CONFLICT_STATUS.RESOLVED,
      reason: explicitResolution(winner) ?? 'supersedes',
      winnerId: winner.id,
      winnerIds: [winner.id],
      loserIds: members.filter((member) => member.id !== winner.id).map((member) => member.id),
    }
  }
  if (hasDominanceCycle(edges)) {
    return { ...base, reason: 'supersedes_cycle' }
  }
  if (winners.length > 1) {
    return { ...base, reason: 'ambiguous_winners', winnerIds: winners.map((member) => member.id) }
  }
  return { ...base, reason: 'no_resolution' }
}

/* ------------------------------------------------------------------ */
/* Conflict store (auxiliary table, created on demand)                  */
/* ------------------------------------------------------------------ */

const CONFLICT_SCHEMA = `
CREATE TABLE IF NOT EXISTS consolidation_conflicts (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  conflict_key TEXT,
  member_ids_json TEXT NOT NULL DEFAULT '[]',
  winner_id TEXT,
  loser_ids_json TEXT NOT NULL DEFAULT '[]',
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  resolved_by TEXT,
  resolution_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_consolidation_conflicts_subject
  ON consolidation_conflicts(subject_id, status);
`

export function ensureConsolidationSchema(store) {
  if (!store?.db || typeof store.db.exec !== 'function' || typeof store.db.prepare !== 'function') {
    throw new Error('consolidation-conflicts requires a LifeStore-like store')
  }
  store.db.exec(CONFLICT_SCHEMA)
  return store
}

export function conflictIdFor(subjectId, memberIds = []) {
  const sorted = [...new Set(memberIds.map(String))].sort()
  const digest = createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 20)
  return `conflict:${subjectId}:${digest}`
}

function rowToConflict(row) {
  if (!row) return null
  return {
    id: row.id,
    subjectId: row.subject_id,
    status: row.status,
    reason: row.reason ?? null,
    conflictKey: row.conflict_key ?? null,
    memberIds: parseJson(row.member_ids_json, []),
    winnerId: row.winner_id ?? null,
    loserIds: parseJson(row.loser_ids_json, []),
    sourceRefs: parseJson(row.source_refs_json, []),
    evidence: parseJson(row.evidence_json, {}),
    resolvedBy: row.resolved_by ?? null,
    resolutionNote: row.resolution_note ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function listConflicts(store, subjectId, { status = null, limit = 50 } = {}) {
  ensureConsolidationSchema(store)
  const rows = status === null
    ? store.db.prepare('SELECT * FROM consolidation_conflicts WHERE subject_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(subjectId, limit)
    : store.db.prepare('SELECT * FROM consolidation_conflicts WHERE subject_id = ? AND status = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(subjectId, status, limit)
  return rows.map(rowToConflict)
}

export function getConflict(store, conflictId) {
  ensureConsolidationSchema(store)
  return rowToConflict(store.db.prepare('SELECT * FROM consolidation_conflicts WHERE id = ?').get(conflictId))
}

function upsertConflictRecord(store, record, timestamp) {
  const existing = store.db.prepare('SELECT id FROM consolidation_conflicts WHERE id = ?').get(record.id)
  const params = [
    record.status, record.reason, record.conflictKey,
    JSON.stringify(record.memberIds), record.winnerId, JSON.stringify(record.loserIds),
    JSON.stringify(record.sourceRefs), JSON.stringify(record.evidence),
  ]
  if (existing) {
    store.db.prepare(`UPDATE consolidation_conflicts SET
      status = ?, reason = ?, conflict_key = ?, member_ids_json = ?, winner_id = ?,
      loser_ids_json = ?, source_refs_json = ?, evidence_json = ?, updated_at = ?
      WHERE id = ?`).run(...params, timestamp, record.id)
    return { inserted: false }
  }
  store.db.prepare(`INSERT INTO consolidation_conflicts
    (status, reason, conflict_key, member_ids_json, winner_id, loser_ids_json,
     source_refs_json, evidence_json, id, subject_id, resolved_by, resolution_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    ...params, record.id, record.subjectId, record.resolvedBy ?? null, record.resolutionNote ?? null,
    timestamp, timestamp)
  return { inserted: true }
}

/* ------------------------------------------------------------------ */
/* Candidate transition + version/source trail                          */
/* ------------------------------------------------------------------ */

function transitionCandidate(store, input, status, { subjectId, reason, conflictId = null, extra = {} } = {}) {
  const candidate = normalizeCandidate(input)
  if (candidate.status === status) return null
  const before = candidateSnapshot(candidate)
  store.setCandidateStatus(candidate.id, status)
  const after = { ...before, status }
  const version = store.appendStateVersion({
    subjectId,
    entityType: 'candidate',
    entityId: candidate.id,
    diff: { reason, conflictId, ...extra, before, after },
    sourceRef: candidate.sourceRef,
  })
  return {
    id: candidate.id,
    from: candidate.status,
    to: status,
    reason,
    conflictId,
    stateVersion: version.version,
  }
}

/* ------------------------------------------------------------------ */
/* Consolidation orchestration                                          */
/* ------------------------------------------------------------------ */

/**
 * Tombstone-aware, conflict-aware consolidation.
 *
 * Order of operations:
 *  1. load active candidates (+ promoted archive candidates when
 *     `includeEstablished`), filter tombstoned sources/candidates and mark
 *     them `tombstoned` (never sent to the model, never revived);
 *  2. detect conflict groups (explicit key / refs / supersedes links);
 *  3. resolve each group: unique preferred/current/supersedes winner ->
 *     winner `promoted`, losers `superseded`; otherwise unresolved ->
 *     active members `conflict`, established members untouched, so nothing
 *     is silently overwritten; write one conflict record per group;
 *  4. hand only conflict-free, tombstone-free candidates to the model's
 *     `consolidate({ subjectId, candidates })` and apply promote/reject
 *     (ids outside the eligible set are ignored).
 *
 * @param {object} options
 * @param {object} options.store       LifeStore instance
 * @param {string} [options.subjectId='default']
 * @param {object|null} [options.model] ModelPort (needs `consolidate`)
 * @param {Array} [options.tombstones] Ledger tombstone records / ids
 * @param {boolean} [options.strictSource=false] Treat missing source rows as tombstoned
 * @param {boolean} [options.includeEstablished=true] Detect conflicts against promoted archive
 * @param {boolean} [options.applyModel=true]
 * @param {Function|number} [options.now]
 * @param {Array|null} [options.candidates] Explicit candidate rows instead of loading candidates
 */
export async function consolidateWithConflicts({
  store,
  subjectId = 'default',
  model = null,
  tombstones = [],
  strictSource = false,
  includeEstablished = true,
  applyModel = true,
  now = () => Date.now(),
  candidates = null,
} = {}) {
  ensureConsolidationSchema(store)
  const timestamp = clockOf(now)
  const tombstoneSet = collectTombstoneTargets(tombstones)
  const getEpisode = typeof store.getEpisode === 'function' ? (id) => store.getEpisode(id) : null

  const activeRows = Array.isArray(candidates) ? candidates : store.listCandidates(subjectId, CANDIDATE_STATUS.CANDIDATE)
  const establishedRows = includeEstablished ? store.listCandidates(subjectId, CANDIDATE_STATUS.PROMOTED) : []
  const { active, tombstoned, unverified } = filterTombstonedCandidates(
    [...activeRows, ...establishedRows],
    { getEpisode, tombstoneSet, strictSource },
  )

  // ---- 1. Tombstone filtering ------------------------------------------
  const tombstonedResults = []
  for (const entry of tombstoned) {
    const previousStatus = entry.candidate.status
    const transition = transitionCandidate(store, entry.candidate, CANDIDATE_STATUS.TOMBSTONED, {
      subjectId,
      reason: `tombstone:${entry.reasons.join('+')}`,
      extra: { reasons: entry.reasons },
    })
    entry.candidate.status = CANDIDATE_STATUS.TOMBSTONED
    tombstonedResults.push({
      id: entry.candidate.id,
      reasons: entry.reasons,
      previousStatus,
      stateVersion: transition?.stateVersion ?? null,
    })
  }
  if (tombstonedResults.length > 0) {
    store.recordAudit?.(subjectId, 'consolidation_tombstoned', {
      candidates: tombstonedResults,
      tombstoneTargets: [...tombstoneSet].slice(0, 100),
    })
  }

  const activeSurvivors = active.filter((candidate) => candidate.status === CANDIDATE_STATUS.CANDIDATE)
  const establishedSurvivors = active.filter((candidate) => candidate.status === CANDIDATE_STATUS.PROMOTED)

  // Tombstoned identities are also evidence: a conflict_ref pointing at a
  // deleted candidate is resolved by deletion rather than left dangling.
  const tombstonedIds = new Set(tombstoneSet)
  for (const entry of tombstoned) {
    tombstonedIds.add(entry.candidate.id)
    if (entry.candidate.sourceRef) tombstonedIds.add(entry.candidate.sourceRef)
    if (entry.candidate.targetRef) tombstonedIds.add(entry.candidate.targetRef)
  }

  // ---- 2. Conflict detection -------------------------------------------
  const { conflicts, duplicates } = detectConflictGroups(
    [...activeSurvivors, ...establishedSurvivors],
    { tombstonedIds },
  )

  // ---- 3. Resolution ----------------------------------------------------
  const eligible = new Set(activeSurvivors.map((candidate) => candidate.id))
  const conflictResults = []
  const statusChanges = []
  for (const group of conflicts) {
    const resolution = resolveConflictGroup(group)
    const memberIds = group.members.map((member) => member.id).sort()
    const conflictId = conflictIdFor(subjectId, memberIds)
    for (const id of memberIds) eligible.delete(id)

    const sourceRefs = uniqueStrings(group.members.map((member) => member.sourceRef))
    const evidence = {
      groupReason: group.reason,
      conflictKey: group.members.map((member) => member.conflictKey).find(Boolean) ?? null,
      members: group.members.map((member) => ({
        ...candidateSnapshot(member),
        preferred: member.preferred,
        current: member.current,
        resolution: member.resolution,
        supersedes: member.supersedes,
        supersededBy: member.supersededBy,
        conflictKey: member.conflictKey,
        conflictRefs: member.conflictRefs,
      })),
      externalRefs: group.externalRefs ?? [],
      tombstonedRefs: group.tombstonedRefs ?? [],
      resolution,
    }
    const record = {
      id: conflictId,
      subjectId,
      status: resolution.status,
      reason: resolution.reason,
      conflictKey: evidence.conflictKey,
      memberIds,
      winnerId: resolution.winnerId ?? null,
      loserIds: resolution.loserIds ?? [],
      sourceRefs,
      evidence,
      resolvedBy: resolution.status === CONFLICT_STATUS.RESOLVED ? 'rule' : null,
    }
    upsertConflictRecord(store, record, timestamp)

    if (resolution.status === CONFLICT_STATUS.RESOLVED) {
      for (const member of group.members) {
        const targetStatus = member.id === resolution.winnerId ? CANDIDATE_STATUS.PROMOTED : CANDIDATE_STATUS.SUPERSEDED
        const transition = transitionCandidate(store, member, targetStatus, {
          subjectId,
          reason: `conflict:${resolution.reason}`,
          conflictId,
          extra: { winnerId: resolution.winnerId },
        })
        member.status = targetStatus
        if (transition) statusChanges.push(transition)
      }
      store.recordAudit?.(subjectId, 'consolidation_conflict_resolved', {
        conflictId, winnerId: resolution.winnerId, loserIds: resolution.loserIds,
        reason: resolution.reason, memberIds,
      })
    } else {
      for (const member of group.members) {
        if (member.status !== CANDIDATE_STATUS.CANDIDATE) continue // established archive stays intact
        const transition = transitionCandidate(store, member, CANDIDATE_STATUS.CONFLICT, {
          subjectId,
          reason: `conflict_unresolved:${resolution.reason}`,
          conflictId,
        })
        member.status = CANDIDATE_STATUS.CONFLICT
        if (transition) statusChanges.push(transition)
      }
      store.recordAudit?.(subjectId, 'consolidation_conflict_unresolved', {
        conflictId, memberIds, winnerIds: resolution.winnerIds, reason: resolution.reason,
      })
    }
    conflictResults.push({ id: conflictId, ...resolution, memberIds })
  }

  // ---- 4. Model pass on conflict-free candidates ------------------------
  const eligibleCandidates = activeSurvivors.filter((candidate) => eligible.has(candidate.id))
  const modelApplied = { called: false, promoted: [], rejected: [], ignored: [] }
  let modelResult = { promote: [], reject: [] }
  if (model && typeof model.consolidate === 'function' && applyModel) {
    modelApplied.called = true
    const result = await model.consolidate({
      subjectId,
      candidates: eligibleCandidates.map((candidate) => candidate.row),
    })
    const promote = Array.isArray(result?.promote) ? result.promote.map(String) : []
    const reject = Array.isArray(result?.reject) ? result.reject.map(String) : []
    modelResult = { promote, reject }
    const byId = new Map(eligibleCandidates.map((candidate) => [candidate.id, candidate]))
    for (const id of promote) {
      if (!eligible.has(id)) { modelApplied.ignored.push({ id, action: 'promote' }); continue }
      const candidate = byId.get(id)
      const transition = transitionCandidate(store, candidate, CANDIDATE_STATUS.PROMOTED, {
        subjectId, reason: 'model_promote', extra: { model: 'consolidate' },
      })
      candidate.status = CANDIDATE_STATUS.PROMOTED
      if (transition) { statusChanges.push(transition); modelApplied.promoted.push(id) }
      eligible.delete(id)
    }
    for (const id of reject) {
      if (!eligible.has(id)) { modelApplied.ignored.push({ id, action: 'reject' }); continue }
      const candidate = byId.get(id)
      const transition = transitionCandidate(store, candidate, CANDIDATE_STATUS.REJECTED, {
        subjectId, reason: 'model_reject', extra: { model: 'consolidate' },
      })
      candidate.status = CANDIDATE_STATUS.REJECTED
      if (transition) { statusChanges.push(transition); modelApplied.rejected.push(id) }
      eligible.delete(id)
    }
    store.recordAudit?.(subjectId, 'consolidation_model_applied', {
      promote: modelApplied.promoted, reject: modelApplied.rejected, ignored: modelApplied.ignored,
    })
  }

  const resolved = conflictResults.filter((item) => item.status === CONFLICT_STATUS.RESOLVED)
  const unresolved = conflictResults.filter((item) => item.status === CONFLICT_STATUS.UNRESOLVED)
  return {
    subjectId,
    tombstoned: tombstonedResults,
    unverifiedSources: unverified.map((entry) => ({ id: entry.candidate.id, reasons: entry.reasons })),
    conflicts: conflictResults,
    resolved,
    unresolved,
    duplicates: duplicates.map((group) => ({
      memberIds: group.members.map((member) => member.id),
      contentHash: contentDigest(group.members[0].content),
    })),
    promoted: [...resolved.map((item) => item.winnerId).filter(Boolean), ...modelApplied.promoted],
    superseded: resolved.flatMap((item) => item.loserIds ?? []),
    rejected: modelApplied.rejected,
    eligibleForModel: eligibleCandidates.map((candidate) => candidate.id),
    statusChanges,
    model: { ...modelApplied, ...modelResult },
  }
}

/* ------------------------------------------------------------------ */
/* Manual / user adjudication of an unresolved conflict                 */
/* ------------------------------------------------------------------ */

/**
 * Resolve a stored conflict explicitly. The winner becomes `promoted`;
 * remaining active/established members become `superseded` (tombstoned
 * members are left untouched). Refuses a tombstoned winner (fail-closed).
 * Idempotent for the same winner.
 */
export function resolveConflict({ store, conflictId, winnerId, by = 'owner', note = '', now = () => Date.now() } = {}) {
  ensureConsolidationSchema(store)
  const row = getConflict(store, conflictId)
  if (!row) throw new Error(`conflict not found: ${conflictId}`)
  if (!row.memberIds.includes(winnerId)) throw new Error(`winner is not a member of conflict ${conflictId}: ${winnerId}`)
  if (row.status === CONFLICT_STATUS.RESOLVED && row.winnerId === winnerId) return { ...row, alreadyResolved: true }

  const timestamp = clockOf(now)
  const getEpisode = typeof store.getEpisode === 'function' ? (id) => store.getEpisode(id) : null
  const candidates = new Map()
  for (const id of row.memberIds) {
    const raw = store.db.prepare('SELECT * FROM encoding_candidates WHERE id = ?').get(id)
    if (raw) candidates.set(id, normalizeCandidate(raw))
  }
  const winner = candidates.get(winnerId)
  if (!winner) throw new Error(`conflict winner candidate missing: ${winnerId}`)
  const winnerTombstoneReasons = candidateTombstoneReasons(winner, { getEpisode }).filter((reason) => reason !== 'source_unverified')
  if (isBlockingTombstoneReasons(winnerTombstoneReasons)) {
    throw new Error(`conflict winner is tombstoned: ${winnerTombstoneReasons.join(',')}`)
  }

  const loserIds = []
  const changes = []
  for (const id of row.memberIds) {
    const candidate = candidates.get(id)
    if (!candidate) continue
    if (id === winnerId) {
      const transition = transitionCandidate(store, candidate, CANDIDATE_STATUS.PROMOTED, {
        subjectId: row.subjectId,
        reason: 'manual_conflict_resolution',
        conflictId,
        extra: { resolvedBy: String(by), note: note ?? '' },
      })
      if (transition) changes.push(transition)
      candidate.status = CANDIDATE_STATUS.PROMOTED
      continue
    }
    loserIds.push(id)
    if (![CANDIDATE_STATUS.CANDIDATE, CANDIDATE_STATUS.PROMOTED, CANDIDATE_STATUS.CONFLICT].includes(candidate.status)) continue
    const transition = transitionCandidate(store, candidate, CANDIDATE_STATUS.SUPERSEDED, {
      subjectId: row.subjectId,
      reason: 'manual_conflict_resolution',
      conflictId,
      extra: { winnerId, resolvedBy: String(by) },
    })
    if (transition) changes.push(transition)
    candidate.status = CANDIDATE_STATUS.SUPERSEDED
  }

  store.db.prepare(`UPDATE consolidation_conflicts SET
    status = ?, reason = ?, winner_id = ?, loser_ids_json = ?, resolved_by = ?,
    resolution_note = ?, updated_at = ? WHERE id = ?`).run(
    CONFLICT_STATUS.RESOLVED, 'manual', winnerId, JSON.stringify(loserIds),
    String(by), note ?? null, timestamp, conflictId)
  store.recordAudit?.(row.subjectId, 'consolidation_conflict_resolved', {
    conflictId, winnerId, loserIds, by: String(by), note: note ?? '', manual: true,
  })
  return {
    id: conflictId,
    subjectId: row.subjectId,
    status: CONFLICT_STATUS.RESOLVED,
    reason: 'manual',
    winnerId,
    loserIds,
    resolvedBy: String(by),
    resolutionNote: note ?? null,
    changes,
  }
}
