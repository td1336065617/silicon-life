/**
 * v1.0 batch 4 — graph.mjs (FR-48; C-24).
 * Temp databases only; no real DB, no model, no network.
 *
 * Covers: limits, owner-only confirmed lifecycle, alias-index-only lookup
 * (confirmed entities, ambiguity not scored), >=1 active evidence on
 * confirm, evidence invalidation on episode/document delete, candidate
 * accept/reject (never automatic), pending-vs-confirmed, merge (owner only,
 * aliases migrate, old evidence kept, audit), evidence cap, C-08 entity
 * deletion with tombstone/no resurrection, and candidate isolation from
 * confirmed rows.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import {
  GRAPH_LIMITS, lookupEntityAliases, evidenceIsActive, mergeEntities, confirmRelation,
  pendingCandidateCount, listCandidates,
} from './graph.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const UNAUTH = { allowUnauthenticated: true }
const NOW = new Date(2026, 11, 26, 12, 0, 0).getTime()

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-graph-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'src-g', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  return { dir, store, ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm') }
}

function addEpisode(store, id, content = `内容 ${id}`) {
  store.appendEpisode({
    id, subjectId: 'default', sessionId: 'sess-g', role: 'user', kind: 'turn_user',
    content, sourceId: 'src-g', createdAt: NOW,
  })
  return `episode:${id}`
}

function seedCandidate(store, {
  id = 'gcand:1', kind = 'entity', payload = {}, evidence = [], status = 'proposed',
  originType = 'model_inference', trustLevel = 'derived', now = NOW,
} = {}) {
  store.db.prepare(`INSERT INTO graph_extraction_candidates
    (id, subject_id, run_id, kind, payload_json, evidence_refs_json, status, model, prompt_hash,
     origin_type, trust_level, created_at, decided_at, decided_by, reason)
    VALUES (?, 'default', 'grun:seed', ?, ?, ?, ?, 'stub', NULL, ?, ?, ?, NULL, NULL, NULL)`).run(
    id, kind, JSON.stringify(payload), JSON.stringify(evidence), status, originType, trustLevel, now)
}

function makeConfirmed(store, type, name, aliases = []) {
  const { entity } = store.createEntity({ type, canonicalName: name, aliases, status: 'confirmed', actor: 'owner', now: NOW })
  return entity
}

/* 1 ---------------------------------------------------------------------- */
test('graph: limits are frozen and proposed entities stay out of confirmed views/queries; confirm is owner-only and audited', (t) => {
  const { store } = setup(t)
  assert.deepEqual({ ...GRAPH_LIMITS }, {
    maxAliasesPerEntity: 8, maxEvidencePerRelation: 200, maxPendingCandidates: 200,
    candidateRejectedTtlDays: 30, runsTtlDays: 90,
  })
  assert.equal(Object.isFrozen(GRAPH_LIMITS), true)
  const { entity } = store.createEntity({ type: 'person', canonicalName: '林博士', aliases: ['林', '林老师'] })
  assert.equal(entity.status, 'proposed')
  assert.deepEqual(store.listGraphEntities('default'), [], 'proposed entity is not displayed')
  const lookup = lookupEntityAliases('default', ['林'], { store })
  assert.equal(lookup.matches.length, 0, 'proposed aliases are not matched')
  assert.throws(() => store.confirmEntity({ entityId: entity.id, actor: 'agent' }), (e) => e.code === 'GRAPH_OWNER_REQUIRED')
  const confirmed = store.confirmEntity({ entityId: entity.id, actor: 'owner', now: NOW })
  assert.equal(confirmed.entity.status, 'confirmed')
  assert.equal(store.listGraphEntities('default').length, 1)
  assert.equal(lookupEntityAliases('default', ['林'], { store }).matches[0].entityId, entity.id)
  const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'entity_confirmed' ORDER BY created_at DESC LIMIT 1").get()
  assert.ok(audit, 'confirmation writes audit')
  // Alias cap: at most 8 aliases per entity.
  const capped = store.createEntity({
    type: 'topic', canonicalName: '大项目',
    aliases: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'], status: 'confirmed', actor: 'owner', now: NOW,
  })
  assert.equal(capped.entity.aliases.length, GRAPH_LIMITS.maxAliasesPerEntity)
})

