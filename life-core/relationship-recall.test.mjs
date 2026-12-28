/**
 * v2.7.0 关系进召回：证据 key 归一、target 命中、关系块行、召回 +0.08 加分并重排。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { backfillEmbeddings } from './embeddings.mjs'
import {
  normalizeRelationshipEvidenceKey, listRelationshipTerms, matchRelationshipTargets,
  relationshipRecallFor, relationshipLines, RELATIONSHIP_RECALL,
} from './relationship-recall.mjs'

function mappingEmbedder() {
  const vec = () => Float32Array.from([0.5, 0.5, 0.5, 0.5])
  return {
    model: 'fake', dim: 4, timeoutMs: 50,
    async embed(texts) { return texts.map(() => vec()) },
    async embedOne() { return vec() },
  }
}

function seedRelationship(store, { id = 'rel-1', target = '小明', summary = '小明：近来更像是在往近处走（依据 2 条）', refs = ['episode:e1'] } = {}) {
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, ?, ?, ?, '[]', ?, ?, 0, NULL, 2)`)
    .run(id, 'default', target, summary, 2000, refs.length)
  for (const [index, ref] of refs.entries()) {
    store.db.prepare(`INSERT INTO relationship_evidence (id, subject_id, relationship_id, evidence_kind, evidence_ref, source_key, polarity, observed_at, state, created_at)
      VALUES (?, 'default', ?, 'episode', ?, ?, 'support', ?, 'active', ?)`)
      .run(`ev-${id}-${index}`, id, ref, `k-${id}-${index}`, 1000, 1000)
  }
}

function newStore() {
  const store = new LifeStore(':memory:', { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return store
}

test('evidence key normalization + target match + lines', () => {
  assert.equal(normalizeRelationshipEvidenceKey('episode:e1'), 'episode:e1')
  assert.equal(normalizeRelationshipEvidenceKey('memory_entry:entry-1'), 'entry:entry-1')
  assert.equal(normalizeRelationshipEvidenceKey('entry:entry-2'), 'entry:entry-2')
  assert.equal(normalizeRelationshipEvidenceKey('e1'), 'episode:e1')
  assert.equal(normalizeRelationshipEvidenceKey('episode:e1#abcd1234'), 'episode:e1', 'v2.13.0 P1: strip #hash suffix')
  assert.equal(normalizeRelationshipEvidenceKey('memory_entry:entry-1#deadbeef'), 'entry:entry-1')
  assert.equal(normalizeRelationshipEvidenceKey('e1#abcd1234'), 'episode:e1')
  assert.equal(normalizeRelationshipEvidenceKey('episode:#abcd1234'), null)
  assert.equal(normalizeRelationshipEvidenceKey('  '), null)

  const terms = [
    { id: 'r1', target: '小明', summary: '小明：近来更像是在往近处走（依据 2 条）' },
    { id: 'r2', target: 'Alice', summary: null },
    { id: 'r3', target: '小', summary: null },
  ]
  assert.deepEqual(matchRelationshipTargets('最近小明怎么样', terms).map((t) => t.id), ['r1'])
  assert.deepEqual(matchRelationshipTargets('和 alice 聊过', terms).map((t) => t.id), ['r2'], 'case-insensitive')
  assert.deepEqual(matchRelationshipTargets('小', terms), [], 'single-char targets are ignored')
  assert.deepEqual(matchRelationshipTargets('', terms), [])
  assert.deepEqual(relationshipLines(terms.slice(0, 1)), ['小明：近来更像是在往近处走（依据 2 条）'])
  assert.deepEqual(relationshipLines([{ target: '无人摘要' }]), ['无人摘要'], 'no summary → target only')
})

test('relationshipRecallFor: only matches when the query names the target; keys come from active evidence', () => {
  const store = newStore()
  try {
    seedRelationship(store)
    assert.equal(relationshipRecallFor({ db: store.db, subjectId: 'default', query: '今天天气' }), null)
    const hit = relationshipRecallFor({ db: store.db, subjectId: 'default', query: '小明最近在忙什么' })
    assert.ok(hit)
    assert.equal(hit.boost, RELATIONSHIP_RECALL.boost)
    assert.equal(hit.keyTargets.get('episode:e1'), '小明')
    assert.equal(hit.terms.length, 1)
    assert.equal(listRelationshipTerms(store.db, 'default')[0].summary.includes('小明'), true)
  } finally { store.close() }
})

test('recall: naming the relationship target boosts its evidence episode and tags it', async () => {
  const store = newStore()
  try {
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '小明说周末带我去他常去的那家面馆', createdAt: 1000 })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '周末随便走走看看也好', createdAt: 1000 })
    store.appendEpisode({ id: 'e3', subjectId: 'default', content: '小明上周借了我一本书', createdAt: 1000 })
    const embedder = mappingEmbedder()
    await backfillEmbeddings(store, { client: embedder, now: () => 1000 })
    const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 1000 })
    const query = '小明最近在忙什么'
    const before = await core.recall(query, { budget: 5, now: 5000, deadlineMs: 1000 })
    assert.ok(before.some((h) => h.id === 'e1'))
    const beforeE1 = before.find((h) => h.id === 'e1')

    seedRelationship(store, { refs: ['episode:e1#abcd1234'] }) // real-service form, not hand-seeded bare id
    const after = await core.recall(query, { budget: 5, now: 5000, deadlineMs: 1000 })
    const afterE1 = after.find((h) => h.id === 'e1')
    assert.ok(afterE1, 'e1 still recalled')
    assert.ok(Math.abs((afterE1.score - beforeE1.score) - RELATIONSHIP_RECALL.boost) < 1e-9, 'evidence episode gains exactly the boost')
    assert.equal(afterE1.relationshipTarget, '小明')
    const other = after.find((h) => h.id === 'e2')
    assert.ok(other, 'e2 is in the result set (unconditional)');
    assert.equal(other.relationshipTarget, undefined, 'non-evidence hit is untouched')
    assert.equal(after.find((h) => h.id === 'e3').relationshipTarget, undefined, 'other 小明 episode is not evidence')

    const plain = await core.recall('今天天气怎么样', { budget: 5, now: 5000, deadlineMs: 1000 })
    assert.equal(plain.some((h) => h.relationshipTarget), false, 'no target in query → no boost')
  } finally { store.close() }
})


test('relationshipRecallFor: a matched relationship with no active evidence still matches but yields no keys', () => {
  const store = newStore()
  try {
    seedRelationship(store, { refs: [] })
    const hit = relationshipRecallFor({ db: store.db, subjectId: 'default', query: '小明最近在忙什么' })
    assert.ok(hit, 'the target still matches the query')
    assert.equal(hit.terms.length, 1)
    assert.equal(hit.keyTargets.size, 0, 'no evidence rows → no boost keys')
    assert.equal(hit.boost, RELATIONSHIP_RECALL.boost)
  } finally { store.close() }
})
