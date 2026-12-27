/**
 * v0.9 batch 2 — FR-31 relationship evidence (C-17) + FR-40 rebuild basics.
 * Temp databases only; no model, no egress surface change.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { applyRestoreMerge } from './restore-package.mjs'
import {
  RELATIONSHIP_LIMITS, RELATIONSHIP_REVIEW_NOTES, RELATIONSHIP_REBUILD_TEMPLATES,
  keysFor, resolveEvidenceList, independentSourceKeys, sourceKeyFor,
  evaluateRelationshipUpdate, upsertRelationship, recordRelationshipEvidence,
  recomputeRelationshipEvidence, rebuildRelationshipSummary, rebuildSummaryText,
  clearRelationshipReview, listRelationshipCards, evidenceHandle, resolveEvidenceHandle,
  relationshipHandler,
} from './relationship-service.mjs'
import { scanAttachmentCoercion } from './diary-policy.mjs'
import { scanInferenceText } from './process-sentiment.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const HOUR = 3_600_000

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-relationship-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function seedEpisode(store, { id, content = `内容 ${id}`, role = 'user', createdAt = NOW - 1000, sessionId = 's1', turnId = 't1' }) {
  store.appendEpisode({ id, subjectId: 'default', sessionId, turnId, kind: 'message', role, content, createdAt, sourceId: null })
}

function seedRelationship(store, {
  id = 'rel:default:alice', target = 'alice', summary = '和 alice 相处轻松',
  evidenceRefs = ['e0'], version = 1, reviewNeeded = 0, reviewNote = null,
} = {}) {
  store.db.prepare(`INSERT INTO relationships
    (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, 'default', ?, ?, ?, ?, 0, ?, ?, ?)`).run(
    id, target, summary, JSON.stringify(evidenceRefs), NOW - 1000, reviewNeeded, reviewNote, version)
  return id
}

function addEvidenceRow(store, { relationshipId = 'rel:default:alice', ref, sourceKey, polarity = 'support', excerptHash = null }) {
  return store.addRelationshipEvidence({
    id: `relev:${ref}`, subjectId: 'default', relationshipId,
    evidenceKind: 'episode_mention', evidenceRef: ref, sourceKey, polarity, excerptHash,
    observedAt: NOW - 1000, createdAt: NOW - 1000,
  })
}

function relationshipRow(store, id = 'rel:default:alice') {
  return store.db.prepare('SELECT * FROM relationships WHERE id = ?').get(id)
}

function evidenceRows(store, relationshipId = 'rel:default:alice') {
  return store.db.prepare('SELECT * FROM relationship_evidence WHERE relationship_id = ? ORDER BY evidence_ref').all(relationshipId)
}

/** Evidence context for the `evaluate` / `resolveEvidenceList` API. */
function makeCtx(map) {
  return {
    resolve(raw) {
      const id = typeof raw === 'string' ? raw : (raw?.id ?? null)
      if (!id) return { ok: false, reason: 'malformed_ref', ref: raw }
      const entry = map[id]
      if (!entry) return { ok: false, reason: 'unknown_evidence', ref: id }
      return { ok: true, ref: id, kind: entry.kind, sourceKeys: entry.sourceKeys }
    },
  }
}

function makeLineage(map) {
  return {
    keysFor(id, _kind = null) {
      const text = String(id)
      if (text.startsWith('episode:')) return [text]
      const entry = map[text]
      if (!entry) return [`episode:${text}`]
      return entry.sourceKeys
    },
  }
}

function evaluate({ update, relationships = [], ctx, lineage, cfg = {} }) {
  return evaluateRelationshipUpdate(update, {
    subjectId: 'default', relationships, ctx, lineage, nowMs: NOW,
    cfg: { minIndependentEvidence: 2, maxSummaryChars: 80, ...cfg },
  })
}

function upsert(store, { target = 'alice', decision, evidence = [] }) {
  return upsertRelationship({ store, subjectId: 'default', target, evaluation: decision, evidence, now: NOW, source: 'test' })
}

