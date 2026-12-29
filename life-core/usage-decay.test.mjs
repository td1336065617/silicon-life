/**
 * v2.39.0 衰减按使用加强: usageHalfLifeDays / decayedStrength.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { USAGE_DECAY, usageHalfLifeDays, decayedStrength } from './usage-decay.mjs'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

test('v2.39 usage-decay: 没被召回过的条目仍是 30 天半衰期', () => {
  assert.equal(usageHalfLifeDays({}), USAGE_DECAY.baseHalfLifeDays)
  assert.equal(usageHalfLifeDays({ recall_count: 0, unique_query_count: 0, usage_score: 0 }, { now: NOW }), 30)
  assert.equal(usageHalfLifeDays(null), 30)
})

test('v2.39 usage-decay: recall_count / unique_query_count / usage_score / last_recalled_at 拉长半衰期', () => {
  const row = { recall_count: 5, unique_query_count: 3, usage_score: 0.8, last_recalled_at: NOW - 2 * DAY }
  assert.equal(usageHalfLifeDays(row, { now: NOW }), 149)
  const old = { ...row, last_recalled_at: NOW - 100 * DAY }
  assert.equal(usageHalfLifeDays(old, { now: NOW }), 119, '很久没召回了 → 不再加最近召回奖励')
  const capped = { recall_count: 999, unique_query_count: 999, usage_score: 1, last_recalled_at: NOW }
  assert.ok(usageHalfLifeDays(capped, { now: NOW }) <= USAGE_DECAY.maxHalfLifeDays)
})

test('v2.39 usage-decay: 用过的记忆衰减更慢（60 天后 strength 更高）', () => {
  const usedHalfLife = usageHalfLifeDays({ recall_count: 5, unique_query_count: 3, usage_score: 0.8, last_recalled_at: NOW - 2 * DAY }, { now: NOW })
  const unusedHalfLife = usageHalfLifeDays({})
  const used = decayedStrength(1, 60, usedHalfLife)
  const unused = decayedStrength(1, 60, unusedHalfLife)
  assert.ok(used > unused, `used ${used} > unused ${unused}`)
  assert.ok(Math.abs(unused - 0.25) < 1e-9)
})
