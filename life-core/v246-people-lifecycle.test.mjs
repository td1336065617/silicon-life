/**
 * v2.46.0 人物档案改版：schema v13 last_seen_at / 初遇自动建档 ensurePersonForSpeaker /
 * 遗忘机制 prunePeople / 文案（设置不是提示词，不是「谁在跟它说话」）.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LifeStore } from './index.mjs'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from './migrations.mjs'
import { ensurePersonForSpeaker, prunePeople, PEOPLE_PRUNE, upsertPerson, PEOPLE_CODES } from './people.mjs'
import { MESSAGES } from './i18n.mjs'

const DAY = 24 * 3600 * 1000
let seq = 0

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

function addPerson(store, {
  name = '路人', ext = null, weight = null, isOwner = 0,
  alias = null, relation = null, note = null, staticNote = null, dynamicNote = null,
  lastSeenAt = null, createdAt = null, updatedAt = null,
} = {}) {
  const id = `person:test-${++seq}`
  const now = Date.now()
  store.db.prepare(`INSERT INTO people
    (id, subject_id, external_id, display_name, alias, relation, weight, note, static_note, dynamic_note,
     is_owner, weight_source, weight_updated_at, created_at, updated_at, last_seen_at)
    VALUES (?, 'default', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', NULL, ?, ?, ?)`)
    .run(id, ext, name, alias, relation, weight, note, staticNote, dynamicNote, isOwner,
      createdAt ?? now, updatedAt ?? now, lastSeenAt)
  return id
}

function addRelationshipEvent(store, personId) {
  const now = Date.now()
  store.db.prepare(`INSERT INTO relationship_events
    (id, subject_id, person_id, kind, delta, evidence_ref, day, source, created_at, updated_at)
    VALUES (?, 'default', ?, 'thank', 1, '', '2026-12-29', 'test', ?, ?)`)
    .run(`re:test:${++seq}`, personId, now, now)
}

function addMemoryEvidence(store, personId) {
  const now = Date.now()
  store.db.prepare(`INSERT INTO memory_entries
    (id, subject_id, kind, content, content_hash, evidence_refs_json, created_at, updated_at)
    VALUES (?, 'default', 'relationship', '和这个人有关', ?, ?, ?, ?)`)
    .run(`me:test:${++seq}`, `hash-${seq}`, JSON.stringify([{ type: 'person', id: personId }]), now, now)
}

test('v2.46.0 schema v13: people.last_seen_at 列', (t) => {
  const store = freshStore(t)
  assert.equal(CURRENT_SCHEMA_VERSION, 18)
  assert.equal(getSchemaVersion(store.db), 18)
  const cols = store.db.prepare('PRAGMA table_info(people)').all().map((c) => c.name)
  assert.ok(cols.includes('last_seen_at'), 'people 必须有 last_seen_at')
})

test('v2.46.0 初遇自动建档：新 external_id → 只有名字的卡（其余 NULL=未知）；已见 → 刷新 last_seen_at；owner 不改名', (t) => {
  const store = freshStore(t)
  const owner = upsertPerson(store.db, { subjectId: 'default', displayName: '用户', externalId: 'qq-owner', isOwner: true })
  assert.equal(owner.ok, true)

  const now = 1_800_000_000_000
  const created = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'qq-1', displayName: '小明', now })
  assert.equal(created.ok, true)
  assert.equal(created.created, true)
  assert.equal(created.person.displayName, '小明')
  assert.equal(created.person.alias, null)
  assert.equal(created.person.relation, null)
  assert.equal(created.person.note, null)
  assert.equal(created.person.staticNote, null)
  assert.equal(created.person.dynamicNote, null)
  assert.equal(created.person.weight, 10, 'v2.68: 新卡初始好感度 10')
  assert.equal(created.person.weightSource, 'initial')
  assert.equal(created.person.band, 'known')
  assert.equal(created.person.isOwner, false)
  assert.equal(created.person.lastSeenAt, now)

  // 没拿到名字 → 用外部 ID 当显示名
  const noName = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'qq-2', now })
  assert.equal(noName.created, true)
  assert.equal(noName.person.displayName, 'qq-2')

  // 已见过 → 更新显示名 + last_seen_at，不新建
  const again = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'qq-1', displayName: '小明改', now: now + 5000 })
  assert.equal(again.created, false)
  assert.equal(again.person.displayName, '小明改')
  assert.equal(again.person.lastSeenAt, now + 5000)
  assert.equal(store.listPeople('default').length, 3)

  // owner 行：只刷新 last_seen_at，不改名
  const ownerAgain = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'qq-owner', displayName: '乱改的名字', now: now + 9000 })
  assert.equal(ownerAgain.created, false)
  assert.equal(ownerAgain.person.displayName, '用户')
  assert.equal(ownerAgain.person.lastSeenAt, now + 9000)

  // 没有 externalId → 拒绝（不建档）
  const bad = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: '  ', displayName: 'x' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, PEOPLE_CODES.PERSON_EXTERNAL_REQUIRED)
})

test('v2.46.0 遗忘：低档(路过) 无信息 久未见 → 删；新/有备注/有事件/有记忆/owner/亲近 → 留', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const old = now - 60 * DAY

  const passingOld = addPerson(store, { name: '路人甲', weight: 5, lastSeenAt: old })
  const knownOld = addPerson(store, { name: '认识乙', weight: 15, lastSeenAt: old })            // 认识要 90 天
  const knownVeryOld = addPerson(store, { name: '认识丙', weight: 15, lastSeenAt: now - 100 * DAY })
  const passingNew = addPerson(store, { name: '新人', weight: 5, lastSeenAt: now - 5 * DAY })
  const withNote = addPerson(store, { name: '有备注', weight: 5, lastSeenAt: old, note: '备注' })
  const withAlias = addPerson(store, { name: '有称呼', weight: 5, lastSeenAt: old, alias: '阿甲' })
  const withStatic = addPerson(store, { name: '有稳定', weight: 5, lastSeenAt: old, staticNote: '口味' })
  const withEvent = addPerson(store, { name: '有事件', weight: 5, lastSeenAt: old })
  addRelationshipEvent(store, withEvent)
  const withMemory = addPerson(store, { name: '有记忆', weight: 5, lastSeenAt: old })
  addMemoryEvidence(store, withMemory)
  const owner = addPerson(store, { name: '主人', weight: 0, isOwner: 1, lastSeenAt: now - 365 * DAY })
  const autoWeight = addPerson(store, { name: '自动档', weight: null, lastSeenAt: old })           // NULL=亲近不算低档
  const closeOld = addPerson(store, { name: '亲近', weight: 50, lastSeenAt: now - 365 * DAY })

  const res = prunePeople(store.db, { subjectId: 'default', now })
  assert.equal(res.pruned, 2)
  const ids = res.forgotten.map((p) => p.id).sort()
  assert.deepEqual(ids, [passingOld, knownVeryOld].sort())

  const left = new Set(store.db.prepare('SELECT id FROM people').all().map((r) => r.id))
  for (const id of [knownOld, passingNew, withNote, withAlias, withStatic, withEvent, withMemory, owner, autoWeight, closeOld]) {
    assert.ok(left.has(id), `不应该删 ${id}`)
  }
  assert.equal(left.has(passingOld), false)
  assert.equal(left.has(knownVeryOld), false)

  // 阈值可配置：把「路过」改成 1 天 → 5 天前的新人也会被忘
  const res2 = prunePeople(store.db, { subjectId: 'default', now, thresholds: { passingDays: 1 } })
  assert.ok(res2.pruned >= 1)
  assert.ok(res2.forgotten.some((p) => p.id === passingNew))
  // 默认阈值常量
  assert.equal(PEOPLE_PRUNE.passingDays, 30)
  assert.equal(PEOPLE_PRUNE.knownDays, 90)
})

test('v2.46.0 / v2.59.0 文案：主用户资料 + 其他人物自动建档只读 + 空字段「未知」', () => {
  const zh = MESSAGES.zh
  const en = MESSAGES.en
  assert.ok(zh['ui.1084'].includes('主用户'), '标题要改成主用户')
  assert.ok(!zh['ui.1084'].includes('谁在跟它说话'))
  assert.ok(zh['ui.1085'].includes('管理员') && zh['ui.1085'].includes('自动建档'))
  assert.ok(zh['ui.1085'].includes('只读'))
  assert.ok(en['ui.1084'].toLowerCase().includes('main user'))
  assert.ok(en['ui.1085'].toLowerCase().includes('administrator'))
  assert.equal(zh['ui.1130'], '未知')
  assert.equal(en['ui.1130'], 'Unknown')
  const ui = readFileSync(new URL('./ui.mjs', import.meta.url), 'utf8')
  assert.ok(ui.includes('"ui.1130"'), 'CLIENT_I18N_KEYS 要带上 ui.1130')
  for (const v of ['alias', 'relation', 'note', 'staticNote', 'dynamicNote']) {
    assert.ok(new RegExp(`placeholder = T\\('ui\\.1130'\\)`).test(ui) || ui.includes(`${v}.placeholder = T('ui.1130')`), `空字段要显示未知: ${v}`)
  }
})
