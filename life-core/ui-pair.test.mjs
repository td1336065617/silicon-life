/**
 * v0.9.1: local auto-pair endpoint (GET /api/pair).
 *
 * The DSH panel is a loopback sibling of the UI server, so copy-pasting the
 * capability token on the same machine is needless friction. It may fetch the
 * token directly, but only with an explicit loopback Origin (trusted Host +
 * same-site Fetch Metadata). Foreign origins (even allow-listed ones),
 * origin-less callers and DNS-rebinding shapes must never see the token, and
 * every other API still requires it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-pair-test-token-2026-abcdef'
const PANEL_ORIGIN = 'http://127.0.0.1:3080'

async function boot(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-pair-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN,
    allowedOrigins: options.allowedOrigins,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  return { port, store }
}

function rawHttp({ port, method = 'GET', path = '/api/pair', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('loopback panel origin gets the capability token from /api/pair and the token works', async (t) => {
  const { port } = await boot(t)
  const res = await rawHttp({ port, headers: { Host: `127.0.0.1:${port}`, Origin: PANEL_ORIGIN, 'Sec-Fetch-Site': 'same-site' } })
  assert.equal(res.status, 200, res.text)
  const body = JSON.parse(res.text)
  assert.equal(body.ok, true)
  assert.equal(body.token, UI_TOKEN)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['access-control-allow-origin'], PANEL_ORIGIN)

  const status = await rawHttp({
    port, path: '/api/status',
    headers: { Host: `127.0.0.1:${port}`, Origin: PANEL_ORIGIN, 'Sec-Fetch-Site': 'same-site', 'x-life-ui-token': body.token },
  })
  assert.equal(status.status, 200, status.text)
})

test('foreign origin, origin-less caller, cross-site and DNS-rebinding shapes never see the token', async (t) => {
  const { port } = await boot(t)
  const foreign = await rawHttp({ port, headers: { Host: `127.0.0.1:${port}`, Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(foreign.status, 403)
  assert.equal(JSON.parse(foreign.text).token, undefined)
  assert.equal(foreign.headers['access-control-allow-origin'], undefined)

  const noOrigin = await rawHttp({ port, headers: { Host: `127.0.0.1:${port}` } })
  assert.equal(noOrigin.status, 403)
  assert.equal(JSON.parse(noOrigin.text).code, 'UI_PAIR_FORBIDDEN')

  // A loopback Origin whose Fetch Metadata says cross-site is refused too.
  const crossSite = await rawHttp({ port, headers: { Host: `127.0.0.1:${port}`, Origin: PANEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(crossSite.status, 403)

  // DNS rebinding: loopback Origin with a foreign Host.
  const rebinding = await rawHttp({ port, headers: { Host: 'evil.example', Origin: PANEL_ORIGIN, 'Sec-Fetch-Site': 'same-site' } })
  assert.equal(rebinding.status, 403)

  // Only GET is a pairing verb; a POST still goes through the token gate.
  const post = await rawHttp({
    port, method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, Origin: PANEL_ORIGIN, 'Sec-Fetch-Site': 'same-site', 'content-type': 'application/json' },
  })
  assert.equal(post.status, 401)
  assert.equal(JSON.parse(post.text).code, 'UI_TOKEN_REQUIRED')
})

test('an allow-listed non-loopback origin is still refused by /api/pair', async (t) => {
  const allowed = 'http://192.168.1.50:8080'
  const { port } = await boot(t, { allowedOrigins: [allowed] })
  // The general origin gate accepts the allow-listed origin ...
  const status = await rawHttp({
    port, path: '/api/status',
    headers: { Host: `127.0.0.1:${port}`, Origin: allowed, 'Sec-Fetch-Site': 'same-site', 'x-life-ui-token': UI_TOKEN },
  })
  assert.equal(status.status, 200, status.text)
  // ... but auto-pair is loopback-only and never hands it the token.
  const pair = await rawHttp({ port, headers: { Host: `127.0.0.1:${port}`, Origin: allowed, 'Sec-Fetch-Site': 'same-site' } })
  assert.equal(pair.status, 403)
  assert.equal(JSON.parse(pair.text).code, 'UI_PAIR_FORBIDDEN')
  assert.equal(JSON.parse(pair.text).token, undefined)
})

test('the maintenance page at / never serves its embedded token to a cross-origin caller', async (t) => {
  const { port } = await boot(t)
  const page = await rawHttp({
    port, path: '/',
    headers: { Host: `127.0.0.1:${port}`, Origin: PANEL_ORIGIN, 'Sec-Fetch-Site': 'same-site' },
  })
  assert.equal(page.status, 403)
  assert.equal(page.text.includes(UI_TOKEN), false)
})
