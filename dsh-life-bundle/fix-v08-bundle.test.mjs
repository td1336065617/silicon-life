/**
 * v0.8 audit fix-closure — bundle side:
 *   B5  captureSessionEvent stores the numeric turn as '3' (not '3.0');
 *   B6  the turn-tail bar is shown/counted from `injected`, not `recalled`;
 *   B9  "昨晚" only when the last receipt is local yesterday;
 *   B10 the client overview quiet row has a 直接关 button that POSTs
 *       /api/settings/quiet-organize {enabled:false}.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { LifeStore } from '../life-core/index.mjs'
import { captureSessionEvent } from './capture.js'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

/* ----------------------------- React mini-runtime ------------------------ */

function makeRuntime() {
  const state = []
  const cleanups = []
  let index = 0
  let dirty = false
  let pending = []
  const React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length === 0 ? undefined : (children.length === 1 ? children[0] : children) } }
    },
    useState(initial) {
      const i = index++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        const next = typeof value === 'function' ? value(state[i]) : value
        if (!Object.is(next, state[i])) { state[i] = next; dirty = true }
      }
      return [state[i], set]
    },
    useEffect(fn, deps) {
      const i = index++
      const prev = state['e' + i]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
      if (changed) { state['e' + i] = { deps }; pending.push(fn) }
    },
  }
  const render = async (Component, props) => {
    let tree = null
    for (let round = 0; round < 12; round += 1) {
      index = 0
      dirty = false
      tree = Component(props)
      const running = pending
      pending = []
      for (const fn of running) {
        try { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (!dirty) return tree
    }
    return tree
  }
  return { React, render }
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return textOf(node.props && node.props.children)
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) { const hit = findNode(child, predicate); if (hit) return hit }
    return null
  }
  if (predicate(node)) return node
  return findNode(node.props && node.props.children, predicate)
}

function allNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) allNodes(child, out); return out }
  out.push(node)
  allNodes(node.props && node.props.children, out)
  return out
}

function loadPlugin(fetchImpl = null) {
  let loaded = null
  const token = 'bundle-test-token-1234567890'
  const window = {
    __ModuleLoader__: { load(module) { loaded = module } },
    localStorage: {
      getItem(key) { return key === 'dsh-life-ui-token' ? token : null },
      setItem() {}, removeItem() {},
    },
    addEventListener() {}, removeEventListener() {},
  }
  const fetch = fetchImpl ?? (async () => { throw new Error('unused') })
  vm.runInNewContext(source, {
    window, fetch, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
  }, { filename: 'client.js' })
  assert.ok(loaded && typeof loaded.factory === 'function')
  const runtime = makeRuntime()
  const plugin = loaded.factory((id) => {
    if (id === 'react') return runtime.React
    throw new Error('unexpected module: ' + id)
  })
  const registrations = []
  const ctx = {
    inject: ['slots', 'layout'],
    layout: { selectPanel() {} },
    slots: {
      inject(name, fn) { return fn() },
      register(spec, Component) { registrations.push({ spec, Component }); return () => {} },
    },
  }
  plugin.apply(ctx)
  return {
    runtime,
    token,
    turnTail: registrations.find((r) => r.spec.name === 'conversation.chat.turnTail'),
    main: registrations.find((r) => r.spec.name === 'main'),
  }
}

/* -------------------------------------------------------------------------- */
/* B5 — capture writes the canonical decimal turn string                       */
/* -------------------------------------------------------------------------- */

test('B5: captureSessionEvent stores a numeric turn as "3" (TEXT affinity no longer turns it into "3.0")', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('s1', 'test')
    const event = {
      type: 'user/message', seq: 7, ts: 1000,
      data: { turn: 3, content: [{ type: 'text', text: '你好' }] },
    }
    assert.equal(captureSessionEvent(store, 's1', 'sess1', event), true)
    const row = store.db.prepare('SELECT turn_id, typeof(turn_id) AS ty FROM episodes').get()
    assert.equal(row.turn_id, '3')
    assert.equal(row.ty, 'text')
    // A missing turn stays NULL (not the string "null"/"undefined").
    const noTurn = { type: 'user/message', seq: 8, ts: 1001, data: { content: [{ type: 'text', text: '没有轮次' }] } }
    assert.equal(captureSessionEvent(store, 's1', 'sess1', noTurn), true)
    const nullRow = store.db.prepare("SELECT turn_id FROM episodes WHERE seq = 8").get()
    assert.equal(nullRow.turn_id, null)
  } finally { store.close() }
})