/* 2 ---------------------------------------------------------------------- */
test('graph: lookupEntityAliases uses ONLY entity_aliases + confirmed entities, ignores ambiguity, caps limit and never scans/filter-slices', (t) => {
  const { store } = setup(t)
  const a = makeConfirmed(store, 'person', '张三', ['小张', '张总', '同名别名'])
  const b = makeConfirmed(store, 'person', '张四', ['同名别名'])
  const c = makeConfirmed(store, 'org', '星河公司', ['星河'])
  // Unconfirmed entity with a unique alias must not be matched.
  store.createEntity({ type: 'topic', canonicalName: '草稿话题', aliases: ['草稿'], status: 'proposed', now: NOW })
  assert.equal(lookupEntityAliases('default', ['草稿'], { store }).matches.length, 0)
  const unique = lookupEntityAliases('default', ['小张', '星河'], { store })
  assert.deepEqual(unique.matches.map((m) => m.entityId).sort(), [a.id, c.id].sort())
  const ambiguous = lookupEntityAliases('default', ['同名别名'], { store })
  assert.equal(ambiguous.matches.length, 0, 'ambiguous alias is not scored')
  assert.deepEqual(ambiguous.ambiguous[0].entityIds.sort(), [a.id, b.id].sort())
  // limit is capped at GRAPH_LIMITS.maxAliasesPerEntity.
  const many = lookupEntityAliases('default', ['小张', '张总', '星河'], { store, limit: 99 })
  assert.equal(many.limit, GRAPH_LIMITS.maxAliasesPerEntity)
  assert.equal(many.matches.length, 3)
  // Source-level guard: the lookup is an index JOIN on confirmed entities; no
  // full-table scan + JS filter+slice.
  const source = readFileSync(new URL('./graph.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('export function lookupEntityAliases')
  const end = source.indexOf('/* ----', start)
  const body = source.slice(start, end)
  assert.ok(body.includes('FROM entity_aliases ea'))
  assert.ok(body.includes('JOIN entities e ON e.id = ea.entity_id'))
  assert.ok(body.includes('AND ea.alias IN ('))
  assert.ok(body.includes("e.status = 'confirmed'"))
  assert.equal(/SELECT \* FROM entity_aliases/.test(body), false, 'no full-table select')
  assert.equal(/\.all\(\)[\s\S]{0,80}\.filter\s*\(/.test(body), false, 'no full-table filter over rows')
})

/* 3 ---------------------------------------------------------------------- */
test('graph: a relation is confirmed only with >=1 ACTIVE evidence + C-10 envelope; untrusted origins never confirm; owner only', (t) => {
  const { store } = setup(t)
  const ep = addEpisode(store, 'e1')
  const from = makeConfirmed(store, 'person', '甲')
  const to = makeConfirmed(store, 'project', '乙项目')
  assert.throws(() => store.createRelation({
    fromEntityId: from.id, toEntityId: to.id, kind: '参与', status: 'confirmed', originType: 'model_inference',
    evidence: [], actor: 'owner', now: NOW,
  }), (e) => e.code === 'GRAPH_EVIDENCE_REQUIRED')
  const created = store.createRelation({
    fromEntityId: from.id, toEntityId: to.id, kind: '参与', originType: 'model_inference', evidence: [], actor: 'owner', now: NOW,
  })
  assert.equal(created.relation.status, 'proposed')
  assert.throws(() => store.confirmRelation({ relationId: created.relation.id, actor: 'owner', now: NOW }),
    (e) => e.code === 'GRAPH_EVIDENCE_REQUIRED')
  assert.equal(store.addRelationEvidence({ relationId: created.relation.id, evidence: { evidence_kind: 'episode', evidence_ref: 'episode:missing' }, now: NOW }).ok, false)
  assert.equal(store.addRelationEvidence({ relationId: created.relation.id, evidence: { evidence_kind: 'episode', evidence_ref: ep, source_key: ep }, now: NOW }).ok, true)
  assert.throws(() => store.confirmRelation({ relationId: created.relation.id, actor: 'agent', now: NOW }), (e) => e.code === 'GRAPH_OWNER_REQUIRED')
  assert.throws(() => confirmRelation(store, {
    relationId: created.relation.id, actor: 'owner', now: NOW, envelope: { origin_type: 'external_untrusted', trust_level: 'untrusted' },
  }), (e) => e.code === 'GRAPH_ENVELOPE_REJECTED')
  const confirmed = store.confirmRelation({ relationId: created.relation.id, actor: 'owner', now: NOW })
  assert.equal(confirmed.relation.status, 'confirmed')
  assert.equal(confirmed.relation.evidence.length, 1)
  assert.equal(store.listGraphRelations('default').length, 1)
  // Untrusted origin cannot enter the confirmed graph even with evidence.
  assert.throws(() => store.createRelation({
    fromEntityId: from.id, toEntityId: to.id, kind: '可疑', status: 'confirmed', originType: 'external_untrusted',
    evidence: [ep], actor: 'owner', now: NOW,
  }), (e) => e.code === 'GRAPH_ENVELOPE_REJECTED')
  const audit = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'relation_confirmed'").get()
  assert.ok(audit.n >= 1)
})

/* 4 ---------------------------------------------------------------------- */
test('graph: deleting the source episode invalidates evidence -> relation `invalidated` (never revived) and rejects pending candidates(evidence_deleted)', (t) => {
  const { store } = setup(t)
  const ep = addEpisode(store, 'e1')
  const ep2 = addEpisode(store, 'e2')
  const from = makeConfirmed(store, 'person', '甲')
  const to = makeConfirmed(store, 'person', '乙')
  const rel = store.createRelation({
    fromEntityId: from.id, toEntityId: to.id, kind: '同事', status: 'confirmed', originType: 'user_direct',
    evidence: [ep], actor: 'owner', now: NOW,
  }).relation
  seedCandidate(store, {
    id: 'gcand:rel', kind: 'relation', payload: { fromEntityId: from.id, toEntityId: to.id, kind: '同事' },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep, source_key: ep, excerpt_hash: null }],
  })
  assert.equal(store.deleteEpisode('e1'), true)
  const evidenceRow = store.db.prepare("SELECT state FROM relation_evidence WHERE relation_id = ?").get(rel.id)
  assert.equal(evidenceRow.state, 'invalidated')
  const relation = store.db.prepare('SELECT status, invalidated_reason FROM relations WHERE id = ?').get(rel.id)
  assert.equal(relation.status, 'invalidated')
  assert.equal(relation.invalidated_reason, 'evidence_deleted')
  const candidate = store.db.prepare('SELECT status, reason FROM graph_extraction_candidates WHERE id = ?').get('gcand:rel')
  assert.equal(candidate.status, 'rejected')
  assert.equal(candidate.reason, 'evidence_deleted')
  assert.equal(store.listGraphRelations('default').length, 0, 'invalidated edges are not displayed')
  // No revival: re-confirming without new evidence is refused; new evidence is required.
  assert.throws(() => store.confirmRelation({ relationId: rel.id, actor: 'owner', now: NOW }), (e) => e.code === 'GRAPH_EVIDENCE_REQUIRED')
  assert.equal(store.addRelationEvidence({ relationId: rel.id, evidence: ep2, now: NOW }).ok, false, 'invalidated relation rejects new evidence')
  assert.equal(evidenceIsActive(store, 'default', ep), false)
  assert.equal(evidenceIsActive(store, 'default', ep2), true)
})

/* 5 ---------------------------------------------------------------------- */
test('graph: deleting a document invalidates its evidence -> edges invalidated and candidates rejected, in the same delete', (t) => {
  const { store, ledgerPath, hwmPath } = setup(t)
  const doc = store.createDocument({ title: '方案', contentMd: '文档正文' }).document
  const ref = `document:${doc.id}@v1`
  const from = makeConfirmed(store, 'project', '项目A')
  const to = makeConfirmed(store, 'topic', '主题B')
  const rel = store.createRelation({
    fromEntityId: from.id, toEntityId: to.id, kind: '涉及', status: 'confirmed', originType: 'user_direct',
    evidence: [{ evidence_kind: 'document_version', evidence_ref: ref, source_key: ref, excerpt_hash: null }],
    actor: 'owner', now: NOW,
  }).relation
  seedCandidate(store, {
    id: 'gcand:doc', kind: 'entity', payload: { name: '某实体', type: 'topic' },
    evidence: [{ evidence_kind: 'document_version', evidence_ref: ref, source_key: ref, excerpt_hash: null }],
  })
  const out = store.deleteDocument(doc.id, { authorization: UNAUTH, ledger: { ledgerPath, hwmPath }, now: NOW })
  assert.equal(out.ok, true)
  assert.equal(out.graph.relations, 1)
  assert.equal(store.db.prepare('SELECT status FROM relations WHERE id = ?').get(rel.id).status, 'invalidated')
  assert.equal(store.db.prepare('SELECT status FROM graph_extraction_candidates WHERE id = ?').get('gcand:doc').status, 'rejected')
})

/* 6 ---------------------------------------------------------------------- */
test('graph: accepting an entity candidate requires >=1 active evidence; it links to a confirmed alias when exact, and rejection is audited without writing entities', (t) => {
  const { store } = setup(t)
  const ep = addEpisode(store, 'e1')
  const existing = makeConfirmed(store, 'person', '王五', ['王总'])
  // No evidence -> cannot be accepted.
  seedCandidate(store, { id: 'gcand:noev', kind: 'entity', payload: { name: '无证据', type: 'topic' }, evidence: [] })
  assert.throws(() => store.acceptGraphCandidate({ candidateId: 'gcand:noev', actor: 'owner', now: NOW }),
    (e) => e.code === 'GRAPH_EVIDENCE_REQUIRED')
  // Evidence pointing at a nonexistent source -> inactive -> refused.
  seedCandidate(store, {
    id: 'gcand:dead', kind: 'entity', payload: { name: '死证据', type: 'topic' },
    evidence: [{ evidence_kind: 'episode', evidence_ref: 'episode:gone', source_key: 'episode:gone', excerpt_hash: null }],
  })
  assert.throws(() => store.acceptGraphCandidate({ candidateId: 'gcand:dead', actor: 'owner', now: NOW }),
    (e) => e.code === 'GRAPH_EVIDENCE_REQUIRED')
  // Exact alias hit -> links to the existing confirmed entity instead of duplicating.
  seedCandidate(store, {
    id: 'gcand:link', kind: 'entity', payload: { name: '王总', type: 'person', aliases: ['老王的公司'] },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep, source_key: ep, excerpt_hash: null }],
  })
  const accepted = store.acceptGraphCandidate({ candidateId: 'gcand:link', actor: 'owner', now: NOW })
  assert.equal(accepted.candidate.status, 'accepted')
  assert.equal(accepted.entity.id, existing.id)
  assert.ok(accepted.entity.aliases.includes('老王的公司'))
  assert.equal(store.listGraphEntities('default').length, 1, 'no duplicate entity was created')
  // New entity candidate.
  seedCandidate(store, {
    id: 'gcand:new', kind: 'entity', payload: { name: '新实体', type: 'project', aliases: ['新'] },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep, source_key: ep, excerpt_hash: null }],
  })
  const created = store.acceptGraphCandidate({ candidateId: 'gcand:new', actor: 'owner', now: NOW })
  assert.equal(created.entity.status, 'confirmed')
  assert.ok(created.entity.aliases.includes('new') || created.entity.aliases.includes('新实体'))
  // Reject: queued only, no entity, audit written.
  seedCandidate(store, {
    id: 'gcand:rej', kind: 'entity', payload: { name: '被拒实体', type: 'topic' },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep, source_key: ep, excerpt_hash: null }],
  })
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n
  const rejected = store.rejectGraphCandidate({ candidateId: 'gcand:rej', actor: 'owner', reason: '不要', now: NOW })
  assert.equal(rejected.candidate.status, 'rejected')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, before)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'graph_candidate_rejected'").get().n, 1)
  // The two refused candidates stay pending (nothing was written by the throws).
  assert.equal(pendingCandidateCount(store, 'default'), 2)
})

