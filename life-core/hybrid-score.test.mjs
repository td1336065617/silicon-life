/**
 * v0.8 batch 3 — FR-22 hybrid-v1 pure scoring: frozen constants, cosine,
 * normalizeRrf, trust/recency/importance, exact-token hard floor and
 * vecSearch content_hash revalidation.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { contentHash } from './text-index.mjs'
import {
  SCORING_HYBRID_V1, cosine, normalizeRrf, hybridRank, trustValue, recencyFrom,
  lexicalOverlap, exactHitKeys, hitKey, parseKey, vecSearch,
} from './hybrid-retrieval.mjs'

test('SCORING_HYBRID_V1 is frozen and equals hybrid-v1', () => {
  assert.equal(Object.isFrozen(SCORING_HYBRID_V1), true)
  assert.deepEqual({ ...SCORING_HYBRID_V1 }, {
    version: 'hybrid-v1',
    relNorm: 0.60,
    recency: 0.12,
    importance: 0.13,
    trust: 0.15,
    rrfK: 60,
    topK: 20,
    recencyHalfLifeDays: 30,
  })
  const sum = SCORING_HYBRID_V1.relNorm + SCORING_HYBRID_V1.recency
    + SCORING_HYBRID_V1.importance + SCORING_HYBRID_V1.trust
  assert.ok(Math.abs(sum - 1) < 1e-12, 'weights must sum to 1')
})

test('cosine: length mismatch is NaN, zero vector is 0, identical is 1', () => {
  assert.ok(Number.isNaN(cosine([1], [1, 2])))
  assert.equal(cosine([0, 0], [1, 2]), 0)
  assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-12)
  assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-12)
  assert.ok(Math.abs(cosine([1, 0], [-1, 0]) + 1) < 1e-12)
  assert.ok(Number.isNaN(cosine([NaN, 0], [1, 0])))
})

test('normalizeRrf: normalized to [0,1] (single route rank1=1, two routes both rank1=1, missing route 0)', () => {
  const twoBoth = normalizeRrf({
    ftsRanks: new Map([['episode:a', 1]]),
    vecRanks: new Map([['episode:a', 1]]),
    activeRoutes: 2,
  })
  assert.ok(Math.abs(twoBoth.get('episode:a') - 1) < 1e-12)

  const single = normalizeRrf({
    ftsRanks: new Map([['episode:b', 1]]),
    vecRanks: new Map(),
    activeRoutes: 1,
  })
  assert.ok(Math.abs(single.get('episode:b') - 1) < 1e-12)

  const missingRoute = normalizeRrf({
    ftsRanks: new Map([['episode:c', 1]]),
    vecRanks: new Map(),
    activeRoutes: 2,
  })
  assert.ok(Math.abs(missingRoute.get('episode:c') - 0.5) < 1e-12, 'one of two routes at rank1 = 0.5')

  const mixed = normalizeRrf({
    ftsRanks: new Map([['episode:d', 2]]),
    vecRanks: new Map([['episode:d', 1]]),
    activeRoutes: 2,
    k: 60,
  })
  const expected = (1 / 62 + 1 / 61) / (2 / 61)
  assert.ok(Math.abs(mixed.get('episode:d') - expected) < 1e-12)

  const none = normalizeRrf({ ftsRanks: new Map(), vecRanks: new Map(), activeRoutes: 0 })
  assert.equal(none.size, 0)
  const emptyRoutes = normalizeRrf({
    ftsRanks: new Map([['episode:e', 1]]),
    vecRanks: new Map(), activeRoutes: 0,
  })
  assert.equal(emptyRoutes.get('episode:e'), 0)

  // Clamped: never above 1.
  const clamped = normalizeRrf({
    ftsRanks: new Map([['episode:f', 1]]),
    vecRanks: new Map([['episode:f', 1]]),
    activeRoutes: 1,
  })
  assert.equal(clamped.get('episode:f'), 1)
})

test('trust mapping and recency half-life (30 days, last_recalled_at preferred)', () => {
  assert.equal(trustValue('trusted_user'), 1.0)
  assert.equal(trustValue('derived'), 0.75)
  assert.equal(trustValue('untrusted'), 0.25)
  assert.equal(trustValue(undefined), 0.75)
  assert.equal(trustValue('weird'), 0.75)

  const now = 1_000_000_000_000
  assert.equal(recencyFrom({ created_at: now }, now), 1)
  const thirtyDaysAgo = now - 30 * 86_400_000
  assert.ok(Math.abs(recencyFrom({ created_at: thirtyDaysAgo }, now) - 0.5) < 1e-9)
  const sixtyDaysAgo = now - 60 * 86_400_000
  assert.ok(Math.abs(recencyFrom({ created_at: sixtyDaysAgo }, now) - 0.25) < 1e-9)
  // last_recalled_at wins over updated_at / created_at.
  assert.equal(recencyFrom({ created_at: 0, updated_at: 0, last_recalled_at: now }, now), 1)
  assert.equal(recencyFrom({}, now), 0)
})

test('hybridScore uses the frozen formula after relNorm normalization', () => {
  const now = 1_000_000_000_000
  const ranked = hybridRank({
    ftsHits: [{ id: 'e1', source_kind: 'episode', content: 'apple', rank: 1 }],
    vecHits: [{ owner_type: 'episode', owner_id: 'e1', score: 0.5, rank: 2 }],
    activeRoutes: 2,
    exactKeys: new Set(),
    now,
    query: 'apple',
    metaOf: () => ({ created_at: now, importance: 0.4, trust: 'trusted_user' }),
  })
  assert.equal(ranked.length, 1)
  const row = ranked[0]
  const relNorm = (1 / 61 + 1 / 62) / (2 / 61)
  assert.ok(Math.abs(row.relNorm - relNorm) < 1e-12)
  assert.ok(Math.abs(row.recency - 1) < 1e-12)
  assert.ok(Math.abs(row.importance - 0.4) < 1e-12)
  assert.ok(Math.abs(row.trust - 1.0) < 1e-12)
  const expected = 0.60 * relNorm + 0.12 * 1 + 0.13 * 0.4 + 0.15 * 1.0
  assert.ok(Math.abs(row.hybridScore - expected) < 1e-12)
  assert.equal(row.semanticScore, 0.5)
  assert.equal(row.exact, false)
  assert.deepEqual(row.routes, { fts: true, vector: true })
  assert.equal(row.rank, 1)
  // Negative cosine is clipped to 0 semanticScore.
  const neg = hybridRank({
    vecHits: [{ owner_type: 'episode', owner_id: 'e2', score: -0.4, rank: 1 }],
    activeRoutes: 1, now, metaOf: () => ({}),
  })
  assert.equal(neg[0].semanticScore, 0)
})

test('exact-token hard floor: relNorm=1 and exact hit stays before high-recency/importance/trust hits', () => {
  const now = 1_000_000_000_000
  const old = now - 365 * 86_400_000
  const ftsHits = [
    { id: 'generic', source_kind: 'episode', content: '超时设置相关说明', rank: 1 },
    { id: 'exact', source_kind: 'episode', content: '出现 E_CONFIG_TIMEOUT 时先看配置', rank: 2 },
  ]
  const vecHits = [
    { owner_type: 'episode', owner_id: 'generic', score: 0.99, rank: 1 },
  ]
  const exactKeys = exactHitKeys('E_CONFIG_TIMEOUT', ftsHits)
  assert.deepEqual([...exactKeys], ['episode:exact'])
  const ranked = hybridRank({
    ftsHits, vecHits, activeRoutes: 2, exactKeys, now, query: 'E_CONFIG_TIMEOUT',
    metaOf: (key) => (key === 'episode:exact'
      ? { created_at: old, importance: 0, trust: 'untrusted' }
      : { created_at: now, importance: 1, trust: 'trusted_user' }),
  })
  assert.equal(ranked[0].key, 'episode:exact', 'exact hit must be ranked first')
  assert.equal(ranked[0].exact, true)
  assert.equal(ranked[0].relNorm, 1)
  assert.equal(ranked[1].key, 'episode:generic')
  assert.equal(ranked[1].exact, false)
  assert.ok(ranked[0].hybridScore < ranked[1].hybridScore, 'non-exact hit can have a higher raw hybridScore yet stay behind')

  // A key in exactKeys that is not an FTS hit never gets the floor.
  const noFts = hybridRank({
    ftsHits: [], vecHits: [{ owner_type: 'episode', owner_id: 'v1', score: 0.9, rank: 1 }],
    activeRoutes: 1, exactKeys: new Set(['episode:v1']), now,
  })
  assert.equal(noFts[0].exact, false)
  assert.equal(noFts[0].relNorm, 1) // single active route rank1
})

test('lexicalOverlap and key helpers', () => {
  assert.ok(lexicalOverlap('苹果很甜', '苹果很甜') > 0.5)
  assert.equal(lexicalOverlap('香蕉', '苹果'), 0)
  assert.equal(hitKey({ owner_type: 'memory_entry', owner_id: 'm1' }), 'entry:m1')
  assert.equal(hitKey({ source_kind: 'memory_entry', id: 'm2' }), 'entry:m2')
  assert.equal(hitKey({ source_kind: 'episode', id: 'e2' }), 'episode:e2')
  assert.deepEqual(parseKey('entry:m1'), { owner_type: 'memory_entry', owner_id: 'm1' })
  assert.deepEqual(parseKey('episode:e1'), { owner_type: 'episode', owner_id: 'e1' })
})

test('vecSearch: only fresh content_hash vectors of the matching model/dim count (correction invalidates)', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '旧正文 alpha', createdAt: 1000 })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '另一个正文 beta', createdAt: 1000 })
    const hash1 = contentHash('旧正文 alpha')
    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e1', model: 'm1', dim: 2, content_hash: hash1, vector: [1, 0] })
    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e2', model: 'm1', dim: 2, content_hash: contentHash('另一个正文 beta'), vector: [0.5, 0.5] })
    const hits = vecSearch(store, [1, 0], { model: 'm1', dim: 2, topK: 20, now: 2000 })
    assert.equal(hits.length, 2)
    assert.equal(hits[0].owner_id, 'e1')
    assert.equal(hits[0].rank, 1)
    assert.equal(hits[0].owner_type, 'episode')
    assert.ok(hits[0].score > hits[1].score)

    // Wrong model/dim never compares.
    assert.deepEqual(vecSearch(store, [1, 0], { model: 'm2', dim: 2 }), [])
    assert.deepEqual(vecSearch(store, [1, 0, 0], { model: 'm1', dim: 2 }), [], 'query dim mismatch')
    assert.deepEqual(vecSearch(store, [1, 0], { model: 'm1', dim: 3 }), [])

    // Correction: canonical text changes -> stored hash no longer matches.
    store.db.prepare('UPDATE episodes SET content = ? WHERE id = ?').run('纠正后的正文 gamma', 'e1')
    const afterCorrection = vecSearch(store, [1, 0], { model: 'm1', dim: 2 })
    assert.deepEqual(afterCorrection.map((hit) => hit.owner_id), ['e2'])

    // Re-embedding with the new hash restores the semantic hit.
    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e1', model: 'm1', dim: 2, content_hash: contentHash('纠正后的正文 gamma'), vector: [1, 0] })
    const restored = vecSearch(store, [1, 0], { model: 'm1', dim: 2 })
    assert.equal(restored[0].owner_id, 'e1')

    // A vector-only row for a deleted episode is never returned.
    store.deleteEpisode('e2')
    assert.deepEqual(vecSearch(store, [1, 0], { model: 'm1', dim: 2 }).map((hit) => hit.owner_id), ['e1'])
  } finally {
    store.close()
  }
})
