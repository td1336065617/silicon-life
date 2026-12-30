/**
 * v1.0 batch 5 (FR-49; C-25) — read-only import preview + preview binding.
 *
 * The preview never writes a database table. It parses an exported JSON
 * document, compares every table against the live tombstones / purge watermark
 * / existing rows and returns counts plus a readable summary (titles and
 * timestamps only — never private content). A one-time `previewId` binds:
 *
 *   subject + sessionRef + epoch + operation scope (tables/ranges) +
 *   plan digest (per-table diff hash) + fileSha256 + guards snapshot.
 *
 * The preview record lives in `<root>/import-previews/<id>.json` (0600, 1h TTL,
 * single use) and is never part of a backup, an export or a model call.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { collectTombstoneTargets } from './consolidation-conflicts.mjs'

export const IMPORT_PREVIEW_DIR = 'import-previews'
export const IMPORT_PREVIEW_TTL_MS = 3_600_000
export const IMPORT_PREVIEW_VERSION = 1
export const IMPORT_PREVIEW_KEYS = Object.freeze([
  'add', 'update', 'skip_tombstoned', 'skip_purged', 'conflicts', 'guards',
])

/** Export keys in a stable order, matching `LifeStore.exportSubject`. */
export const IMPORT_EXPORT_KEYS = Object.freeze([
  'episodes', 'candidates', 'diary', 'reflections', 'selfStates', 'memoryEntries',
  'relationships', 'relationshipEvidence', 'affectMarkers', 'people', 'moodStates', 'relationshipEvents', 'peopleInteractionStates', 'episodeGists', 'sessionMemoryModes', 'habitPatterns',
  'processRuns', 'processQueue', 'processState',
  'contextTags', 'contextVocab', 'groups', 'itemGroups', 'recallGuards',
  'documents', 'documentVersions', 'documentsFts', 'documentProposals',
  'entities', 'entityAliases', 'relations', 'relationEvidence',
  'graphExtractionCandidates', 'graphExtractionRuns',
])

/* -------------------------------------------------------------------------- */
/* Stable hashing                                                              */
/* -------------------------------------------------------------------------- */

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key])
    return out
  }
  return value
}

export function stableStringify(value) {
  return JSON.stringify(stableValue(value))
}

export function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : Buffer.from(value)).digest('hex')
}

/** Hash of the import file content (stable across key order). */
export function hashImportData(data) {
  return sha256Hex(stableStringify(data))
}

export function isValidSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
}

/* -------------------------------------------------------------------------- */
/* Live guard state (tombstones, purge watermark, active guards)              */
/* -------------------------------------------------------------------------- */

/** Tombstones known to this database (same-store deletes and the caller's ledger). */
export function ownTombstones(store) {
  const set = new Set()
  try {
    for (const row of store.db.prepare('SELECT id FROM episodes WHERE deleted = 1').all()) set.add(row.id)
    for (const row of store.db.prepare("SELECT id FROM memory_entries WHERE status = 'tombstoned'").all()) set.add(row.id)
    for (const row of store.db.prepare("SELECT id FROM encoding_candidates WHERE status IN ('tombstoned', 'deleted')").all()) set.add(row.id)
  } catch { /* partial schema: nothing to add */ }
  return set
}

/**
 * Active recall guards keyed by (target_kind, target_id): the exact decision
 * state the preview binds. Revoked rows are excluded (a revoked guard does not
 * filter an export).
 */
export function activeGuardSnapshot(store, subjectId) {
  try {
    return store.db.prepare(`SELECT id, target_kind, target_id, policy, updated_at FROM recall_guards
      WHERE subject_id = ? AND revoked_at IS NULL ORDER BY target_kind, target_id`).all(subjectId)
      .map((row) => ({
        id: row.id, target_kind: row.target_kind, target_id: row.target_id,
        policy: row.policy, updated_at: Number(row.updated_at) || 0,
      }))
  } catch { return [] }
}

export function guardDigest(guards) {
  return sha256Hex(stableStringify(guards ?? []))
}

/** State digest: tombstones + purge watermark + active guards. */
export function importStateDigest({ tombstones = [], purgeBefore = null, guards = [] } = {}) {
  return sha256Hex(stableStringify({
    tombstones: Array.from(new Set(tombstones.map(String))).sort(),
    purgeBefore: purgeBefore === null || purgeBefore === undefined ? null : Number(purgeBefore),
    guards: guards ?? [],
  }))
}

