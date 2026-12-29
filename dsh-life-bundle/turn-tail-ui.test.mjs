/**
 * FR-23 / FR-27 client side: the conversation.chat.turnTail slot component.
 *
 * Loads the REAL client.js in a vm with a tiny React hook runtime (no browser,
 * no extra deps), grabs the component registered for the turnTail slot, and
 * asserts the three states:
 *  - silent (default): renders nothing, never calls /api/turn-tail;
 *  - off: renders nothing;
 *  - transparent: only when the server says visible:true and recalled>0 shows
 *    "带入了 N 条旧记忆" + 查看; no recall / mismatch (visible:false) / offline
 *    / no token -> renders nothing, never throws.
 * The expandable list shows impression + tierLabel + sourceType, never raw
 * ids/scores/JSON, and no copy ever says "记下 N 条待整理".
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
    for (let round = 0; round < 8; round += 1) {
      index = 0
      dirty = false
      const tree = Component(props)
      const running = pending
      pending = []
      for (const fn of running) {
        try {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (!dirty) return tree
    }
    return null
  }
  return { React, render, cleanups }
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

function loadPlugin() {
  let loaded = null
  const window = {
    __ModuleLoader__: { load(module) { loaded = module } },
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
  }
  vm.runInNewContext(source, {
    window, fetch: async () => { throw new Error('unused') }, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
  }, { filename: 'client.js' })
  assert.ok(loaded && typeof loaded.factory === 'function')
  const runtime = makeRuntime()
  const plugin = loaded.factory((id) => {
    if (id === 'react') return runtime.React
    throw new Error('unexpected module: ' + id)
  })
  // v1.0 batch 5 (FR-50; Q5): the panel registers its `life` namespace with
  // the DSH locale service and binds it (language follows DSH settings).
  assert.deepEqual(plugin.inject, ['slots', 'layout', 'locale'])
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
  const turnTail = registrations.find((r) => r.spec.name === 'conversation.chat.turnTail')
  assert.ok(turnTail, 'must register conversation.chat.turnTail')
  assert.equal(turnTail.spec.id, 'life-turn-tail')
  assert.equal(turnTail.spec.order, 30)
  assert.equal('inject' in turnTail.spec, false, 'sessionId arrives as a standard session prop, not a custom inject face')
  return { runtime, Component: turnTail.Component }
}

async function mount(options = {}) {
  const { mode = 'silent', visible = false, recalled = 0, token = 'tkn', failTail = false, failSettings = false, detail = null, detailExtra = null, total = 2, propsOverride = null, suppressed = 0, suppressedReasons = null, encoded = 2 } = options
  const requests = []
  const tail = { visible, recalled, injected: recalled, encoded, suppressed, suppressedReasons: suppressedReasons || {}, turnKey: 'sess-1:7', traceId: visible ? 'recall:sess-1:7' : null }
  const detailBody = { ok: true, traceId: 'recall:sess-1:7', total, items: detail || [
    { tier: 'stable', tierLabel: '稳定记得', tag: '[memory:tier=stable]', impression: '我记得……「我们约好周五去看展」', sourceType: '长期记忆', unavailable: false },
    { tier: 'assoc', tierLabel: '隐约联想', tag: '[memory:tier=assoc]', impression: '我隐约记得……「楼下的桂花开了」', sourceType: '原始片段', unavailable: false },
  ], ...(detailExtra || {}) }
  const fetch = async (url) => {
    requests.push(String(url))
    const route = (fragment, handler) => String(url).includes(fragment) ? handler : null
    const settings = route('/api/settings', () => {
      if (failSettings) throw new Error('offline')
      return { ok: true, turnTail: { mode } }
    })
    const tailDetail = route('/api/turn-tail/detail', () => detailBody)
    const tailData = route('/api/turn-tail', () => {
      if (failTail) throw new Error('offline')
      return tail
    })
    const data = settings ? settings() : (tailDetail ? tailDetail() : (tailData ? tailData() : null))
    if (data === null) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => data }
  }
  const { runtime, Component } = (() => {
    let loaded = null
    const window = {
      __ModuleLoader__: { load(module) { loaded = module } },
      localStorage: { getItem() { return token }, setItem() {}, removeItem() {} },
    }
    vm.runInNewContext(source, {
      window, fetch, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
    }, { filename: 'client.js' })
    const rt = makeRuntime()
    const plugin = loaded.factory((id) => {
      if (id === 'react') return rt.React
      throw new Error('unexpected module: ' + id)
    })
    const registrations = []
    plugin.apply({
      inject: ['slots', 'layout'], layout: { selectPanel() {} },
      slots: { inject(name, fn) { return fn() }, register(spec, Component) { registrations.push({ spec, Component }); return () => {} } },
    })
    return { runtime: rt, Component: registrations.find((r) => r.spec.name === 'conversation.chat.turnTail').Component }
  })()
  const props = propsOverride || { turn: { turn: 7 }, seq: 3, sessionId: 'sess-1' }
  const tree = await runtime.render(Component, props)
  return { tree, props, runtime, Component, requests }
}

test('silent / off: renders nothing and never calls /api/turn-tail', async () => {
  for (const mode of ['silent', 'off']) {
    const { tree, requests } = await mount({ mode, visible: true, recalled: 2 })
    assert.equal(tree, null, `${mode} must render nothing`)
    assert.ok(requests.some((url) => url.includes('/api/settings')))
    assert.equal(requests.some((url) => url.includes('/api/turn-tail')), false, `${mode} must not fetch a tail`)
  }
})

test('transparent with a visible tail: shows count, no encoded/待整理 copy, detail hides ids', async () => {
  const { tree, requests, runtime, Component, props } = await mount({ mode: 'transparent', visible: true, recalled: 2 })
  const text = textOf(tree)
  assert.match(text, /带入了 2 条旧记忆/)
  assert.equal(text.includes('待整理'), false)
  assert.equal(/记下\s*\d+\s*条/.test(text), false)
  const tailRequest = requests.find((url) => url.includes('/api/turn-tail?'))
  assert.ok(tailRequest, 'must request the tail for this turn')
  assert.ok(tailRequest.includes('sessionId=sess-1'))
  assert.ok(tailRequest.includes('turn=7'))
  assert.ok(tailRequest.includes('seq=3'))
  assert.equal(requests.some((url) => url.includes('/api/turn-tail/detail')), false, 'detail loads only when the bar is clicked')
  // no raw ids / scores in the visible bar
  assert.equal(text.includes('recall:'), false)
  assert.equal(text.includes('e1'), false)

  const barButton = findNode(tree, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === false)
  assert.ok(barButton, 'the whole bar is the toggle button')
  assert.match(textOf(barButton), /本回合记忆/)
  await barButton.props.onClick()
  const expanded = await runtime.render(Component, props)
  const expandedText = textOf(expanded)
  assert.ok(requests.some((url) => url.includes('/api/turn-tail/detail?traceId=')))
  assert.match(expandedText, /我记得……「我们约好周五去看展」/)
  assert.match(expandedText, /稳定记得 · 长期记忆/)
  assert.equal(expandedText.includes('e1'), false)
  assert.equal(expandedText.includes('score'), false)
  assert.equal(expandedText.includes('[memory:tier='), false)
})

test('v2.27/v2.32: the bar toggles — clicking again collapses the detail without fetching again', async () => {
  const m = await mount({ mode: 'transparent', visible: true, recalled: 2 })
  const detailRequests = () => m.requests.filter((url) => url.includes('/api/turn-tail/detail')).length
  const barButton = (tree, expanded) => findNode(tree, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === expanded)
  const closedBar = barButton(m.tree, false)
  assert.ok(closedBar, 'must start collapsed (aria-expanded=false)')
  await closedBar.props.onClick()
  const expanded = await m.runtime.render(m.Component, m.props)
  assert.equal(detailRequests(), 1, 'opening fetches the detail')
  const expandedBar = barButton(expanded, true)
  assert.ok(expandedBar, 'detail open → aria-expanded=true')
  await expandedBar.props.onClick()
  const collapsed = await m.runtime.render(m.Component, m.props)
  assert.equal(detailRequests(), 1, 'closing must not fetch the detail again')
  assert.equal(textOf(collapsed).includes('我们约好周五去看展'), false, 'detail is collapsed')
  const closedAgain = barButton(collapsed, false)
  assert.ok(closedAgain, 'bar returns to aria-expanded=false after collapsing')
  await closedAgain.props.onClick()
  const reopened = await m.runtime.render(m.Component, m.props)
  assert.equal(detailRequests(), 2, 're-opening fetches once more')
  assert.ok(textOf(reopened).includes('我们约好周五去看展'))
})

test('transparent without recall (visible:false) / offline / no token: hides silently', async () => {
  const hidden = await mount({ mode: 'transparent', visible: false, recalled: 0 })
  assert.equal(hidden.tree, null)

  const offline = await mount({ mode: 'transparent', visible: true, recalled: 2, failTail: true })
  assert.equal(offline.tree, null)

  const offlineSettings = await mount({ mode: 'transparent', visible: true, recalled: 2, failSettings: true })
  assert.equal(offlineSettings.tree, null)

  const noToken = await mount({ mode: 'transparent', visible: true, recalled: 2, token: '' })
  assert.equal(noToken.tree, null)
  assert.deepEqual(noToken.requests, [], 'no token must not send any request')
})

test('missing session/turn: no tail fetch, renders nothing', async () => {
  const noSession = await mount({ mode: 'transparent', visible: true, recalled: 2, propsOverride: { turn: { turn: 7 }, seq: 3 } })
  assert.equal(noSession.tree, null)
  assert.equal(noSession.requests.some((url) => url.includes('/api/turn-tail?')), false)
  const noTurn = await mount({ mode: 'transparent', visible: true, recalled: 2, propsOverride: { sessionId: 'sess-1', seq: 3 } })
  assert.equal(noTurn.tree, null)
  assert.equal(noTurn.requests.some((url) => url.includes('/api/turn-tail?')), false)
})

test('FR-43 plain ways of saying "没想起": 没找到 / 没过门槛 / 你说了别提 / 排到后面', async () => {
  const expand = async (options) => {
    const m = await mount(options)
    const barButton = findNode(m.tree, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === false)
    assert.ok(barButton, 'the bar button must be present when injected > 0')
    await barButton.props.onClick()
    return textOf(await m.runtime.render(m.Component, m.props))
  }
  // 没找到: no candidates at all.
  assert.match(await expand({ mode: 'transparent', visible: true, recalled: 1, total: 0 }), /这次没找到相关的旧记忆/)
  // 没过门槛: candidates existed, none passed the gate, no guard, no context.
  assert.match(await expand({ mode: 'transparent', visible: true, recalled: 1, total: 2 }), /有旧记忆没过门槛，所以没带进来/)
  // 你说了别提: a guard suppressed something (highest priority even if total is 0).
  assert.match(await expand({ mode: 'transparent', visible: true, recalled: 1, total: 0, detailExtra: { suppressed: [{ reason: 'guard' }] } }), /有几条这次没想起：你说了别提/)
  assert.match(await expand({ mode: 'transparent', visible: true, recalled: 1, total: 2, detailExtra: { suppressed: [{ reason: 'guard' }] } }), /有几条这次没想起：你说了别提/)
  // 排到后面: the context layer was applied (re-ranked this turn).
  assert.match(await expand({ mode: 'transparent', visible: true, recalled: 1, total: 2, detailExtra: { context: { version: 'context-v1', applied: true, reason: null, score: 0.3, dims: [{ dim: 'topic', contribution: 0.3 }] } } }), /有些旧记忆这次排到后面了/)
})

test('FR-43 trace 情境 section: applied vs not applied, score line, and 未记录 for old rows', async () => {
  const open = async (detailExtra) => {
    const m = await mount({ mode: 'transparent', visible: true, recalled: 1, detailExtra })
    const barButton = findNode(m.tree, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === false)
    await barButton.props.onClick()
    return textOf(await m.runtime.render(m.Component, m.props))
  }
  const applied = await open({ context: { version: 'context-v1', applied: true, reason: null, score: 0.3, dims: [{ dim: 'topic', contribution: 0.3 }] } })
  assert.match(applied, /情境：参与了排序/)
  assert.match(applied, /最靠前的一条情境分 0\.30/)
  assert.equal(applied.includes('context-v1'), false, 'no internal version token in the visible text')
  assert.equal(applied.includes('topic'), false, 'no raw dim name in the visible text')

  const notApplied = await open({ context: { version: 'context-v1', applied: false, reason: 'no_tags', score: 0, dims: [] } })
  assert.match(notApplied, /情境：没有参与（候选记忆都还没有标签）/)

  // Older trace rows carry no context block at all.
  const missing = await open({ context: null })
  assert.match(missing, /情境：未记录/)
})


test('v2.24: bar shows 写入 / 挡下 counts, memory-page link, and detail shows suppression reasons', async () => {
  const m = await mount({ mode: 'transparent', visible: true, recalled: 2, suppressed: 3, suppressedReasons: { cooldown: 2, uncertain_tier: 1 }, detailExtra: { suppressedCount: 3, suppressedReasons: { cooldown: 2, uncertain_tier: 1 } } })
  const text = textOf(m.tree)
  assert.match(text, /带入了 2 条旧记忆/)
  assert.match(text, /写入 2/)
  assert.match(text, /挡下 3/)
  const link = findNode(m.tree, (node) => node.type === 'a')
  assert.ok(link, 'must show the memory-page link')
  assert.match(String(link.props.href), /:3210\/#memories$/)
  assert.equal(textOf(link), '打开记忆页')
  assert.equal(link.props.target, '_blank')

  const barButton = findNode(m.tree, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === false)
  await barButton.props.onClick()
  const expanded = textOf(await m.runtime.render(m.Component, m.props))
  assert.match(expanded, /没带入：/)
  assert.match(expanded, /最近带入过 2/)
  assert.match(expanded, /把握不大 1/)
  assert.equal(expanded.includes('cooldown'), false, 'raw reason keys are not exposed')
})

test('v2.24: zero 写入/挡下 counts are omitted from the bar', async () => {
  const zero = await mount({ mode: 'transparent', visible: true, recalled: 1, suppressed: 0, encoded: 0 })
  const text = textOf(zero.tree)
  assert.match(text, /带入了 1 条旧记忆/)
  assert.equal(text.includes('写入'), false)
  assert.equal(text.includes('挡下'), false)
  assert.ok(findNode(zero.tree, (node) => node.type === 'a'), 'memory-page link stays')
})

test('v2.32: mnemon-style bar — one button, label, metrics, chevron, dsw tokens (no separate 查看 button)', async () => {
  const m = await mount({ mode: 'transparent', visible: true, recalled: 2, suppressed: 3, suppressedReasons: { cooldown: 2, uncertain_tier: 1 }, encoded: 2 })
  const barButton = findNode(m.tree, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === false)
  assert.ok(barButton, 'the bar must be one button with aria-expanded')
  const btnText = textOf(barButton)
  assert.match(btnText, /本回合记忆/)
  assert.match(btnText, /带入了 2 条旧记忆/)
  assert.match(btnText, /写入 2/)
  assert.match(btnText, /挡下 3/)
  assert.match(String(barButton.props['aria-label']), /本回合记忆/)
  assert.match(String(barButton.props['aria-label']), /带入了 2 条旧记忆/)
  assert.equal(barButton.props.type, 'button')
  const mark = findNode(barButton, (node) => node.props && String(node.props.className || '').includes('dsh-life-tt-mark'))
  assert.ok(mark, 'mark icon span')
  const chevron = findNode(barButton, (node) => node.props && String(node.props.className || '').includes('dsh-life-tt-chevron'))
  assert.ok(chevron, 'chevron svg')
  assert.equal(String(chevron.props.className).includes('chevron-open'), false)
  assert.equal(findNode(m.tree, (node) => node.type === 'button' && textOf(node) === '查看'), null, 'no standalone 查看 button')
  // static CSS evidence: DSH alias tokens + mnemon-like metrics row
  assert.match(source, /--dsw-alias-label-tertiary/)
  assert.match(source, /--dsw-alias-interactive-bg-hover/)
  assert.match(source, /--dsw-focus-ring-width/)
  assert.match(source, /height:24px/)
  assert.match(source, /gap:6px/)
  assert.match(source, /padding:0 6px/)
  assert.match(source, /rotate\(180deg\)/)
  assert.match(source, /data-plugin-css/)
  await barButton.props.onClick()
  const expanded = await m.runtime.render(m.Component, m.props)
  const chevronOpen = findNode(expanded, (node) => node.props && String(node.props.className || '').includes('dsh-life-tt-chevron-open'))
  assert.ok(chevronOpen, 'chevron rotates when open')
  const openButton = findNode(expanded, (node) => node.type === 'button' && node.props && node.props['aria-expanded'] === true)
  assert.ok(openButton, 'aria-expanded=true when open')
})
