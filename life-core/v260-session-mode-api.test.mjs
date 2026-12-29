/**
 * v2.60.0 — GET /api/session-memory-modes?sessionId=… returns that one
 * session's mode (the DSH composer control reads its own window); the
 * no-parameter list answer stays unchanged.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'v260-ui-test-token'

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-v260-ui-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  t.after(() => { try { store.close() } catch {} ; try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, opts = {}) => {
    const headers = { 'content-type': 'application/json', origin: base }
    if (opts.token !== null) headers['x-life-ui-token'] = opts.token ?? UI_TOKEN
    const res = await fetch(`${base}${path}`, {
      method: opts.payload === undefined ? 'GET' : 'POST',
      headers,
      body: opts.payload === undefined ? undefined : JSON.stringify(opts.payload),
    })
    const text = await res.text()
    let body = text
    try { body = JSON.parse(text) } catch {}
    return { status: res.status, body, text }
  }
  return { store, base, call }
}

test('v2.60: single-session GET answers the default all, then the saved mode; token gate holds', async (t) => {
  const { call } = await boot(t)
  const denied = await call('/api/session-memory-modes?sessionId=sess-260', { token: null })
  assert.equal(denied.status, 401)

  const fresh = await call('/api/session-memory-modes?sessionId=sess-260')
  assert.equal(fresh.status, 200, fresh.text)
  assert.equal(fresh.body.ok, true)
  assert.equal(fresh.body.sessionId, 'sess-260')
  assert.equal(fresh.body.mode, 'all')
  assert.equal(fresh.body.defaultMode, 'all')

  const saved = await call('/api/session-memory-modes', { payload: { sessionId: 'sess-260', mode: 'work' } })
  assert.equal(saved.status, 200, saved.text)
  const single = await call('/api/session-memory-modes?sessionId=sess-260')
  assert.equal(single.status, 200, single.text)
  assert.equal(single.body.mode, 'work')
  // A different session keeps its own default.
  const other = await call('/api/session-memory-modes?sessionId=sess-other')
  assert.equal(other.status, 200, other.text)
  assert.equal(other.body.mode, 'all')

  // The list answer still exists unchanged when no session is asked for.
  const listed = await call('/api/session-memory-modes')
  assert.equal(listed.status, 200, listed.text)
  assert.ok(Array.isArray(listed.body.modes))
  assert.equal(listed.body.defaultMode, 'all')
  const row = listed.body.modes.find((item) => item.sessionId === 'sess-260')
  assert.ok(row, 'saved session still listed')
  assert.equal(row.mode, 'work')
})
