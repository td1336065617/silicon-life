/**
 * v2.63.0：人物卡多外部 ID —— QQ 号与 QQ 机器人 openid 并存。
 * 覆盖：schema v16→v17（people.external_ids_json）、匹配/冲突/去重、
 * ensurePersonForSpeaker 命中原 ID 与额外 ID、导出导入、3210 两字段 + 最近私聊认领。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, postMigrationCheck } from './migrations.mjs'
import {
  PEOPLE_CODES, upsertPerson, findPersonByExternal, resolvePersonBySpeaker, ensurePersonForSpeaker,
} from './people.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'
import { MESSAGES } from './i18n.mjs'

const UI_TOKEN = 'ui-v263-test-token'

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v263-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.ensureIdentityContract('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  try {
    return await fn({ store, call, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('v2.63.0: 主 ID + 额外 ID 都能匹配（大小写/空白规整）', (t) => {
  const store = freshStore(t)
  const owner = upsertPerson(store.db, {
    subjectId: 'default', displayName: '用户', externalId: 'sample-qq-0001',
    externalIds: ' openid-A1 , openid-B2\nopenid-B2 ', isOwner: true,
  })
  assert.equal(owner.ok, true, JSON.stringify(owner))
  assert.equal(owner.person.externalId, 'sample-qq-0001', 'QQ 号仍是主 ID')
  assert.deepEqual(owner.person.externalIds, ['openid-A1', 'openid-B2'], '逗号/换行拆分 + 去重')
  assert.equal(findPersonByExternal(store.db, { subjectId: 'default', externalId: 'sample-qq-0001' }).id, owner.person.id)
  assert.equal(findPersonByExternal(store.db, { subjectId: 'default', externalId: 'openid-a1' }).id, owner.person.id, '额外 ID 大小写规整')
  assert.equal(resolvePersonBySpeaker(store.db, { subjectId: 'default', speakerId: ' OPENID-B2 ' }).id, owner.person.id)

  const updated = upsertPerson(store.db, { id: owner.person.id, subjectId: 'default', displayName: '用户2' })
  assert.equal(updated.ok, true)
  assert.deepEqual(updated.person.externalIds, ['openid-A1', 'openid-B2'], '不传 externalIds 时保留原值')
  assert.equal(updated.person.externalId, 'sample-qq-0001')
})

test('v2.63.0: 额外 ID 冲突 / 数量 / 长度校验；额外里和主 ID 相同的会被去掉', (t) => {
  const store = freshStore(t)
  const a = upsertPerson(store.db, { displayName: 'A', externalId: 'qq-a' }).person
  const b = upsertPerson(store.db, { displayName: 'B', externalId: 'qq-b' }).person

  const clashMain = upsertPerson(store.db, { id: a.id, externalIds: 'QQ-B' })
  assert.equal(clashMain.ok, false)
  assert.equal(clashMain.code, PEOPLE_CODES.PERSON_EXTERNAL_CONFLICT, '额外 ID 不能撞别人的主 ID')

  assert.equal(upsertPerson(store.db, { id: b.id, externalIds: 'openid-x' }).ok, true)
  const clashExtra = upsertPerson(store.db, { id: a.id, externalIds: ['openid-X'] })
  assert.equal(clashExtra.code, PEOPLE_CODES.PERSON_EXTERNAL_CONFLICT, '额外 ID 不能撞别人的额外 ID')
  const clashMainToExtra = upsertPerson(store.db, { id: a.id, externalId: 'openid-x' })
  assert.equal(clashMainToExtra.code, PEOPLE_CODES.PERSON_EXTERNAL_CONFLICT, '主 ID 不能撞别人的额外 ID')

  assert.equal(upsertPerson(store.db, { id: a.id, externalIds: Array.from({ length: 9 }, (_, i) => 'id' + i) }).code, PEOPLE_CODES.PERSON_EXTERNAL_LIMIT)
  assert.equal(upsertPerson(store.db, { id: a.id, externalIds: 'x'.repeat(65) }).code, PEOPLE_CODES.PERSON_EXTERNAL_TOO_LONG)

  const sameAsMain = upsertPerson(store.db, { id: a.id, externalId: 'qq-a', externalIds: ['QQ-A', 'openid-a'] })
  assert.equal(sameAsMain.ok, true)
  assert.deepEqual(sameAsMain.person.externalIds, ['openid-a'], '和主 ID 相同的从额外里去掉（大小写不敏感）')
})

test('v2.63.0: ensurePersonForSpeaker 用额外 ID 命中已有的人（不新建）；新 openid 自动建档', (t) => {
  const store = freshStore(t)
  const owner = upsertPerson(store.db, {
    subjectId: 'default', displayName: '用户', externalId: 'sample-qq-0001', externalIds: ['openid-owner'], isOwner: true, now: 1000,
  }).person
  const hit = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'openid-owner', displayName: '昵称', now: 5000 })
  assert.equal(hit.ok, true)
  assert.equal(hit.created, false, '额外 ID 命中 owner，不新建')
  assert.equal(hit.person.id, owner.id)
  assert.equal(hit.person.displayName, '用户', 'owner 不改名')

  const created = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'openid-new', displayName: '小红', now: 5000 })
  assert.equal(created.ok, true)
  assert.equal(created.created, true)
  assert.equal(created.person.displayName, '小红')
  assert.deepEqual(created.person.externalIds, [])
})

test('v2.63.0: 迁移 v16→v17 加 external_ids_json 列（旧数据保留、默认 []、结构检查过）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v263-mig-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  let store = new LifeStore(dbPath, { targetVersion: 16, backup: false })
  store.db.prepare(`INSERT INTO people (id, subject_id, external_id, display_name, is_owner, created_at, updated_at, last_seen_at)
    VALUES ('p1', 'default', 'sample-qq-0001', '用户', 1, 1, 1, 1)`).run()
  store.close()
  const before = new DatabaseSync(dbPath, { readOnly: true })
  const beforeCols = before.prepare('PRAGMA table_info(people)').all().map((c) => c.name)
  before.close()
  assert.equal(beforeCols.includes('external_ids_json'), false, 'v16 还没有这一列')

  store = new LifeStore(dbPath, { backup: false })
  assert.equal(CURRENT_SCHEMA_VERSION, 17)
  assert.equal(getSchemaVersion(store.db), 17)
  const row = store.db.prepare("SELECT * FROM people WHERE id = 'p1'").get()
  assert.equal(row.display_name, '用户')
  assert.equal(row.external_ids_json, '[]', '旧行默认 []')
  const found = findPersonByExternal(store.db, { subjectId: 'default', externalId: 'sample-qq-0001' })
  assert.equal(found.id, 'p1', '旧的 QQ 号主 ID 照常命中')
  assert.deepEqual(found.externalIds, [])
  const post = postMigrationCheck(store.db)
  assert.equal(post.ok, true, JSON.stringify(post.errors))
  store.close()
})

test('v2.63.0: 导出导入保留额外外部 ID（老包无该字段 → []）', (t) => {
  const store = freshStore(t)
  const owner = upsertPerson(store.db, {
    subjectId: 'default', displayName: '用户', externalId: 'sample-qq-0001', externalIds: ['openid-A1'], isOwner: true,
  }).person
  const exported = store.exportSubject('default')
  assert.ok(Array.isArray(exported.people) && exported.people.length === 1)
  assert.ok(String(exported.people[0].external_ids_json).includes('openid-A1'))

  const target = new LifeStore(':memory:')
  t.after(() => target.close())
  target.addSubject('default', 'test')
  target.ensureLifecycle('default')
  const res = target.importSubject(exported, { tombstones: [] })
  assert.equal(res.people, 1)
  const imported = findPersonByExternal(target.db, { subjectId: 'default', externalId: 'openid-A1' })
  assert.equal(imported.id, owner.id)
  assert.equal(imported.externalId, 'sample-qq-0001')

  const legacy = { ...exported, people: exported.people.map(({ external_ids_json: _drop, ...rest }) => rest) }
  const target2 = new LifeStore(':memory:')
  t.after(() => target2.close())
  target2.addSubject('default', 'test')
  target2.ensureLifecycle('default')
  const res2 = target2.importSubject(legacy, { tombstones: [] })
  assert.equal(res2.people, 1)
  const imported2 = findPersonByExternal(target2.db, { subjectId: 'default', externalId: 'sample-qq-0001' })
  assert.deepEqual(imported2.externalIds, [], '老包没有新字段 → 默认 []')
})

test('v2.63.0: 3210 - 主用户表单两个字段都在（QQ 号/外部 ID + QQ 机器人 openid），POST 收 externalIds', async (t) => {
  const ui = readFileSync(new URL('./ui.mjs', import.meta.url), 'utf8')
  const pIdx = ui.indexOf('function peopleOwnerForm(p)')
  const pEnd = ui.indexOf('function peopleOthersTable(others)')
  const form = ui.slice(pIdx, pEnd)
  assert.ok(pIdx > 0 && pEnd > pIdx)
  for (const key of ['ui.1086', 'ui.1255', 'ui.1256', 'ui.1257']) {
    assert.ok(form.includes("T('" + key + "')"), 'owner form ' + key)
  }
  assert.ok(form.includes('externalIds: botOpenIds.value'), 'POST /api/people 带上 externalIds')
  assert.ok(form.includes('externalId: externalId.value'), 'QQ 号主 ID 字段仍在')
  const listMatch = /const CLIENT_I18N_KEYS = Object\.freeze\(\[([^\]]*)\]\)/.exec(ui)
  const embedded = new Set([...listMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]))
  for (const key of ['ui.1086', 'ui.1255', 'ui.1256', 'ui.1257', 'ui.1258', 'ui.1259', 'ui.1260']) {
    assert.ok(embedded.has(key), 'CLIENT_I18N_KEYS 缺 ' + key)
    assert.ok(Object.hasOwn(MESSAGES.zh, key) && Object.hasOwn(MESSAGES.en, key), 'i18n 缺 ' + key)
  }
  assert.ok(MESSAGES.zh['ui.1086'].includes('QQ 号'), '标签恢复 QQ 号')
  assert.ok(MESSAGES.en['ui.1086'].includes('QQ number'))
  assert.ok(MESSAGES.zh['ui.1256'].includes('openid') && MESSAGES.zh['ui.1256'].includes('QQ 号'))
  // 只读表展示多个 ID
  const oIdx = ui.indexOf('function peopleOthersTable(others)')
  const oEnd = ui.indexOf('async function loadPeople()', oIdx)
  assert.ok(ui.slice(oIdx, oEnd).includes("T('ui.1260')"), 'others 表加外部 ID 列')
  assert.ok(ui.slice(oIdx, oEnd).includes('externalIds'), 'others 表带出额外 ID')

  await withServer(async ({ call }) => {
    const owner = await call('/api/people', {
      method: 'POST',
      body: { displayName: '用户', externalId: 'sample-qq-0001', externalIds: 'openid-A1, openid-B2' },
    })
    assert.equal(owner.status, 200, owner.text)
    assert.deepEqual(owner.json.person.externalIds, ['openid-A1', 'openid-B2'])
    assert.equal(owner.json.person.externalId, 'sample-qq-0001')

    const read = await call('/api/people')
    assert.equal(Object.keys(read.json.people[0]).includes('externalIds'), true)
    assert.deepEqual(read.json.people.find((p) => p.externalId === 'sample-qq-0001').externalIds, ['openid-A1', 'openid-B2'])

    const bad = await call('/api/people', {
      method: 'POST', body: { id: owner.json.person.id, externalId: 'sample-qq-0001', externalIds: 'x'.repeat(65) },
    })
    assert.equal(bad.status, 400)
    assert.equal(JSON.stringify(bad.json).includes('PERSON_EXTERNAL_TOO_LONG') || String(bad.text).includes('PERSON_EXTERNAL'), true, bad.text)
  })
})

test('v2.63.0: /api/people/recent-speaker 从 capture 事件日志拿最近私聊 openid（跳过群聊 message-tag）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v263-events-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const logPath = join(dir, 'events.ndjson')
  writeFileSync(logPath, [
    JSON.stringify({ ts: 100, kind: 'capture/speaker-detected', source: 'turn-meta', outcome: 'new', externalId: 'openid-me', displayName: '用户' }),
    JSON.stringify({ ts: 200, kind: 'capture/speaker-detected', source: 'message-tag', outcome: 'person', externalId: 'openid-group', displayName: '群友' }),
    JSON.stringify({ ts: 300, kind: 'other/event', foo: 1 }),
    '{bad json',
  ].join('\n') + '\n')
  const prev = process.env.LIFE_EVENTS_LOG
  process.env.LIFE_EVENTS_LOG = logPath
  const prevPrefs = process.env.QQBOT_PREFS
  const prevSessions = process.env.LIFE_DSH_SESSIONS
  process.env.QQBOT_PREFS = join(dir, 'no-such-prefs.json')
  process.env.LIFE_DSH_SESSIONS = join(dir, 'no-such-sessions')
  t.after(() => {
    if (prev === undefined) delete process.env.LIFE_EVENTS_LOG; else process.env.LIFE_EVENTS_LOG = prev
    if (prevPrefs === undefined) delete process.env.QQBOT_PREFS; else process.env.QQBOT_PREFS = prevPrefs
    if (prevSessions === undefined) delete process.env.LIFE_DSH_SESSIONS; else process.env.LIFE_DSH_SESSIONS = prevSessions
  })

  await withServer(async ({ call }) => {
    const res = await call('/api/people/recent-speaker')
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.externalId, 'openid-me')
    assert.equal(res.json.displayName, '用户')
    assert.equal(res.json.at, 100)

    const noToken = await call('/api/people/recent-speaker', { token: null })
    assert.equal(noToken.status, 401, '仍需 token')
  })

  process.env.LIFE_EVENTS_LOG = join(dir, 'nope.ndjson')
  await withServer(async ({ call }) => {
    const res = await call('/api/people/recent-speaker')
    assert.equal(res.status, 200)
    assert.equal(res.json.externalId, null)
  })
})
