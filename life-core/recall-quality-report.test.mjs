/**
 * v2.15.0 召回质量报告：注入率/分布/p50/p95/重复注入 top/correctedStillRecalled/suppressed 原因/
 * 抽检样本截断；CLI 只读跑一遍。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { buildRecallQualityReport, renderRecallQualityMarkdown, RECALL_QUALITY_LIMITS } from './recall-quality-report.mjs'
import { ensureRecallTraceSchema } from './recall-trace.mjs'

// v2.44.0 审计 P2-7：脚本相对本测试文件定位（不依赖 cwd；在仓库根跑也绿）。
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'scripts', 'recall-quality-report.mjs')

function insertTrace(store, { id, createdAt, latencyMs = 100, reason = 'ok', trace = null, injectedIds = [], selectedIds = [] }) {
  store.db.prepare(`INSERT INTO recall_traces
    (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at, subject_id, trace_json)
    VALUES (?, 's', 't', '[]', '[]', ?, ?, ?, 3, ?, ?, 'default', ?)`).run(
    id, JSON.stringify(selectedIds), JSON.stringify(injectedIds), reason, latencyMs, createdAt,
    trace === null ? null : JSON.stringify(trace),
  )
}

function seed() {
  const store = new LifeStore(':memory:', { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  ensureRecallTraceSchema(store)
  const now = Date.now()
  store.appendEpisode({ id: 'e1', subjectId: 'default', sessionId: 's', turnId: 't', kind: 'message', role: 'user', content: '旧记忆：周三开会改到下午三点，别忘了带材料', createdAt: now - 10_000, sourceId: null })
  store.appendEpisode({ id: 'e2', subjectId: 'default', sessionId: 's', turnId: 't', kind: 'message', role: 'user', content: '另一条被叫起来的记忆', createdAt: now - 10_000, sourceId: null })
  return { store, now }
}

test('report: metrics from trace_json + joins + correctedStillRecalled', () => {
  const { store, now } = seed()
  try {
    const trust = (level) => ({ trust_level: level })
    insertTrace(store, {
      id: 'tr1', createdAt: now - 1000, latencyMs: 100, injectedIds: ['e1', 'e2'], selectedIds: ['e1', 'e2'],
      trace: {
        subjectId: 'default', reason: 'ok', cue: { summary: '开会的事' },
        injected: [{ id: 'e1', tier: 'assoc', sourceEnvelope: trust('trusted_user') }, { id: 'e2', tier: 'assoc', sourceEnvelope: trust('derived') }],
        checked: [{ id: 'e1', hybridScore: 0.9 }, { id: 'e2', hybridScore: 0.4 }],
        routes: { fts: true, vector: false, exact: false }, impression: { tier: 'assoc' }, budget: { usedTokens: 10 },
        suppressed: [{ reason: 'duplicate' }], rejections: [],
      },
    })
    insertTrace(store, {
      id: 'tr2', createdAt: now - 500, latencyMs: 300, reason: 'all_rejected', injectedIds: [], selectedIds: [],
      trace: {
        subjectId: 'default', reason: 'all_rejected', cue: { summary: '天气' }, injected: [], checked: [],
        routes: { fts: true, vector: true, exact: false }, impression: { tier: 'uncertain' }, budget: { usedTokens: 0 },
        suppressed: [{ reason: 'untrusted' }], rejections: [{ reason: 'NOT_INJECTED' }],
      },
    })
    insertTrace(store, {
      id: 'tr3', createdAt: now - 200, latencyMs: 200, injectedIds: ['e1'], selectedIds: ['e1'],
      trace: {
        subjectId: 'default', reason: 'ok', cue: { summary: '开会' },
        injected: [{ id: 'e1', tier: 'assoc', sourceEnvelope: trust('trusted_user') }],
        checked: [{ id: 'e1', hybridScore: 0.8 }],
        routes: { fts: true, vector: true, exact: true }, impression: { tier: 'assoc' }, budget: { usedTokens: 5 },
        suppressed: [], rejections: [],
      },
    })
    insertTrace(store, { id: 'tr4', createdAt: now - 100, latencyMs: null, reason: 'fts_hit', trace: null })

    // Correction then another injection of the corrected episode.
    assert.equal(store.correctEpisode('e1', '新记忆：周三开会改到下午四点', { reason: '记错时间', correctedBy: 'owner' }), true)
    insertTrace(store, {
      id: 'tr5', createdAt: Date.now() + 500, latencyMs: 150, injectedIds: ['e1'], selectedIds: ['e1'],
      trace: {
        subjectId: 'default', reason: 'ok', cue: { summary: '几点开会' },
        injected: [{ id: 'e1', tier: 'assoc', sourceEnvelope: trust('derived') }],
        checked: [{ id: 'e1', hybridScore: 0.7 }],
        routes: { fts: true, vector: false, exact: false }, impression: { tier: 'assoc' }, budget: { usedTokens: 3 },
        suppressed: [], rejections: [],
      },
    })

    const report = buildRecallQualityReport(store.db, { now: Date.now() + 2000, days: 7, samples: 2 })
    assert.equal(report.ok, true)
    const s = report.summary
    assert.equal(s.traceRows, 5)
    assert.equal(s.traces, 4, 'tr4 has no trace_json')
    assert.equal(s.rowsWithoutTrace, 1)
    assert.equal(s.injectedTraces, 3)
    assert.equal(s.injectionRate, 0.75)
    assert.equal(s.totalInjected, 4)
    assert.equal(s.avgInjectedPerInjectedTrace, 1.333)
    assert.deepEqual(s.injectedDistribution, { '0': 1, '1': 2, '2': 1 })
    assert.deepEqual(s.reasons, { ok: 3, all_rejected: 1 })
    assert.equal(s.degraded, 0)
    assert.equal(s.latency.count, 4)
    assert.equal(s.latency.p50, 150)
    assert.equal(s.latency.p95, 300)
    assert.deepEqual(s.routes, { fts: 4, vector: 2, exact: 1 })
    assert.deepEqual(s.impressionTiers, { assoc: 3, uncertain: 1 })
    assert.deepEqual(s.trusts, { trusted_user: 2, derived: 2 })
    assert.equal(s.topInjected[0].id, 'e1')
    assert.equal(s.topInjected[0].count, 3)
    assert.equal(s.topInjected[0].kind, 'episode')
    assert.equal(s.topInjected[0].role, 'user')
    assert.ok(s.topInjected[0].content.includes('新记忆'), 'content is the corrected episode text')
    assert.equal(s.correctedStillRecalled, 1)
    assert.equal(s.suppliedReasons.duplicate, 1)
    assert.equal(s.suppliedReasons.untrusted, 1)
    assert.equal(s.rejectionReasons.NOT_INJECTED, 1)
    assert.equal(s.dayTrend.length >= 1, true)
    assert.equal(s.dayTrend.reduce((sum, d) => sum + d.traces, 0), 4)

    assert.equal(report.samples.length, 2)
    for (const sample of report.samples) {
      assert.ok(sample.cue.length <= RECALL_QUALITY_LIMITS.cueChars + 1)
      for (const item of sample.injected) {
        assert.ok(item.content.length <= RECALL_QUALITY_LIMITS.snippetChars + 40 + 1)
        assert.equal(typeof item.score, 'number')
      }
    }
    const md = renderRecallQualityMarkdown(report)
    assert.ok(md.includes('# 召回质量报告'))
    assert.ok(md.includes('抽检样本（2 条）'))
  } finally { store.close() }
})

test('report: empty db / broken trace json do not throw', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    ensureRecallTraceSchema(store)
    const empty = buildRecallQualityReport(store.db, { now: Date.now(), days: 7 })
    assert.equal(empty.ok, true)
    assert.equal(empty.summary.traces, 0)
    assert.equal(empty.summary.injectionRate, 0)
    store.db.prepare(`INSERT INTO recall_traces (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at, trace_json)
      VALUES ('bad', 's', 't', '[]', '[]', '[]', '[]', 'ok', 3, 10, ?, 'not-json')`).run(Date.now())
    const broken = buildRecallQualityReport(store.db, { now: Date.now(), days: 7 })
    assert.equal(broken.ok, true)
    assert.equal(broken.summary.traces, 0)
    assert.equal(broken.summary.rowsWithoutTrace, 1)
  } finally { store.close() }
})

test('CLI: runs read-only against a file db and prints JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-report-'))
  try {
    const dbPath = join(dir, 'life.db')
    const store = new LifeStore(dbPath, { backup: false })
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    ensureRecallTraceSchema(store)
    store.appendEpisode({ id: 'e1', subjectId: 'default', sessionId: 's', turnId: 't', kind: 'message', role: 'user', content: 'CLI 用的记忆', createdAt: Date.now() - 1000, sourceId: null })
    insertTrace(store, { id: 't1', createdAt: Date.now() - 500, injectedIds: ['e1'], selectedIds: ['e1'],
      trace: { subjectId: 'default', reason: 'ok', injected: [{ id: 'e1', sourceEnvelope: { trust_level: 'trusted_user' } }], routes: { fts: true }, impression: { tier: 'assoc' }, budget: { usedTokens: 1 }, cue: { summary: 'x' } } })
    store.close()
    const out = execFileSync(process.execPath, [SCRIPT, dbPath, '--json', '--days', '7', '--samples', '1'], { encoding: 'utf8' })
    const parsed = JSON.parse(out)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.summary.traces, 1)
    assert.equal(parsed.summary.injectedTraces, 1)
    assert.equal(parsed.samples.length, 1)
    assert.equal(parsed.samples[0].injected[0].id, 'e1')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('v2.21.0: usageSignals counts traces whose usage_signal is present', () => {
  const { store, now } = seed()
  try {
    insertTrace(store, {
      id: 'u1', createdAt: now - 1000, injectedIds: ['e1'],
      trace: { subjectId: 'default', injected: [{ id: 'e1' }], usage_signal: { method: 'reply_overlap', tokens: ['a'] } },
    })
    insertTrace(store, {
      id: 'u2', createdAt: now - 2000, injectedIds: ['e1'],
      trace: { subjectId: 'default', injected: [{ id: 'e1' }], usage_signal: null },
    })
    const report = buildRecallQualityReport(store.db, { now, days: 7 })
    assert.equal(report.summary.usageSignals, 1)
  } finally { store.close() }
})
