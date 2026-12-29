/**
 * task-55: governance-ledger attachment in createLifeUiServer + DSH panel
 * token pairing / new endpoint wiring (client.js).
 *
 * The panel is a browser module: it is evaluated in a VM with a tiny React
 * harness so the real component code (not a copy) is exercised: no fetch
 * without a token, x-life-ui-token on every call, explicit C-08 fields, and
 * only delete-inventory / restore-package endpoints.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'

const UI_TOKEN = 'ui-panel-token-test-token-2026'
const UI_BASE = 'http://127.0.0.1:3210'

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function boot(t, options = {}) {
  const dir = options.dir ?? tempDir(t, 'ui-panel')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  if (options.legacyAuthorization) {
    // Written while no governance ledger is attached: the old life.db table.
    const legacy = store.createOwnerAuthorization({
      subjectId: 'default', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
      expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'legacy-session', grantorEpoch: 1,
      scope: { action: 'active' }, targets: [],
    })
    // The legacy row must be covered by a ledger revocation, otherwise the
    // startup governance check refuses to start (no legacy fallback).
    const govPath = options.governanceDbPath ?? join(dir, 'governance.db')
    const gov = new GovernanceLedger(govPath)
    gov.appendRevocation({
      targetRef: legacy.authorizationId,
      capability: 'owner_authorization',
      subjectId: 'default',
      action: 'active',
      scope: { action: 'active' },
      targets: [],
      authority: 'owner',
      reason: 'legacy_revoked',
      revokedAt: Date.now(),
    })
    gov.close()
  }
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN,
    governanceDbPath: options.governanceDbPath,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, opts = {}) => {
    const headers = { 'content-type': 'application/json', origin: opts.origin ?? base }
    if (opts.token !== null) headers['x-life-ui-token'] = opts.token ?? UI_TOKEN
    if (opts.headers) Object.assign(headers, opts.headers)
    const res = await fetch(`${base}${path}`, {
      method: opts.payload === undefined ? 'GET' : 'POST',
      headers,
      body: opts.payload === undefined ? undefined : JSON.stringify(opts.payload),
    })
    const text = await res.text()
    let body = text
    try { body = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, body }
  }
  return { dir, dbPath, store, server, port, base, call }
}

function rawHttp({ port, method = 'GET', path = '/', headers = {} }) {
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

test('createLifeUiServer attaches a dedicated GovernanceLedger and never falls back to legacy authorization rows', async (t) => {
  const { dir, dbPath, store, server, call } = await boot(t, { legacyAuthorization: true })
  assert.equal(server.lifeUiGovernancePath, join(dir, 'governance.db'))
  assert.equal(store.governance.dbPath, join(dir, 'governance.db'))
  assert.ok(store.governance && typeof store.governance.createOwnerAuthorization === 'function')

  // The pre-existing legacy row stays in life.db but the UI creates governance
  // records in governance.db only.
  const legacyBefore = store.db.prepare('SELECT COUNT(*) AS c FROM owner_authorizations').get().c
  const legacyId = store.db.prepare('SELECT authorization_id FROM owner_authorizations').get().authorization_id
  assert.equal(legacyBefore, 1)

  const created = await call('/api/authorization', {
    payload: {
      action: 'active', decisionCode: 'owner_request',
      expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'owner-session:ui', grantorEpoch: 1,
      scope: { action: 'active' }, targets: [],
    },
  })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const gov = store.governance
  const governanceCount = gov.db.prepare("SELECT COUNT(*) AS c FROM governance_entries WHERE kind = 'owner_authorization'").get().c
  assert.equal(governanceCount, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM owner_authorizations').get().c, 1, 'legacy table must not receive new rows')

  // No fallback: the legacy row (still active in life.db) is not valid.
  const pause = await call('/api/lifecycle/transition', { payload: { to: 'paused' } })
  assert.equal(pause.status, 200, JSON.stringify(pause.body))
  const legacyAttempt = await call('/api/lifecycle/transition', {
    payload: { to: 'active', authorizationRef: legacyId, sessionRef: 'legacy-session', epoch: 1 },
  })
  assert.equal(legacyAttempt.status, 400)
  assert.equal(legacyAttempt.body.code, 'MUTATION_FAILED')
  assert.match(legacyAttempt.body.error, /authorization_ref invalid/)
  assert.equal(store.getLifecycle('default').state, 'paused')

  // The governance-bound authorization works with its explicit session/epoch.
  const resumed = await call('/api/lifecycle/transition', {
    payload: { to: 'active', authorizationRef: created.body.authorizationId, sessionRef: 'owner-session:ui', epoch: 1 },
  })
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body))
  assert.equal(store.getLifecycle('default').state, 'active')

  // The governance ledger lives in its own file, not inside life.db.
  assert.equal(dbPath.endsWith('life.db'), true)
  assert.notEqual(server.lifeUiGovernancePath, dbPath)
})

test('an unreadable governance ledger refuses to start instead of leaving store.governance unset', async (t) => {
  const dir = tempDir(t, 'ui-gov-bad')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'default')
  store.ensureLifecycle('default')
  const badPath = join(dir, 'governance.db')
  writeFileSync(badPath, 'this is not a sqlite database')
  assert.throws(
    () => createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governanceDbPath: badPath }),
    /governance ledger unavailable.*refusing legacy owner_authorizations fallback/,
  )
  assert.equal(store.governance, undefined, 'a refused startup must not leave a half-attached store')
})

test('the DSH panel origin (loopback sibling) is accepted with a token; token stays mandatory', async (t) => {
  const { port, base } = await boot(t)
  const panelOrigin = 'http://127.0.0.1:3080'
  const ok = await rawHttp({
    port, method: 'GET', path: '/api/status',
    headers: { Host: `127.0.0.1:${port}`, Origin: panelOrigin, 'Sec-Fetch-Site': 'same-site', 'x-life-ui-token': UI_TOKEN },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers['access-control-allow-origin'], panelOrigin)

  // A loopback origin never removes the capability token requirement.
  const noToken = await rawHttp({
    port, method: 'GET', path: '/api/status',
    headers: { Host: `127.0.0.1:${port}`, Origin: panelOrigin },
  })
  assert.equal(noToken.status, 401)
  assert.equal(JSON.parse(noToken.text).code, 'UI_TOKEN_REQUIRED')

  // Foreign origins stay refused even with a valid token.
  const foreign = await rawHttp({
    port, method: 'GET', path: '/api/status',
    headers: { Host: `127.0.0.1:${port}`, Origin: 'http://evil.example', 'x-life-ui-token': UI_TOKEN },
  })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.headers['access-control-allow-origin'], undefined)

  // DNS-rebinding shape: loopback Origin but foreign Host is refused.
  const rebinding = await rawHttp({
    port, method: 'GET', path: '/api/status',
    headers: { Host: 'evil.example', Origin: panelOrigin, 'x-life-ui-token': UI_TOKEN },
  })
  assert.equal(rebinding.status, 403)

  // The maintenance page stays local-only; a preflight from the panel passes.
  const preflight = await rawHttp({
    port, method: 'OPTIONS', path: '/api/status',
    headers: {
      Host: `127.0.0.1:${port}`, Origin: panelOrigin, 'Sec-Fetch-Site': 'same-site',
      'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-life-ui-token',
    },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers['access-control-allow-origin'], panelOrigin)
  assert.match(preflight.headers['access-control-allow-headers'], /x-life-ui-token/)
  assert.equal(base.startsWith('http://127.0.0.1:'), true)
})

/* ------------------------- client.js (DSH panel) ------------------------- */

