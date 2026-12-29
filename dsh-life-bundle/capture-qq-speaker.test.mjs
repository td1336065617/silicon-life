/**
 * v2.61.0: QQ 机器人发送者身份接入 capture。
 * qqbot 的 user/message source 只有 {kind:'user'}（没有 sender）；发送者写在
 * systemPrompt context `qqbot:turn-meta`（`发送者：<昵称>（QQ <openid>）`），
 * 群聊还在正文前加 `[昵称 (openid)]`。验证：解析 → pre-step 检测（trace/log）
 * → turn/end 走 ensurePersonForSpeaker 建档/刷新。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { findPersonByExternal, upsertPerson } from '../life-core/people.mjs'
import { recordEpisodeGist } from '../life-core/episode-gists.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import {
  apply, parseTurnMetaSender, parseGroupSenderTag, resolveTurnSpeaker,
} from './capture.js'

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

function emit(listeners, sessionId, event) {
  for (const handler of listeners.get('session/event') ?? []) handler({ id: sessionId }, event)
}

function runTurn(listeners, sessionId, { turn = 1, seqBase = 1, text = '你好' } = {}) {
  emit(listeners, sessionId, { type: 'turn/start', seq: seqBase, data: { turn } })
  emit(listeners, sessionId, { type: 'user/message', seq: seqBase + 1, data: { content: [{ type: 'text', text }] } })
  emit(listeners, sessionId, { type: 'assistant/message', seq: seqBase + 2, data: { turn, message: { content: [{ type: 'text', text: '好的。' }] } } })
  emit(listeners, sessionId, { type: 'turn/end', seq: seqBase + 3, data: { turn } })
}

function readLogLines(logPath) {
  try {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch { return [] }
}

function readTrace(dir, sessionId, turn) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    const row = store.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get(`recall:${sessionId}:${turn}`)
    return row ? JSON.parse(row.trace_json) : null
  } finally { store.close() }
}

function seed(dir) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-qq', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep-qq-1', subjectId: 'default', sessionId: 'sess-qq-old', role: 'user', kind: 'turn_user',
      content: '部署 复盘 当时 他 说 这次 上线 太 赶 了', sourceId: 'src-qq', createdAt: Date.now() - 50000,
    })
    recordEpisodeGist(store.db, {
      subjectId: 'default', episodeId: 'ep-qq-1', kind: 'lesson',
      text: '部署 复盘 的教训：以后先留一天缓冲再发版', now: Date.now() - 1000,
    })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
}

/** A fake agent-scoped systemPrompt service returning one qqbot:turn-meta context. */
function fakeTurnMetaService(turnMetaText) {
  return {
    async assemble() {
      return { contexts: [{ name: 'qqbot:turn-meta', text: turnMetaText }] }
    },
  }
}

const CUE = '部署 复盘 教训 是什么'

function appendCue(dir, sessionId, content = CUE) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.appendEpisode({
      id: `cur-${sessionId}`, subjectId: 'default', sessionId, role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt: Date.now(),
    })
  } finally { store.close() }
}

function makePreStepPayload(sessionId, { turnMetaText, messages } = {}) {
  return {
    agent: {
      session: { id: sessionId },
      ctx: { get: (name) => (name === 'systemPrompt' ? fakeTurnMetaService(turnMetaText) : undefined) },
    },
    turn: 1,
    messages: messages ?? [{ role: 'user', content: [{ type: 'text', text: CUE }] }],
  }
}

async function runPreStep(host, payload) {
  const preStep = host.listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep(payload, async () => ({ kind: 'enter', messages: [] }))
}

function readPerson(dir, externalId) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try { return findPersonByExternal(store.db, { subjectId: 'default', externalId }) } finally { store.close() }
}