test('relationship limits, rebuild templates and evidence ref helpers are frozen and safe', () => {
  assert.deepEqual({ ...RELATIONSHIP_LIMITS }, {
    minIndependent: 2, minNewIndependent: 2, maxSummaryChars: 80, maxEvidencePerRel: 200,
    maxUpdatesPerRun: 10, maxEvidencePerRun: 40, perDay: 6,
  })
  assert.equal(Object.isFrozen(RELATIONSHIP_REBUILD_TEMPLATES), true)
  for (const [bucket, template] of Object.entries(RELATIONSHIP_REBUILD_TEMPLATES)) {
    const text = rebuildSummaryText({ target: 'alice', polarity: bucket, count: 3 })
    assert.ok(text && text.length <= 80, `${bucket} template must be <= 80 chars`)
    assert.ok(text.includes('依据 3 条'))
    assert.equal(scanAttachmentCoercion(text).ok, true)
    assert.equal(scanInferenceText(text).ok, true)
    assert.ok(!/[你您]/.test(text))
    assert.equal(text.includes('episode:'), false)
    assert.ok(template.includes('<target>') && template.includes('<N>'))
  }
  assert.equal(rebuildSummaryText({ target: 'alice', polarity: 'all_support', count: 1 }), null)
  assert.equal(rebuildSummaryText({ target: 'alice', polarity: 'nope', count: 3 }), null)

  // keysFor / independentSourceKeys / sourceKeyFor
  const map = {
    d1: { kind: 'diary', sourceKeys: ['episode:e1', 'episode:e2'] },
    d2: { kind: 'diary', sourceKeys: ['episode:e1'] },
  }
  const lineage = makeLineage(map)
  assert.deepEqual(keysFor('d1', { lineage }), ['episode:e1', 'episode:e2'])
  assert.deepEqual(keysFor(['d1', 'd2'], { lineage }), ['episode:e1', 'episode:e2'])
  assert.deepEqual(keysFor('episode:e9'), ['episode:e9'])
  assert.deepEqual(keysFor('session:s1'), ['session:s1'])
  assert.equal(sourceKeyFor({ sourceKeys: ['episode:e1', 'episode:e2'] }), 'episode:e1')
  assert.equal(sourceKeyFor({ sourceKeys: ['session:s1'] }), 'session:s1')
  const resolved = resolveEvidenceList(['d1', 'd2', 'ghost'], makeCtx(map))
  assert.equal(resolved.independentCount, 2)
  assert.equal(resolved.valid.length, 2)
  assert.equal(resolved.invalid.length, 1)
  assert.deepEqual(independentSourceKeys([{ sourceKeys: ['episode:e1'] }, { sourceKeys: ['episode:e1', 'episode:e2'] }]), ['episode:e1', 'episode:e2'])
})

