/**
 * v1.0 batch 4 — capture-graph-extraction (bundle side; FR-54; C-27).
 *
 * Proves: capture.js wires createGraphExtractionTick into runPolicy only, AFTER
 * processTick and heartbeatTick (never on agent/pre-step / the turn main path);
 * apply() exposes lifeGraphExtractionTick; with the default OFF switch a tick
 * makes 0 model calls and writes 0 rows; with switch + disclosure on, a tick
 * runs through the plugin model stream and writes ONLY proposed candidates
 * (never entities/relations). Temp databases only; no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import {
  markGraphExtractionDisclosureSeen, writeGraphExtractionState,
} from '../life-core/graph-extraction.mjs'
import { apply } from './capture.js'

const NOW = new Date(2026, 11, 26, 12, 0, 0).getTime()

function fakeHostCtx(stream) {
  const listeners = new Map()
  const effects = []
  const provided = {}
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => { const i = this.exclusions.indexOf(fn); if (i >= 0) this.exclusions.splice(i, 1) }
    },
  }
  return {
    provided,
    ctx: {
      listeners, effects,
      commands: { register() { return () => {} } },
      llm: { stream },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1) }
      },
      effect(fn) { const disposer = fn(); if (typeof disposer === 'function') effects.push(disposer) },
      provide(name, value) { provided[name] = value },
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

function seed(dir) {
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-gx', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep1', subjectId: 'default', sessionId: 'sess-gx', role: 'user', kind: 'turn_user',
      content: '甲和乙是同事', sourceId: 'src-gx', createdAt: NOW,
    })
  } finally { store.close() }
  return dbPath
}

/* 1 ---------------------------------------------------------------------- */
test('capture-graph-extraction: capture.js imports createGraphExtractionTick and calls it in runPolicy after heartbeatTick; agent/pre-step never calls it', () => {
  const source = readFileSync(new URL('./capture.js', import.meta.url), 'utf8')
  assert.ok(source.includes("import { createGraphExtractionTick } from '../life-core/graph-extraction.mjs'"))
  const runPolicyStart = source.indexOf('const runPolicy = async')
  const policyTimer = source.indexOf('const policyTimer = setInterval')
  assert.ok(runPolicyStart > 0 && policyTimer > runPolicyStart)
  const runPolicy = source.slice(runPolicyStart, policyTimer)
  const heartbeatAt = runPolicy.indexOf('await heartbeatTick()')
  const graphAt = runPolicy.indexOf('await graphExtractionTick(')
  const processAt = runPolicy.indexOf('await processTick(')
  assert.ok(processAt >= 0 && heartbeatAt > processAt, 'processTick before heartbeatTick')
  assert.ok(graphAt > heartbeatAt, 'graphExtractionTick comes after heartbeatTick in the same timer')
  assert.ok(runPolicy.includes("graphExtractionTick({ trigger: 'timer' })"))
  assert.ok(source.includes("ctx.provide('lifeGraphExtractionTick', graphExtractionTick)"), 'tick is exposed to tests/host')
  // The turn/pre-step path does not reference graph extraction at all.
  const preStepStart = source.indexOf("ctx.on('agent/pre-step'")
  assert.ok(preStepStart > 0)
  const preStep = source.slice(preStepStart)
  assert.equal(preStep.includes('graphExtraction'), false, 'pre-step / turn main path never calls graph extraction')
  // It may only be invoked from runPolicy and the owner UI route (graph-extraction.mjs).
  const calls = [...source.matchAll(/graphExtractionTick\s*\(/g)].length
  assert.equal(calls, 1, 'exactly one call site in capture.js (runPolicy)')
})

/* 2 ---------------------------------------------------------------------- */
test('capture-graph-extraction: default OFF — the tick exposed by apply() makes 0 model calls and writes 0 runs/candidates/audit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-graph-off-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  let modelCalls = 0
  const stream = async function* () { modelCalls += 1; yield { type: 'text-delta', text: '{}' } }
  const host = fakeHostCtx(stream)
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), provider: 'stub', model: 'm1' })
    const tick = host.provided.lifeGraphExtractionTick
    assert.equal(typeof tick, 'function', 'apply exposes lifeGraphExtractionTick')
    const env = { LIFE_GRAPH_EXTRACTION_ENABLED: '' }
    const result = await tick({ trigger: 'timer', now: NOW })
    assert.equal(result.skipped, 'skipped_disabled')
    assert.equal(result.ran, false)
    assert.equal(modelCalls, 0)
    // The turn main path (agent/pre-step) stays at 0 model calls: graph
    // extraction is only ever driven by the runPolicy timer (or owner POST).
    const preStep = host.listeners.get('agent/pre-step')?.[0]
    assert.equal(typeof preStep, 'function', 'capture.apply registers agent/pre-step')
    await preStep(
      { agent: { session: { id: 'sess-gx' } }, turn: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(modelCalls, 0, 'turn main path makes no graph/LLM call (0.9.1 call count unchanged)')
    const store = host.provided.lifeStore ?? new LifeStore(join(dir, 'life.db'), { backup: false })
    try {
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM graph_extraction_runs').get().n, 0)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM graph_extraction_candidates').get().n, 0)
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event LIKE 'graph_extraction%'").get().n, 0)
    } finally { if (!host.provided.lifeStore) store.close() }
  } finally {
    await disposeAll(host.effects)
  }
})

