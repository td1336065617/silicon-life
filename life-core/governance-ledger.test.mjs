import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import {
  GENESIS_HASH,
  GOVERNANCE_SNAPSHOT_EXCLUSIONS,
  GovernanceLedger,
  excludeGovernanceFromSnapshot,
  governanceBackupExclusions,
  isGovernanceLedgerPath,
  subjectExpressionGrantsAuthorization,
} from './governance-ledger.mjs'

const NOW = 1_800_000_000_000

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'gov-ledger-'))
}

function paths(dir) {
  return { db: join(dir, 'governance-ledger.db'), hwm: join(dir, 'governance-ledger.hwm') }
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true })
}

function expressionRecord(overrides = {}) {
  return {
    subjectId: 's1',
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
    subjectId: 's1',
    action: 'delete',
    grantedBy: 'owner',
    grantedAt: NOW,
    expiresAt: NOW + 60_000,
    grantorSessionRef: 'session:1',
    grantorEpoch: 3,
    decisionCode: 'owner_request',
    decisionNote: 'user requested delete',
    scope: { resource: 'memory', max_count: 10 },
    targets: ['e1', 'e2'],
    idempotencyKey: 'delete-1',
    ...overrides,
  }
}

test('C-07/C-08 写入独立 append-only ledger，不进入 life.db 快照', () => {
  const dir = makeDir()
  const lifeDb = join(dir, 'life.db')
  const backup = join(dir, 'backup.db')
  const { db: govDb, hwm: govHwm } = paths(dir)

  const life = new LifeStore(lifeDb)
  life.addSubject('s1', 'test')
  life.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid' })
  life.backupTo(backup)
  life.close()

  const gov = new GovernanceLedger(govDb, govHwm, { now: () => NOW })
  const expr = gov.createSubjectExpression(expressionRecord())
  const auth = gov.createOwnerAuthorization(authRecord({ expressionRef: expr.id }))
  assert.equal(expr.seq, 1)
  assert.equal(auth.seq, 2)
  assert.equal(gov.seq(), 2)
  gov.close()

  // 独立文件存在；life.db 与快照里的旧表保持为空（治理记录不进入快照）
  assert.equal(existsSync(govDb), true)
  assert.equal(existsSync(govHwm), true)
  for (const file of [lifeDb, backup]) {
    const raw = new DatabaseSync(file, { readOnly: true })
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM owner_authorizations').get().n, 0)
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM subject_expressions').get().n, 0)
    raw.close()
  }

  // 快照/备份路径排除 helper
  assert.equal(isGovernanceLedgerPath(govDb, { dbPath: govDb, hwmPath: govHwm }), true)
  assert.equal(isGovernanceLedgerPath(govHwm, { dbPath: govDb, hwmPath: govHwm }), true)
  assert.equal(isGovernanceLedgerPath(backup, { dbPath: govDb, hwmPath: govHwm }), false)
  assert.deepEqual(excludeGovernanceFromSnapshot([backup, govDb, govHwm], { dbPath: govDb, hwmPath: govHwm }), [backup])
  assert.ok(governanceBackupExclusions({ dbPath: govDb, hwmPath: govHwm }).includes(govDb))
  assert.ok(GOVERNANCE_SNAPSHOT_EXCLUSIONS.includes('C-07/C-08-governance-ledger'))

  // 直接 UPDATE/DELETE 被触发器拒绝：账本只追加
  const raw = new DatabaseSync(govDb)
  assert.throws(() => raw.exec("UPDATE governance_entries SET payload_json = '{}' WHERE seq = 1"), /GOVERNANCE_APPEND_ONLY/)
  assert.throws(() => raw.exec('DELETE FROM governance_entries WHERE seq = 1'), /GOVERNANCE_APPEND_ONLY/)
  raw.close()
  cleanup(dir)
})