test('evaluateRelationshipUpdate: three conditions, same-episode retell, unresolved conflict, unsafe/too-long summary', () => {
  const map = {
    e0: { kind: 'episode', sourceKeys: ['episode:e0'] },
    d1: { kind: 'diary', sourceKeys: ['episode:e1'] },
    d2: { kind: 'diary', sourceKeys: ['episode:e2'] },
    retell1: { kind: 'diary', sourceKeys: ['episode:e0'] },
    retell2: { kind: 'diary', sourceKeys: ['episode:e0'] },
  }
  const ctx = makeCtx(map)
  const lineage = makeLineage(map)
  const current = { id: 'rel:default:alice', target: 'alice', summary: '和 alice 相处轻松', evidence_refs_json: '["e0"]', review_needed: 0 }

  // No relationship + a single source -> insufficient_evidence.
  const create = evaluate({ update: { target: 'alice', summary: '和 alice 成了朋友', evidence: ['d1'] }, ctx, lineage })
  assert.equal(create.decision.action, 'rejected')
  assert.equal(create.decision.reason, 'insufficient_evidence')

  // Same summary + new evidence -> reinforced (no rewrite needed).
  const reinforced = evaluate({ update: { target: 'alice', summary: '和 alice 相处轻松', evidence: ['d1'] }, relationships: [current], ctx, lineage })
  assert.equal(reinforced.decision.action, 'reinforced')

  // 2 diaries retelling the same episode count once -> not enough new sources.
  const retell = evaluate({ update: { target: 'alice', summary: '和 alice 很熟', evidence: ['retell1', 'retell2'] }, relationships: [current], ctx, lineage })
  assert.equal(retell.decision.action, 'rejected')
  assert.equal(retell.decision.reason, 'insufficient_new_evidence')
  assert.equal(retell.decision.independentCount, 1)

  // Only one NEW independent source (e0 already known + e1 new) -> rejected + pending note.
  const oneNew = evaluate({ update: { target: 'alice', summary: '和 alice 很熟', evidence: ['e0', 'd1'] }, relationships: [current], ctx, lineage })
  assert.equal(oneNew.decision.action, 'rejected')
  assert.equal(oneNew.decision.reason, 'insufficient_new_evidence')
  assert.equal(oneNew.decision.pendingReviewNote, true)
  assert.deepEqual(oneNew.decision.newEvidenceKeys, ['episode:e1'])

  // Two NEW independent sources -> updated.
  const ok = evaluate({ update: { target: 'alice', summary: '和 alice 很熟', evidence: ['d1', 'd2'] }, relationships: [current], ctx, lineage })
  assert.equal(ok.decision.action, 'updated')
  assert.deepEqual(ok.decision.newEvidenceKeys, ['episode:e1', 'episode:e2'])
  assert.ok(ok.entry)

  // Unresolved conflict blocks any rewrite regardless of new evidence.
  const blocked = evaluate({
    update: { target: 'alice', summary: '和 alice 很熟', evidence: ['d1', 'd2'] },
    relationships: [{ ...current, review_needed: 1 }], ctx, lineage,
  })
  assert.equal(blocked.decision.action, 'rejected')
  assert.equal(blocked.decision.reason, 'insufficient_new_evidence')
  assert.equal(blocked.decision.conflictUnresolved, true)

  // Summary text gates: coercive language, inference labels and > 80 chars.
  const unsafe = evaluate({ update: { target: 'alice', summary: 'alice 离不开我', evidence: ['d1', 'd2'] }, relationships: [current], ctx, lineage })
  assert.equal(unsafe.decision.action, 'rejected')
  assert.equal(unsafe.decision.reason, 'unsafe_language')
  const inferred = evaluate({ update: { target: 'alice', summary: 'alice 是敏感型人格', evidence: ['d1', 'd2'] }, relationships: [current], ctx, lineage })
  assert.equal(inferred.decision.action, 'rejected')
  assert.equal(inferred.decision.reason, 'unsafe_language')
  const tooLong = evaluate({ update: { target: 'alice', summary: '和'.repeat(81), evidence: ['d1', 'd2'] }, relationships: [current], ctx, lineage })
  assert.equal(tooLong.decision.action, 'rejected')
  assert.equal(tooLong.decision.reason, 'summary_too_long')
})

test('one old + two new independent sources -> summary updated, evidence_count=3, version+1', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { evidenceRefs: ['e0'] })
  addEvidenceRow(store, { ref: 'e0', sourceKey: 'episode:e0' })
  const map = {
    e0: { kind: 'episode', sourceKeys: ['episode:e0'] },
    d1: { kind: 'diary', sourceKeys: ['episode:e1'] },
    d2: { kind: 'diary', sourceKeys: ['episode:e2'] },
  }
  const ctx = makeCtx(map)
  const lineage = makeLineage(map)
  const current = relationshipRow(store)
  const evaluated = evaluate({ update: { target: 'alice', summary: '和 alice 变得熟络', change: 'update', evidence: ['d1', 'd2'] }, relationships: [current], ctx, lineage })
  assert.equal(evaluated.decision.action, 'updated')
  const evidence = resolveEvidenceList(['d1', 'd2'], ctx).valid
  const written = upsert(store, { decision: evaluated.decision, evidence })
  assert.equal(written.action, 'updated')
  assert.equal(written.summaryChanged, true)
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 变得熟络')
  assert.equal(row.evidence_count, 3)
  assert.equal(row.version, 2)
  assert.equal(evidenceRows(store).length, 3)
  // Old evidence_refs_json union is preserved for legacy readers.
  assert.deepEqual(JSON.parse(row.evidence_refs_json).sort(), ['d1', 'd2', 'e0'])
  // Version diff is kept in state_versions.
  const versions = store.listStateVersions('rel:default:alice')
  assert.ok(versions.some((v) => JSON.parse(v.diff_json).before === '和 alice 相处轻松'))
})

