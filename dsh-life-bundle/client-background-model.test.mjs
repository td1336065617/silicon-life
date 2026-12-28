/**
 * FR-56 (v2.0.0 §4) — the DSH panel only *displays* the background process
 * model (read-only). Editing stays on the 3210 settings page; the panel must
 * never write model configuration.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

test('panel background-model card is read-only and reads observability.model', () => {
  assert.ok(source.includes("'data-dsh-part': 'life-background-model'"), 'panel card present')
  for (const key of ['ui.337', 'ui.338', 'ui.339', 'ui.340', 'ui.341']) {
    assert.ok(source.includes(`tr('${key}'`), `panel uses ${key}`)
  }
  assert.ok(source.includes("const model = observability && observability.model ? observability.model : null"))
  assert.ok(source.includes("tr('ui.338', { current: model.current || tr('ui.015') })"))
  assert.ok(source.includes("model.current === 'follow-main' && model.resolved"))
  assert.equal(/\/api\/settings\/background-model/.test(source), false, 'panel never writes the background model')
  assert.equal(/LIFE_BACKGROUND_MODEL|backgroundModel/.test(source), false, 'panel does not resolve config itself')
})