const CLIENT_SOURCE = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

function walk(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out }
  if (node.type) out.push(node)
  walk(node.children, out)
  return out
}

function makePanel({ initialToken = '', fetchImpl }) {
  const storage = new Map()
  if (initialToken) storage.set('dsh-life-ui-token', initialToken)
  const windowStub = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    prompt: () => null,
  }
  let entry = null
  windowStub.__ModuleLoader__ = { load: (value) => { entry = value } }
  const documentStub = { createElement: () => ({ click() {}, set href(_) {}, set download(_) {} }) }
  const sandbox = {
    window: windowStub, fetch: fetchImpl, document: documentStub, console,
    URL, Blob: globalThis.Blob, setTimeout, clearTimeout,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'dsh-life-bundle/client.js' })
  assert.equal(entry.id, '@local/dsh-life-bundle')

  // Tiny hooks harness: one component instance, real hook order, manual render.
  const states = []
  const effects = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: { ...(props ?? {}) } }
      if (children.length === 1) node.children = children[0]
      else if (children.length > 1) node.children = children
      return node
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }
      return [states[index], set]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = effects[index]
      const changed = !previous || !deps || !previous.deps
        || deps.length !== previous.deps.length || deps.some((dep, i) => dep !== previous.deps[i])
      if (changed) effects[index] = { deps, fn, run: true }
      else effects[index] = { deps, fn, run: false }
    },
  }
  const panelModule = entry.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require: ${specifier}`)
  })
  // The full page is registered on the `main` slot (key = sidebar panel id);
  // the settings section only gets the compact settings card.
  let LifePanel = null
  const layoutCalls = []
  panelModule.apply({
    slots: {
      inject: (_name, callback) => callback(),
      register: (meta, component) => {
        if (meta.name === 'main' && meta.key === 'life-memory') LifePanel = component
        return () => {}
      },
    },
    layout: { selectPanel: (id) => { layoutCalls.push(id) } },
  })
  assert.ok(LifePanel, 'main slot registration must yield the LifePage component')

  const flushEffects = async () => {
    for (const effect of effects) {
      if (effect && effect.run) { effect.run = false; await effect.fn() }
    }
  }
  // Effect callbacks start async work without returning the promise (React
  // effects are synchronous), so let the mock fetch promises settle.
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)) }
  const render = () => {
    cursor = 0
    return LifePanel()
  }
  let tree = null
  return {
    storage,
    layoutCalls,
    get tree() { return tree },
    async pump() {
      for (let round = 0; round < 3; round++) {
        tree = render()
        await flushEffects()
        await settle()
      }
      tree = render()
      await flushEffects()
      await settle()
      tree = render()
      return tree
    },
    async mount() {
      return this.pump()
    },
    findInput(placeholderPart) {
      return walk(tree).find((node) => node.type === 'input' && String(node.props.placeholder ?? '').includes(placeholderPart))
    },
    findButton(label) {
      return walk(tree).find((node) => node.type === 'button' && textOf(node).includes(label))
    },
    text() { return textOf(tree) },
  }
}

function recordingFetch() {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ url, path, init, body: init.body ? JSON.parse(init.body) : undefined })
    let body = { ok: true }
    if (path === '/api/status') body = { db: '/tmp/life.db', counts: { episodes: 0 } }
    else if (path === '/api/lifecycle') body = { state: 'active', epoch: 1 }
    else if (path.startsWith('/api/memories')) body = { total: 0, items: [] }
    else if (path.startsWith('/api/candidates')) body = { total: 0, items: [] }
    else if (path === '/api/timeline') body = { diary: [], reflections: [], selfStates: [] }
    else if (path === '/api/extras') body = { prospective: [], decisions: [], sandbox: [], habits: [], audit: [] }
    else if (path === '/api/authorization') body = { ok: true, authorizationId: 'auth:panel-test' }
    else if (path === '/api/delete-inventory') body = { ok: true, status: 'complete' }
    else if (path === '/api/restore-package') body = { ok: true }
    return { ok: true, status: 200, async json() { return body } }
  }
  return { calls, fetchImpl }
}

test('panel is token-gated: an unpaired panel only asks /api/pair; pairing stores the token and sends x-life-ui-token', async (t) => {
  const { calls, fetchImpl } = recordingFetch()
  const panel = makePanel({ fetchImpl })
  await panel.mount()
  assert.equal(calls.length, 1, 'an unpaired panel only asks /api/pair once')
  assert.equal(calls[0].path, '/api/pair')
  assert.equal(calls[0].init.headers, undefined, 'the auto-pair attempt is a simple GET: no token header at all')
  assert.equal(calls[0].init.credentials, 'omit')
  assert.match(panel.text(), /未配对/)
  assert.match(panel.text(), /自动配对/)
  calls.length = 0

  // Typing a token without pairing still does nothing.
  panel.findInput('本地能力 token').props.onChange({ target: { value: 'panel-paired-token-123456' } })
  await panel.pump()
  assert.equal(calls.length, 0)

  await panel.findButton('配对并连接').props.onClick()
  await panel.pump()
  assert.equal(panel.storage.get('dsh-life-ui-token'), 'panel-paired-token-123456')
  const paths = calls.map((call) => call.path)
  assert.ok(paths.includes('/api/status'))
  assert.ok(paths.includes('/api/lifecycle'))
  for (const call of calls) {
    assert.equal(call.init.headers['x-life-ui-token'], 'panel-paired-token-123456')
    assert.equal(call.init.cache, 'no-store')
    assert.equal(call.init.credentials, 'omit')
    assert.equal(call.init.mode, 'cors')
    assert.equal(call.url.startsWith(UI_BASE + '/'), true)
  }
  assert.match(panel.text(), /已配对/)

  // A too-short token is rejected client-side without calling the API.
  const before = calls.length
  await panel.findButton('解除配对').props.onClick()
  await panel.pump()
  assert.equal(panel.storage.has('dsh-life-ui-token'), false)
  panel.findInput('本地能力 token').props.onChange({ target: { value: 'short' } })
  await panel.pump()
  await panel.findButton('配对并连接').props.onClick()
  await panel.pump()
  assert.equal(calls.length, before)
  assert.match(panel.text(), /至少 16 个字符/)
})

test('panel auto-pairs on mount through /api/pair (loopback) and sends the token afterwards', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ url, path, init })
    let body = { ok: true }
    if (path === '/api/pair') body = { ok: true, token: 'panel-auto-token-123456' }
    else if (path === '/api/status') body = { db: '/tmp/life.db', counts: { episodes: 0 } }
    else if (path === '/api/lifecycle') body = { state: 'active', epoch: 1 }
    else if (path === '/api/timeline') body = { diary: [], reflections: [], selfStates: [] }
    else if (path === '/api/extras') body = { prospective: [], decisions: [], sandbox: [], habits: [], audit: [] }
    else if (path === '/api/settings') body = { ok: true, quietOrganize: { noticeSeen: false } }
    return { ok: true, status: 200, async json() { return body } }
  }
  const panel = makePanel({ fetchImpl })
  await panel.mount()
  await panel.pump()
  assert.equal(panel.storage.get('dsh-life-ui-token'), 'panel-auto-token-123456')
  assert.equal(calls[0].path, '/api/pair')
  assert.equal(calls[0].init.headers, undefined, 'GET /api/pair is a simple CORS request: no custom headers')
  assert.equal(calls[0].init.credentials, 'omit')
  assert.ok(calls.some((call) => call.path === '/api/status'))
  for (const call of calls) {
    if (call.path === '/api/pair') continue
    assert.equal(call.init.headers['x-life-ui-token'], 'panel-auto-token-123456')
  }
  assert.match(panel.text(), /已自动配对并连接本地 life 服务/)
  assert.match(panel.text(), /已配对/)
})

test('auto-pair refusal (403) keeps the manual path: token never stored, hint shown, paste still pairs', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ url, path, init })
    if (path === '/api/pair') {
      return { ok: false, status: 403, async json() { return { ok: false, code: 'UI_PAIR_FORBIDDEN', error: 'auto-pair is only available to loopback origins' } } }
    }
    let body = { ok: true }
    if (path === '/api/status') body = { db: '/tmp/life.db', counts: { episodes: 0 } }
    else if (path === '/api/lifecycle') body = { state: 'active', epoch: 1 }
    return { ok: true, status: 200, async json() { return body } }
  }
  const panel = makePanel({ fetchImpl })
  await panel.mount()
  await panel.pump()
  assert.equal(panel.storage.has('dsh-life-ui-token'), false)
  assert.equal(calls.length, 1)
  assert.match(panel.text(), /自动配对未成功/)
  assert.match(panel.text(), /UI_PAIR_FORBIDDEN/)
  assert.match(panel.text(), /未配对/)

  panel.findInput('本地能力 token').props.onChange({ target: { value: 'panel-manual-token-123456' } })
  await panel.pump()
  await panel.findButton('配对并连接').props.onClick()
  await panel.pump()
  assert.equal(panel.storage.get('dsh-life-ui-token'), 'panel-manual-token-123456')
  assert.match(panel.text(), /已配对/)
})

test('panel data tab uses delete-inventory / restore-package and explicit C-08 authorization fields', async (t) => {
  const { calls, fetchImpl } = recordingFetch()
  const panel = makePanel({ initialToken: 'panel-paired-token-123456', fetchImpl })
  await panel.mount()
  assert.ok(calls.some((call) => call.path === '/api/status'))

  // Authorization + lifecycle live in the 治理 (governance) tab.
  await panel.findButton('治理').props.onClick()
  await panel.pump()

  // --- authorization: incomplete input is refused locally, no request. ---
  const beforeAuth = calls.length
  await panel.findButton('生成 owner 授权').props.onClick()
  await panel.pump()
  assert.equal(calls.length, beforeAuth)
  assert.match(panel.text(), /请填写授权动作/)

  const expiresAt = Date.now() + 3_600_000
  panel.findInput('action，如 active').props.onChange({ target: { value: 'active' } })
  panel.findInput('decisionCode').props.onChange({ target: { value: 'owner_request' } })
  panel.findInput('expiresAt').props.onChange({ target: { value: String(expiresAt) } })
  panel.findInput('grantorSessionRef').props.onChange({ target: { value: 'owner-session:ui' } })
  panel.findInput('grantorEpoch').props.onChange({ target: { value: '1' } })
  panel.findInput('scope JSON').props.onChange({ target: { value: '{"action":"active"}' } })
  panel.findInput('targets').props.onChange({ target: { value: 'default' } })
  await panel.pump()
  await panel.findButton('生成 owner 授权').props.onClick()
  await panel.pump()
  const authCall = calls.filter((call) => call.path === '/api/authorization').at(-1)
  assert.ok(authCall)
  assert.deepEqual(authCall.body, {
    action: 'active', decisionCode: 'owner_request', expiresAt,
    grantorSessionRef: 'owner-session:ui', grantorEpoch: 1,
    scope: { action: 'active' }, targets: ['default'],
  })
  assert.match(panel.text(), /已生成授权：auth:panel-test/)
  assert.equal(panel.findInput('owner 授权 id').props.value, 'auth:panel-test', 'authorizationId is carried into the form')

  // --- high-risk transition: explicit sessionRef + epoch + authorizationRef ---
  const beforeTransition = calls.length
  await panel.findButton('恢复启用').props.onClick()
  await panel.pump()
  assert.equal(calls.length, beforeTransition, 'missing sessionRef/epoch must not send a transition')
  assert.match(panel.text(), /sessionRef/)
  panel.findInput('sessionRef').props.onChange({ target: { value: 'owner-session:ui' } })
  panel.findInput('epoch（显式').props.onChange({ target: { value: '1' } })
  await panel.pump()
  await panel.findButton('恢复启用').props.onClick()
  await panel.pump()
  const transitionCall = calls.filter((call) => call.path === '/api/lifecycle/transition').at(-1)
  assert.ok(transitionCall)
  assert.deepEqual(transitionCall.body, {
    to: 'active', reason: 'ui-transition', authorizationRef: 'auth:panel-test',
    sessionRef: 'owner-session:ui', epoch: 1,
  })

  // --- delete: delete-inventory with confirm DELETE, never legacy /api/delete ---
  // The delete and restore forms live in the 备份与恢复 (backup) tab; the
  // C-08 binding fields are shared with the 治理 tab and keep their values.
  await panel.findButton('备份与恢复').props.onClick()
  await panel.pump()
  panel.findInput('要删除的 db 路径').props.onChange({ target: { value: '/tmp/life.db' } })
  panel.findInput('输入 DELETE').props.onChange({ target: { value: 'DELETE' } })
  await panel.pump()
  await panel.findButton('执行删除').props.onClick()
  await panel.pump()
  const deleteCall = calls.filter((call) => call.path === '/api/delete-inventory').at(-1)
  assert.ok(deleteCall)
  assert.deepEqual(deleteCall.body, {
    db: '/tmp/life.db', confirm: 'DELETE', reason: 'ui-user-delete',
    authorizationRef: 'auth:panel-test', sessionRef: 'owner-session:ui', epoch: 1,
  })

  // --- restore: restore-package with package/target/ledger/hwm/authorizationRef ---
  panel.findInput('LifePackage .life').props.onChange({ target: { value: '/tmp/life.life' } })
  panel.findInput('新目标 db').props.onChange({ target: { value: '/tmp/restored.db' } })
  panel.findInput('治理账本 entries').props.onChange({ target: { value: '/tmp/entries.json' } })
  panel.findInput('HWM anchor').props.onChange({ target: { value: '/tmp/ledger.hwm' } })
  await panel.pump()
  await panel.findButton('恢复包').props.onClick()
  await panel.pump()
  const restoreCall = calls.filter((call) => call.path === '/api/restore-package').at(-1)
  assert.ok(restoreCall)
  assert.deepEqual(restoreCall.body, {
    package: '/tmp/life.life', target: '/tmp/restored.db', ledger: '/tmp/entries.json',
    hwm: '/tmp/ledger.hwm', authorizationRef: 'auth:panel-test',
    sessionRef: 'owner-session:ui', epoch: 1, ackManualAnchorAudit: false,
    reason: 'ui-restore-package',
  })

  // Restore refuses to call the API when a required field is missing.
  const beforeMissing = calls.length
  panel.findInput('治理账本 entries').props.onChange({ target: { value: '' } })
  await panel.pump()
  await panel.findButton('恢复包').props.onClick()
  await panel.pump()
  assert.equal(calls.length, beforeMissing)
  assert.match(panel.text(), /治理账本 entries JSON 路径/)

  // No call to the removed tokenless legacy routes.
  assert.equal(calls.some((call) => call.path === '/api/delete'), false)
  assert.equal(calls.some((call) => call.path === '/api/restore'), false)
  for (const call of calls) {
    assert.equal(call.init.headers['x-life-ui-token'], 'panel-paired-token-123456')
  }
})

test('client.js source has only tokenless fetches to GET /api/pair; every other fetch goes through api(token, ...) and no legacy delete/restore endpoint exists', () => {
  // api() + two loopback auto-pair requests (the panel and the v2.60 composer
  // memory-mode control). The auto-pair GETs are the only tokenless fetches
  // and each must carry no token header and no custom headers.
  const fetchSites = CLIENT_SOURCE.match(/\bfetch\(/g) ?? []
  assert.equal(fetchSites.length, 3, 'api() plus the panel and composer loopback auto-pair requests')
  assert.match(CLIENT_SOURCE, /'x-life-ui-token': token/)
  const pairIdx = CLIENT_SOURCE.indexOf("'/api/pair'")
  assert.ok(pairIdx > 0, 'the panel must call /api/pair for auto-pairing')
  const pairBlock = CLIENT_SOURCE.slice(pairIdx, pairIdx + 260)
  assert.ok(pairBlock.includes("method: 'GET'"), pairBlock)
  assert.ok(pairBlock.includes("credentials: 'omit'"), pairBlock)
  assert.equal(pairBlock.includes('x-life-ui-token'), false, 'the auto-pair request must not carry a token header')
  assert.equal(pairBlock.includes('headers'), false, 'GET /api/pair is a simple CORS request')
  const modePairIdx = CLIENT_SOURCE.lastIndexOf("'/api/pair'")
  assert.ok(modePairIdx > pairIdx, 'the composer memory-mode control also calls /api/pair for auto-pairing')
  const modePairBlock = CLIENT_SOURCE.slice(modePairIdx, modePairIdx + 260)
  assert.ok(modePairBlock.includes("method: 'GET'"), modePairBlock)
  assert.ok(modePairBlock.includes("credentials: 'omit'"), modePairBlock)
  assert.equal(modePairBlock.includes('x-life-ui-token'), false, 'the composer auto-pair request must not carry a token header')
  assert.equal(modePairBlock.includes('headers'), false, 'GET /api/pair is a simple CORS request')
  assert.equal(/['"]\/api\/delete['"]/.test(CLIENT_SOURCE), false)
  assert.equal(/['"]\/api\/restore['"]/.test(CLIENT_SOURCE), false)
  assert.match(CLIENT_SOURCE, /\/api\/delete-inventory/)
  assert.match(CLIENT_SOURCE, /\/api\/restore-package/)
})

test('client.js delete/restore payloads carry the C-08 execution binding and backup is the encrypted action', () => {
  // Delete call block: explicit authorizationRef + sessionRef + epoch, plus
  // the optional scope / targets / idempotencyKey inputs.
  const deleteStart = CLIENT_SOURCE.indexOf('const deleteInventory = () => {')
  const deleteEnd = CLIENT_SOURCE.indexOf("run('/api/delete-inventory'")
  assert.ok(deleteStart >= 0 && deleteEnd > deleteStart, 'deleteInventory must call /api/delete-inventory')
  const deleteBlock = CLIENT_SOURCE.slice(deleteStart, deleteEnd)
  for (const field of ['authorizationRef', 'sessionRef', 'epoch', 'scope', 'targets', 'idempotencyKey']) {
    assert.ok(deleteBlock.includes(field), `deleteInventory block must wire ${field}`)
  }

  // Restore call block: explicit sessionRef + epoch + opt-in manual HWM audit.
  const restoreStart = CLIENT_SOURCE.indexOf('const restorePackage = () => {')
  const restoreEnd = CLIENT_SOURCE.indexOf("run('/api/restore-package'")
  assert.ok(restoreStart >= 0 && restoreEnd > restoreStart, 'restorePackage must call /api/restore-package')
  const restoreBlock = CLIENT_SOURCE.slice(restoreStart, restoreEnd)
  for (const field of ['authorizationRef', 'sessionRef', 'epoch', 'ackManualAnchorAudit', 'targets', 'guarantee']) {
    assert.ok(restoreBlock.includes(field), `restorePackage block must wire ${field}`)
  }
  assert.match(restoreBlock, /ackManualAnchorAudit === true/)

  // Encrypted backup is the single backup action (no plaintext "备份" button,
  // no duplicate "加密包" button left beside it).
  assert.match(CLIENT_SOURCE, /'加密备份'/)
  assert.equal(/\}, '备份'\)/.test(CLIENT_SOURCE), false, 'plaintext-labelled 备份 button must be gone')
  assert.equal(/\}, '加密包'\)/.test(CLIENT_SOURCE), false, 'duplicate 加密包 button must be merged')

  // Server refusal codes must reach the user instead of a generic failure.
  assert.match(CLIENT_SOURCE, /failure\.code = code/)
  assert.match(CLIENT_SOURCE, /'\s*\[\s*'\s*\+\s*code\s*\+\s*'\s*\]'/)
})

test('panel surfaces delete/restore refusal codes verbatim (400/403/409) and refuses missing bindings locally', async () => {
  const failures = []
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ path, init, body: init.body ? JSON.parse(init.body) : undefined })
    if (path === '/api/status') return { ok: true, status: 200, async json() { return { db: '/tmp/life.db', counts: {} } } }
    if (path === '/api/lifecycle') return { ok: true, status: 200, async json() { return { state: 'active', epoch: 1 } } }
    if (path === '/api/delete-inventory') {
      return { ok: false, status: 403, async json() { return { ok: false, error: 'delete authorization bound to another epoch', code: 'DELETE_AUTHORIZATION_EPOCH_MISMATCH' } } }
    }
    if (path === '/api/restore-package') {
      return { ok: false, status: 409, async json() { return { ok: false, error: 'anchor guarantee is not trusted', code: 'RESTORE_ANCHOR_UNTRUSTED' } } }
    }
    return { ok: true, status: 200, async json() { return { ok: true } } }
  }
  const panel = makePanel({ initialToken: 'panel-paired-token-123456', fetchImpl })
  await panel.mount()
  await panel.findButton('备份与恢复').props.onClick()
  await panel.pump()

  // Missing authorizationRef: no request, explicit local message.
  const before = calls.length
  panel.findInput('要删除的 db 路径').props.onChange({ target: { value: '/tmp/life.db' } })
  panel.findInput('输入 DELETE').props.onChange({ target: { value: 'DELETE' } })
  await panel.pump()
  await panel.findButton('执行删除').props.onClick()
  await panel.pump()
  assert.equal(calls.length, before, 'delete without authorizationRef must not hit the API')
  assert.match(panel.text(), /删除需要 owner authorizationRef/)

  // Empty epoch is never coerced to 0.
  panel.findInput('owner 授权 id').props.onChange({ target: { value: 'auth:delete-1' } })
  panel.findInput('sessionRef').props.onChange({ target: { value: 'exec-session:1' } })
  await panel.pump()
  await panel.findButton('执行删除').props.onClick()
  await panel.pump()
  assert.equal(calls.length, before, 'delete without an explicit epoch must not hit the API')
  assert.match(panel.text(), /删除需要显式 epoch/)

  panel.findInput('epoch（显式').props.onChange({ target: { value: '1' } })
  panel.findInput('删除 scope JSON').props.onChange({ target: { value: '{"action":"deleted"}' } })
  panel.findInput('删除 targets').props.onChange({ target: { value: 'default, mirror' } })
  panel.findInput('idempotencyKey').props.onChange({ target: { value: 'idem-1' } })
  await panel.pump()
  await panel.findButton('执行删除').props.onClick()
  await panel.pump()
  const deleteCall = calls.filter((call) => call.path === '/api/delete-inventory').at(-1)
  assert.ok(deleteCall)
  assert.deepEqual(deleteCall.body, {
    db: '/tmp/life.db', confirm: 'DELETE', reason: 'ui-user-delete',
    authorizationRef: 'auth:delete-1', sessionRef: 'exec-session:1', epoch: 1,
    scope: { action: 'deleted' }, targets: ['default', 'mirror'], idempotencyKey: 'idem-1',
  })
  assert.match(panel.text(), /DELETE_AUTHORIZATION_EPOCH_MISMATCH/, '403 code must be shown to the user')
  assert.match(panel.text(), /HTTP 403/)

  // Restore: explicit session/epoch + opt-in manual HWM audit, and 409 code shown.
  panel.findInput('LifePackage .life').props.onChange({ target: { value: '/tmp/life.life' } })
  panel.findInput('新目标 db').props.onChange({ target: { value: '/tmp/restored.db' } })
  panel.findInput('治理账本 entries').props.onChange({ target: { value: '/tmp/entries.json' } })
  panel.findInput('HWM anchor').props.onChange({ target: { value: '/tmp/ledger.hwm' } })
  panel.findInput('恢复 targets').props.onChange({ target: { value: 'default' } })
  panel.findInput('anchor guarantee').props.onChange({ target: { value: 'ledger' } })
  const ack = walk(panel.tree).find((node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.ok(ack, 'restore form must render the manual anchor audit checkbox')
  ack.props.onChange({ target: { checked: true } })
  await panel.pump()
  await panel.findButton('恢复包').props.onClick()
  await panel.pump()
  const restoreCall = calls.filter((call) => call.path === '/api/restore-package').at(-1)
  assert.ok(restoreCall)
  assert.deepEqual(restoreCall.body, {
    package: '/tmp/life.life', target: '/tmp/restored.db', ledger: '/tmp/entries.json',
    hwm: '/tmp/ledger.hwm', authorizationRef: 'auth:delete-1',
    sessionRef: 'exec-session:1', epoch: 1, ackManualAnchorAudit: true,
    targets: ['default'], guarantee: 'ledger', reason: 'ui-restore-package',
  })
  assert.match(panel.text(), /RESTORE_ANCHOR_UNTRUSTED/, '409 code must be shown to the user')
  assert.match(panel.text(), /HTTP 409/)
  assert.equal(failures.length, 0)
})

test('panel shows the server hint as the next step and the retry-pending count from /api/status', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ path, init })
    if (path === '/api/status') {
      return { ok: true, status: 200, async json() { return { db: '/tmp/life.db', counts: { episodes: 2, reflections: 1 }, retryPending: { count: 2, items: [] } } } }
    }
    if (path === '/api/lifecycle') return { ok: true, status: 200, async json() { return { state: 'active', epoch: 1 } } }
    if (path === '/api/delete-inventory') {
      return {
        ok: false, status: 403,
        async json() {
          return {
            ok: false,
            error: 'C-08 delete authorization is missing, expired, revoked or out of scope; deletion refused',
            code: 'DELETE_AUTHORIZATION_SESSION_MISMATCH',
            hint: '授权与本次请求绑定不一致：请让 sessionRef、epoch 与授权一致后重试；已保存数据未被改动。',
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { ok: true, items: [] } } }
  }
  const panel = makePanel({ initialToken: 'panel-paired-token-123456', fetchImpl })
  await panel.mount()

  // Status summary: counts and the persisted retry-pending state are visible.
  assert.match(panel.text(), /经历 episodes/)
  assert.match(panel.text(), /反思待重试：2/)

  await panel.findButton('备份与恢复').props.onClick()
  await panel.pump()
  panel.findInput('owner 授权 id').props.onChange({ target: { value: 'auth:1' } })
  panel.findInput('sessionRef').props.onChange({ target: { value: 'session:1' } })
  panel.findInput('epoch（显式').props.onChange({ target: { value: '1' } })
  panel.findInput('要删除的 db 路径').props.onChange({ target: { value: '/tmp/life.db' } })
  panel.findInput('输入 DELETE').props.onChange({ target: { value: 'DELETE' } })
  await panel.pump()
  await panel.findButton('执行删除').props.onClick()
  await panel.pump()
  assert.ok(calls.some((call) => call.path === '/api/delete-inventory'))
  assert.match(panel.text(), /DELETE_AUTHORIZATION_SESSION_MISMATCH/)
  assert.match(panel.text(), /下一步：授权与本次请求绑定不一致/)
  assert.match(panel.text(), /已保存数据未被改动/)
})

test('panel renders corrections, quarantine badges, reflection evidence, three-column delete receipt, disclosure additions and C-07 lists', async () => {
  const now = 1_800_000_000_000
  const receipt = {
    ok: true, status: 'complete', receiptId: 'delete-receipt:1',
    local: { deleted: ['db'], absent: [], failed: [], kept: [] },
    physical: { state: 'done', removed: ['db'], remaining: [], bytesReclaimed: 1024 },
    verification: { walAbsent: true, shmAbsent: true, journalAbsent: true },
    uncontrolled: [{ id: 'dsh-session', label: 'DSH 会话日志', reason: 'provider/宿主产品副本不可控' }],
    claims: { statement: '本次删除不宣称彻底清除 DSH/provider 副本。' },
    failures: [], warnings: [],
    inventory: { items: [{ id: 'db', path: '/tmp/life.db' }] },
  }
  const bodies = {
    '/api/status': { db: '/tmp/life.db', counts: { episodes: 1 } },
    '/api/lifecycle': { state: 'active', epoch: 1 },
    '/api/memories?limit=20&offset=0': {
      total: 1,
      items: [{
        id: 'episode:1', role: 'user', kind: 'message', content: '我现在养了一只狗',
        source_id: null, created_at: now, quarantined: true, uncertain: true,
        corrections: [{ oldContent: '旧值：养了一只猫', newContent: '新值：养了一只狗', source: 'external', reason: '用户纠正', createdAt: now }],
        conflicts: [{ id: 'conflict:1', status: 'unresolved', reason: 'ambiguous_content' }],
      }],
      quarantine: { event: 'legacy_diary_quarantined', diaryIds: ['diary:default:q'], count: 1 },
      uncertainty: { source: 'consolidation_conflicts', available: true },
    },
    '/api/timeline?limit=50': {
      diary: [{ id: 'diary:default:1', day: '2026-12-20', text: '日记正文', quarantined: true, sourceRefs: ['episode:1'], referencedByReflections: ['reflection:1'] }],
      reflections: [{ id: 'reflection:1', day: '2026-12-20', text: '反思正文', evidenceRefs: ['episode:1', 'diary:default:1'], evidenceSource: 'audit_log:reflection' }],
      selfStates: [],
    },
    '/api/extras': { prospective: [], decisions: [], sandbox: [], habits: [], audit: [] },
    '/api/expressions?limit=50': {
      note: '主体表达不等于用户授权。',
      expressions: [{ type: 'expression', id: 'expression:1', action: 'delete', subjectExpression: 'expressed_no', status: 'active', scope: { target: 'episodes' }, targets: ['e1'], requestedAt: now }],
      authorizations: [{ type: 'authorization', id: 'auth:1', action: 'delete', decisionCode: 'owner_request', status: 'active', scope: { action: 'delete' }, targets: ['e1'], grantedAt: now, grantorSessionRef: 'session:1', grantorEpoch: 1 }],
    },
  }
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace(UI_BASE, '')
    calls.push({ path, init })
    if (path === '/api/delete-inventory') return { ok: true, status: 200, async json() { return receipt } }
    const body = bodies[path] ?? { ok: true }
    return { ok: true, status: 200, async json() { return body } }
  }
  const panel = makePanel({ initialToken: 'panel-paired-token-123456', fetchImpl })
  await panel.mount()

  // Memories tab first (the landing tab is the overview).
  await panel.findButton('记忆').props.onClick()
  await panel.pump()

  // Memories tab: correction line, badges, quarantine ids.
  assert.match(panel.text(), /原：旧值：养了一只猫 → 现：新值：养了一只狗（外部修订，理由：用户纠正/)
  assert.match(panel.text(), /已隔离/)
  assert.match(panel.text(), /无来源/)
  assert.match(panel.text(), /不确定（存在未解决冲突）/)
  assert.match(panel.text(), /冲突 conflict:1：状态 unresolved（ambiguous_content）/)
  assert.match(panel.text(), /隔离标识（legacy_diary_quarantined）：diary:default:q/)

  // Timeline tab: source refs, quarantine, reflection citations and evidence.
  await panel.findButton('时间线').props.onClick()
  await panel.pump()
  assert.match(panel.text(), /来源: episode:1/)
  assert.match(panel.text(), /被反思引用: reflection:1/)
  assert.match(panel.text(), /证据: episode:1, diary:default:1/)
  assert.match(panel.text(), /刷新时间线/)

  // 治理 tab: C-07 subject expression vs owner authorization.
  await panel.findButton('治理').props.onClick()
  await panel.pump()
  assert.match(panel.text(), /主体表达≠用户授权/)
  assert.match(panel.text(), /expressed_no/)
  assert.match(panel.text(), /expression:1/)
  assert.match(panel.text(), /owner_request/)
  assert.match(panel.text(), /auth:1/)
  assert.match(panel.text(), /session:1/)

  // Data tab: delete receipt rendered as three readable columns.
  await panel.findButton('备份与恢复').props.onClick()
  await panel.pump()
  panel.findInput('owner 授权 id').props.onChange({ target: { value: 'auth:1' } })
  panel.findInput('sessionRef').props.onChange({ target: { value: 'session:1' } })
  panel.findInput('epoch（显式').props.onChange({ target: { value: '1' } })
  panel.findInput('要删除的 db 路径').props.onChange({ target: { value: '/tmp/life.db' } })
  panel.findInput('输入 DELETE').props.onChange({ target: { value: 'DELETE' } })
  await panel.pump()
  await panel.findButton('执行删除').props.onClick()
  await panel.pump()
  assert.ok(calls.some((call) => call.path === '/api/delete-inventory'))
  assert.match(panel.text(), /删除回执（三栏）/)
  assert.match(panel.text(), /1\. 本地已删（removed）/)
  assert.match(panel.text(), /已删：db \(\/tmp\/life\.db\)/)
  assert.match(panel.text(), /2\. 物理清理状态（physical_cleanup）/)
  assert.match(panel.text(), /状态：done · 回收字节：1024/)
  assert.match(panel.text(), /WAL 缺失=true，SHM 缺失=true，journal 缺失=true/)
  assert.match(panel.text(), /3\. 不可控副本（uncontrolled \/ notControlled）/)
  assert.match(panel.text(), /DSH 会话日志（provider\/宿主产品副本不可控）/)
  assert.match(panel.text(), /本次删除不宣称彻底清除 DSH\/provider 副本。/)
  assert.match(panel.text(), /删除回执已生成：status=complete/)
  assert.match(panel.text(), /原始回执 JSON（审计用/)
  assert.match(panel.text(), /"receiptId": "delete-receipt:1"/)

  // Disclosure card additions are visible on every tab.
  assert.match(panel.text(), /供应商留存\/训练条款：unknown/)
  assert.match(panel.text(), /legacy bootstrap gap/)
})
