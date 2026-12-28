/**
 * v2.1.0 (FR-61/62/64) bundle boundary:
 *  - perProcess tightening reaches the capture tick (no new write path);
 *  - the workspace/habit-hint read model is never wired into capture, context
 *    or the DSH panel injection path (one voice, no injection);
 *  - the DSH panel filters process conflict tickets out of its decision list.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen } from '../life-core/process-runner.mjs'
import { apply } from './capture.js'

const T = new Date(2026, 11, 25, 12, 0, 0).getTime()

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const provided = new Map()
  const sessionLog = { exclusions: [], registerExclusion() { return () => {} } }
  return {
    ctx: {
      commands: { register() { return () => {} } },
      llm: { stream: async function* () {} },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {}
      },
      effect(fn) { const disposer = fn(); if (typeof disposer === 'function') effects.push(disposer) },
      provide(name, value) { provided.set(name, value) },
      get(name) {
        if (name === 'sessionLogDeepSeek') return sessionLog
        if (name === 'sessionTelemetry') return { sharing: 'full' }
        return undefined
      },
      agents: { get: () => undefined },
      sessionPersistence: {},
      logger: { warn() {} },
    },
    listeners,
    effects,
    provided,
  }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

function count(dbPath, table, where = '', ...args) {
  const store = new LifeStore(dbPath)
  try { return store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get(...args).n } finally { store.close() }
}

test('perProcess=false reaches the capture process tick: the process is skipped_disabled, the others still run, 0 sentiment runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ws-boundary-'))
  const dbPath = join(dir, 'life.db')
  try {
    const store = new LifeStore(dbPath)
    try {
      store.addSubject('default', 'test')
      store.ensureLifecycle('default')
      writeProcessSwitches(dir, { processes: true, heartbeat: true, perProcess: { sentiment: false } }, { now: T })
      markProcessesNoticeSeen(store, 'default', { root: dir, now: T })
    } finally { store.close() }
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), now: () => T })
      const tick = host.provided.get('lifeProcessTick')
      const result = await tick({ trigger: 'timer', bucket: Math.floor(T / 300000) })
      const byProcess = Object.fromEntries(result.results.map((item) => [item.process, item]))
      assert.equal(byProcess.sentiment.skipped, 'skipped_disabled')
      assert.equal(byProcess.sentiment.recorded, false)
      assert.notEqual(byProcess.relationship.skipped, 'skipped_disabled', 'other processes keep running')
      assert.equal(count(dbPath, 'process_runs', "WHERE process = 'sentiment'"), 0)
      assert.equal(count(dbPath, 'process_runs', "WHERE process = 'relationship'"), 1)
      // No workspace / conflict state is written by the tick.
      assert.equal(count(dbPath, 'open_decisions'), 0)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace/hint read model never enters capture, context or injection; the real process-model call is wired only through the gated tick path', () => {
  const capture = readFileSync(new URL('./capture.js', import.meta.url), 'utf8')
  const context = readFileSync(new URL('../life-core/context.mjs', import.meta.url), 'utf8')
  const core = readFileSync(new URL('../life-core/core.mjs', import.meta.url), 'utf8')
  for (const source of [capture, context, core]) {
    assert.equal(source.includes('process-workspace'), false)
    assert.equal(source.includes('assembleWorkspace'), false)
    assert.equal(source.includes('selectHabitHint'), false)
    assert.equal(source.includes('habit-hint'), false)
  }
  // The conflict store is only written by the process run (metacognition),
  // never by the capture turn/injection path.
  assert.equal(capture.includes('process:workspace'), false)
  assert.equal(capture.includes('open_decisions'), false)
  // The existing manual process tick provide is still the only entry point.
  assert.equal(capture.includes("ctx.provide('lifeProcessTick'"), true)
  // v2.2: the real process call IS wired into capture — but only after a
  // successful, recorded narrative/metacognition tick and through the gated
  // `runProcessModelCall` (lease + processModel gate + perProcess + disclosure
  // + processes master switch). It must never enter the recall/injection path.
  assert.equal(capture.includes("import { runProcessModelCall } from '../life-core/process-model-call.mjs'"), true)
  assert.equal(capture.includes("runLeased('capture.process-model-call'"), true)
  assert.equal(capture.includes('runProcessModelCall({'), true)
  assert.equal(capture.includes("if (item?.status !== 'succeeded' || item?.recorded !== true) continue"), true,
    'the call is skipped unless the process tick actually succeeded and recorded a receipt')
  for (const source of [context, core]) {
    assert.equal(source.includes('runProcessModelCall'), false)
    assert.equal(source.includes('process-model-call'), false)
    assert.equal(source.includes("'process_model'"), false)
  }
})

test('DSH panel decision list filters process conflict tickets (client.js)', () => {
  const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const matches = client.match(/provenance !== 'process:workspace'/g) ?? []
  assert.ok(matches.length >= 2, 'both the list map and the empty-state check filter process tickets')
})