test('a retelling of the same episode never changes the summary; evidence_count stays 1', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['e1'] })
  addEvidenceRow(store, { ref: 'e1', sourceKey: 'episode:e1' })
  const map = {
    e1: { kind: 'episode', sourceKeys: ['episode:e1'] },
    d1: { kind: 'diary', sourceKeys: ['episode:e1'] },
    d2: { kind: 'diary', sourceKeys: ['episode:e1'] },
  }
  const ctx = makeCtx(map)
  const lineage = makeLineage(map)
  const current = relationshipRow(store)
  const evaluated = evaluate({ update: { target: 'alice', summary: '和 alice 相处紧张', change: 'update', evidence: ['d1', 'd2'] }, relationships: [current], ctx, lineage })
  assert.equal(evaluated.decision.action, 'rejected')
  assert.equal(evaluated.decision.reason, 'insufficient_new_evidence')
  assert.equal(evaluated.decision.pendingReviewNote, false)
  const evidence = resolveEvidenceList(['d1', 'd2'], ctx).valid
  upsert(store, { decision: evaluated.decision, evidence })
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 相处轻松')
  assert.equal(row.evidence_count, 1)
  assert.equal(row.version, 1)
  assert.equal(row.review_needed, 0)
  assert.equal(row.review_note, null)
  // The retelling rows were recorded but collapse onto one independent source.
  assert.equal(evidenceRows(store).length, 3)
})

test('exactly one new independent source -> review_note only; summary and review_needed untouched', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['e0'], reviewNeeded: 0, reviewNote: null })
  addEvidenceRow(store, { ref: 'e0', sourceKey: 'episode:e0' })
  const map = {
    e0: { kind: 'episode', sourceKeys: ['episode:e0'] },
    d1: { kind: 'diary', sourceKeys: ['episode:e1'] },
  }
  const ctx = makeCtx(map)
  const lineage = makeLineage(map)
  const current = relationshipRow(store)
  const evaluated = evaluate({ update: { target: 'alice', summary: '和 alice 很熟', change: 'update', evidence: ['e0', 'd1'] }, relationships: [current], ctx, lineage })
  assert.equal(evaluated.decision.action, 'rejected')
  assert.equal(evaluated.decision.reason, 'insufficient_new_evidence')
  assert.equal(evaluated.decision.pendingReviewNote, true)
  upsert(store, { decision: evaluated.decision, evidence: resolveEvidenceList(['e0', 'd1'], ctx).valid })
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 相处轻松')
  assert.equal(row.review_needed, 0)
  assert.equal(row.review_note, '有新证据，依据尚不足')
  assert.equal(row.version, 1)
  assert.equal(row.evidence_count, 2)
  // Old evidence_refs_json is not rewritten for a rejected update.
  assert.deepEqual(JSON.parse(row.evidence_refs_json), ['e0'])
})

test('two independent conflict sources -> review_needed=1, summary unchanged, both sides retained', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['e0'] })
  addEvidenceRow(store, { ref: 'e0', sourceKey: 'episode:e0' })
  const conflictItems = [
    { evidence_ref: 'episode:e1#aaaa1111', evidence_kind: 'episode_mention', source_key: 'episode:e1', polarity: 'conflict', excerpt_hash: 'a'.repeat(64), observed_at: NOW },
    { evidence_ref: 'episode:e2#bbbb2222', evidence_kind: 'episode_mention', source_key: 'episode:e2', polarity: 'conflict', excerpt_hash: 'b'.repeat(64), observed_at: NOW },
  ]
  relationshipHandler.apply({
    store, subjectId: 'default', now: NOW,
    op: { op: 'add_evidence', relationship_id: 'rel:default:alice', items: conflictItems, evidence_refs: conflictItems.map((i) => i.evidence_ref) },
  })
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 相处轻松', 'conflict never picks a side')
  assert.equal(row.review_needed, 1)
  assert.equal(row.review_note, '存在不同说法，待确认')
  assert.equal(row.version, 1)
  assert.equal(row.evidence_count, 3)
  const rows = evidenceRows(store)
  assert.equal(rows.filter((r) => r.polarity === 'conflict').length, 2)
  assert.equal(rows.filter((r) => r.polarity === 'support').length, 1)

  // One conflict source alone must not flag the relationship.
  const f2 = setup(t)
  seedRelationship(f2.store, { summary: '旧结论', evidenceRefs: ['e0'] })
  addEvidenceRow(f2.store, { ref: 'e0', sourceKey: 'episode:e0' })
  relationshipHandler.apply({
    store: f2.store, subjectId: 'default', now: NOW,
    op: { op: 'add_evidence', relationship_id: 'rel:default:alice', items: [conflictItems[0]], evidence_refs: [conflictItems[0].evidence_ref] },
  })
  assert.equal(relationshipRow(f2.store).review_needed, 0)
})

