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


/**
 * v2.64.0 — theme adaptation. Skin plugins (xinghai-heart, whale-fantasy,
 * maid-atelier) make the menu's `--dsw-alias-bg-base` transparent, so a
 * transparent memory-mode row/pane shows white text on the wallpaper. The
 * control now carries its own surface (`--dsw-alias-bg-overlay` under a
 * `--dsw-alias-bg-base` wash, Canvas fallback), a visible focus ring, an
 * opaque hover background, secondary (not tertiary) state text, and no
 * hard-coded light/dark colour.
 */
function memoryModeCss() {
  const start = source.indexOf('const MEMORY_MODE_CSS = [')
  assert.ok(start >= 0, 'client.js must embed MEMORY_MODE_CSS')
  const literalStart = start + 'const MEMORY_MODE_CSS = '.length
  const end = source.indexOf("].join('');", literalStart)
  assert.ok(end > literalStart, 'MEMORY_MODE_CSS literal must be delimited')
  const literal = source.slice(literalStart, end + 1)
  return vm.runInNewContext(`(${literal})`, {}, { filename: 'memory-mode-css.js' }).join('')
}

function ruleBody(css, selector) {
  const start = css.indexOf(selector + '{')
  assert.ok(start >= 0, `memory-mode CSS must contain ${selector}`)
  const end = css.indexOf('}', start)
  assert.ok(end > start, `${selector} rule must be closed`)
  return css.slice(start + selector.length + 1, end)
}

test('v2.64 memory-mode control carries its own surface so skins cannot wash it out', () => {
  const css = memoryModeCss()
  for (const selector of ['.dsh-life-mm-opt', '.dsh-life-mm-pane']) {
    const body = ruleBody(css, selector)
    // Own surface: opaque-ish overlay, washed with bg-base so the default
    // (non-skin) dark theme keeps its own dark bg instead of a grey block.
    assert.ok(body.includes('background-color:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,Canvas))'), `${selector} needs the overlay surface`)
    assert.ok(body.includes('background-image:linear-gradient(var(--dsw-alias-bg-base,transparent),var(--dsw-alias-bg-base,transparent))'), `${selector} needs the bg-base wash`)
    assert.ok(body.includes('border:1px solid var(--dsw-alias-border-l1,transparent)'), `${selector} needs a border`)
    assert.ok(body.includes('color:var(--dsw-alias-label-primary,CanvasText)'), `${selector} text must fall back to CanvasText`)
  }
  // Text colours fall back to CanvasText instead of hard-coded colours.
  assert.ok(ruleBody(css, '.dsh-life-mm-optionDesc').includes('color:var(--dsw-alias-label-secondary,CanvasText)'))
  assert.ok(ruleBody(css, '.dsh-life-mm-hint').includes('color:var(--dsw-alias-label-secondary,CanvasText)'))
  // State / chevron / radio use secondary (tertiary was too faint on the overlay).
  assert.ok(ruleBody(css, '.dsh-life-mm-state').includes('color:var(--dsw-alias-label-secondary,CanvasText)'))
  assert.ok(ruleBody(css, '.dsh-life-mm-chevron').includes('color:var(--dsw-alias-label-secondary,CanvasText)'))
  assert.ok(ruleBody(css, '.dsh-life-mm-radio').includes('border:1.5px solid var(--dsw-alias-label-secondary,CanvasText)'))
  assert.ok(!/\.dsh-life-mm-(state|chevron|radio)\{[^}]*--dsw-alias-label-tertiary/.test(css), 'no tertiary labels in the control')
  // Hover keeps an opaque background and skips disabled rows.
  for (const selector of ['.dsh-life-mm-opt:hover:not(:disabled)', '.dsh-life-mm-option:hover:not(:disabled)']) {
    const body = ruleBody(css, selector)
    assert.ok(body.includes('background'), `${selector} must change the background`)
    assert.ok(body.includes('var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))'), `${selector} must use the opaque hover token`)
  }
  // Keyboard focus must stay visible (the hover-solid token is nearly the
  // same luminance as the new surface: 1.01..1.58 across the skins).
  for (const selector of ['.dsh-life-mm-opt:focus-visible', '.dsh-life-mm-option:focus-visible']) {
    const body = ruleBody(css, selector)
    assert.ok(body.includes('outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))'), `${selector} must show a focus ring`)
  }
  // Error text mixes the error token towards the label colour so it stays
  // readable on light translucent surfaces (maid-atelier: 4.31 -> 5.72).
  assert.ok(ruleBody(css, '.dsh-life-mm-error').includes('color-mix(in srgb,var(--dsw-alias-state-error-primary,CanvasText) 82%,var(--dsw-alias-label-primary,CanvasText))'))
  // No hard-coded colours in the memory-mode CSS (theme tokens / Canvas only).
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'memory-mode CSS must not hard-code hex colours')
  assert.ok(!/rgba?\(/.test(css), 'memory-mode CSS must not hard-code rgb colours')
  assert.ok(!css.includes('!important'), 'memory-mode CSS must not use !important')
})

test('v2.64 surface contrast holds for the known translucent skin overlays', () => {
  // Skin values read from ~/.dsh/skins/*/skin.css at fix time (2026-12-29):
  // bg-overlay (alpha), label-primary, label-secondary, error-primary.
  const cases = [
    { name: 'xinghai-heart', bg: [8, 26, 60, 0.92], primary: [233, 242, 251], secondary: [157, 184, 214], error: [255, 110, 138] },
    { name: 'whale-fantasy', bg: [10, 16, 32, 0.92], primary: [232, 241, 255], secondary: [143, 168, 204], error: [255, 110, 138] },
    { name: 'maid-atelier light', bg: [248, 250, 255, 0.96], primary: [23, 35, 71], secondary: [77, 93, 127], error: [236, 19, 19] },
    { name: 'maid-atelier dark', bg: [13, 25, 59, 0.97], primary: [231, 236, 247], secondary: [189, 201, 227], error: [242, 90, 90] },
  ]
  const lum = (c) => {
    const v = c.map((x) => { const s = x / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
  }
  const ratio = (a, b) => { const [hi, lo] = lum(a) >= lum(b) ? [lum(a), lum(b)] : [lum(b), lum(a)]; return (hi + 0.05) / (lo + 0.05) }
  const mix = (a, b, t) => a.map((x, i) => x * t + b[i] * (1 - t))
  for (const c of cases) {
    for (const under of [[255, 255, 255], [0, 0, 0]]) {
      // The CSS puts a bg-base wash on top; the skins' bg-base is 6–13 % black
      // (maid: transparent), so this is the conservative read of the surface.
      const bg = c.bg.slice(0, 3).map((x, i) => x * c.bg[3] + under[i] * (1 - c.bg[3]))
      const where = `${c.name} over ${under[0] ? 'white' : 'black'}`
      assert.ok(ratio(c.primary, bg) >= 4.5, `${where}: primary ${ratio(c.primary, bg).toFixed(2)} < 4.5`)
      assert.ok(ratio(c.secondary, bg) >= 4.5, `${where}: secondary ${ratio(c.secondary, bg).toFixed(2)} < 4.5`)
      const mixed = mix(c.error, c.primary, 0.82)
      assert.ok(ratio(mixed, bg) >= 4.5, `${where}: error ${ratio(mixed, bg).toFixed(2)} < 4.5`)
    }
  }
})
