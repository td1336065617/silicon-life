/**
 * v0.9 batch 3 — capture pre-step self-state layers (FR-34):
 *  - default OFF → the v0.8 narrative-only path (latestSelfState);
 *  - processes + notice ON → narrative→slow→mid→fast, with fast only while
 *    unexpired and live intensity >= 0.3.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen } from '../life-core/process-runner.mjs'
import { apply } from './capture.js'

const T = new Date(2026, 11, 25, 12, 0, 0).getTime()
const HOUR = 3_600_000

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
        return () => {}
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
    listeners,
    effects,
  }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

function seed(dbPath, fn) {
  const store = new LifeStore(dbPath, { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    fn(store)
  } finally { store.close() }
}

async function preStepText(listeners, sessionId) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  const decision = await preStep(
    { agent: { session: { id: sessionId } }, turn: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const block = (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join(''))
    .find((text) => text.includes('<life-self-state>')) ?? ''
  return block
}

test('self-state pre-step, default OFF: the v0.8 narrative-only path is used even when other layers exist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-self-state-off-'))
  const dbPath = join(dir, 'life.db')
  try {
    seed(dbPath, (store) => {
      // narrative has the higher global version (v0.8 latestSelfState), so the
      // legacy reader picks it; slow/mid rows must not leak into the window.
      store.addSelfState({ id: 'self:default:5', subjectId: 'default', version: 5, text: '我最近在学着把话听完。', diff: {} })
      store.writeSelfState({ subjectId: 'default', layer: 'slow', text: '慢层不应该被注入。', evidenceRefs: ['reflection:r1'] })
      store.writeSelfState({ subjectId: 'default', layer: 'mid', text: '中层不应该被注入。', evidenceRefs: ['reflection:r2'] })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), now: () => T })
      const block = await preStepText(host.listeners, 'sess-off')
      assert.ok(block.includes('我最近在学着把话听完。'))
      assert.equal(block.includes('慢层不应该被注入。'), false)
      assert.equal(block.includes('中层不应该被注入。'), false)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('self-state pre-step, processes + notice ON: layers inject in narrative→slow→mid→fast order; expired fast is dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-self-state-on-'))
  const dbPath = join(dir, 'life.db')
  try {
    seed(dbPath, (store) => {
      store.addSelfState({ id: 'self:default:5', subjectId: 'default', version: 5, text: '我最近在学着把话听完。', diff: {} })
      store.writeSelfState({ subjectId: 'default', layer: 'slow', text: '我以前觉得快一点好，现在更愿意等一下。', evidenceRefs: ['reflection:r1'] })
      store.writeSelfState({ subjectId: 'default', layer: 'mid', text: '近来我在想怎么把没做完的事收个尾。', evidenceRefs: ['reflection:r2'] })
      store.writeSelfState({
        subjectId: 'default', layer: 'fast', text: '此刻我有点烦。', evidenceRefs: ['affect:a1'],
        expiresAt: T + HOUR, source: 'process:sentiment',
      })
      store.addAffectMarker({
        id: 'a1', subjectId: 'default', kind: 'frustration', intensity: 0.8,
        causeSummary: '刚才那件事没说完', evidenceRefs: ['episode:e1'], createdAt: T - HOUR, expiresAt: T + 12 * HOUR,
      })
      writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: T })
      markProcessesNoticeSeen(store, 'default', { root: dir, now: T })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson'), now: () => T })
      const block = await preStepText(host.listeners, 'sess-on')
      const at = (marker) => block.indexOf(marker)
      assert.ok(at('我最近在学着把话听完。') >= 0, 'narrative layer present')
      assert.ok(at('我以前觉得快一点好') > at('我最近在学着把话听完。'), 'slow follows narrative')
      assert.ok(at('近来我在想怎么把没做完的事收个尾。') > at('我以前觉得快一点好'), 'mid follows slow')
      assert.ok(at('此刻我有点烦。') > at('近来我在想怎么把没做完的事收个尾。'), 'fast is last')
      assert.equal(block.includes('process:sentiment'), false)
      assert.equal(block.includes('layer'), false)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const expiredDir = mkdtempSync(join(tmpdir(), 'life-self-state-on-expired-'))
  const expiredDb = join(expiredDir, 'life.db')
  try {
    seed(expiredDb, (store) => {
      store.addSelfState({ id: 'self:default:1', subjectId: 'default', version: 1, text: '我最近挺好的。', diff: {} })
      store.writeSelfState({
        subjectId: 'default', layer: 'fast', text: '此刻我有点烦。', evidenceRefs: ['affect:a2'],
        expiresAt: T - 1000, source: 'process:sentiment',
      })
      store.addAffectMarker({
        id: 'a2', subjectId: 'default', kind: 'frustration', intensity: 0.8,
        causeSummary: '刚才那件事没说完', evidenceRefs: ['episode:e2'], createdAt: T - HOUR, expiresAt: T + 12 * HOUR,
      })
      writeProcessSwitches(expiredDir, { processes: true, heartbeat: true }, { now: T })
      markProcessesNoticeSeen(store, 'default', { root: expiredDir, now: T })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: expiredDir, subjectId: 'default', logPath: join(expiredDir, 'events.ndjson'), now: () => T })
      const block = await preStepText(host.listeners, 'sess-expired')
      assert.ok(block.includes('我最近挺好的。'))
      assert.equal(block.includes('此刻我有点烦。'), false, 'expired fast row must not be injected')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(expiredDir, { recursive: true, force: true })
  }
})
