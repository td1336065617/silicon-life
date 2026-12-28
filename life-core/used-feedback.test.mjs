/**
 * v0.9 batch 4 — FR-36 `referenced` / `usage_signal` (C-15 v4, C-11 increment).
 *
 * Covers the six Given and the calibration counter-examples of FR-36:
 *  1. injected ORCHID-7, user never said it, reply mentions it -> signal,
 *     `usage_signal_count+1`, EMA on `usage_score`, trace has the token;
 *  2. only repeating the user's own words -> no signal, nothing written;
 *  3. two entries both contain "杭州" -> ambiguity, no signal;
 *  4. writeback switch 0 -> trace only (entry counters untouched);
 *  5. no overlap -> `usage_signal = null`, nothing written;
 *  6. `injected` empty -> not counted.
 * Counter-examples: cited-but-not-injected = 0; template sentence = 0; token
 * collision = 0; paraphrase adoption = 0 (documented known miss).
 *
 * Also asserts the v4 trace contract (v3 readable, tokens bounded, no raw
 * text), R20 (writing `referenced` never re-counts `recall_count`), and that
 * `strength` is never touched by the usage writeback.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { LifeCore } from './core.mjs'
import { createEnvelope } from './trust-gate.mjs'
import {
  TRACE_VERSION, createRecallTrace, createRecallTraceStore, fromStoreRow, validateTrace,
  recordUsageSignal, normalizeUsageSignal, ensureRecallTraceSchema,
} from './recall-trace.mjs'
import {
  USAGE_SIGNAL_METHOD, USAGE_SIGNAL_LIMITS, signalTokens, overlapTokens, pickUsageSignal, applyUsageSignal,
} from './usage-signal.mjs'

const ORCHID = '暗号是 ORCHID-7，我们约定周三晚八点在老地方见'
const HANGZHOU_1 = '用户住在杭州西湖边'
const HANGZHOU_2 = '用户去年在杭州工作'
const TEA = '用户喜欢喝乌龙茶'

function fixture(t, entries = null) {
  const dir = mkdtempSync(join(tmpdir(), 'life-used-feedback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  const now = Date.now() - 10_000
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ev-1', subjectId: 'default', sessionId: 'sess', role: 'user', kind: 'turn_user', content: '我们聊过一些旧事', createdAt: now })
  const defs = entries ?? [
    { id: 'entry-orchid', content: ORCHID, strength: 0.9 },
    { id: 'entry-h1', content: HANGZHOU_1, strength: 0.8 },
    { id: 'entry-h2', content: HANGZHOU_2, strength: 0.8 },
    { id: 'entry-tea', content: TEA, strength: 0.7 },
  ]
  for (const def of defs) {
    store.insertMemoryEntry({
      id: def.id, subject_id: 'default', kind: 'fact', content: def.content,
      status: 'active', derivation: 'direct', injectable: 1,
      confidence: 0.9, importance: 0.8, strength: def.strength ?? 0.9,
      evidence_refs_json: JSON.stringify([
        { type: 'episode', id: 'ev-1' }, { type: 'candidate', id: `cand-${def.id}` },
      ]),
      source_envelope_id: null, created_at: now, updated_at: now,
    })
  }
  const core = new LifeCore(store, null, { now: () => now + 1000 })
  const traceStore = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
  return { store, core, traceStore, now, dir }
}

const traceEnvelope = (id, content) => createEnvelope({
  id: `recall:${id}`,
  content_ref: id,
  content,
  origin_type: 'user_direct',
  trust_level: 'trusted_user',
  sensitivity: 'normal',
  scope: 'local',
  relationship_scope: 'owner',
})

function saveInjectedTrace(traceStore, { id = 'recall:sess:1', entries = [] } = {}) {
  const wrapped = entries.map((entry) => ({
    id: entry.id,
    source_kind: entry.source_kind ?? 'memory_entry',
    sourceEnvelope: traceEnvelope(entry.id, entry.content),
  }))
  return traceStore.save({
    id, subjectId: 'default', sessionId: 'sess', turnId: '1', turnKey: 'sess:1',
    cue: '旧事', routes: { fts: true, vector: false, exact: false }, degrade: null,
    checked: wrapped.map((entry) => ({ id: entry.id, source_kind: entry.source_kind })),
    selected: wrapped,
    injected: wrapped,
    referenced: wrapped,
    budget: { maxItems: 3, maxTokens: 800 },
  }).trace
}

const entryRow = (store, id) => store.getMemoryEntry(id)

test('usage-signal tokens: share trust-gate tokenizer; stopwords/single chars/template words dropped', () => {
  assert.equal(typeof signalTokens, 'function')
  const tokens = signalTokens('我记得 ORCHID-7 在杭州，是的。')
  assert.ok(tokens.includes('orchid'))
  assert.ok(tokens.includes('杭州'))
  // single chars, stopwords and template tokens never count
  assert.equal(tokens.includes('记'), false)
  assert.equal(tokens.includes('记得'), false)
  assert.equal(tokens.includes('是的'), false)
  assert.equal(tokens.includes('我们'), false)
  // every token respects the 24-char bound
  for (const token of tokens) assert.ok(token.length >= 2 && token.length <= USAGE_SIGNAL_LIMITS.maxTokenChars)
  assert.deepEqual(signalTokens(''), [])
  assert.equal(USAGE_SIGNAL_METHOD, 'reply_overlap')
  assert.equal(USAGE_SIGNAL_LIMITS.maxTokens, 5)
  assert.equal(USAGE_SIGNAL_LIMITS.emaAlpha, 0.1)
  assert.equal(USAGE_SIGNAL_LIMITS.uniqueOwnerOnly, true)
  assert.equal(USAGE_SIGNAL_LIMITS.maxPerTurn, 1)
})

test('overlapTokens: reply∩entry, minus user text, minus system text (system_checked)', () => {
  const hit = overlapTokens({ replyText: '我记得 ORCHID-7 那个暗号', userText: '我们聊过什么', systemText: null, entryText: ORCHID })
  assert.ok(hit.tokens.includes('orchid'))
  assert.equal(hit.system_checked, false)
  // user text owns the token -> excluded ("只复述用户词")
  const userOwned = overlapTokens({ replyText: '你说的乌龙茶', userText: '我最近在喝乌龙茶', systemText: null, entryText: TEA })
  assert.deepEqual(userOwned.tokens, [])
  // system text owns the token -> excluded when system text is available
  const systemOwned = overlapTokens({ replyText: '我记得 ORCHID-7', userText: '', systemText: '系统提示里写了 ORCHID-7', entryText: ORCHID })
  assert.equal(systemOwned.system_checked, true)
  assert.equal(systemOwned.tokens.includes('orchid'), false)
})

test('FR-36 Given 1: reply mentions injected ORCHID-7 -> signal, count+1, EMA, strength untouched, trace token', (t) => {
  const { store, core, traceStore, now } = fixture(t)
  const trace = saveInjectedTrace(traceStore, { entries: [{ id: 'entry-orchid', content: ORCHID }] })
  const replyText = '是的，我记得暗号是 ORCHID-7，我们约定周三晚八点在老地方见。'
  const userText = '我们之前聊过什么来着'
  const picked = pickUsageSignal({
    replyText, userText, systemText: null,
    injected: [{ id: 'entry-orchid', content: ORCHID, source_kind: 'memory_entry' }],
  })
  assert.equal(picked.reason, 'ok')
  assert.equal(picked.entryId, 'entry-orchid')
  assert.equal(picked.signal.method, 'reply_overlap')
  assert.equal(picked.signal.system_checked, false)
  assert.ok(picked.signal.tokens.includes('orchid'))
  assert.ok(picked.signal.tokens.length <= 5)
  assert.ok(picked.signal.tokens.length <= USAGE_SIGNAL_LIMITS.maxTokens)
  assert.ok(picked.signal.overlap >= picked.signal.tokens.length)

  const before = entryRow(store, 'entry-orchid')
  // trace v4: record the signal (same trace id, upsert)
  const saved = traceStore.recordUsageSignal(trace.id, picked.signal)
  assert.equal(saved.id, trace.id)
  const loaded = traceStore.get(trace.id)
  assert.deepEqual(loaded.usage_signal.tokens, picked.signal.tokens)
  assert.equal(loaded.usage_signal.method, 'reply_overlap')
  assert.equal(loaded.usage_signal.system_checked, false)
  assert.equal(validateTrace(loaded).ok, true, JSON.stringify(validateTrace(loaded).errors))

  // writeback on: count+1, last_usage_signal_at=now, EMA 0.9*0+0.1=0.1
  const at = now + 5000
  const applied = core.recordUsageSignal(picked.entryId, { trace: loaded, signal: picked.signal, writeback: true, now: at })
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  const after = entryRow(store, 'entry-orchid')
  assert.equal(after.usage_signal_count, 1)
  assert.equal(after.last_usage_signal_at, at)
  assert.ok(Math.abs(after.usage_score - 0.1) < 1e-12)
  assert.equal(after.strength, before.strength, 'strength must never change')
  assert.equal(after.version, before.version, 'usage counters are not a content change')
  // second signal: 0.9*0.1 + 0.1 = 0.19
  const again = core.recordUsageSignal(picked.entryId, { trace: loaded, signal: picked.signal, writeback: true, now: at + 1000 })
  assert.equal(again.usage_signal_count, 2)
  assert.ok(Math.abs(entryRow(store, 'entry-orchid').usage_score - 0.19) < 1e-12)
  assert.equal(entryRow(store, 'entry-orchid').strength, before.strength)
  // audit row exists; raw reply text never lands in the trace
  const audits = store.db.prepare("SELECT * FROM audit_log WHERE event = 'memory_entry_usage_signal'").all()
  assert.equal(audits.length, 2)
  assert.equal(JSON.stringify(loaded).includes(replyText), false)
})

test('FR-36 Given 2: reply only repeats the user words -> no signal, nothing written', (t) => {
  const { store } = fixture(t)
  const picked = pickUsageSignal({
    replyText: '你是在喝乌龙茶吧',
    userText: '我最近在喝乌龙茶',
    systemText: null,
    injected: [{ id: 'entry-tea', content: TEA, source_kind: 'memory_entry' }],
  })
  assert.equal(picked.signal, null)
  assert.equal(picked.entryId, null)
  assert.equal(picked.reason, 'no_unique_token')
  assert.equal(entryRow(store, 'entry-tea').usage_signal_count, 0)
  assert.equal(entryRow(store, 'entry-tea').usage_score, 0)
})

test('FR-36 Given 3: two entries both contain 杭州 -> ambiguous, no signal', (t) => {
  const { store } = fixture(t)
  const injected = [
    { id: 'entry-h1', content: HANGZHOU_1, source_kind: 'memory_entry' },
    { id: 'entry-h2', content: HANGZHOU_2, source_kind: 'memory_entry' },
  ]
  const shared = pickUsageSignal({ replyText: '你以前在杭州生活过', userText: '随便聊聊', systemText: null, injected })
  assert.equal(shared.signal, null)
  assert.equal(shared.reason, 'no_unique_token')
  // tie: each entry owns a different token that the reply mentions -> 0
  const tie = pickUsageSignal({
    replyText: '你在杭州西湖边工作过吗', userText: '随便聊聊', systemText: null, injected,
  })
  assert.equal(tie.signal, null)
  assert.equal(tie.reason, 'ambiguous')
  assert.equal(entryRow(store, 'entry-h1').usage_signal_count, 0)
  assert.equal(entryRow(store, 'entry-h2').usage_signal_count, 0)
})

test('FR-36 Given 4: writeback switch 0 -> trace only, entry counters untouched', (t) => {
  const { store, core, traceStore } = fixture(t)
  const trace = saveInjectedTrace(traceStore, { entries: [{ id: 'entry-orchid', content: ORCHID }] })
  const picked = pickUsageSignal({
    replyText: '暗号是 ORCHID-7 呀', userText: '我们聊过什么来着', systemText: null,
    injected: [{ id: 'entry-orchid', content: ORCHID, source_kind: 'memory_entry' }],
  })
  assert.ok(picked.signal)
  // trace is still written when the switch is 0
  traceStore.recordUsageSignal(trace.id, picked.signal)
  assert.ok(traceStore.get(trace.id).usage_signal)
  // writeback off: entry is never touched
  const off = core.recordUsageSignal(picked.entryId, { trace, signal: picked.signal, writeback: false, now: 123 })
  assert.equal(off.ok, true)
  assert.equal(off.applied, false)
  assert.equal(off.reason, 'writeback_disabled')
  const after = entryRow(store, 'entry-orchid')
  assert.equal(after.usage_signal_count, 0)
  assert.equal(after.usage_score, 0)
  assert.equal(after.last_usage_signal_at, null)
  // direct applyUsageSignal with writeback false is also trace-only
  const direct = applyUsageSignal({ store, subjectId: 'default', trace, entryId: 'entry-orchid', signal: picked.signal, writeback: false })
  assert.equal(direct.applied, false)
  assert.equal(entryRow(store, 'entry-orchid').usage_signal_count, 0)
})

test('FR-36 Given 5/6: no overlap -> usage_signal null; empty injected -> not counted', (t) => {
  const { store } = fixture(t)
  const none = pickUsageSignal({
    replyText: '今天天气不错', userText: '随便聊聊', systemText: null,
    injected: [{ id: 'entry-orchid', content: ORCHID, source_kind: 'memory_entry' }],
  })
  assert.equal(none.signal, null)
  assert.equal(none.reason, 'no_unique_token')
  const empty = pickUsageSignal({
    replyText: '暗号是 ORCHID-7', userText: '', systemText: null, injected: [],
  })
  assert.equal(empty.signal, null)
  assert.equal(empty.entryId, null)
  assert.equal(empty.reason, 'no_injected')
  assert.equal(applyUsageSignal({ store, signal: null, entryId: 'entry-orchid', writeback: true }).applied, false)
  assert.equal(entryRow(store, 'entry-orchid').usage_signal_count, 0)
})

test('FR-36 counter-examples: cited-not-injected=0, template=0, collision=0, paraphrase adoption=0 (known miss)', (t) => {
  const { store, traceStore } = fixture(t)
  const injected = [{ id: 'entry-orchid', content: ORCHID, source_kind: 'memory_entry' }]
  // cited a memory that was NOT injected (it was only a candidate) -> 0
  const notInjected = pickUsageSignal({
    replyText: '我记得你喜欢喝乌龙茶', userText: '随便', systemText: null, injected,
  })
  assert.equal(notInjected.signal, null)
  assert.equal(notInjected.reason, 'no_unique_token')
  // template sentence only -> 0
  const template = pickUsageSignal({
    replyText: '我记得这件事。你之前说过。', userText: '随便', systemText: null, injected,
  })
  assert.equal(template.signal, null)
  assert.equal(template.reason, 'no_reply')
  // paraphrase adoption (reply restates the entry without sharing tokens):
  // currently 0 — a documented known miss (design §5 FR-36 反例标定).
  const paraphrase = pickUsageSignal({
    replyText: '你爱喝茶', userText: '随便', systemText: null,
    injected: [{ id: 'entry-tea', content: TEA, source_kind: 'memory_entry' }],
  })
  assert.equal(paraphrase.signal, null)
  assert.equal(paraphrase.reason, 'no_unique_token')
  // collision ambiguity (two entries share the token) -> 0
  const collision = pickUsageSignal({
    replyText: '我记得你在杭州', userText: '随便', systemText: null,
    injected: [
      { id: 'entry-h1', content: HANGZHOU_1, source_kind: 'memory_entry' },
      { id: 'entry-h2', content: HANGZHOU_2, source_kind: 'memory_entry' },
    ],
  })
  assert.equal(collision.signal, null)
  assert.equal(collision.reason, 'no_unique_token')
  // none of the counter-examples wrote anything to a trace or an entry
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM recall_traces').get().n, 0)
  for (const id of ['entry-tea', 'entry-h1', 'entry-h2']) {
    assert.equal(entryRow(store, id).usage_signal_count, 0)
  }
})

test('FR-36: an episode may own a trace-only signal (never a counter); trace.injected guard and subject mismatch fail closed', (t) => {
  const { store, traceStore } = fixture(t)
  const episodeOnly = pickUsageSignal({
    replyText: '我们聊过一些旧事', userText: '', systemText: null,
    injected: [{ id: 'ev-1', content: '我们聊过一些旧事', source_kind: 'episode' }],
  })
  // v2.19.0: episode 可以拥有 trace 级信号（只有 memory_entry 才有 C-11 计数器/回写）
  assert.equal(episodeOnly.reason, 'ok')
  assert.equal(episodeOnly.kind, 'episode')
  assert.ok(episodeOnly.signal && episodeOnly.signal.tokens.length > 0)
  assert.equal(episodeOnly.signal.source_kind, 'episode')
  const episodeWrite = applyUsageSignal({
    store, subjectId: 'default', trace: null, entryId: 'ev-1', signal: episodeOnly.signal, writeback: true, now: 1,
  })
  assert.equal(episodeWrite.applied, false)
  assert.equal(episodeWrite.reason, 'entry_not_active')

  const trace = saveInjectedTrace(traceStore, { entries: [{ id: 'entry-orchid', content: ORCHID }] })
  const signal = { method: 'reply_overlap', tokens: ['orchid'], overlap: 1, system_checked: false }
  const notInjected = applyUsageSignal({
    store, subjectId: 'default', trace, entryId: 'entry-tea', signal, writeback: true, now: 1,
  })
  assert.equal(notInjected.applied, false)
  assert.equal(notInjected.reason, 'not_injected')
  const wrongSubject = applyUsageSignal({
    store, subjectId: 'other-subject', trace, entryId: 'entry-orchid', signal, writeback: true, now: 1,
  })
  assert.equal(wrongSubject.applied, false)
  assert.equal(wrongSubject.reason, 'subject_mismatch')
  assert.equal(entryRow(store, 'entry-orchid').usage_signal_count, 0)
})

test('trace v4: recordUsageSignal pure + normalize bounds; store upsert keeps the same trace id', (t) => {
  const { traceStore } = fixture(t)
  const base = createRecallTrace({
    id: 'recall:sess:7', subjectId: 'default', sessionId: 'sess', turnId: '7', turnKey: 'sess:7',
    cue: '旧事', routes: { fts: true, vector: false, exact: false }, budget: 3,
  }, { enforcePolicy: false, enforceBudget: false })
  assert.equal(TRACE_VERSION, 5)
  assert.equal(base.usage_signal, null)
  const signal = { method: 'reply_overlap', tokens: ['orchid', 'orchid', 'a'.repeat(40)], overlap: 3, system_checked: true }
  const next = recordUsageSignal(base, signal)
  assert.equal(base.usage_signal, null, 'pure recorder must not mutate the input')
  assert.equal(next.usage_signal.method, 'reply_overlap')
  assert.deepEqual(next.usage_signal.tokens.slice(0, 2), ['orchid', 'a'.repeat(24)])
  assert.equal(next.usage_signal.tokens.length, 2, 'duplicate tokens are collapsed')
  assert.equal(next.usage_signal.system_checked, true)
  assert.equal(validateTrace(next).ok, true, JSON.stringify(validateTrace(next).errors))

  // bounds: max 5 tokens, each <= 24 chars
  const capped = normalizeUsageSignal({
    method: 'reply_overlap', tokens: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'], overlap: 7, system_checked: false,
  })
  assert.equal(capped.tokens.length, 5)
  assert.equal(capped.overlap, 7)
  // unknown method / garbage -> null
  assert.equal(normalizeUsageSignal({ method: 'other', tokens: ['x'], overlap: 1, system_checked: false }), null)
  assert.equal(normalizeUsageSignal('nope'), null)
  assert.equal(normalizeUsageSignal(null), null)

  // validation rejects a malformed usage_signal on a v4 trace
  const bad = structuredClone(next)
  bad.usage_signal = { method: 'reply_overlap', tokens: ['t'], overlap: -1, system_checked: 'yes' }
  assert.equal(validateTrace(bad).ok, false)

  // store upsert: same trace id, usage_signal recorded
  const saved = traceStore.save({ ...base, id: 'recall:sess:7' })
  assert.equal(saved.id, 'recall:sess:7')
  traceStore.recordUsageSignal('recall:sess:7', capped)
  const loaded = traceStore.get('recall:sess:7')
  assert.equal(loaded.id, 'recall:sess:7')
  assert.deepEqual(loaded.usage_signal.tokens, capped.tokens)
  assert.equal(validateTrace(loaded).ok, true, JSON.stringify(validateTrace(loaded).errors))
})

test('v3 traces stay readable: raw v3 validates, fromStoreRow upgrades to v4 with usage_signal null', (t) => {
  const { store } = fixture(t)
  const v3 = {
    ...createRecallTrace({
      id: 'recall:sess:3', subjectId: 'default', sessionId: 'sess', turnId: '3', turnKey: 'sess:3',
      cue: '旧事', routes: { fts: true, vector: false, exact: false }, budget: 3,
    }, { enforcePolicy: false, enforceBudget: false }),
    traceVersion: 3,
  }
  delete v3.usage_signal
  assert.equal(validateTrace(v3).ok, true, JSON.stringify(validateTrace(v3).errors))

  store.addRecallTrace({ id: 'recall:legacy:3', sessionId: 'legacy', turnId: '3', cue: ['旧事'], candidateIds: [], selectedIds: [], injectedIds: [], reason: 'no_hit', budget: 3, latencyMs: 1, createdAt: 1000 })
  ensureRecallTraceSchema(store)
  store.db.prepare('UPDATE recall_traces SET trace_json = ? WHERE id = ?').run(JSON.stringify(v3), 'recall:legacy:3')
  const row = store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get('recall:legacy:3')
  const loaded = fromStoreRow(row)
  assert.equal(loaded.traceVersion, TRACE_VERSION)
  assert.equal(loaded.traceVersion, 5)
  assert.equal(loaded.usage_signal, null)
  assert.equal(validateTrace(loaded).ok, true, JSON.stringify(validateTrace(loaded).errors))
})

test('R20: writing referenced never re-counts recall_count (recordRecallStats owns that)', (t) => {
  const { store, core, traceStore } = fixture(t)
  const before = entryRow(store, 'entry-orchid')
  assert.equal(before.recall_count, 0)
  // pre-step: recall stats bump once (the one production counter write).
  const stats = core.recordRecallStats(
    [{ id: 'entry-orchid', source_kind: 'memory_entry' }],
    { query: '暗号', now: 1000 },
  )
  assert.equal(stats.ok, true)
  assert.equal(stats.updated, 1)
  assert.equal(entryRow(store, 'entry-orchid').recall_count, 1)
  assert.equal(entryRow(store, 'entry-orchid').unique_query_count, 1)
  // writing the trace with injected+referenced stages must not touch counters.
  const trace = saveInjectedTrace(traceStore, { entries: [{ id: 'entry-orchid', content: ORCHID }] })
  assert.deepEqual(loadedIds(trace.referenced), loadedIds(trace.injected))
  assert.equal(loadedIds(trace.referenced).includes('entry-orchid'), true)
  const after = entryRow(store, 'entry-orchid')
  assert.equal(after.recall_count, 1, 'referenced must not +1 recall_count (R20)')
  assert.equal(after.unique_query_count, 1)
})

function loadedIds(stage) {
  return (Array.isArray(stage) ? stage : []).map((item) => item.id)
}
