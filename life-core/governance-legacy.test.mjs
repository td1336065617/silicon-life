import test from 'node:test'
import assert from 'node:assert/strict'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import {
  LEGACY_GOVERNANCE_TABLES,
  LEGACY_MANIFEST_KIND,
  LegacyGovernanceError,
  assertStartupGovernanceIntegrity,
  detectLegacyGovernance,
  migrateLegacyGovernance,
  planLegacyGovernanceMigration,
  readLegacyDeprecationManifest,
  startupGovernanceCheck,
  verifyRestoreGovernance,
} from './governance-legacy.mjs'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-govlegacy-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function closeStore(store) {
  try { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
  store.close()
}

function openStore(t, dbPath) {
  const store = new LifeStore(dbPath)
  t.after(() => { try { store.close() } catch {} })
  return store
}

function openLedger(t, dir, name = 'governance.db') {
  const ledger = new GovernanceLedger(join(dir, name))
  t.after(() => { try { ledger.close() } catch {} })
  return ledger
}

const AUTH_COLUMNS = [
  'authorization_id', 'subject_id', 'action', 'scope_json', 'targets_json', 'granted_by', 'granted_at',
  'grantor_session_ref', 'grantor_epoch', 'expires_at', 'revoked_at', 'expression_ref', 'decision_code',
  'decision_note', 'constraints_json', 'idempotency_key', 'audit_ref',
]

function insertLegacyAuth(db, overrides = {}) {
  const row = {
    authorization_id: 'auth-legacy-1',
    subject_id: 's1',
    action: 'delete',
    scope_json: '{}',
    targets_json: '[]',
    granted_by: 'owner',
    granted_at: NOW - 60_000,
    grantor_session_ref: null,
    grantor_epoch: null,
    expires_at: null,
    revoked_at: null,
    expression_ref: null,
    decision_code: 'owner_request',
    decision_note: null,
    constraints_json: '{}',
    idempotency_key: null,
    audit_ref: null,
    ...overrides,
  }
  db.prepare(`INSERT INTO owner_authorizations (${AUTH_COLUMNS.join(', ')})
    VALUES (${AUTH_COLUMNS.map(() => '?').join(', ')})`).run(...AUTH_COLUMNS.map((key) => row[key]))
  return row
}

const EXPR_COLUMNS = [
  'id', 'subject_id', 'action', 'scope_json', 'targets_json', 'prompt_ref', 'requested_at', 'requested_by',
  'reason', 'subject_expression', 'raw_response_ref', 'responded_at', 'channel', 'expires_at', 'revoked_at', 'audit_ref',
]

function insertLegacyExpression(db, overrides = {}) {
  const row = {
    id: 'expr-legacy-1',
    subject_id: 's1',
    action: 'delete',
    scope_json: '{}',
    targets_json: '[]',
    prompt_ref: null,
    requested_at: NOW - 60_000,
    requested_by: 'owner',
    reason: null,
    subject_expression: 'not_requested',
    raw_response_ref: null,
    responded_at: null,
    channel: null,
    expires_at: null,
    revoked_at: null,
    audit_ref: null,
    ...overrides,
  }
  db.prepare(`INSERT INTO subject_expressions (${EXPR_COLUMNS.join(', ')})
    VALUES (${EXPR_COLUMNS.map(() => '?').join(', ')})`).run(...EXPR_COLUMNS.map((key) => row[key]))
  return row
}

function validAuth(overrides = {}) {
  return {
    authorization_id: 'auth-valid-1',
    subject_id: 's1',
    action: 'delete',
    scope_json: JSON.stringify({ resource: 'memory', max_count: 10 }),
    targets_json: JSON.stringify(['e1', 'e2']),
    granted_by: 'owner',
    granted_at: NOW - 1_000,
    grantor_session_ref: 'session:1',
    grantor_epoch: 2,
    expires_at: NOW + HOUR,
    revoked_at: null,
    expression_ref: null,
    decision_code: 'owner_request',
    decision_note: 'owner asked',
    constraints_json: '{}',
    idempotency_key: null,
    audit_ref: null,
    ...overrides,
  }
}

function validExpression(overrides = {}) {
  return {
    id: 'expr-valid-1',
    subject_id: 's1',
    action: 'delete',
    scope_json: JSON.stringify({ target: 'episodes' }),
    targets_json: '[]',
    prompt_ref: 'prompt:delete-1',
    requested_at: NOW - 2_000,
    requested_by: 'channel',
    reason: null,
    subject_expression: 'expressed_yes',
    raw_response_ref: 'sha256:abc123',
    responded_at: NOW - 1_500,
    channel: 'dsh-chat',
    expires_at: null,
    revoked_at: null,
    audit_ref: null,
    ...overrides,
  }
}

function rowsById(receipt) {
  return new Map(receipt.rows.map((row) => [`${row.table}:${row.id}`, row]))
}

function conflictCodes(receipt, id = null) {
  return receipt.conflicts.filter((item) => id === null || item.id === id).map((item) => item.code)
}

function readRows(dbPath, sql) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}

/* -------------------------------------------------------------------------- */
/* 1. 检测：只读、计数、拒绝把账本当 life.db                                    */
/* -------------------------------------------------------------------------- */

