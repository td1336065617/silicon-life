import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import { HwmAnchorStore, buildLedgerChain, createLifePackage } from './backup-hwm.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const NOW = Date.now()
const HOUR = 3_600_000
const SUBJECT = 'default'
const AUTH_ID = 'auth-restore'

function tempDir(t, prefix = 'cli') {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60_000 })
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', signal: res.signal }
}

function writeKey(dir) {
  const keyPath = join(dir, 'backup.key')
  const key = randomBytes(32)
  writeFileSync(keyPath, key)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  return { keyPath, encryptionKey: key, signingKey }
}

/* -------------------------------------------------------------------------- */
/* --help / 参数校验                                                           */
/* -------------------------------------------------------------------------- */

test('--help prints usage and exits 0; bare and unknown commands exit 2', () => {
  const help = runCli(['--help'])
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /usage:/)
  for (const token of [
    'delete <life.db>',
    'restore-package <package.life>',
    'package <life.db>',
    'verify-package <out.life>',
    '--ledger <entries.json>',
    '--hwm <anchor.json>',
    '--authorization <authRef>',
  ]) {
    assert.ok(help.stdout.includes(token), `usage should mention ${token}`)
  }
  const bare = runCli([])
  assert.equal(bare.code, 2)
  assert.match(bare.stdout, /usage:/)
  const unknown = runCli(['no-such-command'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.stdout, /usage:/)
})

test('delete fails closed on missing arguments without touching files', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'life.db')
  writeFileSync(dbPath, 'sentinel')
  const res = runCli(['delete', dbPath])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /CLI_MISSING_ARGS/)
  assert.equal(readFileSync(dbPath, 'utf8'), 'sentinel')
  assert.equal(res.stdout.trim(), '')
})

test('delete rejects unknown options and keeps files intact', (t) => {
  const f = writeDeleteFixture(t)
  const res = runCli(['delete', f.dbPath, f.ledgerPath, f.hwmPath, '--bogus', 'x'])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /unknown option/)
  assert.equal(existsSync(f.dbPath), true)
  assert.equal(existsSync(f.backupPath), true)
})

test('restore-package fails closed when any of ledger/hwm/authorization is missing', (t) => {
  const dir = tempDir(t, 'cli-restore-args')
  const pkg = join(dir, 'pkg.life')
  const target = join(dir, 'restored.db')
  writeFileSync(pkg, 'not-a-real-package')

  const none = runCli(['restore-package', pkg, target])
  assert.equal(none.code, 2)
  assert.match(none.stderr, /CLI_MISSING_ARGS/)
  for (const flag of ['--ledger', '--hwm', '--authorization']) {
    assert.ok(none.stderr.includes(flag), `error should name missing ${flag}`)
  }
  assert.equal(existsSync(target), false)

  const partial = runCli(['restore-package', pkg, target, '--ledger', join(dir, 'entries.json')])
  assert.equal(partial.code, 2)
  assert.ok(partial.stderr.includes('--hwm'))
  assert.ok(partial.stderr.includes('--authorization'))
  assert.equal(existsSync(target), false)

  const extra = runCli(['restore-package', pkg, target, 'one-extra', '--ledger', 'a', '--hwm', 'b', '--authorization', 'c'])
  assert.equal(extra.code, 2)
  assert.match(extra.stderr, /CLI_MISSING_ARGS/)
  assert.equal(existsSync(target), false)
})

test('restore-package fails closed on an unreadable ledger entries file', (t) => {
  const f = buildRestoreFixture(t)
  const missingLedger = join(f.dir, 'no-such-entries.json')
  const res = runCli(['restore-package', f.packagePath, f.targetPath, '--ledger', missingLedger, '--hwm', f.anchorPath, '--authorization', AUTH_ID, '--session', 'session:cli', '--epoch', '1', '--live', f.livePath, '--governance', f.governancePath, '--allow-untrusted-anchor', '--key', f.keyPath, '--subject', SUBJECT])
  assert.equal(res.code, 1)
  assert.match(res.stderr, /LEDGER_UNREADABLE/)
  assert.equal(existsSync(f.targetPath), false)
  writeFileSync(missingLedger, '{not-json')
  const bad = runCli(['restore-package', f.packagePath, f.targetPath, '--ledger', missingLedger, '--hwm', f.anchorPath, '--authorization', AUTH_ID, '--session', 'session:cli', '--epoch', '1', '--live', f.livePath, '--governance', f.governancePath, '--allow-untrusted-anchor', '--key', f.keyPath, '--subject', SUBJECT])
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /LEDGER_UNREADABLE/)
  assert.equal(existsSync(f.targetPath), false)
})

