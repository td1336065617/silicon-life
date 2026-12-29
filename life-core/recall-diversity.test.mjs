/**
 * v2.38.0 召回多样性（MMR）+ 最近注入软衰减（别的对话窗口 ×0.7）.
 * 参考 iMMIQ/fatfish SPEC §9：MMR diversity + anti-repeat decay。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mmrSelect, applyRecentInjectedDecay, jaccardSets, RECALL_DIVERSITY } from './recall-diversity.mjs'
import { injectedInOtherSessions } from './recall-governance.mjs'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'

const A = { id: 'a', content: '用户喜欢咖啡，每天早上都要来一杯', hybridScore: 1.0 }
const B = { id: 'b', content: '用户喜欢咖啡，每天早上都要来一杯。', hybridScore: 0.95 }
const C = { id: 'c', content: '用户有一只猫，名字叫团子', hybridScore: 0.6 }

test('v2.38 MMR: 意思相近的两条不一起挤进 limit；相关但不同的那条反而留下', () => {
  const picked = mmrSelect([A, B, C], { limit: 2, lambda: RECALL_DIVERSITY.mmrLambda })
  assert.deepEqual(picked.map((x) => x.id), ['a', 'c'])
  // lambda 拉高（更看相关度）→ b 留下
  const relevanceFirst = mmrSelect([A, B, C], { limit: 2, lambda: 0.95 })
  assert.deepEqual(relevanceFirst.map((x) => x.id), ['a', 'b'])
  // 池子不超过 limit 时原样返回（不改顺序）
  assert.deepEqual(mmrSelect([A, C], { limit: 5 }).map((x) => x.id), ['a', 'c'])
  // 空输入
  assert.deepEqual(mmrSelect([], { limit: 3 }), [])
  // jaccard 自反为 1、空集合为 0
  assert.equal(jaccardSets(new Set(['x', 'y']), new Set(['x', 'y'])), 1)
  assert.equal(jaccardSets(new Set(), new Set(['x'])), 0)
})

test('v2.38 最近注入软衰减：别的对话窗口最近注入过的 id ×0.7，仍留、排后，标 recentInjected', () => {
  const ranked = [
    { owner_id: 'a', hybridScore: 1.0 },
    { owner_id: 'b', hybridScore: 0.8 },
    { owner_id: 'c', hybridScore: 0.7 },
  ]
  const touched = applyRecentInjectedDecay(ranked, new Set(['b']), { factor: 0.7 })
  assert.equal(touched, 1)
  assert.ok(Math.abs(ranked[1].hybridScore - 0.56) < 1e-9)
  assert.equal(ranked[1].recentInjected, true)
  assert.equal(ranked[0].hybridScore, 1.0)
  assert.equal(applyRecentInjectedDecay(ranked, new Set(), {}), 0)
  assert.equal(applyRecentInjectedDecay(ranked, new Set(['zzz']), {}), 0)
})

test('v2.38 injectedInOtherSessions: 全 subject 窗口 − 当前 session 窗口（只取别的窗口）', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE recall_traces (id TEXT PRIMARY KEY, subject_id TEXT, session_id TEXT, created_at INTEGER, trace_json TEXT)')
    const ins = db.prepare('INSERT INTO recall_traces (id, subject_id, session_id, created_at, trace_json) VALUES (?, ?, ?, ?, ?)')
    ins.run('t1', 'default', 'sessA', 1000, JSON.stringify({ injected: [{ id: 'x1' }] }))
    ins.run('t2', 'default', 'sessB', 1000, JSON.stringify({ injected: [{ id: 'x2' }] }))
    ins.run('t3', 'default', 'sessB', 2000, JSON.stringify({ injected: [{ id: 'x3' }] }))
    const other = injectedInOtherSessions(db, { subjectId: 'default', sessionId: 'sessB', sinceMs: 500 })
    assert.deepEqual([...other].sort(), ['x1'])
    // 不带 sessionId → 退化为全 subject 窗口
    assert.deepEqual([...injectedInOtherSessions(db, { subjectId: 'default', sinceMs: 500 })].sort(), ['x1', 'x2', 'x3'])
    // 窗口起点过滤
    assert.deepEqual([...injectedInOtherSessions(db, { subjectId: 'default', sessionId: 'sessB', sinceMs: 1500 })], [])
  } finally { db.close() }
})


test('v2.38 core.recall sync 路径：mmr 开启时按多样性挑（池子放大），关闭时只取前 limit', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const eps = [
    { id: 'e1', content: '用户喜欢咖啡，每天早上来一杯', created_at: 1000, kind: 'fact', role: 'user' },
    { id: 'e2', content: '用户喜欢咖啡，每天早上来一杯。', created_at: 1001, kind: 'fact', role: 'user' },
    { id: 'e3', content: '用户养了一只猫叫团子', created_at: 1002, kind: 'fact', role: 'user' },
  ]
  store.searchEpisodes = () => eps
  store.searchEntriesFts = () => []
  const core = new LifeCore(store, DeterministicModel)
  const base = await core.recall('咖啡', { budget: 2, candidateLimit: 2 })
  assert.deepEqual(base.map((h) => h.id), ['e1', 'e2'])
  const mmr = await core.recall('咖啡', { budget: 2, candidateLimit: 2, mmr: true, mmrLambda: 0.7 })
  assert.deepEqual(mmr.map((h) => h.id).sort(), ['e1', 'e3'])
})
