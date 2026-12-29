/**
 * v2.21.0 C-9: 新表必须同时登记进 delete-inventory 的 DB_COUNT_TABLES 与
 * governance-chain-export 的 LIFE_DB_TABLES（v7→v8 的 initiatives / identity_proposals 曾
 * 没有任何定向断言，靠人工记得加）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DB_COUNT_TABLES } from './delete-inventory.mjs'
import { LIFE_DB_TABLES } from './governance-chain-export.mjs'
import { LifeStore } from './index.mjs'
import { IMPORT_EXPORT_KEYS } from './import-preview.mjs'
import { RESTORE_FILTER_TABLES } from './restore-package.mjs'

test('v2.21.0 C-9: initiatives + identity_proposals are in both table inventories', () => {
  for (const table of ['initiatives', 'identity_proposals', 'people', 'mood_states', 'relationship_events']) {
    assert.ok(DB_COUNT_TABLES.includes(table), `delete-inventory DB_COUNT_TABLES missing ${table}`)
    assert.ok(LIFE_DB_TABLES.includes(table), `governance-chain-export LIFE_DB_TABLES missing ${table}`)
  }
  assert.ok(Object.isFrozen(DB_COUNT_TABLES))
  assert.ok(Object.isFrozen(LIFE_DB_TABLES))
})

// v2.42.0 审计 P1-1: 新表不仅要在删除/治理清单里，还要在导出/导入/恢复三面都覆盖。
test('v2.42.0 P1-1 + v2.44.0 P1-3: people / mood_states / relationshipEvents are covered by export, import-preview and restore-merge', () => {
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('s1', 'export')
    const exported = store.exportSubject('s1')
    for (const key of ['people', 'moodStates', 'relationshipEvents']) {
      assert.ok(Array.isArray(exported[key]), `exportSubject missing ${key}`)
      assert.ok(IMPORT_EXPORT_KEYS.includes(key), `IMPORT_EXPORT_KEYS missing ${key}`)
    }
  } finally { store.close() }
  for (const table of ['people', 'mood_states', 'relationship_events']) {
    assert.ok(RESTORE_FILTER_TABLES.includes(table), `RESTORE_FILTER_TABLES missing ${table}`)
  }
})
