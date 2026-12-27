import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import {
  TRACE_VERSION,
  SUPPRESS_REASONS,
  normalizeCue,
  normalizeEnvelope,
  checkInjectionEligibility,
  normalizeBudget,
  normalizeEntry,
  createRecallTrace,
  recordStage,
  recordReferenced,
  recordUsed,
  recordInjected,
  recordSuppressed,
  finalizeTrace,
  validateTrace,
  summarizeTrace,
  toStoreRow,
  fromStoreRow,
  inspectRecallTraceSchema,
  ensureRecallTraceSchema,
  createRecallTraceStore,
} from './recall-trace.mjs'

const trustedRow = (overrides = {}) => ({
  id: 'src1',
  source_kind: 'user',
  trust: 'trusted',
  sensitivity: 'normal',
  scope: 'local',
  expires_at: null,
  ...overrides,
})
const trusted = () => normalizeEnvelope(trustedRow())
const localOnly = () => normalizeEnvelope(trustedRow({ id: 'src-local', sensitivity: 'local_only' }))
const untrusted = () => normalizeEnvelope(trustedRow({ id: 'src-ext', source_kind: 'external', trust: 'untrusted' }))

test('normalizeCue bounds the summary, keeps typed atoms, and hashes without storing raw text', () => {
  const long = 'orchid '.repeat(100)
  const cue = normalizeCue(long)
  assert.equal(cue.summary.length, 200)
  assert.deepEqual(cue.terms, [cue.summary])
  assert.equal(cue.hash.length, 64)
  assert.ok(!JSON.stringify(cue).includes(long.slice(0, 300)))

  const structured = normalizeCue({
    summary: '用户问起 orchid 的承诺',
    entities: ['orchid', 'orchid', '小夏'],
    times: ['上周五'],
    relations: [{ name: '小夏' }],
    unresolved: ['周末回信'],
  })
  assert.deepEqual(structured.entities, ['orchid', '小夏'])
  assert.deepEqual(structured.times, ['上周五'])
  assert.deepEqual(structured.relations, ['小夏'])
  assert.deepEqual(structured.unresolved, ['周末回信'])
  assert.equal(normalizeCue('same').hash, normalizeCue('same').hash)
  assert.notEqual(normalizeCue('same').hash, normalizeCue('other').hash)
})

test('normalizeEnvelope maps C-10 rows, whitelists metadata, and stays idempotent', () => {
  const env = trusted()
  assert.equal(env.origin_type, 'user_direct')
  assert.equal(env.trust_level, 'trusted_user')
  assert.equal(env.sensitivity, 'normal')
  assert.equal(env.scope, 'local')
  assert.equal(env.source_id, 'src1')
  assert.equal(env.data_only, true)
  assert.equal(env.valid, true)
  assert.deepEqual(normalizeEnvelope(env), env)

  const withSecret = normalizeEnvelope({ ...trustedRow(), content: 'SECRET-TEXT', text: 'SECRET-TEXT' })
  assert.ok(!JSON.stringify(withSecret).includes('SECRET-TEXT'))

  const empty = normalizeEnvelope({})
  assert.equal(empty.valid, false)
  assert.equal(empty.marked, false)
  assert.equal(empty.origin_type, 'external_untrusted')
  assert.equal(empty.trust_level, 'untrusted')
  assert.equal(normalizeEnvelope(null), null)
})

