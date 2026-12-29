/**
 * v2.26.0 按需视觉注入（bundle side）：pre-step 只在用户这轮问到长相/形象时，
 * 才把形象图作为 ImageBlock（{ type:'image', attachment }）附进 <life-identity>
 * 那条 extra 消息；普通轮不带图。Temp database + fake attachments store only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { apply } from './capture.js'

function fakeHostCtx(saved) {
  const listeners = new Map()
  const effects = []
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) { this.exclusions.push(fn); return () => {} },
  }
  return {
    ctx: {
      commands: { register() { return () => {} } },
      llm: { stream: async function* () {} },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1) }
      },
      effect(fn) { const disposer = fn(); if (typeof disposer === 'function') effects.push(disposer) },
      provide() {},
      get(name) {
        if (name === 'sessionLogDeepSeek') return sessionLog
        if (name === 'sessionTelemetry') return { sharing: 'full' }
        if (name === 'attachments') {
          return {
            async saveImages(inputs) {
              saved.push(...inputs)
              return inputs.map((input, index) => ({
                attachmentId: 'att-' + index, mediaType: input.mediaType,
                bytes: input.data.length, width: 1, height: 1, name: input.name,
              }))
            },
          }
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

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep({ agent: { session: { id: sessionId } }, turn }, async () => ({ kind: 'enter', messages: [] }))
}

function setup(t, content) {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-idimg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const seed = new LifeStore(dbPath, { backup: false })
  try {
    seed.addSubject('default', 'test')
    seed.ensureLifecycle('default')
    seed.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
    seed.ensureIdentityContract('default')
    seed.createIdentityContract({
      subjectId: 'default',
      voiceAndName: { name: '大肥鱼', selfName: '我', tone: '短句', appearance: '蓝发、大鲸尾', avatar: 'identity-avatar.jpg' },
      approvedBy: 'owner', auditRef: 'test-identity-image',
    })
    seed.appendEpisode({
      id: 'cur-img', subjectId: 'default', sessionId: 'sess-img', role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt: Date.now(),
    })
  } finally { seed.close() }
  writeFileSync(join(dir, 'identity-avatar.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]))
  writeUiSettings(dir, { context: { enabled: false } })
  return dir
}

async function runCapture(t, dir, content) {
  const saved = []
  const host = fakeHostCtx(saved)
  try {
    apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
    const decision = await runPreStep(host.listeners, 'sess-img', 1)
    return { decision, saved }
  } finally {
    await disposeAll(host.effects)
  }
}

function identityMessage(decision) {
  return (decision?.messages ?? []).find((message) => (message?.content ?? [])
    .some((part) => part?.type === 'text' && String(part.text || '').startsWith('<life-identity>')))
}

test('v2.26: 问到长相 → <life-identity> 那条消息带上 image 块（attachment store 收到图）', async (t) => {
  const dir = setup(t, '你长什么样？')
  const { decision, saved } = await runCapture(t, dir)
  const message = identityMessage(decision)
  assert.ok(message, 'identity message exists')
  const imagePart = message.content.find((part) => part?.type === 'image')
  assert.ok(imagePart, 'image block attached to the identity message')
  assert.equal(imagePart.attachment.attachmentId, 'att-0')
  assert.equal(imagePart.attachment.mediaType, 'image/jpeg')
  assert.ok(imagePart.attachment.bytes > 0)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/jpeg')
  assert.equal(saved[0].name, 'identity-avatar.jpg')
})

test('v2.26: 普通轮不带图（每轮不注入）', async (t) => {
  const dir = setup(t, '今天天气不错')
  const { decision, saved } = await runCapture(t, dir)
  const message = identityMessage(decision)
  assert.ok(message, 'identity message still injected as text')
  assert.equal(message.content.some((part) => part?.type === 'image'), false, 'no image on an ordinary turn')
  assert.equal(saved.length, 0)
})
