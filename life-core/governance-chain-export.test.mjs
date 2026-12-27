import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import {
  HwmAnchorStore,
  createLifePackage,
  signAnchor,
  verifyAnchorObject,
  verifyLedgerChain,
} from './backup-hwm.mjs'
import { restoreLifePackage } from './restore-package.mjs'
import {
  GOVERNANCE_CHAIN_EXPORT_FORMAT,
  GOVERNANCE_CHAIN_EXPORT_VERSION,
  exportGovernanceChain,
  verifyGovernanceChainExport,
  writeGovernanceChainExport,
} from './governance-chain-export.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const NOW = Date.now()
const HOUR = 3_600_000
const SUBJECT = 'default'
const GENESIS = '0'.repeat(64)

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gov-export-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeKeys() {
  const rawKey = randomBytes(32)
  return {
    rawKey,
    encryptionKey: rawKey,
    signingKey: createHmac('sha256', rawKey).update('life-package-sign').digest(),
  }
}

function govPaths(dir) {
  const dbPath = join(dir, 'governance.db')
  return { dbPath, hwmPath: `${dbPath}.hwm` }
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`)
    return true
  })
}

async function expectRejectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`)
    return true
  })
}

function expressionRecord(overrides = {}) {
  return {
    subjectId: SUBJECT,
    action: 'delete',
    subjectExpression: 'expressed_yes',
    promptRef: 'prompt:delete-1',
    requestedBy: 'channel',
    requestedAt: NOW - 1000,
    respondedAt: NOW - 500,
    channel: 'dsh-chat',
    rawResponseRef: 'sha256:abc123',
    scope: { target: 'episodes' },
    targets: ['e1'],
    ...overrides,
  }
}

function authRecord(overrides = {}) {
  return {
    subjectId: SUBJECT,
    action: 'restore',
    grantedBy: 'owner',
    grantedAt: NOW - 1000,
    expiresAt: NOW + HOUR,
    grantorSessionRef: 'session:1',
    grantorEpoch: 1,
    decisionCode: 'owner_request',
    decisionNote: 'restore request',
    scope: { resource: 'memory', max_count: 10 },
    targets: ['snapshot-1'],
    idempotencyKey: 'restore-1',
    auditRef: 'audit:restore-1',
    ...overrides,
  }
}

function createSnapshot(dir) {
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')
  const store = new LifeStore(dbPath)
  try {
    store.addSubject(SUBJECT, 'test')
    store.createGenesis({ subjectId: SUBJECT, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
    store.createIdentityContract({ subjectId: SUBJECT })
    store.ensureLifecycle(SUBJECT)
    store.appendEpisode({
      id: 'ep-keep', subjectId: SUBJECT, kind: 'message', role: 'user',
      content: 'kept memory about orchid', sourceId: 'src-keep', createdAt: NOW - 10_000,
    })
    store.backupTo(snapshotPath)
  } finally {
    store.close()
  }
  return { dbPath, snapshotPath }
}

function createPackage({ dir, snapshotPath, encryptionKey, signingKey, ledgerSeq, ledgerHeadHash }) {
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
      reason: 'gov-export-test',
    },
    ledgerSeq,
    ledgerHeadHash,
    now: NOW,
  })
  return packagePath
}

function openReadOnly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true })
}

function tamper(dbPath, sql, ...args) {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('DROP TRIGGER IF EXISTS governance_entries_no_update')
    raw.exec('DROP TRIGGER IF EXISTS governance_entries_no_delete')
    raw.prepare(sql).run(...args)
  } finally {
    raw.close()
  }
}