test('delete propagation: deleting a supporting episode recomputes count and marks 依据不足 without rolling back', (t) => {
  const { store } = setup(t)
  seedEpisode(store, { id: 'e0' })
  seedEpisode(store, { id: 'e1' })
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['episode:e0', 'episode:e1'] })
  addEvidenceRow(store, { ref: 'episode:e0', sourceKey: 'episode:e0', polarity: 'support' })
  addEvidenceRow(store, { ref: 'episode:e1', sourceKey: 'episode:e1', polarity: 'support' })
  const before = relationshipRow(store)
  before.evidence_count = 2
  store.db.prepare('UPDATE relationships SET evidence_count = 2 WHERE id = ?').run('rel:default:alice')

  assert.equal(store.deleteEpisode('e1'), true)
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 相处轻松', 'summary is never rolled back automatically (D11)')
  assert.equal(row.evidence_count, 1)
  assert.equal(row.review_needed, 1)
  assert.equal(row.review_note, '依据不足')
  assert.equal(evidenceRows(store).length, 1)
  assert.equal(evidenceRows(store)[0].source_key, 'episode:e0')

  // Deleting the last support keeps the flag and does not revive anything.
  assert.equal(store.deleteEpisode('e0'), true)
  const after = relationshipRow(store)
  assert.equal(after.evidence_count, 0)
  assert.equal(after.review_needed, 1)
  assert.equal(after.summary, '和 alice 相处轻松')
})

test('evidence cards never expose evidence_ref/source_key/raw ids; handles resolve; unique evidence_ref', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['episode:e1#deadbeef'] })
  const result = store.addRelationshipEvidence({
    id: 'relev:card-1', subjectId: 'default', relationshipId: 'rel:default:alice',
    evidenceKind: 'episode_mention', evidenceRef: 'episode:e1#deadbeef', sourceKey: 'episode:e1',
    polarity: 'support', excerptHash: 'f'.repeat(64), observedAt: NOW, createdAt: NOW,
  })
  assert.equal(result.inserted, true)
  // Unique (relationship_id, evidence_ref): same ref cannot be inserted twice.
  const duplicate = store.addRelationshipEvidence({
    id: 'relev:card-2', subjectId: 'default', relationshipId: 'rel:default:alice',
    evidenceKind: 'episode_mention', evidenceRef: 'episode:e1#deadbeef', sourceKey: 'episode:e1',
    polarity: 'conflict', excerptHash: 'e'.repeat(64), observedAt: NOW, createdAt: NOW,
  })
  assert.equal(duplicate.inserted, false)
  assert.equal(evidenceRows(store).length, 1)

  const cards = listRelationshipCards(store, 'default')
  assert.equal(cards.length, 1)
  const text = JSON.stringify(cards)
  assert.equal(text.includes('episode:'), false)
  assert.equal(text.includes('evidence_ref'), false)
  assert.equal(text.includes('source_key'), false)
  assert.equal(text.includes('episode:e1'), false)
  assert.equal(text.includes('relev:'), false)
  const card = cards[0]
  assert.equal(card.target, 'alice')
  assert.equal(card.evidence.length, 1)
  assert.equal(Object.hasOwn(card.evidence[0], 'evidenceRef'), false)
  assert.equal(Object.hasOwn(card.evidence[0], 'id'), false)
  assert.equal(card.evidence[0].sourceKind, 'episode')
  assert.equal(card.evidence[0].excerptHash, 'f'.repeat(64))
  assert.equal(card.evidence[0].handle, evidenceHandle('relev:card-1'))
  assert.equal(card.evidence[0].handle.startsWith('evh_'), true)
  const resolved = resolveEvidenceHandle(store, 'default', card.evidence[0].handle)
  assert.equal(resolved.id, 'relev:card-1')
  assert.equal(resolveEvidenceHandle(store, 'default', 'evh_nope'), null)
})

