/**
 * UI redo (Mnemon-shaped): the life UI is a full DSH sidebar PAGE
 * (`main` slot keyed by the panel id + `sidebar.panellist` entry), while
 * `settings.section` / `plugins.bundle.config` only carry a compact pairing
 * settings card. These tests stay entirely client-side (source + a tiny hooks
 * harness); they never start the UI server and never touch ~/.dsh/life.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')
const UI_BASE = 'http://127.0.0.1:3210'

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}
function walk(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out }
  if (node.type) out.push(node)
  walk(node.children, out)
  return out
}

/** Load the client bundle source (no server, no network) and return the entry. */
function loadEntry(storage) {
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
    window: windowStub, document: documentStub, console, URL, Blob: globalThis.Blob, setTimeout, clearTimeout,
    fetch: async () => ({ ok: true, status: 200, async json() { return {} } }),
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'dsh-life-bundle/client.js' })
  assert.equal(entry.id, '@local/dsh-life-bundle')
  return entry
}

/** Registration-only pass: capture every slot registration and disposer. */
function registerAll(entry) {
  const records = []
  const unregistered = []
  const layoutCalls = []
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: { ...(props ?? {}) } }
      if (children.length === 1) node.children = children[0]
      else if (children.length > 1) node.children = children
      return node
    },
  }
  const panelModule = entry.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error('unexpected require: ' + specifier)
  })
  const dispose = panelModule.apply({
    slots: {
      inject: (_name, callback) => callback(),
      register(meta, component) {
        records.push({ meta, component })
        return () => { unregistered.push((meta.name || '') + ':' + (meta.id || meta.key || '')) }
      },
    },
    layout: { selectPanel(id) { layoutCalls.push(id) } },
  })
  return { records, unregistered, layoutCalls, dispose, panelModule }
}

/** Full page/settings component mount with a tiny React hooks harness. */
function createUi({ component = 'page', initialToken = '', fetchImpl } = {}) {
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
    window: windowStub, fetch: fetchImpl, document: documentStub, console, URL, Blob: globalThis.Blob, setTimeout, clearTimeout,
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
  const layoutCalls = []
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
    layout: { selectPanel: (id) => { layoutCalls.push(id) } },
  })
  const target = component === 'settings' ? captured.settings : (component === 'bundle' ? captured.bundle : captured.page)
  assert.equal(typeof target, 'function', component + ' component must be registered')
  assert.equal(typeof captured.sidebar, 'function', 'sidebar entry must be registered')

  const flushEffects = async () => {
    for (const effect of effects) {
      if (effect && effect.run) { effect.run = false; await effect.fn() }
    }
  }
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)) }
  const render = () => { cursor = 0; return target() }
  let tree = null
  return {
    storage,
    layoutCalls,
    get tree() { return tree },
    async pump() {
      for (let round = 0; round < 3; round++) {
        tree = render()
        await flushEffects()
        await settle()
      }
      tree = render()
      await flushEffects()
      await settle()
      tree = render()
      return tree
    },
    async mount() { return this.pump() },
    findInput(placeholderPart) {
      return walk(tree).find((node) => node.type === 'input' && String(node.props.placeholder ?? '').includes(placeholderPart))
    },
    findButton(label) {
      return walk(tree).find((node) => node.type === 'button' && textOf(node).includes(label))
    },
    text() { return textOf(tree) },
  }
}

function emptyBodies(path) {
  if (path === '/api/status') return { db: '/tmp/life.db', counts: { episodes: 0 } }
  if (path === '/api/lifecycle') return { state: 'active', epoch: 1 }
  if (path.startsWith('/api/memories')) return { total: 0, items: [], quarantine: { diaryIds: [], count: 0 } }
  if (path.startsWith('/api/candidates')) return { total: 0, items: [] }
  if (path.startsWith('/api/timeline')) return { diary: [], reflections: [], selfStates: [] }
  if (path === '/api/extras') return { prospective: [], decisions: [], sandbox: [], habits: [], audit: [] }
  if (path.startsWith('/api/expressions')) return { expressions: [], authorizations: [], counts: { expressions: 0, authorizations: 0 } }
  return { ok: true }
}
function recordingFetch(calls, bodies) {
  return async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ url, path, init, body: init.body ? JSON.parse(init.body) : undefined })
    const body = bodies ? bodies(path) : emptyBodies(path)
    return { ok: true, status: 200, async json() { return body } }
  }
}