/** 标准治理账本：1 条主体表达 + 1 条授权（可注入其他授权/撤销）。 */
function buildRestoreEnv(t, options = {}) {
  const dir = makeDir(t)
  const { rawKey, encryptionKey, signingKey } = makeKeys()
  const { dbPath: govDb, hwmPath: govHwm } = govPaths(dir)
  const { snapshotPath, dbPath: livePath } = createSnapshot(dir)
  const ledger = new GovernanceLedger(govDb, null, { now: () => NOW })
  let expr = null
  const auths = {}
  try {
    if (options.expression !== false) expr = ledger.createSubjectExpression(expressionRecord())
    for (const [id, overrides] of Object.entries(options.authorizations ?? { 'auth-restore': {} })) {
      auths[id] = ledger.createOwnerAuthorization(authRecord({
        authorizationId: id,
        idempotencyKey: `key-${id}`,
        ...overrides,
      }))
    }
    if (options.revokeAuth) {
      ledger.revokeOwnerAuthorization(options.revokeAuth, { revokedAt: NOW })
    } else if (options.revokeExpression !== false && expr) {
      ledger.revokeSubjectExpression(expr.id, { revokedAt: NOW })
    }
  } finally {
    ledger.close()
  }
  const exported = exportGovernanceChain({ dbPath: govDb, hwmPath: govHwm, signingKey, now: NOW })
  const packagePath = createPackage({
    dir, snapshotPath, encryptionKey, signingKey,
    ledgerSeq: exported.anchor.seq,
    ledgerHeadHash: exported.anchor.head_hash,
  })
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, rawKey)
  return {
    dir, govDb, govHwm, rawKey, keyPath, encryptionKey, signingKey,
    packagePath, targetPath: join(dir, 'restored.db'), livePath, exported, expr, auths,
  }
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60_000 })
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', signal: res.signal }
}

/* -------------------------------------------------------------------------- */
/* 格式：entries + anchor 与 backup-hwm 的兼容性                               */
/* -------------------------------------------------------------------------- */

test('导出 entries/anchor 通过 backup-hwm 校验，与源 HWM 的 seq 对应，且源原生哈希被重建', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
  let expr
  let auth
  try {
    expr = ledger.createSubjectExpression(expressionRecord())
    auth = ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }
  const raw = openReadOnly(dbPath)
  const nativeRows = raw.prepare('SELECT seq, record_hash, prev_hash FROM governance_entries ORDER BY seq').all()
  const nativeHwm = JSON.parse(readFileSync(hwmPath, 'utf8'))
  raw.close()

  const filesBefore = readdirSync(dir).sort()
  const exported = exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW })

  assert.equal(exported.ok, true)
  assert.equal(exported.format, GOVERNANCE_CHAIN_EXPORT_FORMAT)
  assert.equal(exported.version, GOVERNANCE_CHAIN_EXPORT_VERSION)
  assert.equal(exported.entries.length, 2)
  assert.equal(exported.entries[0].seq, 1)
  assert.equal(exported.entries[0].prev_hash, GENESIS)
  assert.equal(exported.entries[1].seq, 2)
  assert.equal(exported.entries[1].prev_hash, exported.entries[0].record_hash)
  assert.deepEqual(exported.source, {
    ledgerSeq: 2,
    ledgerHeadHash: nativeHwm.head,
    hwmSeq: nativeHwm.seq,
    hwmHead: nativeHwm.head,
    integrity: 'hash-chain-only',
    signatureVerified: false,
  })
  assert.equal(exported.source.ledgerSeq, nativeHwm.seq)
  assert.equal(exported.source.ledgerHeadHash, nativeHwm.head)
  assert.deepEqual(exported.counts, { total: 2, subject_expression: 1, owner_authorization: 1, revocation: 0 })

  // 导出链头与治理原生链头不同（算法不同，必须重建）；导出链被 backup-hwm 原样接受。
  assert.notEqual(exported.entries[0].record_hash, nativeRows[0].record_hash)
  const chain = verifyLedgerChain(exported.entries, { signingKey })
  assert.equal(chain.seq, 2)
  assert.equal(chain.headHash, exported.entries[1].record_hash)
  assert.equal(chain.headSignature, exported.entries[1].signature)
  verifyAnchorObject(exported.anchor, signingKey)
  assert.equal(exported.anchor.seq, nativeHwm.seq)
  assert.equal(exported.anchor.head_hash, chain.headHash)
  assert.equal(exported.anchor.head_signature, chain.headSignature)
  assert.notEqual(exported.anchor.head_hash, nativeHwm.head)

  // 事件映射：结构字段 + 顶层提升字段 + 原始 payload；C-07 表达仍不构成授权。
  const authEntry = exported.entries.find((entry) => entry.kind === 'owner_authorization')
  assert.equal(authEntry.entry_id, 'auth-restore')
  assert.equal(authEntry.subject_id, SUBJECT)
  assert.equal(authEntry.action, 'restore')
  assert.equal(authEntry.granted_by, 'owner')
  assert.equal(authEntry.grantor_epoch, 1)
  assert.equal(authEntry.decision_code, 'owner_request')
  assert.equal(authEntry.expires_at, NOW + HOUR)
  assert.equal(authEntry.payload.decision_code, 'owner_request')
  const exprEntry = exported.entries.find((entry) => entry.kind === 'subject_expression')
  assert.equal(exprEntry.entry_id, expr.id)
  assert.equal(exprEntry.subject_expression, 'expressed_yes')
  assert.equal(exprEntry.payload.id, expr.id)

  // 只读导出：不产生任何新文件（尤其不创建 life.db*），也不改写治理库/HWM。
  assert.deepEqual(readdirSync(dir).sort(), filesBefore)
})