test('relationship-service is the only summary writer (grep) and evidence budget stays bounded', async (t) => {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const diaryPolicy = readFileSync(join(root, 'diary-policy.mjs'), 'utf8')
  const index = readFileSync(join(root, 'index.mjs'), 'utf8')
  const service = readFileSync(join(root, 'relationship-service.mjs'), 'utf8')
  assert.equal(/UPDATE\s+relationships\s+SET\s+summary/i.test(diaryPolicy), false, 'diary-policy holds no summary SQL')
  assert.equal(/INSERT\s+INTO\s+relationships/i.test(diaryPolicy), false, 'diary-policy holds no relationship insert')
  assert.equal(/UPDATE\s+relationships\s+SET\s+summary/i.test(index), false, 'index holds no summary SQL')
  assert.equal(/UPDATE\s+relationships\s+SET\s+summary/i.test(service), true, 'relationship-service owns the summary write')

  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处', evidenceRefs: [] })
  seedRelationship(store, { id: 'rel:default:bob', target: 'bob', summary: '和 bob 相处', evidenceRefs: [] })
  // 30 episodes mentioning both targets: total evidence rows are capped at 40
  // and relationships touched per run at 10.
  for (let i = 0; i < 30; i += 1) {
    seedEpisode(store, { id: `ep${i}`, content: `今天和 alice 还有 bob 一起聊天，有点烦`, createdAt: NOW - 100000 + i * 100 })
  }
  const plan = relationshipHandler.plan({ store, subjectId: 'default', cursor: { created_at: 1, id: '' }, now: NOW, limits: { maxInput: 40 } })
  assert.ok(plan.ops.length <= RELATIONSHIP_LIMITS.maxUpdatesPerRun)
  const total = plan.ops.reduce((sum, op) => sum + op.items.length, 0)
  assert.ok(total <= RELATIONSHIP_LIMITS.maxEvidencePerRun)
  assert.ok(plan.ops.every((op) => op.op === 'add_evidence' || op.op === 'mark_review'))
  assert.ok(plan.ops.every((op) => Array.isArray(op.evidence_refs) && op.evidence_refs.length > 0))
})

test('relationship handler: mentions become excerpt-hashed episode evidence, polarity maps to conflict, no summary op', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: [] })
  seedEpisode(store, { id: 'e1', content: '今天又和 alice 吵了一架，真烦，很生气', createdAt: NOW - 5000 })
  seedEpisode(store, { id: 'e2', content: '和 alice 一起喝茶，谢谢，真好', createdAt: NOW - 4000 })
  const plan = relationshipHandler.plan({ store, subjectId: 'default', cursor: { created_at: 1, id: '' }, now: NOW, limits: { maxInput: 40 } })
  assert.equal(plan.ops.length, 1)
  assert.equal(plan.ops[0].op, 'add_evidence')
  assert.equal(plan.ops[0].items.length, 2)
  for (const item of plan.ops[0].items) {
    assert.match(item.evidence_ref, /^episode:e[12]#[0-9a-f]{8}$/)
    assert.equal(item.evidence_kind, 'episode_mention')
    assert.equal(item.source_key, item.evidence_ref.split('#')[0])
    assert.match(item.excerpt_hash, /^[0-9a-f]{64}$/)
  }
  const polarities = Object.fromEntries(plan.ops[0].items.map((item) => [item.source_key, item.polarity]))
  assert.equal(polarities['episode:e1'], 'conflict')
  assert.equal(polarities['episode:e2'], 'support')

  relationshipHandler.apply({ store, subjectId: 'default', now: NOW, op: plan.ops[0] })
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 相处轻松', 'the process never writes a summary')
  assert.equal(row.evidence_count, 2)
  assert.equal(evidenceRows(store).length, 2)
  assert.ok(evidenceRows(store).every((r) => r.excerpt_hash && r.excerpt_hash.length === 64))
  // Cursor only advances to what was processed.
  assert.deepEqual(plan.cursorAfter, { created_at: NOW - 4000, id: 'e2' })
  // The same evidence again is deduplicated by the unique index.
  const replay = relationshipHandler.plan({ store, subjectId: 'default', cursor: { created_at: 1, id: '' }, now: NOW, limits: { maxInput: 40 } })
  if (replay.ops?.[0]) relationshipHandler.apply({ store, subjectId: 'default', now: NOW, op: replay.ops[0] })
  assert.equal(evidenceRows(store).length, 2)
})

