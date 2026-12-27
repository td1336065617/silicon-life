/**
 * FR-28 首日披露 provider-v4: two layers in ONE message.
 *  - main layer (default visible): plain first person, NO engineering words
 *    (not_controlled / legacy / bootstrap / provider / 模型路由 / no_record /
 *    unknown) and NO banned vocabulary.
 *  - detail layer (<details><summary>数据与隐私说明</summary>) carries what is
 *    collected, who receives it (DeepSeek / qianwen / cloud), frequency cap,
 *    local-only semantic index, deletion propagation, retention period and
 *    the one-click off entry.
 *  - v4 is a new audit key; the old v3 row is kept (never deleted) so it stays
 *    readable, and a subject with only v3 receives v4 once.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { apply } from './capture.js'
import {
  FIRST_DAY_DISCLOSURE,
  FIRST_DAY_DISCLOSURE_MAIN,
  FIRST_DAY_DISCLOSURE_DETAIL,
  FIRST_DAY_DISCLOSURE_VERSION,
  FIRST_DAY_DISCLOSURE_AUDIT_KEY,
} from './capture.js'

const BANNED_ZH = ['夜间整理', '睡眠', '做梦', '潜意识', '脑区', '向量库', '嵌入覆盖率']

test('provider-v4 version + audit key; main layer has zero engineering words', () => {
  assert.equal(FIRST_DAY_DISCLOSURE_VERSION, 'provider-v4')
  assert.equal(FIRST_DAY_DISCLOSURE_AUDIT_KEY, 'first_day_disclosure:provider-v4')
  for (const word of ['not_controlled', 'legacy', 'bootstrap', 'provider', '模型路由', 'no_record', 'unknown']) {
    assert.equal(FIRST_DAY_DISCLOSURE_MAIN.includes(word), false, `main layer must not contain ${word}`)
  }
  for (const word of BANNED_ZH) assert.equal(FIRST_DAY_DISCLOSURE_MAIN.includes(word), false)
  assert.equal(FIRST_DAY_DISCLOSURE_MAIN.includes('<details>'), false)
  assert.match(FIRST_DAY_DISCLOSURE_MAIN, /没有虚构的过去|记忆从今天开始/)
  assert.match(FIRST_DAY_DISCLOSURE_MAIN, /安静整理|语义索引/)
})

test('detail layer is a collapsible block carrying the privacy facts', () => {
  assert.ok(FIRST_DAY_DISCLOSURE.includes('<details>'))
  assert.ok(FIRST_DAY_DISCLOSURE.includes('<summary>数据与隐私说明</summary>'))
  assert.ok(FIRST_DAY_DISCLOSURE.includes('</details>'))
  assert.ok(FIRST_DAY_DISCLOSURE.startsWith(FIRST_DAY_DISCLOSURE_MAIN))
  assert.ok(FIRST_DAY_DISCLOSURE.includes(FIRST_DAY_DISCLOSURE_DETAIL))
  for (const required of [
    '收集什么', '发给谁', 'DeepSeek', 'qianwen', '6.3Astra', 'Gemini', '云端模型', 'life.db',
    '每日最多 1 次', '最多 6 次模型调用', '本机语义索引', '不外发',
    '删除传播', '来源删除后', '不复活', '保留 30 天', '一键关闭', '安静整理', '语义检索',
    'not_controlled', 'no_record', 'unknown', 'bootstrap', '不提供零出站',
  ]) assert.ok(FIRST_DAY_DISCLOSURE_DETAIL.includes(required), `detail layer must mention ${required}`)
  for (const word of BANNED_ZH) assert.equal(FIRST_DAY_DISCLOSURE_DETAIL.includes(word), false)
})

test('legacy v3 audit row stays readable and is never deleted', () => {
  const source = readFileSync(new URL('./capture.js', import.meta.url), 'utf8')
  // v4 adds a versioned key; the legacy unversioned row check is still in place.
  assert.ok(source.includes("first_day_disclosure:${FIRST_DAY_DISCLOSURE_VERSION}"))
  assert.ok(source.includes('hasFirstDayDisclosure'))
  assert.equal(/DELETE\\s+FROM\\s+audit_log/i.test(source), false, 'capture never deletes audit rows')
  // The old provider-v3 disclosure version is not the current one; an old row
  // therefore triggers v4 once while remaining in audit_log.
  assert.notEqual(FIRST_DAY_DISCLOSURE_AUDIT_KEY, 'first_day_disclosure:provider-v3')
})

/* -------------------------------------------------------------------------- */
/* Test gap 22 — first-day v4 runtime path: sent once, legacy v3 kept, quiet  */
/* -------------------------------------------------------------------------- */

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const sessionLog = { exclusions: [], registerExclusion() { return () => {} } }
  return {
    ctx: {
      commands: { register() { return () => {} } },
      llm: { stream: async function* () {} },
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {}
      },
      effect(fn) { const disposer = fn(); if (typeof disposer === 'function') effects.push(disposer) },
      provide() {},
      get(name) {
        if (name === 'sessionLogDeepSeek') return sessionLog
        if (name === 'sessionTelemetry') return { sharing: 'full' }
        return undefined
      },
      agents: { get: () => undefined },
      sessionPersistence: {},
      logger: { warn() {} },
    },
    listeners,
    effects,
  }
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep({ agent: { session: { id: sessionId } }, turn }, async () => ({ kind: 'enter', messages: [] }))
}

