/**
 * v2.38.0 置顶块（life:pinned section）：owner 钉住的条目 + owner 人物卡
 * 合成一个稳定系统提示词段；没有内容 → text() 返回 ''（不出块）；没有
 * systemPrompt 服务时静默跳过（不报错、不影响 pre-step fallback）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import {
  apply, PERSONA_SECTION_NAME, PINNED_SECTION_NAME, PINNED_SECTION_ORDER,
} from './capture.js'

function fakeHostCtx({ withSystemPrompt = false, sections = [] } = {}) {
  const listeners = new Map()
  const effects = []
  return {
    ctx: {
      commands: { register() { return () => {} } },
      llm: { stream: async function* () {} },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener); listeners.set(event, list)
        return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1) }
      },
      effect(fn) { const disposer = fn(); if (typeof disposer === 'function') effects.push(disposer) },
      provide() {},
      get(name) {
        if (name === 'sessionLogDeepSeek') return { registerExclusion() { return () => {} } }
        if (name === 'sessionTelemetry') return { sharing: 'full' }
        if (name === 'attachments') return undefined
        if (name === 'systemPrompt' && withSystemPrompt) {
          return { section(section) { sections.push(section); return () => {} } }
        }
        return undefined
      },
      agents: { get: () => undefined },
      sessionPersistence: {},
      logger: { warn() {} },
    },
    listeners, effects,
  }
}

function setup(t, { pinned = false, owner = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-pinned-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seed = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    seed.addSubject('default', 'test')
    seed.ensureLifecycle('default')
    seed.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
    seed.ensureIdentityContract('default')
    seed.createIdentityContract({
      subjectId: 'default',
      voiceAndName: { name: '大肥鱼', selfName: '我', tone: '短句' },
      approvedBy: 'owner', auditRef: 'test-pinned-section',
    })
    seed.appendEpisode({
      id: 'cur-pinned', subjectId: 'default', sessionId: 'sess-pinned', role: 'user', kind: 'turn_user',
      content: '你好', sourceId: null, createdAt: Date.now(),
    })
    if (pinned) {
      seed.appendEpisode({ id: 'ep-pin-1', subjectId: 'default', role: 'user', content: '旧经历', createdAt: 900 })
      seed.insertMemoryEntry({
        id: 'pin-entry-1', subject_id: 'default', kind: 'fact', content: '主人不吃香菜。', status: 'active',
        derivation: 'direct', injectable: 1, tier: 'core', confidence: 0.9, importance: 0.9, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-pin-1' }, { type: 'candidate', id: 'c1' }]),
        source_envelope_id: null, created_at: 1000, updated_at: 1000,
      })
    }
    if (owner) {
      seed.upsertPerson({ subjectId: 'default', externalId: '10001', displayName: '阿鱼', alias: '主人', isOwner: true })
    }
  } finally { seed.close() }
  writeUiSettings(dir, { context: { enabled: false } })
  return dir
}

test('v2.38: life:pinned 段注册（v2.45 order 24990，紧跟 persona 25000 之前）；内容 = 钉住条目 + owner 人物卡', async (t) => {
  const dir = setup(t, { pinned: true, owner: true })
  const sections = []
  const host = fakeHostCtx({ withSystemPrompt: true, sections })
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })

  const persona = sections.find((s) => s.name === PERSONA_SECTION_NAME)
  const pinned = sections.find((s) => s.name === PINNED_SECTION_NAME)
  assert.ok(persona && pinned, 'both sections registered')
  assert.equal(pinned.order, PINNED_SECTION_ORDER)
  assert.ok(pinned.order < persona.order, 'v2.45: pinned sits just before the persona section at the end')
  assert.ok(pinned.order > 20010, 'v2.45: after discipline 20000 / turn-blocker 20010')

  const text = pinned.text()
  assert.ok(text.startsWith('<life-pinned>') && text.endsWith('</life-pinned>'))
  assert.ok(text.includes('主人不吃香菜'))
  assert.ok(text.includes('阿鱼'))
  assert.ok(text.includes('称呼：主人'))
})

test('v2.38: 没有钉住条目也没有 owner → pinned.text() 为空（不出块）', async (t) => {
  const dir = setup(t, { pinned: false, owner: false })
  const sections = []
  const host = fakeHostCtx({ withSystemPrompt: true, sections })
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
  const pinned = sections.find((s) => s.name === PINNED_SECTION_NAME)
  assert.ok(pinned)
  assert.equal(pinned.text(), '')
})

test('v2.38: 没有 systemPrompt 服务时静默跳过 pinned 段（不影响 apply / pre-step fallback）', async (t) => {
  const dir = setup(t, { pinned: true, owner: true })
  const host = fakeHostCtx({ withSystemPrompt: false })
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
  const preStep = host.listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function')
  const decision = await preStep({ agent: { session: { id: 'sess-pinned' } }, turn: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const identity = (decision?.messages ?? []).find((message) => (message?.content ?? [])
    .some((part) => part?.type === 'text' && String(part.text || '').startsWith('<life-identity>')))
  assert.ok(identity, 'fallback <life-identity> block still injected when no systemPrompt service')
})
