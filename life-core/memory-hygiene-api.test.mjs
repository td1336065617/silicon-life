/** v2.14.0：/api/memories 默认隐藏 role=tool；?tools=1 才显示；listEpisodesPage excludeRoles。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'memory-hygiene-api-test-token'

test('GET /api/memories hides role=tool by default and shows them with ?tools=1', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-hygiene-api-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ep-u1', subjectId: 'default', sessionId: 's', turnId: 't', seq: 1, kind: 'turn_user', role: 'user', content: '人话', sourceId: null, createdAt: 1000 })
  store.appendEpisode({ id: 'ep-t1', subjectId: 'default', sessionId: 's', turnId: 't', seq: 2, kind: 'turn_tool', role: 'tool', content: '[tool:bash] ok', sourceId: null, createdAt: 2000 })
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path) => {
    const res = await fetch(base + path, { headers: { 'x-life-ui-token': UI_TOKEN, origin: base } })
    return { status: res.status, body: await res.json() }
  }
  const def = await call('/api/memories?limit=10')
  assert.equal(def.status, 200)
  assert.equal(def.body.total, 1)
  assert.deepEqual(def.body.items.map((item) => item.id), ['ep-u1'])
  const all = await call('/api/memories?limit=10&tools=1')
  assert.equal(all.body.total, 2)
  assert.equal(all.body.items.length, 2)
  const page = store.listEpisodesPage('default', { limit: 10, excludeRoles: ['tool'] })
  assert.equal(page.total, 1)
})
