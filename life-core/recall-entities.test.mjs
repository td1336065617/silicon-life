/**
 * v2.39.0 实体信号进检索打分（recall-entities）: query→entity 命中 → entityScore;
 * 关系证据 → episode；core.recall 排序里生效。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { createEntity, createRelation } from './graph.mjs'
import { findQueryEntities, evidenceEpisodeIdsForEntities, applyEntityBoost } from './recall-entities.mjs'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function entry(id, content, extra = {}) {
  return {
    id, subjectId: 'default', kind: 'fact', content,
    derivation: 'direct', injectable: 1, status: 'active',
    confidence: 0.9, importance: 0.5, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-proj' }, { type: 'candidate', id: 'c1' }]),
    source_envelope_id: null, version: 1,
    created_at: NOW - 20 * DAY, updated_at: NOW - 20 * DAY,
    ...extra,
  }
}

function setup() {
  const store = new LifeStore(':memory:', { backup: false })
  store.appendEpisode({ id: 'ep-proj', subjectId: 'default', content: '小林在忙青禾项目', createdAt: NOW - 10 * DAY, role: 'user' })
  const xiaolin = createEntity(store, {
    subjectId: 'default', type: 'person', canonicalName: '小林', aliases: ['林工'],
    status: 'confirmed', actor: 'owner', now: NOW - 30 * DAY,
  })
  const qinghe = createEntity(store, {
    subjectId: 'default', type: 'project', canonicalName: '青禾', aliases: ['青禾项目'],
    status: 'confirmed', actor: 'owner', now: NOW - 30 * DAY,
  })
  return { store, xiaolin: xiaolin.entity.id, qinghe: qinghe.entity.id }
}

test('v2.39 entities: findQueryEntities 只认已确认实体，canonical 或别名出现在问句里都算', () => {
  const { store } = setup()
  try {
    const a = findQueryEntities(store.db, { subjectId: 'default', query: '小林在忙什么项目' })
    assert.equal(a.length, 1)
    assert.equal(a[0].canonicalName, '小林')
    const b = findQueryEntities(store.db, { subjectId: 'default', query: '林工最近怎么样' })
    assert.equal(b.length, 1)
    assert.equal(b[0].alias, '林工')
    assert.deepEqual(findQueryEntities(store.db, { subjectId: 'default', query: '今天天气不错' }), [])
  } finally { store.close() }
})

test('v2.39 entities: applyEntityBoost — 内容命中实体 → entityScore/hybridScore；不命中不动', () => {
  const matches = [{ alias: '小林', entityId: 'entity:x', canonicalName: '小林', type: 'person' }]
  const rows = [
    { id: 'a', content: '小林在忙青禾项目', hybridScore: 0.5, score: 0.5 },
    { id: 'b', content: '今天天气不错', hybridScore: 0.5, score: 0.5 },
  ]
  const touched = applyEntityBoost(rows, matches)
  assert.equal(touched, 1)
  assert.deepEqual(rows[0].entityHits, ['小林'])
  assert.equal(rows[0].entityScore, 0.05)
  assert.ok(Math.abs(rows[0].hybridScore - 0.55) < 1e-9)
  assert.equal(rows[1].entityScore, undefined)
  assert.equal(rows[1].hybridScore, 0.5)
})

test('v2.39 entities: 已确认关系证据指向的 episode 也算命中（图可溯源）', () => {
  const { store, xiaolin, qinghe } = setup()
  try {
    createRelation(store, {
      subjectId: 'default', fromEntityId: xiaolin, toEntityId: qinghe, kind: 'works_on',
      status: 'confirmed', confidence: 0.9, originType: 'user_direct',
      evidence: [{ evidence_kind: 'episode', evidence_ref: 'episode:ep-proj', source_key: 'episode:ep-proj' }],
      actor: 'owner', now: NOW - 10 * DAY,
    })
    const ids = evidenceEpisodeIdsForEntities(store.db, { subjectId: 'default', entityIds: [xiaolin] })
    assert.deepEqual([...ids], ['ep-proj'])
    const rows = [{ id: 'ep-proj', source_kind: 'episode', content: '一段没提名字的原文' }]
    assert.equal(applyEntityBoost(rows, [{ alias: '小林', entityId: xiaolin, canonicalName: '小林' }], { evidenceEpisodeIds: ids }), 1)
    assert.deepEqual(rows[0].entityHits, ['小林'])
  } finally { store.close() }
})

test('v2.39 entities: core.recall 同步路径里实体信号把命中实体的条目排到前面（可关）', async () => {
  const { store } = setup()
  try {
    store.insertMemoryEntry(entry('me-xiaolin', '小林和青禾项目有关，最近在忙'))
    store.insertMemoryEntry(entry('me-decoy', '最近在忙什么项目，忙着学吉他'))
    const core = new LifeCore(store, DeterministicModel, { now: () => NOW })
    const query = '小林在忙什么项目'

    const on = await core.recall(query, { budget: 3, timeWindow: false })
    assert.equal(on[0].id, 'me-xiaolin')
    assert.deepEqual(on[0].entityHits, ['小林'])

    const off = await core.recall(query, { budget: 3, timeWindow: false, entityBoost: false })
    assert.equal(off[0].id, 'me-decoy', '关掉实体信号后 FTS 更强的 decoy 排前')
  } finally { store.close() }
})
