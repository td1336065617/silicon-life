/**
 * v2.67.0: 群聊发言边界（life:group-speech-boundary）——只加“怎么说”的提示，
 * **不做记忆隔离**（用户拍板：群聊和私聊共用同一份记忆）。
 *
 * - 只有 qqbot 的 group session（model-prefs 映射到 `qqbot:…:group:…`）才出字；
 *   私聊 / 桌面 / 查不到映射 → ''（不出块）；
 * - 文案要提到：共享记忆照常召回、私聊隐私、别人的私事、主人不想公开的事、
 *   可以含糊/回避/私下聊；
 * - 群聊回合的召回照旧（不按 speaker/场景过滤）：私聊 session 里的 episode
 *   在群聊 session 里照样被召回（“不隔离”）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import {
  apply, groupSpeechBoundaryTextForSession,
  GROUP_SPEECH_BOUNDARY_SECTION_NAME, GROUP_SPEECH_BOUNDARY_SECTION_ORDER,
  GROUP_SPEECH_BOUNDARY_TEXT, PERSONA_SECTION_NAME, PERSONA_SECTION_ORDER,
} from './capture.js'

function fakeHostCtx(sections = []) {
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
      if (name === 'systemPrompt') {
        return {
          section(section) { sections.push(section); return () => {} },
        }
      }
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

function seed(dir) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'src-g', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    // 一条来自“私聊 session”（sess-private）的旧 episode——群聊里照旧可召回。
    store.appendEpisode({
      id: 'ep-private-1', subjectId: 'default', sessionId: 'sess-private', role: 'user', kind: 'turn_user',
      content: '部署 复盘 当时 他 说 这次 上线 太 赶 了', sourceId: 'src-g', createdAt: Date.now() - 50000,
    })
  } finally { store.close() }
  writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
}

function writePrefs(dir) {
  const path = join(dir, 'model-prefs.json')
  writeFileSync(path, JSON.stringify({
    sessionIds: {
      'qqbot:123456:group:GROUP-1': 'sess-group',
      'qqbot:123456:c2c:OPENID-1': 'sess-private',
    },
  }))
  return path
}

function messageTexts(decision) {
  return (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .map((part) => (part?.type === 'text' ? part.text : ''))
    .join('')).join('\n')
}

test('v2.67.0: 群聊 session 才出「群聊发言边界」段，私聊/桌面/查不到映射为空', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-group-boundary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const prefsPath = writePrefs(dir)
  const prevPrefs = process.env.QQBOT_PREFS
  process.env.QQBOT_PREFS = prefsPath
  t.after(() => {
    if (prevPrefs === undefined) delete process.env.QQBOT_PREFS
    else process.env.QQBOT_PREFS = prevPrefs
  })

  const sections = []
  const host = fakeHostCtx(sections)
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const section = sections.find((s) => s.name === GROUP_SPEECH_BOUNDARY_SECTION_NAME)
    assert.ok(section, 'group boundary section registered')
    assert.equal(sections.filter((s) => s.name === GROUP_SPEECH_BOUNDARY_SECTION_NAME).length, 1)
    assert.equal(GROUP_SPEECH_BOUNDARY_SECTION_NAME, 'life:group-speech-boundary')
    assert.equal(section.order, GROUP_SPEECH_BOUNDARY_SECTION_ORDER)
    assert.ok(section.order > PERSONA_SECTION_ORDER && PERSONA_SECTION_ORDER === 25000,
      'group boundary comes after life:persona (25000)')
    assert.ok(sections.some((s) => s.name === PERSONA_SECTION_NAME), 'persona section still registered')
    assert.equal(section.interpolate, false, 'literal text, no {{variable}} interpolation')
    assert.equal(typeof section.text, 'function', 'text is evaluated per assembly')

    // 群聊 → 出字
    const groupText = section.text({ session: { id: 'sess-group' } })
    assert.equal(groupText, GROUP_SPEECH_BOUNDARY_TEXT)
    assert.ok(groupText.includes('<群聊发言边界>') && groupText.includes('</群聊发言边界>'))
    assert.ok(groupText.includes('共享记忆照常召回'), 'says shared memory still recalls')
    assert.ok(groupText.includes('私聊里的隐私'), 'privacy of private chat')
    assert.ok(groupText.includes('别人的私事'), 'other people’s private matters')
    assert.ok(groupText.includes('主人不想公开的事'), 'owner’s non-public matters')
    assert.ok(groupText.includes('含糊') && groupText.includes('避开') && groupText.includes('私下聊'),
      'soften / avoid / take it private')

    // 私聊 / 桌面 / 未知 / 无 context → 空
    assert.equal(section.text({ session: { id: 'sess-private' } }), '', 'c2c session gets no boundary text')
    assert.equal(section.text({ session: { id: 'sess-desktop' } }), '', 'unknown/desktop session gets no text')
    assert.equal(section.text({}), '', 'no session → empty')
    assert.equal(section.text(), '', 'no context → empty')

    // helper 与 section 同一口径
    assert.equal(groupSpeechBoundaryTextForSession('sess-group'), GROUP_SPEECH_BOUNDARY_TEXT)
    assert.equal(groupSpeechBoundaryTextForSession({ id: 'sess-group' }), GROUP_SPEECH_BOUNDARY_TEXT)
    assert.equal(groupSpeechBoundaryTextForSession('sess-private'), '')
    assert.equal(groupSpeechBoundaryTextForSession(''), '')
    assert.equal(groupSpeechBoundaryTextForSession(null), '')
  } finally {
    await disposeAll(host.effects)
  }
})

test('v2.67.0（不隔离）: 群聊 session 的召回照旧——私聊 session 里的 episode 也会被召回', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-group-no-isolation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seed(dir)
  const prefsPath = writePrefs(dir)
  const prevPrefs = process.env.QQBOT_PREFS
  process.env.QQBOT_PREFS = prefsPath
  t.after(() => {
    if (prevPrefs === undefined) delete process.env.QQBOT_PREFS
    else process.env.QQBOT_PREFS = prevPrefs
  })

  // 当前群聊回合的 cue episode
  {
    const store = new LifeStore(join(dir, 'life.db'), { backup: false })
    try {
      store.appendEpisode({
        id: 'cur-group', subjectId: 'default', sessionId: 'sess-group', role: 'user', kind: 'turn_user',
        content: '部署 复盘 当时 这次 上线 太 赶 了', sourceId: null, createdAt: Date.now(),
      })
    } finally { store.close() }
  }

  const host = fakeHostCtx()
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const preStep = host.listeners.get('agent/pre-step')?.[0]
    assert.equal(typeof preStep, 'function')
    const decision = await preStep({
      agent: { session: { id: 'sess-group' } }, turn: 1,
    }, async () => ({ kind: 'enter', messages: [] }))
    const text = messageTexts(decision)
    assert.ok(text.includes('<life-recall>'), `group session should still recall; got: ${text.slice(0, 300)}`)
    assert.ok(text.includes('上线 太 赶'), 'private-session episode content is recalled in the group (no isolation)')
  } finally {
    await disposeAll(host.effects)
  }
})
