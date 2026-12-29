/**
 * eval-harness.mjs — v2.39.0 小型本地评测（query → 期望命中）.
 *
 * 参考 mem0 memory-benchmarks / supermemory MemoryBench 的「小评测集」思路：
 * 10–30 条 query→期望命中 的 fixture（eval-queries.json），在内置的确定性
 * 语料上跑两遍：
 *   - measured：v2.39 的默认链（时间窗 + 实体信号 + MMR/冷却等按 case 的 flags）；
 *   - baseline：关掉这些开关的旧行为（timeWindow:false / entityBoost:false / mmr:false）。
 * 报告给出每个 case 的 got / pass（expect ⊆ topK；有 top 时还要顺序一致）与
 * baseline 的对比；decay 另给「按使用拉长的半衰期」的数值。
 *
 * 用法：node eval-harness.mjs            → 打印 JSON 报告
 * 测试：eval-harness.test.mjs 断言 measured 通过且 baseline 至少有一例不过。
 */
import { readFileSync } from 'node:fs'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { createEntity, createRelation } from './graph.mjs'
import { usageHalfLifeDays, decayedStrength, USAGE_DECAY } from './usage-decay.mjs'

export const EVAL_DAY = 86_400_000
export const EVAL_TOP_K = 5

export function loadEvalFixture() {
  const text = readFileSync(new URL('./eval-queries.json', import.meta.url), 'utf8')
  return JSON.parse(text)
}

function addEntry(store, now, id, content, extra = {}) {
  const base = now - 90 * EVAL_DAY
  return store.insertMemoryEntry({
    id, subjectId: 'default', kind: 'fact', content,
    derivation: 'direct', injectable: 1, status: 'active',
    confidence: 0.9, importance: 0.5, strength: 1,
    evidence_refs_json: JSON.stringify([
      { type: 'episode', id: 'ep-proj' }, { type: 'candidate', id: 'c-eval' },
    ]),
    source_envelope_id: null,
    valid_from: base, valid_to: null,
    created_at: base, updated_at: base, version: 1,
    ...extra,
  })
}

/**
 * Deterministic corpus: time-window entries, entity entries, near-duplicate
 * entries (MMR), and usage records (decay). Returns the ids for assertions.
 */
export function seedEvalStore(store, { now }) {
  const day = EVAL_DAY
  store.appendEpisode({
    id: 'ep-proj', subjectId: 'default', content: '小林在忙青禾项目', createdAt: now - 10 * day, role: 'user',
  })
  addEntry(store, now, 'me-home', '用户现在住在杭州', {
    valid_from: now - 60 * day, created_at: now - 60 * day, updated_at: now - 60 * day,
  })
  addEntry(store, now, 'me-home-old', '用户以前住在北京，住朝阳区', {
    valid_from: now - 400 * day, valid_to: now - 30 * day,
    created_at: now - 400 * day, updated_at: now - 400 * day,
  })
  addEntry(store, now, 'me-exam', '用户下周要考驾照', {
    valid_from: now - 100 * day, valid_to: now - 5 * day,
    created_at: now - 100 * day, updated_at: now - 100 * day,
  })
  addEntry(store, now, 'me-xiaolin', '小林和青禾项目有关，最近在忙', { created_at: now - 20 * day, updated_at: now - 20 * day })
  addEntry(store, now, 'me-decoy', '最近在忙什么项目，忙着学吉他', { created_at: now - 20 * day, updated_at: now - 20 * day })
  addEntry(store, now, 'me-guitar', '用户每天学吉他半小时', { created_at: now - 20 * day, updated_at: now - 20 * day })
  addEntry(store, now, 'me-guitar2', '用户每天学吉他半小时，弹唱一起练', { created_at: now - 20 * day, updated_at: now - 20 * day })
  addEntry(store, now, 'me-japanese', '用户每天学日语半小时，准备考级', { created_at: now - 20 * day, updated_at: now - 20 * day })
  addEntry(store, now, 'me-usage', '用户喜欢喝美式咖啡', {
    recall_count: 5, unique_query_count: 3, usage_score: 0.8, last_recalled_at: now - 2 * day,
    created_at: now - 200 * day, updated_at: now - 2 * day,
  })
  addEntry(store, now, 'me-unused', '用户喜欢喝抹茶拿铁', { created_at: now - 200 * day, updated_at: now - 200 * day })

  const xiaolin = createEntity(store, {
    subjectId: 'default', type: 'person', canonicalName: '小林', aliases: ['小林', '林工'],
    status: 'confirmed', actor: 'owner', now: now - 30 * day,
  })
  const qinghe = createEntity(store, {
    subjectId: 'default', type: 'project', canonicalName: '青禾', aliases: ['青禾', '青禾项目'],
    status: 'confirmed', actor: 'owner', now: now - 30 * day,
  })
  createRelation(store, {
    subjectId: 'default', fromEntityId: xiaolin.entity.id, toEntityId: qinghe.entity.id,
    kind: 'works_on', status: 'confirmed', confidence: 0.9, originType: 'user_direct',
    evidence: [{ evidence_kind: 'episode', evidence_ref: 'episode:ep-proj', source_key: 'episode:ep-proj' }],
    actor: 'owner', now: now - 10 * day,
  })
  return { entries: 10, episodes: 1, entities: 2 }
}

