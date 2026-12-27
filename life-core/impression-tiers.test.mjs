/**
 * Batch 5 FR-27: three-tier impression (stable / assoc / uncertain), tier
 * thresholds, and "免责腔外移": the caution wording lives in the tier label
 * and the structural tag, not appended as a disclaimer to every sentence.
 *
 * - Old behaviour (no `impressionTiers` option) stays byte-identical: no
 *   "我记得", no `impression` on result/selected.
 * - With `impressionTiers: true`, every selected item gets an `impression`
 *   ({tier,label,text,tag}) and the body uses "我记得……「…」" wording.
 * - Structural tag `[memory:tier=…]` is NEVER in the body text.
 * - conflict / corrected / derived_summary can never be `stable`; an episode
 *   can never be `stable`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEnvelope,
  gateCandidates,
  impressionFor,
  impressionTag,
  IMPRESSION_TEXTS,
  DEFAULT_IMPRESSION_THRESHOLDS,
} from './trust-gate.mjs'

const envelope = (id, content) => createEnvelope({
  id: `recall:${id}`,
  content_ref: id,
  content,
  origin_type: 'user_direct',
  trust_level: 'trusted_user',
  sensitivity: 'normal',
  scope: 'local',
  relationship_scope: 'owner',
})

const candidate = (id, content, extra = {}) => ({
  id,
  content,
  source_kind: extra.sourceKind ?? 'memory_entry',
  derivation: extra.derivation ?? 'direct',
  strength: extra.strength,
  semanticScore: extra.semanticScore,
  exact: extra.exact,
  conflict: extra.conflict,
  corrected: extra.corrected,
  unconfirmed: extra.unconfirmed,
  envelope: envelope(id, content),
})

test('impressionFor: stable needs entry+direct+semantic>=0.75+strength>=0.6', () => {
  const stable = impressionFor({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.8, semanticScore: 0.8,
  })
  assert.equal(stable.tier, 'stable')
  assert.equal(stable.text, IMPRESSION_TEXTS.stable)
  assert.equal(stable.tag, '[memory:tier=stable]')
  assert.equal(impressionTag('stable'), '[memory:tier=stable]')

  // semantic below the stable line but >= assoc line -> assoc
  assert.equal(impressionFor({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.8, semanticScore: 0.6,
  }).tier, 'assoc')
  // semantic below assoc line -> uncertain
  assert.equal(impressionFor({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.8, semanticScore: 0.5,
  }).tier, 'uncertain')
  // strength below uncertain line -> uncertain even with a perfect semantic score
  assert.equal(impressionFor({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.2, semanticScore: 0.99,
  }).tier, 'uncertain')
  // exact hit can substitute for the semantic score on a direct strong entry
  assert.equal(impressionFor({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.7, semanticScore: null, exact: true,
  }).tier, 'stable')
})

test('impressionFor: derived_summary / corrected / conflict / episode never stable', () => {
  const base = { source_kind: 'memory_entry', derivation: 'direct', strength: 0.9, semanticScore: 0.95 }
  assert.equal(impressionFor({ ...base, derivation: 'derived_summary' }).tier, 'uncertain')
  assert.notEqual(impressionFor({ ...base, corrected: true }).tier, 'stable')
  assert.notEqual(impressionFor({ ...base, unconfirmed: true }).tier, 'stable')
  assert.equal(impressionFor({ ...base, conflict: true }).tier, 'assoc')
  assert.notEqual(impressionFor({ ...base, source_kind: 'episode' }).tier, 'stable')
  assert.equal(impressionFor({ ...base, source_kind: 'episode', exact: true }).tier, 'assoc')
})

test('impressionFor: custom thresholds shift the tier boundaries', () => {
  const item = { source_kind: 'memory_entry', derivation: 'direct', strength: 0.5, semanticScore: 0.7 }
  assert.equal(impressionFor(item).tier, 'assoc')
  assert.equal(impressionFor(item, { thresholds: { stableSemantic: 0.65, stableStrength: 0.45 } }).tier, 'stable')
  assert.ok(DEFAULT_IMPRESSION_THRESHOLDS.stableSemantic > DEFAULT_IMPRESSION_THRESHOLDS.assocSemantic)
})

test('gateCandidates without impressionTiers keeps the old body and no impression field', () => {
  const result = gateCandidates([candidate('e1', '我们约好周五去看展', { strength: 0.9, semanticScore: 0.9 })], {
    cue: '看展', relationshipScope: 'owner', maxItems: 3, maxChars: 1200, maxTokens: 800,
  })
  assert.equal(result.selected.length, 1)
  assert.equal(result.selected[0].impression, undefined)
  assert.equal(result.impression ?? null, null)
  assert.equal(result.text.includes('我记得……「'), false)
  assert.equal(result.text.includes('[memory:tier='), false)
})

test('gateCandidates with impressionTiers writes tiered wording into the body and tags only into metadata', () => {
  const result = gateCandidates([
    candidate('e1', '我们约好周五去看展', { strength: 0.9, semanticScore: 0.9 }),
    candidate('e2', '楼下的桂花开了', { strength: 0.5, semanticScore: 0.6 }),
  ], {
    cue: '看展', relationshipScope: 'owner', maxItems: 3, maxChars: 1200, maxTokens: 800, impressionTiers: true,
  })
  assert.equal(result.selected.length, 2)
  assert.equal(result.impressions.length, 2)
  const tiers = result.selected.map((item) => item.impression.tier)
  assert.deepEqual(tiers, ['stable', 'assoc'])
  assert.equal(result.impression.tier, 'stable')
  assert.ok(result.text.includes('我记得……「我们约好周五去看展」'), result.text)
  assert.ok(result.text.includes('我隐约记得……「楼下的桂花开了」'), result.text)
  // structural tags are metadata only, never in the sentence body
  assert.equal(result.text.includes('[memory:tier='), false)
  for (const item of result.selected) {
    assert.match(item.impression.tag, /^\[memory:tier=(stable|assoc|uncertain)\]$/)
    assert.ok(result.impressions.some((x) => x.id === item.id && x.tag === item.impression.tag))
  }
})

test('gateCandidates impressionTiers: corrected items never get stable wording', () => {
  const result = gateCandidates([
    candidate('e2', '被纠正过的一件事', { strength: 0.9, semanticScore: 0.95, corrected: true }),
  ], {
    cue: '事', relationshipScope: 'owner', maxItems: 3, maxChars: 1200, maxTokens: 800, impressionTiers: true,
  })
  assert.equal(result.selected.length, 1)
  assert.notEqual(result.selected[0].impression.tier, 'stable')
  assert.equal(result.text.includes('我记得……「被纠正过的一件事」'), false)
})
