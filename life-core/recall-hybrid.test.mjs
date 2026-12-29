/**
 * v0.8 batch 3 — FR-22 / C-15: core.recall hybrid path, deadline degradation,
 * correction invalidation + re-embed recovery, exact-token floor, gate
 * semanticScore and recall trace v3 (with old v2 rows readable).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { backfillEmbeddings } from './embeddings.mjs'
import { contentHash } from './text-index.mjs'
import { createEnvelope, gateCandidates } from './trust-gate.mjs'
import {
  TRACE_VERSION, validateTrace, createRecallTraceStore,
} from './recall-trace.mjs'

function mappingEmbedder(mapText, { model = 'fake', dim = 4 } = {}) {
  const vec = (text) => Float32Array.from(mapText(String(text)))
  return {
    model, dim, timeoutMs: 50,
    async embed(texts) { return texts.map((text) => vec(text)) },
    async embedOne(text) { return vec(text) },
  }
}

function addEpisode(store, id, content, extra = {}) {
  store.appendEpisode({ id, subjectId: 'default', content, createdAt: extra.createdAt ?? 1000, ...extra })
}

test('semantic hit without lexical overlap: vector route + semanticScore in the result', async () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    addEpisode(store, 'e1', '把重要任务一直推到截止前一晚才动手')
    addEpisode(store, 'e2', '今天天气不错适合散步')
    addEpisode(store, 'e3', '我养了一只橘猫它怕吸尘器')
    const embedder = mappingEmbedder((text) => {
      if (text.includes('推到') || text.includes('迟迟')) return [1, 0, 0, 0]
      if (text.includes('天气') || text.includes('散步')) return [0, 0, 1, 0]
      if (text.includes('猫') || text.includes('吸尘器')) return [0, 0, 0, 1]
      return [0, 0, 0.7, 0.7]
    })
    const backfill = await backfillEmbeddings(store, { client: embedder, now: () => 1000 })
    assert.equal(backfill.switched, true)

    const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 1000 })
    const query = '那个总让我迟迟不肯开工的毛病'
    const hits = await core.recall(query, { budget: 5, now: 5000, deadlineMs: 1000 })
    assert.equal(hits.length, 1, 'only the semantic neighbour is returned')
    const hit = hits[0]
    assert.equal(hit.id, 'e1')
    assert.equal(hit.source_kind, 'episode')
    assert.equal(hit.routes.fts, false, 'no lexical overlap')
    assert.equal(hit.routes.vector, true)
    assert.ok(hit.semanticScore > 0.9)
    assert.equal(hit.exact, false)
    assert.ok(hit.relNorm > 0 && hit.relNorm <= 0.5 + 1e-9)
    assert.equal(hit.degrade, null)
    assert.equal(hit.hybridVersion, 'hybrid-v1')
    assert.equal(typeof hit.lexicalScore, 'number')
    assert.equal(hit.activeRoutes.vector, true)
    assert.equal(hit.content, '把重要任务一直推到截止前一晚才动手')
    assert.ok(hit.role === null || typeof hit.role === 'string')
    assert.ok(Number.isFinite(hit.score))
  } finally {
    store.close()
  }
})

test('exact-token query: FTS hit keeps relNorm=1.0 and exact=true even when the vector route is unavailable', async () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    addEpisode(store, 'e-exact', '服务日志里出现 E_CONFIG_TIMEOUT 时，先看 app.config.json 的超时配置。')
    addEpisode(store, 'e-other', '今天去超市买了苹果。')
    const embedder = mappingEmbedder(() => [1, 0, 0, 0])
    // fresh store: embedding_meta is disabled -> no_index, vector route off.
    const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 1000 })
    const hits = await core.recall('E_CONFIG_TIMEOUT', { budget: 5, now: 5000, deadlineMs: 1000 })
    assert.ok(hits.length >= 1)
    assert.equal(hits[0].id, 'e-exact')
    assert.equal(hits[0].exact, true)
    assert.equal(hits[0].relNorm, 1, 'exact token floor forces relNorm=1.0')
    // v2.23.0: no vector hit is `null` (not 0) so impressionFor takes the
    // FTS-only conservative tier branch instead of calling everything uncertain.
    assert.equal(hits[0].semanticScore, null, 'no vector hit -> semanticScore null')
    assert.equal(hits[0].degrade, 'no_index')
    assert.equal(hits[0].routes.fts, true)
    assert.equal(hits[0].routes.vector, false)
  } finally {
    store.close()
  }
})

test('deadline: a hung embedder degrades to FTS within recallDeadlineMs, no dangling rejection', async () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    addEpisode(store, 'e1', 'apple one')
    addEpisode(store, 'e2', 'apple two')
    const healthy = mappingEmbedder(() => [1, 0, 0, 0])
    await backfillEmbeddings(store, { client: healthy, now: () => 1000 })
    const hung = mappingEmbedder(() => [1, 0, 0, 0])
    hung.embedOne = () => new Promise(() => {})
    hung.embed = () => new Promise(() => {})
    const core = new LifeCore(store, DeterministicModel, { embedder: hung, recallDeadlineMs: 100 })
    const started = Date.now()
    const hits = await core.recall('apple', { budget: 5, now: 5000, deadlineMs: 100 })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 900, `deadline must return promptly (took ${elapsed}ms)`)
    assert.ok(hits.length >= 1, 'FTS results are returned before the deadline')
    assert.equal(hits[0].degrade, 'deadline')
    assert.equal(hits[0].activeRoutes.vector, false)
    assert.equal(hits[0].routes.vector, false)
    assert.equal(hits[0].routes.fts, true)
    // Give a late reject a chance to surface as unhandled if it were not swallowed.
    await new Promise((resolve) => setTimeout(resolve, 30))
  } finally {
    store.close()
  }
})

test('degrade codes: embed_unavailable / no_index / rebuild_required / rebuilding never throw', async () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    addEpisode(store, 'e1', 'apple one')
    const embedder = mappingEmbedder(() => [1, 0, 0, 0])

    const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 500 })
    // Fresh store meta disabled -> no_index.
    let hits = await core.recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, 'no_index')

    // meta ready but zero vectors -> no_index.
    store.setEmbeddingMeta({ model_id: 'fake', dim: 4, status: 'ready' })
    hits = await core.recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, 'no_index')

    await backfillEmbeddings(store, { client: embedder, now: () => 1000 })
    hits = await core.recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, null)
    assert.equal(hits[0].activeRoutes.vector, true)

    // embedder failure -> embed_unavailable.
    const failing = mappingEmbedder(() => [1, 0, 0, 0])
    failing.embedOne = async () => { throw new Error('connection refused') }
    new LifeCore(store, DeterministicModel, { embedder: failing, recallDeadlineMs: 500 })
    hits = await new LifeCore(store, DeterministicModel, { embedder: failing, recallDeadlineMs: 500 })
      .recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, 'embed_unavailable')
    assert.ok(hits.length >= 1)

    // model/dim mismatch -> rebuild_required, old vectors are not mixed in.
    const otherModel = mappingEmbedder(() => [1, 0, 0, 0], { model: 'other-model', dim: 4 })
    hits = await new LifeCore(store, DeterministicModel, { embedder: otherModel, recallDeadlineMs: 500 })
      .recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, 'rebuild_required')
    assert.equal(hits[0].routes.vector, false)

    store.setEmbeddingMeta({ status: 'rebuilding' })
    hits = await core.recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, 'rebuilding')
    store.setEmbeddingMeta({ status: 'rebuild_required' })
    hits = await core.recall('apple', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits[0].degrade, 'rebuild_required')
  } finally {
    store.close()
  }
})

test('correction: stale content_hash vector does not hit; re-embedding restores the semantic hit', async () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    addEpisode(store, 'e1', '苹果很甜')
    const embedder = mappingEmbedder((text) => {
      if (text.includes('苹果')) return [1, 0, 0, 0]
      if (text.includes('橘子')) return [0.9, 0.1, 0, 0]
      if (text.includes('酸味')) return [1, 0, 0, 0]
      return [0, 0, 1, 0]
    })
    await backfillEmbeddings(store, { client: embedder, now: () => 1000 })
    const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 500 })

    // Correct the canonical text without re-embedding.
    store.db.prepare('UPDATE episodes SET content = ? WHERE id = ?').run('橘子很酸', 'e1')
    let hits = await core.recall('酸味', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.deepEqual(hits, [], 'the old vector bound to the old content_hash must not hit')

    // Re-embed: the stale row is rewritten with the new content hash.
    const again = await backfillEmbeddings(store, { client: embedder, now: () => 2000 })
    assert.equal(again.embedded, 1)
    assert.equal(again.switched, true)
    hits = await core.recall('酸味', { budget: 5, now: 5000, deadlineMs: 500 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, 'e1')
    assert.equal(hits[0].routes.vector, true)
    assert.equal(hits[0].routes.fts, false)
    assert.ok(hits[0].semanticScore > 0.9)
  } finally {
    store.close()
  }
})

test('gateCandidates: semanticScore relevance (exact=1, max(lexical, semantic*0.8)) and legacy behavior unchanged', () => {
  const envelope = (content) => createEnvelope({
    id: `recall:${content}`,
    content_ref: content,
    content,
    origin_type: 'user_direct',
    trust_level: 'trusted_user',
    sensitivity: 'normal',
    scope: 'local',
    relationship_scope: 'owner',
  })
  const base = { cue: '苹果', scope: 'local', relationshipScope: 'owner', maxItems: 5, maxChars: 2000, maxTokens: 2000 }

  const semantic = gateCandidates([{
    id: 'a', content: '橘子', envelope: envelope('橘子'),
    semanticScore: 0.9, lexicalScore: 0.1, exact: false,
  }], base)
  assert.equal(semantic.selected.length, 1)
  assert.ok(Math.abs(semantic.selected[0].relevance - 0.72) < 1e-12, 'max(0.1, 0.9*0.8)=0.72')

  const exact = gateCandidates([{
    id: 'b', content: '橘子', envelope: envelope('橘子'),
    semanticScore: 0.1, lexicalScore: 0.1, exact: true,
  }], base)
  assert.equal(exact.selected[0].relevance, 1)

  // No semanticScore -> legacy token overlap (cue 苹果 vs content 苹果很甜 = 1).
  const legacy = gateCandidates([{
    id: 'c', content: '苹果很甜', envelope: envelope('苹果很甜'), lexicalScore: 0.01,
  }], base)
  assert.equal(legacy.selected[0].relevance, 1, 'lexicalScore alone must not change legacy relevance')

  // No semanticScore and no overlap -> old 0.
  const legacyZero = gateCandidates([{
    id: 'd', content: '橘子', envelope: envelope('橘子'), lexicalScore: 0.99,
  }], base)
  assert.equal(legacyZero.selected[0].relevance, 0)
})

test('config: LIFE_RECALL_TOP_K / LIFE_EMBED_MIN_SIM are read, invalid values fall back to defaults', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const prevTopK = process.env.LIFE_RECALL_TOP_K
    const prevMinSim = process.env.LIFE_EMBED_MIN_SIM
    try {
      process.env.LIFE_RECALL_TOP_K = 'not-a-number'
      process.env.LIFE_EMBED_MIN_SIM = 'not-a-number'
      const fallback = new LifeCore(store, DeterministicModel)
      assert.equal(fallback.recallTopK, 20)
      assert.equal(fallback.embedMinSim, 0.45)

      process.env.LIFE_RECALL_TOP_K = '4'
      process.env.LIFE_EMBED_MIN_SIM = '0.8'
      const configured = new LifeCore(store, DeterministicModel)
      assert.equal(configured.recallTopK, 4)
      assert.equal(configured.embedMinSim, 0.8)
      // Explicit options win over env.
      const explicit = new LifeCore(store, DeterministicModel, { recallTopK: 3, embedMinSim: 0.2 })
      assert.equal(explicit.recallTopK, 3)
      assert.equal(explicit.embedMinSim, 0.2)
    } finally {
      if (prevTopK === undefined) delete process.env.LIFE_RECALL_TOP_K
      else process.env.LIFE_RECALL_TOP_K = prevTopK
      if (prevMinSim === undefined) delete process.env.LIFE_EMBED_MIN_SIM
      else process.env.LIFE_EMBED_MIN_SIM = prevMinSim
    }
  } finally {
    store.close()
  }
})

test('recall trace v3: turn_key/routes/degrade/candidate scores validate; v2 rows still read', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const traceStore = createRecallTraceStore(store)
    const env = createEnvelope({
      id: 'recall:m1', content_ref: 'm1', content: '青柠护手霜',
      origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal',
      scope: 'local', relationship_scope: 'owner',
    })
    const saved = traceStore.save({
      id: 'recall:sess:1', subjectId: 'default', sessionId: 'sess', turnId: '1',
      turnKey: 'sess:1',
      cue: '护手霜',
      routes: { fts: true, vector: true, exact: false },
      degrade: null,
      hits: { fts: ['m1'], vector: ['m1'] },
      hybridVersion: 'hybrid-v1',
      scores: { hybridVersion: 'hybrid-v1', relNorm: 0.75, recency: 1, importance: 0.8, trust: 1, hybridScore: 0.9 },
      checked: [{
        id: 'm1', score: 0.9, tokens: 10, source_kind: 'memory_entry',
        relNorm: 0.75, semanticScore: 0.88, exact: false, lexicalScore: 0.2,
        hybridScore: 0.9, recency: 0.9, importance: 0.8, trust: 'trusted_user',
        routes: { fts: true, vector: true }, hybridVersion: 'hybrid-v1',
      }],
      selected: [{ id: 'm1', sourceEnvelope: env }],
      injected: [{ id: 'm1', sourceEnvelope: env }],
      reason: 'injected',
      budget: { maxItems: 3, maxTokens: 800 },
    })
    assert.equal(saved.trace.traceVersion, TRACE_VERSION)
    // v0.9 batch 4 (C-15 v4): the trace version is 4; v3 rows stay readable.
    assert.equal(TRACE_VERSION, 5)
    const loaded = traceStore.get('recall:sess:1')
    assert.equal(loaded.turn_key, 'sess:1')
    assert.deepEqual(loaded.routes, { fts: true, vector: true, exact: false })
    assert.equal(loaded.degrade, null)
    assert.deepEqual(loaded.hits, { fts: ['m1'], vector: ['m1'] })
    const checked = loaded.checked.find((entry) => entry.id === 'm1')
    assert.equal(checked.source_kind, 'memory_entry')
    assert.equal(checked.relNorm, 0.75)
    assert.equal(checked.semanticScore, 0.88)
    assert.equal(checked.exact, false)
    assert.equal(validateTrace(loaded).ok, true, JSON.stringify(validateTrace(loaded).errors))

    // degrade accepts the documented codes.
    const degraded = createRecallTraceStore(store).save({
      id: 'recall:sess:2', sessionId: 'sess', turnId: '2', turnKey: 'sess:2',
      cue: 'x', degrade: 'deadline', routes: { fts: true, vector: false, exact: false },
      budget: 3,
    }).trace
    assert.equal(degraded.degrade, 'deadline')
    assert.equal(validateTrace(degraded).ok, true)

    // Old v2 trace_json row: readable through get(), upgraded without throwing.
    store.addRecallTrace({
      id: 'old-v2', sessionId: 's', turnId: '1', cue: ['old cue'], candidateIds: ['e1'],
      selectedIds: [], injectedIds: [], reason: 'no_hit', budget: 5, latencyMs: 2, createdAt: 1000,
    })
    const v2 = {
      traceVersion: 2, id: 'old-v2', sessionId: 's', turnId: '1', epoch: 1, createdAt: 1000,
      cue: { summary: 'old cue', terms: ['old cue'], entities: [], times: [], relations: [], unresolved: [] },
      budget: { maxItems: 5, maxTokens: null }, checked: [{ id: 'e1', score: 1 }],
      selected: [], suppressed: [], injected: [], referenced: [], used: [],
      rejections: [], ignored: [], reason: 'no_hit', degraded: false, notes: [],
    }
    store.db.prepare('UPDATE recall_traces SET trace_json = ? WHERE id = ?').run(JSON.stringify(v2), 'old-v2')
    const old = traceStore.get('old-v2')
    assert.ok(old, 'v2 row must remain readable')
    assert.equal(old.id, 'old-v2')
    assert.equal(old.traceVersion, TRACE_VERSION)
    assert.equal(old.checked.some((entry) => entry.id === 'e1'), true)
    assert.deepEqual(old.routes, { fts: false, vector: false, exact: false })
    assert.equal(old.turn_key, null)
    assert.equal(old.degrade, null)
    // A raw v2 object fails v3 validation explicitly (not silently).
    assert.equal(validateTrace(v2).ok, false)
  } finally {
    store.close()
  }
})
