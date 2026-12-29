/**
 * v2.58.0 会话级记忆档位（capture 侧）：
 *   all  → 现状（问句粒度选 gist/原文，memory_entries 也进）
 *   long → 只用原文（不用 gist 替代），memory_entries 照常
 *   work → 只用 gist 层（命中的 episode 有 gist 就用 gist；没 gist 不注入、不回退原文；
 *          memory_entries 不进）
 * trace governance.memoryMode 记档位；/life-memory 命令切档。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { recordEpisodeGist } from '../life-core/episode-gists.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { LifeCore } from '../life-core/core.mjs'
import { apply } from './capture.js'
import { createRecallTool } from './recall-tool.js'

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const commands = new Map()
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => { const i = this.exclusions.indexOf(fn); if (i >= 0) this.exclusions.splice(i, 1) }
    },
  }
  const ctx = {
    listeners, effects, commands: {
      register(definition) { commands.set(definition.name, definition); return () => { commands.delete(definition.name) } },
    },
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
  return { ctx, listeners, effects, commands }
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

const RAW_GIST = '部署 复盘 教训 护手霜 当时 上线 太赶了'
const GIST = '部署 复盘 教训 护手霜 以后 留一天缓冲'
const RAW_NOGIST = '部署 复盘 教训 护手霜 当时 先看 发布清单'
const ENTRY = '部署 复盘 教训 护手霜 当时 放 第二格'

function seed(dir) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-g', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    const t = Date.now() - 50000
    store.appendEpisode({
      id: 'ep-g1', subjectId: 'default', sessionId: 'sess-old', role: 'user', kind: 'turn_user',
      content: RAW_GIST, sourceId: 'src-g', createdAt: t,
    })
    recordEpisodeGist(store.db, { subjectId: 'default', episodeId: 'ep-g1', kind: 'lesson', text: GIST, now: t + 1000 })
    store.appendEpisode({
      id: 'ep-ng1', subjectId: 'default', sessionId: 'sess-old', role: 'user', kind: 'turn_user',
      content: RAW_NOGIST, sourceId: 'src-g', createdAt: t + 2000,
    })
    store.insertMemoryEntry({
      id: 'entry-1', subject_id: 'default', kind: 'fact', content: ENTRY,
      status: 'active', tier: 'standard', derivation: 'direct', injectable: 1,
      confidence: 0.9, importance: 0.8, strength: 0.9,
      evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-g1' }, { type: 'candidate', id: 'cand-1' }]),
      source_envelope_id: 'src-g', created_at: t, updated_at: t, last_recalled_at: t,
    })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
}

async function runCue(dir, sessionId, content, { turn = 1, mode = null, onCommands = null } = {}) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.appendEpisode({
      id: `cur-${sessionId}-${turn}`, subjectId: 'default', sessionId, role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt: Date.now(),
    })
    if (mode) store.setSessionMemoryMode({ sessionId, mode, now: Date.now() })
  } finally { store.close() }
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    if (typeof onCommands === 'function') await onCommands(host.commands)
    const preStep = host.listeners.get('agent/pre-step')?.[0]
    const decision = await preStep({ agent: { session: { id: sessionId } }, turn }, async () => ({ kind: 'enter', messages: [] }))
    return messageTexts(decision)
  } finally { await disposeAll(host.effects) }
}

test('v2.58 默认档位 all：gist 与 memory_entry 都照常进，trace governance.memoryMode=all', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-all-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const text = await runCue(dir, 'sess-all', '部署 复盘 教训 护手霜')
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  assert.ok(text.includes(GIST), 'all mode keeps gist substitution for a gist question')
  assert.ok(text.includes(ENTRY), 'all mode keeps memory entries')
  const trace = readTrace(dir, 'sess-all', 1)
  assert.equal(trace?.governance?.memoryMode, 'all')
})

test('v2.58 long 档：只用原文，gist 不替代；memory_entry 照常；trace memoryMode=long', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-long-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  // 问句是「教训」（本来会选 gist），long 档必须仍给原文
  const text = await runCue(dir, 'sess-long', '部署 复盘 教训 护手霜', { mode: 'long' })
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  assert.ok(text.includes('太赶了'), 'long mode keeps the raw episode text')
  assert.ok(!text.includes(GIST), 'long mode must not substitute the gist')
  assert.ok(!text.includes('（经验）'), 'long mode adds no gist label')
  assert.ok(text.includes(ENTRY), 'long mode keeps memory entries')
  const trace = readTrace(dir, 'sess-long', 1)
  assert.equal(trace?.governance?.memoryMode, 'long')
})

test('v2.58 work 档：只注入 gist 层（detail 问句也给 gist）；没 gist 的 episode 不回退原文；memory_entry 不进', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-work-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  // 问句是「当时原话」（detail，本来会选原文），work 档强制只给 gist
  const text = await runCue(dir, 'sess-work', '部署 复盘 教训 护手霜 当时 原话', { mode: 'work' })
  assert.ok(text.includes('<life-recall>'), `expected a recall block, got: ${text.slice(0, 200)}`)
  assert.ok(text.includes(GIST), 'work mode injects the gist even for a detail question')
  assert.ok(text.includes('（经验）'), 'work mode labels the gist')
  assert.ok(!text.includes('太赶了'), 'work mode must not fall back to the raw episode text')
  assert.ok(!text.includes(RAW_NOGIST), 'an episode without a gist is not injected (no raw fallback)')
  assert.ok(!text.includes(ENTRY), 'work mode drops memory entries')
  const trace = readTrace(dir, 'sess-work', 1)
  assert.equal(trace?.governance?.memoryMode, 'work')
  assert.ok((trace?.governance?.memoryModeDropped ?? 0) >= 1, 'dropped hits are counted in the trace')
})

test('v2.58 work 档：命中只有 memory_entry（无 gist）时不注入，不回退', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-work-entry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const text = await runCue(dir, 'sess-work-entry', '第二格 在哪儿', { mode: 'work' })
  assert.ok(!text.includes(ENTRY), 'work mode injects no memory entries at all')
  assert.ok(!text.includes('<life-recall>'), 'no recall block when every hit is dropped')
  const trace = readTrace(dir, 'sess-work-entry', 1)
  assert.equal(trace?.governance?.memoryMode, 'work')
  assert.ok((trace?.governance?.memoryModeDropped ?? 0) >= 1, 'dropped hits are counted')
})

test('v2.58 work 档默认问句：不提示「想听当时原话可以问」；all 档仍然提示', async (t) => {
  // 两个档位各用一份新库：同一份库里先 recall 过的条目会进冷却，第二次拿不到 gist。
  const workDir = mkdtempSync(join(tmpdir(), 'life-smm-work-hint-'))
  const allDir = mkdtempSync(join(tmpdir(), 'life-smm-all-hint-'))
  t.after(() => { rmSync(workDir, { recursive: true, force: true }); rmSync(allDir, { recursive: true, force: true }) })
  seed(workDir)
  seed(allDir)
  const workText = await runCue(workDir, 'sess-work-hint', '部署 复盘 护手霜', { mode: 'work' })
  assert.ok(workText.includes(GIST), 'work mode injects the gist')
  assert.ok(!workText.includes('（想听当时原话可以问）'), 'work mode never offers the raw text it will not give')
  const allText = await runCue(allDir, 'sess-all-hint', '部署 复盘 护手霜')
  assert.ok(allText.includes('（想听当时原话可以问）'), 'all mode keeps the hint')
})

test('v2.58 cue_noise 跳过时 trace 也带 memoryMode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-noise-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  await runCue(dir, 'sess-noise', '好的', { mode: 'work' })
  const trace = readTrace(dir, 'sess-noise', 1)
  assert.equal(trace?.reason, 'cue_noise')
  assert.equal(trace?.governance?.memoryMode, 'work')
})

test('v2.58 拉模式 life_recall 也受会话档位约束：work 只给有 gist 的 episode，不回退原文', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-pull-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    const core = new LifeCore(store)
    const tool = createRecallTool({ core, store, subjectId: 'default' })
    store.setSessionMemoryMode({ sessionId: 'sess-pull-work', mode: 'work', now: Date.now() })
    const workOut = await tool.execute({ query: '部署 复盘 教训 护手霜' }, { agent: { session: { id: 'sess-pull-work' } } })
    assert.equal(workOut.ok, true)
    assert.ok(workOut.items.length >= 1, 'work pull returns the gist hit')
    assert.ok(workOut.items.every((item) => item.kind === 'episode'), 'work pull drops memory entries')
    assert.ok(workOut.items.some((item) => item.text.includes('留一天缓冲')), 'work pull uses the gist')
    assert.ok(workOut.items.every((item) => !item.text.includes('太赶了')), 'work pull never falls back to raw')
    assert.ok(!workOut.items.some((item) => item.text.includes('第二格')), 'work pull drops memory entries entirely')
    // 默认（没设档位）= all：照旧返回原文/条目。
    const allOut = await tool.execute({ query: '部署 复盘 教训 护手霜' }, { agent: { session: { id: 'sess-pull-all' } } })
    assert.equal(allOut.ok, true)
    assert.ok(allOut.items.length >= 1)
    assert.ok(allOut.items.some((item) => item.text.includes('太赶了') || item.text.includes('第二格')), 'all pull keeps raw content')
  } finally { store.close() }
})

test('v2.58 /life-memory 命令：无参看当前，带参切档，中文别名与非法参数', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-smm-cmd-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  let seen = {}
  await runCue(dir, 'sess-cmd', '随便 聊聊 今天 天气', {
    onCommands: (commands) => {
      const def = commands.get('life-memory')
      assert.ok(def, 'life-memory command must be registered')
      const args = { agent: { session: { id: 'sess-cmd' } } }
      const set = def.handler({ ...args, rawInput: 'work' })
      assert.equal(set.kind, 'success')
      assert.ok(set.text.includes('work'))
      const show = def.handler({ ...args, rawInput: '' })
      assert.equal(show.kind, 'success')
      assert.ok(show.text.includes('work'), 'no-arg form shows the current mode')
      const bad = def.handler({ ...args, rawInput: 'bogus' })
      assert.equal(bad.kind, 'error')
      const zh = def.handler({ ...args, rawInput: '长期记忆' })
      assert.equal(zh.kind, 'success')
      seen = { set, show, bad, zh }
    },
  })
  assert.ok(seen.set && seen.zh)
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    assert.equal(store.getSessionMemoryMode('sess-cmd'), 'long')
    const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'session_memory_mode_set' ORDER BY rowid DESC LIMIT 1").get()
    assert.ok(audit, 'mode change is audited')
    assert.ok(String(audit.payload_json).includes('sess-cmd'))
  } finally { store.close() }
})
