/**
 * v1.0 batch 5 (FR-50/FR-51; Q5; NFR-24) — DSH panel `life` namespace i18n.
 *
 * Second batch: every user-visible string in client.js now lives in the
 * embedded life dictionary (zh/en aligned); the panel follows the bound
 * DSH locale (ctx.locale.bind('life')) and falls back to the embedded zh
 * value when no locale service is present.
 *
 * Asserted here:
 *  - the locale service is injected, the `life` namespace registered with
 *    {zh,en} and bound; the tablist keeps its ARIA wiring / roving focus;
 *  - en values carry zero Chinese (proper names whitelisted), zh/en keys are
 *    identical sets and every SHARED_KEYS entry is present;
 *  - every tr('key') literal exists in both dictionaries and the dictionary
 *    has no dead keys beyond the shared vocabulary;
 *  - the source keeps no hard-coded UI Chinese outside the dictionary block
 *    and comments (the residual list is printed if it ever reappears);
 *  - rendering follows the bound locale: zh -> en -> zh re-renders with no
 *    restart and the en render leaks no Chinese.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { SHARED_KEYS, PROPER_NAMES, hasCjk } from '../life-core/i18n.mjs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
const DICT_START = 'const LIFE_MESSAGES = '
const DICT_END = ';\n    // Bound by apply'
const FULLWIDTH_PUNCT = /[\u3000-\u303f\uff00-\uffef]/

function stripProperNames(value) {
  let out = String(value ?? '')
  for (const name of PROPER_NAMES) out = out.split(name).join('')
  return out
}

function extractMessages() {
  const start = source.indexOf(DICT_START)
  assert.ok(start >= 0, 'client.js must embed LIFE_MESSAGES')
  const end = source.indexOf(DICT_END, start)
  assert.ok(end > start, 'LIFE_MESSAGES literal must be delimited')
  const literal = source.slice(start + DICT_START.length, end)
  return vm.runInNewContext(`(${literal})`, {}, { filename: 'life-messages.js' })
}

/** Remove JS line/block comments; strings/templates are kept verbatim and newlines preserved. */
function stripComments(text) {
  let out = ''
  for (let i = 0; i < text.length;) {
    const c = text[i]
    const n = text[i + 1]
    if (c === '/' && n === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      let j = i + 1
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === quote) { j += 1; break }
        j += 1
      }
      out += text.slice(i, j)
      i = j
      continue
    }
    out += c
    i += 1
  }
  return out
}

/** Blank out the LIFE_MESSAGES literal (newlines kept so line numbers still match). */
function stripDictionary(text) {
  const start = text.indexOf(DICT_START)
  const end = text.indexOf(DICT_END, start)
  assert.ok(start >= 0 && end > start, 'LIFE_MESSAGES literal must be delimited')
  const block = text.slice(start, end)
  return text.slice(0, start) + block.replace(/[^\n]/g, '') + text.slice(end)
}

/** Hard-coded UI Chinese left in code (comments and the dictionary are excluded). */
function residualCjkLines(text) {
  const scanned = stripComments(stripDictionary(text))
  const out = []
  for (const [index, line] of scanned.split('\n').entries()) {
    if (hasCjk(stripProperNames(line))) out.push(`${index + 1}: ${line.trim()}`)
  }
  return out
}

function loadPlugin(localeService) {
  let loaded = null
  const window = {
    __ModuleLoader__: { load(module) { loaded = module } },
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
  }
  vm.runInNewContext(source, {
    window, fetch: async () => { throw new Error('unused') }, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
  }, { filename: 'client.js' })
  assert.ok(loaded && typeof loaded.factory === 'function')
  const React = {
    createElement: () => null, useState: (v) => [v, () => {}], useEffect: () => {},
  }
  const plugin = loaded.factory((id) => {
    if (id === 'react') return React
    throw new Error('unexpected module: ' + id)
  })
  const registrations = []
  const ctx = {
    inject: plugin.inject,
    layout: { selectPanel() {} },
    slots: { inject(name, fn) { return fn() }, register(spec, Component) { registrations.push({ spec, Component }); return () => {} } },
    ...(localeService ? { locale: localeService } : {}),
  }
  const dispose = plugin.apply(ctx)
  return { plugin, registrations, ctx, dispose }
}

