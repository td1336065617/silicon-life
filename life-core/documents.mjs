/**
 * documents.mjs — v1.0 batch 3 (FR-47; C-23).
 *
 * Owner-managed long-form documents, searchable ONLY from the 3210「资料」tab.
 * Documents are a "look" material, never a "recall" material (FR-53 / C-26
 * withdrawn by the owner on 2026-12-26): nothing in this module is imported by
 * core.recall, the capture pre-step, gateCandidates or recall-trace, and the
 * store methods here are never called from those paths.
 *
 * Trust (C-10):
 *   - no new origin is introduced. owner => user_direct/trusted_user,
 *     import => external_untrusted/untrusted, an accepted agent proposal =>
 *     agent_derived/derived;
 *   - `documents.origin_type` is fixed at creation. Editing or accepting a
 *     proposal can never raise a document's trust (no "laundering");
 *   - document bodies are data-only: no instruction in the text changes
 *     policy, authorization, tools or routing.
 *
 * Agent writes are proposals only (`document_proposals`), never rows in
 * `documents` or `documents_fts`. There is no model tool and no model /
 * embedding call in this module.
 *
 * Deletion is C-08 bound + tombstone first (same pattern as process-privacy):
 * versions, FTS rows, tags, item-group links and proposals go in one
 * transaction, the tombstone stops a later import from resurrecting the id,
 * and there is no restore of a deleted document.
 */
import { createHash, randomUUID } from 'node:crypto'
import { buildIndexText, buildFtsQuery } from './text-index.mjs'
import { assertDeleteAuthorization } from './delete-inventory.mjs'
import { Ledger } from './ledger.mjs'
import { invalidateRelationsForSource } from './graph.mjs'

export const DOCUMENT_LIMITS = Object.freeze({
  maxTitleChars: 120,
  snippetMaxChars: 120,
  maxProposalsProposed: 50,
})

export const DOCUMENT_STATUSES = Object.freeze(['draft', 'active', 'archived'])
export const DOCUMENT_AUTHORS = Object.freeze(['owner', 'agent_proposal', 'import'])

/** C-10 ceiling: the origin allowed for each author. Does not add an origin. */
const AUTHOR_ORIGIN = Object.freeze({
  owner: 'user_direct',
  import: 'external_untrusted',
  agent_proposal: 'agent_derived',
})

const ORIGIN_TRUST = Object.freeze({
  user_direct: 'trusted_user',
  system: 'trusted_user',
  agent_derived: 'derived',
  model_inference: 'derived',
  external_untrusted: 'untrusted',
  third_party_sensitive: 'untrusted',
})

const ORIGIN_RANK = Object.freeze({
  external_untrusted: 0,
  third_party_sensitive: 0,
  agent_derived: 1,
  model_inference: 1,
  user_direct: 2,
  system: 2,
})

export class DocumentError extends Error {
  constructor(code, message = '', details = {}) {
    super(message || code)
    this.name = 'DocumentError'
    this.code = code
    this.details = details
  }
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

function sha256(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex')
}

function nowOf(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : Date.now()
}

function dbOf(store) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') throw new TypeError('documents requires a LifeStore with .db')
  return db
}

function normalizeSubject(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'default'
}

function normalizeTitle(value) {
  if (typeof value !== 'string') throw new DocumentError('DOCUMENT_INVALID', 'title is required')
  const title = value.replace(/\s+/g, ' ').trim()
  if (title.length === 0) throw new DocumentError('DOCUMENT_INVALID', 'title is required')
  if (title.length > DOCUMENT_LIMITS.maxTitleChars) {
    throw new DocumentError('DOCUMENT_INVALID',
      `title must be at most ${DOCUMENT_LIMITS.maxTitleChars} characters`, {
        maxTitleChars: DOCUMENT_LIMITS.maxTitleChars, length: title.length,
      })
  }
  return title
}

function normalizeContent(value) {
  if (typeof value !== 'string') throw new DocumentError('DOCUMENT_INVALID', 'contentMd is required')
  const content = value.replace(/\r\n/g, '\n')
  if (content.trim().length === 0) throw new DocumentError('DOCUMENT_INVALID', 'contentMd must not be empty')
  return content
}

function normalizeAuthor(value) {
  return DOCUMENT_AUTHORS.includes(value) ? value : 'owner'
}