test('链/seq/高水位：完整验链，高水位缺失、损坏、超前、落后与篡改均 fail-closed', () => {
  const dir = makeDir()
  const { db, hwm } = paths(dir)
  const gov = new GovernanceLedger(db, hwm, { now: () => NOW })
  const expr = gov.createSubjectExpression(expressionRecord())
  const auth = gov.createOwnerAuthorization(authRecord({ expressionRef: expr.id }))
  assert.equal(auth.seq, 2)

  const e1 = gov.getEntry(1)
  const e2 = gov.getEntry(2)
  assert.equal(e1.prev_hash, GENESIS_HASH)
  assert.equal(e2.prev_hash, e1.record_hash)
  assert.match(e1.record_hash, /^[0-9a-f]{64}$/)
  const head = gov.head()
  assert.equal(head.seq, 2)
  assert.equal(head.hwm.seq, 2)
  assert.equal(head.hwm.head, e2.record_hash)
  assert.equal(gov.verify().ok, true)

  gov.revokeOwnerAuthorization(auth.authorizationId, { revokedAt: NOW + 1000 })
  assert.equal(gov.seq(), 3)
  gov.close()

  const reopened = new GovernanceLedger(db, hwm, { now: () => NOW + 2000 })
  assert.equal(reopened.verify().ok, true)
  assert.equal(reopened.seq(), 3)
  assert.equal(reopened.listEntries({ kind: 'revocation' }).length, 1)
  reopened.close()

  // 高水位缺失/损坏
  const hwmText = readFileSync(hwm, 'utf8')
  unlinkSync(hwm)
  assert.throws(() => new GovernanceLedger(db, hwm), /GOVERNANCE_HWM_MISSING/)
  writeFileSync(hwm, 'not-json')
  assert.throws(() => new GovernanceLedger(db, hwm), /GOVERNANCE_HWM_INVALID/)
  writeFileSync(hwm, hwmText)
  const tamperedHead = JSON.parse(hwmText)
  tamperedHead.head = GENESIS_HASH
  writeFileSync(hwm, JSON.stringify(tamperedHead))
  assert.throws(() => new GovernanceLedger(db, hwm), /GOVERNANCE_HWM_HEAD_MISMATCH/)
  writeFileSync(hwm, hwmText)
  cleanup(dir)

  // 账本被回滚到旧副本（账本 seq 1，高水位 seq 2）→ 高水位超前，fail-closed
  const dir2 = makeDir()
  const p2 = paths(dir2)
  const g2 = new GovernanceLedger(p2.db, p2.hwm, { now: () => NOW })
  g2.createSubjectExpression(expressionRecord())
  g2.close()
  copyFileSync(p2.db, join(dir2, 'snap.db'))
  copyFileSync(p2.hwm, join(dir2, 'snap.hwm'))
  const g2b = new GovernanceLedger(p2.db, p2.hwm, { now: () => NOW + 10 })
  g2b.createOwnerAuthorization(authRecord())
  g2b.close()
  copyFileSync(join(dir2, 'snap.db'), p2.db)
  assert.throws(() => new GovernanceLedger(p2.db, p2.hwm), /GOVERNANCE_HWM_AHEAD/)
  // 若账本与高水位一起被整体回滚（普通文件锚点无法察觉），只能依赖宿主 anti-rollback
  copyFileSync(join(dir2, 'snap.hwm'), p2.hwm)
  const g2c = new GovernanceLedger(p2.db, p2.hwm)
  assert.equal(g2c.seq(), 1)
  g2c.close()
  cleanup(dir2)

  // 账本领先高水位：默认 fail-closed；antiRollback=true 且链验证通过才自动补写
  const dir3 = makeDir()
  const p3 = paths(dir3)
  const g3 = new GovernanceLedger(p3.db, p3.hwm, { now: () => NOW })
  g3.createSubjectExpression(expressionRecord())
  g3.close()
  const oldHwm = readFileSync(p3.hwm, 'utf8')
  const g3b = new GovernanceLedger(p3.db, p3.hwm, { now: () => NOW + 10 })
  g3b.createOwnerAuthorization(authRecord())
  g3b.close()
  writeFileSync(p3.hwm, oldHwm)
  assert.throws(() => new GovernanceLedger(p3.db, p3.hwm), /GOVERNANCE_HWM_BEHIND/)
  const g3c = new GovernanceLedger(p3.db, p3.hwm, { antiRollback: true, now: () => NOW + 20 })
  assert.equal(g3c.seq(), 2)
  assert.equal(g3c.verify().ok, true)
  g3c.close()
  cleanup(dir3)

  // 篡改已落盘记录 → 链校验失败
  const dir4 = makeDir()
  const p4 = paths(dir4)
  const g4 = new GovernanceLedger(p4.db, p4.hwm, { now: () => NOW })
  g4.createSubjectExpression(expressionRecord())
  g4.createOwnerAuthorization(authRecord())
  g4.close()
  const tamper = new DatabaseSync(p4.db)
  tamper.exec('DROP TRIGGER governance_entries_no_update')
  tamper.prepare("UPDATE governance_entries SET payload_json = ? WHERE seq = 1").run(JSON.stringify({ tampered: true }))
  tamper.close()
  assert.throws(() => new GovernanceLedger(p4.db, p4.hwm), /GOVERNANCE_CHAIN_INVALID/)
  cleanup(dir4)
})

