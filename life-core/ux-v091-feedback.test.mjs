/**
 * v0.9.1 UX feedback hygiene (管理台 3210 + DSH「生命记忆」面板):
 *   - one-shot feedback (toast / raw result / armed two-step delete) does not
 *     follow the user across tabs; success toasts fade, failures stay;
 *   - copying the token gives a fading receipt and never writes "token 已复制"
 *     into the raw JSON result box;
 *   - acknowledging the 安静整理 notice hides it immediately, refreshes the
 *     overview notice, stays hidden after a reload, and the notice text stays
 *     available under 回看; the processes notice is reviewable too;
 *   - a switch that is already ON can still be turned OFF while the notice is
 *     unseen (only enabling is gated by the notice);
 *   - a failed memory read is not rendered as "这里还没有长期记忆";
 *   - the DSH panel clears its message on tab switch and fades one-shot success
 *     messages, while failures / next-step hints persist.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const CLIENT_SOURCE = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')
const UI_TOKEN = 'ux-v091-feedback-token-2026'

/* ---------------------------- 3210 page harness --------------------------- */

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
    this.checked = false
    this.style = {}
  }
  get firstChild() { return this.children.length > 0 ? this.children[0] : null }
  get childNodes() { return this.children }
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
  addEventListener() {}
  querySelectorAll() { return [] }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  let out = typeof node.textContent === 'string' ? node.textContent : ''
  for (const child of node.children ?? []) out += '\n' + textOf(child)
  return out
}

/** React-tree text (children may be a single node, a string, or an array). */
function clientTextOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(clientTextOf).join('')
  return clientTextOf(node.children)
}

let pageHtmlCache = null
async function servedPageHtml() {
  if (pageHtmlCache !== null) return pageHtmlCache
  const dir = mkdtempSync(join(tmpdir(), 'life-ux-v091-html-'))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { host: `127.0.0.1:${server.address().port}` } })
    pageHtmlCache = await res.text()
    return pageHtmlCache
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

function fakeTimers() {
  let seq = 0
  const timers = new Map()
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, ms }); return { id, unref() {} } },
    clearTimeout(handle) { if (handle && timers.has(handle.id)) timers.delete(handle.id) },
    runAll() { const all = [...timers.values()]; timers.clear(); for (const entry of all) entry.fn() },
    count() { return timers.size },
  }
}

function createPageHarness(pageHtml, routes = {}) {
  const calls = []
  const byId = new Map()
  const timers = fakeTimers()
  const elementById = (id) => {
    if (!byId.has(id)) byId.set(id, new FakeElement('div'))
    return byId.get(id)
  }
  let clipboardFails = false
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    const entry = { path, method: init.method || 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body) }
    calls.push(entry)
    const handler = routes[path] ?? routes[path.split('?')[0]]
    let body = handler ? (typeof handler === 'function' ? handler(entry) : handler) : { ok: true }
    const status = body && body.__status ? body.__status : 200
    return { ok: status < 400, status, async json() { return body } }
  }
  const script = pageHtml.slice(pageHtml.indexOf('<script>') + '<script>'.length, pageHtml.lastIndexOf('</script>'))
  const sandbox = {
    document: {
      getElementById: elementById,
      createElement: (tag) => new FakeElement(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      querySelectorAll: () => [],
    },
    fetch: fetchImpl, console,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    navigator: { clipboard: { writeText: async () => { if (clipboardFails) throw new Error('denied') } } },
  }
  const context = vm.createContext(sandbox)
  new vm.Script(script, { filename: 'ui-ux-v091-page.js' }).runInContext(context)
  return {
    calls, byId, elementById, timers, context,
    failClipboard() { clipboardFails = true },
    exposed: (name) => vm.runInContext(name, context),
  }
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 15))
}

/* -------------------------------- 3210 tests ------------------------------ */

