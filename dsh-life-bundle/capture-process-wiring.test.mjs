/**
 * v0.9 batch 2 — capture wiring: turn/end queues the sentiment item only when
 * the runner gate allows it (default OFF → zero writes), and the 5-minute
 * process tick runs the registered sentiment + relationship handlers through
 * `createProcessTick` (gate → lease → run).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import {
  writeProcessSwitches, markProcessesNoticeSeen,
} from '../life-core/process-runner.mjs'
import { apply } from './capture.js'

const T = new Date(2026, 11, 25, 12, 0, 0).getTime()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

function seedSubject(dbPath) {
  const store = new LifeStore(dbPath)
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
  } finally { store.close() }
}

function read(dbPath, sql, ...args) {
  const store = new LifeStore(dbPath)
  try { return store.db.prepare(sql).all(...args) } finally { store.close() }
}

function count(dbPath, table, where = '', ...args) {
  const store = new LifeStore(dbPath)
  try { return store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get(...args).n } finally { store.close() }
}

function emit(listeners, sessionId, event) {
  for (const handler of listeners.get('session/event') ?? []) handler({ id: sessionId }, event)
}

function runTurn(listeners, sessionId, { turn = 1, seqBase = 1, text }) {
  emit(listeners, sessionId, { type: 'turn/start', seq: seqBase, data: { turn } })
  emit(listeners, sessionId, { type: 'user/message', seq: seqBase + 1, data: { content: [{ type: 'text', text }] } })
  emit(listeners, sessionId, { type: 'assistant/message', seq: seqBase + 2, data: { turn, message: { content: [{ type: 'text', text: '好的。' }] } } })
  emit(listeners, sessionId, { type: 'turn/end', seq: seqBase + 3, data: { turn } })
}

test('default OFF: turn/end writes episodes but queues nothing; the process tick writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-process-off-'))
  const dbPath = join(dir, 'life.db')
  try {
    seedSubject(dbPath)
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), now: () => T })
      const tick = host.provided.get('lifeProcessTick')
      assert.equal(typeof tick, 'function', 'the process tick is provided for the 5-minute runPolicy')

      runTurn(host.listeners, 'sess-off', { text: '烦死了，真烦' })
      await waitFor(() => count(dbPath, 'episodes', 'WHERE session_id = ?', 'sess-off') === 2)
      assert.equal(count(dbPath, 'process_queue'), 0, 'no switch → no enqueue (zero writes)')

      const off = await tick({ trigger: 'timer', bucket: 123 })
      assert.equal(off.ran, false)
      assert.ok(off.results.every((result) => result.recorded !== true))
      assert.equal(count(dbPath, 'process_runs'), 0)
      assert.equal(count(dbPath, 'affect_markers'), 0)
      assert.equal(count(dbPath, 'process_queue'), 0)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enabled + notice: turn/end queues ep:<episodeId>; tick runs sentiment + relationship and writes one marker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-process-on-'))
  const dbPath = join(dir, 'life.db')
  try {
    seedSubject(dbPath)
    const store = new LifeStore(dbPath)
    try {
      writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: T })
      markProcessesNoticeSeen(store, 'default', { root: dir, now: T })
    } finally { store.close() }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), now: () => T })
      runTurn(host.listeners, 'sess-on', { text: '烦死了，真烦，真生气' })
      await waitFor(() => count(dbPath, 'episodes', 'WHERE session_id = ?', 'sess-on') === 2)
      await waitFor(() => count(dbPath, 'process_queue') === 1)
      const queued = read(dbPath, 'SELECT * FROM process_queue')[0]
      assert.equal(queued.process, 'sentiment')
      assert.match(queued.item_key, /^ep:/)
      const userEpisode = read(dbPath, "SELECT id FROM episodes WHERE session_id = ? AND role = 'user'", 'sess-on')[0]
      assert.equal(queued.item_key, `ep:${userEpisode.id}`)

      const tick = host.provided.get('lifeProcessTick')
      const result = await tick({ trigger: 'timer', bucket: Math.floor(T / 300000) })
      assert.equal(result.ran, true)
      const byProcess = Object.fromEntries(result.results.map((item) => [item.process, item]))
      assert.equal(byProcess.sentiment.recorded, true)
      assert.equal(byProcess.sentiment.status, 'succeeded')
      assert.equal(byProcess.relationship.recorded, true)
      assert.equal(byProcess.relationship.status, 'succeeded')

      // The queue item was consumed; one marker + one fast self-state exist.
      assert.equal(count(dbPath, 'process_queue'), 1)
      assert.equal(read(dbPath, 'SELECT status FROM process_queue')[0].status, 'done')
      assert.equal(count(dbPath, 'affect_markers'), 1)
      assert.equal(count(dbPath, 'self_state_versions', "WHERE layer = 'fast' AND source = 'process:sentiment'"), 1)
      assert.equal(read(dbPath, 'SELECT kind FROM affect_markers')[0].kind, 'frustration')

      // Same 5-minute bucket again: duplicate (no new marker, no new receipt).
      const again = await tick({ trigger: 'timer', bucket: Math.floor(T / 300000) })
      const second = Object.fromEntries(again.results.map((item) => [item.process, item]))
      assert.equal(second.sentiment.recorded, false)
      assert.equal(second.sentiment.duplicate, true)
      assert.equal(second.relationship.recorded, false)
      assert.equal(second.relationship.duplicate, true, 'same 5-minute bucket replays the receipt')
      assert.equal(count(dbPath, 'affect_markers'), 1)
      assert.equal(count(dbPath, 'process_runs', "WHERE process = 'sentiment'"), 1)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
