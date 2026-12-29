/**
 * v2.50.0 回忆分层（capture 侧）：有 gist 的 episode 命中时按问句粒度选
 * 「总结/经验」或原文；restaurant 无 gist 回退原文；trace 记 granularity。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { recordEpisodeGist } from '../life-core/episode-gists.mjs'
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
const GIST = '部署 复盘 的教训：以后先留一天缓冲再发版'

function seed(dir) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-g', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep-g1', subjectId: 'default', sessionId: 'sess-old', role: 'user', kind: 'turn_user',
      content: RAW, sourceId: 'src-g', createdAt: Date.now() - 50000,
    })
    recordEpisodeGist(store.db, { subjectId: 'default', episodeId: 'ep-g1', kind: 'lesson', text: GIST, now: Date.now() - 1000 })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
}

async function runCue(dir, sessionId, content) {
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
    const decision = await preStep({ agent: { session: { id: sessionId } }, turn: 1 }, async () => ({ kind: 'enter', messages: [] }))
    return messageTexts(decision)
  } finally { await disposeAll(host.effects) }
}

test('v2.50 capture: 「教训」问句带 gist（（经验）），trace 记 granularity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-gran-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const text = await runCue(dir, 'sess-gist', '部署 复盘 教训 是什么')
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  assert.ok(text.includes('（经验）'), `expected 经验 label in: ${text}`)
  assert.ok(text.includes(GIST), 'gist text should be injected')
  const trace = readTrace(dir, 'sess-gist', 1)
  assert.ok(trace, 'trace written')
  assert.equal(trace.granularity?.intent, 'gist')
  assert.equal(trace.granularity?.gistUsed, 1)
})

test('v2.50 capture: 「当时原话」问句带原文（（原文）），trace intent=detail', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-gran-detail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const text = await runCue(dir, 'sess-detail', '部署 复盘 当时 原话 是什么')
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  assert.ok(text.includes('（原文）'), `expected 原文 label in: ${text}`)
  assert.ok(text.includes('太 赶 了'), 'raw episode text should be injected')
  const trace = readTrace(dir, 'sess-detail', 1)
  assert.equal(trace?.granularity?.intent, 'detail')
  assert.equal(trace?.granularity?.rawUsed, 1)
})

test('v2.52.0 capture: 粒度统计按最终注入集合（冷却掉的 gist 不算）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-gran-cooled-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const first = await runCue(dir, 'sess-cool', '部署 复盘 教训 是什么')
  assert.ok(first.includes(GIST), 'first turn injects the gist')
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.appendEpisode({
      id: 'cur-sess-cool-2', subjectId: 'default', sessionId: 'sess-cool', role: 'user', kind: 'turn_user',
      content: '部署 复盘 教训 是什么', sourceId: null, createdAt: Date.now(),
    })
  } finally { store.close() }
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const preStep = host.listeners.get('agent/pre-step')?.[0]
    const decision = await preStep({ agent: { session: { id: 'sess-cool' } }, turn: 2 }, async () => ({ kind: 'enter', messages: [] }))
    const text = messageTexts(decision)
    assert.ok(!text.includes(GIST), 'cooled gist must not be injected again')
    const trace = readTrace(dir, 'sess-cool', 2)
    assert.equal(trace?.granularity?.gistUsed, 0, 'granularity counts reflect the injected set only')
    assert.equal((trace?.injected ?? []).some((x) => x.id === 'ep-g1'), false, 'ep-g1 should be cooled')
  } finally { await disposeAll(host.effects) }
})
