/**
 * Shared tiny DOM + vm harness for 3210 page behaviour tests (no browser, no
 * extra dependencies). It serves the REAL embedded <script> from the page and
 * gives it a minimal DOM: attributes, class names, children, registered event
 * listeners (so keyboard events can really be dispatched), focus tracking,
 * FileReader (for the import preview path), and a route-driven fetch stub.
 *
 * Audit v1.0 UX P2-12: the three keyboard main paths are asserted by driving
 * this harness (dispatch keydown / click, read focus + requests), not by
 * grepping the page source for wiring tokens.
 */
import vm from 'node:vm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

export const UI_TOKEN = 'ui-dom-harness-token-2026'

export class FakeElement {
  constructor(tag = 'div', doc = null) {
    this.tagName = String(tag).toUpperCase()
    this.nodeType = 1
    this.id = ''
    this.htmlFor = ''
    this.textContent = ''
    this.className = ''
    this.hidden = false
    this.disabled = false
    this.value = ''
    this.files = null
    this.rows = 0
    this.maxLength = 0
    this.style = {}
    this.attributes = {}
    this.children = []
    this.parentNode = null
    this.focused = false
    this.ownerDocument = doc
    this.listeners = new Map()
  }
  get firstChild() { return this.children.length > 0 ? this.children[0] : null }
  get childNodes() { return this.children }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null }
  removeAttribute(name) { delete this.attributes[name] }
  appendChild(child) {
    if (child && child.parentNode) child.parentNode.removeChild(child)
    if (child) child.parentNode = this
    this.children.push(child)
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) { this.children.splice(index, 1); if (child) child.parentNode = null }
    return child
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }
  dispatch(type, event = {}) {
    const evt = Object.assign({
      type, currentTarget: this, target: this, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
    }, event)
    for (const fn of this.listeners.get(type) || []) fn(evt)
    return evt
  }
  click() { return this.dispatch('click', {}) }
  focus() {
    this.focused = true
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
  get offsetParent() { return {} }
  querySelectorAll() { return [] }
  querySelector() { return null }
}

export function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  let out = node.textContent === undefined || node.textContent === null ? '' : String(node.textContent)
  for (const child of node.children || []) out += textOf(child)
  return out
}

export function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (node.nodeType === 1 && predicate(node)) out.push(node)
  for (const child of node.children || []) findAll(child, predicate, out)
  return out
}

export function findOne(node, predicate) {
  return findAll(node, predicate)[0] || null
}

/** Text a user actually sees: collapsed <details> bodies are excluded. */
export function visibleTextOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleTextOf).join('')
  if (node.tagName === 'DETAILS') return ''
  let out = node.textContent === undefined || node.textContent === null ? '' : String(node.textContent)
  for (const child of node.children || []) out += visibleTextOf(child)
  return out
}

/** Flush the promise chains started by page handlers (fetch stub is sync). */
export async function settle() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  for (let i = 0; i < 16; i += 1) await Promise.resolve()
}

export function scriptOf(html) {
  return html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'))
}

/**
 * Start a real life-ui server on a temp db, fetch the served page once, and
 * keep the server open until the test ends (so tests can also call the real
 * HTTP endpoints against the same store). `lifecycle` tests can poke
 * `server.store` / `dir` directly.
 */
export async function servePage(t, { docsEnabled = true } = {}) {
  const saved = process.env.LIFE_DOCS_ENABLED
  if (docsEnabled) process.env.LIFE_DOCS_ENABLED = '1'
  t.after(() => { if (saved === undefined) delete process.env.LIFE_DOCS_ENABLED; else process.env.LIFE_DOCS_ENABLED = saved })
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-dom-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const html = await (await fetch(`${base}/`)).text()
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  return { html, base, store, dir, dbPath, call }
}

const DEFAULT_TABS = ['overview', 'memories', 'timeline', 'governance', 'maintenance', 'settings', 'docs', 'graph']

/**
 * Run the real page script in a vm. `routes` maps a request path (or path
 * prefix) to the JSON body to answer with; values may be functions
 * ({url, method, body}) => body. Unmatched requests answer {ok:true}.
 */
export function makeHarness(html, routes = {}) {
  const calls = []
  const tabNames = DEFAULT_TABS.slice()
  const tabs = tabNames.map((name) => {
    const node = new FakeElement('button')
    node.setAttribute('data-tab', name)
    node.setAttribute('id', `tab-${name}`)
    node.setAttribute('aria-controls', `panel-${name}`)
    node.setAttribute('aria-selected', name === 'overview' ? 'true' : 'false')
    node.setAttribute('tabindex', name === 'overview' ? '0' : '-1')
    return node
  })
  const panels = tabNames.map((name) => {
    const node = new FakeElement('section')
    node.setAttribute('data-panel', name)
    node.hidden = name !== 'overview'
    return node
  })
  const byId = new Map()
  const elementById = (id) => {
    if (!byId.has(id)) {
      const node = new FakeElement('div', doc)
      node.id = id
      byId.set(id, node)
    }
    return byId.get(id)
  }
  const doc = {
    documentElement: { lang: 'zh-CN' },
    activeElement: null,
    getElementById: elementById,
    createElement: (tag) => new FakeElement(tag, doc),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    querySelectorAll(selector) {
      if (selector === '[data-tab]' || selector === '.main-tabs [role="tab"]') return tabs
      if (selector === '[data-panel]') return panels
      return []
    },
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    },
    dispatch(type, event = {}) {
      const evt = Object.assign({
        type, currentTarget: this, target: this, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
      }, event)
      for (const fn of this.listeners.get(type) || []) fn(evt)
      return evt
    },
  }
  for (const node of tabs.concat(panels)) node.ownerDocument = doc
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    const method = (init && init.method) || 'GET'
    const body = init && init.body ? JSON.parse(init.body) : undefined
    calls.push({ url: path, method, body })
    const bare = path.split('?')[0]
    let data = null
    for (const key of Object.keys(routes)) {
      if (path === key || bare === key) {
        const route = routes[key]
        data = typeof route === 'function' ? route({ url: path, method, body }) : route
        break
      }
    }
    if (data === null) {
      // Safe shapes for the two calls the page makes at boot, so a harness with
      // no explicit route does not log a renderStatus failure on every test.
      if (bare === '/api/status') data = { ok: true, db: '(test)', counts: {} }
      else if (bare === '/api/lifecycle') data = { state: 'active', epoch: 1 }
      else data = { ok: true }
    }
    if (data && data.__httpStatus) return { ok: false, status: data.__httpStatus, async json() { return data.body || {} } }
    return { ok: true, status: 200, async json() { return data } }
  }
  const sandbox = {
    document: doc,
    fetch: fetchImpl,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
    location: { reload() {} },
    FileReader: class {
      readAsText(file) {
        this.result = file && file.__text !== undefined ? file.__text : '{}'
        if (typeof this.onload === 'function') this.onload()
      }
    },
    __tabs: tabs,
    __panels: panels,
    __doc: doc,
  }
  const context = vm.createContext(sandbox)
  new vm.Script(scriptOf(html), { filename: 'ui-page.js' }).runInContext(context)
  return { context, tabs, panels, doc, byId, calls, elementById }
}
