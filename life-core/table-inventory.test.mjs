/**
 * v2.21.0 C-9: 新表必须同时登记进 delete-inventory 的 DB_COUNT_TABLES 与
 * governance-chain-export 的 LIFE_DB_TABLES（v7→v8 的 initiatives / identity_proposals 曾
 * 没有任何定向断言，靠人工记得加）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DB_COUNT_TABLES } from './delete-inventory.mjs'
import { LIFE_DB_TABLES } from './governance-chain-export.mjs'

test('v2.21.0 C-9: initiatives + identity_proposals are in both table inventories', () => {
  for (const table of ['initiatives', 'identity_proposals', 'people', 'mood_states', 'relationship_events']) {
    assert.ok(DB_COUNT_TABLES.includes(table), `delete-inventory DB_COUNT_TABLES missing ${table}`)
    assert.ok(LIFE_DB_TABLES.includes(table), `governance-chain-export LIFE_DB_TABLES missing ${table}`)
  }
  assert.ok(Object.isFrozen(DB_COUNT_TABLES))
  assert.ok(Object.isFrozen(LIFE_DB_TABLES))
})
