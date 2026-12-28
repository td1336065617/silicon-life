/**
 * v2.8.0 记忆可信度对账：被引用过 / 被纠正过 / 纠正后又被引用；窗口过滤；HTTP 只读端点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { reconcileMemories } from './memory-reconcile.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-reconcile-test-token-2026'
const DAY = 86_400_000

test('reconcile: referenced + corrected, post-correction recall counted, old traces excluded', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const now = Date.now()
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '旧记忆：周三开会改到下午三点', createdAt: now - 10 * DAY })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '另一条被叫起的记忆', createdAt: now - 10 * DAY })
    store.appendEpisode({ id: 'e3', subjectId: 'default', content: '只出现在 selected 里的记忆', createdAt: now - 10 * DAY })
    store.appendEpisode({ id: 'e4', subjectId: 'default', content: '后来被删掉的记忆', createdAt: now - 10 * DAY })
    // 真实 trace 的形状：injected 与 selected 是同一批 id（审计 A-2/C-1：每 trace 须去重，不能 ×2）。
    store.addRecallTrace({ id: 'rt1', sessionId: 's', injectedIds: ['e1', 'e2'], selectedIds: ['e1', 'e2'], createdAt: now - 2000 })
    assert.equal(store.correctEpisode('e1', '新记忆：周三开会改到下午四点', { reason: '记错时间', correctedBy: 'owner' }), true)
    store.addRecallTrace({ id: 'rt2', sessionId: 's', injectedIds: ['e1'], selectedIds: ['e1'], createdAt: Date.now() + 50 })
    store.addRecallTrace({ id: 'rt-sel', sessionId: 's', injectedIds: [], selectedIds: ['e3'], createdAt: now - 1000 })
    store.addRecallTrace({ id: 'rt-del', sessionId: 's', injectedIds: ['e4'], selectedIds: ['e4'], createdAt: now - 1000 })
    store.deleteEpisode('e4')
    store.addRecallTrace({ id: 'rt-old', sessionId: 's', injectedIds: ['e2'], selectedIds: ['e2'], createdAt: now - 30 * DAY })

    const out = reconcileMemories(store.db, { subjectId: 'default', now: Date.now() + 1000, days: 7 })
    assert.equal(out.ok, true)
    assert.equal(out.windowDays, 7)
    const ref1 = out.referenced.find((item) => item.id === 'e1')
    assert.equal(ref1.recallCount, 2)
    assert.equal(ref1.corrected, true)
    assert.ok(ref1.content.includes('新记忆'), 'content reflects the corrected episode')
    const ref2 = out.referenced.find((item) => item.id === 'e2')
    assert.equal(ref2.recallCount, 1, 'the 30-day-old trace is outside the 7-day window')
    assert.equal(ref2.corrected, false)
    const ref3 = out.referenced.find((item) => item.id === 'e3')
    assert.equal(ref3.recallCount, 1, 'a selected-only id still counts')
    assert.equal(out.referenced.some((item) => item.id === 'e4'), false, 'deleted episodes never enter the list')
    assert.equal(out.totals.referenced, 3)
    const corr = out.corrected.find((item) => item.episodeId === 'e1')
    assert.equal(corr.reason, '记错时间')
    assert.equal(corr.correctedBy, 'owner')
    assert.ok(corr.oldContent.includes('下午三点'))
    assert.ok(corr.newContent.includes('下午四点'))
    assert.equal(corr.referencedAfter, 1, 'e1 was recalled again after the correction')
    assert.equal(out.totals.correctedStillRecalled, 1)
    assert.equal(out.totals.referencedAndCorrected, 1)
  } finally { store.close() }
})

test('reconcile: empty store is quiet and malformed trace JSON does not throw', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const before = reconcileMemories(store.db, { subjectId: 'default', now: Date.now(), days: 7 })
    assert.equal(before.ok, true)
    assert.deepEqual(before.referenced, [])
    assert.deepEqual(before.corrected, [])
    store.db.prepare(`INSERT INTO recall_traces (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at)
      VALUES ('bad', NULL, NULL, '[]', 'not-json', '[]', 'not-json', NULL, NULL, NULL, ?)`).run(Date.now())
    const after = reconcileMemories(store.db, { subjectId: 'default', now: Date.now(), days: 7 })
    assert.equal(after.ok, true)
    assert.deepEqual(after.referenced, [])
  } finally { store.close() }
})

test('HTTP: GET /api/memory-reconcile returns both lists without writing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-reconcile-'))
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
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '被引用的旧记忆', createdAt: Date.now() - DAY })
    store.addRecallTrace({ id: 'rt1', injectedIds: ['e1'], createdAt: Date.now() })
    const res = await fetch(`http://127.0.0.1:${port}/api/memory-reconcile?days=7`, { headers: { 'x-life-ui-token': UI_TOKEN } })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.referenced.length, 1)
    assert.equal(body.referenced[0].id, 'e1')
    assert.deepEqual(body.corrected, [])
    const unauth = await fetch(`http://127.0.0.1:${port}/api/memory-reconcile`)
    assert.equal(unauth.status, 401)
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})


test('reconcileMemories: days clamped (999→90, 0/NaN→default, negative→1)', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    assert.equal(reconcileMemories(store.db, { days: 999 }).windowDays, 90)
    assert.equal(reconcileMemories(store.db, { days: 0 }).windowDays, 7)
    assert.equal(reconcileMemories(store.db, { days: Number.NaN }).windowDays, 7)
    assert.equal(reconcileMemories(store.db, { days: -5 }).windowDays, 1)
  } finally { store.close() }
})
