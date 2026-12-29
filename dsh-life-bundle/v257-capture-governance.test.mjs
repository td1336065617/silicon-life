/**
 * v2.57.0 注入治理（capture 侧，pre-step 真注入）：
 * - 干活回合（最近 tool 消息 / 编码长句）→ 工作模式，召回压到 1 条/300 字；
 * - trace 记 governance（mode/cap/sessionChars/injectionForm）；
 * - 会话字数预算用完 → 跳过注入，trace reason='session_budget'；
 * - 召回块 source.form='recall'；
 * - 拉模式 life_recall 只读工具：开关开着才注册。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { createRecallTraceStore } from '../life-core/recall-trace.mjs'
import { apply } from './capture.js'

function fakeHostCtx(extra = {}) {
  const listeners = new Map()
  const effects = []
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => { const i = this.exclusions.indexOf(fn); if (i >= 0) this.exclusions.splice(i, 1) }
    },
  }
  const ctx = {
    listeners, effects,
    commands: { register() { return () => {} } },
    llm: { stream: async function* () {} },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1) }
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d) },
    provide() {},
    get(name) {
      if (name === 'sessionLogDeepSeek') return sessionLog
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
    agents: { get: () => undefined },
    sessionPersistence: {},
    logger: { warn() {} },
    ...extra,
  }
  return { ctx, listeners, effects }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

function messageTexts(decision) {
  return (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .map((part) => (part?.type === 'text' ? part.text : ''))
    .join('')).join('\n')
}

function readTrace(dir, sessionId, turn) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    const row = store.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get(`recall:${sessionId}:${turn}`)
    return row ? JSON.parse(row.trace_json) : null
  } finally { store.close() }
}

const RAW = '部署 复盘 当时 他 说 这次 上线 太 赶 了'
const OLD = Date.now() - 2 * 86400000

function seed(dir, settings = {}) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-s', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep-g1', subjectId: 'default', sessionId: 'sess-old', turnId: '3', role: 'user', kind: 'turn_user',
      content: RAW, sourceId: 'src-s', createdAt: OLD,
    })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true }, ...settings })
}

function appendCurrent(dir, sessionId, content = RAW) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.appendEpisode({
      id: `cur-${sessionId}`, subjectId: 'default', sessionId, role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt: Date.now(),
    })
  } finally { store.close() }
}

async function runPreStep(dir, sessionId, sessionExtra = {}) {
  const host = fakeHostCtx(sessionExtra.ctxExtra ?? {})
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const preStep = host.listeners.get('agent/pre-step')?.[0]
    const decision = await preStep({
      agent: { session: { id: sessionId, ...(sessionExtra.session ?? {}) } }, turn: 1,
    }, async () => ({ kind: 'enter', messages: [] }))
    return { decision, texts: messageTexts(decision), host }
  } finally { if (!sessionExtra.keep) await disposeAll(host.effects) }
}

test('v2.57 capture 工作模式：最近 tool 消息 → mode=work，召回压到 1 条 / 300 字', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-gov-work-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  appendCurrent(dir, 'sess-work')
  const deriveMessages = () => [
    { role: 'user', content: [{ type: 'text', text: '改一下 capture.js' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: {} }] },
    { role: 'tool', content: [{ type: 'text', text: 'ok' }] },
  ]
  const { texts } = await runPreStep(dir, 'sess-work', { session: { deriveMessages } })
  assert.ok(texts.includes('<life-recall>'), `should still inject in work mode: ${texts.slice(0, 120)}`)
  const trace = readTrace(dir, 'sess-work', 1)
  assert.equal(trace.governance.mode, 'work')
  assert.equal(trace.governance.reason, 'recent_tool')
  assert.equal(trace.governance.work, true)
  assert.equal(trace.governance.cap.items, 1)
  assert.equal(trace.governance.cap.chars, 300)
  assert.equal(trace.governance.injectionForm, 'recall')
  assert.equal(trace.injected.length <= 1, true)
  assert.equal(trace.budget.maxItems, 1)
  assert.equal(trace.budget.usedChars > 0, true)
  assert.equal(trace.governance.sessionChars.budget, 4000)
})

test('v2.57 capture 闲聊 → mode=chat，正常 3 条预算；recallWorkMode=false 时 tool 也按 chat', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-gov-chat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  appendCurrent(dir, 'sess-chat')
  await runPreStep(dir, 'sess-chat')
  const chatTrace = readTrace(dir, 'sess-chat', 1)
  assert.equal(chatTrace.governance.mode, 'chat')
  assert.equal(chatTrace.governance.cap.items, 3)

  const dir2 = mkdtempSync(join(tmpdir(), 'life-gov-off-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  seed(dir2, { recallWorkMode: false })
  appendCurrent(dir2, 'sess-work-off')
  const deriveMessages = () => [{ role: 'tool', content: [] }]
  await runPreStep(dir2, 'sess-work-off', { session: { deriveMessages } })
  const offTrace = readTrace(dir2, 'sess-work-off', 1)
  assert.equal(offTrace.governance.workModeEnabled, false)
  assert.equal(offTrace.governance.mode, 'chat')
  assert.equal(offTrace.governance.cap.items, 3)
})

test('v2.57 capture 会话预算用完 → 跳过注入（reason=session_budget）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-gov-budget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir, { recallSessionBudgetChars: 50 })
  appendCurrent(dir, 'sess-budget')
  // 预置一条本会话内已注入 60 字的 trace（窗口内）
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    const traces = createRecallTraceStore(store, { now: () => Date.now(), enforcePolicy: false })
    traces.save({
      id: 'recall:sess-budget:0', subjectId: 'default', sessionId: 'sess-budget', turnId: '0',
      createdAt: Date.now() - 60_000, injected: [{ id: 'e-old', chars: 60 }], budget: { maxItems: 3 },
    })
  } finally { store.close() }
  const { texts } = await runPreStep(dir, 'sess-budget')
  assert.ok(!texts.includes('<life-recall>'), '预算用完不应再注入')
  const trace = readTrace(dir, 'sess-budget', 1)
  assert.equal(trace.reason, 'session_budget')
  assert.equal(trace.governance.sessionChars.skipped, true)
  assert.equal(trace.governance.sessionChars.used, 60)
  assert.equal(trace.governance.sessionChars.budget, 50)
  assert.equal(trace.injected.length, 0)
})

test('v2.57 capture 拉模式工具：开关开着才注册 life_recall，只读执行带抬头', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-gov-pull-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir, { recallPullTool: true })
  appendCurrent(dir, 'sess-pull')
  const registered = []
  const unregistered = []
  const tools = {
    register(def) {
      registered.push(def)
      return () => { unregistered.push(def.name) }
    },
  }
  const pullHost = (await runPreStep(dir, 'sess-pull', { ctxExtra: { tools }, keep: true })).host
  t.after(async () => { await disposeAll(pullHost.effects) })
  assert.equal(registered.some((def) => def.name === 'life_recall'), true, '开着开关应注册 life_recall')
  const tool = registered.find((def) => def.name === 'life_recall')
  const value = await tool.execute({ query: RAW, limit: 3 }, {})
  assert.equal(value.ok, true, JSON.stringify(value).slice(0, 300))
  assert.ok(value.items.length >= 1, '应能查到种子记忆')
  assert.ok(value.items[0].text.startsWith('〔'), `抬头应带〔何时 · 场景〕: ${value.items[0].text.slice(0, 40)}`)
  const bad = await tool.execute({ query: '   ' }, {})
  assert.equal(bad.ok, false)

  // 开关关着 → 不注册
  const dir2 = mkdtempSync(join(tmpdir(), 'life-gov-pull-off-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  seed(dir2)
  appendCurrent(dir2, 'sess-pull-off')
  const registered2 = []
  await runPreStep(dir2, 'sess-pull-off', { ctxExtra: { tools: { register(def) { registered2.push(def); return () => {} } } } })
  assert.equal(registered2.some((def) => def.name === 'life_recall'), false)
})
