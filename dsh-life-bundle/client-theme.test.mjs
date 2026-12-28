/**
 * Panel theme contract: the DSH panel must consume the host's real design
 * tokens (…--dsw-alias-bg-layer-*, --dsw-alias-border-l*, --dsw-alias-label-*,
 * --dsw-alias-state-*, --dsw-radius-*, --dsw-font-mono) instead of the old
 * non-existent aliases (--dsw-alias-border / --dsw-alias-bg-secondary / …)
 * whose light fallbacks (#d9dee7 …) showed up as bright borders on DSH's dark
 * theme. Also guards the flat "instrument" look: no purple gradient brand
 * mark, and the scoped hover/focus CSS is present.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
const themeStart = source.indexOf('const MONO = ')
const themeEnd = source.indexOf('const box = theme.panel;')
assert.ok(themeStart > 0 && themeEnd > themeStart, 'client.js must keep the theme block')
const themeBlock = source.slice(themeStart, themeEnd)

test('panel theme uses real DSH design tokens, not the old bogus aliases', () => {
  for (const tok of [
    '--dsw-alias-bg-layer-1', '--dsw-alias-border-l2', '--dsw-alias-border-l3', '--dsw-alias-border-l4',
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
    '--dsw-alias-state-business-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-danger-primary', '--dsw-radius-md', '--dsw-radius-sm', '--dsw-font-mono',
  ]) assert.ok(themeBlock.includes(tok), `theme must use ${tok}`)
  for (const bad of [
    'var(--dsw-alias-border,', 'var(--dsw-alias-bg-secondary', 'var(--dsw-alias-text,',
    'var(--dsw-alias-bg-primary', 'var(--dsw-alias-text-success', 'var(--dsw-alias-text-warning',
  ]) {
    assert.ok(!themeBlock.includes(bad), `theme must not use the undefined alias ${bad}`)
    assert.ok(!source.includes(bad), `client.js must not fall back to ${bad} anywhere`)
  }
})

test('panel look is instrument-like, not "AI purple gradient"', () => {
  assert.ok(!themeBlock.includes('#8b5cf6'), 'no purple gradient accent in the theme block')
  assert.ok(!themeBlock.includes('linear-gradient(135deg'), 'no diagonal gradient brand mark')
  assert.ok(themeBlock.includes('radial-gradient(rgba(79,166,232,.10) 1px'), 'page keeps the subtle dot grid')
  assert.ok(themeBlock.includes("boxShadow: 'inset 2px 0 0 ' + TOK.accent"), 'active tab uses a left accent rail')
  assert.ok(themeBlock.includes('fontVariantNumeric'), 'figures are tabular in stat/meta styles')
})

test('scoped interaction CSS is present and token-based', () => {
  assert.ok(source.includes('const LIFE_PANEL_CSS'), 'panel-scoped CSS constant missing')
  for (const frag of [
    'button[role="tab"]:hover', 'button:focus-visible', '::selection',
    '::-webkit-scrollbar-thumb', '[data-dsh-part="life-page"]',
  ]) assert.ok(source.includes(frag), `panel CSS must include ${frag}`)
  assert.ok(source.includes("h('style', { 'data-dsh-part': 'life-panel-css' }, LIFE_PANEL_CSS)"), 'panel CSS must be rendered')
})

test('no helper call / React element is passed in a style prop (crash guard)', () => {
  // Real crash: the 更多 tab passed `badge('Muted')` (a React element) as
  // `style`; React does String(value) on style values and died on the
  // element's $$typeof Symbol, unmounting the whole slot until reload.
  const off = source.match(/style:\s*[A-Za-z_$][A-Za-z0-9_$]*\s*\(/g) || []
  assert.deepEqual(off, [], `style prop takes a style object, not a helper call: ${off.join(', ')}`)
  assert.ok(!source.includes("style: badge("), 'the 更多 tab badge must use theme.badge, not the badge() element helper')
  assert.ok(source.includes("h('span', { style: { ...theme.badge, ...theme.badgeMuted } }, tr('ui.335'))"), 'the 更多 tab badge uses the muted badge style')
})
