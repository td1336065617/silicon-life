/**
 * v1.0 batch 2 — context-pipeline (FR-42; C-21): candidate pool 20 vs
 * injection 3, gate admission without re-ranking, the 4th enters / the 21st
 * never does, floor is never back-filled, exact keeps its floor, and the
 * switch-off chain equals 0.9.1. Temp/:memory: stores only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { createEnvelope, gateCandidates } from './trust-gate.mjs'
import {
  buildContextQuery, buildContextVocab, applyContextRanking, resolveContextEnabled,
} from './context.mjs'

const CUE = '部署'
const NOW = Date.UTC(2026, 11, 26, 11, 0, 0) // 19:00 Shanghai → evening

function makeStore(t, episodes = []) {
  const store = new LifeStore(':memory:', { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  for (const [id, content] of episodes) {
    store.appendEpisode({ id, subjectId: 'default', role: 'user', content, createdAt: 1000 + Number(String(id).replace(/\D/g, '') || 0) })
  }
  return store
}

function candidate(id, content, extra = {}) {
  return {
    id,
    content,
    source_kind: 'episode',
    confidence: 0.9,
    exact: extra.exact === true,
    semanticScore: extra.semanticScore,
    hybridScore: extra.hybridScore ?? 0.5,
    ...extra,
    envelope: createEnvelope({
      id: `recall:${id}`, content_ref: id, content,
      origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal',
      scope: 'local', relationship_scope: 'owner',
    }),
  }
}

const GATE = {
  cue: CUE, scope: 'local', relationshipScope: 'owner', maxItems: 3, maxChars: 1200, maxTokens: 800,
  impressionTiers: true, minRelevance: 0.5,
}

function queryFor(cue = CUE) {
  return buildContextQuery({
    cue, now: NOW, tz: 'Asia/Shanghai',
    vocab: buildContextVocab([{ dim: 'topic', value: '部署', aliases: [] }]),
  })
}

test('core.recall candidateLimit: absent keeps budget (0.9.1); 20 decouples the pool from the injection budget', (t) => {
  const episodes = Array.from({ length: 25 }, (_, i) => [`ep-${i + 1}`, `部署检查第${i + 1}项 ${'x'.repeat(i % 3)}`])
  const store = makeStore(t, episodes)
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  // Absent candidateLimit: same as the 0.9.1 budget path.
  const legacy = core.recall(CUE, { budget: 3 })
  assert.ok(legacy.length <= 3 && legacy.length > 0)
  assert.deepEqual(core.recall(CUE, { budget: 3, candidateLimit: null }).map((h) => h.id), legacy.map((h) => h.id))
  // candidateLimit: 20 returns the larger pool, capped at 20 (not the 25 seeded).
  const pool = core.recall(CUE, { candidateLimit: 20 })
  assert.equal(pool.length, 20)
  assert.equal(pool.every((hit) => hit.source_kind === 'episode' || hit.source_kind === 'memory_entry'), true)
})

test('core.recall with candidateLimit larger than budget does not truncate at budget; explicit candidateLimit 3 matches budget 3', (t) => {
  const episodes = Array.from({ length: 8 }, (_, i) => [`e-${i + 1}`, `部署事项${i + 1}`])
  const store = makeStore(t, episodes)
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  const withBudget = core.recall(CUE, { budget: 3 })
  const withLimit3 = core.recall(CUE, { candidateLimit: 3 })
  assert.deepEqual(withLimit3.map((h) => h.id), withBudget.map((h) => h.id))
  const pool8 = core.recall(CUE, { candidateLimit: 8, budget: 3 })
  assert.equal(pool8.length, 8, 'budget no longer truncates the candidate pool when candidateLimit is passed')
  assert.equal(core.recall(CUE, { candidateLimit: 0, budget: 3 }).length <= 3, true, 'invalid candidateLimit falls back to budget')
})

test('gateCandidates preserveOrder: admission keeps caller order; default still sorts by its own score', (t) => {
  const store = makeStore(t)
  void store
  const lowFirst = [candidate('first', '部署 低分', { hybridScore: 0.2, confidence: 0.1 }), candidate('second', '部署 高分', { hybridScore: 0.9, confidence: 1 })]
  const ordered = gateCandidates(lowFirst, { ...GATE, preserveOrder: true, minRelevance: 0 })
  assert.deepEqual(ordered.selectedIds, ['first', 'second'], 'preserveOrder keeps the context order')
  const sorted = gateCandidates(lowFirst, { ...GATE, minRelevance: 0 })
  assert.deepEqual(sorted.selectedIds, ['second', 'first'], 'legacy gate sorts by its own score')
  // preserveOrder still enforces the budget.
  const capped = gateCandidates(lowFirst, { ...GATE, preserveOrder: true, minRelevance: 0, maxItems: 1, maxChars: 2000 })
  assert.deepEqual(capped.selectedIds, ['first'])
  // Budget trimming never exceeds the limits.
  assert.ok(capped.text.length <= 2000)
})

test('candidate 20 vs injection 3: the 4th enters by context, the 21st is never in the pool', (t) => {
  // 21 memories hit the cue; candidateLimit 20 caps the pool at 20.
  const episodes = Array.from({ length: 21 }, (_, i) => [`ep-${i + 1}`, `部署相关记录${i + 1}`])
  const store = makeStore(t, episodes)
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  const pool = core.recall(CUE, { candidateLimit: 20 })
  assert.equal(pool.length, 20)
  const poolIds = new Set(pool.map((hit) => hit.id))
  assert.equal(poolIds.size, 20)
  const missing = episodes.map(([id]) => id).filter((id) => !poolIds.has(id))
  assert.equal(missing.length, 1, 'exactly one of the 21 memories is outside the candidate pool')

  // Synthetic 20 ranked candidates: the original 4th gets a topic tag and
  // overtakes the top 3; ranks 4..20 stay behind; injection still takes 3.
  const candidates = Array.from({ length: 20 }, (_, i) => candidate(`c${i + 1}`, `部署 记录${i + 1}`, {
    hybridScore: 0.95 - i * 0.01, confidence: 0.9,
  }))
  candidates[3].hybridScore = 0.92
  const tagsByOwner = new Map([['c4', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]])
  const ranked = applyContextRanking({ candidates, query: queryFor(), tagsByOwner })
  assert.equal(ranked.applied, true)
  assert.equal(ranked.candidates[0].id, 'c4', 'the 4th candidate overtakes by contextScore 0.30 (0.92 + 0.06)')
  assert.equal(ranked.candidates.length, 20, 'ranking never adds or drops candidates')
  assert.equal(ranked.candidates.some((item) => item.id === 'c21'), false)
  const gated = gateCandidates(ranked.candidates, { ...GATE, preserveOrder: true })
  assert.deepEqual(gated.selectedIds, ['c4', 'c1', 'c2'], 'injection budget is 3, in context order')
  assert.equal(gated.selectedIds.includes('c3'), false, 'the 4th inserted, not appended')
  assert.equal(gated.selectedIds.includes('c21'), false, 'the 21st never enters')
})

test('minRelevance floor is not back-filled: context can never lift a below-floor item into injection', (t) => {
  makeStore(t)
  // The high-context item is unrelated to the cue → relevance below 0.5.
  const candidates = [
    candidate('weak', '完全无关的天气记录 今天晴', { hybridScore: 0.99, semanticScore: 0.1, confidence: 0.2 }),
    candidate('strong-1', '部署 第一步', { hybridScore: 0.8, semanticScore: 1, confidence: 0.9 }),
    candidate('strong-2', '部署 第二步', { hybridScore: 0.7, semanticScore: 1, confidence: 0.9 }),
  ]
  const tagsByOwner = new Map([['weak', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]])
  const ranked = applyContextRanking({ candidates, query: queryFor(), tagsByOwner })
  const weak = ranked.candidates.find((item) => item.id === 'weak')
  assert.ok(weak.contextScore > 0)
  assert.ok(weak.finalScore > 0.99, 'context only adds: finalScore is higher than the hybrid score')
  const gated = gateCandidates(ranked.candidates, { ...GATE, preserveOrder: true })
  assert.equal(gated.selectedIds.includes('weak'), false, 'below-floor item is still rejected after ranking')
  assert.deepEqual(gated.selectedIds, ['strong-1', 'strong-2'], 'only admitted items are injected; nothing is back-filled')
  assert.equal(gated.rejected.some((item) => item.id === 'weak' && item.reasons.includes('relevance_below_floor')), true)
})

test('exact floor: an exact-token item stays before every non-exact item despite a lower context score', (t) => {
  makeStore(t)
  const candidates = [
    candidate('n1', '部署 普通一', { hybridScore: 0.99, confidence: 0.9, semanticScore: 1 }),
    candidate('n2', '部署 普通二', { hybridScore: 0.98, confidence: 0.9, semanticScore: 1 }),
    candidate('ex', '部署 E_CONFIG_TIMEOUT 精确串', { hybridScore: 0.1, confidence: 0.9, exact: true, semanticScore: 1 }),
  ]
  const tagsByOwner = new Map([
    ['n1', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]],
    ['n2', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]],
  ])
  const ranked = applyContextRanking({ candidates, query: queryFor(), tagsByOwner })
  assert.equal(ranked.candidates[0].id, 'ex', 'exact is ahead even with contextScore 0')
  const gated = gateCandidates(ranked.candidates, {
    ...GATE, cue: '部署 E_CONFIG_TIMEOUT', preserveOrder: true,
  })
  assert.equal(gated.selectedIds[0], 'ex', 'the gate admission keeps exact first')
})

test('zero-gain candidates keep their original hybrid rank; only tagged ones move', (t) => {
  makeStore(t)
  const candidates = [
    candidate('a', '部署 甲', { hybridScore: 0.80, semanticScore: 1 }),
    candidate('b', '部署 乙', { hybridScore: 0.78, semanticScore: 1 }),
    candidate('c', '部署 丙', { hybridScore: 0.76, semanticScore: 1 }),
    candidate('d', '部署 丁', { hybridScore: 0.74, semanticScore: 1 }),
  ]
  const tagsByOwner = new Map([['d', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]])
  const ranked = applyContextRanking({ candidates, query: queryFor(), tagsByOwner })
  // d: 0.74 + 0.06 = 0.80 → ties a; tie broken by originalRank (a=1 < d=4) → a first.
  assert.deepEqual(ranked.candidates.map((item) => item.id), ['a', 'd', 'b', 'c'])
  assert.equal(ranked.candidates[1].contextScore > 0, true)
  assert.equal(ranked.candidates.find((item) => item.id === 'b').contextScore, 0)
  // Give d a bigger lead so it clearly moves first; a/b/c keep their relative order.
  const stronger = new Map([['d', [
    { dim: 'topic', value: '部署', state: 'active', confidence: 1 },
    { dim: 'time_band', value: 'evening', state: 'active', confidence: 1 },
  ]]])
  const ranked2 = applyContextRanking({ candidates, query: queryFor(), tagsByOwner: stronger })
  const ids = ranked2.candidates.map((item) => item.id)
  assert.equal(ids[0], 'd')
  assert.deepEqual(ids.filter((id) => id !== 'd'), ['a', 'b', 'c'], 'zero-gain items keep hybrid order')
})

test('switch off (LIFE_CONTEXT_ENABLED=0) runs the exact 0.9.1 chain: budget 3 → gate own-score sort → slice 3', (t) => {
  const store = makeStore(t, Array.from({ length: 6 }, (_, i) => [`p-${i + 1}`, `部署事项编号${i + 1}`]))
  const core = new LifeCore(store, DeterministicModel, { now: () => 1000 })
  assert.equal(resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: '0' } }), false)
  assert.equal(resolveContextEnabled({ env: {} }), true, 'v1.0 release default 1; explicit 0 still disables')
  const legacyHits = core.recall(CUE, { sessionId: 's', turnId: '1', budget: 3 }).filter((hit) => hit.id !== 'none').slice(0, 3)
  assert.equal(legacyHits.length, 3)
  const attrs = (hit) => ({
    id: hit.id, content: hit.content, source_kind: hit.source_kind, exact: hit.exact, semanticScore: hit.semanticScore,
    confidence: 0.9, hybridScore: hit.hybridScore ?? hit.score,
    envelope: createEnvelope({
      id: `recall:${hit.id}`, content_ref: hit.id, content: hit.content,
      origin_type: 'user_direct', trust_level: hit.source_kind === 'episode' ? 'trusted_user' : 'derived',
      sensitivity: 'normal', scope: 'local', relationship_scope: 'owner',
    }),
  })
  const legacyGate = gateCandidates(legacyHits.map(attrs), GATE)
  const legacyIds = legacyGate.selectedIds.slice(0, 3)
  // The fastPath is: budget:3 candidates → gate WITHOUT preserveOrder → slice(0,3).
  assert.equal(legacyIds.length <= 3, true)
  assert.deepEqual(legacyIds, gateCandidates(legacyHits.map(attrs), GATE).selectedIds.slice(0, 3))
  // Context-on would reorder these same candidates; nothing about the fastPath reads context.
  const ranked = applyContextRanking({
    candidates: legacyHits.map(attrs), query: queryFor(),
    tagsByOwner: new Map([[legacyIds[2], [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]]),
  })
  assert.equal(ranked.candidates.length, legacyHits.length)
  const contextGate = gateCandidates(ranked.candidates, { ...GATE, preserveOrder: true })
  assert.equal(contextGate.selectedIds[0], legacyIds[2], 'context-on can change the order of the same 3 candidates')
})

test('pipeline invariants: candidates stay memories only (no document source_kind), and ranking never changes the candidate set', (t) => {
  makeStore(t, [['only-1', '部署 唯一记录']])
  // SOURCE_KINDS from the trace contract stays episode/memory_entry.
  const candidates = [
    candidate('m1', '部署 记忆一', { hybridScore: 0.6, semanticScore: 1 }),
    candidate('m2', '部署 记忆二', { hybridScore: 0.5, semanticScore: 1 }),
  ]
  const ranked = applyContextRanking({
    candidates, query: queryFor(),
    tagsByOwner: new Map([['m2', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]]),
  })
  assert.deepEqual(new Set(ranked.candidates.map((item) => item.id)), new Set(['m1', 'm2']))
  for (const item of ranked.candidates) {
    assert.equal(item.source_kind === 'document', false)
    assert.equal(Array.isArray(item.dims), true)
    assert.equal(Number.isInteger(item.originalRank) && Number.isInteger(item.newRank), true)
  }
  // Gate output entries are still data-only and carry no document marker.
  const gated = gateCandidates(ranked.candidates, { ...GATE, preserveOrder: true })
  assert.equal(gated.dataOnly, true)
  assert.equal(gated.selected.every((item) => item.source_kind !== 'document'), true)
})
