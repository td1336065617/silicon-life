/**
 * Batch 5 FR-23: turn memory bar data.
 *
 * - Exactly six fields: visible/recalled/injected/encoded/turnKey/traceId.
 * - Key is `sessionId:turn`; seq is accepted but NEVER part of matching.
 * - A trace is visible only when its stored turn_key equals the requested key
 *   (old v2 rows without turn_key, wrong turn, latest-only fallback: all
 *   visible:false). There is no "most recent turn" fallback.
 * - recalled === selected.length; detail.total === recalled; detail cards
 *   carry tier/impression/sourceType, never raw ids or scores.
 * - A deleted source degrades to "这条记忆已经不在了（来源已删除）".
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { createRecallTraceStore } from './recall-trace.mjs'
import {
  TURN_TAIL_MODES,
  resolveTurnTailMode,
  turnTailKey,
  buildTurnTail,
  turnTailDetail,
  redactRecallTrace,
} from './turn-tail.mjs'

function fixture() {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', sessionId: 's1', turnId: '3', content: '我们约好周五去看展', sourceId: 'src1' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', sessionId: 's1', turnId: '3', content: '楼下的桂花开了', sourceId: 'src2' })
  store.appendEpisode({ id: 'e3', subjectId: 's1', sessionId: 's1', turnId: '2', content: '上一轮的片段', sourceId: 'src3' })
  const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
  traces.save({
    id: 'recall:s1:3',
    sessionId: 's1',
    turnId: '3',
    turnKey: 's1:3',
    cue: '看展',
    selected: [{ id: 'e1' }, { id: 'e2' }],
    injected: [{ id: 'e1' }],
    checked: [
      { id: 'e1', score: 0.9, tokens: 8, source_kind: 'episode', semanticScore: 0.9, lexicalScore: 0.8 },
      { id: 'e2', score: 0.6, tokens: 6, source_kind: 'episode', semanticScore: 0.6, lexicalScore: 0.5 },
    ],
    budget: { maxItems: 3, maxTokens: 800, usedItems: 2, usedTokens: 14 },
    reason: 'ok',
  })
  return { store, traces }
}

test('turnTailKey / resolveTurnTailMode: key is sessionId:turn, default silent', () => {
  assert.equal(turnTailKey('s1', 3), 's1:3')
  assert.equal(turnTailKey('s1', '3'), 's1:3')
  assert.equal(turnTailKey('', 3), null)
  assert.equal(turnTailKey('s1', null), null)
  assert.equal(turnTailKey('s1', -1), null)
  assert.deepEqual([...TURN_TAIL_MODES], ['silent', 'transparent', 'off'])
  assert.equal(resolveTurnTailMode({}, {}), 'silent')
  assert.equal(resolveTurnTailMode({ turnTail: { mode: 'transparent' } }, {}), 'transparent')
  assert.equal(resolveTurnTailMode({ turnTail: { mode: 'off' } }, {}), 'off')
  assert.equal(resolveTurnTailMode({ turnTail: { mode: 'bogus' } }, {}), 'silent')
  assert.equal(resolveTurnTailMode({ turnTail: { mode: 'transparent' } }, { LIFE_TURN_TAIL_ENABLED: '0' }), 'off')
})

test('buildTurnTail: exact session:turn match returns exactly six fields and real counts', () => {
  const { store } = fixture()
  const tail = buildTurnTail({ store, sessionId: 's1', turn: 3, seq: 42 })
  assert.deepEqual(Object.keys(tail).sort(), ['encoded', 'injected', 'recalled', 'suppressed', 'suppressedReasons', 'traceId', 'turnKey', 'visible'])
  assert.equal(tail.visible, true)
  assert.equal(tail.turnKey, 's1:3')
  assert.equal(tail.traceId, 'recall:s1:3')
  assert.equal(tail.recalled, 2) // selected.length
  assert.equal(tail.injected, 1)
  assert.equal(tail.encoded, 2) // episodes for session s1 + turn 3 (e1, e2)
  // seq is not part of the key: another seq still matches the same turn
  const otherSeq = buildTurnTail({ store, sessionId: 's1', turn: 3, seq: 9999 })
  assert.equal(otherSeq.visible, true)
  assert.equal(otherSeq.turnKey, 's1:3')
})

test('buildTurnTail/turnTailDetail: suppressed count + reason histogram (v2.24)', () => {
  const { store } = fixture()
  const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
  traces.save({
    id: 'recall:s1:3', sessionId: 's1', turnId: '3', turnKey: 's1:3', cue: '看展',
    selected: [{ id: 'e1' }], injected: [{ id: 'e1' }], checked: [{ id: 'e1' }],
    suppressed: [
      { id: 'e2', reason: 'cooldown' },
      { id: 'e3', reason: 'cooldown' },
      { id: 'e4', reason: 'uncertain_tier' },
      { id: 'e5' },
    ],
  })
  const tail = buildTurnTail({ store, sessionId: 's1', turn: 3 })
  assert.equal(tail.visible, true)
  assert.equal(tail.suppressed, 4)
  assert.deepEqual(tail.suppressedReasons, { cooldown: 2, uncertain_tier: 1, unspecified: 1 })
  const detail = turnTailDetail({ store, traceId: tail.traceId })
  assert.equal(detail.suppressedCount, 4)
  assert.deepEqual(detail.suppressedReasons, { cooldown: 2, uncertain_tier: 1, unspecified: 1 })
  assert.equal(detail.suppressed.length, 4, 'existing {id, reason} list stays complete (normalizer fills reason)')
  // an old trace with no suppressed stage still reports zeros, never undefined
  const empty = buildTurnTail({ store, sessionId: 's1', turn: 4 })
  assert.equal(empty.suppressed, 0)
  assert.deepEqual(empty.suppressedReasons, {})
})

test('buildTurnTail: turnKey mismatch / missing / v2 row without turn_key never leaks a tail', () => {
  const { store } = fixture()
  // different turn: no fallback to the latest trace
  const turn4 = buildTurnTail({ store, sessionId: 's1', turn: 4 })
  assert.equal(turn4.visible, false)
  assert.equal(turn4.recalled, 0)
  assert.equal(turn4.traceId, null)
  // missing turn / session
  assert.equal(buildTurnTail({ store, sessionId: 's1' }).visible, false)
  assert.equal(buildTurnTail({ store, turn: 3 }).visible, false)
  assert.equal(buildTurnTail({ store }).turnKey, null)
  // stored turn_key changed to another value -> not visible
  const row = store.db.prepare("SELECT trace_json FROM recall_traces WHERE id = 'recall:s1:3'").get()
  const parsed = JSON.parse(row.trace_json)
  parsed.turn_key = 's1:99'
  store.db.prepare("UPDATE recall_traces SET trace_json = ? WHERE id = 'recall:s1:3'").run(JSON.stringify(parsed))
  assert.equal(buildTurnTail({ store, sessionId: 's1', turn: 3 }).visible, false)
  // old row without turn_key -> not visible
  delete parsed.turn_key
  store.db.prepare("UPDATE recall_traces SET trace_json = ? WHERE id = 'recall:s1:3'").run(JSON.stringify(parsed))
  assert.equal(buildTurnTail({ store, sessionId: 's1', turn: 3 }).visible, false)
})

test('buildTurnTail: a trace with zero selected items is not visible', () => {
  const store = new LifeStore(':memory:')
  const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
  traces.save({ id: 'recall:s2:1', sessionId: 's2', turnId: '1', turnKey: 's2:1', cue: '', selected: [], injected: [], checked: [] })
  const tail = buildTurnTail({ store, sessionId: 's2', turn: 1 })
  assert.equal(tail.visible, false)
  assert.equal(tail.recalled, 0)
  assert.equal(tail.traceId, 'recall:s2:1')
})

test('turnTailDetail: one card per selected item, total === recalled, no raw id/score/JSON', () => {
  const { store } = fixture()
  const tail = buildTurnTail({ store, sessionId: 's1', turn: 3 })
  const detail = turnTailDetail({ store, traceId: tail.traceId })
  assert.equal(detail.ok, true)
  assert.equal(detail.total, tail.recalled)
  assert.equal(detail.items.length, tail.recalled)
  const serialized = JSON.stringify(detail)
  for (const forbidden of ['"e1"', '"e2"', 'score', 'semanticScore', 'lexicalScore']) {
    assert.equal(serialized.includes(forbidden), false, `detail must not expose ${forbidden}`)
  }
  for (const card of detail.items) {
    assert.deepEqual(Object.keys(card).sort(), ['impression', 'sourceType', 'tag', 'tier', 'tierLabel', 'unavailable'])
    assert.ok(['stable', 'assoc', 'uncertain'].includes(card.tier))
    assert.ok(['长期记忆', '原始片段', '整理摘要'].includes(card.sourceType))
    assert.match(card.impression, /「.*」/)
    assert.match(card.tag, /^\[memory:tier=/)
    assert.equal(card.unavailable, false)
  }
  // missing / unknown trace ids are explicit failures, never a fabricated card
  assert.equal(turnTailDetail({ store, traceId: '' }).code, 'TURN_TRACE_REQUIRED')
  assert.equal(turnTailDetail({ store, traceId: 'recall:s1:404' }).code, 'TURN_TRACE_NOT_FOUND')
})

test('turnTailDetail: deleted source degrades the card instead of reviving it', () => {
  const { store } = fixture()
  store.deleteEpisode('e1')
  const detail = turnTailDetail({ store, traceId: 'recall:s1:3' })
  assert.equal(detail.ok, true)
  assert.equal(detail.total, 2)
  const gone = detail.items.find((item) => item.unavailable === true)
  assert.ok(gone, 'deleted source should degrade to unavailable')
  assert.equal(gone.tier, 'uncertain')
  assert.match(gone.impression, /已经不在|来源已删除/)
})

test('redactRecallTrace keeps counts/settings-relevant fields and drops cue text + item ids', () => {
  const { store } = fixture()
  const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
  const trace = traces.get('recall:s1:3')
  const redacted = redactRecallTrace(trace)
  assert.equal(redacted.checked, 2)
  assert.equal(redacted.selected, 2)
  assert.equal(redacted.injected, 1)
  assert.equal(redacted.turnKey, 's1:3')
  const serialized = JSON.stringify(redacted)
  assert.equal(serialized.includes('看展'), false, 'cue text must be redacted')
  assert.equal(serialized.includes('e1'), false, 'item ids must be redacted')
  assert.equal(serialized.includes('checked":[{"'), false)
})
