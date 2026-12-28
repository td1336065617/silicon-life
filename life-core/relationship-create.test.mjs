/**
 * v2.10.0 关系长出来：POST /api/relationships 新建关系对象 → relationship 过程扫到提名的
 * episode 记 evidence → 关系卡出现证据（v2.7 的召回加分/关系块才有米下锅）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'
import { relationshipHandler } from './relationship-service.mjs'

const UI_TOKEN = 'ui-relationship-create-test-2026'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-rel-create-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  t.after(() => { try { gov.close() } catch {} })
  return { dir, dbPath, store, gov }
}

async function startServer(t, { dbPath, store, gov }) {
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dbPath, '..', 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json }
  }
  return call
}

test('POST /api/relationships creates a relationship, duplicates are idempotent, then the process records mentions', async (t) => {
  const ctx = setup(t)
  const call = await startServer(t, ctx)
  const { store } = ctx

  const created = await call('/api/relationships', { method: 'POST', body: { target: '小明' } })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  assert.equal(created.json.ok, true)
  assert.equal(created.json.items.some((item) => item.target === '小明'), true)
  assert.equal(created.json.message, '已记下这个名字')

  const again = await call('/api/relationships', { method: 'POST', body: { target: '小明' } })
  assert.equal(again.status, 200)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM relationships WHERE target = '小明'").get().n, 1, 'duplicate target does not add a row')

  const empty = await call('/api/relationships', { method: 'POST', body: { target: '  ' } })
  assert.equal(empty.status, 400)
  const unauth = await call('/api/relationships', { method: 'POST', body: { target: '小红' }, token: null })
  assert.equal(unauth.status, 401)

  // A new episode naming the target is picked up by the relationship process.
  store.appendEpisode({ id: 'e1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user', content: '今天和小明一起吃了面，聊得很开心', createdAt: Date.now() + 10, sourceId: null })
  const now = Date.now() + 2000
  const plan = relationshipHandler.plan({ store, subjectId: 'default', cursor: { created_at: 1, id: '' }, now, limits: { maxInput: 40 } })
  assert.ok(plan.ops.length >= 1, 'the handler sees the mention')
  assert.equal(plan.ops[0].op, 'add_evidence')
  for (const op of plan.ops) relationshipHandler.apply({ store, subjectId: 'default', now, op })
  assert.ok(store.db.prepare('SELECT COUNT(*) AS n FROM relationship_evidence').get().n >= 1)

  const after = await call('/api/relationships')
  const card = after.json.items.find((item) => item.target === '小明')
  assert.ok(card, 'card present')
  assert.ok(Number(card.evidenceCount) >= 1, 'evidence count grew')
  assert.ok(Array.isArray(card.evidence) && card.evidence.length >= 1)
  const audit = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'relationship_created'").get().n
  assert.equal(audit, 1)
})
