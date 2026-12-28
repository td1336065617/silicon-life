/**
 * v2.1.1 FR-63 (B) — the DSH panel only *displays* the background process
 * model switch / disclosure state (read-only). Editing and the data-free
 * probe stay owner-explicit on the local 3210 page; this panel must never
 * call the model or write the switch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

test('panel process-model card is read-only and reads settingsView.processModel', () => {
  assert.ok(source.includes("'data-dsh-part': 'life-process-model'"), 'panel card present')
  for (const key of ['ui.342', 'ui.343', 'ui.344', 'ui.345', 'ui.346', 'ui.347', 'ui.348']) {
    assert.ok(source.includes(`tr('${key}'`), `panel uses ${key}`)
  }
  assert.ok(source.includes('const pm = settingsView && settingsView.processModel ? settingsView.processModel : null'))
  assert.ok(source.includes("pm.enabled === true ? tr('ui.345') : tr('ui.346')"))
  assert.ok(source.includes("pm.noticeSeen === true ? tr('ui.347') : tr('ui.348')"))
  assert.equal(/\/api\/settings\/process-model/.test(source), false, 'panel never writes the process model switch')
  assert.equal(/\/api\/processes\/model-probe/.test(source), false, 'panel never runs the probe')
  assert.equal(/processModel.*complete\s*\(/.test(source), false, 'panel never calls a model for process_model')
})
