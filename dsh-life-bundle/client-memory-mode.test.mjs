/**
 * v2.60.0 — session memory mode (long / work / all) in the composer's model
 * menu: one summary row in `conversation.input.model.options` that opens a
 * keyed detail pane in `conversation.input.model.pane`, both session-scoped.
 * The control talks to the local 3210 service through the same pairing
 * channel as the rest of the panel (`/api/session-memory-modes`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
const DICT_START = 'const LIFE_MESSAGES = '
const DICT_END = ';\n    // Bound by apply'

function extractMessages() {
  const start = source.indexOf(DICT_START)
  assert.ok(start >= 0, 'client.js must embed LIFE_MESSAGES')
  const end = source.indexOf(DICT_END, start)
  assert.ok(end > start, 'LIFE_MESSAGES literal must be delimited')
  const literal = source.slice(start + DICT_START.length, end)
  return vm.runInNewContext(`(${literal})`, {}, { filename: 'life-messages.js' })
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
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
  }
  const plugin = loaded.factory((id) => {
    if (id === 'react') return React
    throw new Error('unexpected module: ' + id)
  })
  const registrations = []
  const ctx = {
    inject: plugin.inject,
    layout: { selectPanel() {} },
    slots: {
      inject(name, fn) { return fn() },
      register(spec, Component) { registrations.push({ spec, Component }); return () => {} },
    },
  }
  const dispose = plugin.apply(ctx)
  return { plugin, registrations, dispose, React }
}

test('v2.60 client registers the memory-mode row and its keyed pane on the model menu slots', () => {
  const { registrations } = loadPlugin()
  const option = registrations.find((entry) => entry.spec.name === 'conversation.input.model.options')
  assert.ok(option, 'the memory-mode row must register into conversation.input.model.options')
  assert.equal(option.spec.id, 'life-memory-mode')
  assert.equal(typeof option.Component, 'function')
  const pane = registrations.find((entry) => entry.spec.name === 'conversation.input.model.pane')
  assert.ok(pane, 'the detail pane must register into conversation.input.model.pane')
  assert.equal(pane.spec.key, 'life-memory-mode')
  assert.equal(typeof pane.Component, 'function')
  // Existing mounts must survive the new registration.
  for (const name of ['main', 'sidebar.panellist', 'settings.section', 'plugins.bundle.config', 'conversation.chat.turnTail']) {
    assert.ok(registrations.some((entry) => entry.spec.name === name), `existing mount kept: ${name}`)
  }
})

test('v2.60 controls: root row opens the pane, pane does not render without a session, three modes are offered', () => {
  const { registrations } = loadPlugin()
  const option = registrations.find((entry) => entry.spec.name === 'conversation.input.model.options')
  const pane = registrations.find((entry) => entry.spec.name === 'conversation.input.model.pane')
  // Before the async mode read completes, the row renders nothing (no flicker).
  assert.equal(option.Component({ sessionId: 's-1', openPane() {} }), null)
  // No session => the pane does not render at all.
  assert.equal(pane.Component({ sessionId: '', locked: false }), null)
  // Static contract of the row: role menuitem, menu-pane key, openPane call.
  assert.ok(source.includes("'data-model-menu-pane': 'life-memory-mode'"), 'row marks its pane key for focus return')
  assert.ok(source.includes("openPane({ key: 'life-memory-mode', title: tr('memoryMode.paneTitle') })"), 'row opens the pane')
  assert.match(source, /role: 'menuitemradio'/)
  assert.ok(source.includes("role: 'menuitem'"), 'root row uses the menu item role')
  // The three modes and their meanings live in both dictionaries.
  const M = extractMessages()
  for (const key of [
    'memoryMode.optionLabel', 'memoryMode.optionAria', 'memoryMode.paneTitle', 'memoryMode.paneHint',
    'memoryMode.mode.long', 'memoryMode.mode.work', 'memoryMode.mode.all',
    'memoryMode.desc.long', 'memoryMode.desc.work', 'memoryMode.desc.all',
    'memoryMode.saveFailed', 'memoryMode.unavailable',
  ]) {
    assert.ok(Object.hasOwn(M.zh, key), `zh has ${key}`)
    assert.ok(Object.hasOwn(M.en, key), `en has ${key}`)
  }
})

test('v2.60 control wiring: reads and writes through the existing pairing channel, default all, ARIA state', () => {
  // Read: per-session query on the existing list endpoint.
  assert.ok(source.includes("'/api/session-memory-modes?sessionId=' + encodeURIComponent(String(sessionId))"))
  // Write: POST with sessionId + mode on the same endpoint.
  assert.ok(source.includes("api(token, '/api/session-memory-modes', 'POST', { sessionId: String(sessionId), mode: next })"))
  // Unknown / missing mode falls back to all (default).
  assert.ok(source.includes("return MEMORY_MODE_VALUES.indexOf(mode) === -1 ? 'all' : mode;"))
  assert.ok(source.includes("const MEMORY_MODE_VALUES = ['long', 'work', 'all'];"))
  // ARIA: radio semantics + failure alert + focus placement.
  assert.ok(source.includes("'aria-checked': checked ? 'true' : 'false'"))
  assert.ok(source.includes("role: 'alert'"))
  assert.ok(source.includes('autoFocus: checked'))
  // The row is hidden unless a session and a loaded mode exist.
  assert.ok(source.includes('if (!sessionId || !mode) return null;'))
  // Local auto-pair is reused (a browser that never opened the panel still works).
  assert.ok(source.includes('async function ensureLifeToken()'))
  assert.ok(source.includes("'/api/pair'"))
})
