/**
 * v1.0 audit fix B (UX P2-7) — DSH panel gaps, asserted by rendering the REAL
 * LifePage with a tiny React hook runtime (no browser, no extra deps):
 *  - NAV gains a 资料 entry (read-only): list + FTS search via /api/documents,
 *    collapsed when there is no data, and the panel sends no write request;
 *  - the 更多 tab shows the context / auto-tag switch state and the same
 *    one-time auto-tag notice as 3210; 「我知道了」 acknowledges through the
 *    existing /api/settings/context endpoint (and the notice then disappears).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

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
      if (changed) {
        state['e' + i] = { deps }
        pending.push(fn)
      }
    },
  }
  const render = async (Component, props) => {
    for (let round = 0; round < 12; round += 1) {
      index = 0
      dirty = false
      const tree = Component(props)
      const running = pending
      pending = []
      for (const fn of running) {
        try {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        } catch { /* effect errors are the component's concern */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (!dirty) return tree
    }
    return null
  }
  return { React, render, cleanups }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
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
function findAllNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAllNodes(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  findAllNodes(node.props && node.props.children, predicate, out)
  return out
}

function loadLifePage(fetchImpl) {
  let loaded = null
  const window = {
    __ModuleLoader__: { load(module) { loaded = module } },
    localStorage: { getItem() { return 'tkn-life-test-0123456789' }, setItem() {}, removeItem() {} },
  }
  vm.runInNewContext(source, {
    window, fetch: fetchImpl, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
  }, { filename: 'client.js' })
  assert.ok(loaded && typeof loaded.factory === 'function')
  const runtime = makeRuntime()
  const plugin = loaded.factory((id) => {
    if (id === 'react') return runtime.React
    throw new Error('unexpected module: ' + id)
  })
  assert.deepEqual([...plugin.inject], ['slots', 'layout', 'locale'])
  const registrations = []
  plugin.apply({
    inject: ['slots', 'layout'],
    layout: { selectPanel() {} },
    slots: {
      inject(name, fn) { return fn() },
      register(spec, Component) { registrations.push({ spec, Component }); return () => {} },
    },
  })
  const page = registrations.find((r) => r.spec.name === 'main' && r.spec.key === 'life-memory')
  assert.ok(page, 'must register the main life-memory page')
  return { runtime, LifePage: page.Component }
}

function makeLifeFetch({ docs = [{ id: 'doc-1', title: '说明文档', status: 'active', currentVersion: 2, updatedAt: 1766000000000, originType: 'user_direct' }], settings = null } = {}) {
  const requests = []
  const settingsState = settings || {
    ok: true,
    quietOrganize: { enabled: false, noticeSeen: true },
    turnTail: { mode: 'silent' },
    embed: { enabled: true },
    context: { enabled: true, autotag: true, noticeSeen: false },
  }
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    const method = (init && init.method) || 'GET'
    const body = init && init.body ? JSON.parse(init.body) : undefined
    requests.push({ url: path, method, body })
    let data = { ok: true }
    if (path.endsWith('/api/status')) data = { db: '/tmp/life.db', counts: { episodes: 3 } }
    else if (path.endsWith('/api/lifecycle')) data = { state: 'active', epoch: 1 }
    else if (path.includes('/api/timeline')) data = { items: [], diary: [], reflections: [], selfStates: [] }
    else if (path.includes('/api/observability')) data = { ok: true, quietOrganize: {}, embed: { coverage: 0, enabled: true }, graph: {}, context: {}, sleep: { noticeSeen: true } }
    else if (path.includes('/api/settings/context')) {
      if (body && body.acknowledgeNotice === true) settingsState.context.noticeSeen = true
      if (body && body.autotag === false) settingsState.context.autotag = false
      data = { ok: true, context: { ...settingsState.context } }
    }
    else if (path.includes('/api/settings')) data = settingsState
    else if (path.includes('/api/documents/search')) data = { ok: true, items: [{ id: 'doc-1', title: '说明文档', currentVersion: 2, updatedAt: 1766000000000, originType: 'user_direct', snippet: '搜索结果摘要：部署步骤' }] }
    else if (path.includes('/api/documents')) data = { ok: true, items: docs }
    else if (path.includes('/api/extras')) data = { ok: true, prospective: [], decisions: [], sandbox: [], habits: [], audit: [] }
    return { ok: true, status: 200, async json() { return data } }
  }
  return { fetchImpl, requests, settingsState }
}

