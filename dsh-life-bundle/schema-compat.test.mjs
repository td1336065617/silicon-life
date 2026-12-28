/**
 * v2.12.1 热修回归：DSH 宿主 JSON Schema 校验器不接受 type 数组
 * （JsonSchemaError: schema.properties.epoch.type must be ...）。
 * 锁住 sandbox-tools 的所有输入/输出 schema：递归扫描不得出现 Array.isArray(schema.type)，
 * 源码里也不得有 `type: [` 写法（v2.12.0 的 IDENTITY_PROPOSE_OUTPUT_SCHEMA.epoch 犯过）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LifeStore } from '../life-core/index.mjs'
import { createSandboxTools } from './sandbox-tools.js'

function scanTypeArrays(schema, path = 'schema', bad = []) {
  if (!schema || typeof schema !== 'object') return bad
  if (Array.isArray(schema.type)) bad.push(`${path}.type`)
  for (const [key, value] of Object.entries(schema)) {
    if (value && typeof value === 'object') scanTypeArrays(value, `${path}.${key}`, bad)
  }
  return bad
}

test('sandbox-tools schemas and source: no JSON schema type arrays', () => {
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('s1', 'test')
    const defs = createSandboxTools({ store, subjectId: 's1' })
    assert.ok(defs.length >= 4, 'four tools registered')
    for (const def of defs) {
      assert.deepEqual(scanTypeArrays(def.parameters, `${def.name}.parameters`), [], `${def.name} parameters`)
      assert.deepEqual(scanTypeArrays(def.output?.schema, `${def.name}.output`), [], `${def.name} output schema`)
    }
    const source = readFileSync(new URL('./sandbox-tools.js', import.meta.url), 'utf8')
    assert.equal(/type:\s*\[/.test(source), false, 'no `type: [...]` array in sandbox-tools.js source')
  } finally { store.close() }
})
