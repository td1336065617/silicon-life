/**
 * v2.66.0 召回相关性门：语义单独弱相关不入（默认 0.82）、冷却后相对门（默认关）、
 * 冷却高相似覆盖（默认关）+ 设置 normalize/env 解析 + 注入计数窗口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RECALL_QUALITY_DEFAULTS, normalizeRecallQualitySettings, resolveRecallQualitySettings,
  filterSemanticOnlyWeak, isHighSimCooldownOverride, shouldBlockWeakAfterCooldown,
} from './recall-quality-gate.mjs'
import { injectedCountsWithinWindow } from './recall-governance.mjs'

test('v2.66 默认值：semanticOnlyFloor 0.82 默认开；相对门与冷却覆盖默认关', () => {
  assert.equal(RECALL_QUALITY_DEFAULTS.semanticOnlyFloor, 0.82)
  assert.equal(RECALL_QUALITY_DEFAULTS.relativeGate, 0)
  assert.equal(RECALL_QUALITY_DEFAULTS.relativeGateLexExempt, 0.3)
  assert.equal(RECALL_QUALITY_DEFAULTS.cooldownHighSimOverride, false)
  assert.equal(RECALL_QUALITY_DEFAULTS.cooldownHighSimSemFloor, 0.85)
  assert.equal(RECALL_QUALITY_DEFAULTS.cooldownHighSimLexFloor, 0.3)
  const d = normalizeRecallQualitySettings({})
  assert.equal(d.semanticOnlyFloor, 0.82)
  assert.equal(d.relativeGate, 0)
  assert.equal(d.cooldownHighSimOverride, false)
  // 旧设置没有新键 → 取默认；显式 0 关闭 semanticOnlyFloor
  assert.equal(normalizeRecallQualitySettings({ semanticOnlyFloor: 0 }).semanticOnlyFloor, 0)
  // 越界 clamp
  assert.equal(normalizeRecallQualitySettings({ semanticOnlyFloor: 3 }).semanticOnlyFloor, 1)
  assert.equal(normalizeRecallQualitySettings({ semanticOnlyFloor: -1 }).semanticOnlyFloor, 0)
  assert.equal(normalizeRecallQualitySettings({ relativeGate: 0.7 }).relativeGate, 0.7)
})

test('v2.66 env override：阈值/开关可调，非法值回默认', () => {
  const r = resolveRecallQualitySettings({}, {
    LIFE_RECALL_SEMANTIC_ONLY_FLOOR: '0',
    LIFE_RECALL_RELATIVE_GATE: '0.7',
    LIFE_RECALL_COOLDOWN_HIGH_SIM_OVERRIDE: '1',
  })
  assert.equal(r.semanticOnlyFloor, 0)
  assert.equal(r.relativeGate, 0.7)
  assert.equal(r.cooldownHighSimOverride, true)
  const bad = resolveRecallQualitySettings({}, {
    LIFE_RECALL_SEMANTIC_ONLY_FLOOR: 'bogus',
    LIFE_RECALL_RELATIVE_GATE: 'bogus',
    LIFE_RECALL_COOLDOWN_HIGH_SIM_OVERRIDE: 'maybe',
  })
  assert.equal(bad.semanticOnlyFloor, 0.82)
  assert.equal(bad.relativeGate, 0)
  assert.equal(bad.cooldownHighSimOverride, false)
  const envWins = resolveRecallQualitySettings({ semanticOnlyFloor: 0.9 }, { LIFE_RECALL_SEMANTIC_ONLY_FLOOR: '0.85' })
  assert.equal(envWins.semanticOnlyFloor, 0.85)
})

test('filterSemanticOnlyWeak: lex=0 且 sem<0.82 挡；sem≥0.82 / lex>0 / exact / 缺语义分 放', () => {
  const weak = { id: 'weak', lexicalScore: 0, semanticScore: 0.772, content: '清理测试数据' }
  const strongSem = { id: 'sem83', lexicalScore: 0, semanticScore: 0.83 }
  const lexHit = { id: 'lex', lexicalScore: 0.1, semanticScore: 0.2 }
  const exact = { id: 'exact', lexicalScore: 0, semanticScore: 0, exact: true }
  const noSem = { id: 'nosem', lexicalScore: 0, content: 'fts only' }
  const nullSem = { id: 'nullsem', lexicalScore: 0, semanticScore: null }
  const res = filterSemanticOnlyWeak([weak, strongSem, lexHit, exact, noSem, nullSem])
  assert.deepEqual(res.kept.map((x) => x.id), ['sem83', 'lex', 'exact', 'nosem', 'nullsem'])
  assert.deepEqual(res.suppressed, [{ id: 'weak', reason: 'semantic_only_weak' }])
  // 阈值边界：等于阈值放行、略低挡住
  const edge = filterSemanticOnlyWeak(
    [{ id: 'eq', lexicalScore: 0, semanticScore: 0.82 }, { id: 'lt', lexicalScore: 0, semanticScore: 0.8199 }],
    { floor: 0.82 },
  )
  assert.deepEqual(edge.kept.map((x) => x.id), ['eq'])
  assert.deepEqual(edge.suppressed.map((x) => x.id), ['lt'])
  // 0.85 更严：sem 0.84 的 lex=0 也挡
  const strict = filterSemanticOnlyWeak([{ id: 's84', lexicalScore: 0, semanticScore: 0.84 }], { floor: 0.85 })
  assert.equal(strict.kept.length, 0)
  // floor 0 = 关
  const off = filterSemanticOnlyWeak([weak], { floor: 0 })
  assert.deepEqual(off.kept.map((x) => x.id), ['weak'])
  assert.equal(off.suppressed.length, 0)
})

test('filterSemanticOnlyWeak: 高相关（lex≥0.3 或 sem≥0.82）不误伤', () => {
  const items = [
    { id: 'a', lexicalScore: 0.3, semanticScore: 0.1 },
    { id: 'b', lexicalScore: 0.0, semanticScore: 0.9 },
    { id: 'c', lexicalScore: 0.56, semanticScore: 0 },
  ]
  const res = filterSemanticOnlyWeak(items)
  assert.deepEqual(res.kept.map((x) => x.id), ['a', 'b', 'c'])
  assert.equal(res.suppressed.length, 0)
})

test('shouldBlockWeakAfterCooldown: 默认关；开 0.7 时 post<0.7×pre 挡，存活 lex≥0.3 例外', () => {
  const off = shouldBlockWeakAfterCooldown({
    survivorTopScore: 0.49, preFilterTopScore: 0.74, survivorLexicalScore: 0,
  })
  assert.equal(off, false)
  const on = { relativeGate: 0.7, relativeGateLexExempt: 0.3 }
  assert.equal(shouldBlockWeakAfterCooldown({
    survivorTopScore: 0.49, preFilterTopScore: 0.74, survivorLexicalScore: 0, settings: on,
  }), true)
  // 0.52 >= 0.7×0.74=0.518 → 不挡
  assert.equal(shouldBlockWeakAfterCooldown({
    survivorTopScore: 0.52, preFilterTopScore: 0.74, survivorLexicalScore: 0, settings: on,
  }), false)
  // 有词面支撑（lex≥0.3）→ 不挡
  assert.equal(shouldBlockWeakAfterCooldown({
    survivorTopScore: 0.49, preFilterTopScore: 0.74, survivorLexicalScore: 0.3, settings: on,
  }), false)
  assert.equal(shouldBlockWeakAfterCooldown({
    survivorTopScore: 0.49, preFilterTopScore: 0.74, survivorLexicalScore: 0.29, settings: on,
  }), true)
  // 空/零分不误挡
  assert.equal(shouldBlockWeakAfterCooldown({ survivorTopScore: 0, preFilterTopScore: 0.74, settings: on }), false)
  assert.equal(shouldBlockWeakAfterCooldown({ survivorTopScore: 0.49, preFilterTopScore: 0, settings: on }), false)
})

test('isHighSimCooldownOverride: sem≥0.85 或 lex≥0.3 才放，其它不放', () => {
  assert.equal(isHighSimCooldownOverride({ semanticScore: 0.85, lexicalScore: 0 }), true)
  assert.equal(isHighSimCooldownOverride({ semanticScore: 0.84, lexicalScore: 0 }), false)
  assert.equal(isHighSimCooldownOverride({ semanticScore: 0, lexicalScore: 0.3 }), true)
  assert.equal(isHighSimCooldownOverride({ semanticScore: 0.2, lexicalScore: 0.29 }), false)
  assert.equal(isHighSimCooldownOverride({}), false)
  assert.equal(isHighSimCooldownOverride({ semanticScore: 0.86, lexicalScore: 0 }, {
    cooldownHighSimSemFloor: 0.9, cooldownHighSimLexFloor: 0.4,
  }), false)
})

test('injectedCountsWithinWindow: 按 id 计数、排除当前 trace、坏 JSON 容错', () => {
  const rows = [
    { id: 'recall:s:1', trace_json: JSON.stringify({ injected: [{ id: 'a' }, { id: 'b' }] }) },
    { id: 'recall:s:2', trace_json: JSON.stringify({ injected: [{ id: 'a' }] }) },
    { id: 'recall:s:3', trace_json: 'not json' },
    { id: 'recall:s:4', trace_json: JSON.stringify({ injected: [] }) },
  ]
  const fakeDb = { prepare: () => ({ all: () => rows }) }
  const all = injectedCountsWithinWindow(fakeDb, { sinceMs: 1 })
  assert.equal(all.get('a'), 2)
  assert.equal(all.get('b'), 1)
  const excluded = injectedCountsWithinWindow(fakeDb, { sinceMs: 1, excludeTraceId: 'recall:s:2' })
  assert.equal(excluded.get('a'), 1)
  assert.equal(injectedCountsWithinWindow(null, { sinceMs: 1 }).size, 0)
})
