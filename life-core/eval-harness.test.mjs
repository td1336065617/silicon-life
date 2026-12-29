/**
 * v2.39.0 小评测 harness: query→期望命中 fixture；measured 全过、baseline 有不过的.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { runEval, scoreCase } from './eval-harness.mjs'

test('v2.39 eval: measured 全过、baseline 至少 1 例不过；decay 按使用拉长', async () => {
  const report = await runEval()
  assert.equal(report.ok, true)
  assert.equal(report.summary.total, 4)
  assert.equal(report.summary.measuredPass, report.summary.total)
  assert.ok(report.summary.baselinePass < report.summary.measuredPass, 'baseline 应该更差')
  assert.ok(report.decay.usedHalfLifeDays > report.decay.unusedHalfLifeDays)
  const timeCase = report.results.find((item) => item.id === 'time-current')
  assert.equal(timeCase.measuredPass, true)
  assert.equal(timeCase.baselinePass, false)
  assert.ok(timeCase.measured.includes('me-home'))
})

test('v2.39 eval: scoreCase — expect / forbid / top 顺序', () => {
  assert.equal(scoreCase(['a', 'b'], { expect: ['a'] }).pass, true)
  assert.equal(scoreCase(['a', 'b'], { expect: ['c'] }).pass, false)
  assert.equal(scoreCase(['a', 'b'], { forbid: ['b'] }).pass, false)
  assert.equal(scoreCase(['a', 'b'], { expect: ['b'], top: ['b', 'a'] }).pass, false)
  assert.equal(scoreCase(['b', 'a'], { expect: ['b'], top: ['b', 'a'] }).pass, true)
})