test('v2.61.0: parseTurnMetaSender 解析 发送者：昵称（QQ openid）', () => {
  assert.deepEqual(
    parseTurnMetaSender('来源：QQ 私聊\n发送者：小明（QQ openid-A1）\n时间：12:00（刚刚）'),
    { id: 'openid-A1', name: '小明' },
  )
  assert.deepEqual(parseTurnMetaSender('发送者：小红 (QQ abc-123)'), { id: 'abc-123', name: '小红' })
  assert.deepEqual(parseTurnMetaSender('发送者：QQ id-only-1'), { id: 'id-only-1', name: '' })
  assert.equal(parseTurnMetaSender('来源：QQ 群聊\n时间：12:00（刚刚）'), null)
  assert.equal(parseTurnMetaSender('发送者：只有名字'), null)
  assert.equal(parseTurnMetaSender(''), null)
  assert.equal(parseTurnMetaSender(null), null)
})

test('v2.61.0: parseGroupSenderTag 解析群聊前缀 [昵称 (openid)]', () => {
  assert.deepEqual(parseGroupSenderTag('[小明 (openid-A1)] 你好'), { id: 'openid-A1', name: '小明' })
  assert.deepEqual(parseGroupSenderTag('[小红 (openid-B2)] 你好 (@you)'), { id: 'openid-B2', name: '小红' })
  assert.deepEqual(
    parseGroupSenderTag('[Quoted message begins]\n之前的话\n[Quoted message ends]\n[Current message]\n[小刚 (openid-C3)] 在吗'),
    { id: 'openid-C3', name: '小刚' },
  )
  assert.equal(parseGroupSenderTag('普通消息 [不是标签]'), null)
  assert.equal(parseGroupSenderTag(''), null)
  assert.equal(parseGroupSenderTag(null), null)
})

test('v2.61.0: resolveTurnSpeaker 优先级 message-source > message-tag > turn-meta', async () => {
  const withMeta = await resolveTurnSpeaker({
    messages: [{
      role: 'user', content: [{ type: 'text', text: '[标签名 (tag-id)] 你好' }],
      source: { kind: 'user', senderId: 'meta-id', senderName: 'meta-name' },
    }],
  }, null)
  assert.deepEqual(withMeta, { id: 'meta-id', name: 'meta-name', source: 'message-source' })

  const withTag = await resolveTurnSpeaker({
    messages: [{ role: 'user', content: [{ type: 'text', text: '[小明 (tag-id)] 你好' }], source: { kind: 'user' } }],
  }, null)
  assert.deepEqual(withTag, { id: 'tag-id', name: '小明', source: 'message-tag' })

  const payload = makePreStepPayload('sess-x', {
    turnMetaText: '来源：QQ 私聊\n发送者：小美（QQ tm-id）\n时间：12:00（刚刚）',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
  })
  const withTurnMeta = await resolveTurnSpeaker(payload, null)
  assert.deepEqual(withTurnMeta, { id: 'tm-id', name: '小美', source: 'turn-meta' })

  const noSender = makePreStepPayload('sess-y', {
    turnMetaText: '来源：QQ 群聊\n时间：12:00（刚刚）',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
  })
  assert.equal(await resolveTurnSpeaker(noSender, null), null)

  const broken = {
    agent: { session: { id: 'sess-z' }, ctx: { get: () => ({ assemble: async () => { throw new Error('boom') } }) } },
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
  }
  assert.equal(await resolveTurnSpeaker(broken, null), null)
})

test('v2.61.0: pre-step 私聊 turn-meta → 未知发送者自动建档 + trace.speakerPerson=new', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-qq-speaker-new-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  appendCue(dir, 'sess-qq-new')
  const logPath = join(dir, 'events.ndjson')
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath })
    const payload = makePreStepPayload('sess-qq-new', {
      turnMetaText: '来源：QQ 私聊\n发送者：小美（QQ openid-new-1）\n时间：12:00（刚刚）',
    })
    await runPreStep(host, payload)
    runTurn(host.listeners, 'sess-qq-new', { turn: 1, text: CUE })
    assert.equal(await waitFor(() => readPerson(dir, 'openid-new-1') !== null), true, 'unknown speaker must be auto-created')
    const person = readPerson(dir, 'openid-new-1')
    assert.equal(person.displayName, '小美')
    assert.equal(person.isOwner, false)
    const logLine = readLogLines(logPath).find((line) => line.kind === 'capture/speaker-detected')
    assert.ok(logLine, 'capture/speaker-detected logged')
    assert.equal(logLine.source, 'turn-meta')
    assert.equal(logLine.outcome, 'new')
    const trace = readTrace(dir, 'sess-qq-new', 1)
    assert.deepEqual(trace?.speakerPerson, { outcome: 'new', source: 'turn-meta' })
  } finally { await disposeAll(host.effects) }
})

