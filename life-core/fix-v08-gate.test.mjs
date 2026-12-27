/**
 * v0.8 audit fix-closure — §9.1 gate admission floor (opt-in minRelevance) and
 * the FR-27 impression correction rule (corrected/unconfirmed → uncertain).
 *
 * The legacy default (minRelevance 0) must stay exactly as before: the floor
 * only applies when a caller opts in — capture.js and the four-arm benchmark
 * pass the same exported constant GATE_ADMISSION_V1.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEnvelope, gateCandidates, impressionFor, GATE_ADMISSION_V1, IMPRESSION_LABELS,
} from './trust-gate.mjs'

const NOW = 1_800_000_000_000

function env(overrides = {}) {
  return createEnvelope({
    origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local', ...overrides,
  }, { now: NOW })
}

function candidate(id, content, extra = {}) {
  return { id, content, envelope: env(), confidence: 0.5, ...extra }
}

const baseOptions = (cue, extra = {}) => ({
  cue, now: NOW, scope: 'local', relationshipScope: 'owner',
  maxItems: 3, maxChars: 1200, maxTokens: 800, ...extra,
})

test('minRelevance default (0) keeps legacy behaviour: low-relevance candidates still admitted', () => {
  const cue = '苹果很甜'
  const items = [
    candidate('low', '今天天气预报说有雨'),
    candidate('high', '苹果很甜，我喜欢吃苹果'),
  ]
  const legacy = gateCandidates(items, baseOptions(cue))
  const explicitZero = gateCandidates(items, baseOptions(cue, { minRelevance: 0 }))
  assert.equal(legacy.empty, false)
  assert.equal(legacy.selected.length, 2, 'no floor: every admissible candidate is injected')
  assert.deepEqual(legacy.selected, explicitZero.selected)
  assert.equal(legacy.text, explicitZero.text)
  assert.equal(legacy.rejected.some((item) => item.reasons.includes('relevance_below_floor')), false)
})

test('minRelevance rejects a low-relevance candidate with relevance_below_floor, keeps an exact hit', () => {
  const cue = '苹果很甜'
  const items = [
    candidate('low', '今天天气预报说有雨'),
    candidate('exact', '完全无关但精确命中', { exact: true }),
    candidate('high', '苹果很甜，我喜欢吃苹果'),
  ]
  const result = gateCandidates(items, baseOptions(cue, { minRelevance: 0.5 }))
  assert.equal(result.empty, false)
  const rejectedLow = result.rejected.find((item) => item.id === 'low')
  assert.ok(rejectedLow, 'low relevance candidate is rejected')
  assert.ok(rejectedLow.reasons.includes('relevance_below_floor'))
  assert.ok(result.selected.some((item) => item.id === 'exact'), 'an exact hit is never dropped by the floor')
  assert.ok(result.selected.some((item) => item.id === 'high'))
  assert.equal(result.selected.some((item) => item.id === 'low'), false)
})

test('minRelevance: when every candidate is below the floor, the result is empty with reason relevance_below_floor', () => {
  const cue = '苹果很甜'
  const items = [
    candidate('low1', '今天天气预报说有雨'),
    candidate('low2', '地铁今天延误了十分钟'),
  ]
  const result = gateCandidates(items, baseOptions(cue, { minRelevance: 0.5 }))
  assert.equal(result.empty, true)
  assert.equal(result.reason, 'relevance_below_floor')
  assert.equal(result.count, 0)
  assert.equal(result.text, '')
  assert.equal(result.selected.length, 0)
  assert.ok(result.rejected.every((item) => item.reasons.includes('relevance_below_floor')))
})

test('GATE_ADMISSION_V1 is the calibrated §9.1 floor (0.50, scan 0.40–0.55)', () => {
  assert.deepEqual({ ...GATE_ADMISSION_V1 }, { minRelevance: 0.5 })
})

test('B4: impressionFor maps corrected / unconfirmed replacements to uncertain (even strong direct entries)', () => {
  const directStrong = {
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.95, semanticScore: 0.9,
  }
  assert.equal(impressionFor(directStrong).tier, 'stable')
  const corrected = impressionFor({ ...directStrong, corrected: true })
  assert.equal(corrected.tier, 'uncertain')
  assert.equal(corrected.label, IMPRESSION_LABELS.uncertain)
  const unconfirmed = impressionFor({ ...directStrong, unconfirmed: true })
  assert.equal(unconfirmed.tier, 'uncertain')
  // An unresolved conflict keeps its own (assoc) tier.
  assert.equal(impressionFor({ ...directStrong, conflict: true }).tier, 'assoc')
})
