/**
 * 3210 maintenance page behaviour (2026-12-25, audit coverage gap):
 *   1. Memory inline editor: Esc / 取消 close without POST, 保存 POSTs
 *      /api/memory/update { id, content, reason: 'ui-edit' }.
 *   2. Memory delete is two-step: first click only arms (data-armed=1,
 *      "确认删除" + "取消"), second click sends the original POST, 取消 resets
 *      without a request.
 *   3. Six tabs switch panels: clicking a tab (inline onclick=showTab(...))
 *      makes exactly that panel visible and hides the other five, and updates
 *      aria-selected.
 *
 * These are BEHAVIOUR assertions over the real embedded <script> from the
 * served page: the script is executed in a vm with a tiny DOM stub (no
 * browser, no extra dependencies). The tab/panel elements mirror the static
 * HTML skeleton (data-tab / data-panel) and `showTab` is invoked with the same
 * name its inline onclick uses; the inline onclick attributes themselves are
 * also checked against the served HTML.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-3210-behavior-test-token-2026'
const TAB_NAMES = ['overview', 'memories', 'timeline', 'governance', 'maintenance', 'settings']

/* --------------------- tiny DOM stub (attributes/classes) ----------------- */

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this.nodeType = 1
    this.attrs = new Map()
    this.children = []
    this.parentNode = null
    this.listeners = new Map()
    this.className = ''
    this.textContent = ''
    this.value = ''
    this.hidden = false
    this.disabled = false
    this.title = ''
    this.type = ''
    this.rows = 0
    this.style = {}
  }
  get firstChild() { return this.children.length > 0 ? this.children[0] : null }
  setAttribute(name, value) { this.attrs.set(String(name), String(value)) }
  getAttribute(name) { return this.attrs.has(String(name)) ? this.attrs.get(String(name)) : null }
  removeAttribute(name) { this.attrs.delete(String(name)) }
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
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }
  dispatch(type, event) {
    for (const fn of this.listeners.get(type) || []) fn({ preventDefault() {}, ...(event || {}) })
  }
  click() { this.dispatch('click', {}) }
  focus() {}
  matches(selector) {
    if (selector.startsWith('.')) return String(this.className).split(/\s+/).includes(selector.slice(1))
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1)
      const eq = inner.indexOf('=')
      if (eq < 0) return this.attrs.has(inner)
      const name = inner.slice(0, eq)
      const want = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
      return this.attrs.get(name) === want
    }
    return this.tagName === String(selector).toUpperCase()
  }
  querySelectorAll(selector) {
    const out = []
    const visit = (node) => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue
        if (child.matches(selector)) out.push(child)
        visit(child)
      }
    }
    visit(this)
    return out
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

function walkElements(node, out = []) {
  if (!node || node.nodeType !== 1) return out
  out.push(node)
  for (const child of node.children) walkElements(child, out)
  return out
}

/* ------------------------- served page + VM harness ----------------------- */

