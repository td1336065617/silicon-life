/**
 * v2.17.0「日记止血」—— today-first 选窗、死引用清理、drain 循环、HTTP 日记模型、
 * 3210 时间线的「补写于」标。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import { planDiaryWindow, localDay } from './diary-policy.mjs'
import {
  summarizeDiaryBackfill, pruneDeadDiaryRefs, drainDiaryBackfill, createHttpDiaryModel,
} from './diary-backfill.mjs'
import { createLifeUiServer } from './ui.mjs'

const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime()
const UI_TOKEN = 'ui-v217-diary-token-2026'

function seedEpisodes(store, subjectId, rows) {
  for (const row of rows) {
    store.appendEpisode({
      id: row.id, subjectId, sessionId: row.sessionId ?? null, turnId: row.turnId ?? null,
      content: row.content ?? `内容 ${row.id}`, createdAt: row.createdAt, sourceId: row.sourceId ?? null,
      kind: row.kind ?? 'message', role: row.role ?? 'user',
    })
  }
}

function makeStore() {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  return store
}

test('v2.17.0 today-first: the latest window is planned before the older backlog', () => {
  const store = makeStore()
  const yesterday = at(2026, 12, 27, 10)
  const today = at(2026, 12, 28, 10)
  seedEpisodes(store, 'u1', [
    ...Array.from({ length: 4 }, (_, i) => ({ id: `y:${i}`, sessionId: 'y', createdAt: yesterday + i * 30000, content: `昨天第 ${i} 条` })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: `t:${i}`, sessionId: 't', createdAt: today + i * 30000, content: `今天第 ${i} 条` })),
  ])
  const now = today + 3600000
  const episodes = store.listEpisodes('u1')
  const plan = planDiaryWindow({ subjectId: 'u1', now, episodes, existingDiaries: [] })
  assert.equal(plan.due, true)
  assert.equal(plan.day, localDay(today), 'today-first: the plan must target the most recent window')
  assert.ok(plan.episodeIds.every((id) => id.startsWith('t:')), 'today-first: only today episodes are in the segment')
  // Once today's window is covered the backlog resumes at the older day.
  const next = planDiaryWindow({
    subjectId: 'u1', now, episodes,
    existingDiaries: [{ id: plan.id, day: plan.day, sourceRefs: plan.episodeIds, created_at: now }],
  })
  assert.equal(next.due, true)
  assert.equal(next.day, localDay(yesterday))
  assert.ok(next.episodeIds.every((id) => id.startsWith('y:')))
})

test('v2.17.0 summarize reports coverage and dead refs; pruneDeadDiaryRefs removes only dead refs', () => {
  const store = makeStore()
  seedEpisodes(store, 'u1', [
    { id: 'a:1', sessionId: 'a', createdAt: at(2026, 12, 28, 10), content: '今天做了第一件事' },
    { id: 'a:2', sessionId: 'a', createdAt: at(2026, 12, 28, 10, 1), content: '今天做了第二件事' },
  ])
  store.addDiary({
    id: 'd1', subjectId: 'u1', day: '2026-12-28', text: '我把今天的事写下来了。',
    sourceRefs: ['a:1', 'gone:9'], createdAt: at(2026, 12, 28, 20),
  })
  const now = at(2026, 12, 28, 21)
  const sum = summarizeDiaryBackfill(store.db, { subjectId: 'u1', now })
  assert.equal(sum.episodes, 2)
  assert.equal(sum.coveredActive, 1)
  assert.equal(sum.uncovered, 1)
  assert.equal(sum.deadRefs, 1)
  assert.equal(sum.deadRefIds, 1)

  const dry = pruneDeadDiaryRefs(store.db, { subjectId: 'u1', dryRun: true, now })
  assert.equal(dry.touched, 1)
  assert.equal(dry.removed, 1)
  assert.ok(store.listDiaries('u1')[0].source_refs_json.includes('gone:9'), 'dry-run must not write')

  const applied = pruneDeadDiaryRefs(store.db, { subjectId: 'u1', dryRun: false, now })
  assert.equal(applied.removed, 1)
  assert.deepEqual(JSON.parse(store.listDiaries('u1')[0].source_refs_json), ['a:1'])
  assert.equal(pruneDeadDiaryRefs(store.db, { subjectId: 'u1', dryRun: false, now }).touched, 0)
})

test('v2.17.0 drainDiaryBackfill writes all pending windows and stops at zero', async () => {
  const store = makeStore()
  const yesterday = at(2026, 12, 27, 10)
  const today = at(2026, 12, 28, 10)
  seedEpisodes(store, 'u1', [
    ...Array.from({ length: 2 }, (_, i) => ({ id: `y:${i}`, sessionId: 'y', createdAt: yesterday + i * 30000, content: `昨天第 ${i} 条` })),
    ...Array.from({ length: 2 }, (_, i) => ({ id: `t:${i}`, sessionId: 't', createdAt: today + i * 30000, content: `今天第 ${i} 条` })),
  ])
  let calls = 0
  const model = { writeDiary: async ({ day }) => { calls += 1; return `今天我把几件事记下来了（${day}）。` } }
  const now = today + 3600000
  const res = await drainDiaryBackfill(store, { subjectId: 'u1', now, model })
  assert.equal(res.written, 2)
  assert.equal(res.failures.length, 0)
  assert.equal(calls, 2)
  const sum = summarizeDiaryBackfill(store.db, { subjectId: 'u1', now })
  assert.equal(sum.uncovered, 0)
  assert.equal(sum.plansPending, 0)
  const days = store.listDiaries('u1').map((d) => d.day).sort()
  assert.deepEqual(days, ['2026-12-27', '2026-12-28'])
})

test('v2.17.0 createHttpDiaryModel posts an OpenAI-compatible /chat/completions request', async (t) => {
  let seen = null
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '今天我把几件事记下来了。' } }] }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const model = createHttpDiaryModel({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key', model: 'm1' })
  const text = await model.writeDiary({ day: '2026-12-28', episodes: [{ id: 'e1', content: '今天修了日记' }] })
  assert.equal(text, '今天我把几件事记下来了。')
  assert.equal(seen.url, '/v1/chat/completions')
  assert.equal(seen.auth, 'Bearer test-key')
  assert.equal(seen.body.model, 'm1')
  assert.ok(JSON.stringify(seen.body.messages).includes('2026-12-28'))
  assert.ok(JSON.stringify(seen.body.messages).includes('今天修了日记'))
})

test('v2.17.0 3210 timeline marks backfilled diaries (created day != diary day)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v217-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.addDiary({
    id: 'd-backfilled', subjectId: 'default', day: '2026-12-24', text: '我把那天的几件事补记下来。',
    sourceRefs: [], createdAt: at(2026, 12, 28, 1, 0),
  })
  store.addDiary({
    id: 'd-today', subjectId: 'default', day: '2026-12-28', text: '我今天写了日记。',
    sourceRefs: [], createdAt: at(2026, 12, 28, 22, 0),
  })
  const server = createLifeUiServer({ store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/timeline?limit=10`, { headers: { 'x-life-ui-token': UI_TOKEN } })
  assert.equal(res.status, 200)
  const data = await res.json()
  const back = data.items.find((item) => item.id === 'd-backfilled')
  const today = data.items.find((item) => item.id === 'd-today')
  assert.equal(back.backfilled, true)
  assert.equal(today.backfilled, false)
})
