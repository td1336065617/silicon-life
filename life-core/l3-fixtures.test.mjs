import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LifeStore } from './index.mjs'
import { buildFtsQuery, isExactTokenQuery, tokenize } from './text-index.mjs'

// L3 fixtures (batch 0): synthetic, desensitized baseline for the v0.8 recall
// benchmark, the 200-candidate sleep/write-gate sample and the four-arm
// 30-question set. These files must remain free of real nicknames, paths,
// accounts, phone numbers and timestamps (skill §3 grep).
const FIXTURES = new URL('./tests/fixtures/', import.meta.url)
const read = (name) => readFileSync(new URL(name, FIXTURES), 'utf8')
const raw = {
  bench: read('recall-bench-30.json'),
  candidates: read('candidates-sample.json'),
  fourArm: read('four-arm-30.json'),
}
const bench = JSON.parse(raw.bench)
const candidatesFixture = JSON.parse(raw.candidates)
const fourArm = JSON.parse(raw.fourArm)

const tokensOf = (text) => new Set(tokenize(text))
const byId = new Map(bench.memories.map((memory) => [memory.id, memory]))

test('脱敏自检：三份 fixture 无 9+ 位数字、@、手机号、本机路径；全部标 synthetic', () => {
  for (const [name, text] of Object.entries(raw)) {
    assert.equal(/[0-9]{9,}/.test(text), false, `${name}: 发现 9 位以上连续数字`)
    assert.equal(/@/.test(text), false, `${name}: 发现 @`)
    assert.equal(/1[3-9][0-9]{9}/.test(text), false, `${name}: 发现手机号`)
    assert.equal(/\/home\/|\/Users\/|[A-Z]:\\/.test(text), false, `${name}: 发现本机路径`)
  }
  for (const meta of [bench._meta, candidatesFixture._meta, fourArm._meta]) {
    assert.equal(meta.synthetic, true)
    assert.equal(meta.desensitized, true)
  }
})

test('recall-bench-30：30 条查询 = 语义 10 / 精确串 10 / 时间线索 10，标注目标真实存在', () => {
  assert.equal(bench.queries.length, 30)
  assert.equal(new Set(bench.queries.map((query) => query.id)).size, 30)
  const groups = bench.queries.reduce((acc, query) => { acc[query.group] = (acc[query.group] ?? 0) + 1; return acc }, {})
  assert.deepEqual(groups, { semantic: 10, exact: 10, temporal: 10 })
  assert.equal(bench.memories.length, 30)
  assert.equal(byId.size, 30)
  for (const query of bench.queries) {
    assert.ok(Array.isArray(query.expected_episode_ids) && query.expected_episode_ids.length > 0, query.id)
    for (const id of query.expected_episode_ids) assert.ok(byId.has(id), `${query.id} 引用了不存在的 ${id}`)
  }
})

test('语义组：查询与目标记忆无任何 bigram/ASCII 词重合（只能靠向量语义命中）', () => {
  for (const query of bench.queries.filter((item) => item.group === 'semantic')) {
    const target = byId.get(query.expected_episode_ids[0])
    const targetTokens = tokensOf(target.content)
    const shared = [...tokensOf(query.query)].filter((token) => targetTokens.has(token))
    assert.deepEqual(shared, [], `${query.id} 与目标存在词面重合：${shared.join(',')}`)
    assert.equal(isExactTokenQuery(query.query), false, `${query.id} 不应被当作精确串查询`)
    assert.ok(buildFtsQuery(query.query).length > 0, `${query.id} 必须能构造 FTS 查询（即使零命中）`)
  }
})