test('registration: full page on main + sidebar.panellist, compact settings on settings.section and plugins.bundle.config', () => {
  const entry = loadEntry(new Map())
  const { records, unregistered, dispose } = registerAll(entry)
  const byName = (name) => records.filter((record) => record.meta.name === name)

  const sidebars = byName('sidebar.panellist')
  assert.equal(sidebars.length, 1)
  const side = sidebars[0]
  assert.equal(side.meta.id, 'life-memory')
  assert.equal(typeof side.meta.label === 'function' ? side.meta.label() : side.meta.label, '生命记忆')
  assert.ok(Number(side.meta.order) >= 30 && Number(side.meta.order) <= 40, 'order sits next to the Mnemon entries (30/31)')
  assert.equal(typeof side.component, 'function')

  const mains = byName('main')
  assert.equal(mains.length, 1)
  assert.equal(mains[0].meta.key, side.meta.id, 'main key must equal the sidebar panel id')
  assert.equal(typeof mains[0].component, 'function')

  const settings = byName('settings.section')
  assert.equal(settings.length, 1)
  assert.equal(settings[0].meta.id, 'life-memory')
  assert.equal(settings[0].meta.label, '生命记忆')
  assert.equal(typeof settings[0].component, 'function')
  assert.notEqual(settings[0].component, mains[0].component, 'settings.section must not receive the full data page')

  const bundles = byName('plugins.bundle.config')
  assert.equal(bundles.length, 1)
  assert.equal(bundles[0].meta.key, '@local/dsh-life-bundle')
  assert.equal(bundles[0].component, settings[0].component, 'plugin page and settings section share the same compact card')

  // The sidebar icon is an offline inline SVG (no external asset, inherits currentColor).
  const icon = side.component({ size: 18 })
  const iconNodes = walk(icon)
  assert.ok(iconNodes.some((node) => node.type === 'svg'), 'sidebar entry renders an inline SVG icon')
  const iconJson = JSON.stringify(icon)
  assert.equal(iconJson.includes('http://'), false)
  assert.equal(iconJson.includes('https://'), false)

  // apply() hands back a disposer that removes every registration.
  assert.equal(typeof dispose, 'function')
  dispose()
  for (const name of ['main', 'sidebar.panellist', 'settings.section', 'plugins.bundle.config']) {
    assert.ok(unregistered.some((entryId) => entryId.startsWith(name + ':')), `${name} must be unregistered on dispose`)
  }
})

test('settings card is compact: address + pairing + entry only, no data panels and no data reads', async () => {
  const calls = []
  const ui = createUi({ component: 'settings', initialToken: 'settings-paired-token-123456', fetchImpl: recordingFetch(calls) })
  await ui.mount()
  const text = ui.text()

  // The compact card exists and shows the default loopback address.
  assert.match(text, /本地服务地址/)
  assert.match(text, /配对本地服务/)
  assert.match(text, /显示方式/)
  assert.match(text, /打开生命记忆/)
  assert.equal(ui.findInput('本地服务地址').props.value, 'http://127.0.0.1:3210')
  assert.match(text, /已配对/)

  // No data panels / tables / governance / backup forms leak into settings.
  for (const forbidden of ['经历 episodes', '删除回执（三栏）', '生成 owner 授权', '主体表达≠用户授权', '加载更多', '刷新时间线', '刷新候选', '执行删除', '恢复包', '自状态摘要']) {
    assert.equal(text.includes(forbidden), false, `settings card must not contain data panel text: ${forbidden}`)
  }

  // Settings only reads status + lifecycle (to show the connection state), never data feeds.
  assert.ok(calls.some((call) => call.path === '/api/status'))
  for (const call of calls) {
    assert.ok(call.path === '/api/status' || call.path === '/api/lifecycle', `settings must not read ${call.path}`)
    assert.equal(call.init.headers['x-life-ui-token'], 'settings-paired-token-123456')
  }

  // "打开生命记忆" asks the DSH layout to select the sidebar page.
  ui.findButton('打开生命记忆').props.onClick()
  assert.deepEqual(ui.layoutCalls, ['life-memory'])
})

test('settings card pairs/unpairs, rejects non-loopback addresses and keeps status honest', async () => {
  const calls = []
  const ui = createUi({ component: 'settings', fetchImpl: recordingFetch(calls) })
  await ui.mount()
  assert.match(ui.text(), /未配对/)
  assert.match(ui.text(), /自动配对/)
  assert.equal(calls.length, 1, 'an unpaired settings card only asks /api/pair')
  assert.equal(calls[0].path, '/api/pair')
  assert.equal(calls[0].init.headers, undefined)
  calls.length = 0

  // Non-loopback address is refused locally (only 127.0.0.1 / localhost).
  ui.findInput('本地服务地址').props.onChange({ target: { value: 'http://evil.example:3210' } })
  await ui.pump()
  ui.findButton('保存地址').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /只接受本机回环地址/)
  assert.equal(ui.storage.get('dsh-life-ui-base'), undefined)

  // Pairing stores the token and connects with the token header.
  ui.findInput('本地能力 token').props.onChange({ target: { value: 'settings-token-1234567890' } })
  await ui.pump()
  await ui.findButton('配对并连接').props.onClick()
  await ui.pump()
  assert.equal(ui.storage.get('dsh-life-ui-token'), 'settings-token-1234567890')
  assert.match(ui.text(), /已配对/)
  assert.ok(calls.some((call) => call.path === '/api/status'))
  assert.ok(calls.some((call) => call.path === '/api/lifecycle'))
  for (const call of calls) assert.equal(call.init.headers['x-life-ui-token'], 'settings-token-1234567890')

  // Unpair clears the browser token.
  await ui.findButton('解除配对').props.onClick()
  await ui.pump()
  assert.equal(ui.storage.has('dsh-life-ui-token'), false)
})