test('HMAC 签名与高水位 MAC 防篡改', () => {
  const dir = makeDir()
  const { db, hwm } = paths(dir)
  const gov = new GovernanceLedger(db, hwm, { signingKey: 'test-key', now: () => NOW })
  gov.createSubjectExpression(expressionRecord())
  const row = gov.getEntry(1)
  assert.match(row.signature, /^[0-9a-f]{64}$/)
  gov.close()

  const hwmJson = JSON.parse(readFileSync(hwm, 'utf8'))
  assert.match(hwmJson.mac, /^[0-9a-f]{64}$/)
  // 高水位被改写 → MAC 失败，fail-closed
  hwmJson.head = GENESIS_HASH
  writeFileSync(hwm, JSON.stringify(hwmJson))
  assert.throws(() => new GovernanceLedger(db, hwm, { signingKey: 'test-key' }), /GOVERNANCE_HWM_INVALID/)
  cleanup(dir)
})

test('C-08 授权：owner-only、scope/期限/session/epoch/幂等键校验与撤销后重放拒绝', () => {
  const dir = makeDir()
  const { db, hwm } = paths(dir)
  const gov = new GovernanceLedger(db, hwm, { now: () => NOW })
  gov.createSubjectExpression(expressionRecord({ id: 'expression:1' }))

  assert.throws(() => gov.createOwnerAuthorization(authRecord({ grantedBy: 'model:planner' })), /GOVERNANCE_OWNER_ONLY/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ grantedBy: 'system:wake' })), /GOVERNANCE_OWNER_ONLY/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ decisionCode: 'because' })), /GOVERNANCE_INVALID_DECISION_CODE/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ expiresAt: undefined })), /GOVERNANCE_EXPIRY_REQUIRED/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ expiresAt: NOW - 1, grantedAt: NOW })), /GOVERNANCE_EXPIRY_INVALID/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ scope: {}, targets: [] })), /GOVERNANCE_SCOPE_REQUIRED/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ scope: { all: true }, targets: [] })), /GOVERNANCE_WILDCARD_SCOPE/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ scope: { resource: '*' }, targets: [] })), /GOVERNANCE_WILDCARD_SCOPE/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ scope: { resource: 'memory' }, targets: ['*'] })), /GOVERNANCE_WILDCARD_SCOPE/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ grantorSessionRef: undefined })), /GOVERNANCE_GRANTOR_SESSION_REQUIRED/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ grantorEpoch: undefined })), /GOVERNANCE_GRANTOR_EPOCH_REQUIRED/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ decisionNote: 'x'.repeat(300) })), /GOVERNANCE_TEXT_TOO_LONG/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ rawResponse: 'long original text' })), /GOVERNANCE_RAW_CONTENT_FORBIDDEN/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ expressionRef: 'expression:missing' })), /GOVERNANCE_EXPRESSION_MISSING/)

  const auth = gov.createOwnerAuthorization(authRecord({ expressionRef: 'expression:1', auditRef: 'audit:1' }))
  const id = auth.authorizationId
  assert.match(id, /^auth:/)
  const check = (overrides = {}) => gov.isAuthorizationValid(id, {
    subjectId: 's1', action: 'delete', now: NOW + 1000, sessionRef: 'session:1', epoch: 3,
    scope: { resource: 'memory', max_count: 10 }, targets: ['e1'], idempotencyKey: 'delete-1',
    ...overrides,
  })
  assert.equal(check(), true)
  assert.equal(check({ scope: { resource: 'memory' } }), true)
  assert.equal(check({ subjectId: 's2' }), false)
  assert.equal(check({ action: 'restore' }), false)
  assert.equal(check({ scope: { resource: 'memory', max_count: 11 } }), false)
  assert.equal(check({ scope: { resource: 'other' } }), false)
  assert.equal(check({ scope: { resource: 'memory', undeclared: true } }), false)
  assert.equal(check({ targets: ['e9'] }), false)
  assert.equal(check({ targets: ['e1', 'e2'] }), true)
  assert.equal(check({ sessionRef: 'session:2' }), false)
  assert.equal(check({ epoch: 4 }), false)
  assert.equal(check({ idempotencyKey: 'delete-2' }), false)
  assert.equal(check({ now: NOW + 60_000 }), false)
  assert.equal(check({ now: NOW + 59_999 }), true)
  assert.equal(gov.isAuthorizationValid('auth:missing'), false)
  assert.equal(gov.isAuthorizationValid(id, { subjectId: 's1', action: 'delete', now: NOW + 1000, requireIdempotencyKey: true }), false)
  assert.equal(gov.isAuthorizationValid(id, { subjectId: 's1', action: 'delete', now: NOW + 1000, idempotencyKey: 'delete-1', requireIdempotencyKey: true }), true)
  assert.throws(() => gov.requireAuthorization(id, { now: NOW + 60_000 }), /GOVERNANCE_AUTHORIZATION_INVALID/)
  assert.equal(subjectExpressionGrantsAuthorization(), false)
  assert.equal(gov.isAuthorizationValid('expression:1', { now: NOW }), false)

  // 重复 idempotency_key 与重复 authorization_id 拒绝
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ expressionRef: 'expression:1' })), /GOVERNANCE_IDEMPOTENCY_KEY_DUPLICATE/)
  const custom = gov.createOwnerAuthorization(authRecord({ authorizationId: 'auth:custom', idempotencyKey: 'other' }))
  assert.equal(custom.authorizationId, 'auth:custom')
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ authorizationId: 'auth:custom', idempotencyKey: 'third' })), /GOVERNANCE_DUPLICATE_ENTRY/)

  // recipients 约束
  const recipientAuth = gov.createOwnerAuthorization(authRecord({ idempotencyKey: 'recipient-1', constraints: { recipients: ['user:alice'] } }))
  assert.equal(gov.isAuthorizationValid(recipientAuth.authorizationId, { subjectId: 's1', action: 'delete', now: NOW + 1, recipient: 'user:alice' }), true)
  assert.equal(gov.isAuthorizationValid(recipientAuth.authorizationId, { subjectId: 's1', action: 'delete', now: NOW + 1, recipient: 'user:bob' }), false)

  // 撤销只能追加事件；模型/worker 不能撤销
  const beforeSeq = gov.seq()
  assert.equal(gov.revokeOwnerAuthorization(id, { revokedAt: NOW + 2000 }), true)
  assert.equal(gov.seq(), beforeSeq + 1)
  assert.equal(gov.revokeOwnerAuthorization(id), false)
  assert.equal(gov.revokeOwnerAuthorization('auth:missing'), false)
  assert.equal(check(), false)
  assert.equal(check({ now: NOW + 3000 }), false)
  const row = gov.getOwnerAuthorization(id)
  assert.equal(row.revoked_at, NOW + 2000)
  const revocation = gov.listEntries({ kind: 'revocation', targetRef: id })[0]
  assert.ok(revocation.payload_json.includes('owner_authorization'))
  assert.equal(gov.findAuthorizationsByExpression('expression:1').length, 1)
  assert.equal(gov.getExpressionForAuthorization(id).id, 'expression:1')
  assert.throws(() => gov.revokeOwnerAuthorization(custom.authorizationId, { authority: 'model:planner' }), /GOVERNANCE_REVOKE_AUTHORITY/)

  // 与 LifeStore 同名列的只读投影
  assert.equal(row.authorization_id, id)
  assert.equal(row.subject_id, 's1')
  assert.equal(row.action, 'delete')
  assert.equal(row.granted_by, 'owner')
  assert.equal(row.grantor_session_ref, 'session:1')
  assert.equal(row.grantor_epoch, 3)
  assert.equal(row.decision_code, 'owner_request')
  assert.equal(row.idempotency_key, 'delete-1')
  assert.equal(row.expression_ref, 'expression:1')
  assert.equal(JSON.parse(row.scope_json).resource, 'memory')
  assert.deepEqual(JSON.parse(row.targets_json), ['e1', 'e2'])
  gov.close()
  cleanup(dir)
})

