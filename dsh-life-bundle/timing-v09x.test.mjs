/**
 * v0.9.x first-day calibration: recall trace timing must be measured.
 *
 * Before this fix the capture v4 save overwrote the legacy trace row without
 * latency/timings, so every `recall_traces.latency_ms` written by capture was
 * NULL even though the legacy sync path had measured one. This test runs the
 * real pre-step path on a temp DB and asserts the persisted row carries a
 * non-negative measured latency and matching timings.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { validateTrace } from '../life-core/recall-trace.mjs'
import { apply } from './capture.js'

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const sessionLog = { exclusions: [], registerExclusion() { return () => {} } }
  return {
    ctx: {
      commands: { register() { return () => {} } },
      llm: { stream: async function* () {} },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const index = list.indexOf(listener)
          if (index >= 0) list.splice(index, 1)
        }
      },
      effect(fn) {
        const disposer = fn()
        if (typeof disposer === 'function') effects.push(disposer)
      },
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
    listeners,
    effects,
  }
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep({ agent: { session: { id: sessionId } }, turn }, async () => ({ kind: 'enter', messages: [] }))
}

test('capture recall trace persists a measured, non-negative latency_ms with matching timings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-timing-v09x-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = new LifeStore(dbPath, { backup: false })
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      const t = Date.now() - 5000
      seed.addSource({ id: 'src-timing', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
      seed.appendEpisode({
        id: 'old-timing', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user',
        content: '青柠味的护手霜放在书桌第二格', sourceId: 'src-timing', createdAt: t,
      })
      seed.appendEpisode({
        id: 'cur-timing', subjectId: 'default', sessionId: 'sess-timing', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })
    } finally {
      seed.close()
    }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      await runPreStep(host.listeners, 'sess-timing', 1)
    } finally {
      for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} }
    }

    const check = new LifeStore(dbPath, { backup: false })
    try {
      const row = check.db.prepare('SELECT * FROM recall_traces WHERE id = ?').get('recall:sess-timing:1')
      assert.ok(row, 'capture wrote the recall trace row')
      assert.equal(typeof row.latency_ms, 'number', 'latency_ms is measured, not NULL')
      assert.ok(Number.isInteger(row.latency_ms) && row.latency_ms >= 0, `latency_ms=${row.latency_ms}`)
      const trace = JSON.parse(row.trace_json)
      assert.equal(trace.traceVersion, 5)
      assert.equal(trace.latencyMs, row.latency_ms, 'trace_json and legacy column agree')
      assert.equal(trace.timings.totalMs, row.latency_ms)
      assert.equal(trace.finishedAt - trace.timings.startedAt, row.latency_ms)
      assert.ok(Number.isInteger(trace.timings.retrievalMs) && trace.timings.retrievalMs >= 0)
      assert.ok(Number.isInteger(trace.timings.gateMs) && trace.timings.gateMs >= 0)
      assert.equal(trace.timings.retrievalMs + trace.timings.gateMs, row.latency_ms)
      assert.equal(validateTrace(trace).ok, true, JSON.stringify(validateTrace(trace).errors))
    } finally {
      check.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
