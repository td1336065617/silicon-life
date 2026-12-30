/**
 * v2.35.0「关系系统 v2」：people 人物档案（schema v9）。
 * 覆盖：迁移建表 + 唯一外部 ID + owner 唯一（同一 subject 只能一个）+ 校验 + 删除 + 按说话人找人物。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, runMigrations } from './migrations.mjs'
import {
  PEOPLE_CODES, PEOPLE_LIMITS, upsertPerson, getPerson, listPeople, getOwner, setPersonOwner, deletePerson,
  findPersonByExternal, resolvePersonBySpeaker, cleanPersonText,
} from './people.mjs'

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

test('v2.35.0: schema v11 creates the people table and CURRENT_SCHEMA_VERSION is 11', (t) => {
  const store = freshStore(t)
  assert.equal(CURRENT_SCHEMA_VERSION, 19)
  assert.equal(getSchemaVersion(store.db), 19)
  const table = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'people'").get()
  assert.equal(table?.name, 'people')
  const cols = store.db.prepare('PRAGMA table_info(people)').all().map((c) => c.name)
  for (const col of ['id', 'subject_id', 'external_id', 'display_name', 'alias', 'relation', 'weight', 'note', 'is_owner', 'created_at', 'updated_at']) {
    assert.ok(cols.includes(col), `people missing ${col}`)
  }
})

test('v2.35.0: upsertPerson creates, reads back, updates fields, and validates', (t) => {
  const store = freshStore(t)
  const created = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', externalId: 'qq-10001', now: 1000 })
  assert.equal(created.ok, true)
  assert.equal(created.created, true)
  assert.equal(created.person.displayName, '阿青')
  assert.equal(created.person.externalId, 'qq-10001')
  assert.equal(created.person.isOwner, false)
  assert.equal(created.person.weight, 10, 'v2.68: 新卡初始好感度 initialWeight 默认 10')
  assert.equal(created.person.weightSource, 'initial')
  assert.equal(created.person.band, 'known')
  assert.equal(created.person.bandKey, 'known')

  const updated = upsertPerson(store.db, {
    id: created.person.id, subjectId: 'default', alias: '小青', relation: '朋友', weight: 70, note: '喜欢猫', now: 2000,
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.created, false)
  assert.equal(updated.person.alias, '小青')
  assert.equal(updated.person.relation, '朋友')
  assert.equal(updated.person.weight, 70)
  assert.equal(updated.person.note, '喜欢猫')
  assert.equal(updated.person.displayName, '阿青', '未给的字段沿用旧值')
  assert.equal(updated.person.externalId, 'qq-10001')

  assert.equal(upsertPerson(store.db, { displayName: '' }).ok, false)
  assert.equal(upsertPerson(store.db, { displayName: 'x'.repeat(PEOPLE_LIMITS.displayNameChars + 1) }).code, PEOPLE_CODES.PERSON_NAME_TOO_LONG)
  assert.equal(upsertPerson(store.db, { displayName: '甲', weight: 101 }).code, PEOPLE_CODES.PERSON_WEIGHT_INVALID)
  assert.equal(upsertPerson(store.db, { displayName: '甲', weight: 1.5 }).code, PEOPLE_CODES.PERSON_WEIGHT_INVALID)
  assert.equal(upsertPerson(store.db, { displayName: '乙', externalId: 'qq-10001' }).code, PEOPLE_CODES.PERSON_EXTERNAL_CONFLICT)
  assert.equal(upsertPerson(store.db, { id: 'person:nope', displayName: '丙' }).code, PEOPLE_CODES.PERSON_NOT_FOUND)

  const got = getPerson(store.db, { id: created.person.id })
  assert.equal(got.displayName, '阿青')
  assert.equal(got.weight, 70)
})

test('v2.35.0: cleanPersonText strips angle brackets and control chars', () => {
  assert.equal(cleanPersonText('  <b>阿青</b>\n\t 好友 '), 'b 阿青 /b 好友')
  assert.equal(cleanPersonText(null), '')
})

test('v2.35.0: owner is unique per subject — setting a new owner clears the old one', (t) => {
  const store = freshStore(t)
  const a = upsertPerson(store.db, { displayName: '甲', now: 1 }).person
  const b = upsertPerson(store.db, { displayName: '乙', now: 2 }).person
  const first = upsertPerson(store.db, { id: a.id, isOwner: true, now: 3 })
  assert.equal(first.ok, true)
  assert.equal(first.person.isOwner, true)
  assert.equal(getOwner(store.db).id, a.id)

  const second = setPersonOwner(store.db, { id: b.id, now: 4 })
  assert.equal(second.ok, true)
  assert.equal(second.person.isOwner, true)
  assert.equal(getOwner(store.db).id, b.id)
  assert.equal(getPerson(store.db, { id: a.id }).isOwner, false)
  const owners = store.db.prepare('SELECT COUNT(*) AS n FROM people WHERE subject_id = ? AND is_owner = 1').get('default')
  assert.equal(Number(owners.n), 1)

  // 数据库层面也兜底：直接插第二个 owner 会被部分唯一索引拒绝。
  assert.throws(() => {
    store.db.prepare("INSERT INTO people (id, subject_id, display_name, is_owner, created_at, updated_at) VALUES ('person:x', 'default', '战', 1, 1, 1)").run()
  })
  assert.equal(setPersonOwner(store.db, { id: 'person:nope' }).code, PEOPLE_CODES.PERSON_NOT_FOUND)
})

test('v2.35.0: listPeople puts owner first; deletePerson removes; speaker resolution by external_id', (t) => {
  const store = freshStore(t)
  const a = upsertPerson(store.db, { displayName: '甲', externalId: '123456', now: 10 }).person
  const b = upsertPerson(store.db, { displayName: '乙', externalId: '999', now: 20 }).person
  upsertPerson(store.db, { id: a.id, isOwner: true, now: 30 })
  const list = listPeople(store.db)
  assert.equal(list.length, 2)
  assert.equal(list[0].id, a.id)
  assert.equal(list[0].isOwner, true)

  assert.equal(resolvePersonBySpeaker(store.db, { speakerId: '999' }).id, b.id)
  assert.equal(resolvePersonBySpeaker(store.db, { speakerId: 'nobody' }), null)
  assert.equal(findPersonByExternal(store.db, { externalId: '123456' }).id, a.id)

  const gone = deletePerson(store.db, { id: b.id })
  assert.equal(gone.ok, true)
  assert.equal(getPerson(store.db, { id: b.id }), null)
  assert.equal(deletePerson(store.db, { id: b.id }).code, PEOPLE_CODES.PERSON_NOT_FOUND)
  assert.equal(listPeople(store.db).length, 1)
})

test('v2.35.0: LifeStore methods delegate to people.mjs', (t) => {
  const store = freshStore(t)
  const made = store.upsertPerson({ displayName: '丙', externalId: 'u-1' })
  assert.equal(made.ok, true)
  assert.equal(store.listPeople().length, 1)
  assert.equal(store.getPerson(made.person.id).displayName, '丙')
  assert.equal(store.findPersonByExternal('default', 'u-1').id, made.person.id)
  assert.equal(store.setPersonOwner(made.person.id).ok, true)
  assert.equal(store.getPersonOwner('default').id, made.person.id)
  assert.equal(store.resolvePersonBySpeaker('default', 'u-1').id, made.person.id)
  assert.equal(store.deletePerson(made.person.id).ok, true)
})

test('v2.35.0: a v8 database upgrades to v11 and keeps its data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-people-v8-'))
  try {
    const dbPath = join(dir, 'life.db')
    const store = new LifeStore(dbPath, { targetVersion: 8, backup: false })
    store.addSubject('default', 'v8 数据')
    store.close()
    const report = runMigrations({ dbPath, backup: false })
    assert.equal(report.fromVersion, 8)
    assert.equal(report.toVersion, 19)
    assert.deepEqual(report.applied, [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    const s2 = new LifeStore(dbPath, { backup: false })
    assert.ok(s2.db.prepare("SELECT 1 AS f FROM sqlite_master WHERE type = 'table' AND name = 'people'").get())
    assert.equal(s2.db.prepare('SELECT name FROM subjects WHERE id = ?').get('default').name, 'v8 数据')
    s2.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('v2.39.0: people 两段化 — staticNote / dynamicNote 存储、更新、限长', (t) => {
  const store = freshStore(t)
  const created = upsertPerson(store.db, {
    subjectId: 'default', displayName: '阿青', staticNote: '喜欢蓝色，做设计',
    dynamicNote: '最近在准备考试', now: 1000,
  })
  assert.equal(created.ok, true)
  assert.equal(created.person.staticNote, '喜欢蓝色，做设计')
  assert.equal(created.person.dynamicNote, '最近在准备考试')

  const updated = upsertPerson(store.db, { id: created.person.id, subjectId: 'default', dynamicNote: '考完了', now: 2000 })
  assert.equal(updated.ok, true)
  assert.equal(updated.person.staticNote, '喜欢蓝色，做设计', '没给 staticNote → 沿用旧值')
  assert.equal(updated.person.dynamicNote, '考完了')

  const cleared = upsertPerson(store.db, { id: created.person.id, subjectId: 'default', staticNote: '', now: 3000 })
  assert.equal(cleared.person.staticNote, null, '空串 → null')
  assert.equal(cleared.person.dynamicNote, '考完了')

  const tooLong = upsertPerson(store.db, {
    id: created.person.id, subjectId: 'default', staticNote: 'x'.repeat(PEOPLE_LIMITS.staticNoteChars + 1), now: 4000,
  })
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.code, PEOPLE_CODES.PERSON_STATIC_NOTE_TOO_LONG)
  const tooLong2 = upsertPerson(store.db, {
    id: created.person.id, subjectId: 'default', dynamicNote: 'y'.repeat(PEOPLE_LIMITS.dynamicNoteChars + 1), now: 4000,
  })
  assert.equal(tooLong2.ok, false)
  assert.equal(tooLong2.code, PEOPLE_CODES.PERSON_DYNAMIC_NOTE_TOO_LONG)
})