const dir = mkdtempSync(join(tmpdir(), 'life-ui-3210-behavior-'))
const store = new LifeStore(':memory:')
store.addSubject('default', 'test-default')
store.ensureLifecycle('default')
const server = createLifeUiServer({
  store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN,
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const PAGE_URL = `http://127.0.0.1:${port}/`
const PAGE_HTML = await (async () => {
  try {
    const res = await fetch(PAGE_URL, { headers: { host: `127.0.0.1:${port}` } })
    assert.equal(res.status, 200)
    return await res.text()
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})()
const PAGE_SCRIPT = PAGE_HTML.slice(PAGE_HTML.indexOf('<script>') + '<script>'.length, PAGE_HTML.lastIndexOf('</script>'))

function createHarness() {
  const calls = []
  const byId = new Map()
  const elementById = (id) => {
    if (!byId.has(id)) byId.set(id, new FakeElement('div'))
    return byId.get(id)
  }
  const tabs = TAB_NAMES.map((name) => {
    const node = new FakeElement('button')
    node.setAttribute('data-tab', name)
    node.setAttribute('aria-selected', name === 'overview' ? 'true' : 'false')
    node.className = name === 'overview' ? 'tab active' : 'tab'
    return node
  })
  const panels = TAB_NAMES.map((name) => {
    const node = new FakeElement('section')
    node.setAttribute('data-panel', name)
    node.hidden = name !== 'overview'
    return node
  })
  const vizTabs = ['memories', 'timeline', 'expressions'].map((name) => {
    const node = new FakeElement('button')
    node.setAttribute('data-viz', name)
    return node
  })
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    calls.push({
      url: path, path,
      method: init.method || 'GET',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    })
    let body = { ok: true }
    if (path === '/api/status') body = { ok: true, db: '/tmp/life.db', counts: { episodes: 2 } }
    else if (path === '/api/lifecycle') body = { state: 'active', epoch: 1 }
    else if (path.startsWith('/api/memories')) {
      body = { items: [{ id: 'episode:1', role: 'user', content: '旧内容：养了一只猫', created_at: 1766000000000 }], quarantine: { diaryIds: [] } }
    } else if (path.startsWith('/api/timeline')) body = { diary: [], reflections: [], selfStates: [] }
    else if (path.startsWith('/api/expressions')) body = { expressions: [], authorizations: [] }
    else if (path === '/api/habits') {
      body = {
        ok: true, readonly: true, total: 2,
        items: [
          {
            id: 'habit:active', cue: '咖啡', action: '散步', strength: 0.5, evidenceState: 'active',
            result: { outcome: 'success', evidenceCount: 3 }, successCount: 1, failureCount: 0, correctedCount: 0,
            lastUsedAt: null,
          },
          {
            id: 'habit:guarded', cue: null, action: null, strength: 0.5, evidenceState: 'guarded',
            result: { outcome: 'success', evidenceCount: 3 }, successCount: 1, failureCount: 0, correctedCount: 0,
            lastUsedAt: null,
          },
        ],
      }
    }
    return { ok: true, status: 200, async json() { return body } }
  }
  const document = {
    getElementById: elementById,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    querySelectorAll: (selector) => {
      if (selector === '[data-tab]') return tabs
      if (selector === '[data-panel]') return panels
      if (selector === '[data-viz]') return vizTabs
      return []
    },
  }
  const sandbox = {
    document, fetch: fetchImpl, console, setTimeout, clearTimeout,
    navigator: { clipboard: { writeText: async () => {} } },
  }
  const context = vm.createContext(sandbox)
  new vm.Script(PAGE_SCRIPT, { filename: 'ui-3210-page.js' }).runInContext(context)
  return {
    calls, tabs, panels, document, byId, sandbox, context,
    exposed: (name) => vm.runInContext(name, context),
  }
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 10))
}

/* ------------------------------- behaviour ------------------------------- */

test('3210 page: memory editor Esc / 取消 send no POST; 保存 posts {id,content,reason:"ui-edit"}', async () => {
  const h = createHarness()
  await settle()
  const card = h.document.createElement('article')
  const openMemoryEditor = h.exposed('openMemoryEditor')
  assert.equal(typeof openMemoryEditor, 'function', 'openMemoryEditor must be defined by the page script')

  const postCount = () => h.calls.filter((call) => call.method === 'POST').length
  const open = () => openMemoryEditor(card, 'episode:1', '旧内容：养了一只猫')
  const editorParts = () => {
    const editor = card.querySelector('.item-editor')
    assert.ok(editor, 'openMemoryEditor must append an inline .item-editor to the card')
    const nodes = walkElements(editor)
    return {
      editor,
      textarea: nodes.find((node) => node.tagName === 'TEXTAREA'),
      save: nodes.find((node) => node.tagName === 'BUTTON' && node.textContent === '保存'),
      cancel: nodes.find((node) => node.tagName === 'BUTTON' && node.textContent === '取消'),
    }
  }

  open()
  let parts = editorParts()
  assert.ok(parts.textarea, 'editor renders a textarea')
  assert.ok(parts.save && parts.cancel, 'editor renders 保存 / 取消 buttons')
  assert.equal(parts.textarea.value, '旧内容：养了一只猫', 'textarea is pre-filled with the current content')

  // Esc closes the editor and sends no POST.
  const beforeEsc = postCount()
  parts.textarea.dispatch('keydown', { key: 'Escape' })
  assert.equal(card.querySelector('.item-editor'), null, 'Escape closes the editor')
  assert.equal(postCount(), beforeEsc, 'Escape must not POST')

  // 取消 closes the editor and sends no POST.
  open()
  parts = editorParts()
  parts.cancel.click()
  assert.equal(card.querySelector('.item-editor'), null, '取消 closes the editor')
  assert.equal(postCount(), beforeEsc, '取消 must not POST')

  // 保存 POSTs the same payload the old code sent, then closes on success.
  open()
  parts = editorParts()
  parts.textarea.value = '新内容：养了一只狗'
  parts.save.click()
  await settle()
  const updates = h.calls.filter((call) => call.path === '/api/memory/update')
  assert.equal(updates.length, 1, '保存 sends exactly one /api/memory/update')
  assert.equal(updates[0].method, 'POST')
  assert.deepEqual(updates[0].body, { id: 'episode:1', content: '新内容：养了一只狗', reason: 'ui-edit' })
  assert.equal(card.querySelector('.item-editor'), null, 'editor closes after a successful save')
})