test('checkInjectionEligibility fails closed for local_only, unknown sensitivity, expiry, scope, and trust', () => {
  const now = 10_000
  assert.deepEqual(checkInjectionEligibility(trusted(), { now }), { eligible: true, reason: null })
  assert.equal(checkInjectionEligibility(localOnly(), { now }).reason, SUPPRESS_REASONS.LOCAL_ONLY)
  assert.equal(checkInjectionEligibility(untrusted(), { now }).reason, SUPPRESS_REASONS.UNTRUSTED_SOURCE)
  assert.equal(checkInjectionEligibility(untrusted(), { now, allowUntrusted: true }).eligible, true)
  assert.equal(checkInjectionEligibility({ ...trustedRow(), expires_at: 5_000 }, { now }).reason, SUPPRESS_REASONS.EXPIRED)
  assert.equal(checkInjectionEligibility(null, { now }).reason, SUPPRESS_REASONS.MISSING_ENVELOPE)
  assert.equal(checkInjectionEligibility({ source_kind: 'user', trust: 'trusted', scope: 'local' }, { now }).reason, SUPPRESS_REASONS.UNKNOWN_SENSITIVITY)
  assert.equal(checkInjectionEligibility(trusted(), { now, allowedScopes: ['relationship:family'] }).reason, SUPPRESS_REASONS.SCOPE_MISMATCH)
  assert.equal(
    checkInjectionEligibility(
      normalizeEnvelope({ origin_type: 'external_untrusted', trust_level: 'derived', sensitivity: 'normal', scope: 'local' }),
      { now, allowedOriginTypes: ['user_direct'] },
    ).reason,
    'origin_not_allowed',
  )
})

test('normalizeBudget keeps legacy numeric meaning and normalizeEntry drops raw content', () => {
  assert.equal(normalizeBudget(5).maxItems, 5)
  const budget = normalizeBudget({ maxItems: 3, maxTokens: 100 })
  assert.equal(budget.maxItems, 3)
  assert.equal(budget.maxTokens, 100)
  const entry = normalizeEntry({
    id: 'c1', content: 'SECRET', text: 'SECRET', sourceEnvelope: trusted(),
    score: 0.9, tokens: 12, sourceRef: 'ep:1', note: 'picked', rank: 2,
  }, 'selected')
  assert.equal(entry.id, 'c1')
  assert.equal(entry.tokens, 12)
  assert.equal(entry.position, 2)
  assert.equal(entry.sourceEnvelope.trust_level, 'trusted_user')
  assert.ok(!JSON.stringify(entry).includes('SECRET'))
  assert.equal(normalizeEntry({ id: 'c1' }, 'suppressed').reason, SUPPRESS_REASONS.UNSPECIFIED)
})

test('createRecallTrace records all six stages, cue, envelope, epoch/session, budget, latency and ignored reasons', () => {
  const trace = createRecallTrace({
    id: 'recall:sess1:t1',
    subjectId: 's1',
    sessionId: 'sess1',
    turnId: 't1',
    epoch: 3,
    cue: { summary: '想起 orchid 的承诺', entities: ['orchid'] },
    sourceEnvelope: trusted(),
    checked: ['c1', 'c2', 'c3'],
    selected: [
      { id: 'c1', sourceEnvelope: trusted(), tokens: 10, content: 'SECRET' },
      { id: 'c2', sourceEnvelope: localOnly(), tokens: 5 },
    ],
    suppressed: [{ id: 'c3', reason: SUPPRESS_REASONS.LOW_SCORE }],
    injected: [
      { id: 'c1', sourceEnvelope: trusted(), tokens: 10 },
      { id: 'c2', sourceEnvelope: localOnly(), tokens: 5 },
    ],
    referenced: [{ id: 'c1', evidenceRef: 'resp:1' }],
    used: [{ id: 'c1', actionRef: 'act:1' }],
    budget: { maxItems: 5, maxTokens: 800 },
    timings: { startedAt: 1_000, retrievalMs: 3, gateMs: 2 },
    latencyMs: 12,
  })

  assert.equal(trace.traceVersion, TRACE_VERSION)
  assert.equal(trace.subjectId, 's1')
  assert.equal(trace.sessionId, 'sess1')
  assert.equal(trace.turnId, 't1')
  assert.equal(trace.epoch, 3)
  assert.equal(trace.cue.summary, '想起 orchid 的承诺')
  assert.equal(trace.sourceEnvelope.trust_level, 'trusted_user')
  assert.equal(trace.latencyMs, 12)
  assert.equal(trace.timings.retrievalMs, 3)
  assert.equal(trace.timings.gateMs, 2)

  assert.deepEqual(trace.checked.map((entry) => entry.id), ['c1', 'c2', 'c3'])
  assert.deepEqual(trace.selected.map((entry) => entry.id), ['c1'])
  assert.deepEqual(trace.injected.map((entry) => entry.id), ['c1'])
  assert.deepEqual(trace.referenced.map((entry) => entry.id), ['c1'])
  assert.deepEqual(trace.used.map((entry) => entry.id), ['c1'])

  const skipped = Object.fromEntries(trace.suppressed.map((entry) => [entry.id, entry.reason]))
  assert.deepEqual(skipped, { c2: SUPPRESS_REASONS.LOCAL_ONLY, c3: SUPPRESS_REASONS.LOW_SCORE })
  assert.deepEqual(trace.ignored.map((item) => item.reason).sort(), ['local_only', 'low_score'])
  assert.equal(trace.budget.usedItems, 1)
  assert.equal(trace.budget.usedTokens, 10)
  assert.equal(trace.budget.remainingItems, 4)
  assert.equal(trace.budget.exceeded, false)
  assert.equal(trace.reason, 'used')

  const serialized = JSON.stringify(trace)
  assert.ok(!serialized.includes('SECRET'))
  const validation = validateTrace(trace)
  assert.deepEqual(validation.errors, [])
  assert.deepEqual(validation.warnings, [])
})