test('full page: exactly eight Chinese nav entries (资料 added in v1.0), plain-language lead per tab and 返回对话 closes the panel', async () => {
  const calls = []
  const ui = createUi({ initialToken: 'page-paired-token-123456', fetchImpl: recordingFetch(calls) })
  await ui.mount()

  const navButtons = walk(ui.tree).filter((node) => node.type === 'button' && node.props.role === 'tab')
  assert.equal(navButtons.length, 8, 'eight navigation entries: seven base + the read-only 资料 entry (FR-47)')
  for (const label of ['概览', '记忆', '时间线', '候选审核', '治理', '资料', '更多', '备份与恢复']) {
    assert.ok(navButtons.some((node) => textOf(node).includes(label)), `nav must contain ${label}`)
  }
  assert.equal(navButtons[0].props['aria-selected'], true, '概览 is the landing tab')

  const leads = {
    概览: /一眼看清本地生命记忆的状态/,
    记忆: /这里是你和 AI 之间记住的具体条目/,
    时间线: /按天回放 AI 的日记/,
    候选审核: /候选是 AI 想写进长期记忆、但还没正式生效的内容/,
    治理: /主体表达（AI 自己怎么说）与用户授权/,
    资料: /这里只读查看你自己写的资料/,
    更多: /牵挂\/前瞻、未决事项、沙箱注记/,
    备份与恢复: /加密备份、校验、导入导出/,
  }
  for (const [label, pattern] of Object.entries(leads)) {
    const button = ui.findButton(label)
    assert.ok(button, `nav button ${label} must exist`)
    button.props.onClick()
    await ui.pump()
    assert.match(ui.text(), pattern, `tab ${label} must open with a plain-language lead`)
  }

  // Empty states say "还没有… + what you can do" instead of showing a blank pane.
  ui.findButton('记忆').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /还没有记忆。和 AI 聊几句后/)
  ui.findButton('候选审核').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /还没有待审核的候选/)
  ui.findButton('时间线').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /还没有日记/)
  assert.match(ui.text(), /还没有反思/)
  ui.findButton('治理').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /还没有主体表达/)
  assert.match(ui.text(), /还没有用户授权/)
  ui.findButton('更多').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /还没有牵挂 \/ 前瞻/)
  assert.match(ui.text(), /还没有未决事项/)
  assert.match(ui.text(), /还没有沙箱注记/)

  // The page's own close button asks the layout to return to the conversation.
  ui.findButton('返回对话').props.onClick()
  assert.deepEqual(ui.layoutCalls, [null])
})

test('page unpaired: no API calls, explicit empty state and no token-free mode', async () => {
  const calls = []
  const ui = createUi({ fetchImpl: recordingFetch(calls) })
  await ui.mount()
  assert.equal(calls.length, 1, 'an unpaired page only asks /api/pair')
  assert.equal(calls[0].path, '/api/pair')
  assert.equal(calls[0].init.headers, undefined)
  assert.match(ui.text(), /未配对/)
  assert.match(ui.text(), /自动配对/)
  assert.match(ui.text(), /先完成本地配对/)
  assert.equal(ui.findInput('本地能力 token') !== undefined, true)
})

test('memories paginate with 加载更多 (offset) and append the next page', async () => {
  const page1 = {
    total: 23,
    items: Array.from({ length: 20 }, (_, index) => ({
      id: 'episode:' + (index + 1), role: 'user', kind: 'message', content: '记忆条目 ' + (index + 1), created_at: 1_800_000_000_000,
    })),
    quarantine: { diaryIds: [], count: 0 },
  }
  const page2 = {
    total: 23,
    items: [21, 22, 23].map((n) => ({ id: 'episode:' + n, role: 'user', kind: 'message', content: '记忆条目 ' + n, created_at: 1_800_000_000_000 })),
    quarantine: { diaryIds: [], count: 0 },
  }
  const calls = []
  const ui = createUi({
    initialToken: 'page-paired-token-123456',
    fetchImpl: recordingFetch(calls, (path) => {
      if (path === '/api/memories?limit=20&offset=0') return page1
      if (path === '/api/memories?limit=20&offset=20') return page2
      return emptyBodies(path)
    }),
  })
  await ui.mount()
  ui.findButton('记忆').props.onClick()
  await ui.pump()
  assert.match(ui.text(), /共 23 条，已显示 20 条/)
  assert.ok(ui.findButton('加载更多'), 'loading more must be offered when items remain')

  await ui.findButton('加载更多').props.onClick()
  await ui.pump()
  assert.ok(calls.some((call) => call.path === '/api/memories?limit=20&offset=20'), 'next page must request offset=20')
  assert.match(ui.text(), /共 23 条，已显示 23 条/)
  assert.match(ui.text(), /记忆条目 21/)
  assert.equal(ui.findButton('加载更多'), undefined, '加载更多 disappears once every page is loaded')
})

