/**
 * v2.49.0：「此刻的她」状态面板 + GET /api/mood + 图谱手写 SVG（力导向 / 中心径向）+ 空态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { moodPanelView, recordMoodState } from './mood.mjs'
import { createLifeUiServer } from './ui.mjs'
import { MESSAGES } from './i18n.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const NOW = new Date(2026, 11, 29, 19, 30, 0).getTime()
const UI_TOKEN = 'v249-token-0123456789abcdef'

function freshStore(t) {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return store
}

test('v2.49.0 moodPanelView: 空库 → 平静空态（0 条、无编造）', (t) => {
  const store = freshStore(t)
  const view = moodPanelView(store.db, { subjectId: 'default', now: NOW })
  assert.deepEqual(view.effective.kinds, [])
  assert.equal(view.effective.kind, null)
  assert.equal(view.effective.intensity, 0)
  assert.deepEqual(view.core, [])
  assert.deepEqual(view.scene, [])
  assert.equal(view.counts.core, 0)
  assert.equal(view.counts.scene, 0)
  assert.equal(view.updatedAt, null)
})

test('v2.49.0 moodPanelView: 生效心情 + core/scene 行 + 过期行不进 + 字段白名单', (t) => {
  const store = freshStore(t)
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'warmth', intensity: 0.8, evidenceRefs: ['episode:e1'], now: NOW - 60_000 })
  recordMoodState(store.db, { subjectId: 'default', layer: 'scene', kind: 'worry', intensity: 0.6, sessionId: 'sess-1', evidenceRefs: ['episode:e2'], now: NOW - 30_000 })
  const view = moodPanelView(store.db, { subjectId: 'default', now: NOW })
  assert.ok(view.effective.kinds.length >= 1)
  assert.equal(view.effective.kinds[0].kind, 'warmth')
  assert.equal(view.counts.core, 1)
  assert.equal(view.counts.scene, 1)
  assert.ok(view.updatedAt > 0)
  assert.deepEqual(Object.keys(view.core[0]).sort(),
    ['createdAt', 'expiresAt', 'halfLifeMin', 'id', 'intensity', 'kind', 'layer', 'live'].sort())
  assert.equal(Object.hasOwn(view.core[0], 'evidenceRefs'), false)
  assert.equal(Object.hasOwn(view.core[0], 'sessionId'), false)
  assert.equal(JSON.stringify(view).includes('episode:'), false, '不泄露 evidence 引用/原文')
  // 过期 core 行不进
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'frustration', intensity: 0.9, now: NOW - 25 * 3_600_000 })
  const view2 = moodPanelView(store.db, { subjectId: 'default', now: NOW })
  assert.equal(view2.core.some((x) => x.kind === 'frustration'), false)
})

test('v2.49.0 GET /api/mood: 无 token 401；有 token 200 返回 effective/core/scene/counts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v249-mood-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'relief', intensity: 0.5, now: Date.now() })
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const anon = await fetch(base + '/api/mood')
  assert.equal(anon.status, 401)
  const res = await fetch(base + '/api/mood', { headers: { 'x-life-ui-token': UI_TOKEN } })
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(typeof data.effective, 'object')
  assert.equal(Array.isArray(data.effective.kinds), true)
  assert.equal(Array.isArray(data.core), true)
  assert.equal(Array.isArray(data.scene), true)
  assert.ok(data.counts.core >= 1)
  // 页面确实带 card-now / 图谱 SVG 容器
  const html = await (await fetch(base + '/')).text()
  assert.ok(html.includes('id="card-now"'))
  assert.ok(html.includes('id="graphSvgWrap"'))
  assert.ok(html.includes('id="selfRelationsSvg"'))
  // v2.49.1: 客户端 T() 的插值正则在页面脚本里必须保留反斜杠（模板字面量里双写）
  assert.ok(html.includes('replace(/\\{(\\w+)\\}/g'), 'served T() interpolation regex must keep its backslashes')
  // v2.52.0 审计 P2-2：页面模板里 docSnippetText 的 \s 也必须双写（服务出去保留反斜杠）
  assert.ok(html.includes('replace(/\\s+/g'), 'served docSnippetText regex must keep its backslash')
  assert.ok(!html.includes('replace(/s+/g'), 'served docSnippetText regex must not lose its backslash')
})

test('v2.49.0 3210：card-now 面板 + 图谱手写 SVG（力导向/径向）+ 空态 + i18n', () => {
  const src = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  for (const id of ['card-now', 'nowHead', 'nowBadges', 'nowMood', 'nowOwner', 'nowSelfState', 'nowTimeline',
    'nowInitiatives', 'graphSvgWrap', 'graphDetail', 'graphTypeChips', 'selfRelationsSvg']) {
    assert.ok(src.includes('id="' + id + '"'), 'page id ' + id)
  }
  assert.ok(src.includes("tr('ui.1165')"))
  assert.ok(src.includes('createElementNS'))
  assert.ok(src.includes('function graphLayout('))
  assert.ok(src.includes('function renderGraphSvg('))
  assert.ok(src.includes('function renderSelfRadial('))
  assert.ok(src.includes('function toggleGraphView('))
  assert.ok(src.includes("loadNow()"))
  assert.ok(src.includes('/api/mood'))
  assert.ok(src.includes("T('ui.1170')"))
  assert.ok(src.includes("T('ui.1194')"))
  assert.ok(src.includes("T('ui.1195')"))
  assert.equal(MESSAGES.zh['ui.1165'], '此刻的她')
  assert.equal(MESSAGES.en['ui.1165'], 'Right now')
  assert.equal(MESSAGES.zh['ui.1170'], '平静')
  assert.equal(MESSAGES.en['ui.1170'], 'Calm')
  assert.ok(MESSAGES.zh['ui.1194'].includes('人物档案'))
  assert.ok(MESSAGES.en['ui.1194'].includes('Identity'))
  // 手写 SVG 节点按 7 类配色
  for (const type of ['person', 'thing', 'place', 'event', 'project', 'topic', 'org']) {
    assert.ok(src.includes('.graph-svg .g-' + type + '{fill:'), 'type color ' + type)
  }
})