test('createRecallTrace derives a deterministic id and validates input', () => {
  const a = createRecallTrace({ sessionId: 's1', turnId: 't1', createdAt: 1_000 })
  const b = createRecallTrace({ sessionId: 's1', turnId: 't1', createdAt: 1_000 })
  assert.equal(a.id, 'recall:s1:t1')
  assert.equal(b.id, a.id)
  assert.equal(createRecallTrace({ createdAt: 1_000 }, { now: () => 1_000 }).id, 'recall:local:1000')
  assert.equal(a.reason, 'no_candidates')
  assert.deepEqual(validateTrace(a).warnings, ['epoch missing'])
  assert.throws(() => createRecallTrace('nope'), TypeError)
  assert.throws(() => createRecallTrace(null), TypeError)
})

test('recordInjected fails closed without an envelope but can be explicitly relaxed', () => {
  const base = createRecallTrace({ sessionId: 's', turnId: 't', epoch: 1, checked: ['c1', 'c2'], selected: ['c1', 'c2'] })
  assert.equal(base.selected.length, 2)

  const strict = recordInjected(base, [{ id: 'c1' }, { id: 'c2', sourceEnvelope: trusted() }])
  assert.deepEqual(strict.injected.map((entry) => entry.id), ['c2'])
  assert.deepEqual(strict.suppressed.map((entry) => [entry.id, entry.reason]), [['c1', SUPPRESS_REASONS.MISSING_ENVELOPE]])
  assert.ok(strict.ignored.some((item) => item.id === 'c1' && item.reason === 'missing_envelope'))
  assert.equal(strict.selected.some((entry) => entry.id === 'c1'), false)

  const relaxed = recordInjected(base, ['c1', 'c2'], { enforcePolicy: false })
  assert.deepEqual(relaxed.injected.map((entry) => entry.id), ['c1', 'c2'])
  assert.equal(base.injected.length, 0, 'input trace must not be mutated')
})