test('ux-v091 3210: switching tabs clears one-shot toast + raw result and disarms a half-done delete', async () => {
  const page = await servedPageHtml()
  const h = createPageHarness(page, {
    '/api/settings': { ok: true, quietOrganize: { enabled: false, noticeSeen: false }, turnTail: { mode: 'silent' }, embed: { enabled: true } },
    '/api/observability': { ok: true, embed: {}, quietOrganize: {}, sleep: {}, processes: {}, heartbeat: {}, usageSignal: {}, goals: { items: [] } },
    '/api/processes/status': { ok: true, switches: { processes: false, heartbeat: false, usedWriteback: false }, notice: { seen: false }, processes: [] },
    '/api/habit-shadows': { items: [] },
  })
  await settle()

  h.exposed('flash')('失败：boom', 'danger')
  h.elementById('out').textContent = '{"old":true}'
  assert.equal(h.elementById('flash').hidden, false)
  h.exposed('showTab')('settings')
  await settle()
  assert.equal(h.elementById('flash').hidden, true, 'toast from the previous tab must not linger')
  assert.equal(h.elementById('flash').textContent, '')
  assert.equal(h.elementById('out').textContent, '（操作结果会显示在这里）', 'raw result from the previous tab must be reset')

  // Arm the two-step delete on 维护, then leave the tab: it disarms.
  h.elementById('delConfirm').value = 'DELETE'
  h.elementById('dAuth').value = 'auth-1'
  h.elementById('dSession').value = 'session:s'
  h.elementById('dEpoch').value = '1'
  h.elementById('delBtn').textContent = '删除'
  const postsBefore = h.calls.filter((c) => c.method === 'POST' && c.path === '/api/delete-inventory').length
  h.exposed('del')()
  assert.equal(h.elementById('delBtn').textContent, '确认删除（不可撤销）')
  assert.equal(h.calls.filter((c) => c.method === 'POST' && c.path === '/api/delete-inventory').length, postsBefore, 'first click must not delete')
  h.exposed('showTab')('overview')
  await settle()
  assert.equal(h.elementById('delBtn').textContent, '删除', 'leaving 维护 must reset the armed delete button')
  h.exposed('showTab')('maintenance')
  await settle()
  h.exposed('del')()
  assert.equal(h.calls.filter((c) => c.method === 'POST' && c.path === '/api/delete-inventory').length, postsBefore, 'after the reset, one click must only re-arm (not delete)')
})

test('ux-v091 3210: copy-token gives a fading receipt, never lands in the raw JSON box', async () => {
  const page = await servedPageHtml()
  const h = createPageHarness(page)
  await settle()

  await h.exposed('copyToken')()
  await settle()
  assert.match(h.elementById('flash').textContent, /token 已复制/)
  assert.equal(h.elementById('flash').hidden, false)
  assert.equal(h.elementById('flash').className, 'flash flash-ok')
  assert.equal(String(h.elementById('out').textContent).includes('token 已复制'), false, 'the token receipt must not pollute the raw result box')
  assert.equal(h.timers.count() > 0, true, 'the success toast schedules its own dismissal')
  h.timers.runAll()
  assert.equal(h.elementById('flash').hidden, true, 'success toast fades out on its own')

  h.failClipboard()
  await h.exposed('copyToken')()
  await settle()
  assert.match(h.elementById('flash').textContent, /自动复制失败/)
  assert.equal(h.elementById('flash').hidden, false)
  h.timers.runAll()
  assert.equal(h.elementById('flash').hidden, false, 'a failure receipt stays until the user acts on it')
})