test('NAV gains a 资料 entry; the panel lists + FTS-searches via GET only (read-only, collapsed when empty)', async () => {
  const { fetchImpl, requests } = makeLifeFetch()
  const { runtime, LifePage } = loadLifePage(fetchImpl)
  let tree = await runtime.render(LifePage, {})
  const docsTab = findNode(tree, (node) => node.props && node.props.id === 'life-tab-docs')
  assert.ok(docsTab, 'NAV must include the 资料 entry')
  assert.match(textOf(docsTab), /资料/)

  await docsTab.props.onClick()
  tree = await runtime.render(LifePage, {})
  let text = textOf(tree)
  assert.match(text, /资料清单（只读） · 1 篇/)
  assert.match(text, /说明文档/)
  assert.match(text, /资料不会自动带进对话/)
  assert.ok(requests.some((r) => r.url.includes('/api/documents')), 'docs list is fetched')

  // FTS search from the search box: Enter submits, results render.
  const input = findNode(tree, (node) => node.type === 'input' && node.props['aria-label'] === '搜索资料')
  assert.ok(input, 'docs search input exists')
  input.props.onChange({ target: { value: '部署' } })
  tree = await runtime.render(LifePage, {})
  const input2 = findNode(tree, (node) => node.type === 'input' && node.props['aria-label'] === '搜索资料')
  input2.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  tree = await runtime.render(LifePage, {})
  text = textOf(tree)
  assert.ok(requests.some((r) => r.url.includes('/api/documents/search?q=' + encodeURIComponent('部署'))), 'FTS search hits /api/documents/search')
  assert.match(text, /搜索结果摘要：部署步骤/)
  assert.equal(requests.some((r) => r.method !== 'GET'), false, 'the 资料 panel never sends a write request')
})

test('docs panel collapses when there is no data (无数据) and offers no edit actions', async () => {
  const { fetchImpl } = makeLifeFetch({ docs: [] })
  const { runtime, LifePage } = loadLifePage(fetchImpl)
  let tree = await runtime.render(LifePage, {})
  const docsTab = findNode(tree, (node) => node.props && node.props.id === 'life-tab-docs')
  await docsTab.props.onClick()
  tree = await runtime.render(LifePage, {})
  const text = textOf(tree)
  assert.match(text, /资料清单（只读） · 无数据/)
  assert.match(text, /还没有资料/)
  const detail = findNode(tree, (node) => node.type === 'details' && node.props && node.props['data-dsh-part'] === 'life-docs')
  assert.ok(detail, 'the list is a details block')
  assert.equal(Boolean(detail.props.open), false, 'collapsed when there is no data')
  const labels = findAllNodes(tree, (node) => node.type === 'button' && /编辑|保存|删除|归档|新建/.test(textOf(node))).map(textOf)
  assert.deepEqual(labels, [], 'read-only: no edit/save/delete/archive/new buttons')
})

test('更多 tab shows the context switch state; the one-time auto-tag notice acknowledges via /api/settings/context', async () => {
  const { fetchImpl, requests, settingsState } = makeLifeFetch()
  const { runtime, LifePage } = loadLifePage(fetchImpl)
  let tree = await runtime.render(LifePage, {})
  const moreTab = findNode(tree, (node) => node.props && node.props.id === 'life-tab-more')
  assert.ok(moreTab, 'NAV includes 更多')
  await moreTab.props.onClick()
  tree = await runtime.render(LifePage, {})
  let text = textOf(tree)
  assert.match(text, /情境激活：已开启/)
  assert.match(text, /自动打标：已开启（首次告知尚未确认）/, 'switch state + pending notice are visible in the panel')
  assert.match(text, /关于自动打标的一次性告知/)
  assert.match(text, /不会写任何自动标签/)

  const ack = findNode(tree, (node) => node.type === 'button' && textOf(node) === '我知道了')
  assert.ok(ack, 'the notice offers 我知道了 (same as 3210)')
  await ack.props.onClick()
  tree = await runtime.render(LifePage, {})
  const post = requests.find((r) => r.url.includes('/api/settings/context') && r.method === 'POST')
  assert.ok(post, 'acknowledging posts to the existing endpoint')
  assert.deepEqual(post.body, { acknowledgeNotice: true })
  assert.equal(settingsState.context.noticeSeen, true)
  text = textOf(tree)
  assert.match(text, /自动打标：已开启$|自动打标：已开启(?!（首次告知)/)
  assert.equal(text.includes('首次告知尚未确认'), false, 'the notice disappears after acknowledgement')
  assert.equal(findAllNodes(tree, (node) => node.type === 'button' && textOf(node) === '我知道了').length, 0)
})