test('glossary explains 候选 / 纠错 / 隔离 / epoch / C-08 授权 in one place; raw JSON sits inside <details>', async () => {
  const now = 1_800_000_000_000
  const calls = []
  const ui = createUi({
    initialToken: 'page-paired-token-123456',
    fetchImpl: recordingFetch(calls, (path) => {
      if (path === '/api/expressions?limit=50') {
        return {
          expressions: [{ type: 'expression', id: 'expression:1', action: 'delete', subjectExpression: 'expressed_no', status: 'active', requestedAt: now }],
          authorizations: [{
            type: 'authorization', id: 'auth:1', action: 'delete', decisionCode: 'owner_request', status: 'active',
            grantedAt: now, grantorSessionRef: 'session:1', grantorEpoch: 1,
          }],
        }
      }
      return emptyBodies(path)
    }),
  })
  await ui.mount()
  const text = ui.text()
  assert.match(text, /名词解释：候选 \/ 纠错 \/ 隔离 \/ epoch \/ C-08 授权/)
  assert.match(text, /AI 觉得值得长期记住、但还没正式写进去的内容/)
  assert.match(text, /把一条旧记忆改成新内容，同时保留旧值和修改理由/)
  assert.match(text, /不再参与使用的旧日记或记忆/)
  assert.match(text, /生命周期版本号，每次状态切换会变化/)
  assert.match(text, /你本人显式签发的许可/)
  // The data-boundary disclosure stays readable (in a details block) on every tab.
  assert.match(text, /数据边界与首日披露/)
  assert.match(text, /供应商留存\/训练条款：unknown/)
  assert.match(text, /legacy bootstrap gap/)
  assert.match(text, /不提供零出站（local_only）模式/)

  // Raw JSON records live in <details> (not dumped as visible page prose).
  ui.findButton('治理').props.onClick()
  await ui.pump()
  const detailsNodes = walk(ui.tree).filter((node) => node.type === 'details')
  assert.ok(detailsNodes.length >= 4, 'glossary, disclosure and raw expression/authorization records are details blocks')
  const rawExpression = detailsNodes.find((node) => textOf(node).includes('"expression:1"'))
  assert.ok(rawExpression, 'expression raw JSON must be inside a details block')
  assert.ok(walk(rawExpression).some((node) => node.type === 'pre'))
  const rawAuthorization = detailsNodes.find((node) => textOf(node).includes('"auth:1"'))
  assert.ok(rawAuthorization, 'authorization raw JSON must be inside a details block')
  // C-07 stays clearly split: subject expression is not owner authorization.
  assert.match(ui.text(), /主体表达≠用户授权/)
  assert.match(ui.text(), /绑定会话：session:1/)
})

test('governance and backup tabs expose the C-08 fields and destructive forms on the page (not in settings)', async () => {
  const calls = []
  const ui = createUi({ initialToken: 'page-paired-token-123456', fetchImpl: recordingFetch(calls) })
  await ui.mount()
  ui.findButton('治理').props.onClick()
  await ui.pump()
  for (const part of ['owner 授权 id', 'sessionRef', 'epoch（显式']) {
    assert.ok(ui.findInput(part), `governance tab must render the C-08 input ${part}`)
  }
  const govText = ui.text()
  for (const label of ['生命周期', '生成 owner 授权', '主体表达≠用户授权', '恢复启用']) {
    assert.ok(govText.includes(label), `governance must include ${label}`)
  }
  ui.findButton('备份与恢复').props.onClick()
  await ui.pump()
  const backupText = ui.text()
  for (const label of ['加密备份', '恢复包', '执行删除', '人工离线确认 HWM 锚点可信（ackManualAnchorAudit）']) {
    assert.ok(backupText.includes(label), `backup tab must include ${label}`)
  }
  // The 治理 / 备份与恢复 forms are not present in the compact settings card.
  const settings = createUi({ component: 'settings', initialToken: 'page-paired-token-123456', fetchImpl: recordingFetch([]) })
  await settings.mount()
  assert.equal(settings.findInput('owner 授权 id'), undefined)
  assert.equal(settings.findInput('要删除的 db 路径'), undefined)
})