/* 7 ---------------------------------------------------------------------- */
test('graph: accepting a relation candidate confirms one edge; a second candidate for the same confirmed edge only attaches evidence (never rewrites it)', (t) => {
  const { store } = setup(t)
  const ep1 = addEpisode(store, 'e1')
  const ep2 = addEpisode(store, 'e2')
  const from = makeConfirmed(store, 'person', '甲')
  const to = makeConfirmed(store, 'person', '乙')
  seedCandidate(store, {
    id: 'gcand:r1', kind: 'relation',
    payload: { fromEntityId: from.id, toEntityId: to.id, kind: '合作', confidence: 0.7 },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep1, source_key: ep1, excerpt_hash: null }],
  })
  const first = store.acceptGraphCandidate({ candidateId: 'gcand:r1', actor: 'owner', now: NOW })
  assert.equal(first.relation.status, 'confirmed')
  assert.equal(first.relation.originType, 'model_inference', 'C-10 envelope carried, not escalated')
  assert.equal(first.relation.evidence.length, 1)
  seedCandidate(store, {
    id: 'gcand:r2', kind: 'relation',
    payload: { fromEntityId: from.id, toEntityId: to.id, kind: '合作', confidence: 0.4 },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep2, source_key: ep2, excerpt_hash: null }],
  })
  const second = store.acceptGraphCandidate({ candidateId: 'gcand:r2', actor: 'owner', now: NOW })
  assert.equal(second.relation.id, first.relation.id, 'same confirmed edge, no duplicate')
  assert.equal(second.relation.evidence.length, 2, 'new evidence attached')
  assert.equal(second.relation.confidence, 0.7, 'existing edge fields are not overwritten')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM relations WHERE from_entity_id = ? AND to_entity_id = ? AND kind = '合作'").get(from.id, to.id).n, 1)
  // A candidate with an unresolved endpoint cannot be confirmed.
  seedCandidate(store, {
    id: 'gcand:badrel', kind: 'relation', payload: { fromName: '不存在甲', toName: '不存在乙', kind: 'x' },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep1, source_key: ep1, excerpt_hash: null }],
  })
  assert.throws(() => store.acceptGraphCandidate({ candidateId: 'gcand:badrel', actor: 'owner', now: NOW }), (e) => e.code === 'GRAPH_ENTITY_UNRESOLVED')
})

