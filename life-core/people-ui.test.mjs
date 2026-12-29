/**
 * v2.35.0: 3210 /api/people — 人物档案 CRUD + owner 唯一 + 校验 + 审计；页面有人物卡、无浏览器对话框。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-people-test-token-2026'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-people-'))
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

test('v2.35.0: /api/people CRUD, validation, single owner, audit', async () => {
  await withServer(async ({ store, call }) => {
    let res = await call('/api/people')
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.people, [])

    res = await call('/api/people', {
      method: 'POST',
      body: { displayName: '阿青', externalId: 'qq-1', alias: '小青', relation: '朋友', weight: 60, note: '备注' },
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.person.displayName, '阿青')
    assert.equal(res.json.person.weight, 60)
    assert.equal(res.json.person.isOwner, false)
    const id1 = res.json.person.id

    res = await call('/api/people', { method: 'POST', body: { displayName: '阿白', externalId: 'qq-2' } })
    assert.equal(res.status, 200)
    const id2 = res.json.person.id

    res = await call('/api/people/owner', { method: 'POST', body: { id: id1 } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.person.isOwner, true)
    res = await call('/api/people/owner', { method: 'POST', body: { id: id2 } })
    assert.equal(res.json.person.isOwner, true)

    res = await call('/api/people')
    assert.equal(res.json.people.length, 2)
    assert.equal(res.json.people.filter((p) => p.isOwner).length, 1, '只能有一个 owner')
    assert.equal(res.json.people.find((p) => p.isOwner).id, id2)

    res = await call('/api/people', { method: 'POST', body: { displayName: '坏的', weight: 999 } })
    assert.equal(res.status, 400)
    res = await call('/api/people', { method: 'POST', body: { displayName: '重复', externalId: 'qq-1' } })
    assert.equal(res.status, 400)

    res = await call('/api/people', { method: 'POST', body: { id: id1, displayName: '阿青', alias: '青青', weight: null } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.person.weight, null)
    assert.equal(res.json.person.alias, '青青')

    const events = store.db.prepare("SELECT event FROM audit_log WHERE event LIKE 'person_%' ORDER BY created_at").all().map((r) => r.event)
    assert.ok(events.includes('person_updated'))
    assert.ok(events.includes('person_owner_set'))

    res = await call('/api/people/delete', { method: 'POST', body: { id: id1 } })
    assert.equal(res.status, 200)
    res = await call('/api/people')
    assert.equal(res.json.people.length, 1)
    assert.equal(res.json.people[0].id, id2)

    const delEvents = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'person_deleted'").get()
    assert.equal(Number(delEvents.n), 1)
  })
})

test('v2.35.0 / v2.59.0: 3210 people card is the main-user form only, no manual add, no browser dialogs', async () => {
  await withServer(async ({ call }) => {
    const page = await call('/')
    assert.equal(page.status, 200)
    for (const needle of ['card-people', 'peopleList', 'peopleOthers', 'loadPeople', 'peopleOwnerForm', 'peopleOthersTable']) {
      assert.ok(page.text.includes(needle), `page missing ${needle}`)
    }
    for (const gone of ['createPersonFromUi', 'personExternalId', 'personDisplayName', 'ui.1088', 'ui.1089']) {
      assert.ok(!page.text.includes(gone), `page should not include ${gone}`)
    }
    assert.equal(/\bconfirm\s*\(|\bprompt\s*\(|\balert\s*\(/.test(page.text), false, 'page must not call confirm()/prompt()/alert()')
  })
})
