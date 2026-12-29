/**
 * v2.57.0 注入治理 2.0：工作模式检测、每会话字数预算、trace governance 归一化、
 * eval-harness 有/无注入 A/B。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createRecallTraceStore, normalizeTraceGovernance } from './recall-trace.mjs'
import {
  resolveRecallWorkModeEnabled, detectWorkTurn, resolveRecallSessionBudgetChars,
  sessionInjectedChars, resolveRecallPullToolEnabled,
} from './recall-governance.mjs'
import { runEval } from './eval-harness.mjs'

test('v2.57 detectWorkTurn: 最近 tool 消息 / 编码长句 → work；闲聊 → chat', () => {
  assert.deepEqual(detectWorkTurn({ messages: [], cue: '今天天气真好' }), {
    work: false, reason: 'none', signals: { toolMessages: 0, codeCue: false },
  })
  const toolMsgs = [
    { role: 'assistant', content: [{ type: 'text', text: '...' }] },
    { role: 'tool', content: [] },
  ]
  const byTool = detectWorkTurn({ messages: toolMsgs, cue: '继续' })
  assert.equal(byTool.work, true)
  assert.equal(byTool.reason, 'recent_tool')
  assert.equal(byTool.signals.toolMessages, 1)
  // assistant 带 tool-call 内容块也算
  const byCall = detectWorkTurn({
    messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'x', arguments: {} }] }],
    cue: '嗯',
  })
  assert.equal(byCall.work, true)
  // 编码类长句（≥60 字）→ cue_code
  const byCue = detectWorkTurn({ messages: [], cue: '请帮我看看 life-core/capture.js 里 npm test 为什么失败了，还有 systemctl 重启的日志怎么查' })
  assert.equal(byCue.work, true)
  assert.equal(byCue.reason, 'cue_code')
  // 短句里带 git 不算（短于 60 字）
  assert.equal(detectWorkTurn({ messages: [], cue: 'git push 了吗' }).work, false)
  // 旧的 tool 消息超出窗口（最近 12 条）不算
  const stale = Array.from({ length: 20 }, (_, i) => ({ role: i === 0 ? 'tool' : 'user', content: [] }))
  assert.equal(detectWorkTurn({ messages: stale, cue: '嗯' }).work, false)
})

test('v2.57 设置解析：工作模式默认开、预算默认 4000、拉工具默认关；env 优先', () => {
  assert.equal(resolveRecallWorkModeEnabled({ settings: null, env: {} }), true)
  assert.equal(resolveRecallWorkModeEnabled({ settings: { recallWorkMode: false }, env: {} }), false)
  assert.equal(resolveRecallWorkModeEnabled({ settings: { recallWorkMode: { enabled: false } }, env: {} }), false)
  assert.equal(resolveRecallWorkModeEnabled({ settings: { recallWorkMode: false }, env: { LIFE_RECALL_WORK_MODE: '1' } }), true)
  assert.equal(resolveRecallSessionBudgetChars({ settings: null, env: {} }), 4000)
  assert.equal(resolveRecallSessionBudgetChars({ settings: { recallSessionBudgetChars: 0 }, env: {} }), 0)
  assert.equal(resolveRecallSessionBudgetChars({ settings: { recallSessionBudgetChars: 900 }, env: {} }), 900)
  assert.equal(resolveRecallSessionBudgetChars({ settings: null, env: { LIFE_RECALL_SESSION_BUDGET_CHARS: '1200' } }), 1200)
  assert.equal(resolveRecallSessionBudgetChars({ settings: null, env: { LIFE_RECALL_SESSION_BUDGET_CHARS: 'bogus' } }), 4000)
  assert.equal(resolveRecallPullToolEnabled({ settings: null, env: {} }), false)
  assert.equal(resolveRecallPullToolEnabled({ settings: { recallPullTool: true }, env: {} }), true)
  assert.equal(resolveRecallPullToolEnabled({ settings: { recallPullTool: true }, env: { LIFE_RECALL_PULL_TOOL: '0' } }), false)
})

test('v2.57 normalizeTraceGovernance: 白名单 + 计数 + 不记正文', () => {
  const g = normalizeTraceGovernance({
    mode: 'work', reason: 'recent_tool', work: true, workModeEnabled: true,
    signals: { toolMessages: 2, codeCue: false },
    cap: { items: 1, chars: 300, tokens: 200 },
    sessionChars: { used: 100, budget: 4000, windowHours: 2, skipped: false },
    injectionForm: 'recall', content: 'SECRET',
  })
  assert.equal(g.mode, 'work')
  assert.equal(g.reason, 'recent_tool')
  assert.equal(g.work, true)
  assert.equal(g.signals.toolMessages, 2)
  assert.equal(g.cap.items, 1)
  assert.equal(g.cap.chars, 300)
  assert.equal(g.sessionChars.used, 100)
  assert.equal(g.injectionForm, 'recall')
  assert.ok(!JSON.stringify(g).includes('SECRET'))
  assert.equal(normalizeTraceGovernance(null), null)
  assert.equal(normalizeTraceGovernance('x'), null)
  assert.equal(normalizeTraceGovernance({ mode: 'chat' }).mode, 'chat')
})

test('v2.57 sessionInjectedChars: 窗口内按 trace.budget.usedChars 求和', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-gov-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const traces = createRecallTraceStore(store, { now: () => 10_000, enforcePolicy: false })
    traces.save({
      id: 'recall:s1:1', subjectId: 'default', sessionId: 's1', turnId: '1', createdAt: 9_000,
      injected: [{ id: 'e1', chars: 100 }, { id: 'e2', chars: 50 }], budget: { maxItems: 3 },
    })
    traces.save({
      id: 'recall:s1:2', subjectId: 'default', sessionId: 's1', turnId: '2', createdAt: 9_500,
      injected: [{ id: 'e3', chars: 30 }], budget: { maxItems: 3 },
    })
    traces.save({
      id: 'recall:s2:1', subjectId: 'default', sessionId: 's2', turnId: '1', createdAt: 9_500,
      injected: [{ id: 'e4', chars: 70 }], budget: { maxItems: 3 },
    })
    assert.equal(sessionInjectedChars(store.db, { subjectId: 'default', sessionId: 's1', sinceMs: 0 }), 180)
    assert.equal(sessionInjectedChars(store.db, { subjectId: 'default', sessionId: 's1', sinceMs: 9_300 }), 30)
    assert.equal(sessionInjectedChars(store.db, { subjectId: 'default', sessionId: 'nope', sinceMs: 0 }), 0)
    assert.equal(sessionInjectedChars(null, { sinceMs: 0 }), 0)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.57 eval-harness: 有注入 vs 无注入 A/B 输出', async () => {
  const report = await runEval()
  assert.equal(report.ab.withInjection.pass, report.summary.measuredPass)
  assert.equal(report.ab.withInjection.total, 4)
  assert.ok(report.ab.withInjection.injectedChars > 0)
  assert.equal(report.ab.withoutInjection.pass, 0)
  assert.equal(report.ab.withoutInjection.total, 4)
  assert.equal(report.ab.workModeCap.total, 4)
  assert.equal(report.ab.workModeCap.pass, report.summary.workModePass)
  assert.ok(report.ab.workModeCap.pass <= report.summary.measuredPass, '压到 1 条不应更好')
})