test('C-07 主体表达：枚举/询问引用/非模型代填/活跃状态/过期与撤销', () => {
  const dir = makeDir()
  const { db, hwm } = paths(dir)
  const gov = new GovernanceLedger(db, hwm, {
    now: () => NOW,
    resolveSubjectState: (subjectId) => (subjectId === 's1' ? 'active' : 'paused'),
  })

  const expr = gov.createSubjectExpression(expressionRecord({ id: 'expression:yes' }))
  assert.equal(expr.expression, 'expressed_yes')
  const row = gov.getSubjectExpression('expression:yes')
  assert.equal(row.subject_expression, 'expressed_yes')
  assert.equal(row.prompt_ref, 'prompt:delete-1')
  assert.equal(row.requested_by, 'channel')
  assert.equal(row.requested_at, NOW - 1000)
  assert.equal(row.responded_at, NOW - 500)
  assert.equal(row.channel, 'dsh-chat')
  assert.equal(row.raw_response_ref, 'sha256:abc123')
  assert.equal(row.revoked_at, null)
  assert.equal(gov.isSubjectExpressionValid('expression:yes', { now: NOW }), true)

  // 用户主动退出/跳过：不询问（无 prompt_ref）
  const notRequested = gov.createSubjectExpression(expressionRecord({
    id: 'expression:not-requested', subjectExpression: 'not_requested',
    promptRef: undefined, requestedBy: 'owner', requestedAt: NOW, respondedAt: undefined,
    channel: undefined, rawResponseRef: undefined, scope: {}, targets: [],
  }))
  assert.equal(notRequested.expression, 'not_requested')
  assert.equal(gov.getSubjectExpression(notRequested.id).prompt_ref, null)
  assert.equal(gov.getSubjectExpression(notRequested.id).requested_by, 'owner')
  const skipped = gov.createSubjectExpression(expressionRecord({
    subjectExpression: 'skipped_by_owner', promptRef: undefined, requestedBy: 'owner',
    respondedAt: undefined, rawResponseRef: undefined, id: 'expression:skipped',
  }))
  assert.equal(skipped.expression, 'skipped_by_owner')
  // 没有回应落 unreachable/undecided
  assert.equal(gov.createSubjectExpression(expressionRecord({ subjectExpression: 'unreachable', id: 'expression:unreachable' })).expression, 'unreachable')
  assert.equal(gov.createSubjectExpression(expressionRecord({ subjectExpression: 'undecided', id: 'expression:undecided' })).expression, 'undecided')

  // 违规：把表达当同意、缺 prompt_ref、not_requested 却有 prompt_ref、模型/系统代填、非活跃主体
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ subjectExpression: 'consent' })), /GOVERNANCE_INVALID_EXPRESSION/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ subjectExpression: 'expressed_yes', promptRef: undefined })), /GOVERNANCE_PROMPT_REF_REQUIRED/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ subjectExpression: 'not_requested', promptRef: 'prompt:x', respondedAt: undefined })), /GOVERNANCE_PROMPT_REF_NOT_ALLOWED/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ requestedBy: 'model:planner' })), /GOVERNANCE_SUBJECT_EXPRESSION_AUTHORITY/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ requestedBy: 'system:seed' })), /GOVERNANCE_SUBJECT_EXPRESSION_AUTHORITY/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ subjectId: 's2', id: 'expression:paused' })), /GOVERNANCE_SUBJECT_NOT_ACTIVE/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ subjectState: 'paused', id: 'expression:paused2' })), /GOVERNANCE_SUBJECT_NOT_ACTIVE/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ requestedAt: NOW, respondedAt: NOW - 1 })), /GOVERNANCE_RESPONDED_BEFORE_REQUESTED/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ revokedAt: NOW })), /GOVERNANCE_REVOCATION_MUST_BE_EVENT/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ rawResponse: 'original long text' })), /GOVERNANCE_RAW_CONTENT_FORBIDDEN/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ promptRef: 'please tell me what you think' })), /GOVERNANCE_INVALID_REFERENCE/)
  assert.throws(() => gov.createSubjectExpression(expressionRecord({ reason: 'x'.repeat(200) })), /GOVERNANCE_TEXT_TOO_LONG/)

  // 过期
  const expiring = gov.createSubjectExpression(expressionRecord({ id: 'expression:expiring', expiresAt: NOW + 500 }))
  assert.equal(gov.isSubjectExpressionValid(expiring.id, { now: NOW + 499 }), true)
  assert.equal(gov.isSubjectExpressionValid(expiring.id, { now: NOW + 500 }), false)

  // 撤销追加事件，不修改原记录
  assert.equal(gov.revokeSubjectExpression(expr.id, { authority: 'owner', revokedAt: NOW + 100 }), true)
  assert.equal(gov.revokeSubjectExpression(expr.id), false)
  assert.equal(gov.revokeSubjectExpression('expression:missing'), false)
  assert.equal(gov.getSubjectExpression(expr.id).revoked_at, NOW + 100)
  assert.equal(gov.isSubjectExpressionValid(expr.id, { now: NOW + 101 }), false)
  assert.equal(gov.getEntry(1).entry_id, expr.id)
  assert.equal(subjectExpressionGrantsAuthorization(), false)
  assert.throws(() => gov.revokeSubjectExpression(expiring.id, { authority: 'worker:bg' }), /GOVERNANCE_REVOKE_AUTHORITY/)

  gov.close()
  cleanup(dir)
})

