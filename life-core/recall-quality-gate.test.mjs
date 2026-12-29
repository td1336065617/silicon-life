/**
 * v2.23.0 注入质量：cue 噪声闸 / 短 cue 门槛 / uncertain 档 / 近义去重。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyCueNoise,
  normalizeCueText,
  relevanceFloorForCue,
  filterUncertainCandidates,
  dedupeNearDuplicates,
  normalizeRecallQualitySettings,
  resolveRecallQualitySettings,
  RECALL_QUALITY_DEFAULTS,
} from './recall-quality-gate.mjs'

test('classifyCueNoise: 寒暄/确认/短指令/纯标点是 noise，真短问题不是', () => {
  for (const cue of ['好', '好的', '嗯', '嗯嗯', '继续', ' ok ', 'OK!', 'go on', '继续。', '谢谢', '???', '……', '']) {
    assert.equal(classifyCueNoise(cue).noise, true, `expected noise: ${JSON.stringify(cue)}`)
  }
  for (const cue of ['你是谁', '为什么', '护手霜', '今天天气怎么样', '帮我查一下这个 bug', 'why does recall fail?']) {
    assert.equal(classifyCueNoise(cue).noise, false, `expected NOT noise: ${JSON.stringify(cue)}`)
  }
  assert.equal(classifyCueNoise('好的').reason, 'ack')
  assert.equal(classifyCueNoise('...').reason, 'punctuation_only')
  assert.equal(normalizeCueText(' 好。 '), '好')
})

test('relevanceFloorForCue: 短 cue 抬高到 0.62，长 cue 保持 0.50，可配', () => {
  assert.equal(relevanceFloorForCue('护手霜', RECALL_QUALITY_DEFAULTS), 0.62)
  assert.equal(relevanceFloorForCue('护手霜', { ...RECALL_QUALITY_DEFAULTS, shortCueChars: 2 }), 0.5)
  assert.equal(relevanceFloorForCue('今天下午我们讨论过的那个护手霜问题', RECALL_QUALITY_DEFAULTS), 0.5)
  assert.equal(relevanceFloorForCue('护手霜', { ...RECALL_QUALITY_DEFAULTS, shortCueFloor: 0.7 }), 0.7)
  assert.equal(relevanceFloorForCue('', RECALL_QUALITY_DEFAULTS), 0.5)
})

test('filterUncertainCandidates: uncertain 默认挡下，allowUncertain 放行；stable/assoc 保留', () => {
  const stableEntry = {
    id: 'entry-stable', content: '青柠味的护手霜放在书桌第二格',
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.9, semanticScore: null,
  }
  const assocEpisode = {
    id: 'ep-assoc', content: '我买了一支护手霜', source_kind: 'episode', derivation: 'direct',
    semanticScore: 0.6,
  }
  const uncertainDerived = {
    id: 'entry-derived', content: '它自己从几段对话里缩出来的话',
    source_kind: 'memory_entry', derivation: 'derived_summary', strength: 0.1, semanticScore: 0.2,
  }
  const corrected = {
    id: 'ep-corrected', content: '已经更正过的旧说法', source_kind: 'episode', derivation: 'direct',
    semanticScore: 0.9, corrected: true,
  }
  const candidates = [stableEntry, assocEpisode, uncertainDerived, corrected]

  const strict = filterUncertainCandidates(candidates)
  assert.deepEqual(strict.kept.map((item) => item.id), ['entry-stable', 'ep-assoc'])
  assert.deepEqual(strict.suppressed, [
    { id: 'entry-derived', reason: 'uncertain_tier' },
    { id: 'ep-corrected', reason: 'uncertain_tier' },
  ])

  const open = filterUncertainCandidates(candidates, { allowUncertain: true })
  assert.equal(open.kept.length, 4)
  assert.equal(open.suppressed.length, 0)
})

test('dedupeNearDuplicates: 近义的两条只留排名靠前的，内容不同的保留', () => {
  const candidates = [
    { id: 'a', content: '青柠味的护手霜放在书桌第二格' },
    { id: 'b', content: '青柠味护手霜放在书桌第二格' },
    { id: 'c', content: '今天下午三点要开项目评审会' },
  ]
  const result = dedupeNearDuplicates(candidates)
  assert.deepEqual(result.kept.map((item) => item.id), ['a', 'c'])
  assert.deepEqual(result.suppressed, [{ id: 'b', reason: 'near_duplicate' }])
})

test('settings: 缺省/坏值回落默认，env 覆盖设置', () => {
  assert.deepEqual(normalizeRecallQualitySettings(undefined), { ...RECALL_QUALITY_DEFAULTS })
  const bad = normalizeRecallQualitySettings({ noiseGate: 'yes', shortCueChars: 999, shortCueFloor: 9 })
  assert.equal(bad.noiseGate, true)
  assert.equal(bad.shortCueChars, 40)
  assert.equal(bad.shortCueFloor, 0.99)
  const env = resolveRecallQualitySettings({ allowUncertain: false, shortCueChars: 5 }, {
    LIFE_RECALL_ALLOW_UNCERTAIN: '1', LIFE_RECALL_SHORT_CUE_FLOOR: '0.7',
  })
  assert.equal(env.allowUncertain, true)
  assert.equal(env.shortCueFloor, 0.7)
  assert.equal(env.shortCueChars, 5)
})
