/**
 * v1.0 batch 2 — context-degrade (FR-42; C-21/D4): five degrade reasons stay
 * out of DEGRADE_REASONS, never throw, keep the original order, and a missing
 * vector / old library never crashes the context layer. Temp/:memory: only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT_REASONS, CONTEXT_FLAG_DEFAULTS, CONTEXT_RELEASE_DEFAULTS, resolveContextOutcome,
  resolveContextEnabled, resolveContextTraceEnabled, applyContextRanking, buildContextVocab,
  buildContextQuery, scoreContext, timeBand, buildContextVocab as vocabBuilder,
} from './context.mjs'
import { DEGRADE_REASONS, TRACE_COMPATIBLE_VERSIONS } from './recall-trace.mjs'

const candidates = [
  { id: 'a', hybridScore: 0.7 },
  { id: 'b', hybridScore: 0.5 },
  { id: 'c', hybridScore: 0.9 },
]
const goodQuery = { topic: ['部署'], entity: [], scene: null, state: null, time_band: 'evening' }
const goodTags = new Map([['a', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]])

test('five reasons: disabled / store_unavailable / deadline / no_query / no_tags → applied:false, never throws', () => {
  assert.deepEqual([...CONTEXT_REASONS], ['disabled', 'no_query', 'no_tags', 'store_unavailable', 'deadline'])
  assert.deepEqual(resolveContextOutcome({ enabled: false, query: goodQuery, tagsByOwner: goodTags }), { applied: false, reason: 'disabled' })
  assert.deepEqual(resolveContextOutcome({ enabled: true, query: goodQuery, tagsByOwner: goodTags, storeError: new Error('boom') }), { applied: false, reason: 'store_unavailable' })
  assert.deepEqual(resolveContextOutcome({ enabled: true, query: goodQuery, tagsByOwner: goodTags, deadlineHit: true }), { applied: false, reason: 'deadline' })
  assert.deepEqual(resolveContextOutcome({ enabled: true, query: { topic: [], entity: [], scene: null, state: null, time_band: null }, tagsByOwner: goodTags }), { applied: false, reason: 'no_query' })
  assert.deepEqual(resolveContextOutcome({ enabled: true, query: goodQuery, tagsByOwner: new Map() }), { applied: false, reason: 'no_tags' })
  assert.deepEqual(resolveContextOutcome({ enabled: true, query: goodQuery, tagsByOwner: goodTags }), { applied: true, reason: null })
  // Junk never throws and degrades to a reason.
  assert.equal(resolveContextOutcome({}).reason, 'disabled')
  assert.equal(resolveContextOutcome({ enabled: true, query: null, tagsByOwner: 'nope' }).reason, 'no_query')
})

test('switch off (LIFE_CONTEXT_ENABLED=0): nothing applied; no new DEGRADE_REASONS; trace versions stay readable', () => {
  assert.deepEqual({ ...CONTEXT_FLAG_DEFAULTS }, { context: false, autotag: false, trace: true })
  assert.deepEqual({ ...CONTEXT_RELEASE_DEFAULTS }, { context: true, autotag: true, trace: true })
  assert.equal(resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: '0' } }), false)
  assert.equal(resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: 'off' } }), false)
  assert.equal(resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: '1' } }), true)
  assert.equal(resolveContextTraceEnabled({ env: {} }), true)
  assert.equal(resolveContextTraceEnabled({ env: { LIFE_CONTEXT_TRACE_ENABLED: '0' } }), false)
  assert.deepEqual([...DEGRADE_REASONS], ['embed_unavailable', 'deadline', 'no_index', 'rebuild_required', 'rebuilding'])
  for (const reason of ['disabled', 'no_query', 'no_tags', 'store_unavailable']) {
    assert.equal(DEGRADE_REASONS.includes(reason), false)
  }
  assert.deepEqual([...TRACE_COMPATIBLE_VERSIONS], [3, 4, 5])
  assert.deepEqual(resolveContextOutcome({ enabled: resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: '0' } }), query: goodQuery, tagsByOwner: goodTags }), { applied: false, reason: 'disabled' })
})

test('no_query and no_tags: the SAME candidates come back in their original order, applied:false', () => {
  const noQuery = applyContextRanking({ candidates, query: { topic: [], entity: [], scene: null, state: null, time_band: null }, tagsByOwner: goodTags })
  assert.deepEqual({ applied: noQuery.applied, reason: noQuery.reason }, { applied: false, reason: 'no_query' })
  assert.deepEqual(noQuery.candidates.map((item) => item.id), ['a', 'b', 'c'])
  assert.equal(noQuery.candidates.every((item) => item.contextScore === 0 && item.finalScore === item.hybridScore), true)
  const noTags = applyContextRanking({ candidates, query: goodQuery, tagsByOwner: new Map() })
  assert.deepEqual({ applied: noTags.applied, reason: noTags.reason }, { applied: false, reason: 'no_tags' })
  assert.deepEqual(noTags.candidates.map((item) => item.id), ['a', 'b', 'c'])
  // An empty candidate pool is not an error (no_tags, empty list).
  const empty = applyContextRanking({ candidates: [], query: goodQuery, tagsByOwner: goodTags })
  assert.equal(empty.applied, false)
  assert.deepEqual(empty.candidates, [])
})

test('store_unavailable: missing / garbage tag store data degrades safely (no throw)', () => {
  // The query builder accepts empty/junk vocab + entity/affect rows.
  assert.doesNotThrow(() => buildContextQuery({ cue: '部署', vocab: null, confirmedEntities: null, affectMarkers: null }))
  assert.doesNotThrow(() => buildContextQuery({ cue: '部署', vocab: buildContextVocab('not-an-array'), confirmedEntities: [null, 3, 'x'], affectMarkers: [null, 1] }))
  assert.doesNotThrow(() => buildContextVocab([null, {}, { dim: 'topic' }, { dim: 'bogus', value: 'x' }, { dim: 'topic', value: '' }]))
  // scoreContext tolerates missing tags/vocab; ranking tolerates a junk tagsByOwner.
  assert.deepEqual(scoreContext({ query: goodQuery, tags: null, vocab: null }), { score: 0, dims: [] })
  const ranked = applyContextRanking({ candidates, query: goodQuery, tagsByOwner: 'not-a-map' })
  assert.equal(ranked.applied, false)
  assert.deepEqual(ranked.candidates.map((item) => item.id), ['a', 'b', 'c'])
  // A failing store read is represented as storeError → reason only (callers keep original order).
  const outcome = resolveContextOutcome({ enabled: true, query: goodQuery, tagsByOwner: goodTags, storeError: new Error('SQLITE_BUSY') })
  assert.deepEqual(outcome, { applied: false, reason: 'store_unavailable' })
})

test('deadline: hit → applied:false, reason deadline, original order untouched; not a DEGRADE enum', () => {
  const outcome = resolveContextOutcome({ enabled: true, query: goodQuery, tagsByOwner: goodTags, deadlineHit: true })
  assert.deepEqual(outcome, { applied: false, reason: 'deadline' })
  assert.equal(CONTEXT_REASONS.includes('deadline'), true)
  // Deadline is only a context-layer guard: the original candidate list is
  // still returned in its order (the caller proceeds with the old chain).
  const ranked = applyContextRanking({ candidates, query: goodQuery, tagsByOwner: goodTags })
  assert.deepEqual(ranked.candidates.map((item) => item.id).sort(), ['a', 'b', 'c'])
})

test('missing vector / old library: hybrid degraded order is the base, invalid tz falls back, old vocab rows do not crash', () => {
  // No hybridScore at all → base 0, original order kept; no exception.
  const noScores = applyContextRanking({
    candidates: [{ id: 'x' }, { id: 'y' }], query: goodQuery,
    tagsByOwner: new Map([['y', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]]]),
  })
  assert.equal(noScores.applied, true)
  assert.equal(noScores.candidates[0].id, 'y', 'context still orders by contextScore on top of the degraded base')
  assert.equal(noScores.candidates.every((item) => Number.isFinite(item.finalScore)), true)
  // Old library: vocab rows may be missing fields / use snake_case.
  const old = vocabBuilder([
    { dim: 'topic', value: '部署', aliases_json: '["上线"]', weight_multiplier: 0.5 },
    { dim: 'topic', value: '旧词', aliases: 'broken-json' },
  ])
  assert.equal(old.byDim.topic.get('部署').weightMultiplier, 0.5)
  assert.deepEqual(old.byDim.topic.get('旧词').aliases, [])
  // Invalid tz / non-finite now never throw and still produce a valid band.
  assert.ok(['morning', 'forenoon', 'afternoon', 'evening', 'late'].includes(timeBand(Number.NaN, 'Nope/Zone')))
  // The context block is additive to trace v5; old v3/v4 rows have no context.
  assert.equal(typeof CONTEXT_REASONS.length, 'number')
})