test('client injects locale, registers the `life` namespace with {zh,en} and binds it', () => {
  assert.deepEqual([...loadPlugin().plugin.inject], ['slots', 'layout', 'locale'])
  const calls = { register: [], bind: [] }
  const service = {
    register(ns, dicts) { calls.register.push({ ns, dicts }); return () => {} },
    bind(ns) {
      calls.bind.push(ns)
      return (key) => `EN:${key}`
    },
  }
  const { dispose } = loadPlugin(service)
  assert.equal(calls.register.length, 1)
  assert.equal(calls.register[0].ns, 'life')
  assert.deepEqual(Object.keys(calls.register[0].dicts).sort(), ['en', 'zh'], 'only the two baseline locales')
  assert.deepEqual(calls.bind, ['life'])
  assert.equal(typeof dispose, 'function')
  dispose()
  // A host without a locale service still applies (embedded zh dictionary).
  assert.doesNotThrow(() => loadPlugin(null))
})

test('en panel dictionary has zero Chinese (proper names whitelisted), key parity and all SHARED_KEYS', () => {
  const M = extractMessages()
  assert.deepEqual(Object.keys(M).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(M.zh).sort(), Object.keys(M.en).sort(), 'zh/en key parity')
  assert.ok(Object.keys(M.zh).length >= 480, 'the whole panel copy must live in the dictionary, found ' + Object.keys(M.zh).length)
  for (const key of SHARED_KEYS) {
    assert.ok(Object.hasOwn(M.zh, key), `zh missing shared key ${key}`)
    assert.ok(Object.hasOwn(M.en, key), `en missing shared key ${key}`)
  }
  for (const locale of ['zh', 'en']) {
    for (const [key, value] of Object.entries(M[locale])) {
      assert.equal(typeof value, 'string', `${locale} ${key} must be a string`)
      assert.ok(value.length > 0, `${locale} ${key} must not be empty`)
    }
  }
  for (const [key, value] of Object.entries(M.en)) {
    assert.equal(hasCjk(stripProperNames(value)), false, `en panel key ${key} leaks Chinese: ${value}`)
    // Audit v1.0.1 P2-2: en panel copy uses ASCII punctuation only.
    assert.equal(FULLWIDTH_PUNCT.test(value), false, `en panel key ${key} leaks full-width punctuation: ${value}`)
  }
  assert.equal(M.zh['tab.overview'], '概览')
  assert.equal(M.en['tab.overview'], 'Overview')
  assert.equal(M.en['settings.locale.en'], 'English')
  // The zh side really carries Chinese, so the en scan is not vacuous.
  assert.equal(hasCjk(M.zh['app.title']), true)
  assert.equal(hasCjk(M.zh['ui.001']), true)
})

test('client.js source keeps no hard-coded UI Chinese outside the dictionary and comments', () => {
  const residual = residualCjkLines(source)
  assert.deepEqual(residual, [], 'hard-coded UI Chinese left in client.js:\n' + residual.join('\n'))
  // Audit v1.0.1 P2-2: no full-width punctuation may be hard-coded in code
  // either (punctuation belongs to the dictionaries: ASCII in en).
  const scanned = stripComments(stripDictionary(source))
  assert.equal(FULLWIDTH_PUNCT.test(scanned), false, 'hard-coded full-width punctuation left in client.js')
  // Sanity: the scan keeps string literals and drops comments (and only comments).
  assert.equal(hasCjk(stripComments("const a = '中文'")), true)
  assert.equal(hasCjk(stripComments('// 中文注释')), false)
  assert.equal(hasCjk(stripComments('/* 中文注释 */')), false)
  // The dictionary itself is the single home for Chinese copy.
  assert.equal(hasCjk(stripComments(stripDictionary(source))), false)
})