/* 3 ---------------------------------------------------------------------- */
test('capture-graph-extraction: enabled + disclosed tick runs through the plugin model stream and writes ONLY proposed candidates (never entities/relations)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-graph-on-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const output = JSON.stringify({
    entities: [{ name: '甲', type: 'person', aliases: ['阿甲'], evidence_refs: ['episode:ep1'] }],
    relations: [{ from: '甲', to: '乙', kind: '同事', confidence: 0.6, evidence_refs: ['episode:ep1'] }],
    merges: [],
  })
  let modelCalls = 0
  let lastSurface = null
  const stream = async function* (options) {
    modelCalls += 1
    lastSurface = options?.purpose ?? null
    yield { type: 'text-delta', text: output }
    yield { type: 'usage', usage: { totalTokens: 64 } }
  }
  const host = fakeHostCtx(stream)
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), provider: 'stub', model: 'm1' })
    const store = host.provided.lifeStore ?? new LifeStore(join(dir, 'life.db'), { backup: false })
    try {
      // Owner turns the switch on and has read the one-time disclosure.
      writeGraphExtractionState(dir, { enabled: true }, { now: NOW })
      markGraphExtractionDisclosureSeen(store, 'default', { root: dir, provider: 'stub', model: 'm1', now: NOW })
      const tick = host.provided.lifeGraphExtractionTick
      const result = await tick({ trigger: 'timer', now: NOW, runKey: 'bundle:on:1' })
      assert.equal(result.ran, true, JSON.stringify(result))
      assert.equal(result.status, 'completed')
      assert.ok(result.written >= 1)
      assert.equal(modelCalls, 1, 'one model call through the plugin stream')
      assert.equal(lastSurface, 'life-core')
      const candidates = store.db.prepare('SELECT kind, status, origin_type, trust_level, evidence_refs_json FROM graph_extraction_candidates').all()
      assert.ok(candidates.length >= 1)
      for (const row of candidates) {
        assert.equal(row.status, 'proposed')
        assert.equal(row.origin_type, 'model_inference')
        assert.equal(row.trust_level, 'derived')
        const refs = JSON.parse(row.evidence_refs_json)
        assert.ok(refs.length >= 1 && refs[0].evidence_ref === 'episode:ep1')
      }
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, 0, 'nothing auto-enters the graph')
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM relations').get().n, 0)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM graph_extraction_runs').get().n, 1)
    } finally { if (!host.provided.lifeStore) store.close() }
  } finally {
    await disposeAll(host.effects)
  }
})