test('FR-40 basics: rebuild uses the fixed template with version+1 diff; insufficient evidence refused; clear review keeps summary', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧结论', evidenceRefs: ['episode:e1', 'episode:e2'] })
  addEvidenceRow(store, { ref: 'episode:e1#1111', sourceKey: 'episode:e1', polarity: 'support' })
  addEvidenceRow(store, { ref: 'episode:e2#2222', sourceKey: 'episode:e2', polarity: 'support' })

  const rebuilt = rebuildRelationshipSummary(store, 'rel:default:alice', { actor: 'owner', now: NOW })
  assert.equal(rebuilt.ok, true)
  assert.equal(rebuilt.template, 'all_support')
  assert.equal(rebuilt.count, 2)
  assert.equal(rebuilt.version, 2)
  const row = relationshipRow(store)
  assert.match(row.summary, /alice：近来更像是在往近处走（依据 2 条）$/)
  assert.ok(row.summary.length <= 80)
  assert.equal(row.review_needed, 0)
  assert.equal(row.version, 2)
  const diffs = store.listStateVersions('rel:default:alice').map((v) => JSON.parse(v.diff_json))
  assert.ok(diffs.some((diff) => diff.before === '旧结论' && diff.after === row.summary && diff.template === 'all_support'))

  // clear-review ("先这样"): only the flag changes, summary/version untouched.
  store.db.prepare('UPDATE relationships SET review_needed = 1, review_note = ? WHERE id = ?').run('存在不同说法，待确认', 'rel:default:alice')
  const cleared = clearRelationshipReview(store, 'rel:default:alice', { actor: 'owner', now: NOW + 1000 })
  assert.equal(cleared.ok, true)
  const after = relationshipRow(store)
  assert.equal(after.review_needed, 0)
  assert.equal(after.summary, row.summary)
  assert.equal(after.version, 2)

  // Only one active independent evidence item -> rebuild refused.
  const f2 = setup(t)
  seedRelationship(f2.store, { summary: '一条依据的旧结论', evidenceRefs: ['episode:e1'] })
  addEvidenceRow(f2.store, { ref: 'episode:e1#1111', sourceKey: 'episode:e1', polarity: 'support' })
  const refused = rebuildRelationshipSummary(f2.store, 'rel:default:alice', { actor: 'owner', now: NOW })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'insufficient_evidence')
  assert.equal(relationshipRow(f2.store).summary, '一条依据的旧结论')
  assert.equal(relationshipRow(f2.store).version, 1)
})

test('recomputeRelationshipEvidence marks < 2 independent sources and never touches the summary', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '保持原样', evidenceRefs: ['episode:e1'] })
  addEvidenceRow(store, { ref: 'episode:e1#1111', sourceKey: 'episode:e1', polarity: 'support' })
  const result = recomputeRelationshipEvidence(store, 'rel:default:alice', { now: NOW, markReview: true })
  assert.equal(result.evidenceCount, 1)
  assert.equal(result.reviewNeeded, 1)
  assert.equal(result.reviewNote, RELATIONSHIP_REVIEW_NOTES.insufficient)
  const row = relationshipRow(store)
  assert.equal(row.summary, '保持原样')
  assert.equal(row.version, 1)
})

