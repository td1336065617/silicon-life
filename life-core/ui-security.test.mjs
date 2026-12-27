import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import { HwmAnchorStore, buildLedgerChain, createLifePackage } from './backup-hwm.mjs'

const UI_TOKEN = 'ui-security-test-token-2026'

function rawHttp({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let parsed = text
        try { parsed = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

async function boot(t, options = {}) {
  const store = options.store ?? new LifeStore(':memory:')
  if (!options.store) {
    store.addSubject('default', 'test-default')
    store.ensureLifecycle('default')
  }
  const server = createLifeUiServer({
    store,
    dbPath: options.dbPath ?? ':memory:',
    backupDir: options.backupDir ?? join(tmpdir(), 'life-ui-security-backups'),
    token: options.token === undefined ? UI_TOKEN : options.token,
    allowedOrigins: options.allowedOrigins ?? null,
    ledgerPath: options.ledgerPath ?? null,
    hwmPath: options.hwmPath ?? null,
    keyPath: options.keyPath ?? null,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${port}`

  const call = async (path, opts = {}) => {
    const method = opts.method ?? (opts.payload === undefined ? 'GET' : 'POST')
    const headers = { ...(opts.headers ?? {}) }
    const token = opts.token === undefined ? UI_TOKEN : opts.token
    if (token !== null) headers['x-life-ui-token'] = token
    const origin = opts.origin === undefined ? base : opts.origin
    if (origin !== null) headers.origin = origin
    const contentType = opts.contentType === undefined ? 'application/json' : opts.contentType
    if (contentType !== null) headers['content-type'] = contentType
    const init = { method, headers }
    if (opts.payload !== undefined) init.body = JSON.stringify(opts.payload)
    else if (opts.rawBody !== undefined) init.body = opts.rawBody
    const res = await fetch(`${base}${path}`, init)
    const text = await res.text()
    let body = text
    try { body = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, body }
  }

  return { store, server, port, base, call }
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('CORS is no longer wildcard: only same-origin and allow-listed origins pass', async (t) => {
  const { call, port, base } = await boot(t)
  const evil = 'http://evil.example'

  // Foreign Origin is refused and carries no CORS grant.
  const foreignRead = await call('/api/status', { origin: evil })
  assert.equal(foreignRead.status, 403)
  assert.equal(foreignRead.body.code, 'UI_ORIGIN_FORBIDDEN')
  assert.equal(foreignRead.headers.get('access-control-allow-origin'), null)

  // Same-origin is allowed and echoes exactly that origin, never '*'.
  const same = await call('/api/status')
  assert.equal(same.status, 200)
  assert.equal(same.headers.get('access-control-allow-origin'), base)
  assert.notEqual(same.headers.get('access-control-allow-origin'), '*')
  assert.match(same.headers.get('vary') ?? '', /Origin/i)

  // Requests without Origin get no CORS grant at all.
  const noOrigin = await call('/api/status', { origin: null })
  assert.equal(noOrigin.status, 200)
  assert.equal(noOrigin.headers.get('access-control-allow-origin'), null)

  // Preflight: controlled origin -> 204 echo; foreign origin -> 403 without headers.
  const preflightOk = await call('/api/memories', { method: 'OPTIONS', token: null, origin: base })
  assert.equal(preflightOk.status, 204)
  assert.equal(preflightOk.headers.get('access-control-allow-origin'), base)
  assert.notEqual(preflightOk.headers.get('access-control-allow-origin'), '*')
  const preflightBad = await call('/api/memories', { method: 'OPTIONS', token: null, origin: evil })
  assert.equal(preflightBad.status, 403)
  assert.equal(preflightBad.headers.get('access-control-allow-origin'), null)

  // A valid token does not override the origin gate.
  const forged = await call('/api/memories', { origin: evil })
  assert.equal(forged.status, 403)

  // Opaque Origin "null" (sandboxed iframe / file://) is refused.
  const opaque = await call('/api/memories', { origin: 'null' })
  assert.equal(opaque.status, 403)

  // Cross-site fetch metadata is refused even without an Origin header.
  const crossSite = await call('/api/memories', { origin: null, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.body.code, 'UI_ORIGIN_FORBIDDEN')

  // DNS-rebinding shape: untrusted Host with a matching Origin is refused.
  const rebinding = await rawHttp({
    port, method: 'GET', path: '/api/status',
    headers: { Host: 'evil.example', Origin: 'http://evil.example', 'x-life-ui-token': UI_TOKEN },
  })
  assert.equal(rebinding.status, 403)
  assert.equal(rebinding.headers['access-control-allow-origin'], undefined)

  // The maintenance page is local-only and embeds the token for its own buttons.
  const page = await call('/', { token: null, origin: null })
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
  assert.equal(page.headers.get('x-frame-options'), 'DENY')
  assert.ok(page.body.includes(UI_TOKEN))
  assert.equal(page.headers.get('access-control-allow-origin'), null)
  const pageForeign = await call('/', { token: null, origin: evil })
  assert.equal(pageForeign.status, 403)
  assert.equal(pageForeign.body.ok, false)
})

test('an explicitly allow-listed origin gets CORS for API reads but never the token-bearing page', async (t) => {
  const allowed = 'https://panel.example'
  const { call } = await boot(t, { allowedOrigins: [allowed] })
  const ok = await call('/api/status', { origin: allowed })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('access-control-allow-origin'), allowed)
  const page = await call('/', { token: null, origin: allowed })
  assert.equal(page.status, 403)
})

test('capability token is fail-closed for reads and exports', async (t) => {
  const { call } = await boot(t)
  for (const path of ['/api/status', '/api/memories', '/api/export', '/api/audit/export', '/api/extras']) {
    const res = await call(path, { token: null })
    assert.equal(res.status, 401, `${path} must require the capability token`)
    assert.equal(res.body.code, 'UI_TOKEN_REQUIRED')
  }
  const wrong = await call('/api/memories', { token: 'wrong-token-value-123456' })
  assert.equal(wrong.status, 403)
  assert.equal(wrong.body.code, 'UI_TOKEN_INVALID')

  // Authorization: Bearer is accepted as an alternative transport.
  const bearer = await call('/api/status', { token: null, headers: { authorization: `Bearer ${UI_TOKEN}` } })
  assert.equal(bearer.status, 200)

  // Export works with the token.
  const exported = await call('/api/export')
  assert.equal(exported.status, 200)
  assert.ok(exported.body && typeof exported.body === 'object')
})

test('unconfigured token generates a per-process secret; too-short explicit tokens refuse to start', async (t) => {
  const savedToken = process.env.LIFE_UI_TOKEN
  const savedOrigins = process.env.LIFE_UI_ALLOWED_ORIGINS
  delete process.env.LIFE_UI_TOKEN
  delete process.env.LIFE_UI_ALLOWED_ORIGINS
  t.after(() => {
    if (savedToken === undefined) delete process.env.LIFE_UI_TOKEN; else process.env.LIFE_UI_TOKEN = savedToken
    if (savedOrigins === undefined) delete process.env.LIFE_UI_ALLOWED_ORIGINS; else process.env.LIFE_UI_ALLOWED_ORIGINS = savedOrigins
  })

  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath: ':memory:', backupDir: join(tmpdir(), 'life-ui-security-backups') })
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  assert.equal(server.lifeUiTokenSource, 'generated')
  assert.ok(server.lifeUiToken.length >= 32)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`

  const none = await fetch(`${base}/api/status`)
  assert.equal(none.status, 401)
  const withGenerated = await fetch(`${base}/api/status`, { headers: { 'x-life-ui-token': server.lifeUiToken } })
  assert.equal(withGenerated.status, 200)

  assert.throws(() => createLifeUiServer({ store, dbPath: ':memory:', token: 'too-short' }), /at least 16/)
  process.env.LIFE_UI_TOKEN = 'short-env'
  assert.throws(() => createLifeUiServer({ store, dbPath: ':memory:' }), /at least 16/)
  process.env.LIFE_UI_TOKEN = 'env-provided-token-2026'
  assert.equal(createLifeUiServer({ store, dbPath: ':memory:' }).lifeUiTokenSource, 'env')
})

test('writes keep WriteGate and enforce token, JSON content-type and cross-site checks', async (t) => {
  const { call, store } = await boot(t)
  const ok = await call('/api/sandbox/add', { payload: { kind: 'note', content: 'hello' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.writeGate.operation, 'ui.sandbox.add')
  assert.equal(store.listSandboxItems('default').length, 1)

  const noToken = await call('/api/sandbox/add', { payload: { kind: 'note', content: 'x' }, token: null })
  assert.equal(noToken.status, 401)

  // Simple cross-site form posts cannot send application/json; reject them outright.
  const formPost = await call('/api/sandbox/add', {
    payload: { kind: 'note', content: 'x' }, contentType: 'application/x-www-form-urlencoded',
  })
  assert.equal(formPost.status, 415)
  assert.equal(formPost.body.code, 'UI_CSRF_CONTENT_TYPE')
  const textPost = await call('/api/sandbox/add', { payload: { kind: 'note', content: 'x' }, contentType: 'text/plain' })
  assert.equal(textPost.status, 415)

  const foreign = await call('/api/sandbox/add', { payload: { kind: 'note', content: 'x' }, origin: 'http://evil.example' })
  assert.equal(foreign.status, 403)
  const crossSite = await call('/api/sandbox/add', {
    payload: { kind: 'note', content: 'x' }, origin: null, headers: { 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.body.code, 'UI_ORIGIN_FORBIDDEN')

  // None of the rejected writes reached the store or the write journal.
  assert.equal(store.listSandboxItems('default').length, 1)
})

test('authorization requires explicit C-08 binding fields and passes them through', async (t) => {
  const { call, store } = await boot(t)
  const missing = await call('/api/authorization', { payload: { action: 'active' } })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.code, 'INVALID_REQUEST')
  assert.deepEqual([...missing.body.details.missing].sort(), ['expiresAt', 'grantorEpoch', 'grantorSessionRef', 'scope', 'targets'])

  const pastExpiry = await call('/api/authorization', {
    payload: { action: 'active', expiresAt: Date.now() - 1000, grantorSessionRef: 'sess-1', grantorEpoch: 1, scope: { action: 'active' }, targets: [] },
  })
  assert.equal(pastExpiry.status, 400)

  const expiresAt = Date.now() + 3_600_000
  const ok = await call('/api/authorization', {
    payload: {
      action: 'active', decisionCode: 'owner_request', expiresAt,
      grantorSessionRef: 'owner-session:ui', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
    },
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.ok(ok.body.authorizationId)
  const row = store.getOwnerAuthorization(ok.body.authorizationId)
  assert.equal(row.expires_at, expiresAt)
  assert.equal(row.grantor_session_ref, 'owner-session:ui')
  assert.equal(row.grantor_epoch, 1)
  assert.deepEqual(JSON.parse(row.scope_json), { action: 'active' })
})

test('high-risk transition requires explicit sessionRef/epoch and succeeds with a bound authorization', async (t) => {
  const { call, store } = await boot(t)
  const pause = await call('/api/lifecycle/transition', { payload: { to: 'paused' } })
  assert.equal(pause.status, 200)

  const auth = await call('/api/authorization', {
    payload: {
      action: 'active', expiresAt: Date.now() + 3_600_000,
      grantorSessionRef: 'owner-session:ui', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
    },
  })
  assert.equal(auth.status, 200)

  // Authorization named but execution binding omitted -> explicit 400, no transition.
  const noBinding = await call('/api/lifecycle/transition', {
    payload: { to: 'active', authorizationRef: auth.body.authorizationId },
  })
  assert.equal(noBinding.status, 400)
  assert.equal(noBinding.body.code, 'INVALID_REQUEST')
  assert.deepEqual([...noBinding.body.details.missing].sort(), ['epoch', 'sessionRef'])
  assert.equal(store.getLifecycle('default').state, 'paused')

  // Wrong execution session -> the store refuses inside the gate (MUTATION_FAILED).
  const wrongSession = await call('/api/lifecycle/transition', {
    payload: { to: 'active', authorizationRef: auth.body.authorizationId, sessionRef: 'another-session', epoch: 1 },
  })
  assert.equal(wrongSession.status, 400)
  assert.equal(wrongSession.body.code, 'MUTATION_FAILED')
  assert.equal(store.getLifecycle('default').state, 'paused')

  const resumed = await call('/api/lifecycle/transition', {
    payload: { to: 'active', authorizationRef: auth.body.authorizationId, sessionRef: 'owner-session:ui', epoch: 1 },
  })
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body))
  assert.equal(resumed.body.to, 'active')
  assert.equal(store.getLifecycle('default').state, 'active')
})

test('legacy delete/restore endpoints are gone; delete-inventory returns a tombstone-first receipt', async (t) => {
  const { call, store } = await boot(t)
  const dir = tempDir(t, 'ui-sec-delete')
  const dataDir = join(dir, 'life')
  mkdirSync(dataDir, { recursive: true })
  const dbPath = join(dataDir, 'life.db')
  const db = new LifeStore(dbPath)
  db.addSubject('s1', 'test')
  db.ensureLifecycle('s1')
  db.appendEpisode({ id: 'e1', subjectId: 's1', content: 'secret memory' })
  db.close()
  const ledgerDir = join(dir, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const ledgerPath = join(ledgerDir, 'ledger.db')
  const hwmPath = join(ledgerDir, 'ledger.hwm')
  const backupDir = join(dir, 'backups')
  mkdirSync(backupDir, { recursive: true })
  writeFileSync(join(backupDir, 'life-1.db'), 'backup-copy')

  const legacyDelete = await call('/api/delete', { payload: { db: dbPath, confirm: 'DELETE' } })
  assert.equal(legacyDelete.status, 410)
  assert.equal(legacyDelete.body.code, 'UI_ENDPOINT_REMOVED')
  const legacyRestore = await call('/api/restore', { payload: { backup: 'a', target: 'b' } })
  assert.equal(legacyRestore.status, 410)
  assert.equal(legacyRestore.body.code, 'UI_ENDPOINT_REMOVED')
  assert.equal(existsSync(dbPath), true)

  const unconfirmed = await call('/api/delete-inventory', {
    payload: { db: dbPath, ledger: ledgerPath, hwm: hwmPath, backupDirs: [backupDir] },
  })
  assert.equal(unconfirmed.status, 400)
  assert.equal(unconfirmed.body.code, 'UI_DELETE_CONFIRM_REQUIRED')
  assert.equal(existsSync(dbPath), true)

  const deleteAuth = store.createOwnerAuthorization({
    subjectId: 's1', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:ui', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: [],
  }).authorizationId
  const deleted = await call('/api/delete-inventory', {
    payload: {
      db: dbPath, ledger: ledgerPath, hwm: hwmPath, backupDirs: [backupDir], confirm: 'DELETE',
      subjectId: 's1',
      authorizationRef: deleteAuth, sessionRef: 'session:ui', epoch: 1,
    },
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(deleted.body.schema, 'life.delete.receipt.v1')
  assert.equal(deleted.body.status, 'complete')
  assert.equal(deleted.body.ok, true)
  assert.equal(deleted.body.claims.fullyErased, false)
  assert.equal(existsSync(dbPath), false)
  assert.equal(existsSync(join(backupDir, 'life-1.db')), false)

  const entries = readLedgerEntries({ ledgerPath, hwmPath })
  assert.ok(entries.some((entry) => entry.kind === 'tombstone'), 'tombstone must be written first')
  assert.ok(entries.some((entry) => entry.kind === 'delete_receipt' && entry.ok === true), 'delete receipt must be recorded')
})

test('delete-inventory of the active database closes the store and the API fails closed afterwards', async (t) => {
  const dir = tempDir(t, 'ui-sec-active-delete')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'e1', subjectId: 'default', content: 'bye' })
  mkdirSync(join(dir, 'ledger'), { recursive: true })
  const { call } = await boot(t, {
    store,
    dbPath,
    backupDir: join(dir, 'backups'),
    ledgerPath: join(dir, 'ledger', 'ledger.db'),
    hwmPath: join(dir, 'ledger', 'ledger.hwm'),
  })
  const deleteAuth = store.createOwnerAuthorization({
    subjectId: 'default', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:ui', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: [],
  }).authorizationId
  const deleted = await call('/api/delete-inventory', {
    payload: {
      confirm: 'DELETE', backupDirs: [],
      authorizationRef: deleteAuth, sessionRef: 'session:ui', epoch: 1,
    },
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(deleted.body.schema, 'life.delete.receipt.v1')
  assert.equal(existsSync(dbPath), false)
  const after = await call('/api/status')
  assert.equal(after.status, 503)
  assert.equal(after.body.code, 'UI_STORE_UNAVAILABLE')
})

test('restore-package endpoint wires LifePackage + governance entries + HWM + authorizationRef', async (t) => {
  // The UI route binds the restore to the live subject lifecycle (S2).
  const liveStore = new LifeStore(':memory:')
  t.after(() => { try { liveStore.close() } catch {} })
  liveStore.addSubject('s1', 'test')
  liveStore.ensureLifecycle('s1')
  const { call, store: uiStore } = await boot(t, { store: liveStore })
  // S2: the authorization must live in the LIVE governance ledger; it is no
  // longer accepted from the request-supplied entries.
  uiStore.createOwnerAuthorization({
    authorizationId: 'auth-restore',
    subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:ui', grantorEpoch: 1,
    scope: { action: 'active' }, targets: [],
  })
  const dir = tempDir(t, 'ui-sec-restore')
  const now = Date.now()
  const key = randomBytes(32)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const subject = 's1'

  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')
  const store = new LifeStore(dbPath)
  store.addSubject(subject, 'test')
  store.createGenesis({ subjectId: subject, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.createIdentityContract({ subjectId: subject })
  store.ensureLifecycle(subject)
  store.appendEpisode({ id: 'ep-keep', subjectId: subject, kind: 'message', role: 'user', content: 'kept memory about orchid', sourceId: 'src-keep', createdAt: now - 10_000 })
  store.backupTo(snapshotPath)
  store.close()

  const events = [
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'episode', recorded_at: now - 5000 },
    {
      kind: 'owner_authorization', entry_id: 'auth-restore', subject_id: subject, action: 'active',
      granted_by: 'owner', decision_code: 'owner_request', granted_at: now - 60_000,
      expires_at: now + 3_600_000, grantor_epoch: 1, grantor_session_ref: 'session:ui',
      scope: { action: 'active' }, targets: [],
    },
  ]
  const entries = buildLedgerChain(events, { signingKey })
  const last = entries.at(-1)
  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({ seq: entries.length, headHash: last.record_hash, headSignature: last.signature })
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify(entries))
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, key)

  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotPath,
    destination: packagePath,
    encryptionKey: key,
    signingKey,
    manifest: {
      subject_id: subject, epoch: 1, lifecycle: { state: 'active', epoch: 1 },
      created_at: now - 3_600_000, reason: 'ui-test',
    },
    ledgerSeq: entries.length,
    ledgerHeadHash: last.record_hash,
    now,
  })

  // Missing required parameters are rejected before touching any module state.
  const missing = await call('/api/restore-package', { payload: { package: packagePath } })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /target is required/)
  const noAuth = await call('/api/restore-package', { payload: { package: packagePath, target: join(dir, 'restored-x.db') } })
  assert.equal(noAuth.status, 400)
  assert.match(noAuth.body.error, /authorizationRef is required/)

  const targetPath = join(dir, 'restored.db')
  const restored = await call('/api/restore-package', {
    payload: {
      package: packagePath,
      target: targetPath,
      ledger: entriesPath,
      hwm: anchorPath,
      key: keyPath,
      authorizationRef: 'auth-restore',
      sessionRef: 'session:ui',
      epoch: 1,
      ackManualAnchorAudit: true,
      subject,
    },
  })
  assert.equal(restored.status, 200, JSON.stringify(restored.body))
  assert.equal(restored.body.ok, true)
  assert.equal(restored.body.epoch.previous, 1)
  assert.equal(restored.body.epoch.restored, 2)
  assert.equal(restored.body.sameId, true)
  assert.equal(existsSync(targetPath), true)

  // A missing HWM anchor fails closed (409) and creates no target.
  const noHwm = await call('/api/restore-package', {
    payload: {
      package: packagePath, target: join(dir, 'restored-y.db'), ledger: entriesPath,
      hwm: join(dir, 'missing-anchor.json'), key: keyPath, authorizationRef: 'auth-restore', subject,
      sessionRef: 'session:ui', epoch: 1, ackManualAnchorAudit: true,
    },
  })
  assert.equal(noHwm.status, 409)
  assert.equal(noHwm.body.code, 'HWM_MISSING')
  assert.equal(existsSync(join(dir, 'restored-y.db')), false)
})