/* -------------------------------------------------------------------------- */
/* Classification                                                              */
/* -------------------------------------------------------------------------- */

function tableExists(store, table) {
  try {
    return Boolean(store.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
  } catch { return false }
}

function rowExists(store, table, columns, values) {
  if (!tableExists(store, table)) return false
  try {
    const where = columns.map((column) => `${column} = ?`).join(' AND ')
    return Boolean(store.db.prepare(`SELECT 1 AS found FROM ${table} WHERE ${where} LIMIT 1`).get(...values))
  } catch { return false }
}

function existingRow(store, table, columns, values) {
  if (!tableExists(store, table)) return null
  try {
    const where = columns.map((column) => `${column} = ?`).join(' AND ')
    return store.db.prepare(`SELECT * FROM ${table} WHERE ${where} LIMIT 1`).get(...values) ?? null
  } catch { return null }
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

function evidenceRefId(ref) {
  if (typeof ref === 'string') return ref.split('#')[0]
  if (ref && typeof ref === 'object') return typeof ref.id === 'string' ? ref.id : null
  return null
}

/**
 * Build the read-only plan. `tombstones` is an iterable of ids/ledger records,
 * `purgeBefore` the inference purge watermark (ms epoch or null).
 */
export function buildImportPlan({
  store, data, subjectId = 'default', tombstones = [], purgeBefore = null,
  schemaFrom = 1, schemaTo = 1,
} = {}) {
  const incoming = data && typeof data === 'object' ? data : {}
  const tombstoneSet = collectTombstoneTargets(tombstones)
  for (const id of ownTombstones(store)) tombstoneSet.add(id)
  const subjectTombstoned = tombstoneSet.has(subjectId) || tombstoneSet.has(`subject:${subjectId}`)
  const purgeValue = Number.isFinite(Number(purgeBefore)) && Number(purgeBefore) > 0 ? Number(purgeBefore) : null
  const purgedAtOrBefore = (stamp) => purgeValue !== null && Number(stamp ?? 0) <= purgeValue
  const kindTombstoned = (kind, id) => typeof id === 'string' && id.length > 0
    && (tombstoneSet.has(id) || (typeof kind === 'string' && tombstoneSet.has(`${kind}:${id}`)))
  const refTombstoned = (ref) => {
    const id = evidenceRefId(ref)
    if (typeof id !== 'string' || id.length === 0) return false
    const bare = id.split('#')[0]
    return tombstoneSet.has(id) || tombstoneSet.has(bare)
      || (bare.startsWith('episode:') && tombstoneSet.has(bare.slice('episode:'.length)))
  }

  // Private guards carried by the package or already live: their content must
  // never appear in the readable summary.
  const privateTargets = new Set()
  for (const guard of activeGuardSnapshot(store, subjectId)) {
    if (guard.policy === 'private') privateTargets.add(guard.target_id)
  }
  for (const row of Array.isArray(incoming.recallGuards) ? incoming.recallGuards : []) {
    if (row && row.policy === 'private' && (row.revoked_at === null || row.revoked_at === undefined)) {
      if (typeof row.target_id === 'string') privateTargets.add(row.target_id)
    }
  }

  const counts = Object.fromEntries(IMPORT_EXPORT_KEYS.map((key) => [key, {
    add: 0, update: 0, skip_tombstoned: 0, skip_purged: 0, conflicts: 0,
  }]))
  const conflictDetails = []
  const noteConflict = (key, row, { title = null, at = null, id = null } = {}) => {
    counts[key].conflicts += 1
    const conflictId = id ?? row?.id ?? null
    const isPrivate = typeof conflictId === 'string' && privateTargets.has(conflictId)
    conflictDetails.push({
      table: key,
      title: isPrivate ? null : (title ?? null),
      at: at === null || at === undefined ? null : Number(at),
      private: isPrivate,
    })
  }
  const rowsOf = (key) => (Array.isArray(incoming[key]) ? incoming[key] : [])

  /* ---- episodes / candidates / diary / reflections / selfStates ---- */
  for (const row of rowsOf('episodes')) {
    if (!row || typeof row !== 'object') continue
    if (Number(row.deleted) === 1 || (typeof row.id === 'string' && tombstoneSet.has(row.id))) {
      counts.episodes.skip_tombstoned += 1; continue
    }
    counts.episodes[rowExists(store, 'episodes', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('candidates')) {
    if (!row || typeof row !== 'object') continue
    if (tombstoneSet.has(row.id) || (typeof row.source_ref === 'string' && tombstoneSet.has(row.source_ref))) {
      counts.candidates.skip_tombstoned += 1; continue
    }
    counts.candidates[rowExists(store, 'encoding_candidates', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const key of ['diary', 'reflections']) {
    const table = key === 'diary' ? 'diary_entries' : 'reflections'
    for (const row of rowsOf(key)) {
      if (!row || typeof row !== 'object') continue
      if (typeof row.id === 'string' && tombstoneSet.has(row.id)) { counts[key].skip_tombstoned += 1; continue }
      counts[key][rowExists(store, table, ['id'], [row.id]) ? 'update' : 'add'] += 1
    }
  }
  for (const row of rowsOf('selfStates')) {
    if (!row || typeof row !== 'object') continue
    const layer = row.layer ?? 'narrative'
    if (layer !== 'narrative' && purgedAtOrBefore(row.created_at)) { counts.selfStates.skip_purged += 1; continue }
    if (typeof row.id === 'string' && tombstoneSet.has(row.id)) { counts.selfStates.skip_tombstoned += 1; continue }
    counts.selfStates[rowExists(store, 'self_state_versions', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('memoryEntries')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (row.status === 'tombstoned') { counts.memoryEntries.skip_tombstoned += 1; continue }
    if (tombstoneSet.has(row.id)) { counts.memoryEntries.skip_tombstoned += 1; continue }
    const refs = parseJsonArray(row.evidence_refs_json)
    if (refs.some((ref) => refTombstoned(ref))) { counts.memoryEntries.skip_tombstoned += 1; continue }
    counts.memoryEntries[rowExists(store, 'memory_entries', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }

  /* ---- v0.9 inference tables (purge watermark) ---- */
  for (const row of rowsOf('relationships')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (purgedAtOrBefore(row.updated_at)) { counts.relationships.skip_purged += 1; continue }
    if (tombstoneSet.has(row.id) || (typeof row.target === 'string' && tombstoneSet.has(row.target))) {
      counts.relationships.skip_tombstoned += 1; continue
    }
    counts.relationships[rowExists(store, 'relationships', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('relationshipEvidence')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (purgedAtOrBefore(row.created_at)) { counts.relationshipEvidence.skip_purged += 1; continue }
    if (subjectTombstoned || tombstoneSet.has(row.id) || refTombstoned(row.evidence_ref)) {
      counts.relationshipEvidence.skip_tombstoned += 1; continue
    }
    counts.relationshipEvidence[rowExists(store, 'relationship_evidence', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('affectMarkers')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (purgedAtOrBefore(row.created_at)) { counts.affectMarkers.skip_purged += 1; continue }
    const refs = parseJsonArray(row.evidence_refs_json)
    if (subjectTombstoned || tombstoneSet.has(row.id) || refs.some((ref) => refTombstoned(ref))) {
      counts.affectMarkers.skip_tombstoned += 1; continue
    }
    counts.affectMarkers[rowExists(store, 'affect_markers', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('people')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    // v2.65.0 审计 P2-2：导入端按 external_ids_json 也跳过墓碑（index.mjs 的导入
    // 循环已是这个口径）；坏值当 '[]'。
    const extraIds = (() => {
      if (typeof row.external_ids_json !== 'string') return []
      try {
        const parsed = JSON.parse(row.external_ids_json)
        return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()) : []
      } catch { return [] }
    })()
    if (subjectTombstoned || tombstoneSet.has(row.id)
      || (typeof row.external_id === 'string' && tombstoneSet.has(row.external_id))
      || extraIds.some((id) => tombstoneSet.has(id))) {
      counts.people.skip_tombstoned += 1; continue
    }
    counts.people[rowExists(store, 'people', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('moodStates')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    const refs = parseJsonArray(row.evidence_refs_json)
    if (subjectTombstoned || tombstoneSet.has(row.id) || refs.some((ref) => refTombstoned(ref))) {
      counts.moodStates.skip_tombstoned += 1; continue
    }
    counts.moodStates[rowExists(store, 'mood_states', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  // v2.44.0 审计 P1-3: relationship_events 也进预览计数。
  for (const row of rowsOf('relationshipEvents')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (subjectTombstoned || tombstoneSet.has(row.id)
      || (typeof row.person_id === 'string' && tombstoneSet.has(row.person_id))
      || refTombstoned(row.evidence_ref)) {
      counts.relationshipEvents.skip_tombstoned += 1; continue
    }
    counts.relationshipEvents[rowExists(store, 'relationship_events', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  // v2.69.0: people_interaction_states（短期互动状态/边界罚分）也进预览计数。
  for (const row of rowsOf('peopleInteractionStates')) {
    if (!row || typeof row !== 'object' || typeof row.person_id !== 'string') continue
    if (subjectTombstoned || tombstoneSet.has(row.person_id) || (typeof row.subject_id === 'string' && tombstoneSet.has(row.subject_id))) {
      counts.peopleInteractionStates.skip_tombstoned += 1; continue
    }
    counts.peopleInteractionStates[rowExists(store, 'people_interaction_states', ['subject_id', 'person_id'], [row.subject_id ?? subjectId, row.person_id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('habitPatterns')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (purgedAtOrBefore(row.created_at)) { counts.habitPatterns.skip_purged += 1; continue }
    if (subjectTombstoned || tombstoneSet.has(row.id)) { counts.habitPatterns.skip_tombstoned += 1; continue }
    counts.habitPatterns[rowExists(store, 'habit_patterns', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  // v2.58.0 会话级记忆档位：按 (subject_id, session_id) 判 update/add；非法 mode 记 conflict。
  for (const row of rowsOf('sessionMemoryModes')) {
    if (!row || typeof row !== 'object' || typeof row.session_id !== 'string' || row.session_id.length === 0) continue
    if (subjectTombstoned) { counts.sessionMemoryModes.skip_tombstoned += 1; continue }
    if (!['long', 'work', 'all'].includes(row.mode)) {
      noteConflict('sessionMemoryModes', row, { id: row.id ?? null })
      continue
    }
    const exists = rowExists(store, 'session_memory_modes', ['subject_id', 'session_id'], [subjectId, row.session_id])
    counts.sessionMemoryModes[exists ? 'update' : 'add'] += 1
  }
  if (subjectTombstoned) {
    for (const key of ['processRuns', 'processQueue', 'processState']) counts[key].skip_tombstoned += rowsOf(key).length
  } else {
    for (const row of rowsOf('processRuns')) {
      if (!row || typeof row !== 'object' || typeof row.run_key !== 'string') continue
      if (purgedAtOrBefore(row.started_at)) { counts.processRuns.skip_purged += 1; continue }
      const id = row.id ?? `process_run:${row.run_key}`
      counts.processRuns[rowExists(store, 'process_runs', ['run_key'], [row.run_key]) ? 'update' : 'add'] += 1
      void id
    }
    for (const row of rowsOf('processQueue')) {
      if (!row || typeof row !== 'object' || typeof row.item_key !== 'string') continue
      if (purgedAtOrBefore(row.created_at)) { counts.processQueue.skip_purged += 1; continue }
      counts.processQueue[rowExists(store, 'process_queue', ['id'], [row.id]) ? 'update' : 'add'] += 1
    }
    for (const row of rowsOf('processState')) {
      if (!row || typeof row !== 'object' || typeof row.process !== 'string') continue
      if (purgedAtOrBefore(row.updated_at)) { counts.processState.skip_purged += 1; continue }
      const exists = rowExists(store, 'process_state', ['process', 'subject_id'], [row.process, subjectId])
      counts.processState[exists ? 'update' : 'add'] += 1
    }
  }

  /* ---- v1.0 v6 tables ---- */
  for (const row of rowsOf('contextTags')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (kindTombstoned(row.owner_kind, row.owner_id)) { counts.contextTags.skip_tombstoned += 1; continue }
    if (row.source === 'process' && purgedAtOrBefore(row.created_at)) { counts.contextTags.skip_purged += 1; continue }
    counts.contextTags[rowExists(store, 'context_tags', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('contextVocab')) {
    if (!row || typeof row !== 'object' || typeof row.value !== 'string') continue
    const exists = rowExists(store, 'context_vocab', ['subject_id', 'dim', 'value'], [subjectId, row.dim, row.value])
    counts.contextVocab[exists ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('groups')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (tombstoneSet.has(row.id) || tombstoneSet.has(`group:${row.id}`)) { counts.groups.skip_tombstoned += 1; continue }
    if (rowExists(store, 'groups', ['id'], [row.id])) { counts.groups.update += 1; continue }
    const sameName = existingRow(store, 'groups', ['subject_id', 'name'], [subjectId, row.name ?? ''])
    if (sameName && sameName.id !== row.id) { noteConflict('groups', row, { title: row.name ?? null, at: row.created_at }); continue }
    counts.groups.add += 1
  }
  const incomingGroupIds = new Set(rowsOf('groups').map((row) => row?.id).filter((id) => typeof id === 'string'))
  for (const row of rowsOf('itemGroups')) {
    if (!row || typeof row !== 'object' || typeof row.group_id !== 'string') continue
    if (tombstoneSet.has(row.group_id) || kindTombstoned(row.owner_kind, row.owner_id)) {
      counts.itemGroups.skip_tombstoned += 1; continue
    }
    const groupLive = rowExists(store, 'groups', ['id'], [row.group_id]) || incomingGroupIds.has(row.group_id)
    if (!groupLive) { noteConflict('itemGroups', row, { title: row.group_id, at: row.created_at }); continue }
    const exists = rowExists(store, 'item_groups', ['group_id', 'owner_kind', 'owner_id'], [row.group_id, row.owner_kind, row.owner_id])
    counts.itemGroups[exists ? 'update' : 'add'] += 1
  }
  let guardsPlanned = 0
  for (const row of rowsOf('recallGuards')) {
    if (!row || typeof row !== 'object' || typeof row.target_kind !== 'string' || typeof row.target_id !== 'string') continue
    if (kindTombstoned(row.target_kind, row.target_id)
      || (typeof row.id === 'string' && (tombstoneSet.has(row.id) || tombstoneSet.has(`guard:${row.id}`)))) {
      counts.recallGuards.skip_tombstoned += 1; continue
    }
    const existing = existingRow(store, 'recall_guards', ['subject_id', 'target_kind', 'target_id'], [subjectId, row.target_kind, row.target_id])
    const incomingUpdated = Number(row.updated_at) || 0
    if (existing && Number(existing.updated_at) >= incomingUpdated) {
      noteConflict('recallGuards', row, {
        title: `${row.target_kind}`, at: incomingUpdated, id: row.target_id,
      })
      continue
    }
    if (existing) counts.recallGuards.update += 1
    else counts.recallGuards.add += 1
    guardsPlanned += 1
  }
  const incomingDocIds = new Set(rowsOf('documents').map((row) => row?.id).filter((id) => typeof id === 'string'))
  for (const row of rowsOf('documents')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (kindTombstoned('document', row.id) || (typeof row.group_id === 'string' && tombstoneSet.has(row.group_id))) {
      counts.documents.skip_tombstoned += 1; continue
    }
    const sameId = existingRow(store, 'documents', ['id'], [row.id])
    if (sameId) {
      const incomingVersion = Number(row.current_version) || 0
      if (Number(sameId.current_version) > incomingVersion) {
        noteConflict('documents', row, { title: row.title ?? null, at: sameId.updated_at })
        continue
      }
      counts.documents.update += 1; continue
    }
    const sameSlug = existingRow(store, 'documents', ['subject_id', 'slug'], [subjectId, row.slug ?? row.id])
    if (sameSlug && sameSlug.id !== row.id) {
      noteConflict('documents', row, { title: row.title ?? null, at: row.updated_at })
      continue
    }
    counts.documents.add += 1
  }
  for (const row of rowsOf('documentVersions')) {
    if (!row || typeof row !== 'object' || typeof row.document_id !== 'string') continue
    if (kindTombstoned('document', row.document_id)) { counts.documentVersions.skip_tombstoned += 1; continue }
    const docLive = rowExists(store, 'documents', ['id'], [row.document_id]) || incomingDocIds.has(row.document_id)
    if (!docLive) { noteConflict('documentVersions', row, { title: row.document_id, at: row.created_at }); continue }
    const exists = rowExists(store, 'document_versions', ['document_id', 'version'], [row.document_id, Number(row.version) || 1])
    counts.documentVersions[exists ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('documentsFts')) {
    if (!row || typeof row !== 'object' || typeof row.document_id !== 'string') continue
    if (kindTombstoned('document', row.document_id)) { counts.documentsFts.skip_tombstoned += 1; continue }
    const docLive = rowExists(store, 'documents', ['id'], [row.document_id]) || incomingDocIds.has(row.document_id)
    if (!docLive) { noteConflict('documentsFts', row, { title: row.document_id, at: null }); continue }
    counts.documentsFts[rowExists(store, 'documents_fts', ['document_id'], [row.document_id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('documentProposals')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (tombstoneSet.has(row.id) || kindTombstoned('document', row.document_id)) {
      counts.documentProposals.skip_tombstoned += 1; continue
    }
    counts.documentProposals[rowExists(store, 'document_proposals', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('entities')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (kindTombstoned('entity', row.id) || kindTombstoned('entity', row.merged_into)) {
      counts.entities.skip_tombstoned += 1; continue
    }
    counts.entities[rowExists(store, 'entities', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('entityAliases')) {
    if (!row || typeof row !== 'object' || typeof row.alias !== 'string' || typeof row.entity_id !== 'string') continue
    if (kindTombstoned('entity', row.entity_id)) { counts.entityAliases.skip_tombstoned += 1; continue }
    const exists = rowExists(store, 'entity_aliases', ['subject_id', 'alias', 'entity_id'], [subjectId, row.alias, row.entity_id])
    counts.entityAliases[exists ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('relations')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    const refs = parseJsonArray(row.evidence_refs_json)
    if (tombstoneSet.has(row.id) || tombstoneSet.has(`relation:${row.id}`)
      || kindTombstoned('entity', row.from_entity_id) || kindTombstoned('entity', row.to_entity_id)
      || refs.some((ref) => refTombstoned(ref))) {
      counts.relations.skip_tombstoned += 1; continue
    }
    if (row.origin_type === 'model_inference' && purgedAtOrBefore(row.created_at)) {
      counts.relations.skip_purged += 1; continue
    }
    counts.relations[rowExists(store, 'relations', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('relationEvidence')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (tombstoneSet.has(row.id) || kindTombstoned('relation', row.relation_id) || refTombstoned(row.evidence_ref)) {
      counts.relationEvidence.skip_tombstoned += 1; continue
    }
    counts.relationEvidence[rowExists(store, 'relation_evidence', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('graphExtractionCandidates')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    const refs = parseJsonArray(row.evidence_refs_json)
    if (tombstoneSet.has(row.id) || kindTombstoned('run', row.run_id) || refs.some((ref) => refTombstoned(ref))) {
      counts.graphExtractionCandidates.skip_tombstoned += 1; continue
    }
    if (purgedAtOrBefore(row.created_at)) { counts.graphExtractionCandidates.skip_purged += 1; continue }
    counts.graphExtractionCandidates[rowExists(store, 'graph_extraction_candidates', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }
  for (const row of rowsOf('graphExtractionRuns')) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (tombstoneSet.has(row.id) || kindTombstoned('run', row.run_key)) {
      counts.graphExtractionRuns.skip_tombstoned += 1; continue
    }
    if (purgedAtOrBefore(row.created_at)) { counts.graphExtractionRuns.skip_purged += 1; continue }
    counts.graphExtractionRuns[rowExists(store, 'graph_extraction_runs', ['id'], [row.id]) ? 'update' : 'add'] += 1
  }

  /* ---- totals + digests ---- */
  const totals = { add: 0, update: 0, skip_tombstoned: 0, skip_purged: 0, conflicts: 0 }
  for (const key of IMPORT_EXPORT_KEYS) {
    for (const bucket of Object.keys(totals)) totals[bucket] += counts[key][bucket]
  }
  const tables = Object.keys(incoming).filter((key) => IMPORT_EXPORT_KEYS.includes(key)).sort()
  const scope = {
    tables,
    ranges: Object.fromEntries(tables.map((key) => [key, rowsOf(key).length])),
  }
  const planCore = {
    schemaFrom, schemaTo, scope, counts, totals,
    conflictCount: conflictDetails.length,
    guards: guardsPlanned,
  }
  const planDigest = sha256Hex(stableStringify(planCore))
  const summary = {
    lines: [
      `schema ${schemaFrom} → ${schemaTo}`,
      `add ${totals.add} · update ${totals.update} · conflict ${totals.conflicts}`,
      `已删 ${totals.skip_tombstoned} 条不会恢复`,
      `已清除 ${totals.skip_purged} 条不会恢复`,
      `guard ${guardsPlanned} 条`,
    ],
    conflicts: conflictDetails,
    skippedTombstoned: totals.skip_tombstoned,
    skippedPurged: totals.skip_purged,
    guards: guardsPlanned,
    schemaFrom,
    schemaTo,
    fileSha256: null,
  }
  return {
    counts, totals, conflictDetails, guards: guardsPlanned, planDigest,
    scope, summary, schemaFrom, schemaTo,
  }
}

/* -------------------------------------------------------------------------- */
/* Preview file store                                                          */
/* -------------------------------------------------------------------------- */

export function previewDir(root) {
  return join(root, IMPORT_PREVIEW_DIR)
}

export function previewPath(root, previewId) {
  return join(previewDir(root), `${previewId}.json`)
}

function consumedPath(root, previewId) {
  return join(previewDir(root), `${previewId}.consumed.json`)
}

export function isValidPreviewId(previewId) {
  return typeof previewId === 'string' && /^pv:[0-9a-f-]{20,60}$/i.test(previewId)
}

function writePreviewRecord(path, record) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  try { chmodSync(path, 0o600) } catch {}
}

function readPreviewRecord(path) {
  try {
    if (!existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

/**
 * Read a preview record. `error` is one of null | 'PREVIEW_NOT_FOUND' |
 * 'PREVIEW_EXPIRED' | 'PREVIEW_CONSUMED'.
 */
export function readImportPreview(root, previewId, { now = Date.now() } = {}) {
  if (!root || !isValidPreviewId(previewId)) return { record: null, error: 'PREVIEW_NOT_FOUND' }
  if (existsSync(consumedPath(root, previewId))) return { record: null, error: 'PREVIEW_CONSUMED' }
  const record = readPreviewRecord(previewPath(root, previewId))
  if (!record) return { record: null, error: 'PREVIEW_NOT_FOUND' }
  if (record.consumedAt) return { record: null, error: 'PREVIEW_CONSUMED' }
  if (!(Number(record.expiresAt) > now)) return { record: null, error: 'PREVIEW_EXPIRED' }
  return { record, error: null }
}

/**
 * Atomically consume a preview (rename to `.consumed.json`). Returns true only
 * for the single caller that wins the rename; a second call returns false.
 */
export function consumeImportPreview(root, previewId) {
  if (!root || !isValidPreviewId(previewId)) return false
  const from = previewPath(root, previewId)
  if (!existsSync(from)) return false
  try {
    renameSync(from, consumedPath(root, previewId))
    return true
  } catch { return false }
}

export function publicPreviewView(record) {
  return {
    add: record.counts ? sumBucket(record.counts, 'add') : 0,
    update: record.counts ? sumBucket(record.counts, 'update') : 0,
    skip_tombstoned: record.counts ? sumBucket(record.counts, 'skip_tombstoned') : 0,
    skip_purged: record.counts ? sumBucket(record.counts, 'skip_purged') : 0,
    conflicts: record.counts ? sumBucket(record.counts, 'conflicts') : 0,
    guards: Number(record.guards) || 0,
    schemaFrom: record.schemaFrom,
    schemaTo: record.schemaTo,
    fileSha256: record.fileSha256,
    summary: record.summary,
    previewId: record.previewId,
  }
}

function sumBucket(counts, bucket) {
  let total = 0
  for (const key of Object.keys(counts ?? {})) total += Number(counts[key]?.[bucket]) || 0
  return total
}

/**
 * Create + persist one preview (>nothing written to any DB table).
 * Returns the public view, plus internal `record` for callers/tests.
 */
export function createImportPreview({
  root, store, data, subjectId = 'default', sessionRef = null, epoch = null,
  fileSha256 = null, schemaFrom = 1, targetSchema = 1, tombstones = [], purgeBefore = null,
  guards = null, now = Date.now(), ttlMs = IMPORT_PREVIEW_TTL_MS,
} = {}) {
  if (!root) throw new Error('import preview requires a file-backed store root')
  const plan = buildImportPlan({ store, data, subjectId, tombstones, purgeBefore, schemaFrom, schemaTo: targetSchema })
  const sha = isValidSha256(fileSha256) ? fileSha256.toLowerCase() : hashImportData(data)
  const guardsNow = guards ?? activeGuardSnapshot(store, subjectId)
  const previewId = `pv:${randomUUID()}`
  const record = {
    version: IMPORT_PREVIEW_VERSION,
    previewId,
    subjectId,
    sessionRef: sessionRef ?? null,
    epoch: Number.isSafeInteger(Number(epoch)) ? Number(epoch) : null,
    scope: plan.scope,
    planDigest: plan.planDigest,
    fileSha256: sha,
    schemaFrom,
    schemaTo: targetSchema,
    counts: plan.counts,
    totals: plan.totals,
    guards: plan.guards,
    conflicts: plan.conflictDetails,
    summary: { ...plan.summary, fileSha256: sha },
    guardDigest: guardDigest(guardsNow),
    stateDigest: importStateDigest({ tombstones: Array.from(collectTombstoneTargets(tombstones)), purgeBefore, guards: guardsNow }),
    purgeBefore: purgeBefore === null || purgeBefore === undefined ? null : Number(purgeBefore),
    createdAt: now,
    expiresAt: now + Math.max(1000, Number(ttlMs) || IMPORT_PREVIEW_TTL_MS),
    consumedAt: null,
  }
  writePreviewRecord(previewPath(root, previewId), record)
  return { public: publicPreviewView(record), record, plan }
}

/**
 * Recompute the plan against the live store and check every binding component.
 * Returns `{ stale: false, ... }` or `{ stale: true, reasons: [...] }`.
 */
export function verifyPreviewFreshness({
  record, store, data, subjectId, sessionRef, epoch, fileSha256,
  tombstones = [], purgeBefore = null, schemaFrom, targetSchema, now = Date.now(),
  guards = null,
} = {}) {
  const reasons = []
  if (!record) return { stale: true, reasons: ['PREVIEW_NOT_FOUND'] }
  if (record.consumedAt) reasons.push('PREVIEW_CONSUMED')
  if (!(Number(record.expiresAt) > now)) reasons.push('PREVIEW_EXPIRED')
  const sha = isValidSha256(fileSha256) ? fileSha256.toLowerCase() : hashImportData(data)
  if (sha !== record.fileSha256) reasons.push('FILE_SHA256_MISMATCH')
  if (record.subjectId !== subjectId) reasons.push('SUBJECT_CHANGED')
  if ((record.sessionRef ?? null) !== (sessionRef ?? null)) reasons.push('SESSION_CHANGED')
  if (Number(record.epoch) !== Number(epoch)) reasons.push('EPOCH_CHANGED')
  if (Number(record.schemaFrom) !== Number(schemaFrom) || Number(record.schemaTo) !== Number(targetSchema)) {
    reasons.push('SCHEMA_CHANGED')
  }
  const lifecycle = (() => { try { return store.getLifecycle(subjectId) } catch { return null } })()
  if (lifecycle && Number(record.epoch) !== Number(lifecycle.epoch ?? record.epoch)) reasons.push('LIFECYCLE_EPOCH_CHANGED')
  const guardsNow = guards ?? activeGuardSnapshot(store, subjectId)
  if (guardDigest(guardsNow) !== record.guardDigest) reasons.push('GUARDS_CHANGED')
  if (importStateDigest({ tombstones: Array.from(collectTombstoneTargets(tombstones)), purgeBefore, guards: guardsNow }) !== record.stateDigest) {
    reasons.push('TOMBSTONE_OR_PURGE_CHANGED')
  }
  const plan = buildImportPlan({ store, data, subjectId, tombstones, purgeBefore, schemaFrom, schemaTo: targetSchema })
  if (plan.planDigest !== record.planDigest) reasons.push('PLAN_CHANGED')
  return { stale: reasons.length > 0, reasons, plan, sha }
}
