/**
 * v2.67.0: 召回质量复盘只读脚本（tools/recall-quality-recheck.mjs）。
 * - parseArgs 默认值/选项/报错；
 * - buildRecheckReport：弱相关 = lex=0 且 sem<0.82；平均 sem/lex；空注入率；
 *   top-5 被 cooldown / 质量门压掉的 trace 占比；selected 内容摘要；
 * - 空库（无 recall_traces 表）不崩；
 * - renderRecheckText 输出可读文本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { ensureRecallTraceSchema } from './recall-trace.mjs'
import {
  RECHECK_DEFAULTS, parseArgs, buildRecheckReport, renderRecheckText, formatClock,
} from './tools/recall-quality-recheck.mjs'

function setupDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-recheck-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  try {
    store.addSubject('default', 'test')
    ensureRecallTraceSchema(store)
    store.appendEpisode({
      id: 'ep-weak', subjectId: 'default', sessionId: 'sess-a', role: 'user', kind: 'turn_user',
      content: '对了 你去清理一下记忆插件里面那些测试数据', sourceId: null, createdAt: Date.now() - 1000,
    })
    const insert = store.db.prepare(`INSERT INTO recall_traces
      (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json,
       reason, created_at, subject_id, epoch, trace_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const traceA = {
      reason: 'ok',
      cue: { summary: '记忆注入的选项在主题下看不清' },
      checked: [
        { id: 'cand-top', score: 0.9, semanticScore: 0.8, lexicalScore: 0.2 },
        { id: 'ep-weak', score: 0.52, semanticScore: 0.77, lexicalScore: 0 },
      ],
      suppressed: [{ id: 'cand-top', reason: 'cooldown' }],
      ignored: [],
      selected: [{ id: 'ep-weak' }],
      injected: [{ id: 'ep-weak' }],
      governance: { mode: 'work', memoryMode: 'all' },
    }
    insert.run('recall:a:1', 'sess-a', '1', JSON.stringify(['memory cue']),
      JSON.stringify(['cand-top', 'ep-weak']), JSON.stringify(['ep-weak']), JSON.stringify(['ep-weak']),
      'ok', Date.now() - 1000, 'default', 1, JSON.stringify(traceA))
    const traceB = {
      reason: 'no_candidates',
      cue: { summary: '在吗' },
      checked: [
        { id: 'cand-x', score: 0.4, semanticScore: 0.5, lexicalScore: 0 },
      ],
      suppressed: [{ id: 'cand-x', reason: 'uncertain_tier' }],
      ignored: [],
      selected: [], injected: [],
      governance: { mode: 'chat', memoryMode: 'all' },
    }
    insert.run('recall:b:2', 'sess-b', '2', JSON.stringify(['在吗']),
      JSON.stringify(['cand-x']), '[]', '[]',
      'no_candidates', Date.now() - 500, 'default', 1, JSON.stringify(traceB))
  } finally { store.close() }
  return { dir, dbPath }
}

test('v2.67.0: parseArgs 默认值 / 选项 / 报错', () => {
  const defaults = parseArgs([])
  assert.equal(defaults.days, RECHECK_DEFAULTS.days)
  assert.equal(defaults.limit, RECHECK_DEFAULTS.limit)
  assert.equal(defaults.db, null)
  assert.equal(defaults.json, false)
  assert.deepEqual(defaults.errors, [])
  const custom = parseArgs(['--days', '0', '--limit', '5', '--db', '/tmp/x.db', '--json'])
  assert.equal(custom.days, 0)
  assert.equal(custom.limit, 5)
  assert.equal(custom.db, '/tmp/x.db')
  assert.equal(custom.json, true)
  assert.equal(parseArgs(['--days']).errors.length, 1)
  assert.equal(parseArgs(['--days', 'abc']).errors.length, 1)
  assert.equal(parseArgs(['--days', '-1']).errors.length, 1, 'negative days rejected')
  assert.equal(parseArgs(['--limit', '0']).errors.length, 1, 'limit 0 rejected')
  assert.equal(parseArgs(['--bogus']).errors.length, 1)
})

test('v2.67.0: buildRecheckReport 弱相关 / 平均分 / 空注入 / cooldown 压 top；render 出文本', (t) => {
  const { dbPath } = setupDb(t)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => { try { db.close() } catch {} })
  const report = buildRecheckReport(db, { days: 0, limit: 10, now: Date.now() })
  assert.equal(report.ok, true)
  assert.equal(report.traces.length, 2)
  const s = report.summary
  assert.equal(s.traces, 2)
  assert.equal(s.tracesParsed, 2)
  assert.equal(s.injectedItems, 1)
  assert.equal(s.injectedTraces, 1)
  assert.equal(s.weakInjected, 1)
  assert.equal(s.weakRate, 1)
  assert.equal(s.emptyRate, 0.5)
  assert.equal(s.avgSemantic, 0.77)
  assert.equal(s.avgLexical, 0)
  assert.equal(s.cooldownTopTraces, 1)
  assert.equal(s.cooldownTopCount, 1)
  assert.equal(s.qualityTopTraces, 1)
  assert.equal(s.qualityTopCount, 1)
  const weakTrace = report.traces.find((x) => x.turn === '1')
  assert.ok(weakTrace)
  assert.equal(weakTrace.mode, 'work')
  assert.equal(weakTrace.memoryMode, 'all')
  assert.equal(weakTrace.injectedCount, 1)
  assert.equal(weakTrace.weakCount, 1)
  assert.equal(weakTrace.injected[0].weak, true)
  assert.equal(weakTrace.injected[0].semantic, 0.77)
  assert.equal(weakTrace.injected[0].lexical, 0)
  assert.ok(weakTrace.injected[0].content.includes('清理一下记忆插件'))
  assert.equal(weakTrace.cue, '记忆注入的选项在主题下看不清')
  assert.equal(weakTrace.topDropped.cooldown, 1)
  const emptyTrace = report.traces.find((x) => x.turn === '2')
  assert.equal(emptyTrace.injectedCount, 0)
  assert.equal(emptyTrace.cue, '在吗')
  assert.equal(emptyTrace.topDropped.quality, 1)

  const text = renderRecheckText(report)
  assert.ok(text.includes('召回质量复盘'))
  assert.ok(text.includes('记忆注入的选项在主题下看不清'))
  assert.ok(text.includes('ep-weak') === false, 'does not echo internal ids')
  assert.ok(text.includes('weak'), 'marks weak injection')
  assert.ok(text.includes('弱相关注入'))
  assert.ok(text.includes('100.0%'), 'weak rate 1/1 → 100%')
  assert.ok(text.includes('50.0%'), 'empty rate 1/2 → 50%')
  assert.ok(text.includes('top5 被 cooldown 压'))
})

test('v2.67.0: 空库（无 recall_traces 表）不崩，render 说清楚', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const report = buildRecheckReport(db, { days: 7, limit: 10 })
    assert.equal(report.ok, true)
    assert.equal(report.note, 'no_recall_traces')
    assert.deepEqual(report.traces, [])
    assert.equal(report.summary.traces, 0)
    const text = renderRecheckText(report)
    assert.ok(text.includes('没有 recall_traces'))
  } finally { try { db.close() } catch {} }
})

test('v2.67.0（审计-267 一般项 1/2）: injected:[] 不回退 selected；weakUnknown 不稀释弱相关率', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recheck-audit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  try {
    ensureRecallTraceSchema(store)
    const insert = store.db.prepare(`INSERT INTO recall_traces
      (id, session_id, turn_id, cue_json, reason, created_at, trace_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const now = Date.now()
    // C：selected 非空但 injected 明确为 []（被 forbidden_claim 全拦）→ 注入 0 条
    insert.run('recall:c:1', 'sess-c', '1', '["cue c"]', 'forbidden_claim', now - 3000, JSON.stringify({
      reason: 'forbidden_claim', cue: { summary: 'cue c' },
      checked: [{ id: 'ep-a', score: 0.6, semanticScore: 0.9, lexicalScore: 0.1 }],
      suppressed: [], ignored: [], selected: [{ id: 'ep-a' }], injected: [],
      governance: { mode: 'chat', memoryMode: 'all' },
    }))
    // D：注入 1 条但缺 sem/lex 的候选（checked 里没有该 id）→ weakUnknown=1
    insert.run('recall:d:1', 'sess-d', '1', '["cue d"]', 'ok', now - 2000, JSON.stringify({
      reason: 'ok', cue: { summary: 'cue d' },
      checked: [], suppressed: [], ignored: [],
      selected: [{ id: 'ep-b' }], injected: [{ id: 'ep-b' }],
      governance: { mode: 'chat', memoryMode: 'all' },
    }))
    // E：注入 1 条弱相关（sem 0.70 / lex 0）→ weakInjected=1
    insert.run('recall:e:1', 'sess-e', '1', '["cue e"]', 'ok', now - 1000, JSON.stringify({
      reason: 'ok', cue: { summary: 'cue e' },
      checked: [{ id: 'ep-weak2', score: 0.52, semanticScore: 0.7, lexicalScore: 0 }],
      suppressed: [], ignored: [],
      selected: [{ id: 'ep-weak2' }], injected: [{ id: 'ep-weak2' }],
      governance: { mode: 'chat', memoryMode: 'all' },
    }))
  } finally { store.close() }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => { try { db.close() } catch {} })
  const report = buildRecheckReport(db, { days: 0, limit: 10, now: Date.now() })
  const s = report.summary
  assert.equal(s.tracesParsed, 3)
  assert.equal(s.injectedItems, 2, 'trace C injected=[] counts as no injection')
  assert.equal(s.injectedTraces, 2, 'trace C is an empty-injection trace')
  assert.equal(s.emptyRate, Number((1 / 3).toFixed(4)))
  const traceC = report.traces.find((x) => x.turn === '1' && x.sessionId === 'sess-c')
  assert.equal(traceC.injectedCount, 0, 'must not fall back to selected when injected is []')
  assert.equal(s.weakUnknown, 1)
  assert.equal(s.weakInjected, 1)
  assert.equal(s.weakRate, 1, 'denominator excludes weakUnknown: 1/1 = 1')
})

test('v2.67.0: formatClock 本地时间格式 / 非法输入为空串', () => {
  const ts = new Date(2026, 11, 30, 0, 5).getTime()
  assert.equal(formatClock(ts), '12-30 00:05')
  assert.equal(formatClock(null), '')
  assert.equal(formatClock('abc'), '')
})