/* -------------------------------------------------------------------------- */
/* B6 — the bar counts injected, not recalled                                  */
/* -------------------------------------------------------------------------- */

async function mountTurnTail({ recalled = 0, injected = 0, visible = true }) {
  const requests = []
  const fetchImpl = async (url) => {
    const path = String(url)
    requests.push(path)
    let payload = { ok: true }
    if (path.includes('/api/settings')) payload = { ok: true, turnTail: { mode: 'transparent' } }
    else if (path.includes('/api/turn-tail')) {
      payload = { visible, recalled, injected, encoded: 2, turnKey: 'sess-1:7', traceId: visible ? 'recall:sess-1:7' : null }
    }
    return { ok: true, status: 200, async json() { return payload } }
  }
  const { runtime, turnTail } = loadPlugin(fetchImpl)
  const tree = await runtime.render(turnTail.Component, { sessionId: 'sess-1', turn: { turn: 7 }, seq: 3 })
  return { tree, text: textOf(tree), requests }
}

test('B6: recalled 3 but injected 1 → shows "带入了 1 条旧记忆"', async () => {
  const { text } = await mountTurnTail({ recalled: 3, injected: 1, visible: true })
  assert.match(text, /带入了 1 条旧记忆/)
  assert.equal(/带入了 3 条/.test(text), false)
})

test('B6: recalled > 0 but injected 0 → renders nothing', async () => {
  const { tree } = await mountTurnTail({ recalled: 3, injected: 0, visible: true })
  assert.equal(tree, null)
})

/* -------------------------------------------------------------------------- */
/* B9/B10 — client health card quiet row                                       */
/* -------------------------------------------------------------------------- */

async function mountLifePage({ lastRunAt = null, enabled = true, noticeSeen = true }) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    let body
    try { body = init.body === undefined ? undefined : JSON.parse(init.body) } catch {}
    calls.push({ path, method: init.method || 'GET', body })
    let payload = { ok: true }
    if (path.startsWith('/api/status')) payload = { ok: true, db: '/tmp/life.db', counts: {} }
    else if (path.startsWith('/api/lifecycle')) payload = { state: 'active', epoch: 1 }
    else if (path.startsWith('/api/timeline')) payload = { ok: true, total: 0, items: [], diary: [], reflections: [], selfStates: [] }
    else if (path.startsWith('/api/observability')) {
      payload = {
        ok: true,
        backup: { lastAt: null }, budget: { calls: 0, cap: 300 }, selfState: { tokens: 0, cap: 800 },
        traces: { pendingAudit: 0 }, sleep: { receipt: { newKept: 2, archived: 1, status: 'succeeded' }, noticeSeen },
        quietOrganize: { enabled, lastStatus: 'succeeded', newKept: 2, archived: 1, lastRunAt },
        embed: { coverage: 1, status: 'ready' }, goals: { items: [] }, turnTail: { mode: 'silent' },
      }
    } else if (path.startsWith('/api/settings')) payload = { ok: true, quietOrganize: { enabled, noticeSeen } }
    return { ok: true, status: 200, async json() { return payload } }
  }
  const { runtime, main } = loadPlugin(fetchImpl)
  assert.ok(main, 'main panel must be registered')
  const tree = await runtime.render(main.Component, {})
  return { tree, calls, rerender: () => runtime.render(main.Component, {}) }
}

test('B9/B10: client overview quiet row uses 昨晚 only for local yesterday and has a 直接关 button that POSTs enabled:false', async () => {
  const yesterday = Date.now() - 24 * 60 * 60 * 1000
  const { tree, calls } = await mountLifePage({ lastRunAt: yesterday, enabled: true })
  const text = textOf(tree)
  assert.match(text, /昨晚安静整理：新留下 2 条/)
  const off = findNode(tree, (node) => node.type === 'button' && textOf(node) === '直接关')
  assert.ok(off, 'client overview quiet row has a 直接关 button')
  off.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posted = calls.filter((call) => call.path === '/api/settings/quiet-organize' && call.method === 'POST')
  assert.equal(posted.length >= 1, true)
  assert.deepEqual(posted[0].body, { enabled: false })
})