test('精确串组：isExactTokenQuery 为真，FTS token 与目标重合，写入后真实检索命中', () => {
  const store = new LifeStore(':memory:')
  try {
    for (const memory of bench.memories) {
      store.appendEpisode({
        id: memory.id, subjectId: 'fixture', content: memory.content, kind: memory.kind,
        createdAt: Date.parse(memory.created_at),
      })
    }
    for (const query of bench.queries.filter((item) => item.group === 'exact')) {
      const target = byId.get(query.expected_episode_ids[0])
      assert.equal(isExactTokenQuery(query.query), true, query.id)
      const shared = [...tokensOf(query.query)].filter((token) => tokensOf(target.content).has(token))
      assert.ok(shared.length > 0, `${query.id} 与目标无共同 token`)
      const hits = store.searchEpisodes(query.query, 10).map((row) => row.id)
      assert.ok(hits.includes(target.id), `${query.id} FTS 未命中 ${target.id}（hits=${hits.join(',')}）`)
    }
    // 语义组在 FTS-only 下拿不到目标（这正是批 3 向量路的基线缺口）。
    for (const query of bench.queries.filter((item) => item.group === 'semantic')) {
      const hits = store.searchEpisodes(query.query, 10).map((row) => row.id)
      assert.equal(hits.includes(query.expected_episode_ids[0]), false, `${query.id} 语义组不应靠词面命中目标`)
    }
  } finally {
    store.close()
  }
})

test('时间线索组：time_range 覆盖目标 created_at，FTS 查询可构造', () => {
  for (const query of bench.queries.filter((item) => item.group === 'temporal')) {
    const target = byId.get(query.expected_episode_ids[0])
    assert.ok(query.time_range, `${query.id} 缺 time_range`)
    const from = Date.parse(query.time_range.from)
    const to = Date.parse(query.time_range.to)
    const at = Date.parse(target.created_at)
    assert.ok(at >= from && at <= to, `${query.id} 目标时间不在 time_range 内`)
    assert.ok(tokensOf(query.query).size > 0, `${query.id} 无 token`)
  }
})

test('candidates-sample：200 条按 C-11 kind 分层，字段/置信度/来源引用有效', () => {
  const plan = { fact: 60, preference: 40, constraint: 25, goal: 20, relation: 20, decision: 15, episode_summary: 10, other: 10 }
  const list = candidatesFixture.candidates
  assert.equal(list.length, 200)
  assert.equal(new Set(list.map((item) => item.id)).size, 200)
  const counts = {}
  for (const candidate of list) {
    counts[candidate.kind] = (counts[candidate.kind] ?? 0) + 1
    assert.ok(Object.hasOwn(plan, candidate.kind), `未知 kind: ${candidate.kind}`)
    assert.equal(typeof candidate.content, 'string')
    assert.ok(candidate.content.length > 0)
    assert.equal(typeof candidate.confidence, 'number')
    assert.ok(candidate.confidence >= 0 && candidate.confidence <= 1, `${candidate.id} confidence=${candidate.confidence}`)
    assert.ok(byId.has(candidate.source_ref), `${candidate.id} source_ref 不存在：${candidate.source_ref}`)
    assert.equal(candidate.status, 'candidate')
  }
  assert.deepEqual(counts, plan)
})

test('four-arm-30：30 题齐全、引用有效；4 个纠正场景旧值不出现在新值里', () => {
  assert.equal(fourArm.questions.length, 30)
  assert.equal(new Set(fourArm.questions.map((item) => item.id)).size, 30)
  for (const item of fourArm.questions) {
    assert.ok(item.question && item.cue)
    assert.ok(item.expected_episode_ids.length > 0)
    for (const id of item.expected_episode_ids) assert.ok(byId.has(id), `${item.id} 引用了不存在的 ${id}`)
    assert.ok(typeof item.expected_answer_snippet === 'string' && item.expected_answer_snippet.length > 0)
  }
  assert.equal(fourArm.correction_cases.length, 4)
  for (const correction of fourArm.correction_cases) {
    assert.ok(correction.cue)
    assert.notEqual(correction.old_episode.id, correction.corrected_episode.id)
    assert.ok(correction.corrected_episode.content.includes(correction.corrected_value_snippet))
    assert.equal(correction.corrected_episode.content.includes(correction.old_value_snippet), false,
      `${correction.id}: 纠正后的正文不应包含旧值 ${correction.old_value_snippet}`)
    assert.ok(Date.parse(correction.corrected_episode.created_at) > Date.parse(correction.old_episode.created_at))
  }
})