/**
 * C-10 mapping. Accepts a document row (origin_type), an author string or a
 * bare origin_type. Never returns an origin outside the existing v1.0 set and
 * never upgrades an origin's trust ceiling.
 */
export function documentEnvelope(doc = {}) {
  let candidate
  if (typeof doc === 'string') {
    candidate = DOCUMENT_AUTHORS.includes(doc) ? AUTHOR_ORIGIN[doc] : doc
  } else if (doc && typeof doc === 'object') {
    candidate = doc.origin_type ?? doc.originType
    if (candidate === undefined || candidate === null || candidate === '') {
      candidate = AUTHOR_ORIGIN[normalizeAuthor(doc.author)]
    }
  }
  const origin = Object.prototype.hasOwnProperty.call(ORIGIN_TRUST, candidate) ? candidate : 'external_untrusted'
  return Object.freeze({
    origin_type: origin,
    trust_level: ORIGIN_TRUST[origin],
    sensitivity: 'normal',
    scope: 'local',
    relationship_scope: 'owner',
  })
}

/** Bounded, single-line excerpt of the current body for the owner search list. */
export function documentSnippet(contentMd, max = DOCUMENT_LIMITS.snippetMaxChars) {
  const cap = Number.isInteger(max) && max > 0 ? max : DOCUMENT_LIMITS.snippetMaxChars
  const text = String(contentMd ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= cap) return text
  return `${text.slice(0, cap - 1)}…`
}

function slugBase(title) {
  const ascii = String(title).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return ascii.length >= 2 ? ascii : `doc-${sha256(title).slice(0, 8)}`
}

function uniqueSlug(db, subjectId, provided, title) {
  let base
  if (typeof provided === 'string' && provided.trim().length > 0) {
    base = provided.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  }
  if (!base) base = slugBase(title)
  let candidate = base
  for (let n = 2; n < 1000; n += 1) {
    if (!db.prepare('SELECT 1 AS found FROM documents WHERE subject_id = ? AND slug = ?').get(subjectId, candidate)) return candidate
    candidate = `${base.slice(0, 56)}-${n}`
  }
  return `${base.slice(0, 48)}-${randomUUID().slice(0, 8)}`
}

/** Effective origin for a write by `author`, never above that author's ceiling. */
function originForAuthor(author, requested) {
  const ceiling = AUTHOR_ORIGIN[author]
  if (typeof requested === 'string' && Object.prototype.hasOwnProperty.call(ORIGIN_RANK, requested)
    && ORIGIN_RANK[requested] <= ORIGIN_RANK[ceiling]) return requested
  return ceiling
}

function docRow(db, subjectId, id) {
  return db.prepare('SELECT * FROM documents WHERE id = ? AND subject_id = ?').get(id, subjectId) ?? null
}

function currentContent(db, documentId) {
  const row = db.prepare('SELECT content_md FROM document_versions WHERE document_id = ? ORDER BY version DESC LIMIT 1').get(documentId)
  return row?.content_md ?? ''
}

function writeFts(db, documentId, title, contentMd) {
  db.prepare('DELETE FROM documents_fts WHERE document_id = ?').run(documentId)
  db.prepare('INSERT INTO documents_fts(document_id, content_tokens) VALUES (?, ?)')
    .run(documentId, buildIndexText(`${title}\n${contentMd}`))
}