test('ux-v091 3210: quiet notice is an explicit enable action, stays gone after reload, and remains reviewable', async () => {
  const page = await servedPageHtml()
  assert.ok(page.includes('id="quietNoticeArchive"'), 'the quiet-organize notice must stay reviewable after acknowledgement')
  assert.ok(page.includes('id="processesNoticeArchive"'), 'the inference notice must stay reviewable after acknowledgement')
  assert.match(page, /回看「安静整理」知情告知/)
  assert.match(page, /回看「关于我的推断」告知/)
  assert.match(page, /onclick="enableQuietOrganize\(\)">开启安静整理</, 'the quiet notice button must state what it does (enable)')
  assert.equal(page.includes('点「我知道了」只记下你已读过'), false, 'the old misleading hint must be gone')

  let acked = false
  let enabled = true
  let quietFailed = true
  const h = createPageHarness(page, {
    '/api/settings': () => ({ ok: true, quietOrganize: { enabled, noticeSeen: acked }, turnTail: { mode: 'silent' }, embed: { enabled: true } }),
    '/api/observability': () => ({
      ok: true, embed: {},
      quietOrganize: { enabled, lastStatus: quietFailed ? 'failed' : null },
      sleep: { noticeSeen: acked, receipt: null }, processes: {}, heartbeat: {},
      usageSignal: {}, goals: { items: [] },
    }),
    '/api/processes/status': () => ({ ok: true, switches: { processes: false, heartbeat: false, usedWriteback: false }, notice: { seen: acked }, processes: [] }),
    '/api/habit-shadows': { items: [] },
    '/api/settings/quiet-organize': (entry) => {
      enabled = entry.body.enabled === true
      if (entry.body.acknowledgeNotice === true) acked = true
      return { ok: true, enabled, noticeSeen: acked }
    },
  })
  await settle()

  await h.exposed('refreshSettings')()
  await settle()
  assert.equal(h.elementById('quietNotice').hidden, false, 'unacknowledged quiet notice is visible')
  assert.equal(h.elementById('quietNoticeArchive').hidden, true, 'the review fold stays out of the way while the notice is on screen')
  assert.equal(h.elementById('quietEnabled').checked, true)
  assert.equal(h.elementById('quietEnabled').disabled, false, 'an already-on switch must stay turn-off-able before acknowledgement')
  assert.equal(h.elementById('processesNoticeArchive').hidden, true)
  await h.exposed('loadObservability')()
  await settle()
  assert.equal(h.elementById('healthNotice').hidden, false, 'overview notice is visible before acknowledgement')
  assert.equal(h.elementById('healthQuiet').hidden, false, 'overview quiet row is visible while last run failed')

  await h.exposed('enableQuietOrganize')()
  await settle()
  const enablePosts = h.calls.filter((c) => c.path === '/api/settings/quiet-organize')
  assert.equal(enablePosts.length, 1, '开启安静整理 posts exactly once')
  assert.deepEqual(enablePosts[0].body, { enabled: true, acknowledgeNotice: true }, 'the notice button must enable and acknowledge in one step')
  assert.equal(h.elementById('quietNotice').hidden, true, '点「开启安静整理」后告知条立即消失')
  assert.equal(h.elementById('quietNoticeArchive').hidden, false, 'after acknowledgement the notice text is reachable under 回看')
  assert.equal(h.elementById('quietEnabled').disabled, false, 'after acknowledgement the switch is usable')
  assert.equal(h.calls.some((c) => c.path === '/api/observability'), true, 'acknowledging refreshes the overview observability summary')
  await h.exposed('loadObservability')()
  await settle()
  assert.equal(h.elementById('healthNotice').hidden, true, 'overview notice reflects the acknowledgement without a reload')

  // Re-open the settings tab: the notice stays hidden, the status line says 已确认.
  await h.exposed('refreshSettings')()
  await settle()
  assert.equal(h.elementById('quietNotice').hidden, true, 'reopening the tab must not show the acknowledged notice again')
  assert.equal(h.elementById('quietNoticeArchive').hidden, false, 'the acknowledged notice text is still reachable under 回看')
  assert.equal(h.elementById('processesNoticeArchive').hidden, false)
  assert.match(h.elementById('quietStatus').textContent, /已开启/)

  // Overview "直接关" must clear the overview row immediately (not on next reload).
  quietFailed = false
  await h.exposed('quietOffFromNotice')()
  await settle()
  assert.equal(enabled, false)
  const offPosts = h.calls.filter((c) => c.path === '/api/settings/quiet-organize')
  assert.deepEqual(offPosts[offPosts.length - 1].body, { enabled: false }, '一键关闭 must not acknowledge the notice')
  assert.equal(h.elementById('healthQuiet').hidden, true, '直接关 from the overview clears the row right away')
  await h.exposed('refreshSettings')()
  await settle()
  assert.equal(h.elementById('quietNotice').hidden, true, 'turning it off also hides the notice')
  assert.equal(h.elementById('quietNoticeArchive').hidden, false, 'the acknowledged notice stays reviewable while switched off')
  assert.equal(h.elementById('quietEnabled').disabled, false, 'once acknowledged, the switch stays usable even while off')
})