test('导出结果可供 CLI 读取的 envelope 写出：0600、拒绝覆盖/冲突目标、anchor 可被 HwmAnchorStore 读取', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
  try {
    ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }
  const entriesPath = join(dir, 'entries.json')
  const anchorPath = join(dir, 'anchor.json')
  const wrote = writeGovernanceChainExport({ dbPath, hwmPath, signingKey, now: NOW, entriesPath, anchorPath })
  assert.equal(wrote.ok, true)
  assert.equal(wrote.entries, 1)
  assert.equal(wrote.anchorSeq, 1)
  assert.equal(wrote.sourceIntegrity, 'hash-chain-only')

  for (const file of [entriesPath, anchorPath]) {
    assert.equal(existsSync(file), true)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  const envelope = JSON.parse(readFileSync(entriesPath, 'utf8'))
  const anchor = JSON.parse(readFileSync(anchorPath, 'utf8'))
  assert.equal(envelope.format, GOVERNANCE_CHAIN_EXPORT_FORMAT)
  assert.equal(envelope.version, GOVERNANCE_CHAIN_EXPORT_VERSION)
  assert.equal(envelope.source.ledger_seq, 1)
  assert.equal(envelope.source.hwm_seq, 1)
  assert.equal(envelope.source.ledger_head_hash, envelope.source.hwm_head)
  assert.equal(envelope.source.integrity, 'hash-chain-only')
  // 源 HWM head 是治理原生哈希；导出链头是重建后的 backup-hwm 哈希，二者必然不同。
  assert.notEqual(envelope.source.ledger_head_hash, envelope.entries[0].record_hash)
  assert.equal(anchor.head_hash, envelope.entries[0].record_hash)
  assert.equal(Array.isArray(envelope.entries), true)
  assert.equal(envelope.entries[0].seq, 1)
  assert.deepEqual(envelope.counts, { total: 1, subject_expression: 0, owner_authorization: 1, revocation: 0 })
  const store = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  assert.equal(store.exists(), true)
  const read = store.read()
  assert.equal(read.seq, envelope.entries.length)
  assert.equal(read.head_hash, envelope.entries[0].record_hash)
  assert.equal(read.head_signature, envelope.entries[0].signature)

  // 复核 API 通过。
  assert.deepEqual(verifyGovernanceChainExport({ entries: envelope.entries, anchor, signingKey }), {
    ok: true,
    seq: 1,
    headHash: anchor.head_hash,
    headSignature: anchor.head_signature,
  })

  // 默认拒绝覆盖。
  const before = readFileSync(entriesPath, 'utf8')
  expectCode(() => writeGovernanceChainExport({ dbPath, hwmPath, signingKey, now: NOW, entriesPath, anchorPath }), 'EXPORT_TARGET_EXISTS')
  assert.equal(readFileSync(entriesPath, 'utf8'), before)
  // overwrite: true 允许重写（同一输入，内容稳定）。
  const rewrote = writeGovernanceChainExport({ dbPath, hwmPath, signingKey, now: NOW, entriesPath, anchorPath, overwrite: true })
  assert.equal(rewrote.ok, true)

  // 目标不得覆盖治理库/HWM；失败时不产生文件。
  expectCode(() => writeGovernanceChainExport({
    dbPath, hwmPath, signingKey, now: NOW, entriesPath: dbPath, anchorPath: join(dir, 'a2.json'),
  }), 'EXPORT_TARGET_CONFLICT')
  expectCode(() => writeGovernanceChainExport({
    dbPath, hwmPath, signingKey, now: NOW, entriesPath: join(dir, 'e2.json'), anchorPath: hwmPath,
  }), 'EXPORT_TARGET_CONFLICT')
  assert.equal(existsSync(join(dir, 'a2.json')), false)
  assert.equal(existsSync(join(dir, 'e2.json')), false)
  expectCode(() => writeGovernanceChainExport({
    dbPath, hwmPath, signingKey, now: NOW,
    entriesPath: join(dir, 'same.json'), anchorPath: join(dir, 'same.json'),
  }), 'INVALID_ARGS')
  // 导出前置失败（缺 HWM）时不会留下目标文件。
  rmSync(hwmPath)
  const e3 = join(dir, 'e3.json')
  const a3 = join(dir, 'a3.json')
  expectCode(() => writeGovernanceChainExport({ dbPath, hwmPath, signingKey, now: NOW, entriesPath: e3, anchorPath: a3 }), 'GOVERNANCE_HWM_MISSING')
  assert.equal(existsSync(e3), false)
  assert.equal(existsSync(a3), false)
})

