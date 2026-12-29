/**
 * v2.38.0 置顶块（pinned snapshot）：owner 钉住的条目 + owner 人物卡 → 稳定文本块.
 * 参考 iMMIQ/fatfish：pinned notes 永不过期、永远在 snapshot 里、按 id 确定性排序。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { PINNED_SNAPSHOT, loadPinnedSnapshot, buildPinnedSectionText } from './pinned-snapshot.mjs'
import { upsertPerson } from './people.mjs'

const BASE = {
  subject_id: 'default', kind: 'fact', status: 'active', derivation: 'direct', injectable: 1,
  tier: 'core', confidence: 0.9, importance: 0.5, strength: 0.5,
  evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'c1' }]),
  source_envelope_id: null, created_at: 1000, updated_at: 1000,
}

function setup() {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', role: 'user', content: '一段旧经历', createdAt: 1000 })
  return store
}

test('v2.38 pinned: 没有置顶条目也没有 owner → 不出块', () => {
  const store = setup()
  assert.equal(buildPinnedSectionText(loadPinnedSnapshot(store, 'default')), '')
})

test('v2.38 pinned: 只收 owner 钉住的（injectable=1 / core / direct）；derived_summary 不进；按 importance→strength→id 稳定排序', () => {
  const store = setup()
  store.insertMemoryEntry({ ...BASE, id: 'p-low', content: '低优先的置顶记忆' })
  store.insertMemoryEntry({ ...BASE, id: 'p-high', content: '高优先的置顶记忆', importance: 0.9, strength: 0.9 })
  store.appendEpisode({ id: 'ep-2', subjectId: 'default', role: 'user', content: '另一段旧经历', createdAt: 2000 })
  store.insertMemoryEntry({
    ...BASE, id: 'p-derived', content: '睡出来的摘要不是置顶', derivation: 'derived_summary', injectable: 0, tier: 'standard',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'episode', id: 'ep-2' }]),
  })
  store.insertMemoryEntry({ ...BASE, id: 'p-std', content: '没钉的普通条目', tier: 'standard' })
  const snap = loadPinnedSnapshot(store, 'default')
  assert.deepEqual(snap.entries.map((e) => e.id), ['p-high', 'p-low'])
  const text = buildPinnedSectionText(snap)
  assert.ok(text.startsWith('<life-pinned>'))
  assert.ok(text.includes('- 高优先的置顶记忆'))
  assert.ok(text.indexOf('高优先的置顶记忆') < text.indexOf('低优先的置顶记忆'))
  assert.ok(!text.includes('睡出来的摘要'))
  assert.ok(!text.includes('没钉的普通条目'))
})

test('v2.38 pinned: owner 人物卡进块（名字/称呼/关系/备注）；上限与整体字数受控', () => {
  const store = setup()
  upsertPerson(store.db, {
    subjectId: 'default', externalId: '10001', displayName: '阿鱼',
    alias: '主人', relation: '主人', note: '喜欢蓝色', isOwner: true,
  })
  const snap = loadPinnedSnapshot(store, 'default')
  assert.equal(snap.owner.displayName, '阿鱼')
  const text = buildPinnedSectionText(snap)
  assert.ok(text.includes('主人：阿鱼'))
  assert.ok(text.includes('称呼：主人'))
  assert.ok(text.includes('关系：主人'))
  assert.ok(text.includes('备注：喜欢蓝色'))

  const many = Array.from({ length: 20 }, (_, i) => ({ id: 'x' + i, content: '一条很长的置顶记忆内容'.repeat(5) + i }))
  const big = buildPinnedSectionText({ entries: many, owner: snap.owner })
  assert.ok(big.length <= PINNED_SNAPSHOT.maxChars, `length ${big.length} <= ${PINNED_SNAPSHOT.maxChars}`)
  assert.ok(big.endsWith('</life-pinned>'), 'truncated text still closes the tag')
  const count = (big.match(/^- /gm) ?? []).length
  assert.ok(count <= PINNED_SNAPSHOT.maxPinnedEntries, `entries ${count} <= ${PINNED_SNAPSHOT.maxPinnedEntries}`)
})

test('v2.39.0 pinned: owner 人物卡两段化 — 稳定常驻（稳定：）与近期（近期：）都进块', () => {
  const store = setup()
  upsertPerson(store.db, {
    subjectId: 'default', externalId: '10001', displayName: '阿鱼', alias: '主人', relation: '主人',
    staticNote: '喜欢蓝色，做设计', dynamicNote: '最近在准备考试', isOwner: true,
  })
  const text = buildPinnedSectionText(loadPinnedSnapshot(store, 'default'))
  assert.ok(text.includes('稳定：喜欢蓝色，做设计'))
  assert.ok(text.includes('近期：最近在准备考试'))
  assert.ok(text.length <= PINNED_SNAPSHOT.maxChars)
})