test('ux-v091 3210: an unseen quiet notice gates only enabling; 一键关闭 never acknowledges it', async () => {
  const page = await servedPageHtml()
  let acked = false
  let enabled = false
  const h = createPageHarness(page, {
    '/api/settings': () => ({ ok: true, quietOrganize: { enabled, noticeSeen: acked }, turnTail: { mode: 'silent' }, embed: { enabled: true } }),
    '/api/observability': () => ({
      ok: true, embed: {}, quietOrganize: { enabled },
      sleep: { noticeSeen: acked, receipt: null }, processes: {}, heartbeat: {},
      usageSignal: {}, goals: { items: [] },
    }),
    '/api/processes/status': () => ({ ok: true, switches: { processes: false, heartbeat: false, usedWriteback: false }, notice: { seen: false }, processes: [] }),
    '/api/habit-shadows': { items: [] },
    '/api/settings/quiet-organize': (entry) => {
      enabled = entry.body.enabled === true
      if (entry.body.acknowledgeNotice === true) acked = true
      return { ok: true, enabled, noticeSeen: acked }
    },
  })
  await settle()
  await h.exposed('refreshSettings')()
  await settle()
  assert.equal(h.elementById('quietNotice').hidden, false, 'the notice is shown while unseen even when quiet organize is off')
  assert.equal(h.elementById('quietEnabled').checked, false)
  assert.equal(h.elementById('quietEnabled').disabled, true, 'turning it ON is gated by the unseen notice')

  await h.exposed('quietOffFromNotice')()
  await settle()
  let posts = h.calls.filter((c) => c.path === '/api/settings/quiet-organize')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { enabled: false }, '一键关闭 must not acknowledge the notice')
  assert.equal(acked, false)
  await h.exposed('refreshSettings')()
  await settle()
  assert.equal(h.elementById('quietNotice').hidden, false, 'the notice must still be shown after 一键关闭')
  assert.equal(h.elementById('quietEnabled').disabled, true, 'the switch stays gated while the notice is unseen')

  await h.exposed('enableQuietOrganize')()
  await settle()
  posts = h.calls.filter((c) => c.path === '/api/settings/quiet-organize')
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].body, { enabled: true, acknowledgeNotice: true }, 'enabling from the notice acknowledges it in the same request')
  assert.equal(acked, true)
  assert.equal(h.elementById('quietNotice').hidden, true)
  assert.equal(h.elementById('quietNoticeArchive').hidden, false)
  assert.equal(h.elementById('quietEnabled').checked, true)
  assert.equal(h.elementById('quietEnabled').disabled, false)
})

test('ux-v091 3210: a switch that is already on stays operable while the notice is unseen; only enabling is gated', async () => {
  const page = await servedPageHtml()
  let switches = { processes: true, heartbeat: true, usedWriteback: false }
  const h = createPageHarness(page, {
    '/api/processes/status': () => ({ ok: true, switches, notice: { seen: false }, processes: [] }),
    '/api/settings/processes': { ok: true },
  })
  await settle()
  await h.exposed('refreshProcessSettings')()
  await settle()
  assert.equal(h.elementById('processesEnabled').checked, true)
  assert.equal(h.elementById('processesEnabled').disabled, false, 'an enabled switch must be turn-off-able before the notice is acknowledged')
  assert.equal(h.elementById('heartbeatEnabled').disabled, false)

  switches = { processes: false, heartbeat: false, usedWriteback: false }
  await h.exposed('refreshProcessSettings')()
  await settle()
  assert.equal(h.elementById('processesEnabled').disabled, true, 'turning it ON still requires the notice')
  assert.equal(h.elementById('heartbeatEnabled').disabled, true)
})

