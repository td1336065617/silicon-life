import test from 'node:test'
import assert from 'node:assert/strict'
import { formatRecallImpression } from './impression.mjs'

test('recall impression is first-person, budgeted and hides internal ids', () => {
  const result = formatRecallImpression([{ id: 'e1', content: '旧事一' }, { id: 'e2', content: '旧事二' }], { maxItems: 1, maxChars: 80 })
  assert.equal(result.count, 1)
  assert.match(result.text, /^我隐约记得/)
  assert.equal(result.text.includes('e1'), false)
  assert.equal(result.selectedIds[0], 'e1')
  assert.ok(result.text.length <= 80)
})