/* -------------------------------------------------------------------------- */
/* delete（delete-inventory 严格入口 + 回执）                                   */
/* -------------------------------------------------------------------------- */

function writeDeleteFixture(t) {
  const dir = tempDir(t, 'cli-delete')
  const dbPath = join(dir, 'life.db')
  const backupPath = join(dir, 'life-backup.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.ensureLifecycle(SUBJECT)
  store.addSource({ id: 'src-1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  store.appendEpisode({ id: 'ep-1', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'delete me orchid', sourceId: 'src-1' })
  store.addCandidate({ id: 'cand-1', subjectId: SUBJECT, kind: 'fact', content: 'delete me candidate', sourceRef: 'ep-1', confidence: 0.9 })
  store.backupTo(backupPath)
  store.close()
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const ledger = new Ledger(ledgerPath, hwmPath)
  ledger.close()
  const governance = new GovernanceLedger(join(dir, 'governance.db'))
  governance.createOwnerAuthorization({
    authorizationId: 'auth-cli-delete',
    subjectId: SUBJECT, action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit',
    expiresAt: Date.now() + HOUR, grantorSessionRef: 'session:cli', grantorEpoch: 1,
    scope: { action: 'deleted' }, targets: [],
  })
  governance.close()
  const logPath = join(dir, 'life.log')
  writeFileSync(logPath, 'log line that must go\n')
  return { dir, dbPath, backupPath, ledgerPath, hwmPath, logPath }
}

test('delete uses the delete-inventory strict entry and prints local/physical/uncontrolled receipt', (t) => {
  const f = writeDeleteFixture(t)
  const res = runCli([
    'delete', f.dbPath, f.ledgerPath, f.hwmPath, f.backupPath, '--log', f.logPath, '--subject', SUBJECT,
    '--authorization-ref', 'auth-cli-delete', '--session', 'session:cli', '--epoch', '1',
  ])
  assert.equal(res.code, 0, res.stderr)
  const receipt = JSON.parse(res.stdout)

  // 回执结构：local / physical / uncontrolled 必在，且不宣称彻底删除。
  assert.equal(receipt.ok, true)
  assert.equal(receipt.status, 'complete')
  assert.ok(receipt.local && Array.isArray(receipt.local.deleted))
  assert.ok(receipt.local.deleted.includes('file:life.db'), `local.deleted=${JSON.stringify(receipt.local.deleted)}`)
  assert.equal(receipt.physical.kind, 'physical_cleanup')
  assert.equal(receipt.physical.state, 'done')
  assert.ok(Array.isArray(receipt.uncontrolled) && receipt.uncontrolled.length > 0)
  const uncontrolledIds = receipt.uncontrolled.map((entry) => entry.id)
  assert.ok(uncontrolledIds.includes('provider-side-copies'))
  assert.ok(uncontrolledIds.includes('dsh-default-telemetry'))
  assert.equal(receipt.claims.fullyErased, false)
  assert.match(receipt.claims.statement, /不可控/)

  // 物理结果：本地文件真的没了。
  assert.equal(existsSync(f.dbPath), false)
  assert.equal(existsSync(f.backupPath), false)
  assert.equal(existsSync(f.logPath), false)

  // 账本：先墓碑，再清理/回执；HWM 与账本行数一致。
  const ledgerDb = new DatabaseSync(f.ledgerPath, { readOnly: true })
  const rows = ledgerDb.prepare('SELECT seq, body FROM ledger ORDER BY seq').all()
  ledgerDb.close()
  assert.ok(rows.length >= 4, `expected tombstone+pending+done+receipt, got ${rows.length}`)
  const events = rows.map((row) => JSON.parse(row.body))
  assert.equal(events[0].kind, 'tombstone')
  assert.equal(events.at(-1).kind, 'delete_receipt')
  assert.equal(Number(readFileSync(f.hwmPath, 'utf8').trim()), rows.length)
})

test('delete fails closed when the tombstone ledger/HWM is inconsistent', (t) => {
  const f = writeDeleteFixture(t)
  writeFileSync(f.hwmPath, '7')
  const res = runCli([
    'delete', f.dbPath, f.ledgerPath, f.hwmPath, f.backupPath,
    '--authorization-ref', 'auth-cli-delete', '--session', 'session:cli', '--epoch', '1',
  ])
  assert.equal(res.code, 1)
  assert.match(res.stderr, /LEDGER_UNREADABLE/)
  assert.match(res.stderr, /HWM_MISMATCH/)
  assert.equal(existsSync(f.dbPath), true)
  assert.equal(existsSync(f.backupPath), true)
  assert.equal(res.stdout.trim(), '')
})

/* -------------------------------------------------------------------------- */
/* package / verify-package 保留                                               */
/* -------------------------------------------------------------------------- */

test('package and verify-package commands are preserved', (t) => {
  const dir = tempDir(t, 'cli-package')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.addSource({ id: 'src-1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  store.appendEpisode({ id: 'ep-1', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'orchid package', sourceId: 'src-1' })
  store.close()
  const { keyPath } = writeKey(dir)
  const pkgPath = join(dir, 'life.db.life')

  const created = runCli(['package', dbPath, pkgPath, '0', keyPath])
  assert.equal(created.code, 0, created.stderr)
  assert.equal(JSON.parse(created.stdout).manifest.subject_id, SUBJECT)
  assert.equal(existsSync(pkgPath), true)
  assert.equal(existsSync(`${pkgPath}.manifest.json`), true)

  const verified = runCli(['verify-package', pkgPath, keyPath])
  assert.equal(verified.code, 0, verified.stderr)
  assert.equal(JSON.parse(verified.stdout).ok, true)
})

/* -------------------------------------------------------------------------- */
/* restore-package（封装 restore-package 模块）                                 */
/* -------------------------------------------------------------------------- */

function baseAuthorizationEvent(overrides = {}) {
  return {
    kind: 'owner_authorization',
    entry_id: AUTH_ID,
    subject_id: SUBJECT,
    action: 'active',
    granted_by: 'owner',
    decision_code: 'owner_request',
    granted_at: NOW - 60_000,
    expires_at: NOW + HOUR,
    grantor_epoch: 1,
    grantor_session_ref: 'session:cli',
    scope: { action: 'active' },
    targets: [],
    ...overrides,
  }
}

/**
 * 临时 fixture：带 hash-chain 治理账本（entries.json）、独立 HWM anchor 文件、
 * 用 key 文件派生密钥加密的 LifePackage。全部在 tmpdir 下，不碰真实数据。
 */
function buildRestoreFixture(t) {
  const dir = tempDir(t, 'cli-restore')
  const { keyPath, encryptionKey, signingKey } = writeKey(dir)
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')

  const store = new LifeStore(dbPath)
  store.addSubject(SUBJECT, 'test')
  store.createGenesis({ subjectId: SUBJECT, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.createIdentityContract({ subjectId: SUBJECT })
  store.ensureLifecycle(SUBJECT)
  store.appendEpisode({ id: 'ep-keep', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'kept memory about orchid', sourceId: 'src-keep', createdAt: NOW - 10_000 })
  store.appendEpisode({ id: 'ep-del', subjectId: SUBJECT, kind: 'message', role: 'user', content: 'secret deleted memory zebra', sourceId: 'src-del', createdAt: NOW - 9000 })
  store.addCandidate({ id: 'cand-keep', subjectId: SUBJECT, kind: 'fact', content: 'kept candidate', sourceRef: 'ep-keep', confidence: 0.9, createdAt: NOW - 8000 })
  store.addCandidate({ id: 'cand-del', subjectId: SUBJECT, kind: 'fact', content: 'deleted candidate', sourceRef: 'ep-del', confidence: 0.9, createdAt: NOW - 7000 })
  store.backupTo(snapshotPath)
  store.close()

  // S2: live instance (lifecycle epoch 1) + live governance ledger holding the
  // C-08 restore authorization. The request entries remain only anchor input.
  const livePath = join(dir, 'live.db')
  const live = new LifeStore(livePath)
  live.addSubject(SUBJECT, 'test')
  live.ensureLifecycle(SUBJECT)
  live.addSubject('someone-else', 'other')
  live.ensureLifecycle('someone-else')
  live.close()
  const governancePath = join(dir, 'governance.db')
  const gov = new GovernanceLedger(governancePath)
  gov.createOwnerAuthorization({
    authorizationId: AUTH_ID,
    subjectId: SUBJECT,
    action: 'active',
    grantedBy: 'owner',
    decisionCode: 'owner_request',
    expiresAt: NOW + HOUR,
    grantorSessionRef: 'session:cli',
    grantorEpoch: 1,
    scope: { action: 'active' },
    targets: [],
  })
  gov.close()

  const events = [
    { kind: 'tombstone', target_ref: 'ep-del', scope: 'episode', recorded_at: NOW - 5000 },
    { kind: 'revocation', capability: 'owner_authorization', target_ref: 'auth-legacy', subject_id: SUBJECT, recorded_at: NOW - 4500 },
    { kind: 'tombstone', target_ref: 'cand-del', scope: 'candidate', recorded_at: NOW - 4000 },
    baseAuthorizationEvent(),
  ]
  const entries = buildLedgerChain(events, { signingKey })
  const last = entries.at(-1)
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify(entries, null, 2))

  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({ seq: entries.length, headHash: last.record_hash, headSignature: last.signature })

  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotPath,
    destination: packagePath,
    encryptionKey,
    signingKey,
    manifest: {
      subject_id: SUBJECT,
      epoch: 1,
      lifecycle: { state: 'active', epoch: 1 },
      created_at: NOW - HOUR,
      reason: 'cli-test-fixture',
    },
    ledgerSeq: entries.length,
    ledgerHeadHash: last.record_hash,
    now: NOW,
  })

  return {
    dir, keyPath, encryptionKey, signingKey, packagePath, entriesPath, anchorPath, targetPath: join(dir, 'restored.db'),
    livePath, governancePath,
  }
}

test('restore-package CLI restores a verified LifePackage, merges tombstones and bumps epoch', (t) => {
  const f = buildRestoreFixture(t)
  const res = runCli([
    'restore-package', f.packagePath, f.targetPath,
    '--ledger', f.entriesPath,
    '--hwm', f.anchorPath,
    '--authorization', AUTH_ID,
    '--session', 'session:cli',
    '--epoch', '1',
    '--live', f.livePath,
    '--governance', f.governancePath,
    '--allow-untrusted-anchor',
    '--key', f.keyPath,
    '--subject', SUBJECT,
  ])
  assert.equal(res.code, 0, res.stderr)
  const result = JSON.parse(res.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.sameId, true)
  assert.equal(result.subjectId, SUBJECT)
  assert.equal(result.epoch.previous, 1)
  assert.equal(result.epoch.restored, 2)
  assert.equal(result.authorization.ref, AUTH_ID)
  assert.equal(result.authorization.source, 'validator')
  assert.ok(existsSync(f.targetPath))

  const restored = new LifeStore(f.targetPath)
  try {
    assert.ok(restored.db.prepare('SELECT id FROM episodes WHERE id = ?').get('ep-keep'))
    assert.equal(restored.db.prepare('SELECT id FROM episodes WHERE id = ?').get('ep-del'), undefined)
    assert.ok(restored.db.prepare('SELECT id FROM encoding_candidates WHERE id = ?').get('cand-keep'))
    assert.equal(restored.db.prepare('SELECT id FROM encoding_candidates WHERE id = ?').get('cand-del'), undefined)
    assert.equal(restored.getLifecycle(SUBJECT).epoch, 2)
  } finally {
    restored.close()
  }
})

test('restore-package fails closed on an unknown/unauthorized authorization ref', (t) => {
  const f = buildRestoreFixture(t)
  const res = runCli([
    'restore-package', f.packagePath, f.targetPath,
    '--ledger', f.entriesPath,
    '--hwm', f.anchorPath,
    '--authorization', 'auth-not-in-ledger',
    '--session', 'session:cli',
    '--epoch', '1',
    '--live', f.livePath,
    '--governance', f.governancePath,
    '--allow-untrusted-anchor',
    '--key', f.keyPath,
    '--subject', SUBJECT,
  ])
  assert.equal(res.code, 1)
  assert.match(res.stderr, /RESTORE_AUTHORIZATION_INVALID/)
  assert.equal(existsSync(f.targetPath), false)
})

test('restore-package fails closed when the independent HWM anchor is missing', (t) => {
  const f = buildRestoreFixture(t)
  const res = runCli([
    'restore-package', f.packagePath, f.targetPath,
    '--ledger', f.entriesPath,
    '--hwm', join(f.dir, 'missing-anchor.json'),
    '--authorization', AUTH_ID,
    '--session', 'session:cli',
    '--epoch', '1',
    '--live', f.livePath,
    '--governance', f.governancePath,
    '--allow-untrusted-anchor',
    '--key', f.keyPath,
    '--subject', SUBJECT,
  ])
  assert.equal(res.code, 1)
  assert.match(res.stderr, /HWM_MISSING/)
  assert.equal(existsSync(f.targetPath), false)
})

test('restore-package fails closed on a subject mismatch', (t) => {
  const f = buildRestoreFixture(t)
  const res = runCli([
    'restore-package', f.packagePath, f.targetPath,
    '--ledger', f.entriesPath,
    '--hwm', f.anchorPath,
    '--authorization', AUTH_ID,
    '--session', 'session:cli',
    '--epoch', '1',
    '--live', f.livePath,
    '--governance', f.governancePath,
    '--allow-untrusted-anchor',
    '--key', f.keyPath,
    '--subject', 'someone-else',
  ])
  assert.equal(res.code, 1)
  assert.match(res.stderr, /MANIFEST_SUBJECT_MISMATCH/)
  assert.equal(existsSync(f.targetPath), false)
})
