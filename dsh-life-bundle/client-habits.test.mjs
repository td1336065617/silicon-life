/**
 * FR-60 §3.5 — the DSH panel habit list is read-only and renders the safe
 * projection (no raw `x.result` concatenation, no delete button).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

test('panel habits list uses the safe summary keys and has no delete button', () => {
  assert.equal(source.includes("${x.result ? ' → ' + x.result : ''}"), false, 'no raw result concatenation')
  assert.equal(/\/api\/habit\/delete/.test(source), false, 'panel no longer deletes habits')
  for (const key of ['ui.333', 'ui.334', 'ui.335', 'ui.336']) {
    assert.ok(source.includes(`tr('${key}'`), `panel uses ${key}`)
  }
  assert.ok(source.includes("tr('ui.333', { outcome: x.result.outcome, n: x.result.evidenceCount })"))
  assert.ok(source.includes("x.evidenceState && x.evidenceState !== 'active'"), 'non-active rows show a placeholder')
})