test('budget overrun is suppressed with deferred_budget and never injected', () => {
  const entries = [1, 2, 3].map((n) => ({ id: `c${n}`, sourceEnvelope: trusted(), tokens: 4 }))
  const trace = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1,
    checked: entries, selected: entries, injected: entries,
    budget: { maxItems: 2, maxTokens: 100 },
  })
  assert.deepEqual(trace.injected.map((entry) => entry.id), ['c1', 'c2'])
  const deferred = trace.suppressed.find((entry) => entry.id === 'c3')
  assert.equal(deferred.reason, SUPPRESS_REASONS.DEFERRED_BUDGET)
  assert.match(deferred.detail, /maxItems=2/)
  assert.ok(trace.ignored.some((item) => item.id === 'c3' && item.reason === 'deferred_budget'))
  assert.equal(trace.budget.usedItems, 2)
  assert.equal(trace.budget.remainingItems, 0)
  assert.equal(trace.budget.exceeded, false)

  const tokenTrace = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1,
    checked: entries, selected: entries, injected: entries,
    budget: { maxItems: 10, maxTokens: 6 },
  })
  assert.deepEqual(tokenTrace.injected.map((entry) => entry.id), ['c1'])
  assert.equal(tokenTrace.suppressed[0].id, 'c2')
  assert.match(tokenTrace.suppressed[0].detail, /maxTokens=6/)
  assert.equal(tokenTrace.budget.usedTokens, 4)

  // explicit over-budget recording is preserved as a validation error, not rewritten
  const over = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1,
    checked: entries, selected: entries, injected: entries, budget: 2,
  }, { enforceBudget: false })
  assert.equal(over.injected.length, 3)
  assert.equal(over.budget.exceeded, true)
  assert.ok(validateTrace(over).errors.includes('injected count exceeds maxItems budget'))
})

test('recordReferenced / recordUsed only accept injected ids and stay pure', () => {
  const base = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1,
    checked: ['c1', 'c2'], selected: ['c1', 'c2'],
    injected: [{ id: 'c1', sourceEnvelope: trusted() }, { id: 'c2', sourceEnvelope: trusted() }],
  })
  const referenced = recordReferenced(base, [{ id: 'c1', evidenceRef: 'resp:1' }, { id: 'c9' }])
  assert.deepEqual(referenced.referenced.map((entry) => entry.id), ['c1'])
  assert.equal(referenced.rejections.length, 1)
  assert.equal(referenced.rejections[0].id, 'c9')
  assert.equal(referenced.rejections[0].reason, SUPPRESS_REASONS.NOT_INJECTED)
  assert.ok(referenced.ignored.some((item) => item.id === 'c9' && item.stage === 'referenced' && item.reason === 'not_injected'))
  assert.equal(base.referenced.length, 0)

  const used = recordUsed(referenced, [{ id: 'c1', actionRef: 'act:1' }])
  assert.deepEqual(used.used.map((entry) => entry.id), ['c1'])
  assert.equal(used.reason, 'used')
  assert.equal(referenced.used.length, 0)

  const noReference = recordUsed(base, [{ id: 'c1' }])
  assert.ok(validateTrace(noReference).warnings.includes('used but not referenced: c1'))
  assert.equal(noReference.reason, 'used')
})

test('recordSuppressed progresses stages with latest-wins semantics', () => {
  const base = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1,
    checked: ['c1', 'c2'], selected: ['c1', 'c2'],
    injected: [{ id: 'c1', sourceEnvelope: trusted() }],
  })
  assert.deepEqual(base.selected.map((entry) => entry.id), ['c1', 'c2'])
  const next = recordSuppressed(base, [{ id: 'c1', reason: SUPPRESS_REASONS.USER_REJECTED }])
  assert.equal(next.injected.length, 0)
  assert.equal(next.selected.some((entry) => entry.id === 'c1'), false)
  assert.deepEqual(next.suppressed.map((entry) => [entry.id, entry.reason]), [['c1', 'user_rejected']])
  assert.match(next.reason, /not_injected|nothing_selected/)
  assert.equal(base.injected.length, 1, 'input trace untouched')
  assert.equal(JSON.stringify(validateTrace(next).errors), '[]')
  assert.throws(() => recordStage(base, 'bogus', []), /unknown recall trace stage/)
})