export function scoreCase(got, { expect = [], forbid = [], top = null } = {}) {
  const ids = (Array.isArray(got) ? got : []).map((item) => (typeof item === 'string' ? item : item?.id))
  const topK = ids.slice(0, EVAL_TOP_K)
  const missing = (Array.isArray(expect) ? expect : []).filter((id) => !topK.includes(id))
  const forbidden = (Array.isArray(forbid) ? forbid : []).filter((id) => topK.includes(id))
  const topOk = Array.isArray(top) ? top.every((id, index) => ids[index] === id) : true
  return {
    ids: topK,
    missing,
    forbidden,
    topOk,
    pass: missing.length === 0 && forbidden.length === 0 && topOk,
  }
}

const BASELINE_FLAGS = Object.freeze({ timeWindow: false, entityBoost: false, mmr: false, recentDecay: false })

async function runCase(core, testCase, flags) {
  const options = { budget: 3, subjectId: 'default', ...flags }
  const got = await core.recall(testCase.query, options)
  const score = scoreCase(got, testCase)
  const chars = (Array.isArray(got) ? got : [])
    .reduce((sum, item) => sum + (typeof item?.content === 'string' ? item.content.length : 0), 0)
  return { score, ids: score.ids, chars }
}

/**
 * Run the whole fixture: measured (current pipeline) vs baseline (switches off).
 * @param {{ now?: number, cases?: Array<object> }} [options]
 */
export async function runEval({ now = null, cases = null } = {}) {
  const fixture = loadEvalFixture()
  const at = (Number.isFinite(Number(now)) && Number(now) > 0) ? Number(now) : (Number(fixture.now) || Date.now())
  const list = Array.isArray(cases) ? cases : fixture.cases
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const corpus = seedEvalStore(store, { now: at })
    const core = new LifeCore(store, DeterministicModel, { now: () => at })
    const results = []
    for (const testCase of list) {
      const measuredFlags = testCase.measuredFlags && typeof testCase.measuredFlags === 'object'
        ? testCase.measuredFlags : {}
      const baselineFlags = testCase.baselineFlags && typeof testCase.baselineFlags === 'object'
        ? testCase.baselineFlags : {}
      const measured = await runCase(core, testCase, measuredFlags)
      const baseline = await runCase(core, testCase, { ...BASELINE_FLAGS, ...baselineFlags })
      // v2.57.0 注入治理：同一 fixture 再用「工作模式」的预算（1 条）跑一遍，
      // 看压到 1 条时还能不能命中（有/无注入对照的代价侧）。
      const workMode = await runCase(core, testCase, { ...measuredFlags, budget: 1 })
      results.push({
        id: testCase.id, kind: testCase.kind, query: testCase.query,
        measured: measured.ids, measuredPass: measured.score.pass, missing: measured.score.missing, forbidden: measured.score.forbidden,
        baseline: baseline.ids, baselinePass: baseline.score.pass,
        chars: measured.chars,
        workMode: workMode.ids, workModePass: workMode.score.pass,
      })
    }
    const decay = {
      usedHalfLifeDays: usageHalfLifeDays({ recall_count: 5, unique_query_count: 3, usage_score: 0.8, last_recalled_at: at - 2 * EVAL_DAY }, { now: at }),
      unusedHalfLifeDays: usageHalfLifeDays({ recall_count: 0, unique_query_count: 0, usage_score: 0 }, { now: at }),
      baseHalfLifeDays: USAGE_DECAY.baseHalfLifeDays,
      strengthAt60d: {
        used: decayedStrength(1, 60, 110),
        unused: decayedStrength(1, 60, 30),
      },
    }
    const summary = {
      total: results.length,
      measuredPass: results.filter((item) => item.measuredPass).length,
      baselinePass: results.filter((item) => item.baselinePass).length,
      injectedChars: results.reduce((sum, item) => sum + (item.chars ?? 0), 0),
      workModePass: results.filter((item) => item.workModePass).length,
    }
    // v2.57.0 A/B：有注入（measured）vs 无注入（同一 corpus，recall 结果为空 → 无
    // 记忆可用）。无注入一方定义上 0 命中，用来说明注入带来的收益；成本侧是
    // 4 条查询实际注入的字数。
    const ab = {
      withInjection: { pass: summary.measuredPass, total: results.length, injectedChars: summary.injectedChars },
      withoutInjection: { pass: 0, total: results.length, injectedChars: 0 },
      workModeCap: { pass: summary.workModePass, total: results.length, maxItems: 1 },
    }
    return { ok: true, now: at, corpus, decay, results, summary, ab }
  } finally { store.close() }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href
if (isMain) {
  const report = await runEval()
  console.log(JSON.stringify(report, null, 2))
}
