/**
 * v1.0 batch 5 (FR-50/FR-51; Q5; NFR-24) — DSH panel: injects the locale
 * service, registers its `life` namespace with {zh,en}, binds it, and carries
 * the shared keys. en interface strings have zero Chinese (proper names
 * whitelisted); the tablist gets id/aria-controls/aria-labelledby plus
 * ArrowLeft/Right/Home/End roving focus.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { SHARED_KEYS, PROPER_NAMES, hasCjk } from '../life-core/i18n.mjs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

function stripProperNames(value) {
  let out = String(value ?? '')
  for (const name of PROPER_NAMES) out = out.split(name).join('')
  return out
}

function extractMessages() {
  const marker = 'const LIFE_MESSAGES = '
  const start = source.indexOf(marker)
  assert.ok(start >= 0, 'client.js must embed LIFE_MESSAGES')
  const end = source.indexOf(';\n    // Bound by apply', start)
  assert.ok(end > start, 'LIFE_MESSAGES literal must be delimited')
  const literal = source.slice(start + marker.length, end)
  return vm.runInNewContext(`(${literal})`, {}, { filename: 'life-messages.js' })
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
  // A host without a locale service still applies (embedded zh literals).
  assert.doesNotThrow(() => loadPlugin(null))
})

test('en panel dictionary has zero Chinese (proper names whitelisted), key parity and all SHARED_KEYS', () => {
  const M = extractMessages()
  assert.deepEqual(Object.keys(M).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(M.zh).sort(), Object.keys(M.en).sort(), 'zh/en key parity')
  for (const key of SHARED_KEYS) {
    assert.ok(Object.hasOwn(M.zh, key), `zh missing shared key ${key}`)
    assert.ok(Object.hasOwn(M.en, key), `en missing shared key ${key}`)
  }
  for (const [key, value] of Object.entries(M.en)) {
    assert.equal(hasCjk(stripProperNames(value)), false, `en panel key ${key} leaks Chinese: ${value}`)
  }
  assert.equal(M.zh['tab.overview'], '概览')
  assert.equal(M.en['tab.overview'], 'Overview')
  assert.equal(M.en['settings.locale.en'], 'English')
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
  assert.match(source, /'aria-label': tr\('a11y\.tablistLabel', '生命记忆导航'\)/)
})

test('panel copy resolves through the bound transform with a zh literal fallback', () => {
  assert.match(source, /const value = lifeTranslate\(key\)/)
  assert.match(source, /tr\(item\.key, item\.label\)/, 'nav labels go through the dictionary key')
  assert.match(source, /tr\('app\.title', '生命记忆'\)/)
  assert.match(source, /tr\('status\.connected', '已配对 · 已连接本地服务'\)/)
  assert.match(source, /offLocale = ctx\.locale\.register\('life', LIFE_MESSAGES\)/)
  assert.match(source, /lifeTranslate = ctx\.locale\.bind\('life'\)/)
})
