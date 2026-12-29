/**
 * v2.42.0 审计修复（《硅基生命-独立审计-2026-12-29.md》）回归测试：
 * P1-1 导出/导入 people+mood_states、P1-2 owner 不参与 auto weight、P1-3 D1 字段接线、
 * P1-4 expired 状态枚举；P2-1 bond 按人、P2-2 idle 锚点、P2-3 mood scene session、P2-4 mood 清理。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { upsertPerson, getOwner, getPerson } from './people.mjs'
import { recomputePersonWeights, computePersonWeight } from './people-weight.mjs'
import { personBand, decayFactorForSubject, DEFAULT_WEIGHT } from './people-rules.mjs'
import { recordMoodState, effectiveMood, pruneExpiredMoodStates } from './mood.mjs'
import { expireDueEntries } from './recall-time.mjs'
import { buildPinnedSectionText } from './pinned-snapshot.mjs'
import { generateInitiatives } from './initiative.mjs'
import { MEMORY_ENTRY_STATUSES } from './contracts-v08.mjs'
import { recordRelationshipEvent } from './relationship-events.mjs'

const DAY = 86_400_000
const HOUR = 3_600_000
const NOW = 1_800_000_000_000

function freshStore(t) {
  const store = new LifeStore(':memory:', { backup: false })
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

function addEpisode(store, id, content, createdAt = NOW - DAY) {
  store.appendEpisode({ id, subjectId: 'default', content, createdAt, role: 'user', kind: 'turn_user', sessionId: 'sess-a', seq: 1 })
}

function dueEntry(id, extra = {}) {
  return {
    id, subjectId: 'default', kind: 'fact', content: `内容 ${id}`,
    derivation: 'direct', injectable: 1, status: 'active',
    confidence: 0.9, importance: 0.5, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'c1' }]),
    source_envelope_id: null, version: 1,
    created_at: NOW - 30 * DAY, updated_at: NOW - 30 * DAY,
    valid_from: NOW - 30 * DAY, valid_to: NOW - DAY,
    ...extra,
  }
}

test('v2.42.0 P1-1: export→import 带 people（owner 卡/weight/static/dynamic）与 mood_states', (t) => {
  const a = freshStore(t)
  upsertPerson(a.db, {
    subjectId: 'default', displayName: '用户', externalId: '1000000001', alias: '用户', relation: '主人',
    isOwner: true, staticNote: '喜欢猫', dynamicNote: '在忙搬家', weight: 66, now: NOW - DAY,
  })
  recordMoodState(a.db, { subjectId: 'default', layer: 'core', kind: 'warmth', intensity: 0.6, now: NOW - 60_000 })
  const exported = a.exportSubject('default')
  assert.equal(exported.people.length, 1)
  assert.equal(exported.moodStates.length, 1)
  assert.equal(exported.people[0].display_name, '用户')
  assert.equal(exported.people[0].weight_source, 'manual')

  const b = freshStore(t)
  const result = b.importSubject(exported)
  assert.equal(result.people, 1)
  assert.equal(result.moodStates, 1)
  const p = getOwner(b.db, { subjectId: 'default' })
  assert.equal(p.displayName, '用户')
  assert.equal(p.externalId, '1000000001')
  assert.equal(p.alias, '用户')
  assert.equal(p.relation, '主人')
  assert.equal(p.isOwner, true)
  assert.equal(p.weight, 66)
  assert.equal(p.weightSource, 'manual')
  assert.equal(p.staticNote, '喜欢猫')
  assert.equal(p.dynamicNote, '在忙搬家')
  const mood = b.db.prepare('SELECT * FROM mood_states WHERE id = ?').get(exported.moodStates[0].id)
  assert.equal(mood.layer, 'core')
  assert.equal(mood.kind, 'warmth')
  assert.equal(mood.intensity, 0.6)
})

test('v2.42.0 P1-2: owner 不参与 auto weight（保持 NULL → 亲近）；decayFactor 保底 1.2', (t) => {
  const store = freshStore(t)
  upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, now: NOW - 90 * DAY })
  addEpisode(store, 'e1', '用户 说今天真开心')
  addEpisode(store, 'e2', '用户 又来了')
  const r = recomputePersonWeights(store, { subjectId: 'default', now: NOW })
  assert.equal(r.updated, 0, 'owner 不被 auto 重算')
  const owner = getOwner(store.db, { subjectId: 'default' })
  assert.equal(owner.weight, null)
  assert.equal(personBand(owner).id, 'close')
  assert.ok(decayFactorForSubject(store.db, 'default') >= 1.2)
})

test('v2.42.0 P1-3: D1 阶段规则接线——pinned「相处」行 + initiative 受 proactiveCareLimit 限制', (t) => {
  const store = freshStore(t)
  const created = upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, weight: 5, now: NOW - DAY })
  const passingOwner = getOwner(store.db, { subjectId: 'default' })
  assert.equal(personBand(passingOwner).proactiveCareLimit, 0)
  const text = buildPinnedSectionText({ entries: [], owner: passingOwner })
  assert.ok(text.includes('相处：'), text)
  assert.ok(text.includes('不主动上门'), text)

  store.addProspective({ id: 'pros-1', subjectId: 'default', content: '回头问问项目进度', dueAt: NOW - 1000, status: 'due', createdAt: NOW - 2 * DAY })
  const blocked = generateInitiatives(store.db, { subjectId: 'default', now: NOW })
  assert.equal(blocked.created.length, 0, '路过档（上限 0）不自动提案')

  upsertPerson(store.db, { id: created.person.id, subjectId: 'default', weight: 60, now: NOW })
  const closeOwner = getOwner(store.db, { subjectId: 'default' })
  assert.equal(personBand(closeOwner).proactiveCareLimit, 2)
  const allowed = generateInitiatives(store.db, { subjectId: 'default', now: NOW + 1000 })
  assert.equal(allowed.created.length, 1, '亲近档（上限 2）会提案')
})

test('v2.42.0 P1-4: expired 进 MEMORY_ENTRY_STATUSES；过期后 updateMemoryEntryUnsafe 不再抛错', (t) => {
  assert.ok(MEMORY_ENTRY_STATUSES.includes('expired'))
  const store = freshStore(t)
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', content: '一段经历', createdAt: NOW - 200 * DAY, role: 'user' })
  store.insertMemoryEntry(dueEntry('e-due'))
  const r = expireDueEntries(store.db, { subjectId: 'default', now: NOW })
  assert.equal(r.expired, 1)
  assert.equal(store.getMemoryEntry('e-due').status, 'expired')
  const updated = store.updateMemoryEntryUnsafe('e-due', { importance: 0.6 })
  assert.equal(updated.status, 'expired')
  assert.equal(updated.importance, 0.6)
})

test('v2.42.0 P2-1: bond 按人（relationship_events 只算本人）', (t) => {
  const store = freshStore(t)
  const a = upsertPerson(store.db, { subjectId: 'default', displayName: '阿甲', now: NOW - 10 * DAY })
  const b = upsertPerson(store.db, { subjectId: 'default', displayName: '阿乙', now: NOW - 10 * DAY })
  recordRelationshipEvent(store, { subjectId: 'default', personId: a.person.id, kind: 'thanks', now: NOW - DAY })
  const pa = computePersonWeight(store.db, {
    subjectId: 'default', person: { id: a.person.id, displayName: '阿甲', createdAt: NOW - 10 * DAY }, now: NOW,
  })
  const pb = computePersonWeight(store.db, {
    subjectId: 'default', person: { id: b.person.id, displayName: '阿乙', createdAt: NOW - 10 * DAY }, now: NOW,
  })
  assert.ok(pa.parts.bond > 0, `阿甲 bond=${pa.parts.bond}`)
  assert.equal(pb.parts.bond, 0, '阿乙不应分到阿甲的 bond')
})

test('v2.42.0 P2-2: idle 锚点不被自身 UPDATE 的 updated_at 重置', (t) => {
  const store = freshStore(t)
  const created = upsertPerson(store.db, { subjectId: 'default', displayName: '阿丙', now: NOW - 60 * DAY })
  const before = computePersonWeight(store.db, {
    subjectId: 'default', person: { id: created.person.id, displayName: '阿丙', createdAt: NOW - 60 * DAY }, now: NOW,
  })
  assert.ok(before.idleDays >= 59, `idleDays=${before.idleDays}`)
  assert.ok(before.idleDiscount > 0)
  const r = recomputePersonWeights(store, { subjectId: 'default', now: NOW })
  assert.equal(r.updated, 1)
  const view = getPerson(store.db, { id: created.person.id, subjectId: 'default' })
  const after = computePersonWeight(store.db, { subjectId: 'default', person: view, now: NOW })
  assert.ok(after.idleDays >= 59, `idleDays after recompute=${after.idleDays}`)
})

test('v2.42.0 P2-3: mood scene 必须有 session_id；空 session 的 scene 不跨会话可见', (t) => {
  const store = freshStore(t)
  assert.equal(recordMoodState(store.db, { subjectId: 'default', layer: 'scene', kind: 'warmth', intensity: 0.8, now: NOW }), null)
  const id = recordMoodState(store.db, { subjectId: 'default', layer: 'scene', kind: 'warmth', intensity: 0.8, sessionId: 'sess-a', now: NOW })
  assert.ok(id)
  assert.ok(effectiveMood(store.db, { subjectId: 'default', sessionId: 'sess-a', now: NOW }).intensity > 0)
  assert.equal(effectiveMood(store.db, { subjectId: 'default', sessionId: 'sess-b', now: NOW }).intensity, 0)
  assert.equal(effectiveMood(store.db, { subjectId: 'default', sessionId: null, now: NOW }).intensity, 0)
})

test('v2.42.0 P2-4: pruneExpiredMoodStates 只清过期行', (t) => {
  const store = freshStore(t)
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'warmth', intensity: 0.5, now: NOW - 30 * HOUR })
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'worry', intensity: 0.5, now: NOW })
  const r = pruneExpiredMoodStates(store.db, { subjectId: 'default', now: NOW })
  assert.equal(r.pruned, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM mood_states').get().n, 1)
  assert.equal(store.db.prepare('SELECT kind FROM mood_states').get().kind, 'worry')
})