test('verifyGovernanceChainExport 对篡改链、错键与 anchor 不匹配 fail-closed', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
  try {
    ledger.createSubjectExpression(expressionRecord())
    ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }
  const exported = exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW })
  const entries = exported.entries.map((entry) => ({ ...entry }))
  const { anchor } = exported

  // 篡改 record_hash。
  const tamperedHash = entries.map((entry) => ({ ...entry }))
  tamperedHash[0] = { ...tamperedHash[0], record_hash: 'a'.repeat(64) }
  expectCode(() => verifyGovernanceChainExport({ entries: tamperedHash, anchor, signingKey }), 'EXPORT_CHAIN_INVALID')

  // 篡改事件内容（record_hash 不再匹配）。
  const tamperedBody = entries.map((entry) => ({ ...entry }))
  tamperedBody[1] = { ...tamperedBody[1], action: 'evil' }
  expectCode(() => verifyGovernanceChainExport({ entries: tamperedBody, anchor, signingKey }), 'EXPORT_CHAIN_INVALID')

  // 错 signingKey。
  const { signingKey: otherKey } = makeKeys()
  expectCode(() => verifyGovernanceChainExport({ entries, anchor, signingKey: otherKey }), 'EXPORT_CHAIN_INVALID')

  // anchor 签名被篡改：anchor 自身校验失败。
  const forgedAnchor = { ...anchor, signature: 'b'.repeat(64) }
  expectCode(() => verifyGovernanceChainExport({ entries, anchor: forgedAnchor, signingKey }), 'EXPORT_ANCHOR_INVALID')
  // anchor 合法但 head 与链头不一致：anchor 不匹配。
  const otherAnchor = signAnchor({
    seq: entries.length,
    headHash: entries[entries.length - 1].record_hash,
    headSignature: 'b'.repeat(64),
    updatedAt: NOW,
  }, signingKey)
  expectCode(() => verifyGovernanceChainExport({ entries, anchor: otherAnchor, signingKey }), 'EXPORT_ANCHOR_MISMATCH')
  const { anchor: wrongSeqAnchor } = exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW + 1 })
  expectCode(() => verifyGovernanceChainExport({ entries: entries.slice(0, 1), anchor: wrongSeqAnchor, signingKey }), 'EXPORT_ANCHOR_MISMATCH')

  // 空 entries / 非法参数。
  expectCode(() => verifyGovernanceChainExport({ entries: [], anchor, signingKey }), 'EXPORT_INVALID')
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey: 'short' }), 'INVALID_KEY')
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath }), 'INVALID_KEY')
})

/* -------------------------------------------------------------------------- */
/* 与 restore-package / CLI 的端到端兼容性                                      */
/* -------------------------------------------------------------------------- */