test('finalizeTrace records references, finish time, latency, and resume/reason semantics', () => {
  const base = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1, createdAt: 1_000,
    checked: ['c1'], selected: ['c1'], injected: [{ id: 'c1', sourceEnvelope: trusted() }],
  })
  const done = finalizeTrace(base, {
    referenced: [{ id: 'c1', evidenceRef: 'resp:2' }],
    used: [{ id: 'c1', actionRef: 'act:2' }],
    finishedAt: 1_250,
  })
  assert.equal(done.finishedAt, 1_250)
  assert.equal(done.latencyMs, 250)
  assert.equal(done.timings.totalMs, 250)
  assert.equal(done.reason, 'used')
  assert.equal(base.finishedAt, null)
  assert.equal(base.latencyMs, null)

  const explicit = finalizeTrace(done, { reason: 'manual_review', degraded: true })
  assert.equal(explicit.reason, 'manual_review')
  assert.equal(explicit.degraded, true)
  assert.equal(finalizeTrace(explicit, { referenced: [{ id: 'ghost' }] }).reason, 'manual_review')

  const rejected = finalizeTrace(base, { used: [{ id: 'c2' }] })
  assert.deepEqual(rejected.rejections.map((item) => [item.id, item.stage, item.reason]), [['c2', 'used', 'not_injected']])

  // rejection records survive a store-row round trip instead of disappearing
  const roundTripped = fromStoreRow({ ...toStoreRow(rejected), trace_json: JSON.stringify(rejected) })
  assert.deepEqual(roundTripped.rejections.map((item) => [item.id, item.stage, item.reason]), [['c2', 'used', 'not_injected']])
  assert.ok(roundTripped.ignored.some((item) => item.id === 'c2' && item.stage === 'used' && item.reason === 'not_injected'))
})

test('validateTrace catches stage-order, C-10, budget and latency violations', () => {
  const valid = createRecallTrace({
    sessionId: 's', turnId: 't', epoch: 1,
    checked: ['c1'], selected: ['c1'], injected: [{ id: 'c1', sourceEnvelope: trusted() }],
    referenced: [{ id: 'c1' }], used: [{ id: 'c1' }],
  })
  assert.equal(validateTrace(valid).ok, true)

  const bad = structuredClone(valid)
  bad.selected.push({ id: 'ghost' })
  bad.injected.push({ id: 'noenv' })
  bad.suppressed.push({ id: 'c1', reason: 'dup' })
  bad.referenced.push({ id: 'ghost' })
  bad.latencyMs = -1
  const result = validateTrace(bad)
  assert.equal(result.ok, false)
  assert.ok(result.errors.includes('selected id not checked: ghost'))
  assert.ok(result.errors.includes('injected id not selected: noenv'))
  assert.ok(result.errors.includes('injected id missing C-10 envelope: noenv'))
  assert.ok(result.errors.includes('id both suppressed and injected: c1'))
  assert.ok(result.errors.includes('referenced id not injected: ghost'))
  assert.ok(result.errors.includes('latencyMs must be a non-negative number'))

  const leak = structuredClone(valid)
  leak.injected[0].sourceEnvelope = localOnly()
  const leakResult = validateTrace(leak)
  assert.equal(leakResult.ok, false)
  assert.ok(leakResult.errors.some((message) => message.includes('local_only')))
})