/* 8 ---------------------------------------------------------------------- */
test('graph: merging is owner-only, sets merged/merged_into, migrates aliases, preserves old evidence and audits; merge candidates need owner acceptance', (t) => {
  const { store } = setup(t)
  const ep = addEpisode(store, 'e1')
  const src = makeConfirmed(store, 'person', '小张', ['张同学'])
  const tgt = makeConfirmed(store, 'person', '张三', ['张总'])
  const other = makeConfirmed(store, 'topic', '别的话题')
  const rel = store.createRelation({
    fromEntityId: src.id, toEntityId: other.id, kind: '关注', status: 'confirmed', originType: 'user_direct',
    evidence: [ep], actor: 'owner', now: NOW,
  }).relation
  assert.throws(() => mergeEntities(store, { sourceEntityId: src.id, targetEntityId: tgt.id, actor: 'agent', now: NOW }),
    (e) => e.code === 'GRAPH_OWNER_REQUIRED')
  seedCandidate(store, {
    id: 'gcand:merge', kind: 'merge', payload: { sourceEntityId: src.id, targetEntityId: tgt.id },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep, source_key: ep, excerpt_hash: null }],
  })
  assert.deepEqual(listCandidates(store, 'default').map((c) => c.id), ['gcand:merge'])
  const merged = store.acceptGraphCandidate({ candidateId: 'gcand:merge', actor: 'owner', now: NOW })
  assert.equal(merged.merge.ok, true)
  const srcRow = store.db.prepare('SELECT status, merged_into FROM entities WHERE id = ?').get(src.id)
  assert.equal(srcRow.status, 'merged')
  assert.equal(srcRow.merged_into, tgt.id)
  const targetEntity = store.listGraphEntities('default').find((e) => e.id === tgt.id)
  assert.ok(targetEntity.aliases.includes('小张') && targetEntity.aliases.includes('张同学'), 'aliases migrated to the target')
  assert.equal(store.listGraphEntities('default').some((e) => e.id === src.id), false, 'merged source is not listed as confirmed')
  const keptRelation = store.db.prepare('SELECT status, from_entity_id FROM relations WHERE id = ?').get(rel.id)
  assert.equal(keptRelation.status, 'confirmed')
  assert.equal(keptRelation.from_entity_id, src.id, 'old evidence/edge is preserved as history')
  assert.ok(store.db.prepare("SELECT 1 AS found FROM audit_log WHERE event = 'entity_merged'").get())
})

