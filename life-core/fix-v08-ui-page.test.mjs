/**
 * v0.8 audit fix-closure — 3210 page behaviour for the quiet-organize row:
 *   B3  the settings line is three-state (unset → 未设置（默认关闭）, only
 *       `true` → 已开启);
 *   B9  "昨晚" only when the last receipt finished on local yesterday;
 *   B10 the overview quiet row has a 直接关 button that POSTs enabled:false.
 *
 * Runs the real served <script> in a vm with a tiny DOM stub.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'fix-v08-ui-page-test-token-2026'

class FakeNode {
  constructor(tag) {
    this.nodeType = tag === null ? 3 : 1
    this.tagName = tag === null ? undefined : String(tag).toUpperCase()
    this.children = []
    this.parentNode = null
    this.className = ''
    this.style = {}
    this.hidden = false
    this.title = ''
    this._text = ''
    this.onclick = null
  }
  get firstChild() { return this.children[0] ?? null }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('')
  }
  set textContent(value) { this._text = String(value); this.children = [] }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.children.push(child)
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) { this.children.splice(index, 1); child.parentNode = null }
    return child
  }
  setAttribute(name, value) { this[name] = value }
  getAttribute(name) { return this[name] ?? null }
  querySelectorAll() { return [] }
  addEventListener() {}
}

const dir = mkdtempSync(join(tmpdir(), 'life-ui-v08-page-'))
const store = new LifeStore(':memory:')
store.addSubject('default', 'test-default')
store.ensureLifecycle('default')
const server = createLifeUiServer({
  store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN,
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const PAGE_HTML = await (async () => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `127.0.0.1:${port}` } })
    assert.equal(res.status, 200)
    return await res.text()
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})()
const PAGE_SCRIPT = PAGE_HTML.slice(PAGE_HTML.indexOf('<script>') + '<script>'.length, PAGE_HTML.lastIndexOf('</script>'))

function createHarness(state) {
  const calls = []
  const byId = new Map()
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    let body = undefined
    try { body = init.body === undefined ? undefined : JSON.parse(init.body) } catch {}
    calls.push({ path, method: init.method || 'GET', body })
    let payload = { ok: true }
    if (path.startsWith('/api/settings/quiet-organize')) payload = { ok: true, enabled: body?.enabled === true }
    else if (path.startsWith('/api/settings')) payload = state.settings
    else if (path.startsWith('/api/observability')) payload = state.observability
    return { ok: true, status: 200, async json() { return payload } }
  }
  const document = {
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, new FakeNode('div'))
      return byId.get(id)
    },
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => { const node = new FakeNode(null); node._text = String(text); return node },
    querySelectorAll: () => [],
  }
  const sandbox = { document, fetch: fetchImpl, console, setTimeout, clearTimeout, navigator: {} }
  const context = vm.createContext(sandbox)
  new vm.Script(PAGE_SCRIPT, { filename: 'ui-3210-page.js' }).runInContext(context)
  return { calls, byId, context, exposed: (name) => vm.runInContext(name, context) }
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 10))
}

function pageState(overrides = {}) {
  return {
    settings: { ok: true, quietOrganize: { enabled: null, noticeSeen: true }, turnTail: { mode: 'silent' }, embed: { enabled: true } },
    observability: {
      ok: true,
      quietOrganize: { enabled: null, lastStatus: 'succeeded', newKept: 2, archived: 1, lastRunAt: null },
      sleep: { receipt: { newKept: 2, archived: 1, finishedAt: 0, status: 'succeeded' } },
      embed: { coverage: 1, status: 'ready' },
      goals: { items: [] },
      turnTail: { mode: 'silent' },
    },
    ...overrides,
  }
}

test('B3: settings line is three-state — unset reads 未设置（默认关闭）, only true is 已开启', async () => {
  const state = pageState()
  state.observability.quietOrganize.enabled = null
  const h = createHarness(state)
  await settle()
  await h.exposed('refreshSettings')()
  const qs = h.byId.get('quietStatus')
  assert.match(qs.textContent, /安静整理：未设置（默认关闭）/)
  assert.equal(qs.textContent.includes('已开启'), false)

  state.observability.quietOrganize.enabled = false
  await h.exposed('refreshSettings')()
  assert.match(h.byId.get('quietStatus').textContent, /安静整理：已关闭/)

  state.observability.quietOrganize.enabled = true
  await h.exposed('refreshSettings')()
  assert.match(h.byId.get('quietStatus').textContent, /安静整理：已开启/)
})

test('B9/B10: quiet row says 昨晚 only for local yesterday, otherwise the date, and has a 直接关 button that POSTs enabled:false', async () => {
  const state = pageState()
  const now = Date.now()
  const yesterday = new Date(now - 24 * 60 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

  state.observability.quietOrganize.lastRunAt = yesterday.getTime()
  const h = createHarness(state)
  await settle()
  await h.exposed('loadObservability')()
  const box = h.byId.get('healthQuiet')
  assert.equal(box.hidden, false)
  assert.match(box.textContent, /昨晚安静整理：新留下 2 条/)
  const offBtn = box.children.find((child) => child.tagName === 'BUTTON' && child.textContent === '直接关')
  assert.ok(offBtn, 'overview quiet row has a 直接关 button')
  offBtn.onclick()
  await settle()
  const offCalls = h.calls.filter((call) => call.path === '/api/settings/quiet-organize' && call.method === 'POST')
  assert.equal(offCalls.length, 1)
  assert.deepEqual(offCalls[0].body, { enabled: false })

  // 3 days ago → the actual date, never "昨晚".
  const old = new Date(now - 3 * 24 * 60 * 60 * 1000)
  state.observability.quietOrganize.lastRunAt = old.getTime()
  await h.exposed('loadObservability')()
  const dated = h.byId.get('healthQuiet').textContent
  assert.equal(dated.includes('昨晚'), false)
  assert.ok(dated.includes(`上次安静整理：${ymd(old)}`), dated)
})