test('ux-v091 3210: a failed memory read is not rendered as "这里还没有长期记忆"', async () => {
  const page = await servedPageHtml()
  const h = createPageHarness(page, {
    '/api/memory-entries': { __status: 500, ok: false, error: 'db is locked', code: 'DB_BUSY' },
    '/api/memories': { __status: 500, ok: false, error: 'db is locked', code: 'DB_BUSY' },
  })
  await settle()
  h.elementById('entryFilter').value = 'all'
  await h.exposed('loadEntries')()
  await settle()
  const emptyText = textOf(h.elementById('entryEmpty'))
  assert.match(emptyText, /加载失败：/)
  assert.equal(emptyText.includes('这里还没有长期记忆'), false, 'a read failure must not masquerade as an empty state')
})

/* --------------------------- DSH panel harness (vm) ----------------------- */

function createClientUi({ component = 'page', initialToken = '', fetchImpl, timers }) {
  const storage = new Map()
  if (initialToken) storage.set('dsh-life-ui-token', initialToken)
  const windowStub = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    prompt: () => null,
  }
  let entry = null
  windowStub.__ModuleLoader__ = { load: (value) => { entry = value } }
  const documentStub = { createElement: () => ({ click() {}, set href(_) {}, set download(_) {} }) }
  const sandbox = {
    window: windowStub, fetch: fetchImpl, document: documentStub, console, URL, Blob: globalThis.Blob,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'dsh-life-bundle/client.js' })
  assert.equal(entry.id, '@local/dsh-life-bundle')

  const states = []
  const effects = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: { ...(props ?? {}) } }
      if (children.length === 1) node.children = children[0]
      else if (children.length > 1) node.children = children
      return node
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }
      return [states[index], set]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = effects[index]
      const changed = !previous || !deps || !previous.deps
        || deps.length !== previous.deps.length || deps.some((dep, i) => dep !== previous.deps[i])
      if (changed) effects[index] = { deps, fn, run: true }
      else effects[index] = { deps, fn, run: false }
    },
  }
  const captured = {}
  const panelModule = entry.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error('unexpected require: ' + specifier)
  })
  panelModule.apply({
    slots: {
      inject: (_name, callback) => callback(),
      register(meta, component2) {
        if (meta.name === 'main') captured.page = component2
        if (meta.name === 'sidebar.panellist') captured.sidebar = component2
        if (meta.name === 'settings.section') captured.settings = component2
        if (meta.name === 'plugins.bundle.config') captured.bundle = component2
        return () => {}
      },
    },
    layout: { selectPanel() {} },
  })
  const target = component === 'settings' ? captured.settings : captured.page
  assert.equal(typeof target, 'function')

  const flushEffects = async () => {
    for (const effect of effects) {
      if (effect && effect.run) { effect.run = false; await effect.fn() }
    }
  }
  const settleClient = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)) }
  const render = () => { cursor = 0; return target() }
  let tree = null
  const ui = {
    storage,
    get tree() { return tree },
    async pump() {
      for (let round = 0; round < 3; round++) {
        tree = render()
        await flushEffects()
        await settleClient()
      }
      tree = render()
      await flushEffects()
      await settleClient()
      tree = render()
      return tree
    },
    findInput(placeholderPart) {
      return walkNodes(tree).find((node) => node.type === 'input' && String(node.props.placeholder ?? '').includes(placeholderPart))
    },
    findButton(label) {
      return walkNodes(tree).find((node) => node.type === 'button' && clientTextOf(node).includes(label))
    },
    text() { return clientTextOf(tree) },
  }
  return ui
}

function walkNodes(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) walkNodes(item, out); return out }
  if (node.type) out.push(node)
  walkNodes(node.children, out)
  return out
}