test('检测：只读统计旧表行，不修改 life.db；账本库被拒绝', (t) => {
  const dir = tempDir(t, 'detect')
  const dbPath = join(dir, 'life.db')
  const store = openStore(t, dbPath)
  insertLegacyAuth(store.db, { authorization_id: 'auth-active-unbounded' })
  insertLegacyAuth(store.db, { authorization_id: 'auth-expired', granted_at: NOW - 500_000, expires_at: NOW - 1_000 })
  insertLegacyAuth(store.db, { authorization_id: 'auth-revoked', revoked_at: NOW - 100 })
  insertLegacyExpression(store.db, { id: 'expr-active' })
  insertLegacyExpression(store.db, { id: 'expr-revoked', revoked_at: NOW - 100 })
  closeStore(store)

  const sizeBefore = statSync(dbPath).size
  const report = detectLegacyGovernance({ lifeDbPath: dbPath, now: NOW })
  assert.equal(report.ok, true)
  assert.equal(report.present, true)
  assert.equal(report.totalRows, 5)
  assert.equal(report.activeRows, 2)
  assert.deepEqual(report.tables.owner_authorizations, { present: true, total: 3, active: 1, revoked: 1, expired: 1, missingId: 0 })
  assert.deepEqual(report.tables.subject_expressions, { present: true, total: 2, active: 1, revoked: 1, expired: 0, missingId: 0 })
  assert.equal(statSync(dbPath).size, sizeBefore)
  const rows = readRows(dbPath, 'SELECT authorization_id, revoked_at, expires_at FROM owner_authorizations ORDER BY authorization_id')
  assert.equal(rows.length, 3)
  assert.equal(rows.find((row) => row.authorization_id === 'auth-active-unbounded').revoked_at, null)

  const ledger = openLedger(t, dir)
  assert.throws(
    () => detectLegacyGovernance({ lifeDbPath: ledger.dbPath, now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_SOURCE_IS_GOVERNANCE_LEDGER',
  )
  assert.throws(
    () => detectLegacyGovernance({ db: ledger.db, now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_SOURCE_IS_GOVERNANCE_LEDGER',
  )

  const fresh = openStore(t, join(dir, 'fresh', 'life.db'))
  const freshReport = detectLegacyGovernance({ db: fresh.db, now: NOW })
  assert.equal(freshReport.totalRows, 0)
  assert.equal(freshReport.activeRows, 0)
  closeStore(fresh)
})

/* -------------------------------------------------------------------------- */
/* 2. 默认 deprecate：全部 active 旧行作废、回执、清单、幂等、不改 life.db        */
/* -------------------------------------------------------------------------- */

test('默认 deprecate：旧行导出为账本 revocation + 只读废弃清单，幂等且不丢行', (t) => {
  const dir = tempDir(t, 'deprecate')
  const dbPath = join(dir, 'life.db')
  const store = openStore(t, dbPath)
  insertLegacyAuth(store.db, { authorization_id: 'auth-unbounded' })
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-bound' }))
  insertLegacyAuth(store.db, { authorization_id: 'auth-revoked', revoked_at: NOW - 5_000 })
  insertLegacyAuth(store.db, { authorization_id: 'auth-expired', granted_at: NOW - 500_000, expires_at: NOW - 1_000 })
  insertLegacyExpression(store.db, validExpression({ id: 'expr-active' }))
  insertLegacyExpression(store.db, { id: 'expr-revoked', revoked_at: NOW - 5_000 })
  closeStore(store)

  const ledger = openLedger(t, dir)
  const manifestPath = join(dir, 'governance-legacy.deprecation.json')

  const plan = planLegacyGovernanceMigration({ lifeDbPath: dbPath, ledger, now: NOW })
  assert.equal(plan.dryRun, true)
  assert.equal(plan.ok, true)
  assert.equal(plan.ledger.after.seq, 0)
  assert.equal(ledger.seq(), 0, 'plan 不得写账本')
  assert.equal(existsSync(manifestPath), false, 'plan 不得写清单')

  const planned = rowsById(plan)
  assert.equal(planned.get('owner_authorizations:auth-unbounded').disposition, 'deprecated')
  assert.equal(planned.get('owner_authorizations:auth-unbounded').action, 'revoke')
  assert.equal(planned.get('owner_authorizations:auth-bound').disposition, 'deprecated', '默认模式连完全绑定的旧行也不重新授权')
  assert.equal(planned.get('owner_authorizations:auth-bound').migratable, true)
  assert.equal(planned.get('owner_authorizations:auth-revoked').disposition, 'revoked')
  assert.equal(planned.get('owner_authorizations:auth-revoked').action, 'revoke')
  assert.equal(planned.get('owner_authorizations:auth-expired').disposition, 'inactive_expired')
  assert.equal(planned.get('owner_authorizations:auth-expired').action, 'none')
  assert.equal(planned.get('subject_expressions:expr-active').disposition, 'deprecated')
  assert.equal(planned.get('subject_expressions:expr-revoked').disposition, 'revoked')

  const unboundedConflicts = conflictCodes(plan, 'auth-unbounded')
  for (const code of ['LEGACY_AUTH_MISSING_EXPIRY', 'LEGACY_AUTH_MISSING_SESSION', 'LEGACY_AUTH_MISSING_EPOCH', 'LEGACY_AUTH_UNBOUNDED_SCOPE']) {
    assert.ok(unboundedConflicts.includes(code), `缺少冲突码 ${code}: ${unboundedConflicts.join(',')}`)
  }
  assert.equal(plan.lossless.ok, true)
  assert.equal(plan.lossless.legacyRows, 6)
  assert.equal(plan.lossless.accountedRows, 6)

  const receipt = migrateLegacyGovernance({ lifeDbPath: dbPath, ledger, now: NOW, apply: true, manifestPath })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.dryRun, false)
  assert.equal(receipt.ledger.before.seq, 0)
  assert.equal(receipt.ledger.after.seq, 5, '3 个 active 旧授权/表达 + 2 个已 revoked 旧行，各 1 条 revocation')
  assert.equal(receipt.ledger.appendedEntries, 5)
  assert.equal(receipt.totals.deprecated, 3)
  assert.equal(receipt.totals.revoked, 2)
  assert.equal(receipt.totals.expired, 1)
  assert.equal(receipt.totals.migrated, 0)
  assert.equal(receipt.lossless.ok, true)

  // 账本里没有任何 owner_authorization / subject_expression 生效记录，只有 revocation。
  assert.equal(ledger.getOwnerAuthorization('auth-unbounded'), null)
  assert.equal(ledger.getOwnerAuthorization('auth-bound'), null)
  assert.equal(ledger.getSubjectExpression('expr-active'), null)
  assert.equal(ledger.isAuthorizationValid('auth-bound', { now: NOW }), false)
  for (const [table, id] of [
    ['owner_authorizations', 'auth-unbounded'],
    ['owner_authorizations', 'auth-bound'],
    ['owner_authorizations', 'auth-revoked'],
    ['subject_expressions', 'expr-active'],
    ['subject_expressions', 'expr-revoked'],
  ]) {
    const revocations = ledger.listEntries({ kind: 'revocation', targetRef: id, limit: 10 })
    assert.equal(revocations.length, 1, `${table}:${id} 应恰有一条 revocation`)
    assert.equal(revocations[0].subject_id, 's1')
    assert.equal(revocations[0].authority, 'system:legacy-migration')
    const payload = JSON.parse(revocations[0].payload_json)
    assert.equal(payload.capability, table === 'owner_authorizations' ? 'owner_authorization' : 'subject_expression')
    assert.equal(payload.revoked_by, 'system:legacy-migration')
  }
  assert.equal(ledger.listEntries({ kind: 'revocation', targetRef: 'auth-expired', limit: 5 }).length, 0, '过期旧行无需再写')

  // 只读废弃清单：保留原行快照、哈希与 deprecated 标记。
  const manifestRead = readLegacyDeprecationManifest(manifestPath)
  assert.equal(manifestRead.ok, true)
  assert.equal(manifestRead.manifest.kind, LEGACY_MANIFEST_KIND)
  assert.equal(manifestRead.manifest.rows.length, 6)
  assert.equal(manifestRead.manifest.ledger.seq, 5)
  const manifestById = new Map(manifestRead.manifest.rows.map((row) => [`${row.table}:${row.id}`, row]))
  const deprecatedRow = manifestById.get('owner_authorizations:auth-unbounded')
  assert.equal(deprecatedRow.deprecated, true)
  assert.equal(deprecatedRow.migrated, false)
  assert.equal(deprecatedRow.row.authorization_id, 'auth-unbounded')
  assert.match(deprecatedRow.rowHash, /^[0-9a-f]{64}$/)
  assert.equal(manifestById.get('owner_authorizations:auth-revoked').deprecated, true)
  assert.equal(manifestById.get('owner_authorizations:auth-expired').deprecated, false)
  assert.equal(receipt.manifest.written, true)
  assert.equal(receipt.manifest.rows, 6)
  assert.equal(receipt.manifest.hash, manifestRead.hash)

  // life.db 旧行内容保持原样（只读废弃，不删除、不改写）。
  const after = detectLegacyGovernance({ lifeDbPath: dbPath, now: NOW })
  assert.equal(after.totalRows, 6)
  assert.equal(after.activeRows, 3)
  assert.equal(after.tables.owner_authorizations.active, 2)
  assert.equal(after.tables.owner_authorizations.revoked, 1)
  assert.equal(after.tables.owner_authorizations.expired, 1)

  // 幂等：第二次运行不追加任何账本条目，跳过行不覆盖清单里的 deprecated 标记。
  const second = migrateLegacyGovernance({ lifeDbPath: dbPath, ledger, now: NOW + 1, apply: true, manifestPath })
  assert.equal(second.ok, true)
  assert.equal(second.ledger.before.seq, 5)
  assert.equal(second.ledger.after.seq, 5)
  assert.equal(second.ledger.appendedEntries, 0)
  assert.equal(second.totals.deprecated, 0)
  assert.equal(second.totals.revoked, 0)
  assert.equal(second.totals.alreadyRevoked, 5)
  const secondById = rowsById(second)
  assert.equal(secondById.get('owner_authorizations:auth-unbounded').disposition, 'already_revoked')
  assert.equal(secondById.get('owner_authorizations:auth-expired').disposition, 'inactive_expired')
  const manifestSecond = readLegacyDeprecationManifest(manifestPath)
  assert.equal(manifestSecond.ok, true)
  assert.equal(manifestSecond.manifest.rows.length, 6)
  const secondManifestById = new Map(manifestSecond.manifest.rows.map((row) => [`${row.table}:${row.id}`, row]))
  assert.equal(secondManifestById.get('owner_authorizations:auth-unbounded').deprecated, true)

  // 重开账本（复核 HWM 一致）后再次运行仍不追加。
  const rawDb = join(dir, 'governance.db')
  const rawHwm = join(dir, 'governance.db.hwm')
  assert.ok(existsSync(rawDb) && existsSync(rawHwm))
  ledger.close()
  const reopened = new GovernanceLedger(rawDb)
  t.after(() => { try { reopened.close() } catch {} })
  assert.equal(reopened.verify().ok, true)
  const third = migrateLegacyGovernance({ lifeDbPath: dbPath, ledger: reopened, now: NOW + 2, apply: true, manifestPath })
  assert.equal(third.ledger.after.seq, 5)
  assert.equal(third.ledger.appendedEntries, 0)
})

/* -------------------------------------------------------------------------- */
/* 3. migrate-valid：仅严格绑定行导出，其余降级，账本拒绝不伪成功                 */
/* -------------------------------------------------------------------------- */

test('migrate-valid：严格绑定旧行按原 id 导出；不满足/被账本拒绝的行降级为废弃', (t) => {
  const dir = tempDir(t, 'migrate')
  const dbPath = join(dir, 'life.db')
  const store = openStore(t, dbPath)
  insertLegacyExpression(store.db, validExpression({ id: 'expr-valid' }))
  insertLegacyExpression(store.db, validExpression({
    id: 'expr-bad',
    prompt_ref: null,
    responded_at: null,
    channel: null,
    subject_expression: 'expressed_yes',
  }))
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-with-expr', expression_ref: 'expr-valid' }))
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-plain', idempotency_key: 'plain-1' }))
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-bad-expr', expression_ref: 'expr-bad' }))
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-dangling', expression_ref: 'expr-ghost' }))
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-dup-key', idempotency_key: 'dup-key' }))
  insertLegacyAuth(store.db, { authorization_id: 'auth-unbounded' })
  closeStore(store)

  const ledger = openLedger(t, dir)
  // 预先占用 dup-key，制造账本级冲突。
  ledger.createOwnerAuthorization({
    subjectId: 's0',
    action: 'delete',
    grantedBy: 'owner',
    grantedAt: NOW - 2_000,
    expiresAt: NOW + HOUR,
    grantorSessionRef: 'session:0',
    grantorEpoch: 1,
    decisionCode: 'owner_request',
    scope: { action: 'delete' },
    targets: [],
    idempotencyKey: 'dup-key',
  })
  const seqBefore = ledger.seq()
  const manifestPath = join(dir, 'm-legacy.json')

  const plan = planLegacyGovernanceMigration({ lifeDbPath: dbPath, ledger, mode: 'migrate-valid', now: NOW })
  const planned = rowsById(plan)
  assert.equal(planned.get('subject_expressions:expr-valid').disposition, 'migrated')
  assert.equal(planned.get('subject_expressions:expr-bad').disposition, 'deprecated')
  assert.equal(planned.get('owner_authorizations:auth-with-expr').disposition, 'migrated')
  assert.equal(planned.get('owner_authorizations:auth-plain').disposition, 'migrated')
  assert.equal(planned.get('owner_authorizations:auth-bad-expr').disposition, 'deprecated')
  assert.ok(conflictCodes(plan, 'auth-bad-expr').includes('LEGACY_AUTH_EXPRESSION_UNAVAILABLE'))
  assert.equal(planned.get('owner_authorizations:auth-dangling').disposition, 'deprecated')
  assert.ok(conflictCodes(plan, 'auth-dangling').includes('LEGACY_AUTH_DANGLING_EXPRESSION'))
  assert.equal(planned.get('owner_authorizations:auth-dup-key').disposition, 'migrated', '计划阶段尚不知道 idempotency 冲突')
  assert.equal(planned.get('owner_authorizations:auth-unbounded').disposition, 'deprecated')
  assert.equal(ledger.seq(), seqBefore, 'plan 不写账本')

  const receipt = migrateLegacyGovernance({
    lifeDbPath: dbPath,
    ledger,
    mode: 'migrate-valid',
    now: NOW,
    apply: true,
    manifestPath,
  })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.dryRun, false)

  // 严格绑定的行进入账本，保持原 id 与原始绑定时效。
  assert.equal(ledger.subjectExpressionGrantsAuthorization?.() ?? false, false)
  const expr = ledger.getSubjectExpression('expr-valid')
  assert.ok(expr, 'expr-valid 应已进入账本')
  assert.equal(expr.requested_by, 'channel')
  assert.equal(expr.subject_expression, 'expressed_yes')
  assert.equal(ledger.isSubjectExpressionValid('expr-valid', { now: NOW }), true)
  assert.equal(ledger.getSubjectExpression('expr-bad'), null)

  const auth = ledger.getOwnerAuthorization('auth-with-expr')
  assert.ok(auth, 'auth-with-expr 应已进入账本')
  assert.equal(auth.expression_ref, 'expr-valid')
  assert.equal(auth.grantor_session_ref, 'session:1')
  assert.equal(auth.grantor_epoch, 2)
  assert.equal(auth.expires_at, NOW + HOUR)
  assert.equal(auth.decision_note, 'owner asked')
  assert.equal(ledger.isAuthorizationValid('auth-with-expr', {
    now: NOW, subjectId: 's1', action: 'delete', sessionRef: 'session:1', epoch: 2,
  }), true)
  assert.equal(ledger.isAuthorizationValid('auth-with-expr', { now: NOW, sessionRef: 'other', epoch: 2 }), false)
  assert.equal(ledger.isAuthorizationValid('auth-with-expr', { now: NOW, sessionRef: 'session:1', epoch: 3 }), false)
  assert.ok(ledger.getOwnerAuthorization('auth-plain'))
  assert.equal(ledger.getOwnerAuthorization('auth-bad-expr'), null)
  assert.equal(ledger.getOwnerAuthorization('auth-dangling'), null)
  assert.equal(ledger.getOwnerAuthorization('auth-unbounded'), null)

  // 被账本 idempotency 拒绝的行 → 冲突报告 + 降级 revocation，不伪成功。
  assert.equal(ledger.getOwnerAuthorization('auth-dup-key'), null)
  const dup = rowsById(receipt).get('owner_authorizations:auth-dup-key')
  assert.equal(dup.disposition, 'deprecated')
  assert.equal(dup.fallback, true)
  const rejected = receipt.conflicts.filter((item) => item.id === 'auth-dup-key' && item.code === 'LEGACY_MIGRATION_REJECTED')
  assert.equal(rejected.length, 1)
  assert.match(rejected[0].detail, /GOVERNANCE_IDEMPOTENCY_KEY_DUPLICATE/)
  assert.equal(ledger.listEntries({ kind: 'revocation', targetRef: 'auth-dup-key', limit: 5 }).length, 1)

  // 降级行都已有 revocation；迁移成功行没有 revocation。
  for (const id of ['expr-bad', 'auth-bad-expr', 'auth-dangling', 'auth-unbounded', 'auth-dup-key']) {
    assert.equal(ledger.listEntries({ kind: 'revocation', targetRef: id, limit: 5 }).length, 1, id)
  }
  for (const id of ['expr-valid', 'auth-with-expr', 'auth-plain']) {
    assert.equal(ledger.listEntries({ kind: 'revocation', targetRef: id, limit: 5 }).length, 0, id)
  }
  assert.equal(receipt.totals.migrated, 3)
  assert.equal(receipt.totals.deprecated, 5)
  assert.equal(receipt.ledger.appendedEntries, 8)
  assert.equal(receipt.lossless.ok, true)

  // 幂等重跑：全部跳过，不新增条目。
  const seqAfter = ledger.seq()
  const second = migrateLegacyGovernance({
    lifeDbPath: dbPath, ledger, mode: 'migrate-valid', now: NOW + 1, apply: true, manifestPath,
  })
  assert.equal(ledger.seq(), seqAfter)
  assert.equal(second.ledger.appendedEntries, 0)
  assert.equal(second.totals.migrated, 0)
  const secondById = rowsById(second)
  assert.equal(secondById.get('subject_expressions:expr-valid').disposition, 'already_in_ledger')
  assert.equal(secondById.get('owner_authorizations:auth-dup-key').disposition, 'already_revoked')
  const manifest = readLegacyDeprecationManifest(manifestPath)
  assert.equal(manifest.ok, true)
  assert.equal(manifest.manifest.rows.length, 8)
  const manifestById = new Map(manifest.manifest.rows.map((row) => [`${row.table}:${row.id}`, row]))
  assert.equal(manifestById.get('subject_expressions:expr-valid').migrated, true)
  assert.equal(manifestById.get('owner_authorizations:auth-dup-key').deprecated, true)
})

/* -------------------------------------------------------------------------- */
/* 4. 启动检测：禁止 fallback、未迁移拦截、账本不健康拦截                        */
/* -------------------------------------------------------------------------- */

test('启动检测：无账本/未迁移/账本不健康一律阻塞；迁移后放行并报告旧行覆盖', (t) => {
  const dir = tempDir(t, 'startup')
  const dbPath = join(dir, 'life.db')
  const store = openStore(t, dbPath)
  insertLegacyAuth(store.db, { authorization_id: 'auth-live' })
  insertLegacyAuth(store.db, { authorization_id: 'auth-old-revoked', revoked_at: NOW - 100 })

  // (a) 无治理账本：LifeStore 会 fallback 到旧表 → 禁止。
  const noLedger = startupGovernanceCheck({ store, now: NOW })
  assert.equal(noLedger.ok, false)
  assert.equal(noLedger.blocked, true)
  assert.equal(noLedger.fallbackForbidden, true)
  assert.ok(noLedger.codes.includes('GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN'))
  assert.throws(
    () => assertStartupGovernanceIntegrity({ store, now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN',
  )

  // (b) 挂上账本但未迁移：active 旧行没有任何账本覆盖 → 双真相阻塞。
  const ledger = openLedger(t, dir)
  store.attachGovernance(ledger)
  const unmigrated = startupGovernanceCheck({ store, now: NOW })
  assert.equal(unmigrated.ok, false)
  assert.ok(unmigrated.codes.includes('GOVERNANCE_LEGACY_UNMIGRATED'))
  assert.deepEqual(unmigrated.uncovered.map((item) => item.id), ['auth-live'])
  assert.throws(
    () => assertStartupGovernanceIntegrity({ store, now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'GOVERNANCE_LEGACY_UNMIGRATED',
  )

  // (c) 迁移（deprecate）后：账本 revocation 覆盖 → 放行，但提示旧行仍 active（默认仅告警）。
  const manifestPath = join(dir, 'legacy.manifest.json')
  const receipt = migrateLegacyGovernance({ db: store.db, ledger, now: NOW, apply: true, manifestPath })
  assert.equal(receipt.ok, true)
  const migrated = assertStartupGovernanceIntegrity({ store, now: NOW, manifestPath })
  assert.equal(migrated.ok, true)
  assert.ok(migrated.warnings.includes('LEGACY_ROW_COVERED_BY_LEDGER_REVOCATION'))
  assert.deepEqual(migrated.coveredByRevocation.map((item) => item.id), ['auth-live'])
  assert.deepEqual(migrated.coveredByRevocation[0].revocationSeq, 1)
  assert.equal(migrated.manifestMismatches.length, 0)

  // 收紧模式：要求 life.db 旧行 revoked_at 已补齐，否则阻塞。
  const strict = startupGovernanceCheck({ store, now: NOW, requireLegacyRowsRevoked: true })
  assert.equal(strict.ok, false)
  assert.ok(strict.codes.includes('GOVERNANCE_LEGACY_STALE_ACTIVE'))

  // 传入 store.governance 未挂载但外部传 ledger：LifeStore 仍会 fallback → 阻塞。
  const detached = openStore(t, join(dir, 'detached', 'life.db'))
  insertLegacyAuth(detached.db, { authorization_id: 'auth-detached' })
  const fallback = startupGovernanceCheck({ store: detached, ledger, now: NOW })
  assert.equal(fallback.ok, false)
  assert.ok(fallback.codes.includes('GOVERNANCE_LEGACY_FALLBACK_FORBIDDEN'))
  closeStore(detached)

  // (d) 账本不健康：篡改 HWM → 阻塞。
  const dir2 = tempDir(t, 'startup-unhealthy')
  const db2 = join(dir2, 'life.db')
  const store2 = openStore(t, db2)
  insertLegacyAuth(store2.db, { authorization_id: 'auth-live-2' })
  const ledger2 = openLedger(t, dir2)
  store2.attachGovernance(ledger2)
  writeFileSync(join(dir2, 'governance.db.hwm'), JSON.stringify({ version: 1, seq: 99, head: '0'.repeat(64) }))
  assert.equal(ledger2.verify().ok, false)
  const unhealthy = startupGovernanceCheck({ store: store2, now: NOW })
  assert.equal(unhealthy.ok, false)
  assert.ok(unhealthy.codes.includes('GOVERNANCE_LEGACY_LEDGER_UNHEALTHY'))

  // (e) 空旧表 + 已挂账本：放行（LifeStore schema 总会建旧表）。
  const dir3 = tempDir(t, 'startup-empty')
  const store3 = openStore(t, join(dir3, 'life.db'))
  const ledger3 = openLedger(t, dir3)
  store3.attachGovernance(ledger3)
  const empty = assertStartupGovernanceIntegrity({ store: store3, now: NOW })
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.warnings, ['LEGACY_TABLES_EMPTY'])
  closeStore(store3)
})

/* -------------------------------------------------------------------------- */
/* 5. 恢复校验：旧快照恢复后旧授权不复活                                         */
/* -------------------------------------------------------------------------- */

test('恢复校验：旧快照里的旧授权不复活；applyRevocations 补齐且不动快照/原库', (t) => {
  const dir = tempDir(t, 'restore')
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot-old.db')
  const store = openStore(t, dbPath)
  insertLegacyAuth(store.db, { authorization_id: 'auth-old-unbounded' })
  insertLegacyExpression(store.db, { id: 'expr-old' })
  closeStore(store)
  copyFileSync(dbPath, snapshotPath)

  const ledger = openLedger(t, dir)
  const manifestPath = join(dir, 'restore.manifest.json')
  const receipt = migrateLegacyGovernance({ lifeDbPath: dbPath, ledger, now: NOW, apply: true, manifestPath })
  assert.equal(receipt.ok, true)
  assert.ok(receipt.ledger.after.seq >= 2)

  // 模拟“旧快照恢复”：把迁移前的 life.db 拷贝回来。旧行 revoked_at 仍为 null。
  const restoredPath = join(dir, 'restored.db')
  copyFileSync(snapshotPath, restoredPath)
  const restored = openStore(t, restoredPath)
  const revivedRows = readRows(restoredPath, 'SELECT authorization_id, revoked_at FROM owner_authorizations')
  assert.equal(revivedRows.find((row) => row.authorization_id === 'auth-old-unbounded').revoked_at, null)

  // 账本里不存在被恢复成“有效授权”的同 id 记录。
  assert.equal(ledger.getOwnerAuthorization('auth-old-unbounded'), null)
  assert.equal(ledger.isAuthorizationValid('auth-old-unbounded', { now: NOW }), false)

  const before = verifyRestoreGovernance({ store: restored, ledger, now: NOW, manifestPath })
  assert.equal(before.ok, false)
  assert.deepEqual(before.revived.map((item) => item.id).sort(), ['auth-old-unbounded', 'expr-old'])
  assert.equal(before.uncovered.length, 0)
  assert.equal(before.applied, false)
  assert.equal(before.manifestMismatches.length, 0)
  assert.ok(before.revived.every((item) => item.reason === 'LEDGER_REVOCATION_NOT_APPLIED'))
  // 未 apply 时恢复库旧行仍是 active（校验只读）。
  assert.equal(readRows(restoredPath, 'SELECT revoked_at FROM owner_authorizations').find((row) => row.revoked_at === null)?.revoked_at, null)

  const repaired = verifyRestoreGovernance({ store: restored, ledger, now: NOW, applyRevocations: true, manifestPath })
  assert.equal(repaired.ok, true)
  assert.equal(repaired.applied, true)
  assert.deepEqual(repaired.repaired.map((item) => item.id).sort(), ['auth-old-unbounded', 'expr-old'])
  assert.deepEqual(repaired.revived, [])
  assert.deepEqual(repaired.repaired[0].revokedAt !== null, true)
  const restoredAuth = readRows(restoredPath, 'SELECT authorization_id, revoked_at FROM owner_authorizations')[0]
  assert.equal(restoredAuth.authorization_id, 'auth-old-unbounded')
  assert.notEqual(restoredAuth.revoked_at, null, '恢复库旧行 revoked_at 应被补齐')
  const restoredExpr = readRows(restoredPath, 'SELECT id, revoked_at FROM subject_expressions')[0]
  assert.notEqual(restoredExpr.revoked_at, null)

  // 再校验一次：不再复活。
  const again = verifyRestoreGovernance({ store: restored, ledger, now: NOW + 1 })
  assert.equal(again.ok, true)
  assert.equal(again.revived.length, 0)

  // 原快照与原 life.db 均未被 applyRevocations 改动。
  for (const path of [snapshotPath, dbPath]) {
    const rows = readRows(path, 'SELECT authorization_id, revoked_at FROM owner_authorizations')
    assert.equal(rows.find((row) => row.authorization_id === 'auth-old-unbounded').revoked_at, null, `${path} 不应被改写`)
  }

  // 无账本覆盖的旧行：uncovered，不会被静默放行，也不能被“修复”成通过。
  const restored2Path = join(dir, 'restored2.db')
  copyFileSync(snapshotPath, restored2Path)
  const restored2 = openStore(t, restored2Path)
  const emptyLedgerDir = tempDir(t, 'restore-empty-ledger')
  const emptyLedger = openLedger(t, emptyLedgerDir)
  const uncovered = verifyRestoreGovernance({ store: restored2, ledger: emptyLedger, now: NOW, applyRevocations: true })
  assert.equal(uncovered.ok, false)
  assert.deepEqual(uncovered.uncovered.map((item) => item.id).sort(), ['auth-old-unbounded', 'expr-old'])
  assert.equal(uncovered.repaired.length, 0)
  assert.equal(readRows(restored2Path, 'SELECT revoked_at FROM owner_authorizations')[0].revoked_at, null)
  closeStore(restored)
  closeStore(restored2)
})

test('恢复校验：migrate-valid 同 id 生效记录为权威（shadowed），清单与账本不一致给出告警', (t) => {
  const dir = tempDir(t, 'restore-shadow')
  const dbPath = join(dir, 'life.db')
  const snapshotPath = join(dir, 'snapshot.db')
  const store = openStore(t, dbPath)
  insertLegacyAuth(store.db, validAuth({ authorization_id: 'auth-migrated' }))
  closeStore(store)
  copyFileSync(dbPath, snapshotPath)

  const ledger = openLedger(t, dir)
  const receipt = migrateLegacyGovernance({ lifeDbPath: dbPath, ledger, mode: 'migrate-valid', now: NOW, apply: true })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.totals.migrated, 1)
  assert.ok(ledger.getOwnerAuthorization('auth-migrated'))

  const restoredPath = join(dir, 'restored.db')
  copyFileSync(snapshotPath, restoredPath)
  const restored = openStore(t, restoredPath)
  const report = verifyRestoreGovernance({ store: restored, ledger, now: NOW })
  assert.equal(report.ok, true, '账本里同 id 记录仍生效，账本为权威')
  assert.deepEqual(report.shadowed.map((item) => item.id), ['auth-migrated'])
  assert.deepEqual(report.revived, [])

  // 伪造清单：声称某 id 已废弃，但账本无 revocation → 告警，不当作通过依据。
  const fakeManifestPath = join(dir, 'fake.manifest.json')
  writeFileSync(fakeManifestPath, JSON.stringify({
    version: 1,
    kind: LEGACY_MANIFEST_KIND,
    rows: [{ table: 'owner_authorizations', id: 'ghost-deprecated', rowHash: 'f'.repeat(64), deprecated: true }],
  }))
  const withFake = verifyRestoreGovernance({ store: restored, ledger, now: NOW, manifestPath: fakeManifestPath })
  assert.ok(withFake.warnings.includes('LEGACY_MANIFEST_LEDGER_MISMATCH'))
  assert.equal(withFake.manifestMismatches[0].id, 'ghost-deprecated')
  assert.equal(withFake.ok, true, '无 uncovered/revived 时清单告警不改变恢复判定')
  closeStore(restored)
})

/* -------------------------------------------------------------------------- */
/* 6. 清单读取、默认路径与覆盖保护                                              */
/* -------------------------------------------------------------------------- */

test('废弃清单：读取校验、默认路径、损坏时不静默覆盖', (t) => {
  const dir = tempDir(t, 'manifest')
  const dbPath = join(dir, 'life.db')
  const store = openStore(t, dbPath)
  insertLegacyAuth(store.db, { authorization_id: 'auth-1' })
  closeStore(store)

  assert.equal(readLegacyDeprecationManifest(join(dir, 'nope.json')).code, 'LEGACY_MANIFEST_MISSING')
  const badPath = join(dir, 'bad.json')
  writeFileSync(badPath, '{not json')
  assert.equal(readLegacyDeprecationManifest(badPath).code, 'LEGACY_MANIFEST_INVALID')
  const wrongKindPath = join(dir, 'wrong.json')
  writeFileSync(wrongKindPath, JSON.stringify({ version: 1, kind: 'other', rows: [] }))
  assert.equal(readLegacyDeprecationManifest(wrongKindPath).code, 'LEGACY_MANIFEST_INVALID')
  const badRowPath = join(dir, 'badrow.json')
  writeFileSync(badRowPath, JSON.stringify({
    version: 1, kind: LEGACY_MANIFEST_KIND, rows: [{ table: 'episodes', id: 'x', rowHash: 'abc' }],
  }))
  assert.equal(readLegacyDeprecationManifest(badRowPath).code, 'LEGACY_MANIFEST_INVALID')

  const ledger = openLedger(t, dir)
  // 默认清单路径在账本同目录；损坏清单存在时默认拒绝覆盖。
  writeFileSync(join(dir, 'governance-legacy.deprecation.json'), '{broken')
  assert.throws(
    () => migrateLegacyGovernance({ lifeDbPath: dbPath, ledger, now: NOW, apply: true }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_MANIFEST_INVALID',
  )
  assert.equal(ledger.seq(), 0, '清单校验失败必须发生在账本写入前')

  const overwritten = migrateLegacyGovernance({
    lifeDbPath: dbPath, ledger, now: NOW, apply: true, overwriteManifest: true,
  })
  assert.equal(overwritten.ok, true)
  assert.equal(overwritten.manifest.path, join(dir, 'governance-legacy.deprecation.json'))
  assert.equal(overwritten.manifest.written, true)
  const read = readLegacyDeprecationManifest(overwritten.manifest.path)
  assert.equal(read.ok, true)
  assert.equal(read.manifest.rows.length, 1)
  assert.equal(read.manifest.rows[0].deprecated, true)
})

/* -------------------------------------------------------------------------- */
/* 7. 临时裸库 + 参数校验                                                       */
/* -------------------------------------------------------------------------- */

test('仅含旧表的临时库可检测/迁移；缺账本或非法参数 fail-closed', (t) => {
  const dir = tempDir(t, 'raw')
  const rawPath = join(dir, 'raw-life.db')
  const raw = new DatabaseSync(rawPath)
  raw.exec(`
    CREATE TABLE owner_authorizations (
      authorization_id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, action TEXT NOT NULL,
      scope_json TEXT NOT NULL DEFAULT '{}', targets_json TEXT NOT NULL DEFAULT '[]',
      granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL, grantor_session_ref TEXT,
      grantor_epoch INTEGER, expires_at INTEGER, revoked_at INTEGER, expression_ref TEXT,
      decision_code TEXT NOT NULL, decision_note TEXT, constraints_json TEXT NOT NULL DEFAULT '{}',
      idempotency_key TEXT, audit_ref TEXT
    );
    CREATE TABLE subject_expressions (
      id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, action TEXT NOT NULL,
      scope_json TEXT NOT NULL DEFAULT '{}', targets_json TEXT NOT NULL DEFAULT '[]',
      prompt_ref TEXT, requested_at INTEGER NOT NULL, requested_by TEXT, reason TEXT,
      subject_expression TEXT NOT NULL, raw_response_ref TEXT, responded_at INTEGER,
      channel TEXT, expires_at INTEGER, revoked_at INTEGER, audit_ref TEXT
    );
  `)
  insertLegacyAuth(raw, { authorization_id: 'raw-auth' })
  raw.close()

  const detected = detectLegacyGovernance({ lifeDbPath: rawPath, now: NOW })
  assert.equal(detected.totalRows, 1)
  assert.equal(detected.activeRows, 1)

  assert.throws(
    () => planLegacyGovernanceMigration({ lifeDbPath: rawPath, now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_LEDGER_REQUIRED',
  )
  assert.throws(
    () => migrateLegacyGovernance({ lifeDbPath: rawPath, ledger: null, now: NOW, apply: true }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_LEDGER_REQUIRED',
  )
  const ledger = openLedger(t, dir)
  assert.throws(
    () => migrateLegacyGovernance({ lifeDbPath: rawPath, ledger, mode: 'everything', now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_INVALID_MODE',
  )
  assert.throws(
    () => migrateLegacyGovernance({ lifeDbPath: rawPath, ledger, now: 'not-a-number' }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_INVALID_NOW',
  )
  assert.throws(
    () => detectLegacyGovernance({ lifeDbPath: join(dir, 'missing.db'), now: NOW }),
    (error) => error instanceof LegacyGovernanceError && error.code === 'LEGACY_SOURCE_MISSING',
  )
  const receipt = migrateLegacyGovernance({
    lifeDbPath: rawPath, ledger, now: NOW, apply: true, manifestPath: join(dir, 'raw.manifest.json'),
  })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.lossless.ok, true)
  assert.equal(ledger.listEntries({ kind: 'revocation', targetRef: 'raw-auth', limit: 3 }).length, 1)
  assert.equal(LEGACY_GOVERNANCE_TABLES.length, 2)
})
