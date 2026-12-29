/**
 * graph.mjs — v1.0 batch 4 (FR-48; C-24).
 *
 * Confirmed-only knowledge graph over the six v6 tables:
 *   entities / entity_aliases / relations / relation_evidence /
 *   graph_extraction_candidates / graph_extraction_runs.
 *
 * Rules (设计 v1.0 §4.2):
 *   - ONLY `status='confirmed'` entities and relations are shown, queried by
 *     the `entity` context dimension and exported as graph. `proposed` rows
 *     exist only for the owner's pending list; LLM extraction writes
 *     candidates, never entities/relations.
 *   - Entity lookup goes through the `entity_aliases` index joined to
 *     confirmed entities — no full-table filter+slice. A token whose alias
 *     resolves to more than one confirmed entity is ambiguous and is NOT
 *     scored.
 *   - Confirm/reject are owner actions (audit written); there is no automatic
 *     confirmation. A relation is confirmed only with >= 1 ACTIVE evidence row
 *     plus its C-10 envelope (origin_type/trust_level carried by the row).
 *   - Merging is owner-confirmed only: `status='merged'`, `merged_into`,
 *     aliases migrate, old evidence is preserved, audit is written.
 *   - Deletion propagation: deleting an episode/document invalidates its
 *     evidence -> affected edges -> `invalidated` (they never come back;
 *     re-confirming needs new evidence); deleting an entity (C-08 + tombstone)
 *     removes its edges/evidence/aliases/candidates.
 *   - The >= 2 independent evidence rule for relationship *conclusions* lives
 *     in relationship-service.mjs and is unchanged here.
 */
import { randomUUID } from 'node:crypto'
import { assertDeleteAuthorization } from './delete-inventory.mjs'
import { Ledger } from './ledger.mjs'
import { ORIGIN_TYPES } from './trust-gate.mjs'

export const GRAPH_LIMITS = Object.freeze({
  maxAliasesPerEntity: 8,
  maxEvidencePerRelation: 200,
  maxPendingCandidates: 200,
  candidateRejectedTtlDays: 30,
  runsTtlDays: 90,
})

// v2.48.0：实体类型细分——人物 / 物品 / 地点 / 事件 / 项目 / 话题 / 组织（卡片化展示）。
export const ENTITY_TYPES = Object.freeze(['person', 'thing', 'place', 'event', 'project', 'topic', 'org'])
export const ENTITY_STATUSES = Object.freeze(['proposed', 'confirmed', 'merged', 'archived'])
export const RELATION_STATUSES = Object.freeze(['proposed', 'confirmed', 'rejected', 'invalidated'])
export const CANDIDATE_KINDS = Object.freeze(['entity', 'relation', 'merge'])
export const CANDIDATE_STATUSES = Object.freeze(['proposed', 'accepted', 'rejected'])

/** C-10 ceiling: only these origins can be confirmed into the canonical graph. */
const CONFIRMABLE_ORIGINS = new Set(['user_direct', 'system', 'agent_derived', 'model_inference'])
const EVIDENCE_KINDS = new Set(['episode', 'document', 'document_version'])
const MAX_NAME_CHARS = 120
const MAX_KIND_CHARS = 64

export class GraphError extends Error {
  constructor(code, message = '', details = {}) {
    super(message || code)
    this.name = 'GraphError'
    this.code = code
    this.details = details
  }
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function dbOf(store) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') throw new TypeError('graph requires a LifeStore with .db')
  return db
}

function normalizeSubject(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'default'
}

function nowOf(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : Date.now()
}

function parseJson(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}

function normalizeName(value) {
  if (typeof value !== 'string') return ''
  const name = value.replace(/\s+/g, ' ').trim()
  if (name.length === 0 || name.length > MAX_NAME_CHARS) return ''
  return name
}

function normalizeAliasToken(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().toLowerCase()
}

function normalizeKind(value) {
  if (typeof value !== 'string') return ''
  const kind = value.replace(/\s+/g, ' ').trim()
  if (kind.length === 0 || kind.length > MAX_KIND_CHARS) return ''
  return kind
}

function entityRow(db, subjectId, id) {
  return db.prepare('SELECT * FROM entities WHERE id = ? AND subject_id = ?').get(id, subjectId) ?? null
}

function relationRow(db, subjectId, id) {
  return db.prepare('SELECT * FROM relations WHERE id = ? AND subject_id = ?').get(id, subjectId) ?? null
}

function candidateRow(db, subjectId, id) {
  return db.prepare('SELECT * FROM graph_extraction_candidates WHERE id = ? AND subject_id = ?').get(id, subjectId) ?? null
}

function aliasesOf(db, subjectId, entityId) {
  return db.prepare('SELECT alias FROM entity_aliases WHERE subject_id = ? AND entity_id = ? ORDER BY alias')
    .all(subjectId, entityId).map((row) => row.alias)
}

function addAliasRows(db, subjectId, entityId, names, now, limit = GRAPH_LIMITS.maxAliasesPerEntity) {
  const existing = new Set(aliasesOf(db, subjectId, entityId))
  let added = 0
  for (const raw of names ?? []) {
    const alias = normalizeAliasToken(raw)
    if (!alias || alias.length > MAX_NAME_CHARS) continue
    if (existing.has(alias)) continue
    if (existing.size >= limit) break
    const result = db.prepare('INSERT OR IGNORE INTO entity_aliases(subject_id, alias, entity_id, created_at) VALUES (?, ?, ?, ?)')
      .run(subjectId, alias, entityId, now)
    if (result.changes === 1) { existing.add(alias); added += 1 }
  }
  return added
}