test('B9: client quiet row says the date (not 昨晚) when the last receipt is older than local yesterday', async () => {
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  const ymd = `${old.getFullYear()}-${pad(old.getMonth() + 1)}-${pad(old.getDate())}`
  const { tree } = await mountLifePage({ lastRunAt: old.getTime(), enabled: true })
  const text = textOf(tree)
  assert.equal(text.includes('昨晚安静整理'), false)
  assert.ok(text.includes(`上次安静整理：${ymd}`), text.includes('上次安静整理') ? 'date label missing' : 'quiet row missing')
})

/* -------------------------------------------------------------------------- */
/* B11 — quiet notice is an explicit enable action (same semantics as 3210)   */
/* -------------------------------------------------------------------------- */

test('B11: client overview quiet notice shows while unseen even when off; its button enables + acknowledges at once', async () => {
  const { tree, calls } = await mountLifePage({ enabled: false, noticeSeen: false })
  const text = textOf(tree)
  assert.match(text, /安静整理偶尔会把最近的摘要交给云端模型/)
  assert.equal(text.includes('我知道了'), false, 'the misleading 我知道了 label must be gone')
  const enable = findNode(tree, (node) => node.type === 'button' && textOf(node).trim() === '开启安静整理')
  assert.ok(enable, 'the notice must offer an explicit 开启安静整理 button')
  assert.equal(enable.props.disabled, undefined, 'the notice button itself is never disabled')
  enable.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posted = calls.filter((call) => call.path === '/api/settings/quiet-organize' && call.method === 'POST')
  assert.deepEqual(posted[0].body, { enabled: true, acknowledgeNotice: true }, 'one click must both enable and acknowledge')
})

test('B11: client 更多 quiet card shows the notice while unseen and gates only the switch (already-on stays operable)', async () => {
  const unseenOff = await mountLifePage({ enabled: false, noticeSeen: false })
  const moreTab = findNode(unseenOff.tree, (node) => node.type === 'button' && node.props && node.props.role === 'tab' && textOf(node).includes('更多'))
  assert.ok(moreTab, 'the 更多 tab must exist')
  moreTab.props.onClick()
  const moreTree = await unseenOff.rerender()
  const moreText = textOf(moreTree)
  assert.match(moreText, /安静整理偶尔会把最近的摘要交给云端模型/, 'unseen notice must show even when quiet organize is off')
  const buttons = allNodes(moreTree).filter((node) => node.type === 'button' && textOf(node).trim() === '开启安静整理')
  assert.equal(buttons.length, 2, 'notice primary + switch share the explicit label')
  const switchBtn = buttons.find((node) => node.props && node.props.disabled !== undefined)
  assert.ok(switchBtn, 'the switch button carries a disabled prop')
  assert.equal(switchBtn.props.disabled, true, 'turning it ON is gated while the notice is unseen and the switch is off')
  const noticeBtn = buttons.find((node) => node.props && node.props.disabled === undefined)
  noticeBtn.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posted = unseenOff.calls.filter((call) => call.path === '/api/settings/quiet-organize' && call.method === 'POST')
  assert.deepEqual(posted[posted.length - 1].body, { enabled: true, acknowledgeNotice: true })

  const unseenOn = await mountLifePage({ enabled: true, noticeSeen: false })
  const onTab = findNode(unseenOn.tree, (node) => node.type === 'button' && node.props && node.props.role === 'tab' && textOf(node).includes('更多'))
  onTab.props.onClick()
  const onTree = await unseenOn.rerender()
  const offSwitch = findNode(onTree, (node) => node.type === 'button' && textOf(node).trim() === '关闭安静整理')
  assert.ok(offSwitch, 'an already-on switch reads 关闭安静整理')
  assert.equal(offSwitch.props.disabled, false, 'an enabled switch must stay turn-off-able before acknowledgement')

  const seenOff = await mountLifePage({ enabled: false, noticeSeen: true })
  const seenTab = findNode(seenOff.tree, (node) => node.type === 'button' && node.props && node.props.role === 'tab' && textOf(node).includes('更多'))
  seenTab.props.onClick()
  const seenTree = await seenOff.rerender()
  assert.equal(textOf(seenTree).includes('安静整理偶尔会把最近的摘要交给云端模型'), false, 'the notice hides once acknowledged')
  const seenSwitch = findNode(seenTree, (node) => node.type === 'button' && textOf(node).trim() === '开启安静整理')
  assert.ok(seenSwitch, 'the switch remains available after acknowledgement')
  assert.equal(seenSwitch.props.disabled, false, 'after acknowledgement the switch is usable even while off')
})
