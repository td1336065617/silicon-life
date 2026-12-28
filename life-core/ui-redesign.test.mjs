/**
 * 3210 maintenance page redesign (human-friendly layout):
 *   - six top-level front-end tabs (概览 / 记忆 / 时间线 / 治理 / 维护 / 设置),
 *     switched client-side without a reload;
 *   - plain-language copy at the top of every tab + a short glossary;
 *   - every pre-existing control id and JS function name is kept in the DOM;
 *   - the capability token is still embedded the same way, and the page stays
 *     fully offline (no external stylesheet/font/script/URL).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-redesign-test-token-2026'

async function fetchPage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-redesign-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `127.0.0.1:${port}` } })
  assert.equal(res.status, 200)
  return res.text()
}

test('redesigned maintenance page has six top-level tabs with plain-language copy', async (t) => {
  const html = await fetchPage(t)

  // Six tabs in a real tablist, switched purely client-side via showTab().
  for (const [tab, label] of [
    ['overview', '概览'], ['memories', '记忆'], ['timeline', '时间线'],
    ['governance', '治理'], ['maintenance', '维护'], ['settings', '设置'],
  ]) {
    assert.ok(html.includes(`data-tab="${tab}"`), `tab ${tab} must exist`)
    assert.ok(html.includes(`onclick="showTab('${tab}')"`), `tab ${tab} must switch client-side`)
    assert.ok(html.includes(`data-panel="${tab}"`), `panel ${tab} must exist`)
    assert.ok(html.includes(`>${label}</button>`), `tab label ${label} must be visible`)
  }
  assert.match(html, /role="tablist"/)
  assert.match(html, /function showTab\(name\)/)
  assert.ok(html.includes('.tab-panel[hidden]{display:none}'), 'inactive panels must be hidden')
  // Only 概览 is visible on first render; the other five panels start hidden.
  assert.equal(/data-panel="overview"[^>]*hidden/.test(html), false)
  for (const tab of ['memories', 'timeline', 'governance', 'maintenance', 'settings']) {
    assert.match(html, new RegExp(`data-panel="${tab}"[^>]*hidden`), `panel ${tab} must start hidden`)
  }

  // Plain-language explanation at the top of each tab (lead paragraphs).
  for (const copy of [
    // B8 (v0.8 audit / FR-25/28): the visible copy no longer names the
    // storage engine; "SQLite" is an internal detail.
    '生命记忆：本地记忆库的管理台',
    '这里是你在和 AI 对话中留下的记忆片段；被纠错过的会显示原值，被隔离的会标出。',
    '时间线：AI 写的日记、反思和自状态变化',
    '治理：这里区分「AI 表达了什么」和「你明确授权了什么」',
    '维护：备份、校验、恢复和删除都集中在这一栏',
    '常用开关都在这一页，配对和高级说明收在下面',
  ]) {
    assert.ok(html.includes(copy), `plain-language lead missing: ${copy}`)
  }

  // Glossary: 候选 / 纠错 / 隔离 / epoch / C-08 授权 are explained in human words.
  for (const term of [
    '候选</b> = AI 提炼、待确认的记忆',
    '纠错</b> = 你改过的记忆（会显示原值）',
    '隔离</b> = 旧数据没有来源标记',
    'epoch</b> = 生命周期代数',
    'C-08 授权</b> = 高风险操作前 owner 的明确授权',
  ]) {
    assert.ok(html.includes(term), `glossary term missing: ${term}`)
  }

  // Empty states tell the user what to do next; errors keep code + hint.
  for (const empty of ['还没有记忆。', '还没有日记。', '还没有反思。', '还没有主体表达。', '还没有用户授权。']) {
    assert.ok(html.includes(empty), `empty-state copy missing: ${empty}`)
  }
  assert.ok(html.includes("' [' + error.code + ']'"), 'errors must still show the code')
  assert.ok(html.includes('下一步：'), 'errors must still show the hint as the next step')

  // Overview quick actions: encrypted backup + refresh.
  assert.ok(html.includes('onclick="package()">加密备份</button>'))
  assert.ok(html.includes('onclick="status()">刷新</button>'))

  // Maintenance: backup/verify, restore and delete live here; danger zone is red
  // and both heavy forms are folded by default with C-08 fields in 高级.
  assert.ok(html.includes('id="card-backup"'))
  assert.match(html, /<details class="fold" id="restoreDetails">/)
  assert.match(html, /<details class="fold card-danger" id="deleteDetails">/)
  assert.ok(html.includes('class="btn btn-danger"'))
  assert.ok(html.includes('高级：C-08 授权绑定与人工锚点确认（必填）'))
  assert.ok(html.includes('高级：C-08 授权绑定（必填）'))
  assert.ok(html.includes('高级：高风险转换需要 owner 授权绑定（必填）'))
  assert.match(html, /data-panel="settings"[\s\S]*<details class="fold" id="settingsToken">/)
  assert.equal(/id="settingsToken"[^>]*open/.test(html), false, 'settings blocks must be collapsed by default')

  // 治理 tab: lifecycle transition + owner authorization creation + C-07 lists.
  for (const anchor of ['id="govTo"', 'onclick="transitionLifecycle()"', 'id="authAction"', 'onclick="createAuthorization()"', 'id="govCards"']) {
    assert.ok(html.includes(anchor), `governance tab missing ${anchor}`)
  }
  // 记忆 tab: search box plus edit/delete through the existing memory endpoints.
  for (const anchor of ['id="memorySearch"', 'oninput="filterMemories()"', '/api/memory/update', '/api/memory/delete']) {
    assert.ok(html.includes(anchor), `memory tab missing ${anchor}`)
  }
})

test('redesigned page keeps all control ids / JS entry points and the same token embedding', async (t) => {
  const html = await fetchPage(t)

  // Every pre-existing id stays in the DOM (possibly inside a hidden tab).
  for (const id of [
    'tokenText', 'verifyPath', 'rPackage', 'rTarget', 'rLedger', 'rHwm', 'rAuth', 'rSession',
    'rEpoch', 'rAck', 'dAuth', 'dSession', 'dEpoch', 'del', 'vizOut', 'vizCards', 'out',
    'flash', 'statDb', 'statLifecycle', 'statCounts', 'statSelf', 'connBadge', 'retryBadge',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `maintenance page must keep id="${id}"`)
  }
  // Every JS function name the original page exposed is still defined.
  for (const fn of [
    'function status()', 'function package()', 'function verify()',
    'function restorePackage()', 'function del()', 'async function copyToken()',
    'async function call(', 'async function getJson(', 'function correctionLine(',
    'async function loadMemories()', 'async function loadTimeline()', 'async function loadExpressions()',
    'function renderStatus(', 'function clearOut()',
  ]) {
    assert.ok(html.includes(fn), `maintenance page must define ${fn}`)
  }
  // The old plaintext backup button stays gone; the encrypted action remains.
  assert.equal(html.includes('function backup()'), false)
  assert.equal(html.includes('onclick="backup()"'), false)
  assert.ok(html.includes('加密备份'))

  // Token embedding is unchanged: a single TOKEN constant in the inline script
  // and tokenText filled from it (no separate fetch, no token in a URL).
  assert.ok(html.includes(UI_TOKEN), 'page must still embed the capability token')
  assert.ok(html.includes(`const TOKEN = ${JSON.stringify(UI_TOKEN)};`), 'TOKEN must be embedded the same way')
  assert.ok(html.includes("document.getElementById('tokenText').textContent = TOKEN"))
  assert.equal(html.includes(`?token=`), false, 'token must never be put in a URL')

  // Offline-safe: no external stylesheet/font/script and no http(s) resources.
  assert.equal(html.includes('http://'), false)
  assert.equal(html.includes('https://'), false)
  assert.equal(html.includes('<link'), false)
  assert.equal(html.includes('@import'), false)
  assert.equal(/<script[^>]+src=/.test(html), false)

  // The embedded script must compile.
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'))
  assert.doesNotThrow(() => new Function(script), 'embedded maintenance page script must compile')
})
