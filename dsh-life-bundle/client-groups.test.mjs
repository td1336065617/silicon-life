/**
 * FR-46 / C-20 — DSH panel: management groups stay READ-ONLY.
 * Renders the real LifePage with a tiny React hook runtime (no browser):
 *  - the memories tab fetches /api/groups and shows a group filter + group
 *    name badges on entries/episodes;
 *  - choosing a group re-reads the lists with `group=<id>` on the existing
 *    list endpoints (display filter only);
 *  - the panel sends no write request and offers no group-management buttons
 *    (create/add/remove/delete live in 3210 only).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

function makeRuntime() {
  const state = []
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
          if (typeof cleanup === 'function') cleanup()
        } catch { /* effect errors are the component's concern */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (!dirty) return tree
    }
    return null
  }
  return { React, render }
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

function makeLifeFetch() {
  const requests = []
  const groups = [{ id: 'group:g1', name: '工作', member_count: 1, members: [{ owner_kind: 'memory_entry', owner_id: 'entry-1', live: true, preview: '条目一' }] }]
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    const method = (init && init.method) || 'GET'
    requests.push({ url: path, method })
    let data = { ok: true, items: [] }
    if (path.endsWith('/api/status')) data = { db: '/tmp/life.db', counts: { episodes: 1 } }
    else if (path.endsWith('/api/lifecycle')) data = { state: 'active', epoch: 1 }
    else if (path.includes('/api/groups')) data = { ok: true, items: groups }
    else if (path.includes('/api/memory-entries')) {
      const group = new URL(path, 'http://127.0.0.1').searchParams.get('group')
      data = {
        ok: true, total: group ? 1 : 2,
        items: (group ? [{ id: 'entry-1', kind: 'fact', content: '条目一', source_count: 1, groups: [{ id: 'group:g1', name: '工作' }] }]
          : [{ id: 'entry-1', kind: 'fact', content: '条目一', source_count: 1, groups: [{ id: 'group:g1', name: '工作' }] },
            { id: 'entry-2', kind: 'fact', content: '条目二', source_count: 1, groups: [] }]),
      }
    } else if (path.includes('/api/memories')) {
      const group = new URL(path, 'http://127.0.0.1').searchParams.get('group')
      data = {
        ok: true, total: group ? 1 : 2,
        items: (group ? [{ id: 'ep-in', content: '组内片段', created_at: 1766000000000, role: 'user', groups: [{ id: 'group:g1', name: '工作' }] }]
          : [{ id: 'ep-in', content: '组内片段', created_at: 1766000000000, role: 'user', groups: [{ id: 'group:g1', name: '工作' }] },
            { id: 'ep-out', content: '组外片段', created_at: 1766000000000, role: 'user', groups: [] }]),
        quarantine: { diaryIds: [], count: 0 },
        uncertainty: { source: 'consolidation_conflicts', available: false },
      }
    } else if (path.includes('/api/timeline')) data = { items: [], diary: [], reflections: [], selfStates: [] }
    else if (path.includes('/api/observability')) data = { ok: true }
    return { ok: true, status: 200, async json() { return data } }
  }
  return { fetchImpl, requests }
}

test('DSH panel memories: read-only group filter + group badges; selecting a group re-reads the lists with group=<id>', async () => {
  const { fetchImpl, requests } = makeLifeFetch()
  const { runtime, LifePage } = loadLifePage(fetchImpl)
  let tree = await runtime.render(LifePage, {})
  const memoriesTab = findNode(tree, (node) => node.props && node.props.id === 'life-tab-memories')
  assert.ok(memoriesTab, 'NAV includes 记忆')
  await memoriesTab.props.onClick()
  tree = await runtime.render(LifePage, {})

  // Group filter select (read-only) with the full-group option and the group.
  const select = findNode(tree, (node) => node.type === 'select' && node.props && node.props['aria-label'] === '按分组筛选')
  assert.ok(select, 'memories toolbar has a group filter select')
  const options = findAllNodes(select, (node) => node.type === 'option')
  assert.equal(options.length, 2)
  assert.equal(textOf(options[0]), '全部分组')
  assert.ok(textOf(options[1]).includes('工作'))
  assert.ok(requests.some((r) => r.url.endsWith('/api/groups')), 'the panel fetches GET /api/groups')
  assert.ok(requests.some((r) => r.url.includes('/api/memory-entries?limit=20') && !r.url.includes('group=')), 'unfiltered entries are loaded')
  let text = textOf(tree)
  assert.match(text, /分组：工作/, 'group names are shown as badges on entries/episodes')
  assert.match(text, /组内片段/)

  // Choosing a group filters both lists through the existing endpoints.
  select.props.onChange({ target: { value: 'group:g1' } })
  tree = await runtime.render(LifePage, {})
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = await runtime.render(LifePage, {})
  assert.ok(requests.some((r) => r.url.includes('/api/memory-entries?limit=20&group=' + encodeURIComponent('group:g1'))), 'entries re-read with group=')
  assert.ok(requests.some((r) => r.url.includes('/api/memories?') && r.url.includes('group=' + encodeURIComponent('group:g1'))), 'episodes re-read with group=')
  text = textOf(tree)
  assert.match(text, /组内片段/)
  assert.equal(text.includes('组外片段'), false, 'non-member episodes drop out of the filtered list')

  // Read-only: no write request and no group-management buttons in the panel.
  assert.equal(requests.some((r) => r.method !== 'GET'), false, 'the panel never writes')
  const labels = findAllNodes(tree, (node) => node.type === 'button' && /新建分组|加入分组|移出|删除分组/.test(textOf(node))).map(textOf)
  assert.deepEqual(labels, [], 'group management buttons live in 3210, not in the panel')
})