function publicEntity(db, subjectId, id) {
  const row = entityRow(db, subjectId, id)
  if (!row) return null
  return {
    id: row.id,
    type: row.type,
    canonicalName: row.canonical_name,
    status: row.status,
    mergedInto: row.merged_into ?? null,
    aliases: aliasesOf(db, subjectId, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function publicRelation(db, subjectId, id) {
  const row = relationRow(db, subjectId, id)
  if (!row) return null
  const evidence = db.prepare("SELECT * FROM relation_evidence WHERE relation_id = ? AND state = 'active' ORDER BY observed_at, id").all(id)
  return {
    id: row.id,
    fromEntityId: row.from_entity_id,
    toEntityId: row.to_entity_id,
    kind: row.kind,
    status: row.status,
    confidence: row.confidence,
    originType: row.origin_type,
    evidenceRefs: parseJson(row.evidence_refs_json, []),
    evidence: evidence.map((item) => ({
      id: item.id, evidenceKind: item.evidence_kind, evidenceRef: item.evidence_ref,
      sourceKey: item.source_key, excerptHash: item.excerpt_hash, observedAt: item.observed_at,
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    invalidatedAt: row.invalidated_at ?? null,
    invalidatedReason: row.invalidated_reason ?? null,
  }
}

function publicCandidate(row) {
  if (!row) return null
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    payload: parseJson(row.payload_json, {}),
    evidenceRefs: parseJson(row.evidence_refs_json, []),
    status: row.status,
    model: row.model ?? null,
    promptHash: row.prompt_hash ?? null,
    originType: row.origin_type,
    trustLevel: row.trust_level,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? null,
    decidedBy: row.decided_by ?? null,
    reason: row.reason ?? null,
  }
}

function requireOwner(actor) {
  if (actor !== 'owner') throw new GraphError('GRAPH_OWNER_REQUIRED', 'only the owner can confirm, reject or merge graph rows')
}

/* -------------------------------------------------------------------------- */
/* Evidence                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Normalize one evidence entry to `{evidence_kind, evidence_ref, source_key,
 * excerpt_hash}`. Accepts the object shape from candidates or a plain ref.
 * Returns null when unusable.
 */
export function normalizeEvidenceRef(value) {
  if (typeof value === 'string') {
    const ref = value.trim()
    if (!ref || ref.length > 300) return null
    if (ref.startsWith('episode:')) {
      return { evidence_kind: 'episode', evidence_ref: ref, source_key: ref.split('#')[0], excerpt_hash: null }
    }
    if (ref.startsWith('document:')) {
      return { evidence_kind: 'document_version', evidence_ref: ref, source_key: ref.split('#')[0].split('@')[0], excerpt_hash: null }
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  const kind = String(value.evidence_kind ?? value.evidenceKind ?? '').trim()
  const ref = String(value.evidence_ref ?? value.evidenceRef ?? '').trim()
  if (!EVIDENCE_KINDS.has(kind) || !ref || ref.length > 300) return null
  const sourceKey = String(value.source_key ?? value.sourceKey ?? ref.split('#')[0]).trim()
  const excerptRaw = value.excerpt_hash ?? value.excerptHash ?? null
  return {
    evidence_kind: kind,
    evidence_ref: ref,
    source_key: sourceKey.slice(0, 200),
    excerpt_hash: typeof excerptRaw === 'string' ? excerptRaw.slice(0, 128) : null,
  }
}

function evidenceBareId(evidence) {
  let raw = evidence.evidence_ref
  if (raw.startsWith('episode:')) raw = raw.slice('episode:'.length)
  else if (raw.startsWith('document:')) raw = raw.slice('document:'.length)
  return raw.split('#')[0].split('@')[0]
}

/** Is the referenced episode/document version still present and active? */
export function evidenceIsActive(store, subjectId, value) {
  const db = dbOf(store)
  const evidence = normalizeEvidenceRef(value)
  if (!evidence) return false
  const subject = normalizeSubject(subjectId)
  const bare = evidenceBareId(evidence)
  if (!bare) return false
  if (evidence.evidence_kind === 'episode') {
    const row = db.prepare('SELECT deleted FROM episodes WHERE id = ? AND subject_id = ?').get(bare, subject)
    return Boolean(row) && Number(row.deleted) !== 1
  }
  if (evidence.evidence_kind === 'document' || evidence.evidence_kind === 'document_version') {
    const doc = db.prepare('SELECT id FROM documents WHERE id = ? AND subject_id = ?').get(bare, subject)
    if (!doc) return false
    const match = /@v?(\d+)$/.exec(evidence.evidence_ref)
    if (evidence.evidence_kind === 'document_version' && match) {
      return Boolean(db.prepare('SELECT 1 AS found FROM document_versions WHERE document_id = ? AND version = ?')
        .get(bare, Number(match[1])))
    }
    return true
  }
  return false
}

/** Split normalized evidence into still-active rows vs. gone sources. */
export function partitionActiveEvidence(store, subjectId, refs = []) {
  const active = []
  const inactive = []
  for (const raw of Array.isArray(refs) ? refs : []) {
    const evidence = normalizeEvidenceRef(raw)
    if (!evidence) continue
    if (evidenceIsActive(store, subjectId, evidence)) active.push(evidence)
    else inactive.push(evidence)
  }
  return { active, inactive }
}

/* -------------------------------------------------------------------------- */
/* Entity lookup — ONLY the alias index + confirmed entities                  */
/* -------------------------------------------------------------------------- */

/**
 * `lookupEntityAliases(subjectId, tokens, {limit, store|db})`
 *
 * Uses `entity_aliases` via the `(subject_id, alias)` index joined to
 * `entities`, keeping only `status='confirmed'`. Ambiguous tokens (same alias
 * -> more than one confirmed entity) are reported under `ambiguous` and are
 * never scored. `limit` is capped at `GRAPH_LIMITS.maxAliasesPerEntity`.
 */
export function lookupEntityAliases(subjectId, tokens, { limit = GRAPH_LIMITS.maxAliasesPerEntity, store = null, db = null } = {}) {
  const database = db ?? store?.db
  if (!database || typeof database.prepare !== 'function') {
    throw new GraphError('GRAPH_INVALID', 'lookupEntityAliases requires { store } or { db }')
  }
  const subject = normalizeSubject(subjectId)
  const cap = Number.isInteger(limit) && limit > 0
    ? Math.min(limit, GRAPH_LIMITS.maxAliasesPerEntity)
    : GRAPH_LIMITS.maxAliasesPerEntity
  const list = [...new Set((Array.isArray(tokens) ? tokens : [tokens])
    .map(normalizeAliasToken).filter(Boolean))].slice(0, 64)
  if (list.length === 0) return { matches: [], ambiguous: [], limit: cap }
  const placeholders = list.map(() => '?').join(', ')
  // Bounded, index-driven query — never a full-table filter+slice.
  const rows = database.prepare(
    `SELECT ea.alias AS alias, e.id AS entity_id, e.canonical_name AS canonical_name, e.type AS type
       FROM entity_aliases ea
       JOIN entities e ON e.id = ea.entity_id
      WHERE ea.subject_id = ? AND ea.alias IN (${placeholders})
        AND e.subject_id = ? AND e.status = 'confirmed'
      ORDER BY ea.alias, e.canonical_name, e.id`,
  ).all(subject, ...list, subject)
  const byAlias = new Map()
  for (const row of rows) {
    if (!byAlias.has(row.alias)) byAlias.set(row.alias, [])
    const bucket = byAlias.get(row.alias)
    if (!bucket.some((item) => item.entity_id === row.entity_id)) bucket.push(row)
  }
  const matches = []
  const ambiguous = []
  for (const alias of list) {
    const bucket = byAlias.get(alias) ?? []
    if (bucket.length === 1) {
      matches.push({
        alias: bucket[0].alias, entityId: bucket[0].entity_id,
        canonicalName: bucket[0].canonical_name, type: bucket[0].type,
      })
    } else if (bucket.length > 1) {
      ambiguous.push({ alias, entityIds: bucket.map((item) => item.entity_id) })
    }
  }
  return { matches: matches.slice(0, cap), ambiguous, limit: cap }
}

/* -------------------------------------------------------------------------- */
/* Entities                                                                   */
/* -------------------------------------------------------------------------- */

export function createEntity(store, {
  subjectId = 'default', type = 'topic', canonicalName, aliases = [], status = 'proposed',
  actor = 'owner', now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  const name = normalizeName(canonicalName)
  if (!name) throw new GraphError('GRAPH_ENTITY_INVALID', 'canonicalName is required')
  if (!ENTITY_TYPES.includes(type)) throw new GraphError('GRAPH_ENTITY_INVALID', 'invalid entity type', { type })
  if (!['proposed', 'confirmed'].includes(status)) throw new GraphError('GRAPH_ENTITY_INVALID', 'invalid entity status', { status })
  if (status === 'confirmed') requireOwner(actor)
  return store.transaction(() => {
    const id = `entity:${randomUUID()}`
    db.prepare(`INSERT INTO entities(id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`).run(id, subject, type, name, status, ts, ts)
    const added = addAliasRows(db, subject, id, [name, ...(Array.isArray(aliases) ? aliases : [])], ts)
    store.recordAudit(subject, status === 'confirmed' ? 'entity_confirmed' : 'entity_created', {
      entityId: id, type, status, aliases: added, actor, at: ts,
    })
    return { ok: true, entity: publicEntity(db, subject, id) }
  })
}

export function confirmEntity(store, { subjectId = 'default', entityId, actor = 'owner', now = Date.now() } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  requireOwner(actor)
  const row = entityRow(db, subject, entityId)
  if (!row) throw new GraphError('GRAPH_ENTITY_NOT_FOUND', 'entity not found')
  if (row.status === 'confirmed') return { ok: true, entity: publicEntity(db, subject, entityId), already: true }
  if (row.status !== 'proposed') throw new GraphError('GRAPH_ENTITY_STATE', `cannot confirm entity in status ${row.status}`)
  return store.transaction(() => {
    addAliasRows(db, subject, row.id, [row.canonical_name], ts)
    db.prepare("UPDATE entities SET status = 'confirmed', updated_at = ? WHERE id = ? AND subject_id = ?").run(ts, row.id, subject)
    store.recordAudit(subject, 'entity_confirmed', { entityId: row.id, actor, at: ts })
    return { ok: true, entity: publicEntity(db, subject, row.id) }
  })
}

/**
 * Owner-confirmed merge: source -> `merged`, `merged_into` target, aliases
 * migrate to the target (cap 8), old evidence is left untouched, audit row.
 */
export function mergeEntities(store, {
  subjectId = 'default', sourceEntityId, targetEntityId, actor = 'owner', now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  requireOwner(actor)
  if (!sourceEntityId || !targetEntityId || sourceEntityId === targetEntityId) {
    throw new GraphError('GRAPH_MERGE_INVALID', 'merge needs two different entities')
  }
  const source = entityRow(db, subject, sourceEntityId)
  const target = entityRow(db, subject, targetEntityId)
  if (!source) throw new GraphError('GRAPH_ENTITY_NOT_FOUND', 'source entity not found')
  if (!target) throw new GraphError('GRAPH_ENTITY_NOT_FOUND', 'target entity not found')
  if (target.status !== 'confirmed') throw new GraphError('GRAPH_MERGE_INVALID', 'merge target must be a confirmed entity')
  if (source.status === 'merged') {
    if (source.merged_into === target.id) return { ok: true, already: true, sourceEntityId, targetEntityId }
    throw new GraphError('GRAPH_MERGE_INVALID', 'source entity is already merged elsewhere')
  }
  if (source.status === 'archived') throw new GraphError('GRAPH_MERGE_INVALID', 'cannot merge an archived entity')
  return store.transaction(() => {
    const names = [...new Set([source.canonical_name, ...aliasesOf(db, subject, source.id)])]
    const moved = addAliasRows(db, subject, target.id, names, ts)
    const removed = db.prepare('DELETE FROM entity_aliases WHERE subject_id = ? AND entity_id = ?').run(subject, source.id).changes
    db.prepare("UPDATE entities SET status = 'merged', merged_into = ?, updated_at = ? WHERE id = ? AND subject_id = ?")
      .run(target.id, ts, source.id, subject)
    // Relations keep their original entity ids and evidence (history is
    // preserved); only the alias index now points at the target.
    store.recordAudit(subject, 'entity_merged', {
      sourceEntityId: source.id, targetEntityId: target.id, aliasesMoved: moved, aliasesRemoved: removed,
      actor, at: ts,
    })
    return {
      ok: true, sourceEntityId: source.id, targetEntityId: target.id, aliasesMoved: moved,
      source: publicEntity(db, subject, source.id), target: publicEntity(db, subject, target.id),
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Relations and evidence                                                     */
/* -------------------------------------------------------------------------- */

function activeEvidenceRows(db, relationId) {
  return db.prepare("SELECT * FROM relation_evidence WHERE relation_id = ? AND state = 'active' ORDER BY observed_at, id").all(relationId)
}

function syncEvidenceRefs(db, relationId, now) {
  const refs = [...new Set(activeEvidenceRows(db, relationId).map((row) => row.evidence_ref))]
  db.prepare('UPDATE relations SET evidence_refs_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(refs), now, relationId)
  return refs
}

function insertEvidence(store, subject, relationId, raw, ts, { requireActive = true } = {}) {
  const db = dbOf(store)
  const evidence = normalizeEvidenceRef(raw)
  if (!evidence) return { inserted: false, reason: 'evidence_invalid' }
  const activeNow = evidenceIsActive(store, subject, evidence)
  if (requireActive && !activeNow) return { inserted: false, reason: 'evidence_inactive' }
  if (activeNow && activeEvidenceRows(db, relationId).length >= GRAPH_LIMITS.maxEvidencePerRelation) {
    return { inserted: false, reason: 'evidence_limit' }
  }
  const result = db.prepare(`INSERT OR IGNORE INTO relation_evidence
    (id, subject_id, relation_id, evidence_kind, evidence_ref, source_key, excerpt_hash, observed_at, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    `relev:${randomUUID()}`, subject, relationId, evidence.evidence_kind, evidence.evidence_ref,
    evidence.source_key, evidence.excerpt_hash, ts, activeNow ? 'active' : 'invalidated', ts)
  return { inserted: result.changes === 1, reason: result.changes === 1 ? null : 'duplicate' }
}

export function createRelation(store, {
  subjectId = 'default', fromEntityId, toEntityId, kind, status = 'proposed', confidence = 0,
  originType = 'user_direct', evidence = [], actor = 'owner', now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  const relationKind = normalizeKind(kind)
  if (!relationKind) throw new GraphError('GRAPH_RELATION_INVALID', 'kind is required')
  if (!RELATION_STATUSES.includes(status) || status === 'invalidated') {
    throw new GraphError('GRAPH_RELATION_INVALID', 'invalid relation status')
  }
  if (!ORIGIN_TYPES.includes(originType)) throw new GraphError('GRAPH_ENVELOPE_INVALID', 'unknown origin_type')
  if (status === 'confirmed') {
    requireOwner(actor)
    if (!CONFIRMABLE_ORIGINS.has(originType)) {
      throw new GraphError('GRAPH_ENVELOPE_REJECTED', 'untrusted origin cannot enter the confirmed graph')
    }
  }
  const from = entityRow(db, subject, fromEntityId)
  const to = entityRow(db, subject, toEntityId)
  if (!from || !to) throw new GraphError('GRAPH_ENTITY_NOT_FOUND', 'relation endpoints must exist')
  if (from.status !== 'confirmed' || to.status !== 'confirmed') {
    throw new GraphError('GRAPH_ENTITY_UNRESOLVED', 'relation endpoints must be confirmed entities')
  }
  return store.transaction(() => {
    const id = `relation:${randomUUID()}`
    const refs = (Array.isArray(evidence) ? evidence : [evidence]).filter(Boolean)
      .map((item) => normalizeEvidenceRef(item)?.evidence_ref).filter(Boolean)
    db.prepare(`INSERT INTO relations
      (id, subject_id, from_entity_id, to_entity_id, kind, status, evidence_refs_json, confidence,
       origin_type, created_at, updated_at, invalidated_at, invalidated_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`).run(
      id, subject, from.id, to.id, relationKind, status, JSON.stringify(refs), Number(confidence) || 0,
      originType, ts, ts)
    for (const item of Array.isArray(evidence) ? evidence : []) {
      insertEvidence(store, subject, id, item, ts)
    }
    syncEvidenceRefs(db, id, ts)
    const evidenceCount = activeEvidenceRows(db, id).length
    if (status === 'confirmed' && evidenceCount < 1) {
      throw new GraphError('GRAPH_EVIDENCE_REQUIRED', 'a confirmed relation needs at least one active evidence')
    }
    store.recordAudit(subject, status === 'confirmed' ? 'relation_confirmed' : 'relation_created', {
      relationId: id, fromEntityId: from.id, toEntityId: to.id, kind: relationKind, status,
      evidenceCount, originType, actor, at: ts,
    })
    return { ok: true, relation: publicRelation(db, subject, id) }
  })
}

export function addRelationEvidence(store, {
  subjectId = 'default', relationId, evidence, now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  const relation = relationRow(db, subject, relationId)
  if (!relation) throw new GraphError('GRAPH_RELATION_NOT_FOUND', 'relation not found')
  if (relation.status === 'rejected' || relation.status === 'invalidated') {
    return { ok: false, inserted: false, reason: 'relation_not_active', status: relation.status }
  }
  return store.transaction(() => {
    const result = insertEvidence(store, subject, relation.id, evidence, ts)
    if (result.inserted) {
      syncEvidenceRefs(db, relation.id, ts)
      store.recordAudit(subject, 'relation_evidence_added', {
        relationId: relation.id, evidenceKind: normalizeEvidenceRef(evidence)?.evidence_kind ?? null, at: ts,
      })
    }
    return { ok: result.inserted, ...result, relation: publicRelation(db, subject, relation.id) }
  })
}

export function confirmRelation(store, {
  subjectId = 'default', relationId, actor = 'owner', now = Date.now(), envelope = null,
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  requireOwner(actor)
  const relation = relationRow(db, subject, relationId)
  if (!relation) throw new GraphError('GRAPH_RELATION_NOT_FOUND', 'relation not found')
  if (relation.status === 'confirmed') {
    const activeNow = syncEvidenceRefs(db, relation.id, ts).length
    if (activeNow < 1) throw new GraphError('GRAPH_EVIDENCE_REQUIRED', 'a confirmed relation needs at least one active evidence')
    return { ok: true, relation: publicRelation(db, subject, relation.id), already: true }
  }
  if (relation.status === 'rejected') throw new GraphError('GRAPH_RELATION_STATE', 'a rejected relation cannot be confirmed')
  if (!ORIGIN_TYPES.includes(relation.origin_type) || !CONFIRMABLE_ORIGINS.has(relation.origin_type)) {
    throw new GraphError('GRAPH_ENVELOPE_REJECTED', 'untrusted origin cannot enter the confirmed graph')
  }
  if (envelope !== null && envelope !== undefined) {
    const origin = typeof envelope === 'object' ? envelope.origin_type ?? envelope.originType : null
    const trust = typeof envelope === 'object' ? envelope.trust_level ?? envelope.trustLevel : null
    if (origin !== null && !CONFIRMABLE_ORIGINS.has(origin)) {
      throw new GraphError('GRAPH_ENVELOPE_REJECTED', 'envelope origin cannot be confirmed')
    }
    if (trust !== null && !['derived', 'trusted_user'].includes(trust)) {
      throw new GraphError('GRAPH_ENVELOPE_REJECTED', 'envelope trust cannot be confirmed')
    }
  }
  return store.transaction(() => {
    // Re-verify every active row: a deleted source can no longer back a
    // confirmation. Stale rows are flipped to invalidated (kept for history).
    const rows = activeEvidenceRows(db, relation.id)
    let kept = 0
    for (const row of rows) {
      if (evidenceIsActive(store, subject, row)) kept += 1
      else db.prepare("UPDATE relation_evidence SET state = 'invalidated' WHERE id = ?").run(row.id)
    }
    if (kept < 1) {
      throw new GraphError('GRAPH_EVIDENCE_REQUIRED', 'a confirmed relation needs at least one active evidence')
    }
    db.prepare("UPDATE relations SET status = 'confirmed', invalidated_at = NULL, invalidated_reason = NULL, updated_at = ? WHERE id = ?")
      .run(ts, relation.id)
    const refs = syncEvidenceRefs(db, relation.id, ts)
    store.recordAudit(subject, 'relation_confirmed', {
      relationId: relation.id, fromEntityId: relation.from_entity_id, toEntityId: relation.to_entity_id,
      kind: relation.kind, evidenceCount: refs.length, originType: relation.origin_type, actor, at: ts,
    })
    return { ok: true, relation: publicRelation(db, subject, relation.id) }
  })
}

export function rejectRelation(store, { subjectId = 'default', relationId, actor = 'owner', reason = null, now = Date.now() } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  requireOwner(actor)
  const relation = relationRow(db, subject, relationId)
  if (!relation) throw new GraphError('GRAPH_RELATION_NOT_FOUND', 'relation not found')
  if (relation.status === 'confirmed') throw new GraphError('GRAPH_RELATION_STATE', 'a confirmed relation is not rejected')
  return store.transaction(() => {
    db.prepare("UPDATE relations SET status = 'rejected', updated_at = ?, invalidated_reason = ? WHERE id = ?")
      .run(ts, typeof reason === 'string' ? reason.slice(0, 200) : null, relation.id)
    store.recordAudit(subject, 'relation_rejected', { relationId: relation.id, actor, reason: reason ?? null, at: ts })
    return { ok: true, relation: publicRelation(db, subject, relation.id) }
  })
}

/* -------------------------------------------------------------------------- */
/* Deletion propagation                                                       */
/* -------------------------------------------------------------------------- */

function evidenceEntryMatchesSource(entry, kind, sourceId) {
  const evidence = normalizeEvidenceRef(entry)
  if (!evidence) return false
  const ref = evidence.evidence_ref
  const sourceKey = evidence.source_key ?? ''
  if (kind === 'episode') {
    const bare = evidenceBareId(evidence)
    return bare === sourceId
      || ref === `episode:${sourceId}` || ref.startsWith(`episode:${sourceId}#`)
      || sourceKey === sourceId || sourceKey === `episode:${sourceId}`
  }
  if (kind === 'document') {
    const bare = evidenceBareId(evidence)
    return bare === sourceId
      || ref === `document:${sourceId}` || ref.startsWith(`document:${sourceId}#`)
      || ref.startsWith(`document:${sourceId}@`)
      || sourceKey === `document:${sourceId}` || sourceKey === `document:${sourceId}@v`
      || sourceKey.startsWith(`document:${sourceId}@`)
  }
  return false
}

/**
 * Episode or document was deleted: evidence becomes invalid, confirmed edges
 * without any active evidence turn `invalidated` (never revived), and pending
 * candidates that cite the source are rejected(`evidence_deleted`).
 */
export function invalidateRelationsForSource(store, { subjectId = 'default', kind, sourceId, now = Date.now() } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  if (!['episode', 'document'].includes(kind)) throw new GraphError('GRAPH_INVALID', 'kind must be episode or document')
  if (typeof sourceId !== 'string' || !sourceId) throw new GraphError('GRAPH_INVALID', 'sourceId is required')
  return store.transaction(() => {
    const counts = { evidence: 0, relations: 0, candidates: 0, evidenceRows: 0 }
    const affected = new Set()
    const evidenceRows = db.prepare('SELECT * FROM relation_evidence WHERE subject_id = ?').all(subject)
    for (const row of evidenceRows) {
      if (row.state !== 'active') continue
      if (!evidenceEntryMatchesSource(row, kind, sourceId)) continue
      db.prepare("UPDATE relation_evidence SET state = 'invalidated' WHERE id = ?").run(row.id)
      affected.add(row.relation_id)
      counts.evidence += 1
    }
    for (const relationId of affected) {
      const relation = db.prepare('SELECT * FROM relations WHERE id = ? AND subject_id = ?').get(relationId, subject)
      if (!relation) continue
      const refs = syncEvidenceRefs(db, relationId, ts)
      if (refs.length === 0 && relation.status === 'confirmed') {
        db.prepare("UPDATE relations SET status = 'invalidated', invalidated_at = ?, invalidated_reason = 'evidence_deleted', updated_at = ? WHERE id = ?")
          .run(ts, ts, relationId)
        counts.relations += 1
        store.recordAudit(subject, 'relation_invalidated', {
          relationId, fromEntityId: relation.from_entity_id, toEntityId: relation.to_entity_id,
          kind: relation.kind, reason: 'evidence_deleted', sourceKind: kind, at: ts,
        })
      }
    }
    // Pending candidates that cite the deleted source are rejected.
    const candidates = db.prepare("SELECT * FROM graph_extraction_candidates WHERE subject_id = ? AND status = 'proposed'").all(subject)
    for (const candidate of candidates) {
      const refs = parseJson(candidate.evidence_refs_json, [])
      if (!Array.isArray(refs) || !refs.some((entry) => evidenceEntryMatchesSource(entry, kind, sourceId))) continue
      const remaining = refs.filter((entry) => !evidenceEntryMatchesSource(entry, kind, sourceId))
      db.prepare("UPDATE graph_extraction_candidates SET status = 'rejected', decided_at = ?, decided_by = 'system', reason = 'evidence_deleted', evidence_refs_json = ? WHERE id = ?")
        .run(ts, JSON.stringify(remaining), candidate.id)
      counts.candidates += 1
    }
    if (counts.candidates > 0) {
      store.recordAudit(subject, 'graph_candidates_rejected', {
        reason: 'evidence_deleted', sourceKind: kind, count: counts.candidates, at: ts,
      })
    }
    return { ok: true, ...counts }
  })
}

/* -------------------------------------------------------------------------- */
/* C-08 entity deletion (tombstone first; edges/evidence/aliases/candidates)  */
/* -------------------------------------------------------------------------- */

function authBinding({ store, subjectId, authorization, now }) {
  const options = authorization && typeof authorization === 'object' && !Array.isArray(authorization)
    ? authorization
    : {}
  const dbPath = typeof options.dbPath === 'string' && options.dbPath.length > 0
    ? options.dbPath
    : (typeof store?.path === 'string' && store.path.length > 0 ? store.path : undefined)
  return assertDeleteAuthorization({ ...options, subjectId, dbPath, now: () => now })
}

function openLedger(ledger) {
  if (ledger && typeof ledger.append === 'function') return { instance: ledger, owned: false }
  if (ledger && typeof ledger.ledgerPath === 'string' && ledger.ledgerPath.length > 0) {
    return { instance: new Ledger(ledger.ledgerPath, ledger.hwmPath ?? `${ledger.ledgerPath}.hwm`), owned: true }
  }
  throw Object.assign(new Error('graph delete requires a deletion ledger (tombstone first)'), {
    code: 'GRAPH_DELETE_LEDGER_REQUIRED',
  })
}

function appendTombstone(ledger, event) {
  const opened = openLedger(ledger)
  try {
    return { seq: opened.instance.append(JSON.stringify(event)), ledger: opened.instance, owned: opened.owned }
  } catch (error) {
    if (opened.owned) { try { opened.instance.close() } catch {} }
    throw error
  }
}

function commitTransaction({ store, lease, key, fn }) {
  if (lease && typeof lease.commit === 'function') {
    const receipt = lease.commit(key, fn)
    return receipt && typeof receipt === 'object' && Object.hasOwn(receipt, 'result') ? receipt.result : receipt
  }
  return store.transaction(fn)
}

/** Delete one entity with C-08 binding + tombstone; edges/evidence/aliases/candidates go with it. */
export function deleteEntity(store, entityId, {
  subjectId = 'default', actor = 'owner', authorization = null, ledger = null, lease = null, now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  const auth = authBinding({ store, subjectId: subject, authorization, now: ts })
  const row = entityRow(db, subject, entityId)
  if (!row) return { ok: false, reason: 'unknown_entity' }
  const event = {
    kind: 'tombstone',
    scope: 'entity_delete',
    target_ref: `entity:${row.id}`,
    subject_id: subject,
    targets: [...new Set([row.id, `entity:${row.id}`])],
    at: ts,
    authority: 'owner',
    ...(auth.ref ? {
      authorization_ref: auth.ref,
      authorization_session_ref: auth.sessionRef,
      authorization_epoch: auth.epoch,
      authorization_source: auth.source,
    } : {}),
  }
  const tomb = appendTombstone(ledger, event)
  try {
    const counts = commitTransaction({
      store, lease, key: `entity-delete:${row.id}:${ts}`,
      fn: () => {
        const deleted = {}
        const relationIds = db.prepare('SELECT id FROM relations WHERE subject_id = ? AND (from_entity_id = ? OR to_entity_id = ?)')
          .all(subject, row.id, row.id).map((item) => item.id)
        deleted.evidence = 0
        for (const relationId of relationIds) {
          deleted.evidence += db.prepare('DELETE FROM relation_evidence WHERE relation_id = ?').run(relationId).changes
        }
        deleted.relations = db.prepare('DELETE FROM relations WHERE subject_id = ? AND (from_entity_id = ? OR to_entity_id = ?)')
          .run(subject, row.id, row.id).changes
        deleted.aliases = db.prepare('DELETE FROM entity_aliases WHERE subject_id = ? AND entity_id = ?').run(subject, row.id).changes
        const aliases = aliasesOf(db, subject, row.id)
        const tokens = [...new Set([row.id, row.canonical_name, ...aliases])].filter(Boolean)
        let candidatesDeleted = 0
        for (const candidate of db.prepare('SELECT id, payload_json FROM graph_extraction_candidates WHERE subject_id = ?').all(subject)) {
          const payload = String(candidate.payload_json ?? '')
          if (tokens.some((token) => token.length >= 4 && payload.includes(token))) {
            candidatesDeleted += db.prepare('DELETE FROM graph_extraction_candidates WHERE id = ?').run(candidate.id).changes
          }
        }
        deleted.candidates = candidatesDeleted
        deleted.entities = db.prepare('DELETE FROM entities WHERE id = ? AND subject_id = ?').run(row.id, subject).changes
        store.recordAudit(subject, 'entity_deleted', {
          entityId: row.id, canonicalName: row.canonical_name, counts: deleted, actor, at: ts,
        })
        return deleted
      },
    })
    return {
      ok: true, deleted: counts, tombstoneSeq: tomb.seq,
      authorization: { ref: auth.ref ?? null, sessionRef: auth.sessionRef ?? null, epoch: auth.epoch ?? null },
    }
  } finally {
    if (tomb.owned) { try { tomb.ledger.close() } catch {} }
  }
}

/* -------------------------------------------------------------------------- */
/* Candidates: list + owner decisions (never automatic)                       */
/* -------------------------------------------------------------------------- */

export function listCandidates(store, subjectId = 'default', { status = 'proposed', kind = null, limit = 50, offset = 0 } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0
  const where = ['subject_id = ?']
  const args = [subject]
  if (status) { where.push('status = ?'); args.push(status) }
  if (kind) { where.push('kind = ?'); args.push(kind) }
  const rows = db.prepare(`SELECT * FROM graph_extraction_candidates WHERE ${where.join(' AND ')} ORDER BY created_at, id LIMIT ? OFFSET ?`)
    .all(...args, safeLimit, safeOffset)
  return rows.map(publicCandidate)
}

export function pendingCandidateCount(store, subjectId = 'default') {
  try {
    const row = dbOf(store).prepare("SELECT COUNT(*) AS n FROM graph_extraction_candidates WHERE subject_id = ? AND status = 'proposed'")
      .get(normalizeSubject(subjectId))
    return Number(row?.n) || 0
  } catch { return null }
}

function candidateEvidence(candidate) {
  return parseJson(candidate.evidence_refs_json, [])
}

function requireActiveCandidateEvidence(store, subject, candidate) {
  const refs = candidateEvidence(candidate)
  const { active, inactive } = partitionActiveEvidence(store, subject, refs)
  if (active.length < 1) {
    throw new GraphError('GRAPH_EVIDENCE_REQUIRED', 'a candidate needs at least one active evidence before it can be confirmed',
      { candidateId: candidate.id, inactive: inactive.length })
  }
  return { active, inactive, refs }
}

function requireCandidateEnvelope(candidate) {
  if (candidate.origin_type === 'external_untrusted' || candidate.origin_type === 'third_party_sensitive') {
    throw new GraphError('GRAPH_ENVELOPE_REJECTED', 'untrusted candidate cannot be confirmed')
  }
  if (candidate.trust_level === 'untrusted') {
    throw new GraphError('GRAPH_ENVELOPE_REJECTED', 'untrusted candidate cannot be confirmed')
  }
}

function markCandidate(db, subject, candidateId, status, actor, reason, ts) {
  db.prepare('UPDATE graph_extraction_candidates SET status = ?, decided_at = ?, decided_by = ?, reason = ? WHERE id = ? AND subject_id = ?')
    .run(status, ts, actor, reason ?? null, candidateId, subject)
}

/**
 * Owner accepts one candidate. Never called by extraction itself. Creates or
 * links confirmed graph rows only after the >= 1 active evidence + envelope
 * checks pass.
 */
export function acceptCandidate(store, { subjectId = 'default', candidateId, actor = 'owner', now = Date.now() } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  requireOwner(actor)
  const candidate = candidateRow(db, subject, candidateId)
  if (!candidate) throw new GraphError('GRAPH_CANDIDATE_NOT_FOUND', 'candidate not found')
  if (candidate.status !== 'proposed') throw new GraphError('GRAPH_CANDIDATE_STATE', `candidate is already ${candidate.status}`)
  requireCandidateEnvelope(candidate)
  const evidence = requireActiveCandidateEvidence(store, subject, candidate)
  const payload = parseJson(candidate.payload_json, {})

  return store.transaction(() => {
    let entity = null
    let relation = null
    let merge = null
    if (candidate.kind === 'entity') {
      const name = normalizeName(payload.name ?? payload.canonicalName ?? payload.entityName)
      if (!name) throw new GraphError('GRAPH_CANDIDATE_INVALID', 'entity candidate has no name')
      const aliases = Array.isArray(payload.aliases) ? payload.aliases : []
      let linkTo = typeof payload.linkToEntityId === 'string' ? payload.linkToEntityId : null
      if (linkTo) {
        const target = entityRow(db, subject, linkTo)
        if (!target || target.status !== 'confirmed') linkTo = null
      }
      if (!linkTo) {
        const lookup = lookupEntityAliases(subject, [name, ...aliases], { store })
        if (lookup.matches.length > 0) linkTo = lookup.matches[0].entityId
      }
      if (linkTo) {
        addAliasRows(db, subject, linkTo, [name, ...aliases], ts)
        entity = publicEntity(db, subject, linkTo)
        db.prepare('UPDATE entities SET updated_at = ? WHERE id = ? AND subject_id = ?').run(ts, linkTo, subject)
      } else {
        const created = createEntity(store, {
          subjectId: subject, type: ENTITY_TYPES.includes(payload.type) ? payload.type : 'topic',
          canonicalName: name, aliases, status: 'confirmed', actor, now: ts,
        })
        entity = created.entity
      }
    } else if (candidate.kind === 'relation') {
      const kind = normalizeKind(payload.kind)
      if (!kind) throw new GraphError('GRAPH_CANDIDATE_INVALID', 'relation candidate has no kind')
      const resolve = (id, name) => {
        if (typeof id === 'string' && id) {
          const row = entityRow(db, subject, id)
          if (row && row.status === 'confirmed') return row.id
          return null
        }
        const token = normalizeName(name)
        if (!token) return null
        const lookup = lookupEntityAliases(subject, [token], { store })
        return lookup.matches.length === 1 ? lookup.matches[0].entityId : null
      }
      const fromId = resolve(payload.fromEntityId, payload.fromName ?? payload.from)
      const toId = resolve(payload.toEntityId, payload.toName ?? payload.to)
      if (!fromId || !toId) {
        throw new GraphError('GRAPH_ENTITY_UNRESOLVED', 'candidate relation endpoints could not be resolved to confirmed entities',
          { from: payload.fromEntityId ?? payload.fromName ?? null, to: payload.toEntityId ?? payload.toName ?? null })
      }
      if (fromId === toId) throw new GraphError('GRAPH_CANDIDATE_INVALID', 'relation endpoints must differ')
      const confirmed = db.prepare("SELECT * FROM relations WHERE subject_id = ? AND from_entity_id = ? AND to_entity_id = ? AND kind = ? AND status = 'confirmed' ORDER BY created_at LIMIT 1")
        .get(subject, fromId, toId, kind)
      if (confirmed) {
        // Same confirmed edge exists: attach the new evidence, never rewrite it.
        for (const item of evidence.active) insertEvidence(store, subject, confirmed.id, item, ts)
        syncEvidenceRefs(db, confirmed.id, ts)
        relation = publicRelation(db, subject, confirmed.id)
      } else {
        const created = createRelation(store, {
          subjectId: subject, fromEntityId: fromId, toEntityId: toId, kind, status: 'confirmed',
          confidence: Number(payload.confidence) || 0, originType: candidate.origin_type,
          evidence: evidence.active, actor, now: ts,
        })
        relation = created.relation
      }
    } else if (candidate.kind === 'merge') {
      let sourceId = typeof payload.sourceEntityId === 'string' ? payload.sourceEntityId : null
      let targetId = typeof payload.targetEntityId === 'string' ? payload.targetEntityId : null
      if ((!sourceId || !targetId) && Array.isArray(payload.candidateEntityIds) && payload.candidateEntityIds.length === 2) {
        ;[sourceId, targetId] = payload.candidateEntityIds
      }
      if ((!sourceId || !targetId) && typeof payload.alias === 'string') {
        const lookup = lookupEntityAliases(subject, [payload.alias], { store })
        const ids = lookup.ambiguous.find((item) => item.alias === normalizeAliasToken(payload.alias))?.entityIds ?? []
        if (ids.length === 2) ;[sourceId, targetId] = ids
      }
      if (!sourceId || !targetId) throw new GraphError('GRAPH_MERGE_INVALID', 'merge candidate needs source and target entities')
      merge = mergeEntities(store, { subjectId: subject, sourceEntityId: sourceId, targetEntityId: targetId, actor, now: ts })
    } else {
      throw new GraphError('GRAPH_CANDIDATE_INVALID', `unknown candidate kind ${candidate.kind}`)
    }
    markCandidate(db, subject, candidate.id, 'accepted', actor, null, ts)
    store.recordAudit(subject, 'graph_candidate_accepted', {
      candidateId: candidate.id, kind: candidate.kind,
      entityId: entity?.id ?? null, relationId: relation?.id ?? null,
      mergedInto: merge?.targetEntityId ?? null, evidenceCount: evidence.active.length, actor, at: ts,
    })
    return { ok: true, candidate: publicCandidate(candidateRow(db, subject, candidate.id)), entity, relation, merge }
  })
}

export function rejectCandidate(store, { subjectId = 'default', candidateId, actor = 'owner', reason = null, now = Date.now() } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  requireOwner(actor)
  const candidate = candidateRow(db, subject, candidateId)
  if (!candidate) throw new GraphError('GRAPH_CANDIDATE_NOT_FOUND', 'candidate not found')
  if (candidate.status !== 'proposed') throw new GraphError('GRAPH_CANDIDATE_STATE', `candidate is already ${candidate.status}`)
  return store.transaction(() => {
    markCandidate(db, subject, candidate.id, 'rejected', actor, reason, ts)
    store.recordAudit(subject, 'graph_candidate_rejected', {
      candidateId: candidate.id, kind: candidate.kind, reason: reason ?? null, actor, at: ts,
    })
    return { ok: true, candidate: publicCandidate(candidateRow(db, subject, candidate.id)) }
  })
}

/* -------------------------------------------------------------------------- */
/* Read helpers used by UI / observability ("confirmed" only)                 */
/* -------------------------------------------------------------------------- */

export function listConfirmedEntities(store, subjectId = 'default', { limit = 200 } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 200
  const rows = db.prepare("SELECT id FROM entities WHERE subject_id = ? AND status = 'confirmed' ORDER BY canonical_name, id LIMIT ?")
    .all(subject, safeLimit)
  return rows.map((row) => publicEntity(db, subject, row.id))
}

export function listConfirmedRelations(store, subjectId = 'default', { limit = 200, entityId = null } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 200
  const rows = entityId
    ? db.prepare("SELECT id FROM relations WHERE subject_id = ? AND status = 'confirmed' AND (from_entity_id = ? OR to_entity_id = ?) ORDER BY updated_at DESC, id LIMIT ?")
      .all(subject, entityId, entityId, safeLimit)
    : db.prepare("SELECT id FROM relations WHERE subject_id = ? AND status = 'confirmed' ORDER BY updated_at DESC, id LIMIT ?")
      .all(subject, safeLimit)
  return rows.map((row) => publicRelation(db, subject, row.id))
}

export function countGraph(store, subjectId = 'default') {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const entities = db.prepare("SELECT COUNT(*) AS n FROM entities WHERE subject_id = ? AND status = 'confirmed'").get(subject)
  const relations = db.prepare("SELECT COUNT(*) AS n FROM relations WHERE subject_id = ? AND status = 'confirmed'").get(subject)
  return { entities: Number(entities?.n) || 0, confirmedEdges: Number(relations?.n) || 0 }
}

/** Public candidate payload (for the owner's pending list; never used by recall). */
export function publicCandidateView(store, subjectId, candidateId) {
  const db = dbOf(store)
  return publicCandidate(candidateRow(db, normalizeSubject(subjectId), candidateId))
}

export default {
  GRAPH_LIMITS, ENTITY_TYPES, ENTITY_STATUSES, RELATION_STATUSES, CANDIDATE_KINDS, CANDIDATE_STATUSES, GraphError,
  normalizeEvidenceRef, evidenceIsActive, partitionActiveEvidence, lookupEntityAliases,
  createEntity, confirmEntity, mergeEntities,
  createRelation, addRelationEvidence, confirmRelation, rejectRelation,
  invalidateRelationsForSource, deleteEntity,
  listCandidates, pendingCandidateCount, acceptCandidate, rejectCandidate, publicCandidateView,
  listConfirmedEntities, listConfirmedRelations, countGraph,
}