function clientBodies(path, state) {
  if (path === '/api/pair') {
    if (state.pairForbidden) return { __status: 403, code: 'UI_PAIR_FORBIDDEN', error: 'pair forbidden' }
    return { token: 'auto-paired-token-1234567890' }
  }
  if (path === '/api/status') return { ok: true, db: '/tmp/life.db', counts: { episodes: 0 } }
  if (path === '/api/lifecycle') return { state: 'active', epoch: 1 }
  if (path.startsWith('/api/timeline')) return { diary: [], reflections: [], selfStates: [], items: [], total: 0 }
  if (path.startsWith('/api/memories')) return { total: 0, items: [], quarantine: { diaryIds: [], count: 0 } }
  if (path.startsWith('/api/candidates')) return { total: 0, items: [] }
  if (path === '/api/extras') return { prospective: [], decisions: [], sandbox: [], habits: [], audit: [] }
  if (path.startsWith('/api/expressions')) return { expressions: [], authorizations: [], counts: { expressions: 0, authorizations: 0 } }
  if (path === '/api/settings') return { ok: true, quietOrganize: { enabled: false, noticeSeen: false }, turnTail: { mode: 'silent' }, embed: { enabled: true } }
  if (path === '/api/observability') return { ok: true, embed: {}, quietOrganize: {}, sleep: {}, processes: {}, heartbeat: {}, usageSignal: {}, goals: { items: [] }, turnTail: { mode: 'silent' } }
  return { ok: true }
}

function clientFetch(state, calls = []) {
  return async (url, init = {}) => {
    const path = String(url).replace('http://127.0.0.1:3210', '')
    const body = clientBodies(path, state)
    calls.push({ path, body: init.body ? JSON.parse(init.body) : undefined })
    const status = body && body.__status ? body.__status : 200
    return { ok: status < 400, status, async json() { return body } }
  }
}

test('ux-v091 DSH: success message fades on its own; failure / next-step hint stays', async () => {
  const timers = fakeTimers()
  const state = { pairForbidden: false }
  const ui = createClientUi({ timers, fetchImpl: clientFetch(state) })
  await ui.pump()
  assert.match(ui.text(), /已自动配对并连接本地 life 服务/)
  assert.ok(timers.count() > 0, 'a one-shot success message schedules its own dismissal')
  timers.runAll()
  await ui.pump()
  assert.equal(ui.text().includes('已自动配对并连接本地 life 服务'), false, 'auto-pair success message must not stay forever')
  assert.match(ui.text(), /已配对/)

  // Manual path: a refusal hint must persist (not fade) until the user fixes it.
  const timers2 = fakeTimers()
  const ui2 = createClientUi({ timers: timers2, fetchImpl: clientFetch({ pairForbidden: true }) })
  await ui2.pump()
  assert.match(ui2.text(), /自动配对未成功/)
  timers2.runAll()
  await ui2.pump()
  assert.match(ui2.text(), /自动配对未成功/, 'a failure / next-step message must stay until the user acts')
})

test('ux-v091 DSH: switching tabs clears the message left by the previous tab', async () => {
  const timers = fakeTimers()
  const ui = createClientUi({ timers, fetchImpl: clientFetch({}) })
  await ui.pump()
  assert.match(ui.text(), /已自动配对并连接本地 life 服务/)
  // Switch to 记忆: the old message must not follow the user to the new tab.
  const memoriesTab = walkNodes(ui.tree).find((node) => node.type === 'button' && clientTextOf(node).includes('记忆') && clientTextOf(node).includes('≡'))
  assert.ok(memoriesTab, 'the 记忆 nav entry must exist')
  memoriesTab.props.onClick()
  await ui.pump()
  assert.equal(ui.text().includes('已自动配对并连接本地 life 服务'), false, 'the previous tab message must be cleared on tab switch')
  assert.match(ui.text(), /已配对/)
})

test('ux-v091 DSH settings card: 已保存服务地址 fades out', async () => {
  const timers = fakeTimers()
  const ui = createClientUi({ component: 'settings', timers, fetchImpl: clientFetch({ pairForbidden: true }) })
  await ui.pump()
  await ui.findButton('保存地址').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /已保存本地服务地址/)
  timers.runAll()
  await ui.pump()
  assert.equal(ui.text().includes('已保存本地服务地址'), false, 'settings-card success note must fade out')
})