test('restoreLifePackage 直接使用导出链完成恢复：授权取自账本、epoch+1、撤销字段在顶层、墓碑为空边界', async (t) => {
  const env = buildRestoreEnv(t)
  const result = await restoreLifePackage({
    packagePath: env.packagePath,
    targetPath: env.targetPath,
    encryptionKey: env.encryptionKey,
    signingKey: env.signingKey,
    entries: env.exported.entries,
    anchor: env.exported.anchor,
    anchorGuarantee: 'file',
    now: NOW,
    expectedSubjectId: SUBJECT,
    authorizationRef: 'auth-restore',
    sessionRef: 'session:1',
    epoch: 1,
    targets: ['snapshot-1'],
    allowUntrustedAnchor: true,
    // Entries-only mechanics test: no live governance validator is supplied.
    allowUnauthenticated: true,
  })

  assert.equal(result.ok, true)
  assert.equal(result.subjectId, SUBJECT)
  assert.equal(result.sameId, true)
  assert.equal(result.authorization.ref, 'auth-restore')
  assert.equal(result.authorization.source, 'ledger')
  assert.equal(result.authorization.action, 'restore')
  assert.equal(result.authorization.decisionCode, 'owner_request')
  assert.equal(result.epoch.restored, 2)
  assert.equal(result.ledger.seq, env.exported.entries.length)
  assert.equal(result.ledger.headHash, env.exported.anchor.head_hash)

  // 撤销记录必须能被 backup-hwm.extractTombstones 在顶层读到（仅 payload 不够）。
  assert.equal(result.governance.revocations.length, 1)
  assert.equal(result.governance.revocations[0].target_ref, env.expr.id)
  assert.equal(result.governance.revocations[0].capability, 'subject_expression')
  assert.ok(result.governance.blockedIds.includes(env.expr.id))
  // 边界：GovernanceLedger 没有 tombstone kind，导出不含墓碑事件。
  assert.equal(result.governance.tombstones.length, 0)

  assert.equal(existsSync(env.targetPath), true)
  const restored = new LifeStore(env.targetPath)
  try {
    assert.ok(restored.db.prepare('SELECT id FROM episodes WHERE id = ?').get('ep-keep'))
    assert.equal(restored.getLifecycle(SUBJECT).epoch, 2)
  } finally {
    restored.close()
  }
})

test('恢复门禁保留 C-08 语义：action/过期/epoch/不存在/已撤销 授权一律拒绝且不产生目标', async (t) => {
  const cases = [
    { name: 'action mismatch', options: { authorizations: { 'auth-test': { action: 'delete' } } }, ref: 'auth-test', code: 'RESTORE_AUTHORIZATION_ACTION_MISMATCH' },
    { name: 'expired', options: { authorizations: { 'auth-test': { grantedAt: NOW - 10_000, expiresAt: NOW - 1000 } } }, ref: 'auth-test', code: 'RESTORE_AUTHORIZATION_EXPIRED' },
    { name: 'epoch mismatch', options: { authorizations: { 'auth-test': { grantorEpoch: 2 } } }, ref: 'auth-test', code: 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH' },
    { name: 'unknown ref', options: { authorizations: {} }, ref: 'auth-missing', code: 'RESTORE_AUTHORIZATION_INVALID' },
    { name: 'revoked auth', options: { authorizations: { 'auth-restore': {} }, revokeAuth: 'auth-restore' }, ref: 'auth-restore', code: 'RESTORE_AUTHORIZATION_REVOKED' },
  ]
  for (const testCase of cases) {
    const env = buildRestoreEnv(t, testCase.options)
    await expectRejectCode(restoreLifePackage({
      packagePath: env.packagePath,
      targetPath: env.targetPath,
      encryptionKey: env.encryptionKey,
      signingKey: env.signingKey,
      entries: env.exported.entries,
      anchor: env.exported.anchor,
      anchorGuarantee: 'file',
      now: NOW,
      expectedSubjectId: SUBJECT,
      authorizationRef: testCase.ref,
      sessionRef: 'session:1',
      epoch: 1,
      targets: ['snapshot-1'],
      allowUntrustedAnchor: true,
      allowUnauthenticated: true,
    }), testCase.code)
    assert.equal(existsSync(env.targetPath), false, `${testCase.name}: target must not be created`)
  }
})

test('CLI restore-package 直接使用导出的 --ledger/--hwm 完成恢复；篡改 entries 时 fail-closed', (t) => {
  // The live governance validator also checks that the granted scope covers the
  // executed action ({ action: 'restore' }).
  const scopeOverride = {
    authorizations: { 'auth-restore': { scope: { resource: 'memory', max_count: 10, action: 'restore' } } },
  }
  const env = buildRestoreEnv(t, scopeOverride)
  const entriesPath = join(env.dir, 'entries.json')
  const anchorPath = join(env.dir, 'anchor.json')
  const wrote = writeGovernanceChainExport({ dbPath: env.govDb, hwmPath: env.govHwm, signingKey: env.signingKey, now: NOW, entriesPath, anchorPath })
  assert.equal(wrote.ok, true)
  assert.equal(wrote.entries, env.exported.entries.length)

  const ok = runCli([
    'restore-package', env.packagePath, env.targetPath,
    '--ledger', entriesPath,
    '--hwm', anchorPath,
    '--authorization', 'auth-restore',
    '--session', 'session:1',
    '--epoch', '1',
    '--live', env.livePath,
    '--governance', env.govDb,
    '--targets', 'snapshot-1',
    '--allow-untrusted-anchor',
    '--key', env.keyPath,
    '--subject', SUBJECT,
  ])
  assert.equal(ok.code, 0, ok.stderr)
  const result = JSON.parse(ok.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.subjectId, SUBJECT)
  assert.equal(result.sameId, true)
  assert.equal(result.authorization.ref, 'auth-restore')
  assert.equal(result.authorization.source, 'validator')
  assert.equal(result.epoch.restored, 2)
  assert.equal(existsSync(env.targetPath), true)

  // 篡改导出文件后 CLI 必须拒绝，且不产生目标。
  const tamperedEnv = buildRestoreEnv(t, scopeOverride)
  const tamperedEntries = join(tamperedEnv.dir, 'entries.json')
  const tamperedAnchor = join(tamperedEnv.dir, 'anchor.json')
  writeGovernanceChainExport({ dbPath: tamperedEnv.govDb, hwmPath: tamperedEnv.govHwm, signingKey: tamperedEnv.signingKey, now: NOW, entriesPath: tamperedEntries, anchorPath: tamperedAnchor })
  const envelope = JSON.parse(readFileSync(tamperedEntries, 'utf8'))
  envelope.entries[0].record_hash = 'c'.repeat(64)
  writeFileSync(tamperedEntries, JSON.stringify(envelope, null, 2))
  const bad = runCli([
    'restore-package', tamperedEnv.packagePath, tamperedEnv.targetPath,
    '--ledger', tamperedEntries,
    '--hwm', tamperedAnchor,
    '--authorization', 'auth-restore',
    '--session', 'session:1',
    '--epoch', '1',
    '--live', tamperedEnv.livePath,
    '--governance', tamperedEnv.govDb,
    '--targets', 'snapshot-1',
    '--allow-untrusted-anchor',
    '--key', tamperedEnv.keyPath,
    '--subject', SUBJECT,
  ])
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /CHAIN_HASH_MISMATCH/)
  assert.equal(existsSync(tamperedEnv.targetPath), false)
})

