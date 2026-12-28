/**
 * v2.5.0 主动性 v1 — 3210 /api/initiatives(+create/decide/generate) HTTP 测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-initiative-test-token-2026'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-initiative-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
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

test('initiatives: empty list → create → approve → list reflects status; invalid input 400', async () => {
  await withServer(async ({ store, call }) => {
    const empty = await call('/api/initiatives')
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.json.initiatives, [])

    const created = await call('/api/initiative/create', { method: 'POST', body: { content: '想问你今天过得怎么样' } })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.equal(created.json.initiative.status, 'proposed')
    assert.equal(created.json.initiative.content, '想问你今天过得怎么样')
    const id = created.json.initiative.id

    const bad = await call('/api/initiative/create', { method: 'POST', body: { content: '   ' } })
    assert.equal(bad.status, 400)

    const approved = await call('/api/initiative/decide', { method: 'POST', body: { id, decision: 'approve' } })
    assert.equal(approved.status, 200, JSON.stringify(approved.json))
    assert.equal(approved.json.initiative.status, 'approved')
    const again = await call('/api/initiative/decide', { method: 'POST', body: { id, decision: 'decline' } })
    assert.equal(again.status, 400, 'only proposed can be decided')
    const badDecision = await call('/api/initiative/decide', { method: 'POST', body: { id, decision: 'maybe' } })
    assert.equal(badDecision.status, 400)

    const list = await call('/api/initiatives')
    assert.equal(list.json.initiatives.length, 1)
    assert.equal(list.json.initiatives[0].status, 'approved')
    const audit = store.db.prepare("SELECT event FROM audit_log WHERE event IN ('initiative_created','initiative_decided') ORDER BY created_at").all().map((r) => r.event)
    assert.deepEqual(audit, ['initiative_created', 'initiative_decided'])
  })
})

test('generate endpoint returns an empty result when nothing is due (and stays read-write safe)', async () => {
  await withServer(async ({ call }) => {
    const res = await call('/api/initiative/generate', { method: 'POST', body: {} })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.deepEqual(res.json.created, [])
    const noToken = await call('/api/initiatives', { token: null })
    assert.equal(noToken.status, 401)
  })
})