test('3210 page: memory delete is two-step — first click arms only, second POSTs, 取消 resets', async () => {
  const h = createHarness()
  await settle()
  const deleteMemory = h.exposed('deleteMemory')
  assert.equal(typeof deleteMemory, 'function', 'deleteMemory must be defined by the page script')

  const card = h.document.createElement('article')
  const row = h.document.createElement('div')
  const button = h.document.createElement('button')
  button.textContent = '删除'
  row.appendChild(button)
  card.appendChild(row)
  const deletes = () => h.calls.filter((call) => call.path === '/api/memory/delete')

  // First click arms: label changes, cancel appears, zero requests.
  deleteMemory('episode:1', card, button)
  assert.equal(button.getAttribute('data-armed'), '1', 'first click must arm the button')
  assert.equal(button.textContent, '确认删除')
  assert.equal(deletes().length, 0, 'first click must not delete')
  const cancel = row.querySelector('.memory-delete-cancel')
  assert.ok(cancel, 'arming appends a 取消 button')
  assert.equal(cancel.textContent, '取消')

  // 取消 resets everything, still zero requests.
  cancel.click()
  assert.equal(button.getAttribute('data-armed'), null, '取消 clears data-armed')
  assert.equal(button.textContent, '删除', '取消 restores the label')
  assert.equal(row.querySelector('.memory-delete-cancel'), null, '取消 removes itself')
  assert.equal(deletes().length, 0, '取消 must not delete')

  // Second click (after re-arming) sends the original request once.
  deleteMemory('episode:1', card, button)
  deleteMemory('episode:1', card, button)
  await settle()
  assert.equal(deletes().length, 1, 'second click sends exactly one /api/memory/delete')
  assert.equal(deletes()[0].method, 'POST')
  assert.deepEqual(deletes()[0].body, { id: 'episode:1' }, 'delete payload is unchanged')
  assert.equal(button.disabled, true, 'button is disabled while the delete is in flight')
})

test('3210 page: six tabs — each tab inline onclick calls showTab, which shows only its panel', async () => {
  // Static wiring from the served HTML: every tab has data-tab + the matching
  // onclick, and every panel has data-panel.
  for (const name of TAB_NAMES) {
    assert.ok(PAGE_HTML.includes(`data-tab="${name}"`), `served HTML must have tab ${name}`)
    assert.ok(PAGE_HTML.includes(`data-panel="${name}"`), `served HTML must have panel ${name}`)
    const tabMarkup = PAGE_HTML.slice(PAGE_HTML.indexOf(`data-tab="${name}"`), PAGE_HTML.indexOf('>', PAGE_HTML.indexOf(`data-tab="${name}"`)))
    assert.ok(tabMarkup.includes(`onclick="showTab('${name}')"`), `tab ${name} must call showTab('${name}') on click`)
  }

  const h = createHarness()
  await settle()
  const showTab = h.exposed('showTab')
  assert.equal(typeof showTab, 'function', 'showTab must be defined by the page script')

  for (let index = 0; index < TAB_NAMES.length; index++) {
    const name = TAB_NAMES[index]
    showTab(name)
    await settle()
    for (let other = 0; other < TAB_NAMES.length; other++) {
      const expected = other === index
      assert.equal(h.panels[other].hidden, !expected, `panel ${TAB_NAMES[other]} hidden must be ${!expected} after showTab('${name}')`)
      assert.equal(h.tabs[other].getAttribute('aria-selected'), expected ? 'true' : 'false', `tab ${TAB_NAMES[other]} aria-selected after showTab('${name}')`)
      assert.equal(String(h.tabs[other].className).includes('active'), expected, `tab ${TAB_NAMES[other]} active class after showTab('${name}')`)
    }
  }
})

test('3210 habits: non-active rows show only clear (no wrong/missed buttons), active rows keep both', async () => {
  const h = createHarness()
  await settle()
  const T = h.exposed('T')
  await h.exposed('loadHabitShadows')()
  await settle()
  const box = h.byId.get('habitShadows')
  const rows = box.querySelectorAll('.habit-row')
  assert.equal(rows.length, 2)
  const buttonTexts = (row) => row.querySelectorAll('button').map((button) => button.textContent)
  // active row: wrong + missed + clear
  assert.deepEqual(buttonTexts(rows[0]), [T('ui.908'), T('ui.909'), T('ui.780')])
  // guarded row: placeholder label + counts + clear ONLY (design §3.4/§3.5)
  assert.equal(rows[1].children[0].textContent.includes(T('ui.905')), true)
  assert.deepEqual(buttonTexts(rows[1]), [T('ui.780')])
  assert.equal(buttonTexts(rows[1]).includes(T('ui.908')), false)
  assert.equal(buttonTexts(rows[1]).includes(T('ui.909')), false)
})
