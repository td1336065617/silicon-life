/**
 * v1.0 batch 2 — context-trace-v5 (FR-43; C-21/C-15 v5): additive context
 * block, per-candidate dims/original+new rank, Σ contribution == score
 * (1e-9), no raw content, v3/v4 rows stay readable (context = 未记录).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  TRACE_VERSION, TRACE_COMPATIBLE_VERSIONS, SOURCE_KINDS, DEGRADE_REASONS, STAGES,
  CONTEXT_TRACE_VERSION, CONTEXT_TRACE_REASONS, CONTEXT_TRACE_DIMS, CONTEXT_MISSING_LABEL,
  createRecallTrace, validateTrace, normalizeTraceContext, summarizeTrace,
  createRecallTraceStore, fromStoreRow, normalizeEnvelope, ensureRecallTraceSchema,
} from './recall-trace.mjs'

const trusted = () => normalizeEnvelope({
  id: 'src1', source_kind: 'user', trust: 'trusted', sensitivity: 'normal', scope: 'local', expires_at: null,
})

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-context-trace-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function baseTrace(extra = {}) {
  return {
    id: 'recall:sess:7', subjectId: 'default', sessionId: 'sess', turnId: '7', turnKey: 'sess:7',
    createdAt: 1_000_000, finishedAt: 1_000_010, latencyMs: 10, budget: { maxItems: 3, maxTokens: 800 },
    checked: [{
      id: 'e1', source_kind: 'memory_entry', contextScore: 0.3,
      dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }], originalRank: 1, newRank: 1,
    }],
    ...extra,
  }
}

const CONTEXT_EXAMPLE = {
  version: 'context-v1', applied: true, reason: null, score: 0.30,
  query: { topic: ['部署'], entity: [], scene: null, state: null, time_band: 'evening' },
  dims: [{ dim: 'topic', match: 1, weight: 0.30, contribution: 0.30 }],
}

test('v5 constants: compatible [3,4,5], SOURCE_KINDS unchanged (no document), DEGRADE_REASONS unchanged', () => {
  assert.equal(TRACE_VERSION, 5)
  assert.deepEqual([...TRACE_COMPATIBLE_VERSIONS], [3, 4, 5])
  assert.deepEqual([...SOURCE_KINDS], ['episode', 'memory_entry'])
  assert.equal(SOURCE_KINDS.includes('document'), false)
  assert.deepEqual([...DEGRADE_REASONS], ['embed_unavailable', 'deadline', 'no_index', 'rebuild_required', 'rebuilding'])
  // No NEW degrade enum: the context-only reasons stay out of DEGRADE_REASONS (deadline pre-existed).
  for (const reason of ['disabled', 'no_query', 'no_tags', 'store_unavailable']) assert.equal(DEGRADE_REASONS.includes(reason), false, 'context reasons never enter DEGRADE_REASONS')
  assert.equal(CONTEXT_TRACE_VERSION, 'context-v1')
  assert.deepEqual([...CONTEXT_TRACE_DIMS], ['topic', 'entity', 'scene', 'state', 'time_band'])
  assert.equal(CONTEXT_MISSING_LABEL, '未记录')
  assert.deepEqual([...STAGES], ['checked', 'selected', 'suppressed', 'injected', 'referenced', 'used'])
})

test('createRecallTrace: context {version,applied,reason,score,query,dims[]} is normalized; example 0.30 / 0.06', () => {
  const trace = createRecallTrace(baseTrace({
    context: CONTEXT_EXAMPLE,
    checked: [{
      id: 'e1', source_kind: 'memory_entry', hybridScore: 0.85,
      contextScore: 0.30, dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }],
      originalRank: 3, newRank: 1,
    }],
  }), { enforcePolicy: false, enforceBudget: false })
  assert.equal(trace.traceVersion, 5)
  assert.deepEqual(trace.context, CONTEXT_EXAMPLE)
  // final increment = 0.20 * 0.30 = 0.06; final score = min(1, 0.85 + 0.06).
  const checked = trace.checked[0]
  assert.equal(checked.contextScore, 0.30)
  assert.equal(checked.originalRank, 3)
  assert.equal(checked.newRank, 1)
  assert.ok(Math.abs((0.85 + 0.20 * checked.contextScore) - 0.91) < 1e-12)
  assert.deepEqual(validateTrace(trace).errors, [])
  // JSON round-trip keeps exactly five query dims.
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(trace.context.query))).sort(), ['entity', 'scene', 'state', 'time_band', 'topic'])
})

test('invariant: Σ contribution == score within 1e-9; a mismatch or duplicate/unknown dim is rejected', () => {
  const ok = normalizeTraceContext({ ...CONTEXT_EXAMPLE, score: 0.3000000004 })
  assert.equal(Math.abs(ok.score - 0.3) < 1e-9, true)
  assert.equal(validateTrace(createRecallTrace(baseTrace({ context: ok }), { enforcePolicy: false, enforceBudget: false })).ok, true)
  const bad = createRecallTrace(baseTrace({
    context: { ...CONTEXT_EXAMPLE, score: 0.31 },
  }), { enforcePolicy: false, enforceBudget: false })
  const invalid = validateTrace(bad)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.errors.some((message) => message.includes('Σ contribution')), true)
  const tooMany = normalizeTraceContext({
    ...CONTEXT_EXAMPLE,
    dims: ['topic', 'entity', 'scene', 'state', 'time_band', 'topic'].map((dim, i) => ({ dim, match: 0.1, weight: 0.1, contribution: 0.1 })),
  })
  assert.equal(tooMany.dims.length, 5, 'dims are capped at 5 and deduped')
  assert.equal(validateTrace(createRecallTrace(baseTrace({ context: { ...CONTEXT_EXAMPLE, dims: [{ dim: 'color', match: 1, weight: 0.3, contribution: 0.3 }], score: 0.3 } }), { enforcePolicy: false, enforceBudget: false })).ok, false)
  // Missing score is derived from the dims sum (no invented number).
  const derived = normalizeTraceContext({ version: 'context-v1', applied: true, dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }] })
  assert.equal(derived.score, 0.3)
  // When applied, reason must be null; a degrade reason is kept only when not applied.
  assert.equal(normalizeTraceContext({ ...CONTEXT_EXAMPLE, reason: 'deadline' }).reason, null)
  assert.equal(normalizeTraceContext({ ...CONTEXT_EXAMPLE, applied: false, reason: 'deadline' }).reason, 'deadline')
})

test('per-candidate context fields on checked/selected/injected; raw content is never stored', () => {
  const entry = {
    id: 'e1', source_kind: 'memory_entry', content: 'SECRET-BODY', sourceEnvelope: trusted(), tokens: 5,
    contextScore: 0.3, dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }],
    originalRank: 2, newRank: 1, hybridScore: 0.8,
  }
  const trace = createRecallTrace(baseTrace({
    context: CONTEXT_EXAMPLE, checked: [entry],
    selected: [{ ...entry }],
    injected: [{ ...entry }],
    referenced: [{ ...entry }],
  }), { enforcePolicy: false, enforceBudget: false })
  for (const stage of ['checked', 'selected', 'injected', 'referenced']) {
    const item = trace[stage][0]
    assert.equal(item.contextScore, 0.3, `${stage} keeps contextScore`)
    assert.deepEqual(item.dims, [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }], `${stage} keeps dims`)
    assert.equal(item.originalRank, 2)
    assert.equal(item.newRank, 1)
    assert.equal(JSON.stringify(item).includes('SECRET-BODY'), false, `${stage} never stores the body`)
  }
  const validated = validateTrace(trace)
  assert.equal(validated.ok, true, JSON.stringify(validated.errors))
  // Missing context ranks on a context-applied trace are rejected.
  const missingRank = createRecallTrace(baseTrace({
    context: CONTEXT_EXAMPLE,
    checked: [{ id: 'e1', source_kind: 'memory_entry', contextScore: 0.3 }],
  }), { enforcePolicy: false, enforceBudget: false })
  assert.equal(validateTrace(missingRank).errors.some((message) => message.includes('missing context ranks')), true)
})

test('v3/v4 rows stay readable: no context block validates, reads as null (未记录), and stored rows are not rewritten', (t) => {
  const { store } = setup(t)
  const v4Object = {
    ...createRecallTrace(baseTrace(), { enforcePolicy: false, enforceBudget: false }),
    traceVersion: 4,
  }
  delete v4Object.context
  assert.equal(validateTrace(v4Object).ok, true, 'raw v4 validates without context')
  assert.equal(validateTrace({ ...v4Object, traceVersion: 3 }).ok, true)
  // fromStoreRow: an old row without trace_json is readable; context is null.
  store.addRecallTrace({ id: 'recall:legacy:4', sessionId: 'old', turnId: '4', cue: ['旧事'], candidateIds: ['e1'], selectedIds: ['e1'], injectedIds: [], reason: 'fts_hit', budget: 3, latencyMs: 1, createdAt: 1000 })
  const legacyRow = store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get('recall:legacy:4')
  const loadedLegacy = fromStoreRow(legacyRow)
  assert.equal(loadedLegacy.context, null, 'legacy row has no context → 未记录')
  // A stored v4 trace_json row round-trips; the stored JSON is not rewritten.
  ensureRecallTraceSchema(store)
  store.db.prepare('UPDATE recall_traces SET trace_json = ? WHERE id = ?').run(JSON.stringify(v4Object), 'recall:legacy:4')
  const before = store.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get('recall:legacy:4').trace_json
  const roundTripped = fromStoreRow(store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get('recall:legacy:4'))
  assert.equal(roundTripped.context, null)
  assert.equal(store.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get('recall:legacy:4').trace_json, before, 'old row is not rewritten by reading')
})

test('store round-trip: v5 context saved and reloaded; summarizeTrace exposes the context summary', (t) => {
  const { store } = setup(t)
  const traceStore = createRecallTraceStore(store)
  const input = baseTrace({
    context: CONTEXT_EXAMPLE,
    checked: [{
      id: 'e1', source_kind: 'memory_entry', content: 'SECRET', hybridScore: 0.85, contextScore: 0.3,
      dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }], originalRank: 2, newRank: 1,
    }],
    selected: [{
      id: 'e1', source_kind: 'memory_entry', sourceEnvelope: trusted(), contextScore: 0.3,
      dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }], originalRank: 1, newRank: 1,
    }],
    injected: [{
      id: 'e1', source_kind: 'memory_entry', sourceEnvelope: trusted(), tokens: 5, contextScore: 0.3,
      dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }], originalRank: 1, newRank: 1,
    }],
  })
  const saved = traceStore.save(input)
  assert.equal(saved.id, 'recall:sess:7')
  const row = store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get('recall:sess:7')
  const stored = JSON.parse(row.trace_json)
  assert.equal(stored.traceVersion, 5)
  assert.deepEqual(stored.context, CONTEXT_EXAMPLE)
  assert.equal(row.trace_json.includes('SECRET'), false, 'no body text in the stored trace')
  const loaded = fromStoreRow(row)
  assert.deepEqual(loaded.context, CONTEXT_EXAMPLE)
  const summary = summarizeTrace(loaded)
  assert.deepEqual(summary.context, { version: 'context-v1', applied: true, reason: null, score: 0.3, dims: 1 })
  assert.equal(validateTrace(loaded).ok, true, JSON.stringify(validateTrace(loaded).errors))
  const legacySummary = summarizeTrace({ ...loaded, context: null })
  assert.equal(legacySummary.context, null)
})