test('summarizeTrace reports stage counts, ignored reasons, budget and latency', () => {
  const trace = createRecallTrace({
    id: 'recall:s:t', sessionId: 's', turnId: 't', epoch: 2,
    checked: ['c1', 'c2', 'c3'],
    selected: [{ id: 'c1', sourceEnvelope: trusted() }, { id: 'c3', sourceEnvelope: localOnly() }],
    suppressed: [{ id: 'c2', reason: 'low_score' }],
    injected: [{ id: 'c1', sourceEnvelope: trusted(), tokens: 7 }, { id: 'c3', sourceEnvelope: localOnly() }],
    referenced: [{ id: 'c1' }],
    budget: { maxItems: 4, maxTokens: 50 }, latencyMs: 9,
  })
  const summary = summarizeTrace(trace)
  assert.equal(summary.id, 'recall:s:t')
  assert.equal(summary.epoch, 2)
  assert.equal(summary.checked, 3)
  assert.equal(summary.selected, 1)
  assert.equal(summary.suppressed, 2)
  assert.equal(summary.injected, 1)
  assert.equal(summary.referenced, 1)
  assert.equal(summary.used, 0)
  assert.equal(summary.ignored, 2)
  assert.deepEqual(summary.ignoredReasons, { local_only: 1, low_score: 1 })
  assert.equal(summary.budget.usedTokens, 7)
  assert.equal(summary.latencyMs, 9)
  assert.equal(summary.reason, 'referenced')
})

