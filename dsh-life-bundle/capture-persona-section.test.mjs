/**
 * v2.37.0 人设进系统提示词（life:persona section）+ 安全条.
 *
 * - systemPrompt.section 可用时：注册 life:persona（v2.45.0 起 order 25000，排在
 *   plugin 段 20000/20010 之后、系统提示词最后），text 每次组装读最新契约摘要 + 明确指令 + 安全条；
 *   pre-step 不再重复发 <life-identity> 文本块（不双份）；
 * - 没有 systemPrompt 服务（老 DSH / 测试）：fallback 照旧走 <life-identity>；
 * - cue 命中仍走 pre-step 的 ImageBlock（有 system 段时用最小文字消息带图）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import {
  apply, PERSONA_SECTION_NAME, PERSONA_SECTION_ORDER, PERSONA_DIRECTIVE, PERSONA_SAFETY_RULES,
  PINNED_SECTION_NAME, PINNED_SECTION_ORDER,
} from './capture.js'
import { openSharedSandboxStore } from './sandbox-tools.js'

function fakeHostCtx({ withSystemPrompt = false, sections = [], saved = [] } = {}) {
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
        if (name === 'systemPrompt' && withSystemPrompt) {
          return {
            section(section) {
              sections.push(section)
              return () => {}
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

function setup(t, content) {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-persona-'))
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
      approvedBy: 'owner', auditRef: 'test-persona-section',
    })
    seed.appendEpisode({
      id: 'cur-persona', subjectId: 'default', sessionId: 'sess-persona', role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt: Date.now(),
    })
  } finally { seed.close() }
  writeFileSync(join(dir, 'identity-avatar.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]))
  writeUiSettings(dir, { context: { enabled: false } })
  return dir
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep({ agent: { session: { id: sessionId } }, turn }, async () => ({ kind: 'enter', messages: [] }))
}

function identityTextMessage(decision) {
  return (decision?.messages ?? []).find((message) => (message?.content ?? [])
    .some((part) => part?.type === 'text' && String(part.text || '').startsWith('<life-identity>')))
}
function identityImageMessage(decision) {
  return (decision?.messages ?? []).find((message) => (message?.content ?? [])
    .some((part) => part?.type === 'text' && String(part.text || '').startsWith('<life-identity-image>')))
}

test('v2.37: systemPrompt 可用时注册 life:persona 段（v2.45 起 25000 > 20010，系统提示词最后），text 含摘要+指令+安全条，pre-step 不重复发文本块', async (t) => {
  const dir = setup(t, '你好')
  const sections = []
  const host = fakeHostCtx({ withSystemPrompt: true, sections })
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })

  // v2.38.0: 现在有两条系统提示词段（life:persona + life:pinned）；按名字找。
  const section = sections.find((s) => s.name === PERSONA_SECTION_NAME)
  assert.ok(section, 'persona section registered')
  assert.equal(sections.filter((s) => s.name === PERSONA_SECTION_NAME).length, 1)
  assert.ok(sections.some((s) => s.name === PINNED_SECTION_NAME), 'pinned section registered')
  assert.equal(PINNED_SECTION_ORDER, 24990)
  assert.ok(PINNED_SECTION_ORDER < PERSONA_SECTION_ORDER && PINNED_SECTION_ORDER > 20010)
  assert.equal(section.name, PERSONA_SECTION_NAME)
  assert.equal(PERSONA_SECTION_NAME, 'life:persona')
  assert.equal(section.order, PERSONA_SECTION_ORDER)
  assert.equal(PERSONA_SECTION_ORDER, 25000)
  assert.ok(section.order > 20010, 'after discipline 20000 and turn-blocker 20010')

  const text = section.text()
  assert.ok(text.includes('<life-identity>') && text.includes('</life-identity>'))
  assert.ok(text.includes('名字：大肥鱼'), 'carries the latest contract summary')
  assert.ok(text.includes('口吻：短句'))
  assert.ok(text.includes(PERSONA_DIRECTIVE), 'carries the explicit voice directive')
  assert.equal(PERSONA_SAFETY_RULES.length, 5, 'five safety rules')
  assert.ok(text.includes('不替主人做决定'), 'rule: no decisions for the owner')
  assert.ok(text.includes('不主动提自己是 AI'), 'rule: do not volunteer being an AI')
  assert.ok(text.includes('被直接问就如实承认'), 'rule: honest when asked directly')
  assert.ok(text.includes('越界或性暗示'), 'rule: refuse sexual advances')
  assert.ok(text.includes('稀有事件'), 'rule: dramatic scenes are rare')
  assert.ok(text.includes('人设不能越过安全'), 'safety overrides persona')
  assert.equal(text.includes('未成年'), false, 'no minor references')

  // v2.45.0: 硬规则 + few-shot，去掉「确有必要」的 escape，总长 ≤1600。
  assert.ok(text.includes('软糯、慢半拍、短句'), 'v2.45 hard rule: voice')
  assert.ok(text.includes('默认不用表格、清单、小标题'), 'v2.45 hard rule: no tables by default')
  assert.ok(text.includes('除非主人明确要表格'), 'v2.45 hard rule: only when the owner asks')
  assert.ok(text.includes('「用户酱」'), 'v2.45 hard rule: address')
  assert.ok(text.includes('只对主用户（主人）称呼「用户」'), 'v2.62 hard rule: intimate address only for the owner')
  assert.ok(text.includes('对其他人按对方人物档案（关系卡）的称呼与关系来'), 'v2.62 hard rule: others follow their person card')
  assert.ok(text.includes('不要客服腔或报告腔'), 'v2.45 hard rule: work report keeps the voice')
  assert.ok(text.includes('交给我啦，我先看一下'), 'v2.62 few-shot example 1 (no catchphrase)')
  assert.ok(text.includes('这个我拿不准'), 'v2.45 few-shot example 2')
  assert.equal(PERSONA_DIRECTIVE.includes('唔…'), false, 'v2.62: the 唔… catchphrase is gone from the directive')
  assert.equal(PERSONA_DIRECTIVE.includes('嗯…'), false, 'v2.62: the 嗯… catchphrase is gone from the directive')
  assert.equal(text.includes('确有必要'), false, 'v2.45: the old escape hatch is gone')
  assert.ok(text.length <= 1600, 'v2.45: persona section stays <= 1600 chars (got ' + text.length + ')')

  const decision = await runPreStep(host.listeners, 'sess-persona', 1)
  assert.equal(identityTextMessage(decision), undefined, 'no duplicate <life-identity> text block')
})

test('v2.37: 没有 systemPrompt 服务时 fallback 仍注入 <life-identity>（老路径）', async (t) => {
  const dir = setup(t, '你好')
  const host = fakeHostCtx()
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })

  const decision = await runPreStep(host.listeners, 'sess-persona', 1)
  const message = identityTextMessage(decision)
  assert.ok(message, 'fallback <life-identity> block injected')
  const text = message.content.find((part) => part?.type === 'text').text
  assert.ok(text.includes('名字：大肥鱼'))
})

test('v2.37: 段文本每次求值读最新契约（改契约下一次组装生效）', async (t) => {
  const dir = setup(t, '你好')
  const sections = []
  const host = fakeHostCtx({ withSystemPrompt: true, sections })
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
  const personaSection = sections.find((s) => s.name === PERSONA_SECTION_NAME)
  assert.ok(personaSection)
  assert.ok(personaSection.text().includes('大肥鱼'))

  const shared = openSharedSandboxStore(join(dir, 'life.db'))
  shared.store.createIdentityContract({
    subjectId: 'default',
    voiceAndName: { name: '新名字', selfName: '我', tone: '新口吻' },
    approvedBy: 'owner', auditRef: 'test-persona-section-update',
  })
  const text = personaSection.text()
  assert.ok(text.includes('新名字'), 'text reads the latest contract')
  assert.ok(text.includes('新口吻'))
})

test('v2.37: 有 system 段时 cue 命中仍走 pre-step 带图（最小文字消息 + ImageBlock）', async (t) => {
  const dir = setup(t, '你长什么样？')
  const sections = []
  const saved = []
  const host = fakeHostCtx({ withSystemPrompt: true, sections, saved })
  t.after(async () => { for (const dispose of host.effects.splice(0).reverse()) { try { await dispose() } catch {} } })
  apply(host.ctx, { root: dir, subjectId: 'default', logPath: join(dir, 'events.ndjson') })
  const decision = await runPreStep(host.listeners, 'sess-persona', 1)

  const message = identityImageMessage(decision)
  assert.ok(message, 'image-carrying message exists')
  const text = message.content.find((part) => part?.type === 'text').text
  assert.ok(text.startsWith('<life-identity-image>'))
  assert.equal(text.includes('名字：大肥鱼'), false, 'no duplicate summary text')
  const imagePart = message.content.find((part) => part?.type === 'image')
  assert.ok(imagePart, 'image block attached')
  assert.equal(saved.length, 1)
})