/* -------------------------------------------------------------------------- */
/* fail-closed：HWM / 源链 / 源签名                                            */
/* -------------------------------------------------------------------------- */

test('缺 HWM、HWM 损坏/格式错误、HWM 与源链 seq/head 不一致都拒绝导出', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
  try {
    ledger.createSubjectExpression(expressionRecord())
    ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }
  const originalHwm = JSON.parse(readFileSync(hwmPath, 'utf8'))

  // 缺 HWM。
  writeFileSync(hwmPath, JSON.stringify(originalHwm))
  const copyHwm = readFileSync(hwmPath, 'utf8')
  rmSync(hwmPath)
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_MISSING')
  assert.equal(existsSync(hwmPath), false, 'export must not create a missing HWM')

  // 损坏 JSON / 版本 / seq / head 格式。
  writeFileSync(hwmPath, '{not-json')
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_INVALID')
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, version: 2 }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_INVALID')
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, seq: -1 }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_INVALID')
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, head: 'zz' }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_INVALID')
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, mac: 42 }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_INVALID')

  // HWM 超前 / 落后 / head 不符。
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, seq: originalHwm.seq + 1 }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_AHEAD')
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, seq: originalHwm.seq - 1 }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_BEHIND')
  writeFileSync(hwmPath, JSON.stringify({ ...originalHwm, head: 'd'.repeat(64) }))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_HWM_HEAD_MISMATCH')

  // 恢复合法 HWM 后可正常导出。
  writeFileSync(hwmPath, copyHwm)
  assert.equal(exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }).ok, true)
})

test('空治理账本拒绝导出（CLI 也拒绝空 entries）', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
  ledger.close()
  assert.equal(existsSync(hwmPath), true)
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_LEDGER_EMPTY')
})

