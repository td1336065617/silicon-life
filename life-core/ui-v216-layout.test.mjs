/**
 * v2.16.0 — 3210 settings page layout rework (from the two UI reviews):
 *   four settings groups, merged advanced fold, one page-level refresh button,
 *   global textarea/select sizing, form grids, reconcile 3-column summary.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-v216-layout-token-2026'

async function page(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v216-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { 'x-life-ui-token': UI_TOKEN } })
  assert.equal(res.status, 200)
  return res.text()
}

test('v2.16.0: settings page is grouped, advanced fold merged, refresh buttons collapsed', async (t) => {
  const html = await page(t)
  for (const id of ['group-daily', 'group-memory', 'group-identity', 'group-advanced']) {
    assert.ok(html.includes(`id="${id}"`), `settings group ${id} missing`)
  }
  assert.equal((html.match(/id="settingsToken"/g) || []).length, 1, 'exactly one merged advanced fold')
  assert.match(html, /id="settingsToken"[\s\S]*高级：token、地址与危险操作/, 'merged fold has its own summary')
  assert.ok(html.includes('onclick="refreshSettingsPage()"'), 'one page-level refresh button')
  for (const fn of ['refreshSettings', 'refreshContextCard', 'refreshGraphCard', 'refreshProcessSettings',
    'refreshWorkspaceCard', 'refreshIdentityCard', 'refreshIdentityProposals', 'refreshInitiativeCard',
    'refreshBackgroundModelCard', 'refreshProcessModelCard', 'loadHabitShadows']) {
    assert.ok(!html.includes(`onclick="${fn}()"`), `per-card refresh button still present: ${fn}`)
  }
  assert.ok(html.includes('async function refreshSettingsPage()'), 'page-level refresh helper exists')
})

test('v2.16.0: input sizing rules + form grids + 3-column reconcile summary', async (t) => {
  const html = await page(t)
  assert.ok(html.includes('textarea{width:100%;min-height:88px'), 'global textarea rule')
  assert.ok(html.includes('select{width:auto;min-width:220px;max-width:280px'), 'select keeps its natural width')
  assert.ok(html.includes('flex-wrap:wrap;row-gap:10px'), 'field-row wraps')
  assert.ok(html.includes('summary-grid summary-grid-3'), 'reconcile summary is 3 columns')
  assert.ok(html.includes('form-grid auth-grid'), 'authorization ref/session/epoch grid')
  assert.ok(html.includes('form-grid model-grid'), 'provider/model 1fr:2fr grid')
  assert.ok(html.includes('<textarea id="identityCore" rows="3"'), 'identity textarea rows')
  assert.ok(html.includes('class="w-md" maxlength="160"'), 'initiative input capped width')
  assert.ok(html.includes('.settings-group{margin-top:26px}'), 'group spacing rule')
})

test('v2.16.0: humanized copy lands on the page (zh + en keys aligned)', async (t) => {
  const html = await page(t)
  for (const copy of ['常用开关都在这一页', '后台模型来源', '先存着：现在不会改变后台调用', '只是把本机整理出来的条目拿出来看看']) {
    assert.ok(html.includes(copy), `new copy missing: ${copy}`)
  }
  for (const gone of ['默认折叠；日常使用不用改', '仅预配置：当前不改变既有后台调用', '只读视图：本机派生条目的有限投影']) {
    assert.ok(!html.includes(gone), `old copy still present: ${gone}`)
  }
})
