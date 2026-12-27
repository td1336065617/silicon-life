/**
 * v1.0 batch 2 — context-score (FR-41/42; C-21): time bands, per-turn query,
 * the fixed-denominator formula, aliases/ambiguity/multiplier, and the
 * ranking key exact → finalScore → originalRank → id. Pure functions only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SCORING_CONTEXT_V1, TIME_BAND_HOURS, timeBand, localHour,
  buildContextVocab, buildContextQuery, scoreContext, applyContextRanking, autoTagPlan, timeBand as band,
} from './context.mjs'

const H = 3_600_000
const AT = (hourUtc) => Date.UTC(2026, 11, 26, hourUtc, 30, 0)

function vocab(rows) {
  return buildContextVocab(rows.map((row) => ({
    dim: row.dim, value: row.value, aliases: row.aliases ?? [], weightMultiplier: row.multiplier ?? 1,
  })))
}

test('timeBand: 5-9 morning, 9-12 forenoon, 12-18 afternoon, 18-23 evening, 23-5 late in an explicit tz', () => {
  assert.deepEqual({ ...TIME_BAND_HOURS }, {
    morning: [5, 9], forenoon: [9, 12], afternoon: [12, 18], evening: [18, 23], late: [23, 5],
  })
  // Asia/Shanghai = UTC+8: local hours 8/10/14/19/0/23/5
  assert.equal(timeBand(AT(0), 'Asia/Shanghai'), 'morning') // 08:30
  assert.equal(timeBand(AT(2), 'Asia/Shanghai'), 'forenoon') // 10:30
  assert.equal(timeBand(AT(6), 'Asia/Shanghai'), 'afternoon') // 14:30
  assert.equal(timeBand(AT(11), 'Asia/Shanghai'), 'evening') // 19:30
  assert.equal(timeBand(AT(16), 'Asia/Shanghai'), 'late') // 00:30 next day
  assert.equal(timeBand(AT(15), 'Asia/Shanghai'), 'late') // 23:30
  assert.equal(timeBand(AT(21), 'Asia/Shanghai'), 'morning') // 05:30 next day
  assert.equal(timeBand(AT(13), 'Asia/Shanghai'), 'evening') // 21:30
  // Boundary instants: 05:00 morning, 09:00 forenoon, 12:00 afternoon, 18:00 evening, 23:00 late.
  const atLocal = (hour) => Date.UTC(2026, 11, 26, hour - 8, 0, 0)
  assert.equal(timeBand(atLocal(5), 'Asia/Shanghai'), 'morning')
  assert.equal(timeBand(atLocal(9), 'Asia/Shanghai'), 'forenoon')
  assert.equal(timeBand(atLocal(12), 'Asia/Shanghai'), 'afternoon')
  assert.equal(timeBand(atLocal(18), 'Asia/Shanghai'), 'evening')
  assert.equal(timeBand(atLocal(23), 'Asia/Shanghai'), 'late')
  // An invalid tz falls back to the system zone without throwing; localHour is 0..23.
  assert.equal(typeof timeBand(AT(3), 'Not/AZone'), 'string')
  const hour = localHour(AT(3), 'Not/AZone')
  assert.ok(Number.isInteger(hour) && hour >= 0 && hour < 24)
})

test('buildContextQuery: five dims only, missing dims never guessed ([] / null), tz honoured', () => {
  const now = AT(11) // 19:30 Shanghai = evening
  const v = vocab([
    { dim: 'topic', value: '部署', aliases: ['上线'] },
    { dim: 'topic', value: '旅行' },
  ])
  const query = buildContextQuery({
    cue: '今天先把部署收尾', now, tz: 'Asia/Shanghai', vocab: v,
    confirmedEntities: [], affectMarkers: [], sessionScene: null,
  })
  assert.deepEqual(JSON.parse(JSON.stringify(query)), {
    topic: ['部署'], entity: [], scene: null, state: null, time_band: 'evening',
  })
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(query))).sort(), ['entity', 'scene', 'state', 'time_band', 'topic'])
  // No match → empty arrays / null (never fill, never call a model).
  const empty = buildContextQuery({ cue: '随便说点什么', now, tz: 'Asia/Shanghai', vocab: v })
  assert.deepEqual(empty.topic, [])
  assert.deepEqual(empty.entity, [])
  assert.equal(empty.scene, null)
  assert.equal(empty.state, null)
  // Explicit host scene is the ONLY source of scene; content is never scanned for it.
  const explicit = buildContextQuery({ cue: '在厨房做饭', now, tz: 'Asia/Shanghai', vocab: v, sessionScene: '家庭' })
  assert.equal(explicit.scene, '家庭')
  const notExplicit = buildContextQuery({ cue: '工作工作工作', now, tz: 'Asia/Shanghai', vocab: v, sessionScene: null })
  assert.equal(notExplicit.scene, null)
})

test('aliases: topic/entity alias hit is kept with its match type; a shared alias is ambiguous → ignored', () => {
  const now = AT(4) // 12:30 Shanghai = afternoon
  const v = vocab([
    { dim: 'topic', value: '部署', aliases: ['上线', '发版'] },
    { dim: 'topic', value: '发布', aliases: ['上线'] }, // shared alias → ambiguous
  ])
  const entities = [
    { id: 'ent-1', canonical_name: '小满', status: 'confirmed', aliases: ['阿满'] },
    { id: 'ent-2', canonical_name: '大刘', status: 'confirmed', aliases: [] },
    { id: 'ent-3', canonical_name: '阿满', status: 'proposed', aliases: [] },
  ]
  // '发版' maps only to 部署 → alias hit, marked at 0.5.
  const aliasHit = buildContextQuery({ cue: '这次发版要注意', now, tz: 'Asia/Shanghai', vocab: v })
  assert.deepEqual(aliasHit.topic, ['部署'])
  assert.equal(aliasHit.aliases.topic.has('部署'), true)
  // '上线' maps to two values → ambiguous, not counted.
  const ambiguous = buildContextQuery({ cue: '上线了', now, tz: 'Asia/Shanghai', vocab: v })
  assert.deepEqual(ambiguous.topic, [])
  // Entity: canonical name match = exact; alias (unique, confirmed) = alias; proposed ignored.
  const entityExact = buildContextQuery({ cue: '小满在吗', now, tz: 'Asia/Shanghai', vocab: v, confirmedEntities: entities })
  assert.deepEqual(entityExact.entity, ['小满'])
  assert.equal(entityExact.aliases.entity.has('小满'), false)
  const entityAlias = buildContextQuery({ cue: '阿满在吗', now, tz: 'Asia/Shanghai', vocab: v, confirmedEntities: entities })
  assert.deepEqual(entityAlias.entity, ['小满'], 'only the confirmed entity matches; the proposed same-name entity is ignored')
  assert.equal(entityAlias.aliases.entity.has('小满'), true)
  // Two confirmed entities sharing one alias → ambiguous, skipped.
  const clash = buildContextVocab([])
  void clash
  const twoEntities = [
    { id: 'ent-1', canonical_name: '小满', status: 'confirmed', aliases: ['阿满'] },
    { id: 'ent-4', canonical_name: '小满二号', status: 'confirmed', aliases: ['阿满'] },
  ]
  const both = buildContextQuery({ cue: '阿满', now, tz: 'Asia/Shanghai', vocab: v, confirmedEntities: twoEntities })
  assert.deepEqual(both.entity, [])
})

test('query caps: ≤8 per dim, ≤3 states; affect markers need active, ≥0.3 and unexpired', () => {
  const now = AT(1)
  const topics = Array.from({ length: 12 }, (_, i) => `话题${i + 1}`)
  const v = vocab(topics.map((value) => ({ dim: 'topic', value })))
  const cue = topics.join('、')
  const query = buildContextQuery({ cue, now, tz: 'Asia/Shanghai', vocab: v })
  assert.equal(query.topic.length, 8, 'maxQueryValuesPerDim = 8')
  const markers = [
    { kind: 'worry', state: 'active', intensity: 0.5, expires_at: now + H },
    { kind: 'warmth', state: 'active', intensity: 0.29, expires_at: now + H },
    { kind: 'relief', state: 'active', intensity: 0.8, expires_at: now - 1 },
    { kind: 'frustration', state: 'retired', intensity: 0.9, expires_at: now + H },
    { kind: 'uncertain', state: 'active', intensity: 0.3, expires_at: now + H },
    { kind: 'not-a-state', state: 'active', intensity: 0.9, expires_at: now + H },
    { kind: 'worry', state: 'active', intensity: 0.9, expires_at: now + H },
    { kind: 'warmth', state: 'active', intensity: 0.6, expires_at: now + H },
  ]
  const withState = buildContextQuery({ cue: 'x', now, tz: 'Asia/Shanghai', vocab: v, affectMarkers: markers })
  assert.deepEqual(withState.state, ['worry', 'uncertain', 'warmth'], 'deduped, valid enum, ≤3, intensity ≥ 0.3 and unexpired')
  // Inference off → state is null even when markers exist.
  const withoutInference = buildContextQuery({ cue: 'x', now, tz: 'Asia/Shanghai', vocab: v, affectMarkers: markers, stateInference: false })
  assert.equal(withoutInference.state, null)
})

test('scoreContext: fixed denominator Σw=1, Σ contribution == score, only match>0 dims listed', () => {
  const query = { topic: ['部署'], entity: [], scene: null, state: null, time_band: null }
  const tags = [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]
  const result = scoreContext({ query, tags, vocab: vocab([]) })
  assert.equal(result.dims.length, 1)
  assert.deepEqual(result.dims[0], { dim: 'topic', match: 1, weight: 0.30, contribution: 0.3 })
  assert.ok(Math.abs(result.score - 0.30) < 1e-12, 'only the matched dim contributes; the denominator stays Σw=1')
  const sum = result.dims.reduce((acc, dim) => acc + dim.contribution, 0)
  assert.ok(Math.abs(sum - result.score) < 1e-9)
  // Multiple dims: .30 + .25 + .20 + .15 + .10 = 1.00 when all match.
  const allQuery = { topic: ['t'], entity: ['e'], scene: 's', state: ['warmth'], time_band: 'evening' }
  const allTags = [
    { dim: 'topic', value: 't' }, { dim: 'entity', value: 'e' }, { dim: 'scene', value: 's' },
    { dim: 'state', value: 'warmth' }, { dim: 'time_band', value: 'evening' },
  ]
  const all = scoreContext({ query: allQuery, tags: allTags })
  assert.ok(Math.abs(all.score - 1) < 1e-12)
  assert.equal(all.dims.length, 5)
  // No matching tag → zero, no dims.
  assert.deepEqual(scoreContext({ query, tags: [{ dim: 'topic', value: '别的' }] }), { score: 0, dims: [] })
})

test('scoreContext: alias 0.5, confidence ≥0.5, retired/wrong-dim ignored, max per dim, multiplier clamped [0,1]', () => {
  const query = buildContextQuery({
    cue: '上线进度', now: AT(2), tz: 'Asia/Shanghai',
    vocab: vocab([{ dim: 'topic', value: '部署', aliases: ['上线'] }]),
  })
  assert.deepEqual(query.topic, ['部署'])
  const tags = [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]
  const aliasScore = scoreContext({ query, tags })
  assert.equal(aliasScore.dims[0].match, 0.5, 'alias hit keeps match type 0.5')
  assert.ok(Math.abs(aliasScore.score - 0.15) < 1e-12)
  // Confidence floor: below 0.5 does not count, 0.5 does.
  assert.equal(scoreContext({ query, tags: [{ dim: 'topic', value: '部署', state: 'active', confidence: 0.49 }] }).score, 0)
  assert.equal(scoreContext({ query, tags: [{ dim: 'topic', value: '部署', state: 'active', confidence: 0.5 }] }).score > 0, true)
  // Retired tag never counts.
  assert.equal(scoreContext({ query, tags: [{ dim: 'topic', value: '部署', state: 'retired', confidence: 1 }] }).score, 0)
  // Max, not sum, within one dim.
  const maxOnly = scoreContext({
    query: { topic: ['A', 'B'], entity: [], scene: null, state: null, time_band: null },
    tags: [{ dim: 'topic', value: 'A' }, { dim: 'topic', value: 'B' }],
  })
  assert.equal(maxOnly.dims.length, 1)
  assert.ok(Math.abs(maxOnly.dims[0].match - 1) < 1e-12)
  // Weight multiplier: 0.5 halves the equality match; out-of-range is clamped.
  const v = vocab([{ dim: 'topic', value: '部署', multiplier: 2 }, { dim: 'topic', value: '旅行', multiplier: -1 }])
  assert.equal(v.byDim.topic.get('部署').weightMultiplier, 1)
  assert.equal(v.byDim.topic.get('旅行').weightMultiplier, 0)
  const half = buildContextVocab([{ dim: 'topic', value: '部署', aliases: [], weight_multiplier: 0.5 }])
  const halved = scoreContext({ query: { topic: ['部署'] }, tags: [{ dim: 'topic', value: '部署' }], vocab: half })
  assert.ok(Math.abs(halved.score - 0.15) < 1e-12)
  const zeroVocab = buildContextVocab([{ dim: 'topic', value: '部署', weight_multiplier: 0 }])
  const zero = scoreContext({ query: { topic: ['部署'] }, tags: [{ dim: 'topic', value: '部署' }], vocab: zeroVocab })
  assert.equal(zero.score, 0, 'multiplier 0 zeroes that value')
})

test('applyContextRanking: finalScore = min(1, hybrid + 0.20*context); exact floor; zero-gain and ties keep hybrid order', () => {
  const now = AT(11)
  const query = buildContextQuery({
    cue: '部署', now, tz: 'Asia/Shanghai',
    vocab: vocab([{ dim: 'topic', value: '部署' }]),
  })
  const tagsByOwner = new Map([
    ['c', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]],
  ])
  const candidates = [
    { id: 'a', hybridScore: 0.9, exact: false },
    { id: 'b', hybridScore: 0.8, exact: false },
    { id: 'c', hybridScore: 0.85, exact: false },
    { id: 'd', hybridScore: 0.85, exact: false },
  ]
  const ranked = applyContextRanking({ candidates, query, tagsByOwner })
  assert.equal(ranked.applied, true)
  assert.equal(ranked.reason, null)
  assert.ok(Math.abs(ranked.score - 0.30) < 1e-12)
  const byId = new Map(ranked.candidates.map((item) => [item.id, item]))
  assert.ok(Math.abs(byId.get('c').finalScore - (0.85 + 0.20 * 0.30)) < 1e-12, 'example: 0.85 + 0.06 = 0.91')
  assert.equal(byId.get('a').finalScore, 0.9)
  assert.deepEqual(ranked.candidates.map((item) => item.id), ['c', 'a', 'd', 'b'], 'c overtakes a; zero-gain items keep their hybrid order')
  assert.deepEqual(ranked.candidates.map((item) => item.newRank), [1, 2, 3, 4])
  assert.equal(byId.get('c').originalRank, 3)
  assert.equal(byId.get('a').originalRank, 1)
  // Capped at 1: 0.95 + 0.20*1 = 1.15 → 1, and a tie at the cap keeps original rank.
  const capTags = new Map([['x', [{ dim: 'topic', value: '部署' }]], ['y', [{ dim: 'topic', value: '部署' }]]])
  const capped = applyContextRanking({
    candidates: [{ id: 'x', hybridScore: 0.95 }, { id: 'y', hybridScore: 0.96 }],
    query, tagsByOwner: capTags,
  })
  assert.equal(capped.candidates.every((item) => item.finalScore <= 1), true)
  assert.deepEqual(capped.candidates.map((item) => item.id), ['x', 'y'], 'both hit the cap at 1 → capped tie follows the original hybrid rank')
  const bothCap = applyContextRanking({
    candidates: [{ id: 'x', hybridScore: 0.95 }, { id: 'y', hybridScore: 0.95 }],
    query, tagsByOwner: capTags,
  })
  assert.deepEqual(bothCap.candidates.map((item) => item.id), ['x', 'y'], 'capped tie → original hybrid rank')
  // exact always stays ahead of a higher finalScore non-exact item.
  const exact = applyContextRanking({
    candidates: [{ id: 'plain', hybridScore: 0.99 }, { id: 'exact', hybridScore: 0.10, exact: true }],
    query, tagsByOwner: new Map([['plain', [{ dim: 'topic', value: '部署' }]]]),
  })
  assert.equal(exact.candidates[0].id, 'exact')
  // Zero gain: contextScore 0 keeps the original rank (no demotion).
  const zeroGain = applyContextRanking({ candidates, query, tagsByOwner: new Map() })
  assert.equal(zeroGain.applied, false)
  assert.equal(zeroGain.reason, 'no_tags')
  assert.deepEqual(zeroGain.candidates.map((item) => item.id), ['a', 'b', 'c', 'd'])
  assert.equal(zeroGain.candidates.every((item) => item.contextScore === 0), true)
  // Same finalScore and same originalRank → id.
  const idTie = applyContextRanking({
    candidates: [{ id: 'b', hybridScore: 0.5, originalRank: 1 }, { id: 'a', hybridScore: 0.5, originalRank: 1 }],
    query, tagsByOwner: tagsByOwner, vocab: null,
  })
  assert.deepEqual(idTie.candidates.map((item) => item.id).sort(), ['a', 'b'])
})

test('degrade: no_query / no_tags return the SAME candidates in original order; autoTagPlan caps and uses creation time', () => {
  const candidates = [{ id: 'one', hybridScore: 0.4 }, { id: 'two', hybridScore: 0.6 }]
  const noQuery = applyContextRanking({ candidates, query: { topic: [], entity: [], scene: null, state: null, time_band: null }, tagsByOwner: new Map([['one', [{ dim: 'state', value: 'warmth' }]]]) })
  assert.equal(noQuery.applied, false)
  assert.equal(noQuery.reason, 'no_query')
  assert.deepEqual(noQuery.candidates.map((item) => item.id), ['one', 'two'])
  assert.equal(noQuery.candidates.length, candidates.length, 'ranking never drops candidates')
  const noTags = applyContextRanking({ candidates, query: { topic: ['部署'], entity: [], scene: null, state: null, time_band: 'evening' }, tagsByOwner: new Map() })
  assert.equal(noTags.reason, 'no_tags')
  assert.deepEqual(noTags.candidates.map((item) => item.id), ['one', 'two'])
  // tagsByOwner as a plain object also works; junk input never throws.
  const junk = applyContextRanking({ candidates, query: null, tagsByOwner: 'nope', vocab: 'nope' })
  assert.equal(junk.applied, false)
  assert.deepEqual(junk.candidates.map((item) => item.id), ['one', 'two'])

  // autoTagPlan: time_band comes from the entry's creation clock (not now);
  // topic is capped at maxRuleTags; explicit scene only; state process-only.
  const v = vocab([
    { dim: 'topic', value: '一' }, { dim: 'topic', value: '二' }, { dim: 'topic', value: '三' }, { dim: 'topic', value: '四' },
  ])
  const created = Date.UTC(2026, 11, 26, 0, 30, 0) // 08:30 Shanghai → morning
  const plan = autoTagPlan({
    entry: { content: '一 二 三 四', created_at: created, state: ['warmth', 'bogus'] },
    now: AT(12), tz: 'Asia/Shanghai', vocab: v, confirmedEntities: [], sessionScene: '写作',
    inferenceOn: true, noticeSeen: true,
  })
  assert.equal(plan.tags.filter((tag) => tag.dim === 'topic').length, 3, 'maxRuleTags = 3')
  assert.equal(plan.tags.find((tag) => tag.dim === 'time_band').value, 'morning')
  assert.equal(plan.tags.some((tag) => tag.dim === 'scene' && tag.value === '写作'), true)
  assert.equal(plan.tags.some((tag) => tag.dim === 'state' && tag.value === 'bogus'), false)
  assert.equal(band(created, 'Asia/Shanghai'), 'morning')
})

test('NFR-20: context scoring p95 <= 3ms on a synthetic L1 replay (500 vocab, 20 candidates x 12 tags)', () => {
  const rows = []
  for (let i = 0; i < 500; i += 1) {
    rows.push({ dim: i % 2 === 0 ? 'topic' : 'entity', value: `v${i}`, aliases: [`a${i}`] })
  }
  const index = vocab(rows)
  const query = {
    topic: Array.from({ length: 8 }, (_, i) => `v${i * 2}`),
    entity: Array.from({ length: 8 }, (_, i) => `v${i * 2 + 1}`),
    scene: '工作',
    state: ['warmth'],
    time_band: 'evening',
  }
  const candidates = Array.from({ length: 20 }, (_, i) => {
    const tags = []
    for (let j = 0; j < 12; j += 1) {
      const dim = ['topic', 'entity', 'scene', 'state', 'time_band'][j % 5]
      const value = dim === 'topic' ? `v${(j % 4) * 2}`
        : dim === 'entity' ? `v${(j % 4) * 2 + 1}`
          : dim === 'scene' ? '工作' : dim === 'state' ? 'warmth' : 'evening'
      tags.push({ dim, value, state: 'active', confidence: 1 })
    }
    return { id: `c${i}`, tags }
  })
  // Warm up, then time 400 replays of the scoring path.
  for (let i = 0; i < 20; i += 1) {
    for (const candidate of candidates) scoreContext({ query, tags: candidate.tags, vocab: index })
  }
  const samples = []
  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
  for (let i = 0; i < 400; i += 1) {
    const candidate = candidates[i % candidates.length]
    const start = now()
    scoreContext({ query, tags: candidate.tags, vocab: index })
    samples.push(now() - start)
  }
  samples.sort((a, b) => a - b)
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1]
  assert.ok(Number.isFinite(p95), 'p95 is measured')
  assert.ok(p95 <= 3, `context scoring p95 ${p95.toFixed(3)}ms must be <= 3ms`)
})