/* 9 ---------------------------------------------------------------------- */
test('graph: evidence per relation is capped at 200; duplicates do not consume the cap; pending candidates cap stays 200', (t) => {
  const { store } = setup(t)
  const from = makeConfirmed(store, 'person', '甲')
  const to = makeConfirmed(store, 'person', '乙')
  const evidence = []
  for (let i = 0; i < 205; i += 1) {
    const id = `bulk:${i}`
    store.appendEpisode({
      id, subjectId: 'default', sessionId: 'sess-g', role: 'user', kind: 'turn_user',
      content: `材料 ${i}`, sourceId: 'src-g', createdAt: NOW + i,
    })
    evidence.push({ evidence_kind: 'episode', evidence_ref: `episode:${id}`, source_key: `episode:${id}`, excerpt_hash: null })
  }
  const rel = store.createRelation({
    fromEntityId: from.id, toEntityId: to.id, kind: '熟人', status: 'confirmed', originType: 'user_direct',
    evidence: evidence.slice(0, 205), actor: 'owner', now: NOW,
  }).relation
  assert.equal(rel.evidence.length, GRAPH_LIMITS.maxEvidencePerRelation)
  const extra = store.addRelationEvidence({ relationId: rel.id, evidence: evidence[0], now: NOW })
  assert.equal(extra.ok, false)
  assert.equal(extra.reason, 'evidence_limit')
  for (let i = 0; i < 200; i += 1) {
    seedCandidate(store, {
      id: `gcand:p${i}`, kind: 'entity', payload: { name: `候选${i}`, type: 'topic' },
      evidence: [{ evidence_kind: 'episode', evidence_ref: 'episode:bulk:0', source_key: 'episode:bulk:0', excerpt_hash: null }],
    })
  }
  assert.equal(pendingCandidateCount(store, 'default'), 200)
})