test('源链被篡改（payload/prev_hash/record_hash/seq 断层/非法 payload）一律拒绝', (t) => {
  function fresh() {
    const dir = makeDir(t)
    const { signingKey } = makeKeys()
    const { dbPath, hwmPath } = govPaths(dir)
    const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
    try {
      ledger.createSubjectExpression(expressionRecord())
      ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
    } finally {
      ledger.close()
    }
    return { dbPath, hwmPath, signingKey }
  }

  // 改 payload 内容。
  {
    const f = fresh()
    tamper(f.dbPath, "UPDATE governance_entries SET payload_json = ? WHERE seq = 1", JSON.stringify({ id: 'evil', subject_expression: 'expressed_yes' }))
    expectCode(() => exportGovernanceChain({ ...f, now: NOW }), 'GOVERNANCE_CHAIN_INVALID')
  }
  // 改 record_hash。
  {
    const f = fresh()
    tamper(f.dbPath, "UPDATE governance_entries SET record_hash = ? WHERE seq = 2", 'e'.repeat(64))
    expectCode(() => exportGovernanceChain({ ...f, now: NOW }), 'GOVERNANCE_CHAIN_INVALID')
  }
  // 改 prev_hash。
  {
    const f = fresh()
    tamper(f.dbPath, "UPDATE governance_entries SET prev_hash = ? WHERE seq = 2", 'e'.repeat(64))
    expectCode(() => exportGovernanceChain({ ...f, now: NOW }), 'GOVERNANCE_CHAIN_INVALID')
  }
  // seq 断层（删掉 seq=1）。
  {
    const f = fresh()
    tamper(f.dbPath, 'DELETE FROM governance_entries WHERE seq = 1')
    expectCode(() => exportGovernanceChain({ ...f, now: NOW }), 'GOVERNANCE_CHAIN_INVALID')
  }
  // payload 不是 JSON 对象：无法映射为恢复事件，拒绝。
  {
    const f = fresh()
    tamper(f.dbPath, "UPDATE governance_entries SET payload_json = '[]' WHERE seq = 1")
    expectCode(() => exportGovernanceChain({ ...f, now: NOW }), 'GOVERNANCE_RECORD_INVALID')
  }
  // 未知 kind（绕过 schema CHECK 的伪造库）。
  {
    const f = fresh()
    const raw = new DatabaseSync(f.dbPath)
    try {
      raw.exec('DROP TRIGGER IF EXISTS governance_entries_no_update')
      raw.exec('PRAGMA ignore_check_constraints = ON')
      raw.prepare("UPDATE governance_entries SET kind = 'tombstone' WHERE seq = 1").run()
    } finally {
      raw.close()
    }
    expectCode(() => exportGovernanceChain({ ...f, now: NOW }), 'GOVERNANCE_CHAIN_INVALID')
  }
})

test('源账本带签名/MAC 时必须提供并复核 sourceSigningKey；缺失、错键、改签名都拒绝', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const sourceKey = randomBytes(32)
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW, signingKey: sourceKey })
  try {
    ledger.createSubjectExpression(expressionRecord())
    ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }

  // 正确 key：导出并标记 hmac-verified；与无源 key 导出的链一致（同一事件序列）。
  const signed = exportGovernanceChain({ dbPath, hwmPath, signingKey, sourceSigningKey: sourceKey, now: NOW })
  assert.equal(signed.source.integrity, 'hmac-verified')
  assert.equal(signed.source.signatureVerified, true)
  assert.equal(signed.entries.length, 2)
  verifyLedgerChain(signed.entries, { signingKey })
  verifyAnchorObject(signed.anchor, signingKey)

  // 未提供 sourceSigningKey：源带签名/MAC，拒绝。
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, now: NOW }), 'GOVERNANCE_SOURCE_UNVERIFIED')
  // 错 key：HWM MAC 不匹配。
  const wrongKey = randomBytes(32)
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, sourceSigningKey: wrongKey, now: NOW }), 'GOVERNANCE_HWM_MAC_MISMATCH')

  // 篡改某条记录签名（保留 HWM MAC）：拒绝。
  tamper(dbPath, 'UPDATE governance_entries SET signature = ? WHERE seq = 1', 'f'.repeat(64))
  expectCode(() => exportGovernanceChain({ dbPath, hwmPath, signingKey, sourceSigningKey: sourceKey, now: NOW }), 'GOVERNANCE_SIGNATURE_INVALID')
})

test('对无签名源账本提供 sourceSigningKey 时拒绝（HWM 无 MAC）', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath, hwmPath } = govPaths(dir)
  const ledger = new GovernanceLedger(dbPath, null, { now: () => NOW })
  try {
    ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }
  expectCode(() => exportGovernanceChain({
    dbPath, hwmPath, signingKey, sourceSigningKey: randomBytes(32), now: NOW,
  }), 'GOVERNANCE_HWM_MAC_MISSING')
})