test('HWM 无法更新时停止后续授权写入（fail-closed）', () => {
  const dir = makeDir()
  const { db, hwm } = paths(dir)
  const gov = new GovernanceLedger(db, hwm, { now: () => NOW })
  gov.createSubjectExpression(expressionRecord())
  unlinkSync(hwm)
  mkdirSync(hwm)
  assert.throws(() => gov.createOwnerAuthorization(authRecord()), /GOVERNANCE_HWM_WRITE_FAILED/)
  assert.throws(() => gov.createOwnerAuthorization(authRecord({ idempotencyKey: 'another' })), /GOVERNANCE_HWM_UNWRITABLE/)
  assert.equal(gov.verify().ok, false)
  gov.close()
  rmSync(hwm, { recursive: true, force: true })
  cleanup(dir)
})

test('拒绝把 life.db 当治理账本；兼容视图列名与 LifeStore 表一致', () => {
  const dir = makeDir()
  const lifeDb = join(dir, 'life.db')
  const life = new LifeStore(lifeDb)
  life.addSubject('s1', 'test')
  life.close()

  assert.throws(() => new GovernanceLedger(lifeDb, join(dir, 'x.hwm')), /GOVERNANCE_DB_CONFLICT/)
  const lifeRaw = new DatabaseSync(lifeDb, { readOnly: true })
  const names = lifeRaw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('governance_entries', 'owner_authorizations')").all().map((row) => row.name)
  assert.deepEqual(names, ['owner_authorizations'])
  assert.equal(lifeRaw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'governance_entries'").get().n, 0)
  lifeRaw.close()

  const { db, hwm } = paths(dir)
  const gov = new GovernanceLedger(db, hwm, { now: () => NOW })
  const expr = gov.createSubjectExpression(expressionRecord())
  gov.createOwnerAuthorization(authRecord({ expressionRef: expr.id }))

  const raw = new DatabaseSync(db, { readOnly: true })
  const exprCols = raw.prepare('PRAGMA table_info(subject_expressions)').all().map((column) => column.name)
  assert.deepEqual(exprCols, [
    'id', 'subject_id', 'action', 'scope_json', 'targets_json', 'prompt_ref', 'requested_at',
    'requested_by', 'reason', 'subject_expression', 'raw_response_ref', 'responded_at',
    'channel', 'expires_at', 'revoked_at', 'audit_ref',
  ])
  const authCols = raw.prepare('PRAGMA table_info(owner_authorizations)').all().map((column) => column.name)
  assert.deepEqual(authCols, [
    'authorization_id', 'subject_id', 'action', 'scope_json', 'targets_json', 'granted_by',
    'granted_at', 'grantor_session_ref', 'grantor_epoch', 'expires_at', 'revoked_at',
    'expression_ref', 'decision_code', 'decision_note', 'constraints_json',
    'idempotency_key', 'audit_ref',
  ])
  const objects = raw.prepare("SELECT name, type FROM sqlite_master WHERE name IN ('subject_expressions', 'owner_authorizations')").all()
  assert.equal(objects.length, 2)
  assert.ok(objects.every((row) => row.type === 'view'))
  const exprRow = raw.prepare('SELECT * FROM subject_expressions WHERE id = ?').get(expr.id)
  assert.equal(exprRow.subject_expression, 'expressed_yes')
  assert.equal(exprRow.requested_by, 'channel')
  raw.close()

  gov.close()
  cleanup(dir)
})