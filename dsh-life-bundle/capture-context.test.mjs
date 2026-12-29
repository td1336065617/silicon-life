/**
 * v1.0 batch 2 — capture-context (FR-41..46; bundle side): the pre-step
 * pipeline with context on: candidate pool 20 → guard prefilter → context
 * ranking → gate admission (preserveOrder) → ≤3 injection → fresh guard
 * re-read + rebuilt body; fail-closed guard read; and the switch-off chain
 * matching the 0.9.1 reference byte-for-byte. Temp databases only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { LifeCore, DeterministicModel } from '../life-core/core.mjs'
import { createEnvelope, gateCandidates } from '../life-core/trust-gate.mjs'
import {
  RECALL_GATE_LIMITS, RECALL_PROMPT_RULE, buildRecallShell, filterReconstructItems, scanRecallText,
} from '../life-core/recall-reconstruct.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { markAutotagNoticeSeen } from '../life-core/context.mjs'
import { apply, recallEnvelopeAttrs } from './capture.js'

const CUE = '部署 事项 记录' // v2.23: short-cue floor (<=8 chars) needs every cue token to match the fixture

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => { const i = this.exclusions.indexOf(fn); if (i >= 0) this.exclusions.splice(i, 1) }
    },
  }
  return {
    ctx: {
      listeners, effects,
      commands: { register() { return () => {} } },
      llm: { stream: async function* () {} },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1) }
      },
      effect(fn) { const disposer = fn(); if (typeof disposer === 'function') effects.push(disposer) },
      provide() {},
      get(name) {
        if (name === 'sessionLogDeepSeek') return sessionLog
        if (name === 'sessionTelemetry') return { sharing: 'full' }
        return undefined
      },
      agents: { get: () => undefined },
      sessionPersistence: {},
      logger: { warn() {} },
    },
    listeners, effects,
  }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep({ agent: { session: { id: sessionId } }, turn }, async () => ({ kind: 'enter', messages: [] }))
}

function messageTexts(decision) {
  return (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .map((part) => (part?.type === 'text' ? part.text : ''))
    .join('')).join('\n')
}

function setup(t, { context = true, episodes = 6, tags = [], guards = [], label = 'default' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-context-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const seed = new LifeStore(dbPath, { backup: false })
  try {
    seed.addSubject('default', 'test')
    seed.ensureLifecycle('default')
    seed.addSource({ id: 'src-ctx', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    for (let i = 1; i <= episodes; i += 1) {
      seed.appendEpisode({
        id: `ep-${i}`, subjectId: 'default', sessionId: 'sess-ctx', role: 'user', kind: 'turn_user',
        content: `部署 事项${i} 记录${i === 4 ? ' 专项' : ''}`, sourceId: 'src-ctx', createdAt: Date.now() - 10_000 + i,
      })
    }
    seed.appendEpisode({
      id: 'cur-ctx', subjectId: 'default', sessionId: 'sess-ctx', role: 'user', kind: 'turn_user',
      content: CUE, sourceId: null, createdAt: Date.now(),
    })
    seed.setContextVocab({ subjectId: 'default', dim: 'topic', value: '部署', aliases: [] })
    for (const tag of tags) {
      seed.upsertContextTag({
        subjectId: 'default', ownerKind: tag.ownerKind ?? 'episode', ownerId: tag.ownerId,
        dim: tag.dim, value: tag.value, source: 'owner', now: Date.now(),
      })
    }
    for (const guard of guards) {
      seed.setGuard({ targetKind: guard.targetKind ?? 'episode', targetId: guard.targetId, policy: guard.policy ?? 'never_mention', confirmed: true })
    }
  } finally { seed.close() }
  writeUiSettings(dir, { context: { enabled: context } })
  return { dir, dbPath }
}

async function runCapture(t, dir, sessionId = 'sess-ctx', turn = 1) {
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const decision = await runPreStep(host.listeners, sessionId, turn)
    return { text: messageTexts(decision), decision, traceId: `recall:${sessionId}:${turn}` }
  } finally {
    await disposeAll(host.effects)
  }
}

function readTrace(dbPath, traceId) {
  const store = new LifeStore(dbPath, { backup: false })
  try {
    const row = store.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get(traceId)
    assert.ok(row, `trace row ${traceId} exists`)
    return JSON.parse(row.trace_json)
  } finally { store.close() }
}

async function legacyReference(dbPath) {
  const store = new LifeStore(dbPath, { backup: false })
  try {
    // Same core shape as capture: an embedder is configured but the index is
    // disabled → hybrid ranking over FTS hits, vector route inactive (no_index).
    const embedder = { model: 'stub', dim: 8, async embedOne() { return new Array(8).fill(0) } }
    const core = new LifeCore(store, DeterministicModel, { embedder })
    const hits = (await core.recall(CUE, { sessionId: 'sess-ctx', turnId: '1', budget: 3 }))
      .filter((hit) => hit.id !== 'cur-ctx').slice(0, 3)
    const candidates = hits.map((hit) => {
      const attrs = recallEnvelopeAttrs(store, hit.id, hit.role)
      return {
        id: hit.id, content: hit.content, source_kind: hit.source_kind,
        derivation: hit.derivation, strength: hit.strength, corrected: hit.corrected === true,
        semanticScore: hit.semanticScore, exact: hit.exact, relNorm: hit.relNorm,
        lexicalScore: hit.lexicalScore, trust: hit.trust, importance: hit.importance,
        envelope: createEnvelope({
          id: `recall:${hit.id}`, content_ref: hit.id, content: hit.content,
          origin_type: attrs.origin_type, trust_level: attrs.trust_level, sensitivity: attrs.sensitivity,
          scope: 'local', relationship_scope: 'owner',
        }),
      }
    })
    const safe = candidates.filter((item) => scanRecallText(item.content).ok)
    const gated = gateCandidates(safe, {
      cue: CUE, scope: 'local', relationshipScope: 'owner',
      maxItems: RECALL_GATE_LIMITS.maxItems, maxChars: RECALL_GATE_LIMITS.maxChars,
      maxTokens: RECALL_GATE_LIMITS.maxTokens, impressionTiers: true,
      minRelevance: RECALL_GATE_LIMITS.minRelevance,
    })
    const filtered = filterReconstructItems(gated.selected)
    const injectionText = filtered.suppressed.length === 0 && scanRecallText(gated.text).ok ? gated.text : ''
    if (injectionText.length === 0 || filtered.kept.length === 0) return ''
    const tags = Array.isArray(gated.impressions) ? gated.impressions.map((item) => item.tag).filter(Boolean) : []
    return buildRecallShell({ text: injectionText, tags, rule: RECALL_PROMPT_RULE })
  } finally { store.close() }
}

test('golden: LIFE_CONTEXT_ENABLED=0 chain equals the 0.9.1 reference byte-for-byte; trace context = disabled', async (t) => {
  const { dir, dbPath } = setup(t, { context: false, episodes: 4 })
  // v2.53.0：场景 + 时间抬头默认开会改动注入正文；这条 golden 锁的是 0.9.1
  // 旧链的字节一致，所以在这里显式关掉抬头（抬头自身由 v2.53 用例覆盖）。
  writeUiSettings(dir, { recallScene: false })
  // Freeze the wall clock: createEnvelope stamps captured_at with Date.now, so
  // a frozen clock makes the 0.9.1 reference deterministic and comparable.
  const realNow = Date.now
  const FROZEN = 1_700_000_000_000
  Date.now = () => FROZEN
  let text
  let traceId
  let reference
  try {
    const run = await runCapture(t, dir)
    text = run.text
    traceId = run.traceId
    reference = await legacyReference(dbPath)
  } finally {
    Date.now = realNow
  }
  assert.ok(reference.includes('<life-recall>'), 'reference injects something')
  const shell = /<life-recall>[\s\S]*<\/life-recall>/.exec(text)?.[0] ?? ''
  assert.equal(shell.includes('<life-recall>'), true)
  assert.equal(shell, reference, 'switch-off <life-recall> shell is byte-for-byte the 0.9.1 chain')
  const trace = readTrace(dbPath, traceId)
  assert.equal(trace.traceVersion, 5)
  assert.equal(trace.context.applied, false)
  assert.equal(trace.context.reason, 'disabled')
  assert.deepEqual(Object.keys(trace.context.query).sort(), ['entity', 'scene', 'state', 'time_band', 'topic'])
  for (const entry of trace.checked) {
    assert.equal(entry.contextScore, 0)
    assert.equal(entry.originalRank > 0 && entry.newRank > 0, true)
  }
  // Guard checks still run when the switch is off (a guard blocks even here).
  const { dir: guardedDir } = setup(t, { context: false, episodes: 4, guards: [{ targetId: 'ep-4' }], label: 'guarded' })
  const guardedRun = await runCapture(t, guardedDir, 'sess-ctx', 2)
  assert.equal(guardedRun.text.includes('部署 事项4'), false, 'guard runs with the context switch off')
})

test('context on: candidate pool is 20 (not 3), documents never enter, the tagged 4th ranks first and is injected', async (t) => {
  const { dir, dbPath } = setup(t, {
    context: true, episodes: 6,
    tags: [{ ownerId: 'ep-4', dim: 'topic', value: '部署' }],
  })
  // A matching document must never become a candidate (documents stay in 3210 only).
  const seed = new LifeStore(dbPath, { backup: false })
  try {
    seed.db.prepare(`INSERT INTO documents (id, subject_id, group_id, title, slug, status, current_version, content_hash, origin_type, created_at, updated_at)
      VALUES ('doc-1', 'default', NULL, '部署手册', 'deploy-manual', 'active', 1, 'h', 'user_direct', ?, ?)`).run(Date.now(), Date.now())
    seed.db.prepare('INSERT INTO documents_fts (document_id, content_tokens) VALUES (?, ?)').run('doc-1', '部署 进度 手册')
  } finally { seed.close() }
  const { text, traceId } = await runCapture(t, dir)
  assert.ok(text.includes('<life-recall>'))
  const trace = readTrace(dbPath, traceId)
  assert.equal(trace.context.applied, true)
  assert.equal(trace.context.reason, null)
  assert.deepEqual(trace.context.query.topic, ['部署'])
  assert.ok(trace.checked.length > 3, `pool is larger than the injection budget (got ${trace.checked.length})`)
  assert.equal(trace.checked.some((entry) => entry.id === 'doc-1'), false, 'no document candidate')
  assert.equal(trace.injected.length <= 3, true)
  for (const entry of trace.injected) assert.ok(['episode', 'memory_entry'].includes(entry.source_kind))
  for (const entry of trace.checked) {
    assert.equal(typeof entry.contextScore, 'number')
    assert.equal(Number.isInteger(entry.originalRank) && Number.isInteger(entry.newRank), true)
    assert.ok(Array.isArray(entry.dims))
  }
  const tagged = trace.checked.find((entry) => entry.id === 'ep-4')
  assert.equal(tagged.newRank, 1, 'the tagged candidate is ranked first by context')
  assert.ok(tagged.contextScore > 0)
  assert.ok(trace.context.score > 0 && trace.context.dims.length > 0)
  assert.equal(text.includes('部署 事项4'), true, 'the context-promoted memory is injected')
  assert.ok(text.split('\n').filter((line) => line.startsWith('- ')).length <= 3, 'at most 3 impressions in the injected body')
  // FR-42 / audit C: gateCandidates must receive preserveOrder:true from
  // capture. Context rank puts ep-4 first; without preserveOrder the gate's
  // own score sort would put the newest episode (ep-6) first, so asserting
  // the first impression is ep-4 turns red if the wiring is removed.
  const impressionLines = text.split('\n').filter((line) => line.startsWith('- '))
  assert.ok(impressionLines.length > 0)
  assert.ok(
    impressionLines[0].includes('部署 事项4'),
    `first impression follows context order (preserveOrder): ${impressionLines[0]}`,
  )
})

test('guard prefilter: a guarded item is suppressed with only {id, reason:"guard"} and its text never leaks', async (t) => {
  const { dir, dbPath } = setup(t, {
    context: true, episodes: 5,
    tags: [{ ownerId: 'ep-4', dim: 'topic', value: '部署' }],
    guards: [{ targetId: 'ep-4' }],
  })
  const { text, traceId } = await runCapture(t, dir)
  const trace = readTrace(dbPath, traceId)
  const suppressed = trace.suppressed.find((item) => item.id === 'ep-4')
  assert.ok(suppressed, 'guarded candidate is recorded as suppressed')
  // Guard runs BEFORE scoring: the guarded item's own topic tag must not make
  // the query/tag set look usable (it is not a scoring input at all).
  assert.equal(trace.context.applied, false, 'the guarded candidate\'s tags never score')
  assert.equal(trace.context.reason, 'no_tags')
  assert.deepEqual(Object.keys(suppressed).sort(), ['id', 'reason'])
  assert.equal(suppressed.reason, 'guard')
  assert.equal(text.includes('部署 事项4'), false, 'guarded content is not injected')
  assert.equal(JSON.stringify(trace.suppressed).includes('专项'), false, 'suppressed[] carries no content')
  // The guarded candidate is suppressed before scoring: never selected/injected.
  assert.equal(trace.selected.some((entry) => entry.id === 'ep-4'), false)
  assert.equal(trace.injected.some((entry) => entry.id === 'ep-4'), false)
  assert.ok(text.includes('<life-recall>'), 'other memories still inject')
  // The guard set itself is audited (who/when/policy, no content).
  const check = new LifeStore(dbPath, { backup: false })
  try {
    const audits = check.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_guard_set'").all()
    assert.ok(audits.length >= 1)
    assert.equal(audits.some((row) => row.payload_json.includes('专项')), false)
  } finally { check.close() }
})

test('FR-42 audit C: preserveOrder wiring is load-bearing — context-first lower-trust item is injected first', async (t) => {
  const { dir, dbPath } = setup(t, {
    context: true, episodes: 6,
    tags: [
      { ownerId: 'ep-4', dim: 'topic', value: '部署' },
      { ownerId: 'ep-4', dim: 'entity', value: '部署' },
    ],
  })
  // ep-4 has inherited trust that the gate's own score sorts LAST (derived),
  // while context ranks it FIRST. Only preserveOrder:true keeps it first.
  const seed = new LifeStore(dbPath, { backup: false })
  try {
    seed.addSource({ id: 'src-derived', sourceKind: 'agent_derived', trust: 'derived', sensitivity: 'normal' })
    seed.db.prepare("UPDATE episodes SET source_id = 'src-derived' WHERE id = 'ep-4'").run()
    seed.createEntity({ type: 'topic', canonicalName: '部署', aliases: [], status: 'confirmed', actor: 'owner', now: Date.now() })
  } finally { seed.close() }
  const { text, traceId } = await runCapture(t, dir)
  const trace = readTrace(dbPath, traceId)
  assert.equal(trace.context.applied, true)
  assert.equal(trace.checked.find((entry) => entry.id === 'ep-4').newRank, 1, 'context ranks ep-4 first')
  assert.equal(trace.injected[0]?.id, 'ep-4', 'gate admission keeps the context order (preserveOrder)')
  const lines = text.split('\n').filter((line) => line.startsWith('- '))
  assert.ok(lines[0].includes('部署 事项4'), 'first impression is the context-first item')
})

test('assembly-time fresh guard re-read: late guard removes the selected item and the gate body is rebuilt, not patched', async (t) => {
  const { dir, dbPath } = setup(t, {
    context: true, episodes: 6,
    tags: [{ ownerId: 'ep-2', dim: 'topic', value: '部署' }],
  })
  const originalListTags = LifeStore.prototype.listTagsForOwners
  let injectedGuards = false
  LifeStore.prototype.listTagsForOwners = function patchedListTags(...args) {
    if (!injectedGuards) {
      injectedGuards = true
      for (const id of ['ep-1', 'ep-3', 'ep-4', 'ep-5', 'ep-6']) {
        this.setGuard({ subjectId: 'default', targetKind: 'episode', targetId: id, policy: 'never_mention', confirmed: true })
      }
    }
    return originalListTags.apply(this, args)
  }
  try {
    const { text, traceId } = await runCapture(t, dir)
    const trace = readTrace(dbPath, traceId)
    // ep-2 was first (tagged); every other selected item was guarded AFTER the
    // prefilter → the fresh re-read at assembly drops them and re-runs the gate.
    assert.deepEqual(trace.injected.map((entry) => entry.id), ['ep-2'])
    assert.equal(text.includes('部署 事项2'), true)
    assert.equal(text.includes('部署 事项1'), false, 'late-guarded content removed from the rebuilt body')
    assert.equal(text.includes('部署 事项3'), false)
    const suppressedIds = new Set(trace.suppressed.map((item) => item.id))
    for (const id of ['ep-1', 'ep-3']) assert.equal(suppressedIds.has(id), true, `${id} recorded suppressed at assembly`)
    for (const id of ['ep-4', 'ep-5', 'ep-6']) assert.equal(trace.selected.some((entry) => entry.id === id), false, `${id} was not selected under the 3-item budget`)
    for (const item of trace.suppressed) {
      assert.deepEqual(Object.keys(item).sort(), ['id', 'reason'])
      assert.equal(item.reason, 'guard')
    }
    assert.equal(trace.context.applied, true)
    assert.equal(trace.context.reason, null)
  } finally {
    LifeStore.prototype.listTagsForOwners = originalListTags
  }
})

test('guard read failure at assembly: memory injection is dropped, the turn continues, and the failure is audited', async (t) => {
  const { dir, dbPath } = setup(t, { context: true, episodes: 5, tags: [{ ownerId: 'ep-4', dim: 'topic', value: '部署' }] })
  const original = LifeStore.prototype.readGuardsFresh
  LifeStore.prototype.readGuardsFresh = function brokenRead() { throw new Error('SQLITE_BUSY') }
  let result
  try {
    result = await runCapture(t, dir)
  } finally {
    LifeStore.prototype.readGuardsFresh = original
  }
  assert.equal(typeof result.text, 'string')
  assert.equal(result.text.includes('<life-recall>'), false, 'fail closed: 0 memories injected this turn')
  assert.equal(result.text.includes('部署 事项'), false)
  assert.ok(result.decision && Array.isArray(result.decision.messages), 'the conversation decision is still returned')
  const check = new LifeStore(dbPath, { backup: false })
  try {
    const audits = check.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_guard_read_failed'").all()
    assert.ok(audits.length >= 1, 'guard read failure is audited')
    assert.equal(audits[0].payload_json.includes('部署'), false)
  } finally { check.close() }
})

test('degrade: no tags → trace context {applied:false, reason:"no_tags"}, original order still injected; no new DEGRADE_REASONS', async (t) => {
  const { dir, dbPath } = setup(t, { context: true, episodes: 5, tags: [] })
  const { text, traceId } = await runCapture(t, dir)
  const trace = readTrace(dbPath, traceId)
  assert.equal(trace.traceVersion, 5)
  assert.equal(trace.context.applied, false)
  assert.equal(trace.context.reason, 'no_tags')
  assert.equal(trace.context.score, 0)
  assert.deepEqual(trace.context.dims, [])
  assert.ok(text.includes('<life-recall>'), 'context degrade never blocks injection')
  assert.ok(trace.checked.length > 0)
  assert.equal(trace.checked.every((entry) => entry.contextScore === 0), true)
  // The legacy degrade enum is untouched (context reasons live only in context.reason).
  const { DEGRADE_REASONS } = await import('../life-core/recall-trace.mjs')
  for (const reason of ['no_tags', 'no_query', 'store_unavailable', 'disabled']) {
    assert.equal(DEGRADE_REASONS.includes(reason), false)
  }
  // Injection still carries the fixed rule and at most 3 impressions.
  assert.equal(text.split('\n').filter((line) => line.startsWith('- ')).length <= 3, true)
})

test('guard read failure ONLY at assembly (prefilter read succeeds): fail closed, audited as phase=assembly', async (t) => {
  const { dir, dbPath } = setup(t, { context: true, episodes: 5, tags: [{ ownerId: 'ep-4', dim: 'topic', value: '部署' }] })
  const original = LifeStore.prototype.readGuardsFresh
  let calls = 0
  LifeStore.prototype.readGuardsFresh = function limitedRead(...args) {
    calls += 1
    if (calls >= 2) throw new Error('SQLITE_BUSY')
    return original.apply(this, args)
  }
  let result
  try {
    result = await runCapture(t, dir)
  } finally {
    LifeStore.prototype.readGuardsFresh = original
  }
  assert.equal(calls >= 2, true, 'prefilter read succeeded and the assembly-time read was reached')
  assert.equal(result.text.includes('<life-recall>'), false, 'assembly read failure drops memory injection')
  assert.equal(result.text.includes('部署 事项'), false)
  const check = new LifeStore(dbPath, { backup: false })
  try {
    const audits = check.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_guard_read_failed'").all()
      .map((row) => JSON.parse(row.payload_json))
    assert.equal(audits.some((audit) => audit.phase === 'assembly'), true, 'assembly failure audited with phase=assembly')
    assert.equal(audits.some((audit) => audit.phase === 'prefilter'), false, 'prefilter read did not fail')
  } finally { check.close() }
})

test('FR-45: prospective due items pass the hard guard filter before injection; guard read failure fails closed', async (t) => {
  const seedProspective = (dbPath, id, content) => {
    const seed = new LifeStore(dbPath, { backup: false })
    try {
      const now = Date.now()
      seed.db.prepare(`INSERT INTO prospective_items (id, subject_id, content, trigger_json, due_at, status, created_at, updated_at)
        VALUES (?, 'default', ?, ?, ?, 'active', ?, ?)`)
        .run(id, content, JSON.stringify({ type: 'time', at: now - 1000 }), now - 1000, now - 1000, now - 1000)
    } finally { seed.close() }
  }
  // Baseline: an unguarded due item is injected.
  const base = setup(t, { context: false, episodes: 3, label: 'pro-base' })
  seedProspective(base.dbPath, 'pro-1', '记得给妈妈打电话')
  const baseRun = await runCapture(t, base.dir, 'sess-ctx', 1)
  assert.ok(baseRun.text.includes('<life-prospective>'), 'baseline injects the due item')
  assert.ok(baseRun.text.includes('记得给妈妈打电话'))
  // Guarded: the due item is filtered out before the reminder is built.
  const guarded = setup(t, { context: false, episodes: 3, label: 'pro-guard' })
  seedProspective(guarded.dbPath, 'pro-1', '记得给妈妈打电话')
  const guardStore = new LifeStore(guarded.dbPath, { backup: false })
  try {
    guardStore.setGuard({ targetKind: 'memory_entry', targetId: 'pro-1', policy: 'never_mention', confirmed: true })
  } finally { guardStore.close() }
  const guardRun = await runCapture(t, guarded.dir, 'sess-ctx', 1)
  assert.equal(guardRun.text.includes('记得给妈妈打电话'), false, 'guarded prospective content is not injected')
  assert.equal(guardRun.text.includes('<life-prospective>'), false, 'no reminder block for guarded-only due items')
  // A failed guard read drops the prospective injection (fail closed) and is audited.
  const broken = setup(t, { context: false, episodes: 3, label: 'pro-fail' })
  seedProspective(broken.dbPath, 'pro-1', '记得给妈妈打电话')
  const original = LifeStore.prototype.readGuardsFresh
  LifeStore.prototype.readGuardsFresh = function brokenRead() { throw new Error('SQLITE_BUSY') }
  let brokenRun
  try {
    brokenRun = await runCapture(t, broken.dir, 'sess-ctx', 1)
  } finally {
    LifeStore.prototype.readGuardsFresh = original
  }
  assert.equal(brokenRun.text.includes('<life-prospective>'), false, 'guard read failure drops the prospective injection')
  assert.equal(brokenRun.text.includes('记得给妈妈打电话'), false)
  const check = new LifeStore(broken.dbPath, { backup: false })
  try {
    const audits = check.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_guard_read_failed'").all()
      .map((row) => JSON.parse(row.payload_json))
    assert.equal(audits.some((audit) => audit.phase === 'prospective'), true, 'prospective guard read failure is audited')
  } finally { check.close() }
})

test('FR-41/Q2 wiring: pre-step auto-tag writes rule tags only after notice ack; off stops; retired values not re-added', async (t) => {
  const { dir, dbPath } = setup(t, { context: true, episodes: 4 })
  const tags = () => {
    const store = new LifeStore(dbPath, { backup: false })
    try {
      return store.db.prepare("SELECT * FROM context_tags WHERE subject_id = 'default' ORDER BY owner_id, dim, value").all()
    } finally { store.close() }
  }
  // Autotag switch defaults ON (release 1), but before the notice is
  // acknowledged NO rule tag may be written.
  await runCapture(t, dir, 'sess-ctx', 1)
  assert.equal(tags().some((row) => row.source === 'rule'), false, 'no rule tags before notice ack')
  // Acknowledge the one-time notice: audit row (authoritative) + state file.
  const ackStore = new LifeStore(dbPath, { backup: false })
  try {
    const marked = markAutotagNoticeSeen(ackStore, 'default', { root: dir, now: Date.now() })
    assert.equal(marked.seen, true)
    assert.ok(ackStore.db.prepare("SELECT 1 AS x FROM audit_log WHERE event = 'context_autotag_notice_seen'").get())
  } finally { ackStore.close() }
  await runCapture(t, dir, 'sess-ctx', 2)
  const ruleRows = tags().filter((row) => row.source === 'rule')
  assert.ok(ruleRows.length > 0, 'rule tags written after ack')
  assert.equal(ruleRows.every((row) => ['topic', 'entity', 'scene', 'time_band'].includes(row.dim)), true, 'rule whitelist only')
  assert.equal(ruleRows.some((row) => row.dim === 'state'), false, 'state is never written by a rule')
  assert.equal(ruleRows.every((row) => row.owner_kind === 'episode'), true, 'auto-tag targets episodes')
  assert.ok(ruleRows.some((row) => row.dim === 'topic' && row.value === '部署'), 'vocab topic tag written')
  // Owner retires one rule value; later pre-steps must not re-add it.
  const victim = ruleRows.find((row) => row.dim === 'topic' && row.value === '部署')
  const ownerStore = new LifeStore(dbPath, { backup: false })
  try {
    ownerStore.retireContextTag({
      ownerKind: 'episode', ownerId: victim.owner_id, dim: victim.dim, value: victim.value, now: Date.now(),
    })
  } finally { ownerStore.close() }
  await runCapture(t, dir, 'sess-ctx', 3)
  const afterRetire = tags().filter((row) => row.owner_id === victim.owner_id && row.dim === victim.dim && row.value === victim.value)
  assert.equal(afterRetire.length, 1, 'the retired row is reused, never duplicated')
  assert.equal(afterRetire[0].state, 'retired', 'a retired value is not re-added by the rule')
  // Turning the switch off stops new rule writes but keeps existing tags.
  writeUiSettings(dir, { context: { autotag: false } })
  const extraStore = new LifeStore(dbPath, { backup: false })
  try {
    extraStore.appendEpisode({
      id: 'ep-new', subjectId: 'default', sessionId: 'sess-ctx', role: 'user', kind: 'turn_user',
      content: '部署 新事项', sourceId: null, createdAt: Date.now(),
    })
  } finally { extraStore.close() }
  const activeBeforeOff = tags().filter((row) => row.source === 'rule' && row.state === 'active').length
  await runCapture(t, dir, 'sess-ctx', 4)
  const afterOff = tags()
  assert.equal(afterOff.some((row) => row.owner_id === 'ep-new'), false, 'switch off stops rule writes')
  assert.equal(afterOff.filter((row) => row.source === 'rule' && row.state === 'active').length, activeBeforeOff, 'existing rule tags are kept')
})

test('FR-56 bridge: capture publishes its effective plugin config main chain to plugin-main.json', async (t) => {
  const { dir } = setup(t, { context: false })
  const host = fakeHostCtx()
  try {
    apply(host.ctx, {
      root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'),
      provider: 'plugin-p', model: 'plugin-m',
    })
    const bridge = JSON.parse(readFileSync(join(dir, 'plugin-main.json'), 'utf8'))
    assert.equal(bridge.v, 1)
    assert.equal(bridge.provider, 'plugin-p')
    assert.equal(bridge.model, 'plugin-m')
    assert.equal(typeof bridge.updatedAt, 'number')
  } finally {
    await disposeAll(host.effects)
  }
})
