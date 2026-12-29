/**
 * v2.53.0 回忆场景 + 时间抬头（capture 侧，pre-step 真注入）：
 * - 命中 episode 时条目带〔何时 · 在哪 · 在做什么〕；
 * - context_tags 的 scene 优先，「在做」= 该轮首条用户消息摘要；
 * - trace 记 scene / time_ref（不记正文），根上记 recallScene.enabled/used；
 * - ui-settings recallScene=false 关掉；
 * - memory_entry 继承来源 episode 的时间与场景。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { apply } from './capture.js'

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
// v2.61.0：固定本地 20:00（两天前）——时段断言「晚上」不随跑测试的钟点变
// （23 点后 timeBand 会变 late=深夜，旧写法会红）。
const OLD = (() => {
  const day = new Date(Date.now() - 2 * 86400000)
  day.setHours(20, 0, 0, 0)
  return day.getTime()
})()

function seed(dir, { disabled = false } = {}) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-s', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    // 旧 episode（两天前，session sess-old turn 3）；同轮首条用户消息作为「在做」。
    store.appendEpisode({
      id: 'ep-s1-first', subjectId: 'default', sessionId: 'sess-old', turnId: '3', role: 'user', kind: 'turn_user',
      content: '整理 上线 流程', sourceId: 'src-s', createdAt: OLD - 1000,
    })
    store.appendEpisode({
      id: 'ep-s1', subjectId: 'default', sessionId: 'sess-old', turnId: '3', role: 'user', kind: 'turn_user',
      content: RAW, sourceId: 'src-s', createdAt: OLD,
    })
    store.upsertContextTag({
      subjectId: 'default', ownerKind: 'episode', ownerId: 'ep-s1', dim: 'scene', value: '发布现场', source: 'rule',
    })
  } finally { store.close() }
  writeUiSettings(dir, {
    recallQuality: { allowUncertain: true },
    ...(disabled ? { recallScene: false } : {}),
  })
}

async function runCue(dir, sessionId, content, { cwd = undefined } = {}) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.appendEpisode({
      id: `cur-${sessionId}`, subjectId: 'default', sessionId, role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt: Date.now(),
    })
  } finally { store.close() }
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const preStep = host.listeners.get('agent/pre-step')?.[0]
    const decision = await preStep({
      agent: { session: { id: sessionId, ...(cwd ? { header: { cwd } } : {}) } }, turn: 1,
    }, async () => ({ kind: 'enter', messages: [] }))
    return messageTexts(decision)
  } finally { await disposeAll(host.effects) }
}

test('v2.53 capture: 召回条目带〔何时 · 在哪 · 在做什么〕，trace 记 scene/time_ref', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-scene-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const text = await runCue(dir, 'sess-scene', '部署 复盘 当时 这次 上线 太 赶 了')
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  assert.ok(text.includes('〔'), 'header should be present')
  assert.ok(text.includes('场景 发布现场'), `scene tag should be in header: ${text}`)
  assert.ok(text.includes('在做：整理 上线 流程'), `doing snippet should be in header: ${text}`)
  assert.ok(/\d{2}-\d{2}/.test(text), 'absolute date should be in header')
  assert.ok(text.includes('前天'), `relative day should be in header: ${text}`)
  const trace = readTrace(dir, 'sess-scene', 1)
  const injected = (trace?.injected ?? []).find((item) => item.id === 'ep-s1')
  assert.ok(injected, 'ep-s1 injected')
  assert.equal(injected.scene, '发布现场')
  assert.ok(injected.time_ref, 'time_ref recorded')
  assert.equal(injected.time_ref.relative, '前天')
  assert.equal(injected.time_ref.band, '晚上')
  assert.equal(trace.recallScene?.enabled, true)
  assert.ok(trace.recallScene?.used >= 1)
  // trace 不记正文
  assert.equal(JSON.stringify(trace.injected).includes(RAW.slice(0, 6)), false, 'trace must not carry raw content')
})

test('v2.53 capture: 无场景标签时回退工作目录 basename；recallScene=false 可关', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-scene-cwd-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const text = await runCue(dir, 'sess-scene', '部署 复盘 当时 这次 上线 太 赶 了', { cwd: '/home/alice/桌面/硅基生命记忆插件' })
  // 当前会话的 cwd 只作用于「同一 session」的命中：这里的 ep-s1 是旧 session，所以
  // 回退是「会话 首条用户消息摘要」。另验一条：同 session 的命中用工作目录。
  assert.ok(text.includes('场景 发布现场'), `tag scene still wins: ${text}`)
  const dir2 = mkdtempSync(join(tmpdir(), 'life-recall-scene-off-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  seed(dir2, { disabled: true })
  const text2 = await runCue(dir2, 'sess-off', '部署 复盘 当时 这次 上线 太 赶 了')
  assert.ok(text2.includes('<life-recall>'), 'recall still injected')
  assert.equal(text2.includes('在做：'), false, 'no header when recallScene=false')
  assert.equal(text2.includes('· 场景 '), false, 'no scene header when recallScene=false')
  const trace2 = readTrace(dir2, 'sess-off', 1)
  assert.equal(trace2.recallScene?.enabled, false)
  assert.equal(trace2.recallScene?.used, 0)
  const injected2 = (trace2.injected ?? []).find((item) => item.id === 'ep-s1')
  assert.equal('scene' in (injected2 ?? {}), false)
  assert.equal('time_ref' in (injected2 ?? {}), false)
})

test('v2.53 capture: memory_entry 继承来源 episode 的时间与场景', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-scene-mem-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.insertMemoryEntry({
      id: 'me-1', subject_id: 'default', kind: 'fact', confidence: 0.9,
      content: '部署 复盘 那次 上线 太 赶 的 经验 要 留 一天 缓冲',
      evidence_refs_json: ['candidate:cand-1', 'episode:ep-s1'], source_envelope_id: 'src-s', created_at: Date.now(),
    })
  } finally { store.close() }
  const text = await runCue(dir, 'sess-mem', '部署 复盘 那次 上线 的 经验 是什么')
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  const trace = readTrace(dir, 'sess-mem', 1)
  const injected = (trace?.injected ?? []).find((item) => item.id === 'me-1')
  assert.ok(injected, 'me-1 injected')
  assert.equal(injected.scene, '发布现场', 'memory_entry inherits the source episode scene')
  assert.equal(injected.time_ref?.relative, '前天', 'memory_entry inherits the source episode time')
  assert.ok(text.includes('〔'), 'memory_entry entry carries the header')
})

test('v2.53 capture: 无标签时同会话命中用工作目录 basename 作场景', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-scene-cwd2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-c', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep-c1', subjectId: 'default', sessionId: 'sess-cwd', turnId: '1', role: 'user', kind: 'turn_user',
      content: RAW, sourceId: 'src-c', createdAt: OLD,
    })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
  const text = await runCue(dir, 'sess-cwd', '部署 复盘 当时 这次 上线 太 赶 了', { cwd: '/home/alice/桌面/硅基生命记忆插件' })
  assert.ok(text.includes('工作目录 硅基生命记忆插件'), `cwd basename scene should be in header: ${text}`)
  const trace = readTrace(dir, 'sess-cwd', 1)
  const injected = (trace?.injected ?? []).find((item) => item.id === 'ep-c1')
  assert.equal(injected?.scene, '工作目录 硅基生命记忆插件')
  assert.ok(injected?.time_ref?.date, 'time_ref still present')
})

test('v2.53 capture: 无场景也无可查会话时只回退时间（抬头仍带何时）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-scene-timeonly-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-t', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep-t1', subjectId: 'default', sessionId: null, turnId: null, role: 'user', kind: 'turn_user',
      content: RAW, sourceId: 'src-t', createdAt: OLD,
    })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
  const text = await runCue(dir, 'sess-t', '部署 复盘 当时 这次 上线 太 赶 了')
  assert.ok(text.includes('<life-recall>'), `expected recall block: ${text.slice(0, 200)}`)
  assert.ok(text.includes('〔'), 'time-only header present')
  assert.ok(text.includes('前天'), 'relative day present')
  assert.equal(text.includes('在做：'), false, 'no doing without session info')
  assert.equal(text.includes('· 场景 '), false, 'no scene without session info')
})