/* -------------------------------------------------------------------------- */
/* 不从 life.db 读治理 + 无副作用                                              */
/* -------------------------------------------------------------------------- */

test('拒绝 life.db / 含 life 表的库 / 缺失库 / 非 SQLite 文件，且不创建 HWM 或修改生活库', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath: lifeDb } = createSnapshot(dir)
  const before = readFileSync(lifeDb)
  const beforeFiles = readdirSync(dir).sort()

  // 直接指向 life.db：路径名即拒绝。
  expectCode(() => exportGovernanceChain({ dbPath: lifeDb, signingKey, now: NOW }), 'GOVERNANCE_DB_CONFLICT')
  // 同内容但换了名字：按 life.db 表结构拒绝。
  const renamed = join(dir, 'not-life.db')
  writeFileSync(renamed, before)
  expectCode(() => exportGovernanceChain({ dbPath: renamed, signingKey, now: NOW }), 'GOVERNANCE_DB_CONFLICT')
  // 缺失库：拒绝且不创建文件。
  const missing = join(dir, 'missing.db')
  expectCode(() => exportGovernanceChain({ dbPath: missing, signingKey, now: NOW }), 'GOVERNANCE_DB_MISSING')
  assert.equal(existsSync(missing), false)
  // 非 SQLite 文件：拒绝。
  const text = join(dir, 'text.db')
  writeFileSync(text, 'not a sqlite database')
  assert.throws(() => exportGovernanceChain({ dbPath: text, signingKey, now: NOW }), (error) => {
    assert.ok(['GOVERNANCE_DB_UNREADABLE', 'GOVERNANCE_DB_CONFLICT'].includes(error?.code), `unexpected code ${error?.code}`)
    return true
  })
  // 仅含其他表的 SQLite：拒绝。
  const other = join(dir, 'other.db')
  const raw = new DatabaseSync(other)
  try { raw.exec('CREATE TABLE t(a)') } finally { raw.close() }
  expectCode(() => exportGovernanceChain({ dbPath: other, signingKey, now: NOW }), 'GOVERNANCE_DB_CONFLICT')

  // life.db 内容不变，也没有生成 life.db.hwm。
  assert.deepEqual(readFileSync(lifeDb), before)
  assert.equal(existsSync(`${lifeDb}.hwm`), false)
  const afterFiles = readdirSync(dir).sort()
  assert.ok(afterFiles.every((name) => beforeFiles.includes(name) || ['not-life.db', 'text.db', 'other.db'].includes(name)))
})

test('导出只读治理账本，忽略同目录 life.db 中的旧授权，且不改写源库/HWM，entries 可复现', (t) => {
  const dir = makeDir(t)
  const { signingKey } = makeKeys()
  const { dbPath: govDb, hwmPath: govHwm } = govPaths(dir)
  const { dbPath: lifeDb } = createSnapshot(dir)
  const ledger = new GovernanceLedger(govDb, null, { now: () => NOW })
  try {
    ledger.createSubjectExpression(expressionRecord())
    ledger.createOwnerAuthorization(authRecord({ authorizationId: 'auth-restore' }))
  } finally {
    ledger.close()
  }
  const govBefore = readFileSync(govDb)
  const hwmBefore = readFileSync(govHwm)
  const lifeBefore = readFileSync(lifeDb)
  const filesBefore = readdirSync(dir).sort()

  const first = exportGovernanceChain({ dbPath: govDb, hwmPath: govHwm, signingKey, now: NOW })
  const second = exportGovernanceChain({ dbPath: govDb, hwmPath: govHwm, signingKey, now: NOW })

  // 确定性：同输入同 key 得到相同 entries/anchor。
  assert.deepEqual(first.entries, second.entries)
  assert.deepEqual(first.anchor, second.anchor)
  assert.equal(first.entries.length, 2)
  assert.equal(first.entries.some((entry) => entry.entry_id === 'auth-legacy'), false)

  // 只读：源库、HWM、life.db 字节不变；无新增文件（没有 life.db.hwm）。
  assert.deepEqual(readFileSync(govDb), govBefore)
  assert.deepEqual(readFileSync(govHwm), hwmBefore)
  assert.deepEqual(readFileSync(lifeDb), lifeBefore)
  assert.equal(existsSync(`${lifeDb}.hwm`), false)
  assert.deepEqual(readdirSync(dir).sort(), filesBefore)
})