test('v2.61.0: pre-step 命中 owner → outcome=owner（不新建人物）+ 刷新 last_seen_at', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-qq-speaker-owner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  appendCue(dir, 'sess-qq-owner')
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    upsertPerson(store.db, { subjectId: 'default', externalId: 'openid-owner', displayName: '主人', isOwner: true })
  } finally { store.close() }
  const logPath = join(dir, 'events.ndjson')
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath })
    const payload = makePreStepPayload('sess-qq-owner', {
      turnMetaText: '来源：QQ 私聊\n发送者：用户（QQ openid-owner）\n时间：12:00（刚刚）',
    })
    await runPreStep(host, payload)
    runTurn(host.listeners, 'sess-qq-owner', { turn: 1, text: CUE })
    await sleep(120)
    const logLine = readLogLines(logPath).find((line) => line.kind === 'capture/speaker-detected')
    assert.equal(logLine?.outcome, 'owner')
    const person = readPerson(dir, 'openid-owner')
    assert.ok(person.lastSeenAt, 'owner last_seen_at refreshed')
    const trace = readTrace(dir, 'sess-qq-owner', 1)
    assert.deepEqual(trace?.speakerPerson, { outcome: 'owner', source: 'turn-meta' })
  } finally { await disposeAll(host.effects) }
})

test('v2.61.0: 群聊正文前缀 [昵称 (openid)] → source=message-tag，自动建档', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-qq-speaker-tag-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  appendCue(dir, 'sess-qq-group')
  const logPath = join(dir, 'events.ndjson')
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath })
    const payload = makePreStepPayload('sess-qq-group', {
      turnMetaText: '来源：QQ 群聊\n发送者：小刚（QQ openid-other）\n时间：12:00（刚刚）',
      messages: [{ role: 'user', content: [{ type: 'text', text: `[小刚 (openid-group-1)] ${CUE}` }] }],
    })
    await runPreStep(host, payload)
    runTurn(host.listeners, 'sess-qq-group', { turn: 1, text: `[小刚 (openid-group-1)] ${CUE}` })
    assert.equal(await waitFor(() => readPerson(dir, 'openid-group-1') !== null), true, 'group speaker auto-created')
    assert.equal(readPerson(dir, 'openid-group-1').displayName, '小刚')
    assert.equal(readPerson(dir, 'openid-other'), null, 'turn-meta sender must not be used when the message tag already names the speaker')
    const logLine = readLogLines(logPath).find((line) => line.kind === 'capture/speaker-detected')
    assert.equal(logLine?.source, 'message-tag')
    const trace = readTrace(dir, 'sess-qq-group', 1)
    assert.deepEqual(trace?.speakerPerson, { outcome: 'new', source: 'message-tag' })
  } finally { await disposeAll(host.effects) }
})

test('v2.61.0: 没有任何发送者信息 → 不检测、不建档（退回现状）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-qq-speaker-none-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  appendCue(dir, 'sess-plain')
  const logPath = join(dir, 'events.ndjson')
  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath })
    const payload = {
      agent: {
        session: { id: 'sess-plain' },
        ctx: { get: () => ({ assemble: async () => ({ contexts: [] }) }) },
      },
      turn: 1,
      messages: [{ role: 'user', content: [{ type: 'text', text: CUE }] }],
    }
    await runPreStep(host, payload)
    runTurn(host.listeners, 'sess-plain', { turn: 1, text: CUE })
    await sleep(120)
    assert.equal(readLogLines(logPath).some((line) => line.kind === 'capture/speaker-detected'), false)
    const trace = readTrace(dir, 'sess-plain', 1)
    assert.equal(trace?.speakerPerson ?? null, null)
  } finally { await disposeAll(host.effects) }
})
