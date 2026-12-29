/**
 * v2.58.0 会话记忆档位（3210 侧）：GET/POST /api/session-memory-modes、
 * token 门、校验、审计、设置页卡片渲染。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'v258-ui-test-token'

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-v258-ui-'))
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

test('v2.58 3210: GET /api/session-memory-modes needs the token, lists sessions with default all', async (t) => {
  const { store, call } = await boot(t)
  store.appendEpisode({
    id: 'ep-ui-1', subjectId: 'default', sessionId: 'sess-ui-1', role: 'user', kind: 'turn_user',
    content: '会话里的一句话', createdAt: 1000,
  })
  const denied = await call('/api/session-memory-modes', { token: null })
  assert.equal(denied.status, 401)
  const listed = await call('/api/session-memory-modes')
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.body.ok, true)
  assert.equal(listed.body.defaultMode, 'all')
  const row = (listed.body.modes ?? []).find((item) => item.sessionId === 'sess-ui-1')
  assert.ok(row, 'recent episode session is listed')
  assert.equal(row.mode, 'all')
  assert.equal(row.source, 'default')
})

test('v2.58 3210: POST /api/session-memory-modes sets the mode, audits it, and refuses bad input', async (t) => {
  const { store, call } = await boot(t)
  const denied = await call('/api/session-memory-modes', { token: null, payload: { sessionId: 'sess-ui-2', mode: 'work' } })
  assert.equal(denied.status, 401)

  const saved = await call('/api/session-memory-modes', { payload: { sessionId: 'sess-ui-2', mode: 'work' } })
  assert.equal(saved.status, 200, saved.text)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.mode, 'work')
  assert.equal(saved.body.previous, 'all')
  assert.equal(store.getSessionMemoryMode('sess-ui-2'), 'work')

  const again = await call('/api/session-memory-modes', { payload: { sessionId: 'sess-ui-2', mode: 'long' } })
  assert.equal(again.status, 200, again.text)
  assert.equal(again.body.previous, 'work')
  assert.equal(store.getSessionMemoryMode('sess-ui-2'), 'long')

  const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'session_memory_mode_set' ORDER BY rowid DESC LIMIT 1").get()
  assert.ok(audit, 'mode change is audited')
  assert.ok(String(audit.payload_json).includes('sess-ui-2'))

  const badMode = await call('/api/session-memory-modes', { payload: { sessionId: 'sess-ui-2', mode: 'bogus' } })
  assert.equal(badMode.status, 400)
  const missing = await call('/api/session-memory-modes', { payload: { mode: 'work' } })
  assert.equal(missing.status, 400)

  const listed = await call('/api/session-memory-modes')
  const row = (listed.body.modes ?? []).find((item) => item.sessionId === 'sess-ui-2')
  assert.equal(row.mode, 'long')
  assert.equal(row.source, 'manual')
})

test('v2.58 3210: settings page ships the session memory mode card and its controls', async (t) => {
  const { base } = await boot(t)
  const res = await fetch(`${base}/`, { headers: { host: new URL(base).host } })
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('card-session-memory-modes'), 'page has the session memory modes card')
  assert.ok(html.includes('sessionMemoryModesList'), 'page has the list container')
  assert.ok(html.includes('sessionMemoryModesStatus'), 'page has the status line')
  assert.ok(html.includes('会话记忆档位'), 'zh copy is served by default')
  assert.ok(html.includes('loadSessionMemoryModes'), 'page script loads the modes')
})
