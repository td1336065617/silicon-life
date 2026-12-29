/**
 * v2.55.0 — 3210 全局视觉整修：设计 token / 组件样式 / 页签图标 / 概览数值卡 /
 * 深浅色 / 无障碍（无外部资源；CSP 只放行 inline）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { MESSAGES } from './i18n.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const UI_TOKEN = 'v255-ui-visual-token-2026'

async function page(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v255-'))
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

test('v2.55.0: design tokens, dark scheme, reduced motion and [hidden] guard exist', () => {
  const source = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  for (const token of ['--font-xs', '--font-xl', '--space-4', '--radius-md', '--shadow-md',
    '--whale', '--ent-person', '--ent-thing', '--ent-place', '--ent-event', '--ent-project', '--ent-topic', '--ent-org', '--ring']) {
    assert.ok(source.includes(token), `design token missing: ${token}`)
  }
  assert.ok(source.includes('@media (prefers-color-scheme:dark)'), 'dark colour scheme missing')
  assert.ok(source.includes('@media (prefers-reduced-motion:reduce)'), 'reduced motion guard missing')
  assert.ok(source.includes('[hidden]{display:none !important}'), 'hidden guard missing')
  assert.ok(source.includes('.btn[disabled]'), 'disabled button style missing')
  assert.ok(source.includes('.card-head h2::before'), 'card heading accent missing')
  assert.ok(source.includes('.tab-ico'), 'tab icon style missing')
  assert.ok(source.includes('.kpi-grid'), 'KPI grid style missing')
  // entity colours are tokens now (not hard-coded hex in the graph rules)
  assert.ok(source.includes('.graph-svg .g-thing{fill:var(--ent-thing)}'), 'thing entity colour should use token')
})

test('v2.55.0: served page has icon tabs, KPI cards, focus-visible and dark tokens', async (t) => {
  const html = await page(t)
  const iconCount = (html.match(/class="tab-ico"/g) || []).length
  const tabCount = (html.match(/<button[^>]*role="tab"/g) || []).length
  assert.ok(tabCount >= 8, `expected at least 8 tabs, got ${tabCount}`)
  assert.equal(iconCount, tabCount, `expected an icon on every tab (${iconCount} icons / ${tabCount} tabs)`)
  for (const id of ['card-kpi', 'kpiGrid', 'kpiPeople', 'kpiMemories', 'kpiEntities', 'kpiEvents', 'kpiMood']) {
    assert.ok(html.includes(`id="${id}"`), `missing KPI markup: ${id}`)
  }
  for (const cls of ['kpi-grid', 'kpi-value', 'kpi-desc', 'kpi-label']) assert.ok(html.includes(cls), `missing KPI class: ${cls}`)
  assert.ok(html.includes('focus-visible'), 'focus-visible rule missing from served page')
  assert.ok(html.includes('prefers-color-scheme:dark'), 'dark mode rule missing from served page')
  assert.ok(html.includes('prefers-reduced-motion:reduce'), 'reduced motion rule missing')
  // KPI data wiring: loadNow fetches graph + status and fills the cards
  assert.match(html, /async function loadNow\(\)[\s\S]{0,1600}getJson\('\/api\/graph'\)/, 'loadNow must fetch /api/graph')
  assert.match(html, /async function loadNow\(\)[\s\S]{0,1600}getJson\('\/api\/status'\)/, 'loadNow must fetch /api/status')
  assert.ok(html.includes("getElementById('kpiPeople')"), 'kpiPeople render hook missing')
  assert.ok(html.includes("getElementById('kpiMood')"), 'kpiMood render hook missing')
})

test('v2.55.0: KPI copy exists in zh + en', () => {
  for (let i = 1222; i <= 1233; i++) {
    const key = `ui.${i}`
    assert.ok(MESSAGES.zh[key], `zh missing ${key}`)
    assert.ok(MESSAGES.en[key], `en missing ${key}`)
  }
})
