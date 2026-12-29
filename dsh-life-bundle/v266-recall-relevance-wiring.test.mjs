/**
 * v2.66.0 召回相关性门接线：capture.js 调用了语义门 / 相对门 / 冷却高相似覆盖，
 * 并把新 reason 写进 trace。静态断言（防止改回旧代码/漏调用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('./capture.js', import.meta.url), 'utf8')

test('v2.66 capture 接线：语义门 / 相对门 / 冷却覆盖 / 新 reason 都在', () => {
  assert.match(src, /filterSemanticOnlyWeak\(qualityFiltered, \{ floor: recallQuality\.semanticOnlyFloor \}\)/)
  assert.match(src, /shouldBlockWeakAfterCooldown\(\{/)
  assert.match(src, /injectedCountsWithinWindow\(store\.db/)
  assert.match(src, /isHighSimCooldownOverride\(item, recallQuality\)/)
  assert.match(src, /reason: 'semantic_only_weak'/)
  assert.match(src, /reason: 'weak_after_cooldown'/)
  assert.match(src, /recallQuality\.cooldownHighSimOverride/)
  assert.match(src, /recallQuality\.relativeGate/)
  assert.match(src, /semanticOnlyWeak/)
})