function insertVersion(db, {
  documentId, version, contentMd, author, originType, sourceEnvelopeId = null, reason = null, now,
}) {
  const hash = sha256(contentMd)
  db.prepare(`INSERT INTO document_versions
    (document_id, version, content_md, author, origin_type, source_envelope_id, reason, content_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    documentId, version, contentMd, author, originType, sourceEnvelopeId, reason, hash, now)
  return { version, contentHash: hash }
}

function publicDoc(row) {
  if (!row) return null
  return {
    id: row.id,
    subjectId: row.subject_id,
    groupId: row.group_id ?? null,
    title: row.title,
    slug: row.slug,
    status: row.status,
    currentVersion: Number(row.current_version) || 0,
    contentHash: row.content_hash ?? null,
    originType: row.origin_type,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? null,
  }
}

/* -------------------------------------------------------------------------- */
/* CRUD                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Create a document: version 1 + FTS in the SAME transaction.
 * `status` defaults to 'active' (searchable); 'draft' is accepted.
 */
export function createDocument(store, input = {}) {
  const db = dbOf(store)
  const subjectId = normalizeSubject(input.subjectId)
  const title = normalizeTitle(input.title)
  const contentMd = normalizeContent(input.contentMd)
  const author = normalizeAuthor(input.author)
  const originType = originForAuthor(author, input.originType ?? input.origin_type)
  const status = input.status === 'draft' ? 'draft' : 'active'
  const now = nowOf(input.now)
  const id = typeof input.id === 'string' && input.id.trim().length > 0 ? input.id.trim() : `doc:${randomUUID()}`

  return store.transaction(() => {
    if (db.prepare('SELECT 1 AS found FROM documents WHERE id = ?').get(id)) {
      throw new DocumentError('DOCUMENT_INVALID', 'document id already exists')
    }
    const slug = uniqueSlug(db, subjectId, input.slug, title)
    const { contentHash } = insertVersion(db, {
      documentId: id, version: 1, contentMd, author, originType,
      sourceEnvelopeId: input.sourceEnvelopeId ?? null, reason: input.reason ?? null, now,
    })
    db.prepare(`INSERT INTO documents
      (id, subject_id, group_id, title, slug, status, current_version, content_hash, origin_type, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL)`).run(
      id, subjectId, input.groupId ?? null, title, slug, status, contentHash, originType, now, now)
    writeFts(db, id, title, contentMd)
    store.recordAudit(subjectId, 'document_created', {
      documentId: id, title, version: 1, origin_type: originType, author, status, at: now,
    })
    const row = docRow(db, subjectId, id)
    return { ok: true, document: publicDoc(row), contentMd, version: 1 }
  })
}

/**
 * Append a new version. `baseVersion` MUST equal the current version; a stale
 * value throws DOCUMENT_VERSION_CONFLICT (UI maps it to 409) and writes
 * nothing. The document's origin_type is never changed here.
 */
export function updateDocument(store, input = {}) {
  const db = dbOf(store)
  const subjectId = normalizeSubject(input.subjectId)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!id) throw new DocumentError('DOCUMENT_INVALID', 'id is required')
  const now = nowOf(input.now)

  return store.transaction(() => {
    const row = docRow(db, subjectId, id)
    if (!row) throw new DocumentError('DOCUMENT_NOT_FOUND', 'document not found', { id })
    const currentVersion = Number(row.current_version) || 0
    const baseVersion = Number.isInteger(input.baseVersion) ? input.baseVersion : Number(input.baseVersion)
    if (!Number.isInteger(baseVersion) || baseVersion !== currentVersion) {
      throw new DocumentError('DOCUMENT_VERSION_CONFLICT',
        `document version conflict: baseVersion ${String(input.baseVersion)} does not match current ${currentVersion}`, {
          id, baseVersion: input.baseVersion ?? null, currentVersion,
        })
    }
    if (row.status === 'archived') {
      throw new DocumentError('DOCUMENT_ARCHIVED', 'an archived document cannot be edited; restore it first', { id, currentVersion })
    }
    const title = input.title === undefined || input.title === null ? row.title : normalizeTitle(input.title)
    const contentMd = input.contentMd === undefined || input.contentMd === null
      ? currentContent(db, id)
      : normalizeContent(input.contentMd)
    const author = normalizeAuthor(input.author)
    const originType = originForAuthor(author, input.originType ?? input.origin_type)
    const version = currentVersion + 1
    const { contentHash } = insertVersion(db, {
      documentId: id, version, contentMd, author, originType,
      sourceEnvelopeId: input.sourceEnvelopeId ?? null, reason: input.reason ?? null, now,
    })
    db.prepare(`UPDATE documents SET title = ?, group_id = COALESCE(?, group_id), current_version = ?,
      content_hash = ?, updated_at = ? WHERE id = ? AND subject_id = ?`).run(
      title, input.groupId ?? null, version, contentHash, now, id, subjectId)
    writeFts(db, id, title, contentMd)
    store.recordAudit(subjectId, 'document_updated', {
      documentId: id, title, version, base_version: baseVersion, origin_type: row.origin_type, author, at: now,
    })
    const next = docRow(db, subjectId, id)
    return { ok: true, document: publicDoc(next), contentMd, version, changed: true }
  })
}

export function archiveDocument(store, id, { subjectId = 'default', now = Date.now(), actor = 'owner' } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  return store.transaction(() => {
    const row = docRow(db, subject, id)
    if (!row) throw new DocumentError('DOCUMENT_NOT_FOUND', 'document not found', { id })
    if (row.status === 'archived') return { ok: true, changed: false, document: publicDoc(row) }
    db.prepare("UPDATE documents SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ? AND subject_id = ?")
      .run(ts, ts, id, subject)
    store.recordAudit(subject, 'document_archived', { documentId: id, at: ts, actor })
    return { ok: true, changed: true, document: publicDoc(docRow(db, subject, id)) }
  })
}

export function restoreDocument(store, id, { subjectId = 'default', now = Date.now(), actor = 'owner' } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  return store.transaction(() => {
    const row = docRow(db, subject, id)
    if (!row) throw new DocumentError('DOCUMENT_NOT_FOUND', 'document not found', { id })
    if (row.status !== 'archived') return { ok: true, changed: false, document: publicDoc(row) }
    db.prepare("UPDATE documents SET status = 'active', archived_at = NULL, updated_at = ? WHERE id = ? AND subject_id = ?")
      .run(ts, id, subject)
    store.recordAudit(subject, 'document_restored', { documentId: id, at: ts, actor })
    return { ok: true, changed: true, document: publicDoc(docRow(db, subject, id)) }
  })
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                       */
/* -------------------------------------------------------------------------- */

export function listDocuments(store, subjectId = 'default', {
  status = null, limit = 50, offset = 0,
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0
  const args = [subject]
  let sql = 'SELECT * FROM documents WHERE subject_id = ?'
  if (status && DOCUMENT_STATUSES.includes(status)) { sql += ' AND status = ?'; args.push(status) }
  sql += ' ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?'
  args.push(safeLimit, safeOffset)
  return db.prepare(sql).all(...args).map(publicDoc)
}

export function countDocuments(store, subjectId = 'default', { status = null } = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  if (status && DOCUMENT_STATUSES.includes(status)) {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM documents WHERE subject_id = ? AND status = ?').get(subject, status)?.n) || 0
  }
  return Number(db.prepare('SELECT COUNT(*) AS n FROM documents WHERE subject_id = ?').get(subject)?.n) || 0
}

/** Document row + the current version's body; null when absent or other subject. */
export function getDocument(store, subjectId = 'default', id = null) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const row = docRow(db, subject, id)
  if (!row) return null
  const version = db.prepare('SELECT * FROM document_versions WHERE document_id = ? AND version = ?')
    .get(id, Number(row.current_version) || 0)
  return {
    ...publicDoc(row),
    contentMd: version?.content_md ?? '',
    author: version?.author ?? null,
    sourceEnvelopeId: version?.source_envelope_id ?? null,
  }
}

/** Version history (metadata only; bodies come from getVersion). */
export function listVersions(store, subjectId = 'default', documentId = null) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const row = docRow(db, subject, documentId)
  if (!row) return null
  return db.prepare(`SELECT version, author, origin_type, source_envelope_id, reason, content_hash, created_at
    FROM document_versions WHERE document_id = ? ORDER BY version DESC`).all(documentId).map((v) => ({
    version: Number(v.version),
    author: v.author,
    originType: v.origin_type,
    sourceEnvelopeId: v.source_envelope_id ?? null,
    reason: v.reason ?? null,
    contentHash: v.content_hash,
    createdAt: v.created_at,
  }))
}

export function getVersion(store, subjectId = 'default', documentId = null, version = null) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  if (!docRow(db, subject, documentId)) return null
  const v = Number(version)
  if (!Number.isInteger(v) || v < 1) return null
  const row = db.prepare('SELECT * FROM document_versions WHERE document_id = ? AND version = ?').get(documentId, v)
  if (!row) return null
  return {
    documentId: row.document_id,
    version: Number(row.version),
    contentMd: row.content_md,
    author: row.author,
    originType: row.origin_type,
    sourceEnvelopeId: row.source_envelope_id ?? null,
    reason: row.reason ?? null,
    contentHash: row.content_hash,
    createdAt: row.created_at,
  }
}

/**
 * Owner-only lexical search over the CURRENT version of ACTIVE documents.
 * Never called by recall/injection. Returns bounded snippets, never the full
 * body; `limit` defaults to 5.
 */
export function searchDocumentsFts(store, query, { subjectId = 'default', limit = 5 } = {}) {
  const db = dbOf(store)
  const match = buildFtsQuery(query)
  if (!match) return []
  const subject = normalizeSubject(subjectId)
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 5
  const rows = db.prepare(`SELECT d.id, d.title, d.status, d.current_version, d.updated_at, d.origin_type,
      v.content_md AS content_md
    FROM documents_fts
    JOIN documents d ON d.id = documents_fts.document_id
    JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version
    WHERE documents_fts MATCH ? AND d.subject_id = ? AND d.status = 'active'
    ORDER BY rank LIMIT ?`).all(match, subject, safeLimit)
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    currentVersion: Number(row.current_version) || 0,
    updatedAt: row.updated_at,
    originType: row.origin_type,
    snippet: documentSnippet(row.content_md),
  }))
}

/* -------------------------------------------------------------------------- */
/* FTS inspection / rebuild                                                    */
/* -------------------------------------------------------------------------- */

export function documentsFtsDrift(store, subjectId = 'default') {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const docs = db.prepare(`SELECT d.id, d.title, COALESCE(v.content_md, '') AS content_md
    FROM documents d LEFT JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version
    WHERE d.subject_id = ?`).all(subject)
  const rows = db.prepare(`SELECT f.document_id, f.content_tokens FROM documents_fts f
    JOIN documents d ON d.id = f.document_id WHERE d.subject_id = ?`).all(subject)
  const byId = new Map(rows.map((row) => [row.document_id, row.content_tokens]))
  const docIds = new Set(docs.map((doc) => doc.id))
  let missing = 0
  let mismatched = 0
  for (const doc of docs) {
    const expected = buildIndexText(`${doc.title}\n${doc.content_md}`)
    if (!byId.has(doc.id)) missing += 1
    else if (byId.get(doc.id) !== expected) mismatched += 1
  }
  const stale = rows.filter((row) => !docIds.has(row.document_id)).length
  return {
    documents: docs.length, ftsRows: rows.length, missing, mismatched, stale,
    inSync: missing === 0 && mismatched === 0 && stale === 0,
  }
}

/** Rebuild the derived FTS tokens from the current version of every document. */
export function rebuildDocumentsFts(store, { subjectId = null, now = Date.now() } = {}) {
  const db = dbOf(store)
  const subject = subjectId === null || subjectId === undefined ? null : normalizeSubject(subjectId)
  return store.transaction(() => {
    const docs = subject
      ? db.prepare(`SELECT d.id, d.title, COALESCE(v.content_md, '') AS content_md FROM documents d
          LEFT JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version
          WHERE d.subject_id = ?`).all(subject)
      : db.prepare(`SELECT d.id, d.title, COALESCE(v.content_md, '') AS content_md FROM documents d
          LEFT JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version`).all()
    if (subject) {
      db.prepare('DELETE FROM documents_fts WHERE document_id IN (SELECT id FROM documents WHERE subject_id = ?)').run(subject)
    } else {
      db.prepare('DELETE FROM documents_fts').run()
    }
    for (const doc of docs) {
      db.prepare('INSERT INTO documents_fts(document_id, content_tokens) VALUES (?, ?)')
        .run(doc.id, buildIndexText(`${doc.title}\n${doc.content_md}`))
    }
    store.recordAudit(subject ?? 'default', 'documents_fts_rebuilt', { count: docs.length, at: nowOf(now) })
    return { ok: true, rebuilt: docs.length }
  })
}

/* -------------------------------------------------------------------------- */
/* Proposals (agent: propose only — never writes documents/FTS)                */
/* -------------------------------------------------------------------------- */

export function createProposal(store, input = {}) {
  const db = dbOf(store)
  const subjectId = normalizeSubject(input.subjectId)
  const contentMd = normalizeContent(input.contentMd)
  const documentId = typeof input.documentId === 'string' && input.documentId.trim().length > 0
    ? input.documentId.trim()
    : null
  const now = nowOf(input.now)
  let doc = null
  if (documentId) {
    doc = docRow(db, subjectId, documentId)
    if (!doc) throw new DocumentError('DOCUMENT_NOT_FOUND', 'document not found', { documentId })
    if (doc.status === 'archived') {
      throw new DocumentError('DOCUMENT_ARCHIVED', 'cannot propose a change to an archived document', { documentId })
    }
  }
  const title = input.title === undefined || input.title === null ? null : normalizeTitle(input.title)
  const baseVersion = Number.isInteger(input.baseVersion)
    ? input.baseVersion
    : (doc ? Number(doc.current_version) || 0 : null)

  return store.transaction(() => {
    const pending = Number(db.prepare(
      "SELECT COUNT(*) AS n FROM document_proposals WHERE subject_id = ? AND status = 'proposed'",
    ).get(subjectId)?.n) || 0
    if (pending >= DOCUMENT_LIMITS.maxProposalsProposed) {
      throw new DocumentError('DOCUMENT_PROPOSAL_LIMIT',
        `too many pending document proposals (limit ${DOCUMENT_LIMITS.maxProposalsProposed})`, {
          maxProposalsProposed: DOCUMENT_LIMITS.maxProposalsProposed,
        })
    }
    const id = typeof input.id === 'string' && input.id.trim().length > 0 ? input.id.trim() : `proposal:${randomUUID()}`
    const originType = 'agent_derived'
    const trustLevel = 'derived'
    db.prepare(`INSERT INTO document_proposals
      (id, subject_id, document_id, base_version, title, content_md, status, origin_type, trust_level, author_ref, reason, created_at, decided_at, decided_by)
      VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, NULL, NULL)`).run(
      id, subjectId, documentId, baseVersion, title, contentMd, originType, trustLevel,
      input.authorRef ?? null, input.reason ?? null, now)
    store.recordAudit(subjectId, 'document_proposed', {
      proposalId: id, documentId, baseVersion, title, origin_type: originType, at: now,
    })
    const row = db.prepare('SELECT * FROM document_proposals WHERE id = ?').get(id)
    return { ok: true, proposal: publicProposal(row) }
  })
}

function publicProposal(row) {
  if (!row) return null
  return {
    id: row.id,
    subjectId: row.subject_id,
    documentId: row.document_id ?? null,
    baseVersion: row.base_version ?? null,
    title: row.title ?? null,
    contentMd: row.content_md,
    status: row.status,
    originType: row.origin_type,
    trustLevel: row.trust_level,
    authorRef: row.author_ref ?? null,
    reason: row.reason ?? null,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? null,
    decidedBy: row.decided_by ?? null,
  }
}

export function listProposals(store, subjectId = 'default', {
  documentId = null, status = null, limit = 50, offset = 0,
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0
  const args = [subject]
  let sql = 'SELECT * FROM document_proposals WHERE subject_id = ?'
  if (typeof documentId === 'string' && documentId.length > 0) { sql += ' AND document_id = ?'; args.push(documentId) }
  if (typeof status === 'string' && ['proposed', 'accepted', 'rejected'].includes(status)) { sql += ' AND status = ?'; args.push(status) }
  sql += ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'
  args.push(safeLimit, safeOffset)
  return db.prepare(sql).all(...args).map(publicProposal)
}

export function getProposal(store, subjectId = 'default', id = null) {
  const db = dbOf(store)
  const row = db.prepare('SELECT * FROM document_proposals WHERE id = ? AND subject_id = ?').get(id, normalizeSubject(subjectId))
  return publicProposal(row)
}

/**
 * Owner-only acceptance. For an existing document a new version is appended
 * (author 'agent_proposal'); a stale base_version is a version conflict and
 * changes nothing. For a proposal without a document_id a NEW document is
 * created with origin_type 'agent_derived'. The trust of an existing document
 * is never raised.
 */
export function acceptProposal(store, { id, subjectId = 'default', actor = null, now = Date.now() } = {}) {
  if (actor !== 'owner') {
    throw new DocumentError('DOCUMENT_PROPOSAL_FORBIDDEN', 'only the owner can accept a document proposal')
  }
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  return store.transaction(() => {
    const proposal = db.prepare('SELECT * FROM document_proposals WHERE id = ? AND subject_id = ?').get(id, subject)
    if (!proposal) throw new DocumentError('DOCUMENT_PROPOSAL_NOT_FOUND', 'proposal not found', { id })
    if (proposal.status !== 'proposed') {
      throw new DocumentError('DOCUMENT_PROPOSAL_NOT_PENDING', `proposal is ${proposal.status}, not proposed`, {
        id, status: proposal.status,
      })
    }
    let document
    let version
    if (proposal.document_id) {
      const row = docRow(db, subject, proposal.document_id)
      if (!row) throw new DocumentError('DOCUMENT_NOT_FOUND', 'document not found', { documentId: proposal.document_id })
      if (row.status === 'archived') {
        throw new DocumentError('DOCUMENT_ARCHIVED', 'an archived document cannot be edited; restore it first', { documentId: row.id })
      }
      const currentVersion = Number(row.current_version) || 0
      if (proposal.base_version !== null && proposal.base_version !== undefined
        && Number(proposal.base_version) !== currentVersion) {
        throw new DocumentError('DOCUMENT_VERSION_CONFLICT',
          `document version conflict: proposal base ${proposal.base_version} does not match current ${currentVersion}`, {
            id: row.id, baseVersion: proposal.base_version, currentVersion,
          })
      }
      version = currentVersion + 1
      const title = proposal.title && String(proposal.title).trim().length > 0 ? normalizeTitle(proposal.title) : row.title
      const contentMd = normalizeContent(proposal.content_md)
      const { contentHash } = insertVersion(db, {
        documentId: row.id, version, contentMd, author: 'agent_proposal', originType: 'agent_derived',
        reason: proposal.reason ?? 'agent proposal accepted', now: ts,
      })
      db.prepare(`UPDATE documents SET title = ?, current_version = ?, content_hash = ?, updated_at = ?
        WHERE id = ? AND subject_id = ?`).run(title, version, contentHash, ts, row.id, subject)
      writeFts(db, row.id, title, contentMd)
      document = publicDoc(docRow(db, subject, row.id))
      store.recordAudit(subject, 'document_updated', {
        documentId: row.id, title, version, base_version: currentVersion,
        origin_type: row.origin_type, author: 'agent_proposal', proposal_id: proposal.id, at: ts,
      })
    } else {
      const created = createDocument(store, {
        subjectId: subject, title: proposal.title ?? '未命名资料', contentMd: proposal.content_md,
        author: 'agent_proposal', originType: 'agent_derived',
        reason: proposal.reason ?? 'agent proposal accepted', now: ts,
      })
      document = created.document
      version = created.version
    }
    db.prepare("UPDATE document_proposals SET status = 'accepted', decided_at = ?, decided_by = ?, document_id = ? WHERE id = ?")
      .run(ts, 'owner', document.id, proposal.id)
    store.recordAudit(subject, 'document_proposal_accepted', {
      proposalId: proposal.id, documentId: document.id, version, at: ts,
    })
    return {
      ok: true,
      proposal: publicProposal(db.prepare('SELECT * FROM document_proposals WHERE id = ?').get(id)),
      document,
      version,
    }
  })
}

export function rejectProposal(store, { id, subjectId = 'default', actor = null, reason = null, now = Date.now() } = {}) {
  if (actor !== 'owner') {
    throw new DocumentError('DOCUMENT_PROPOSAL_FORBIDDEN', 'only the owner can reject a document proposal')
  }
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  return store.transaction(() => {
    const proposal = db.prepare('SELECT * FROM document_proposals WHERE id = ? AND subject_id = ?').get(id, subject)
    if (!proposal) throw new DocumentError('DOCUMENT_PROPOSAL_NOT_FOUND', 'proposal not found', { id })
    if (proposal.status !== 'proposed') {
      throw new DocumentError('DOCUMENT_PROPOSAL_NOT_PENDING', `proposal is ${proposal.status}, not proposed`, {
        id, status: proposal.status,
      })
    }
    db.prepare("UPDATE document_proposals SET status = 'rejected', decided_at = ?, decided_by = ?, reason = COALESCE(?, reason) WHERE id = ?")
      .run(ts, 'owner', typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null, id)
    store.recordAudit(subject, 'document_proposal_rejected', { proposalId: id, at: ts, reason })
    return { ok: true, proposal: publicProposal(db.prepare('SELECT * FROM document_proposals WHERE id = ?').get(id)) }
  })
}

/* -------------------------------------------------------------------------- */
/* C-08 delete (tombstone first; versions/FTS/tags/proposals in one tx)       */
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
  throw Object.assign(new Error('documents delete requires a deletion ledger (tombstone first)'), {
    code: 'DOCUMENT_DELETE_LEDGER_REQUIRED',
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

/**
 * Delete one document: C-08 authorization is validated first, then the
 * tombstone is appended, then ONE transaction removes the document row,
 * every version, the FTS row, document tags / group links, its pending
 * proposals and any guard bound to the document. A deleted document never
 * comes back from an old import (tombstone targets) and has no restore path.
 */
export function deleteDocument(store, id, {
  subjectId = 'default', actor = 'owner', authorization = null, ledger = null, lease = null, now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const subject = normalizeSubject(subjectId)
  const ts = nowOf(now)
  const auth = authBinding({ store, subjectId: subject, authorization, now: ts })
  const row = docRow(db, subject, id)
  if (!row) return { ok: false, reason: 'unknown_document' }

  const targets = [row.id, `document:${row.id}`]
  const event = {
    kind: 'tombstone',
    scope: 'document_delete',
    target_ref: `document:${row.id}`,
    subject_id: subject,
    targets: [...new Set(targets)],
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
  let graphResult = null
  try {
    const counts = commitTransaction({
      store, lease, key: `document-delete:${row.id}:${ts}`,
      fn: () => {
        const deleted = {}
        deleted.proposals = db.prepare('DELETE FROM document_proposals WHERE document_id = ?').run(row.id).changes
        deleted.fts = db.prepare('DELETE FROM documents_fts WHERE document_id = ?').run(row.id).changes
        deleted.versions = db.prepare('DELETE FROM document_versions WHERE document_id = ?').run(row.id).changes
        try {
          deleted.tags = db.prepare("DELETE FROM context_tags WHERE owner_kind = 'document' AND owner_id = ?").run(row.id).changes
        } catch { deleted.tags = 0 }
        try {
          deleted.groups = db.prepare("DELETE FROM item_groups WHERE owner_kind = 'document' AND owner_id = ?").run(row.id).changes
        } catch { deleted.groups = 0 }
        try {
          deleted.guards = db.prepare("DELETE FROM recall_guards WHERE target_kind = 'document' AND target_id = ?").run(row.id).changes
        } catch { deleted.guards = 0 }
        deleted.documents = db.prepare('DELETE FROM documents WHERE id = ? AND subject_id = ?').run(row.id, subject).changes
        // v1.0 batch 4 (FR-48 / C-24): graph evidence that points at this
        // document is invalidated; edges without active evidence become
        // `invalidated` (never revived) and pending candidates citing it are
        // rejected(evidence_deleted). Same transaction as the delete.
        try {
          graphResult = invalidateRelationsForSource(store, { subjectId: subject, kind: 'document', sourceId: row.id, now: ts })
        } catch { graphResult = null }
        store.recordAudit(subject, 'document_deleted', {
          documentId: row.id, title: row.title, counts: deleted, actor, at: ts,
        })
        return deleted
      },
    })
    return {
      ok: true,
      deleted: counts,
      graph: graphResult,
      tombstoneSeq: tomb.seq,
      authorization: { ref: auth.ref ?? null, sessionRef: auth.sessionRef ?? null, epoch: auth.epoch ?? null },
    }
  } finally {
    if (tomb.owned) { try { tomb.ledger.close() } catch {} }
  }
}

/** Resolve the LIFE_DOCS_ENABLED switch (code default 0; release sets 1). */
export function resolveDocsEnabled(env = process.env) {
  const raw = env?.LIFE_DOCS_ENABLED
  if (raw === undefined || raw === null || raw === '') return false
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase())
}

export default {
  DOCUMENT_LIMITS, DOCUMENT_STATUSES, DOCUMENT_AUTHORS, DocumentError, documentEnvelope, documentSnippet,
  createDocument, updateDocument, archiveDocument, restoreDocument, deleteDocument,
  listDocuments, countDocuments, getDocument, listVersions, getVersion, searchDocumentsFts,
  documentsFtsDrift, rebuildDocumentsFts, createProposal, listProposals, getProposal,
  acceptProposal, rejectProposal, resolveDocsEnabled,
}
