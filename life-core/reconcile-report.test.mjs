/**
 * v2.11.0 对账周报：runReconcileReportIfDue（audit_log memory_reconcile_report、7 天不重复、失败不抛）、
 * buildReconcileReportPayload 截断、HTTP /api/memory-reconcile 的 latestReport 字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  RECONCILE_REPORT_EVENT, buildReconcileReportPayload, findLatestReconcileReport,
  latestReconcileReportView, runReconcileReportIfDue,
} from './reconcile-report.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-reconcile-report-test-2026'
const DAY = 86_400_000

function seedEpisode(store, now) {
  store.appendEpisode({ id: 'e1', subjectId: 'default', content: '旧记忆：周三开会改到下午三点', createdAt: now - 10 * DAY })
  store.addRecallTrace({ id: 'rt1', injectedIds: ['e1'], createdAt: now - 2000 })
  store.correctEpisode('e1', '新记忆：周三开会改到下午四点', { reason: '记错时间', correctedBy: 'owner' })
  store.addRecallTrace({ id: 'rt2', injectedIds: ['e1'], createdAt: now + 50 })
}

test('weekly report: writes one audit row, no duplicate within 7 days, runs again after that', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const now = Date.now() + 1000
    seedEpisode(store, now)
    const first = runReconcileReportIfDue({ db: store.db, subjectId: 'default', now })
    assert.equal(first.ran, true)
    assert.ok(first.reportId.startsWith('audit:'))
    assert.equal(first.payload.totals.corrected, 1)
    assert.equal(first.payload.totals.correctedStillRecalled, 1)
    assert.equal(first.payload.correctedStillRecalled.length, 1)
    assert.equal(first.payload.correctedStillRecalled[0].episodeId, 'e1')
    assert.equal(first.payload.correctedStillRecalled[0].referencedAfter, 1)
    assert.equal(first.payload.referencedTop[0].id, 'e1')
    const rows = () => store.db.prepare('SELECT id, payload_json, created_at FROM audit_log WHERE event = ?').all(RECONCILE_REPORT_EVENT)
    assert.equal(rows().length, 1)
    const payload = JSON.parse(rows()[0].payload_json)
    assert.equal(payload.totals.correctedStillRecalled, 1)
    assert.equal(payload.windowDays, 7)

    const second = runReconcileReportIfDue({ db: store.db, subjectId: 'default', now: now + 3 * DAY })
    assert.equal(second.ran, false)
    assert.equal(second.reason, 'not_due')
    assert.equal(rows().length, 1, 'no duplicate within 7 days')

    const third = runReconcileReportIfDue({ db: store.db, subjectId: 'default', now: now + 8 * DAY })
    assert.equal(third.ran, true)
    assert.equal(rows().length, 2)

    const latest = findLatestReconcileReport(store.db, 'default')
    assert.equal(latest.createdAt, now + 8 * DAY)
    const view = latestReconcileReportView(store.db, 'default')
    assert.equal(view.at, now + 8 * DAY)
    assert.equal(view.totals.referenced, 0, 'the 8-day-old data is outside the new 7-day window')
  } finally { store.close() }
})

test('payload caps the lists and keeps only corrected-still-recalled items', () => {
  const report = {
    generatedAt: 123, windowDays: 7,
    totals: { referenced: 2, corrected: 2, correctedStillRecalled: 1, referencedAndCorrected: 1 },
    corrected: [
      { episodeId: 'a', oldContent: 'old a', newContent: 'new a', reason: 'r', correctedBy: 'owner', at: 1, referencedAfter: 2 },
      { episodeId: 'b', oldContent: 'old b', newContent: 'new b', reason: null, correctedBy: 'owner', at: 2, referencedAfter: 0 },
    ],
    referenced: Array.from({ length: 15 }, (_, i) => ({ id: `e${i}`, content: `c${i}`, recallCount: 15 - i, corrected: false })),
  }
  const payload = buildReconcileReportPayload(report, { maxItems: 10 })
  assert.equal(payload.correctedStillRecalled.length, 1)
  assert.equal(payload.correctedStillRecalled[0].episodeId, 'a')
  // v2.21.0 A-9: audit payload keeps sha256-prefix + length, never the memory text
  const kept = payload.correctedStillRecalled[0]
  assert.equal(kept.oldContent, undefined, 'oldContent must not be in the audit payload')
  assert.equal(kept.newContent, undefined, 'newContent must not be in the audit payload')
  assert.equal(kept.oldLen, 5)
  assert.equal(kept.newLen, 5)
  assert.match(kept.oldHash, /^[0-9a-f]{12}$/)
  assert.equal(payload.referencedTop[0].content, undefined, 'referencedTop must not carry content')
  assert.equal(payload.referencedTop[0].contentLen, 2)
  assert.match(payload.referencedTop[0].contentHash, /^[0-9a-f]{12}$/)
  assert.equal(JSON.stringify(payload).includes('old a'), false, 'no raw text leaks into the payload')
  assert.equal(payload.referencedTop.length, 10)
  assert.equal(payload.referencedTop[0].id, 'e0')
  assert.equal(payload.correctedCount, 2)
  assert.equal(payload.generatedAt, 123)
})

test('failure never throws: broken db → { ran:false, reason:"error" }', () => {
  const broken = { prepare() { throw new Error('boom') } }
  const result = runReconcileReportIfDue({ db: broken, subjectId: 'default', now: 1000 })
  assert.equal(result.ran, false)
  assert.equal(result.reason, 'error')
})

test('HTTP: /api/memory-reconcile carries latestReport; page renders the reconcile card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-reconcile-report-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const before = await (await fetch(`http://127.0.0.1:${port}/api/memory-reconcile?days=7`, { headers: { 'x-life-ui-token': UI_TOKEN } })).json()
    assert.equal(before.ok, true)
    assert.equal(before.latestReport, null)
    seedEpisode(store, Date.now() + 1000)
    assert.equal(runReconcileReportIfDue({ db: store.db, subjectId: 'default', now: Date.now() + 1000 }).ran, true)
    const after = await (await fetch(`http://127.0.0.1:${port}/api/memory-reconcile?days=7`, { headers: { 'x-life-ui-token': UI_TOKEN } })).json()
    assert.equal(after.ok, true)
    assert.ok(after.latestReport && after.latestReport.at > 0)
    assert.equal(after.latestReport.totals.correctedStillRecalled, 1)
    assert.equal(after.latestReport.correctedStillRecalled[0].episodeId, 'e1')
    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    assert.ok(page.includes('id="card-reconcile"'))
    assert.ok(page.includes('loadReconcile()'))
    assert.ok(page.includes('记忆对账'))
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
