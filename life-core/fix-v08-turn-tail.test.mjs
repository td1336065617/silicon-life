/**
 * v0.8 audit fix-closure — turn-tail / recall-trace (B4/B5/B6/B13):
 *   B13 turn numbers accept only non-negative integers (3.9 / 3e0 rejected);
 *   B5  old writers stored turn TEXT '3.0'; the lookup and the encoded count
 *       accept both '3' and '3.0';
 *   B6  the bar is shown/counted from `injected` (recalled-but-not-injected is
 *       hidden);
 *   B4  the detail card prefers the tier stored in the trace.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { createRecallTraceStore } from './recall-trace.mjs'
import { buildTurnTail, turnTailDetail, turnTailKey } from './turn-tail.mjs'
import { IMPRESSION_LABELS } from './trust-gate.mjs'

function setup() {
  const store = new LifeStore(':memory:', { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  store.appendEpisode({ id: 'e1', subjectId: 'default', content: '来源片段', sourceId: 'src-1' })
  store.insertMemoryEntry({
    id: 'm1', subject_id: 'default', kind: 'fact', content: '我喜欢喝拿铁', status: 'active',
    derivation: 'direct', injectable: 1, confidence: 0.9, importance: 0.8, strength: 0.95,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' }]),
    created_at: 1000, updated_at: 1000,
  })
  return store
}

function saveTrace(store, { id, sessionId = 'sess', turnId = '3', turnKey = 'sess:3', selected = ['m1'], injected = ['m1'], impression = null, checked = [] }) {
  // enforcePolicy:false mirrors the existing turn-tail tests: these fixtures
  // seed trace rows directly (envelope policy is exercised elsewhere).
  return createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false }).save({
    id, subjectId: 'default', sessionId, turnId, turnKey,
    cue: '拿铁', checked, selected, injected, reason: injected.length ? 'hybrid_hit' : 'no_hit',
    budget: { maxItems: 3, usedItems: injected.length },
    ...(impression ? { impression } : {}),
  })
}

test('B13: normalizeTurnNumber accepts only non-negative integer turn strings', () => {
  assert.equal(turnTailKey('s', '3'), 's:3')
  assert.equal(turnTailKey('s', 3), 's:3')
  assert.equal(turnTailKey('s', ' 3 '), 's:3')
  assert.equal(turnTailKey('s', '0'), 's:0')
  for (const bad of ['3.9', '3e0', '-1', '3.0', 'abc', '']) {
    assert.equal(turnTailKey('s', bad), null, `turn ${JSON.stringify(bad)} must be rejected`)
  }
  assert.equal(turnTailKey('s', -1), null)
  assert.equal(turnTailKey('s', 3.9), null)
  assert.equal(turnTailKey('s', null), null)
})

test('B5: encoded count matches episodes written as "3" and legacy "3.0"; a legacy trace row is still found', () => {
  const store = setup()
  try {
    // New writer: turn id as string '3'; legacy writer: TEXT affinity '3.0'.
    store.appendEpisode({ id: 'ep-new', subjectId: 'default', content: '第一句', sessionId: 'sess', turnId: '3', role: 'user', sourceId: 'src-1' })
    store.appendEpisode({ id: 'ep-legacy', subjectId: 'default', content: '第二句', sessionId: 'sess', turnId: '3.0', role: 'user', sourceId: 'src-1' })
    // A legacy trace row whose turn_id column is '3.0' (id is not the canonical recall:sess:3).
    store.db.prepare(`UPDATE recall_traces SET turn_id = '3.0' WHERE id = '__none__'`).run()
    saveTrace(store, { id: 'legacy-trace', turnId: '3.0', turnKey: 'sess:3', selected: ['m1'], injected: ['m1'] })

    const tail = buildTurnTail({ store, sessionId: 'sess', turn: '3', subjectId: 'default' })
    assert.equal(tail.visible, true)
    assert.equal(tail.encoded, 2, 'both "3" and legacy "3.0" episodes are counted')
    assert.equal(tail.turnKey, 'sess:3')
    assert.equal(tail.traceId, 'legacy-trace', 'legacy trace row is found via the "3.0" fallback lookup')
  } finally { store.close() }
})

test('B6: visible and displayed count come from injected, not recalled', () => {
  const store = setup()
  try {
    saveTrace(store, { id: 'recall:sess:3', selected: ['m1', 'e1'], injected: [] })
    const hidden = buildTurnTail({ store, sessionId: 'sess', turn: '3', subjectId: 'default' })
    assert.equal(hidden.visible, false, 'recalled-but-not-injected trace stays hidden')
    assert.equal(hidden.recalled, 0)
    assert.equal(hidden.injected, 0)

    saveTrace(store, { id: 'recall:sess:3', selected: ['m1', 'e1'], injected: ['m1'] })
    const shown = buildTurnTail({ store, sessionId: 'sess', turn: '3', subjectId: 'default' })
    assert.equal(shown.visible, true)
    assert.equal(shown.recalled, 2)
    assert.equal(shown.injected, 1, 'display count follows injected')
  } finally { store.close() }
})

test('B4: turnTailDetail prefers the tier stored in the trace over a recomputation', () => {
  const store = setup()
  try {
    // m1 is a strong direct entry: recomputing with no conflict would say
    // stable/assoc, but the gate stored `uncertain` (corrected value).
    saveTrace(store, {
      id: 'recall:sess:3', selected: ['m1'], injected: ['m1'],
      impression: { tier: 'uncertain', label: 'uncertain' },
      checked: [{ id: 'm1', source_kind: 'memory_entry', corrected: true, tier: 'uncertain' }],
    })
    const detail = turnTailDetail({ store, traceId: 'recall:sess:3', subjectId: 'default' })
    assert.equal(detail.ok, true)
    assert.equal(detail.items.length, 1)
    assert.equal(detail.items[0].tier, 'uncertain', 'stored tier wins over recomputation')
    assert.equal(detail.items[0].tierLabel, IMPRESSION_LABELS.uncertain)

    // Trace-level impression.tier is the fallback when the checked entry has no tier.
    saveTrace(store, {
      id: 'recall:sess:4', turnId: '4', turnKey: 'sess:4', selected: ['m1'], injected: ['m1'],
      impression: { tier: 'uncertain' },
      checked: [{ id: 'm1', source_kind: 'memory_entry', strength: 0.95, semanticScore: 0.9 }],
    })
    const second = turnTailDetail({ store, traceId: 'recall:sess:4', subjectId: 'default' })
    assert.equal(second.items[0].tier, 'uncertain')
  } finally { store.close() }
})