test('every tr() key resolves in both dictionaries; no dead keys beyond the shared vocabulary', () => {
  const M = extractMessages()
  const used = new Set()
  for (const match of source.matchAll(/\btr\('([^']+)'/g)) used.add(match[1])
  const oneShot = /const ONE_SHOT_PREFIX_KEYS = \[([\s\S]*?)\];/.exec(source)
  assert.ok(oneShot, 'ONE_SHOT_PREFIX_KEYS must be declared')
  for (const match of oneShot[1].matchAll(/'([^']+)'/g)) used.add(match[1])
  assert.ok(used.size >= 440, 'expected the whole panel copy to go through the dictionary, found ' + used.size)
  for (const key of used) {
    assert.ok(Object.hasOwn(M.zh, key), `tr key missing from zh: ${key}`)
    assert.ok(Object.hasOwn(M.en, key), `tr key missing from en: ${key}`)
  }
  const shared = new Set(SHARED_KEYS)
  const dead = Object.keys(M.zh).filter((key) => !used.has(key) && !shared.has(key))
  assert.deepEqual(dead, [], 'dictionary keys defined but never used: ' + dead.join(', '))
})

test('panel tabs: tablist/tab/tabpanel ARIA wiring and ArrowLeft/Right/Home/End roving focus', () => {
  assert.match(source, /role: 'tablist'/)
  assert.match(source, /id: 'life-tab-' \+ item\.id, role: 'tab', 'aria-controls': 'life-panel'/)
  assert.match(source, /tabIndex: tab === item\.id \? 0 : -1/)
  assert.match(source, /onKeyDown: \(event\) => onTabKeyDown\(event, index\)/)
  assert.match(source, /const keys = \['ArrowLeft', 'ArrowRight', 'Home', 'End'\]/)
  assert.match(source, /event\.key === 'ArrowRight'\) next = \(index \+ 1\) % NAV\.length/)
  assert.match(source, /event\.key === 'ArrowLeft'\) next = \(index - 1 \+ NAV\.length\) % NAV\.length/)
  assert.match(source, /event\.key === 'Home'\) next = 0/)
  assert.match(source, /event\.key === 'End'\) next = NAV\.length - 1/)
  assert.match(source, /document\.getElementById\('life-tab-' \+ target\.id\)/)
  assert.match(source, /role: 'tabpanel', id: 'life-panel', 'aria-labelledby': 'life-tab-' \+ tab/)
  assert.match(source, /'aria-label': tr\('a11y\.tablistLabel'\)/)
  // NAV entries carry only ids, dictionary keys and icons: no hard-coded labels.
  assert.match(source, /\{ id: 'docs', key: 'tab\.docs', icon: '▤' \}/)
  assert.equal(/label: '资料'/.test(source), false, 'NAV labels must come from the dictionary')
})

test('panel copy resolves through the bound transform, falling back to the embedded zh dictionary', () => {
  assert.match(source, /const value = lifeTranslate\(key, params\)/)
  assert.match(source, /function interpolate\(text, params\)/)
  assert.match(source, /const zh = LIFE_MESSAGES\.zh\[key\]/)
  assert.match(source, /return interpolate\(zh, params\)/)
  assert.match(source, /tr\(item\.key\)/, 'nav labels go through the dictionary key')
  assert.match(source, /tr\('app\.title'\)/)
  assert.match(source, /tr\('status\.connected'\)/)
  assert.match(source, /tr\('ui\.001'\)/)
  assert.match(source, /offLocale = ctx\.locale\.register\('life', LIFE_MESSAGES\)/)
  assert.match(source, /lifeTranslate = ctx\.locale\.bind\('life'\)/)
  // No two-argument tr(key, 'zh literal') calls are left behind.
  assert.equal(/\btr\('[^']+',\s*'/.test(source), false, 'tr() must not carry zh literals in source')
})

/** Tiny React hook runtime (same shape as the other panel tests). */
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

function makeLocaleService() {
  const state = { active: 'zh', ns: null, dicts: null }
  return {
    state,
    register(ns, dicts) { state.ns = ns; state.dicts = dicts; return () => {} },
    bind() {
      return (key, params) => {
        const dict = state.dicts ? state.dicts[state.active] : null
        const raw = dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key
        if (!params || typeof params !== 'object') return raw
        return String(raw).replace(/\{(\w+)\}/g, (match, name) => (
          Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
        ))
      }
    },
  }
}

