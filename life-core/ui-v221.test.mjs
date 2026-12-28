/**
 * v2.21.0 — 收尾：3210「它」独立 tab（身份契约 + 身份候选 + 主动性 从设置搬出）、
 * 概览「召回质量（近 7 天）」只读卡 + /api/recall-quality 只读端点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-v221-token-2026'

async function server(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v221-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const srv = createLifeUiServer({ store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(() => resolve())))
  return { store, port: srv.address().port }
}

function settingsPanel(html) {
  const start = html.indexOf('id="panel-settings"')
  const end = html.indexOf('<section', html.indexOf('>', start) + 1)
  return html.slice(start, end > start ? end : html.length)
}

test('v2.21.0: the It tab owns identity / proposals / initiative; settings no longer does', async (t) => {
  const { port } = await server(t)
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-life-ui-token': UI_TOKEN } })
  const html = await res.text()
  assert.ok(html.includes('id="tab-it"'), 'It tab button exists')
  assert.ok(html.includes('id="panel-it"'), 'It panel exists')
  assert.ok(html.includes(`showTab('it')`), 'the tab switches to it')
  for (const id of ['group-identity', 'card-identity', 'card-identity-proposals', 'card-initiative']) {
    assert.ok(html.includes(`id="${id}"`), `${id} still on the page`)
  }
  const panel = settingsPanel(html)
  assert.ok(panel.includes('id="panel-settings"'))
  for (const id of ['card-identity', 'card-identity-proposals', 'card-initiative']) {
    assert.equal(panel.includes(`id="${id}"`), false, `${id} must have moved out of settings`)
  }
  assert.ok(html.includes("else if (name === 'it')"), 'showTab loads the It tab')
})

test('v2.21.0: overview recall-quality card + read-only endpoint', async (t) => {
  const { port } = await server(t)
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-life-ui-token': UI_TOKEN } })
  const html = await res.text()
  assert.ok(html.includes('id="card-recall-quality"'), 'overview recall-quality card exists')
  assert.ok(html.includes('loadRecallQuality()'), 'card has its loader')
  assert.ok(html.includes('召回质量（近 7 天）'), 'zh card title rendered')

  const api = await fetch(`http://127.0.0.1:${port}/api/recall-quality?days=7`, { headers: { 'x-life-ui-token': UI_TOKEN } })
  assert.equal(api.status, 200)
  const data = await api.json()
  assert.equal(data.ok, true)
  assert.equal(data.windowDays, 7)
  assert.ok(data.summary && typeof data.summary === 'object')
  for (const key of ['traces', 'injectionRate', 'avgInjectedPerInjectedTrace', 'degraded', 'usageSignals', 'latency', 'topInjected']) {
    assert.ok(Object.hasOwn(data.summary, key), `summary.${key} present`)
  }

  const unauth = await fetch(`http://127.0.0.1:${port}/api/recall-quality?days=7`)
  assert.equal(unauth.status, 401, 'no token → 401')
})