test('restore merge: tombstoned episode filters its evidence (bare or prefixed) and recomputes the count', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['episode:e0', 'episode:e1'] })
  store.db.prepare('UPDATE relationships SET evidence_count = 2 WHERE id = ?').run('rel:default:alice')
  addEvidenceRow(store, { ref: 'episode:e0#aaaa1111', sourceKey: 'episode:e0', polarity: 'support' })
  addEvidenceRow(store, { ref: 'episode:e1#bbbb2222', sourceKey: 'episode:e1', polarity: 'support' })
  const check = {
    isFiltered: (record) => (record.derived_from ?? []).includes('e1'),
    tombstones: [], revocations: [], ledgerSeq: 0,
  }
  const result = applyRestoreMerge(store, check)
  assert.equal((result.filtered.relationship_evidence ?? []).length, 1)
  assert.equal(result.relationshipEvidenceRecomputed, 1)
  const row = relationshipRow(store)
  assert.equal(row.evidence_count, 1)
  assert.equal(row.review_needed, 1)
  assert.equal(row.review_note, '依据不足')
  assert.equal(row.summary, '和 alice 相处轻松', 'restore never rolls the summary back')
  assert.equal(evidenceRows(store).length, 1)
  assert.equal(evidenceRows(store)[0].source_key, 'episode:e0')
})

test('v0.9 fix: a source recorded by a rejected batch is not counted as new again (>=2 new independent gate)', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '和 alice 相处轻松', evidenceRefs: ['e0'], reviewNeeded: 0, reviewNote: null })
  addEvidenceRow(store, { ref: 'e0', sourceKey: 'episode:e0' })
  const map = {
    e0: { kind: 'episode', sourceKeys: ['episode:e0'] },
    e1: { kind: 'diary', sourceKeys: ['episode:e1'] },
    e2: { kind: 'diary', sourceKeys: ['episode:e2'] },
    e3: { kind: 'diary', sourceKeys: ['episode:e3'] },
    e4: { kind: 'diary', sourceKeys: ['episode:e4'] },
  }
  const ctx = makeCtx(map)
  const lineage = makeLineage(map)
  const evalWithDb = (update) => evaluateRelationshipUpdate(update, {
    subjectId: 'default', relationships: [relationshipRow(store)], ctx, lineage, nowMs: NOW, db: store.db,
  })

  // Step 1: one new independent source -> rejected, yet the evidence row is
  // recorded so a later run can reach the threshold.
  const d1 = evalWithDb({ target: 'alice', summary: '和 alice 很熟', change: 'update', evidence: ['e1'] })
  assert.equal(d1.decision.action, 'rejected')
  assert.equal(d1.decision.reason, 'insufficient_new_evidence')
  upsert(store, { decision: d1.decision, evidence: resolveEvidenceList(['e1'], ctx).valid })
  assert.equal(evidenceRows(store).length, 2, 'rejected batch still records its evidence row')

  // Step 2: the same recorded e1 plus one truly new e2 is still exactly ONE
  // new source -> rejected, never "updated".
  const d2 = evalWithDb({ target: 'alice', summary: '和 alice 很熟', change: 'update', evidence: ['e1', 'e2'] })
  assert.equal(d2.decision.action, 'rejected')
  assert.equal(d2.decision.reason, 'insufficient_new_evidence')
  assert.deepEqual(d2.decision.newEvidenceKeys, ['episode:e2'])
  upsert(store, { decision: d2.decision, evidence: resolveEvidenceList(['e1', 'e2'], ctx).valid })
  const row = relationshipRow(store)
  assert.equal(row.summary, '和 alice 相处轻松', 'summary must survive repeated single-new batches')
  assert.equal(row.version, 1)

  // evidence_only path uses the same key set: recorded e1 is not new; e3 is.
  const d3 = evalWithDb({ target: 'alice', change: 'evidence_only', evidence: ['e1', 'e3'] })
  assert.equal(d3.decision.action, 'evidence_only')
  assert.deepEqual(d3.decision.newEvidenceKeys, ['episode:e3'])

  // Two truly new independent sources still pass the gate.
  const d4 = evalWithDb({ target: 'alice', summary: '和 alice 很熟', change: 'update', evidence: ['e1', 'e2', 'e3', 'e4'] })
  assert.equal(d4.decision.action, 'updated')
  assert.deepEqual(d4.decision.newEvidenceKeys, ['episode:e3', 'episode:e4'])
})