test('store adapter round-trips the full trace, resolves envelopes/epoch, and stays backward compatible', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.initLifecycle('s1') // epoch 1
  store.addSource({ id: 'src1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  store.addSource({ id: 'src2', sourceKind: 'user', trust: 'trusted', sensitivity: 'local_only' })
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid promise', sourceId: 'src1', sessionId: 'sess1', turnId: 't1' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'local only note', sourceId: 'src2', sessionId: 'sess1', turnId: 't1' })

  const adapter = createRecallTraceStore(store, { now: () => 5_000 })
  assert.equal(adapter.inspectSchema().extended, false)

  const first = adapter.append({
    subjectId: 's1', sessionId: 'sess1', turnId: 't1',
    cue: { summary: 'orchid', entities: ['orchid'] },
    sourceEnvelope: trustedRow(),
    checked: ['e1', 'e2'],
    selected: ['e1', 'e2'],
    injected: ['e1', 'e2'],
    budget: 5,
    timings: { startedAt: 4_900 },
  })
  assert.equal(first.inserted, true)
  assert.equal(first.extended, true)
  assert.equal(first.trace.epoch, 1)
  assert.equal(first.trace.id, 'recall:sess1:t1')
  assert.deepEqual(first.trace.injected.map((entry) => entry.id), ['e1'])
  assert.equal(first.trace.injected[0].sourceEnvelope.trust_level, 'trusted_user')
  assert.equal(first.trace.suppressed[0].id, 'e2')
  assert.equal(first.trace.suppressed[0].reason, 'local_only')
  assert.equal(first.trace.sourceEnvelope.trust_level, 'trusted_user')
  assert.equal(adapter.inspectSchema().extended, true)
  assert.deepEqual(ensureRecallTraceSchema(store).added, [])

  const row = store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get('recall:sess1:t1')
  assert.deepEqual(JSON.parse(row.candidate_ids_json), ['e1', 'e2'])
  assert.deepEqual(JSON.parse(row.selected_ids_json), ['e1'])
  assert.deepEqual(JSON.parse(row.injected_ids_json), ['e1'])
  assert.deepEqual(JSON.parse(row.cue_json), ['orchid'])
  assert.equal(row.budget, 5)
  assert.equal(row.subject_id, 's1')
  assert.equal(row.epoch, 1)
  assert.equal(row.reason, 'injected')

  // turn-level idempotency
  const duplicate = adapter.append({ subjectId: 's1', sessionId: 'sess1', turnId: 't1', checked: ['e1'] })
  assert.equal(duplicate.inserted, false)
  assert.equal(adapter.count(), 1)

  // full trace round trip
  let loaded = adapter.get('recall:sess1:t1')
  assert.equal(loaded.traceVersion, TRACE_VERSION)
  assert.equal(loaded.subjectId, 's1')
  assert.equal(loaded.epoch, 1)
  assert.deepEqual(loaded.checked.map((entry) => entry.id), ['e1', 'e2'])
  assert.deepEqual(loaded.suppressed.map((entry) => [entry.id, entry.reason]), [['e2', 'local_only']])
  assert.equal(loaded.cue.summary, 'orchid')
  assert.equal(loaded.latencyMs, null)
  assert.equal(validateTrace(loaded).ok, true)

  // post-turn stages via adapter
  adapter.recordReferenced('recall:sess1:t1', [{ id: 'e1', evidenceRef: 'resp:9' }])
  adapter.recordUsed('recall:sess1:t1', [{ id: 'e1', actionRef: 'act:7' }])
  loaded = adapter.get('recall:sess1:t1')
  assert.deepEqual(loaded.referenced.map((entry) => [entry.id, entry.evidenceRef]), [['e1', 'resp:9']])
  assert.deepEqual(loaded.used.map((entry) => [entry.id, entry.actionRef]), [['e1', 'act:7']])
  assert.equal(loaded.reason, 'used')

  const finished = adapter.finalize('recall:sess1:t1', { finishedAt: 5_400 })
  assert.equal(finished.latencyMs, 500)
  assert.equal(adapter.get('recall:sess1:t1').latencyMs, 500)

  // list filters
  assert.equal(adapter.list({ sessionId: 'sess1' }).length, 1)
  assert.equal(adapter.list({ turnId: 't1' }).length, 1)
  assert.equal(adapter.list({ subjectId: 's1' }).length, 1)
  assert.equal(adapter.list({ subjectId: 'nobody' }).length, 0)

  // legacy row (no trace_json) is readable
  store.addRecallTrace({
    id: 'legacy:1', sessionId: 'old', turnId: 't0', cue: ['orchid'], candidateIds: ['e1', 'e2'],
    selectedIds: ['e1'], injectedIds: [], reason: 'fts_hit', budget: 2, latencyMs: 3,
  })
  const legacy = adapter.get('legacy:1')
  assert.equal(legacy.legacy, true)
  assert.equal(legacy.reason, 'fts_hit')
  assert.deepEqual(legacy.checked.map((entry) => entry.id), ['e1', 'e2'])
  assert.deepEqual(legacy.selected.map((entry) => entry.id), ['e1'])
  assert.equal(legacy.budget.maxItems, 2)
  assert.equal(legacy.latencyMs, 3)

  // legacy mapping helpers round-trip through the base addRecallTrace shape
  const mapped = toStoreRow(loaded)
  assert.equal(mapped.id, 'recall:sess1:t1')
  assert.deepEqual(mapped.candidateIds, ['e1', 'e2'])
  assert.deepEqual(mapped.injectedIds, ['e1'])
  assert.equal(mapped.trace.traceVersion, TRACE_VERSION)
  const restored = fromStoreRow({ ...mapped, trace_json: JSON.stringify(mapped.trace) })
  assert.equal(restored.id, mapped.id)
  assert.deepEqual(restored.used.map((entry) => entry.id), ['e1'])

  store.close()
})

test('store adapter falls back to addRecallTrace when no SQLite handle exists', () => {
  const written = []
  const fallback = { addRecallTrace: (trace) => written.push(trace) }
  const adapter = createRecallTraceStore(fallback, { now: () => 1_000 })
  assert.equal(inspectRecallTraceSchema(fallback).available, false)
  const result = adapter.append({
    sessionId: 's', turnId: 't', epoch: 1, cue: 'hello',
    checked: ['c1'], selected: ['c1'], injected: [{ id: 'c1', sourceEnvelope: trusted() }],
  })
  assert.equal(result.extended, false)
  assert.equal(written.length, 1)
  assert.equal(written[0].id, 'recall:s:t')
  assert.deepEqual(written[0].candidateIds, ['c1'])
  assert.deepEqual(written[0].injectedIds, ['c1'])
  assert.equal(adapter.get('recall:s:t'), null)
  assert.equal(adapter.list().length, 0)
  assert.equal(adapter.count(), 0)
})
