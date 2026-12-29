/**
 * v2.19.0 注入治理 — capture pre-step: 同 id 冷却（第二次同 cue 不再注入同一条）。
 * 真实链路：apply() -> agent/pre-step turn1 注入 entry-1；turn2 同 cue -> entry-1 被冷却，
 * 日志 capture/recall-cooled + trace.suppressed 带 {id, reason:'cooldown'}。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { apply } from './capture.js'

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => {
        const index = this.exclusions.indexOf(fn)
        if (index >= 0) this.exclusions.splice(index, 1)
      }
    },
  }
  const ctx = {
    listeners,
    effects,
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
  }
  return { ctx, listeners, effects }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep(
    { agent: { session: { id: sessionId } }, turn },
    async () => ({ kind: 'enter', messages: [] }),
  )
}

function messageTexts(decision) {
  return (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .map((part) => (part?.type === 'text' ? part.text : ''))
    .join('')).join('\n')
}

test('v2.19 pre-step: the same id is not injected twice inside the cooldown window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-injection-governance-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = new LifeStore(dbPath, { backup: false })
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      const t = Date.now() - 50000
      seed.addSource({ id: 'src-cd', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
      seed.appendEpisode({
        id: 'ev-1', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user',
        content: '我买了一支护手霜', sourceId: 'src-cd', createdAt: t,
      })
      seed.insertMemoryEntry({
        id: 'entry-1', subject_id: 'default', kind: 'fact',
        content: '青柠味的护手霜放在书桌第二格',
        status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-1' }]),
        source_envelope_id: 'src-cd', created_at: t, updated_at: t, last_recalled_at: t,
      })
      // turn 1 的当前用户消息
      seed.appendEpisode({
        id: 'cur-1', subjectId: 'default', sessionId: 'sess-cd', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })
    } finally { seed.close() }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-cd', 1)
      const firstText = messageTexts(first)
      assert.ok(firstText.includes('<life-recall>'), 'turn 1 injects a recall block')
      assert.ok(firstText.includes('青柠味的护手霜放在书桌第二格'), 'turn 1 injects entry-1')

      // turn 2：同一会话、同一 cue 的新用户消息（写库走另一条连接）
      const again = new LifeStore(dbPath, { backup: false })
      try {
        again.appendEpisode({
          id: 'cur-2', subjectId: 'default', sessionId: 'sess-cd', role: 'user', kind: 'turn_user',
          content: '护手霜', sourceId: null, createdAt: Date.now() - 1000,
        })
      } finally { again.close() }

      const second = await runPreStep(host.listeners, 'sess-cd', 2)
      const secondText = messageTexts(second)
      assert.equal(secondText.includes('青柠味的护手霜放在书桌第二格'), false,
        'turn 2 inside the cooldown window must not inject entry-1 again')
      assert.equal(secondText.includes('<life-recall>'), true, 'cur-1 (never injected before) is still injectable')
    } finally {
      await disposeAll(host.effects)
    }

    const logText = readFileSync(logPath, 'utf8')
    assert.ok(logText.includes('capture/recall-cooled'), 'cooldown is logged')
    const check = new LifeStore(dbPath, { backup: false })
    try {
      const row = check.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get('recall:sess-cd:2')
      assert.ok(row, 'turn 2 trace was saved')
      const trace = JSON.parse(row.trace_json)
      assert.ok(trace.suppressed.some((item) => item.id === 'entry-1' && item.reason === 'cooldown'),
        'trace.suppressed records the cooled id as {id, reason:cooldown}')
      assert.ok(trace.suppressed.some((item) => item.id === 'ev-1' && item.reason === 'cooldown'),
        'both turn-1 injected ids are cooled')
      assert.equal((trace.injected || []).some((item) => item.id === 'entry-1'), false,
        'turn 2 injected stage never contains a cooled id')
      const firstRow = check.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get('recall:sess-cd:1')
      const firstTrace = JSON.parse(firstRow.trace_json)
      assert.deepEqual(firstTrace.injected.map((item) => item.id).sort(), ['entry-1', 'ev-1'],
        'turn 1 injected exactly the two ids that turn 2 then cools')
    } finally { check.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.36 pre-step: the cooldown window is per chat — a different chat can still recall the same id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-injection-cooldown-session-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = new LifeStore(dbPath, { backup: false })
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      const t = Date.now() - 50000
      seed.addSource({ id: 'src-cs', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
      seed.appendEpisode({
        id: 'ev-cs', subjectId: 'default', sessionId: 'sess-cs', role: 'user', kind: 'turn_user',
        content: '我买了一支护手霜', sourceId: 'src-cs', createdAt: t,
      })
      seed.insertMemoryEntry({
        id: 'entry-cs', subject_id: 'default', kind: 'fact',
        content: '青柠味的护手霜放在书桌第二格',
        status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-cs' }, { type: 'candidate', id: 'cand-cs' }]),
        source_envelope_id: 'src-cs', created_at: t, updated_at: t, last_recalled_at: t,
      })
      seed.appendEpisode({
        id: 'cur-cs-a', subjectId: 'default', sessionId: 'sess-cs-a', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })
    } finally { seed.close() }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-cs-a', 1)
      assert.ok(messageTexts(first).includes('青柠味的护手霜放在书桌第二格'), 'chat A turn 1 injects entry-cs')

      // A different chat asks the same thing → its own window, so entry-cs is not cooled.
      const again = new LifeStore(dbPath, { backup: false })
      try {
        again.appendEpisode({
          id: 'cur-cs-b', subjectId: 'default', sessionId: 'sess-cs-b', role: 'user', kind: 'turn_user',
          content: '护手霜', sourceId: null, createdAt: Date.now() - 1000,
        })
      } finally { again.close() }
      const other = await runPreStep(host.listeners, 'sess-cs-b', 1)
      assert.ok(messageTexts(other).includes('青柠味的护手霜放在书桌第二格'),
        'a different chat is not cooled by chat A (v2.36 per-chat window)')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
