/**
 * 2026-12-28 owner: 3210 /api/identity — read the identity contract, save a new
 * version (owner-approved), validate input, and audit. Real HTTP, temp files.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-identity-test-token-2026'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-identity-'))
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
    return await fn({ store, call })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('GET /api/identity returns the seeded contract; a save creates v2 and audited, owner-approved', async () => {
  await withServer(async ({ store, call }) => {
    const before = await call('/api/identity')
    assert.equal(before.status, 200)
    assert.equal(before.json.identity.version, 1)
    assert.deepEqual(before.json.identity.constitutionCore, ['安全', '诚实', '非伤害', '边界'])

    const res = await call('/api/identity', {
      method: 'POST',
      body: {
        voiceAndName: { name: '小满', selfName: '我', tone: '克制，少用感叹号' },
        constitutionCore: ['诚实', '诚实', '不伤害'],
        mustKeep: ['不自称人类'],
        mayChange: ['diary', 'selfState'],
      },
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.identity.version, 2)
    assert.equal(res.json.identity.voiceAndName.name, '小满')
    assert.deepEqual(res.json.identity.constitutionCore, ['诚实', '不伤害'])
    assert.equal(res.json.identity.approvedBy, 'owner')
    assert.match(res.json.identity.summary, /名字：小满/)
    assert.match(res.json.identity.summary, /必须保留：不自称人类/)

    const latest = store.getIdentityContract('default')
    assert.equal(latest.version, 2)
    assert.equal(latest.previous_version_hash, before.json.identity.hash)
    assert.equal(latest.approved_by, 'owner')
    assert.ok(latest.audit_ref)
    const old = store.db.prepare('SELECT status FROM identity_contracts WHERE contract_id = ?').get(before.json.identity.contractId)
    assert.equal(old.status, 'superseded', 'the previous active version is superseded, not deleted')
    const audit = store.db.prepare("SELECT event, payload_json FROM audit_log WHERE event = 'identity_contract_updated'").get()
    assert.ok(audit, 'identity_contract_updated audit row is written')
    assert.equal(JSON.parse(audit.payload_json).version, 2)
  })
})

test('POST /api/identity rejects bad input without writing a new version', async () => {
  await withServer(async ({ store, call }) => {
    const bad = await call('/api/identity', { method: 'POST', body: { constitutionCore: [] } })
    assert.equal(bad.status, 400)
    assert.equal(store.getIdentityContract('default').version, 1)
    const long = await call('/api/identity', { method: 'POST', body: { constitutionCore: ['x'.repeat(41)] } })
    assert.equal(long.status, 400)
    const type = await call('/api/identity', { method: 'POST', body: { mayChange: 'diary' } })
    assert.equal(type.status, 400)
    assert.equal(store.getIdentityContract('default').version, 1)
  })
})

test('GET /api/identity needs the token like every other endpoint', async () => {
  await withServer(async ({ call }) => {
    const res = await call('/api/identity', { token: null })
    assert.equal(res.status, 401)
  })
})