function firstDayMessages(decision) {
  return (decision?.messages ?? []).filter((message) => (message?.content ?? []).some(
    (block) => typeof block?.text === 'string' && block.text.includes('<life-first-day>'),
  ))
}

test('gap 22 runtime: a new subject receives v4 exactly once; an old provider-v3 row is kept; restart stays quiet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-first-day-v4-runtime-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    // Seed: subject + an old provider-v3 audit row (plus filler beyond the
    // default audit window so the check must not rely on listAudit(100)).
    const store = new LifeStore(dbPath)
    try {
      store.addSubject('default', 'test')
      store.recordAudit('default', 'first_day_disclosure:provider-v3', { at: 1, version: 'provider-v3' })
      for (let i = 0; i < 120; i += 1) store.recordAudit('default', 'filler_event', { i })
    } finally { store.close() }

    let ctxState = fakeHostCtx()
    try {
      apply(ctxState.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(ctxState.listeners, 'sess-A', 1)
      const injected = firstDayMessages(first)
      assert.equal(injected.length, 1, 'the new subject receives the v4 disclosure on its first pre-step')
      assert.ok(injected[0].content[0].text.includes(FIRST_DAY_DISCLOSURE))
      assert.ok(injected[0].content[0].text.includes(FIRST_DAY_DISCLOSURE_DETAIL))
      // Same session later turn and another session: no resend.
      assert.equal(firstDayMessages(await runPreStep(ctxState.listeners, 'sess-A', 2)).length, 0)
      assert.equal(firstDayMessages(await runPreStep(ctxState.listeners, 'sess-B', 1)).length, 0)
    } finally {
      for (const dispose of ctxState.effects.splice(0).reverse()) { try { await dispose() } catch {} }
    }

    // A fresh plugin instance (restart) must also stay quiet.
    ctxState = fakeHostCtx()
    try {
      apply(ctxState.ctx, { root: dir, subjectId: 'default', logPath })
      assert.equal(firstDayMessages(await runPreStep(ctxState.listeners, 'sess-C', 1)).length, 0)
    } finally {
      for (const dispose of ctxState.effects.splice(0).reverse()) { try { await dispose() } catch {} }
    }

    const auditStore = new LifeStore(dbPath)
    let audits
    try { audits = auditStore.exportAudit('default', 100000) } finally { auditStore.close() }
    assert.equal(audits.filter((row) => row.event === 'first_day_disclosure:provider-v3').length, 1, 'the old v3 row is kept')
    const v4Rows = audits.filter((row) => row.event === FIRST_DAY_DISCLOSURE_AUDIT_KEY)
    assert.equal(v4Rows.length, 1, 'exactly one v4 audit row is written')
    assert.equal(v4Rows[0].payload.version, FIRST_DAY_DISCLOSURE_VERSION)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
