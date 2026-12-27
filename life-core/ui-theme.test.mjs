/**
 * Phase 3 UI polish + NFR-10 failure copy (2026-12-24):
 *   - the maintenance page at / is a modern, responsive card layout with CSS
 *     variables, a light/dark scheme and every pre-existing control id/JS
 *     function kept intact;
 *   - /api/verify answers 400/422 with readable Chinese copy + hint instead of
 *     leaking a raw 500;
 *   - C-08 delete/restore refusals (400/403/409) and token refusals carry a
 *     `hint` with the next step;
 *   - /api/status and /api/timeline expose the persisted consolidation retry
 *     state as `retryPending` (read from consolidation_retries, never invented).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { HwmAnchorStore, buildLedgerChain, createLifePackage } from './backup-hwm.mjs'

const UI_TOKEN = 'ui-theme-test-token-2026'

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function boot(t, options = {}) {
  const dir = options.dir ?? tempDir(t, 'ui-theme')
  const dbPath = options.dbPath ?? join(dir, 'life.db')
  const store = new LifeStore(options.memory ? ':memory:' : dbPath)
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store,
    dbPath: options.memory ? ':memory:' : dbPath,
    backupDir: join(dir, 'backups'),
    token: UI_TOKEN,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, opts = {}) => {
    const headers = { 'content-type': 'application/json', origin: opts.origin === undefined ? base : opts.origin }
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
    return { status: res.status, headers: res.headers, body, text }
  }
  return { dir, dbPath, store, server, port, base, call }
}

test('maintenance page keeps every control id / JS entry point and ships the modern theme', async (t) => {
  const { port } = await boot(t, { memory: true })
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `127.0.0.1:${port}` } })
  assert.equal(res.status, 200)
  const html = await res.text()

  // Design system: CSS variables, light/dark schemes, sticky header, cards,
  // responsive single column, focus ring, details folding, dark code block.
  for (const anchor of [
    'prefers-color-scheme:dark', '--bg:', '--surface:', '--text:', '--accent:',
    'position:sticky', 'backdrop-filter', 'border-radius', 'box-shadow',
    ':focus-visible', '@media (max-width:860px)', '@media (max-width:560px)',
    'grid-template-columns', '.card{', '.cols{', '.badge{', '.btn-primary', '.btn-danger',
    '<details', '<pre id="out"', 'class="card',
  ]) {
    assert.ok(html.includes(anchor), `maintenance page must include ${anchor}`)
  }

  // Every element id the page script / existing operators rely on.
  for (const id of [
    'tokenText', 'verifyPath', 'rPackage', 'rTarget', 'rLedger', 'rHwm', 'rAuth', 'rSession',
    'rEpoch', 'rAck', 'dAuth', 'dSession', 'dEpoch', 'del', 'vizOut', 'vizCards', 'out',
    'flash', 'statDb', 'statLifecycle', 'statCounts', 'statSelf', 'connBadge', 'retryBadge',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `maintenance page must keep id="${id}"`)
  }

  // Every JS function name the original page exposed is still defined.
  for (const fn of [
    'function status()', 'function package()', 'function verify()',
    'function restorePackage()', 'function del()', 'async function copyToken()',
    'async function call(', 'async function getJson(', 'function correctionLine(',
    'async function loadMemories()', 'async function loadTimeline()', 'async function loadExpressions()',
    'function renderStatus(', 'function clearOut()',
  ]) {
    assert.ok(html.includes(fn), `maintenance page must define ${fn}`)
  }

  // Existing read-only visualisation anchors and the new failure-copy hooks.
  for (const anchor of [
    '/api/memories?limit=20', '/api/timeline?limit=20', '/api/expressions?limit=20',
    '原：', '外部修订', '已隔离', '无来源', '主体表达', '用户授权', '下一步：',
    '反思待重试：', '无法连接本地 life 服务（127.0.0.1:3210）',
  ]) {
    assert.ok(html.includes(anchor), `maintenance page must include ${anchor}`)
  }

  // The token is still embedded for the local page and the script compiles.
  assert.ok(html.includes(UI_TOKEN))
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'))
  assert.doesNotThrow(() => new Function(script), 'embedded maintenance page script must compile')
})

test('POST /api/verify maps a missing or corrupt backup to 400/422 with Chinese copy, hint and details', async (t) => {
  const { dir, call } = await boot(t, { memory: true })

  const missing = await call('/api/verify', { payload: { path: join(dir, 'does-not-exist.life') } })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, 'BACKUP_VERIFY_FAILED')
  assert.match(missing.body.error, /^备份文件校验未通过：文件不存在$/)
  assert.equal(missing.body.hint, '请确认文件未被改动，或重新生成备份后再试')
  assert.match(missing.body.details.original, /backup missing/)

  const corruptPath = join(dir, 'corrupt.life')
  writeFileSync(corruptPath, 'this is not a sqlite database')
  const corrupt = await call('/api/verify', { payload: { path: corruptPath } })
  assert.equal(corrupt.status, 422)
  assert.equal(corrupt.body.ok, false)
  assert.equal(corrupt.body.code, 'BACKUP_VERIFY_FAILED')
  assert.match(corrupt.body.error, /^备份文件校验未通过：/)
  assert.match(corrupt.body.hint, /请确认文件未被改动，或重新生成备份后再试/)
  assert.equal(typeof corrupt.body.details.original, 'string')
  assert.ok(corrupt.body.details.original.length > 0)

  // No path: 400 with the same stable code and a next step.
  const noPath = await call('/api/verify', { payload: {} })
  assert.equal(noPath.status, 400)
  assert.equal(noPath.body.code, 'BACKUP_VERIFY_FAILED')
  assert.match(noPath.body.hint, /请填写备份文件路径后重试/)

  // A valid SQLite life backup still verifies with 200.
  const goodPath = join(dir, 'good.db')
  const good = new LifeStore(goodPath)
  good.addSubject('default', 'test-default')
  good.close()
  const verified = await call('/api/verify', { payload: { path: goodPath } })
  assert.equal(verified.status, 200, JSON.stringify(verified.body))
  assert.equal(verified.body.ok, true)
  assert.ok(verified.body.schemaVersion >= 1)
})

test('C-08 delete/restore refusals carry a hint with the next step (400/403/409)', async (t) => {
  const { dir, store, call } = await boot(t, { memory: true })

  const confirm = await call('/api/delete-inventory', { payload: { confirm: '' } })
  assert.equal(confirm.status, 400)
  assert.equal(confirm.body.code, 'UI_DELETE_CONFIRM_REQUIRED')
  assert.match(confirm.body.hint, /输入 DELETE 确认/)

  const noAuth = await call('/api/delete-inventory', { payload: { confirm: 'DELETE' } })
  assert.equal(noAuth.status, 400)
  assert.equal(noAuth.body.code, 'DELETE_AUTHORIZATION_REQUIRED')
  assert.match(noAuth.body.hint, /action="deleted"/)
  assert.match(noAuth.body.hint, /authorizationRef/)
  assert.match(noAuth.body.hint, /未删除任何数据/)

  // Valid auth shape but a different execution session -> 403 + binding hint.
  const auth = store.createOwnerAuthorization({
    subjectId: 'default', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:ui', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: [],
  }).authorizationId
  const mismatch = await call('/api/delete-inventory', {
    payload: { confirm: 'DELETE', authorizationRef: auth, sessionRef: 'other-session', epoch: 1 },
  })
  assert.equal(mismatch.status, 403)
  assert.equal(mismatch.body.code, 'DELETE_AUTHORIZATION_SESSION_MISMATCH')
  assert.match(mismatch.body.hint, /绑定不一致/)
  assert.match(mismatch.body.hint, /未被改动/)

  const notFound = await call('/api/delete-inventory', {
    payload: { confirm: 'DELETE', authorizationRef: 'auth:missing', sessionRef: 'session:ui', epoch: 1 },
  })
  assert.equal(notFound.status, 403)
  assert.equal(notFound.body.code, 'DELETE_AUTHORIZATION_NOT_FOUND')
  assert.match(notFound.body.hint, /未找到有效的删除授权/)
  assert.match(notFound.body.hint, /action="deleted"/)

  // Restore: missing fields, missing binding and missing anchor each hint next step.
  const noTarget = await call('/api/restore-package', { payload: { package: join(dir, 'p.life') } })
  assert.equal(noTarget.status, 400)
  assert.match(noTarget.body.error, /target is required/)
  assert.match(noTarget.body.hint, /新目标 db 路径/)

  const noAuthRef = await call('/api/restore-package', { payload: { package: join(dir, 'p.life'), target: join(dir, 't.db') } })
  assert.equal(noAuthRef.status, 400)
  assert.match(noAuthRef.body.error, /authorizationRef is required/)
  assert.match(noAuthRef.body.hint, /action="restore"/)

  const noBinding = await call('/api/restore-package', {
    payload: { package: join(dir, 'p.life'), target: join(dir, 't.db'), authorizationRef: 'auth:1' },
  })
  assert.equal(noBinding.status, 400)
  assert.equal(noBinding.body.code, 'RESTORE_AUTHORIZATION_REQUIRED')
  assert.match(noBinding.body.hint, /sessionRef/)
  assert.match(noBinding.body.hint, /未被改动/)

  // Missing HWM anchor (409): provide a readable key + non-empty ledger file so
  // the request reaches the anchor preflight.
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, randomBytes(32))
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify([{ kind: 'tombstone', target_ref: 'x', scope: 'episode', recorded_at: Date.now() }]))
  const noHwm = await call('/api/restore-package', {
    payload: {
      package: join(dir, 'p.life'), target: join(dir, 't.db'), authorizationRef: 'auth:1',
      sessionRef: 'session:ui', epoch: 1, key: keyPath, ledger: entriesPath,
      hwm: join(dir, 'missing-anchor.json'),
    },
  })
  assert.equal(noHwm.status, 409)
  assert.equal(noHwm.body.code, 'HWM_MISSING')
  assert.match(noHwm.body.hint, /hwm/)
  assert.match(noHwm.body.hint, /锚点/)
  assert.match(noHwm.body.hint, /未被改动/)
})

test('restore against a non-trusted anchor (RESTORE_ANCHOR_UNTRUSTED) hints ackManualAnchorAudit', async (t) => {
  const { dir, call, store: uiStore } = await boot(t, { memory: true })
  // S2: the live governance ledger must hold the restore authorization.
  uiStore.createOwnerAuthorization({
    authorizationId: 'auth-restore',
    subjectId: 'default', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:ui', grantorEpoch: 1,
    scope: { action: 'active' }, targets: [],
  })
  const now = Date.now()
  const key = randomBytes(32)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const subject = 'default'

  // Snapshot DB + signed LifePackage + ledger chain + on-disk HWM anchor.
  const snapshotPath = join(dir, 'snapshot.db')
  const src = new LifeStore(snapshotPath)
  src.addSubject(subject, 'test-default')
  src.createGenesis({ subjectId: subject, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  src.createIdentityContract({ subjectId: subject })
  src.ensureLifecycle(subject)
  src.appendEpisode({ id: 'ep-keep', subjectId: subject, kind: 'message', role: 'user', content: 'kept memory', sourceId: 'src-keep', createdAt: now - 10_000 })
  src.backupTo(join(dir, 'snapshot-copy.db'))
  src.close()

  const events = [{
    kind: 'owner_authorization', entry_id: 'auth-restore', subject_id: subject, action: 'active',
    granted_by: 'owner', decision_code: 'owner_request', granted_at: now - 60_000,
    expires_at: now + 3_600_000, grantor_epoch: 1, grantor_session_ref: 'session:ui',
    scope: { action: 'active' }, targets: [],
  }]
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
  const packagePath = join(dir, 'life.life')
  createLifePackage({
    sourcePath: join(dir, 'snapshot-copy.db'), destination: packagePath,
    encryptionKey: key, signingKey,
    manifest: {
      subject_id: subject, epoch: 1, lifecycle: { state: 'active', epoch: 1 },
      created_at: now - 3_600_000, reason: 'ui-theme-test',
    },
    ledgerSeq: entries.length, ledgerHeadHash: last.record_hash, now,
  })

  const untrusted = await call('/api/restore-package', {
    payload: {
      package: packagePath, target: join(dir, 'restored.db'), ledger: entriesPath, hwm: anchorPath,
      key: keyPath, authorizationRef: 'auth-restore', sessionRef: 'session:ui', epoch: 1, subject,
    },
  })
  assert.equal(untrusted.status, 409, JSON.stringify(untrusted.body))
  assert.equal(untrusted.body.code, 'RESTORE_ANCHOR_UNTRUSTED')
  assert.match(untrusted.body.hint, /ackManualAnchorAudit/)
  assert.match(untrusted.body.hint, /目标库未被写入/)
})

test('token refusals carry a hint telling the operator to re-pair from the maintenance page', async (t) => {
  const { call } = await boot(t, { memory: true })
  const required = await call('/api/status', { token: null })
  assert.equal(required.status, 401)
  assert.equal(required.body.code, 'UI_TOKEN_REQUIRED')
  assert.match(required.body.hint, /http:\/\/127\.0\.0\.1:3210/)
  assert.match(required.body.hint, /重新粘贴/)

  const invalid = await call('/api/status', { token: 'wrong-token-value-123456' })
  assert.equal(invalid.status, 403)
  assert.equal(invalid.body.code, 'UI_TOKEN_INVALID')
  assert.match(invalid.body.hint, /已失效/)
  assert.match(invalid.body.hint, /重新粘贴/)
  assert.equal(JSON.stringify(invalid.body).includes(UI_TOKEN), false, 'hint must never echo the real token')

  // High-risk transition without explicit binding also hints the missing fields.
  const pause = await call('/api/lifecycle/transition', { payload: { to: 'paused' } })
  assert.equal(pause.status, 200)
  const auth = await call('/api/authorization', {
    payload: {
      action: 'active', expiresAt: Date.now() + 3_600_000,
      grantorSessionRef: 'session:ui', grantorEpoch: 1, scope: { action: 'active' }, targets: [],
    },
  })
  assert.equal(auth.status, 200)
  const noBinding = await call('/api/lifecycle/transition', { payload: { to: 'active', authorizationRef: auth.body.authorizationId } })
  assert.equal(noBinding.status, 400)
  assert.match(noBinding.body.hint, /sessionRef/)
  assert.match(noBinding.body.hint, /生命周期未变更/)

  const missingAuthFields = await call('/api/authorization', { payload: { action: 'active' } })
  assert.equal(missingAuthFields.status, 400)
  assert.match(missingAuthFields.body.hint, /expiresAt/)
})

test('/api/status and /api/timeline expose retryPending from the persisted consolidation_retries rows', async (t) => {
  const { store, call } = await boot(t, { memory: true })

  const initial = await call('/api/status')
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body.retryPending, { count: 0, items: [] })
  const timeline0 = await call('/api/timeline?limit=5')
  assert.equal(timeline0.status, 200)
  assert.deepEqual(timeline0.body.retryPending, { count: 0, items: [] })

  // A failed consolidation round persists a pending retry row (core.consolidate).
  store.recordConsolidationFailure('default', { error: 'model timeout', candidateIds: ['candidate:1', 'candidate:2'] })
  const failed = await call('/api/status')
  assert.equal(failed.body.retryPending.count, 1)
  assert.equal(failed.body.retryPending.items[0].attempts, 1)
  assert.equal(failed.body.retryPending.items[0].lastError, 'model timeout')
  assert.deepEqual(failed.body.retryPending.items[0].candidateIds, ['candidate:1', 'candidate:2'])
  assert.equal(failed.body.retryPending.items[0].status, 'pending')

  store.recordConsolidationFailure('default', { error: 'model timeout again', candidateIds: ['candidate:1'] })
  const retried = await call('/api/status')
  assert.equal(retried.body.retryPending.count, 1, 'one row per subject, attempts accumulate')
  assert.equal(retried.body.retryPending.items[0].attempts, 2)

  const timeline = await call('/api/timeline?limit=5')
  assert.equal(timeline.body.retryPending.count, 1)
  assert.equal(timeline.body.retryPending.items[0].attempts, 2)

  // A successful round resolves it; reads never invent a pending state.
  assert.equal(store.resolveConsolidationRetry('default'), true)
  const resolved = await call('/api/status')
  assert.deepEqual(resolved.body.retryPending, { count: 0, items: [] })
  const timelineResolved = await call('/api/timeline?limit=5')
  assert.deepEqual(timelineResolved.body.retryPending, { count: 0, items: [] })
})

test('client.js uses the shared theme tokens, surfaces hints and the retry-pending count, and stays offline', () => {
  const source = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')
  const marker = 'const LIFE_MESSAGES = '
  const start = source.indexOf(marker)
  const end = source.indexOf(';\n    // Bound by apply', start)
  assert.ok(start >= 0 && end > start, 'client.js must embed LIFE_MESSAGES')
  const zh = vm.runInNewContext('(' + source.slice(start + marker.length, end) + ')', {}).zh
  assert.match(source, /const theme = \{/)
  assert.match(source, /const box = theme\.panel/)
  assert.match(source, /const btn = theme\.btn/)
  assert.match(source, /const row = theme\.row/)
  assert.match(source, /const input = theme\.input/)
  for (const token of ['theme.card', 'theme.cardDanger', 'theme.badge', 'theme.tabActive', 'theme.btnPrimary', 'theme.btnDanger', 'theme.summary', 'theme.statWarn', 'theme.pre']) {
    assert.ok(source.includes(token), `client.js must use ${token}`)
  }
  assert.match(source, /failure\.hint = value && value\.hint/)
  // FR-50 batch 2: the hint / retry copy lives in the embedded life dictionary.
  assert.match(source, /tr\('msg\.nextStep'\) \+ error\.hint/)
  assert.match(source, /tr\('overview\.retryPrefix'\) \+ retryPending/)
  assert.equal(zh['msg.nextStep'], '\n下一步：')
  assert.equal(zh['overview.retryPrefix'], '反思待重试：')
  assert.match(source, /function describeError\(error\)/)
  // Offline-safe: no external stylesheet/font/script and no https resources.
  assert.equal(source.includes('https://'), false)
  assert.equal(source.includes('<link'), false)
  assert.equal(source.includes('@import'), false)
})
