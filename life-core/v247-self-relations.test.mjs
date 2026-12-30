/**
 * v2.47.0：「我的关系（以我为中心）」派生视图 + 世界图排除自己.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { LifeStore } from './index.mjs'
import { buildSelfRelations } from './self-relations.mjs'
import { validateGraphExtractionOutput, isSelfReferenceName, collectGraphWork } from './graph-extraction.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const NOW = new Date(2026, 11, 29, 18, 0, 0).getTime()

function freshStore(t) {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('default', 'test')
  store.createGenesis({
    subjectId: 'default', createdBy: 'owner', host: 'local',
    modelProvider: 'qianwen', modelId: 'test-model', seedHash: 'seed-hash',
  })
  return store
}

test('v2.47.0 我的关系：契约/人物卡/关系事件/关系印象/偏好 都汇总进来', (t) => {
  const store = freshStore(t)
  store.createIdentityContract({ subjectId: 'default', voiceAndName: { name: '蓝色大肥鱼', selfName: '我', tone: '软软的' } })
  const saved = store.upsertPerson({
    subjectId: 'default', externalId: '1000000001', displayName: '用户', alias: '用户', relation: '主人',
    isOwner: true, staticNote: '爱吃海鲜', dynamicNote: '最近在忙插件',
  })
  assert.equal(saved.ok, true)
  const personId = saved.person.id
  store.db.prepare(`INSERT INTO relationship_events
    (id, subject_id, person_id, kind, delta, evidence_ref, day, source, created_at, updated_at)
    VALUES ('re-1', 'default', ?, 'thanks', 1, 'chat:1', '2026-12-29', 'test', ?, ?)`).run(personId, NOW, NOW)
  store.db.prepare(`INSERT INTO relationships
    (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES ('rel-1', 'default', '用户', '主人，一直在帮忙', '[]', ?, 2, 0, NULL, 1)`).run(NOW)
  store.db.prepare(`INSERT INTO memory_entries
    (id, subject_id, kind, content, content_hash, created_at, updated_at)
    VALUES ('me-1', 'default', 'preference', '喜欢吃海鲜', 'h1', ?, ?)`).run(NOW, NOW)

  const view = buildSelfRelations(store, { subjectId: 'default', now: NOW })
  assert.equal(view.self.name, '蓝色大肥鱼')
  assert.equal(view.self.selfName, '我')
  assert.equal(view.people.length, 1)
  const p = view.people[0]
  assert.equal(p.isOwner, true)
  assert.equal(p.displayName, '用户')
  // v2.69.1：owner 的展示档位是「专属联结」（不再按 weight 落旧档）。
  assert.equal(p.band, 'owner_exclusive')
  assert.equal(p.bandName, '专属联结')
  assert.equal(p.staticNote, '爱吃海鲜')
  assert.equal(p.dynamicNote, '最近在忙插件')
  assert.equal(p.eventCount, 1)
  assert.equal(p.recentEvents[0].kind, 'thanks')
  assert.equal(view.preferences.length, 1)
  assert.equal(view.preferences[0].content, '喜欢吃海鲜')
  assert.equal(view.relationshipSummaries.length, 1)
  assert.equal(view.relationshipSummaries[0].target, '用户')
  assert.equal(view.recentEvents.length, 1)
  assert.equal(view.counts.people, 1)
  assert.equal(view.counts.events, 1)
})

test('v2.47.0 我的关系：空库降级为空列表，不抛', (t) => {
  const store = freshStore(t)
  const view = buildSelfRelations(store, { subjectId: 'default', now: NOW })
  assert.equal(view.self.name, '')
  assert.deepEqual(view.people, [])
  assert.deepEqual(view.preferences, [])
  assert.deepEqual(view.relationshipSummaries, [])
  assert.deepEqual(view.recentEvents, [])
  assert.deepEqual(view.counts, { people: 0, preferences: 0, relationshipSummaries: 0, events: 0, things: 0 })
})

test('v2.47.0 世界图排除自己：我/她/契约名 不进实体，也不抽指向自己的关系', (t) => {
  const store = freshStore(t)
  store.ensureLifecycle('default')
  store.addSource({ id: 'src-x', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 'sess-x', role: 'user', kind: 'turn_user',
    content: '我和小林聊天', sourceId: 'src-x', createdAt: NOW,
  })
  const items = collectGraphWork(store, 'default')
  const base = { items, store, subjectId: 'default', selfNames: ['蓝色大肥鱼', '我'] }
  const out = validateGraphExtractionOutput(JSON.stringify({
    entities: [
      { name: '我', type: 'person', evidence_refs: [items[0].ref] },
      { name: '蓝色大肥鱼', type: 'person', evidence_refs: [items[0].ref] },
      { name: '小林', type: 'person', evidence_refs: [items[0].ref] },
    ],
    relations: [
      { from: '我', to: '小林', kind: '认识', evidence_refs: [items[0].ref] },
      { from: '小林', to: '小周', kind: '同事', evidence_refs: [items[0].ref] },
    ],
  }), base)
  const names = out.candidates.filter((c) => c.kind === 'entity').map((c) => c.payload.name)
  assert.deepEqual(names, ['小林'])
  assert.equal(out.candidates.filter((c) => c.kind === 'relation').length, 1)
  assert.equal(out.counts.skippedSelf, 3)
  assert.ok(out.issues.includes('self_reference'))
  assert.equal(isSelfReferenceName('她'), true)
  assert.equal(isSelfReferenceName('小林'), false)
})

test('v2.47.0 3210：关联图谱 tab 有「我的关系」卡与 /api/self-relations', () => {
  const src = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  assert.ok(src.includes('card-self-relations'))
  assert.ok(src.includes('/api/self-relations'))
  assert.ok(src.includes("translate(locale, 'ui.1131')"))
  assert.ok(src.includes('loadSelfRelations'))
})