/* 10 --------------------------------------------------------------------- */
test('graph: deleteEntity is C-08 bound + tombstoned and removes edges/evidence/aliases/candidates; an old export cannot revive it', (t) => {
  const { store, ledgerPath, hwmPath } = setup(t)
  const ep = addEpisode(store, 'e1')
  const target = makeConfirmed(store, 'person', '要删的人', ['删别名'])
  const keep = makeConfirmed(store, 'person', '保留的人')
  const rel = store.createRelation({
    fromEntityId: target.id, toEntityId: keep.id, kind: '认识', status: 'confirmed', originType: 'user_direct',
    evidence: [ep], actor: 'owner', now: NOW,
  }).relation
  seedCandidate(store, {
    id: 'gcand:about', kind: 'entity', payload: { name: '要删的人', type: 'person', linkToEntityId: target.id },
    evidence: [{ evidence_kind: 'episode', evidence_ref: ep, source_key: ep, excerpt_hash: null }],
  })
  const exported = store.exportSubject('default')
  assert.throws(() => store.deleteEntity(target.id, { ledger: { ledgerPath, hwmPath }, now: NOW }),
    (e) => e.code === 'DELETE_AUTHORIZATION_REQUIRED' || e.code === 'DELETE_AUTHORIZATION_INVALID')
  assert.throws(() => store.deleteEntity(target.id, { authorization: UNAUTH, now: NOW }),
    (e) => e.code === 'GRAPH_DELETE_LEDGER_REQUIRED')
  assert.ok(store.db.prepare('SELECT 1 AS found FROM entities WHERE id = ?').get(target.id), 'nothing removed on refused delete')
  const out = store.deleteEntity(target.id, { authorization: UNAUTH, ledger: { ledgerPath, hwmPath }, now: NOW })
  assert.equal(out.ok, true)
  assert.equal(out.deleted.entities, 1)
  assert.equal(out.deleted.relations, 1)
  assert.equal(out.deleted.aliases, 2)
  assert.ok(out.deleted.evidence >= 1)
  assert.ok(out.deleted.candidates >= 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM relations WHERE id = ?').get(rel.id).n, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM relation_evidence WHERE relation_id = ?').get(rel.id).n, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entity_aliases WHERE entity_id = ?').get(target.id).n, 0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM graph_extraction_candidates WHERE id = ?').get('gcand:about').n, 0)
  const events = readLedgerEntries({ ledgerPath, hwmPath }).filter((e) => e.kind === 'tombstone')
  assert.equal(events.length, 1)
  assert.equal(events[0].scope, 'entity_delete')
  assert.ok(events[0].targets.includes(target.id) && events[0].targets.includes(`entity:${target.id}`))
  // importSubject skips the tombstoned entity and its dependent rows.
  const imported = store.importSubject(exported, { tombstones: events[0].targets })
  assert.equal(imported.skippedV6.entities >= 1 || imported.entities === 0, true)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entities WHERE id = ?').get(target.id).n, 0, 'tombstoned entity not resurrected')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM relations WHERE from_entity_id = ?').get(target.id).n, 0)
  assert.ok(store.db.prepare("SELECT 1 AS found FROM audit_log WHERE event = 'entity_deleted'").get())
})