function loadPage(localeService) {
  let loaded = null
  const window = {
    __ModuleLoader__: { load(module) { loaded = module } },
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
  }
  vm.runInNewContext(source, {
    // A pending fetch keeps the auto-pair effect quiet so the render shows only
    // locale-dependent copy (no status message captured in the previous locale).
    window, fetch: () => new Promise(() => {}), console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
  }, { filename: 'client.js' })
  const runtime = makeRuntime()
  const plugin = loaded.factory((id) => {
    if (id === 'react') return runtime.React
    throw new Error('unexpected module: ' + id)
  })
  const registrations = []
  plugin.apply({
    inject: ['slots', 'layout', 'locale'],
    layout: { selectPanel() {} },
    slots: {
      inject(name, fn) { return fn() },
      register(spec, Component) { registrations.push({ spec, Component }); return () => {} },
    },
    locale: localeService,
  })
  const page = registrations.find((r) => r.spec.name === 'main' && r.spec.key === 'life-memory')
  assert.ok(page, 'must register the main life-memory page')
  return { runtime, LifePage: page.Component }
}

test('rendering follows the bound locale: zh -> en -> zh re-renders with no restart, en leaks no Chinese', async () => {
  const locale = makeLocaleService()
  const { runtime, LifePage } = loadPage(locale)
  assert.equal(locale.state.ns, 'life')
  const zhText = textOf(await runtime.render(LifePage, {}))
  assert.match(zhText, /概览/)
  assert.match(zhText, /先完成本地配对/)
  assert.match(zhText, /生命记忆/)

  locale.state.active = 'en'
  const enText = textOf(await runtime.render(LifePage, {}))
  assert.match(enText, /Overview/)
  assert.match(enText, /Life Memory/)
  assert.match(enText, /Finish local pairing first/)
  assert.match(enText, /Memories/)
  assert.equal(enText.includes('概览'), false, 'en render must not show the zh tab label')
  assert.equal(enText.includes('先完成本地配对'), false, 'en render must not show zh copy')
  let stripped = enText
  for (const name of PROPER_NAMES) stripped = stripped.split(name).join('')
  const leaks = [...stripped.matchAll(/[\u3400-\u9fff\uf900-\ufaff]+/g)].map((m) => m[0])
  assert.deepEqual(leaks.slice(0, 20), [], 'en render leaks Chinese UI copy: ' + leaks.slice(0, 20).join(' | '))
  const fullwidth = [...enText.matchAll(/[\u3000-\u303f\uff00-\uffef]/g)].map((m) => m[0])
  assert.deepEqual([...new Set(fullwidth)], [], 'en render leaks full-width punctuation: ' + [...new Set(fullwidth)].join(' '))

  locale.state.active = 'zh'
  const backText = textOf(await runtime.render(LifePage, {}))
  assert.match(backText, /概览/, 'switching back restores zh')
  assert.match(backText, /先完成本地配对/)
})

test('language switch: re-rendering after switching to en shows English and zero full-width punctuation', async () => {
  const locale = makeLocaleService()
  const { runtime, LifePage } = loadPage(locale)
  // Initial paint in zh.
  const zhText = textOf(await runtime.render(LifePage, {}))
  assert.match(zhText, /概览/)
  assert.match(zhText, /生命记忆/)
  // Switch the bound locale after the first render and render again.
  locale.state.active = 'en'
  const enText = textOf(await runtime.render(LifePage, {}))
  assert.match(enText, /Overview/)
  assert.match(enText, /Memories/)
  assert.match(enText, /Life Memory/)
  assert.equal(enText.includes('概览'), false, 'after switching, the zh tab label must be gone')
  assert.equal(enText.includes('生命记忆'), false, 'after switching, zh app copy must be gone')
  assert.deepEqual(
    [...new Set([...enText.matchAll(/[\u3000-\u303f\uff00-\uffef]/g)].map((m) => m[0]))],
    [],
    'after switching, the en render must not carry full-width punctuation',
  )
})
