import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { detectLegacyGovernance, readLegacyDeprecationManifest } from './governance-legacy.mjs'
import { LEGACY_APPLY_SCHEMA, runLegacyGovernanceApply } from './governance-legacy-apply.mjs'

const APPLY_MODULE = fileURLToPath(new URL('./governance-legacy-apply.mjs', import.meta.url))
const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const AUTH_ID = 'auth-legacy-1'

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

const AUTH_COLUMNS = [
  'authorization_id', 'subject_id', 'action', 'scope_json', 'targets_json', 'granted_by', 'granted_at',
  'grantor_session_ref', 'grantor_epoch', 'expires_at', 'revoked_at', 'expression_ref', 'decision_code',
  'decision_note', 'constraints_json', 'idempotency_key', 'audit_ref',
]

function insertLegacyAuth(db, overrides = {}) {
  const row = {
    authorization_id: AUTH_ID,
    subject_id: 's1',
    action: 'active',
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

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-govapply-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createFixture(t, { legacy = true, keepStoreOpen = false, auth = {} } = {}) {
  const dir = tempDir(t)
  const lifeDbPath = join(dir, 'life.db')
  const governanceDbPath = join(dir, 'governance.db')
  const hwmPath = `${governanceDbPath}.hwm`
  const manifestPath = join(dir, 'governance-legacy.deprecation.json')
  const backupDir = join(dir, 'backups')

  const store = new LifeStore(lifeDbPath)
  if (legacy) insertLegacyAuth(store.db, auth)
  if (!keepStoreOpen) {
    try { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
    store.close()
  } else {
    t.after(() => { try { store.close() } catch {} })
  }

  const ledger = new GovernanceLedger(governanceDbPath)
  ledger.close()

  return {
    dir,
    lifeDbPath,
    governanceDbPath,
    hwmPath,
    manifestPath,
    backupDir,
    store: keepStoreOpen ? store : null,
    options(extra = {}) {
      return { lifeDbPath, governanceDbPath, manifestPath, backupDir, now: NOW, ...extra }
    },
  }
}

function readLedgerEntries(governanceDbPath) {
  const db = new DatabaseSync(governanceDbPath, { readOnly: true })
  try {
    return db.prepare('SELECT seq, entry_id, kind, target_ref, authority, reason, payload_json, record_hash FROM governance_entries ORDER BY seq').all()
  } finally {
    db.close()
  }
}

function ledgerCount(governanceDbPath) {
  return readLedgerEntries(governanceDbPath).length
}

function legacyDetection(lifeDbPath) {
  const detection = detectLegacyGovernance({ lifeDbPath, now: NOW, includeRows: true })
  return {
    totalRows: detection.totalRows,
    activeRows: detection.activeRows,
    tables: detection.tables,
    rows: detection.rows,
  }
}

test('dry-run 默认只读：不追加账本、不写清单、不改旧行', (t) => {
  const fixture = createFixture(t)
  const ledgerBefore = sha256File(fixture.governanceDbPath)
  const hwmBefore = sha256File(fixture.hwmPath)
  const lifeBefore = sha256File(fixture.lifeDbPath)

  const result = runLegacyGovernanceApply(fixture.options())
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.apply, false)
  assert.equal(result.plan.rows.length, 1)
  assert.equal(result.plan.rows[0].table, 'owner_authorizations')
  assert.equal(result.plan.rows[0].id, AUTH_ID)
  assert.equal(result.plan.rows[0].disposition, 'deprecated')
  assert.equal(result.plan.rows[0].action, 'revoke')
  assert.equal(result.plan.rows[0].applied, false)
  assert.equal(result.plan.totals.deprecated, 1)
  assert.equal(result.plan.ledger.before.seq, 0)
  assert.equal(result.plan.ledger.after.seq, 0)
  assert.equal(result.ledger.before.seq, 0)
  assert.equal(result.ledger.before.entries, 0)
  assert.deepEqual(result.ledger.revocations, [])
  assert.equal(result.checks.ledgerUnchanged, true)
  assert.equal(result.checks.lifeDbUntouched, true)
  assert.equal(result.checks.manifestUnchanged, true)
  assert.equal(result.checks.ledgerVerified, true)
  assert.equal(result.backup, null)
  assert.equal(result.migration, null)
  assert.equal(existsSync(fixture.manifestPath), false)
  assert.equal(existsSync(fixture.backupDir), false)
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(sha256File(fixture.governanceDbPath), ledgerBefore)
  assert.equal(sha256File(fixture.hwmPath), hwmBefore)
  assert.equal(sha256File(fixture.lifeDbPath), lifeBefore)
  const after = legacyDetection(fixture.lifeDbPath)
  assert.equal(after.totalRows, 1)
  assert.equal(after.activeRows, 1)
})

test('apply：备份校验 + 追加 revocation + 写 sidecar 清单；life.db 旧行不变', (t) => {
  const fixture = createFixture(t)
  const before = legacyDetection(fixture.lifeDbPath)
  const lifeShaBefore = sha256File(fixture.lifeDbPath)
  const originalRow = before.rows.owner_authorizations[0]

  const result = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.equal(result.apply, true)
  assert.equal(result.dryRun, false)

  // 迁移回执：1 条旧 auth 被 deprecate，账本 seq 0 → 1。
  assert.equal(result.migration.mode, 'deprecate')
  assert.equal(result.migration.totals.deprecated, 1)
  assert.equal(result.migration.totals.migrated, 0)
  assert.equal(result.migration.totals.failed, 0)
  assert.equal(result.migration.lossless.ok, true)
  assert.equal(result.migration.ledger.before.seq, 0)
  assert.equal(result.migration.ledger.after.seq, 1)
  assert.equal(result.migration.ledger.appendedEntries, 1)
  assert.equal(result.ledger.before.seq, 0)
  assert.equal(result.ledger.after.seq, 1)
  assert.equal(result.ledger.after.entries, 1)

  // 账本里只有一条 revocation，target_ref=旧行 id，authority=system:legacy-migration。
  const entries = readLedgerEntries(fixture.governanceDbPath)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].kind, 'revocation')
  assert.equal(entries[0].target_ref, AUTH_ID)
  assert.equal(entries[0].authority, 'system:legacy-migration')
  const payload = JSON.parse(entries[0].payload_json)
  assert.equal(payload.capability, 'owner_authorization')
  assert.equal(payload.target_ref, AUTH_ID)
  assert.equal(payload.revoked_by, 'system:legacy-migration')
  assert.equal(result.ledger.revocations.length, 1)
  assert.equal(result.ledger.revocations[0].id, AUTH_ID)
  assert.equal(result.ledger.revocations[0].revocations[0].seq, 1)
  assert.equal(result.ledger.revocations[0].revocations[0].authority, 'system:legacy-migration')
  assert.equal(result.ledger.revocations[0].revocations[0].capability, 'owner_authorization')

  // sidecar 清单：可读、哈希一致、原行快照保留、marked deprecated。
  const manifest = readLegacyDeprecationManifest(fixture.manifestPath)
  assert.equal(manifest.ok, true)
  assert.equal(result.migration.manifest.written, true)
  assert.equal(manifest.hash, result.migration.manifest.hash)
  assert.equal(manifest.hash, result.after.manifest.sha256)
  assert.equal(manifest.hash, sha256File(fixture.manifestPath))
  assert.equal(manifest.manifest.rows.length, 1)
  assert.equal(manifest.manifest.rows[0].table, 'owner_authorizations')
  assert.equal(manifest.manifest.rows[0].id, AUTH_ID)
  assert.equal(manifest.manifest.rows[0].deprecated, true)
  assert.equal(manifest.manifest.rows[0].migrated, false)
  assert.deepEqual(manifest.manifest.rows[0].row, originalRow)
  assert.equal(manifest.manifest.ledger.seq, 1)
  assert.equal(manifest.manifest.totals.rows, 1)
  assert.equal(manifest.manifest.totals.deprecated, 1)

  // 备份：life.db/governance.db/hwm 三件 + manifest，哈希校验通过。
  assert.equal(result.backup.verified, true)
  assert.equal(existsSync(result.backup.dir), true)
  const backupFiles = result.backup.files
  assert.equal(backupFiles.length, 3)
  for (const file of backupFiles) {
    assert.equal(existsSync(file.path), true)
    assert.equal(sha256File(file.path), file.sha256)
    assert.equal(file.sha256, file.sha256.toLowerCase())
  }
  const backupManifestPath = join(result.backup.dir, 'backup-manifest.json')
  assert.equal(existsSync(backupManifestPath), true)
  const backupManifest = JSON.parse(readFileSync(backupManifestPath, 'utf8'))
  assert.equal(backupManifest.kind, 'life-core/governance-legacy-backup-manifest')
  assert.equal(backupManifest.ledger.seq, 0)
  assert.equal(backupManifest.verified.lifeIntegrity, 'ok')
  assert.equal(backupManifest.sourceState.lifeDb.present, true)
  assert.equal(backupManifest.consistency.walIncluded, true)
  assert.equal(sha256File(backupManifestPath), result.backup.manifest.sha256)
  const backupLife = legacyDetection(join(result.backup.dir, 'life.db'))
  assert.equal(backupLife.totalRows, 1)
  assert.equal(backupLife.activeRows, 1)
  assert.deepEqual(backupLife.rows.owner_authorizations[0], originalRow)
  const backupLedgerDb = new DatabaseSync(join(result.backup.dir, 'governance.db'), { readOnly: true })
  try {
    assert.equal(backupLedgerDb.prepare('SELECT COUNT(*) AS n FROM governance_entries').get().n, 0)
  } finally {
    backupLedgerDb.close()
  }

  // life.db 旧行仍在且完全未改（仍 active，由账本 revocation 覆盖为不可用）。
  const after = legacyDetection(fixture.lifeDbPath)
  assert.equal(after.totalRows, 1)
  assert.equal(after.activeRows, 1)
  assert.deepEqual(after.rows.owner_authorizations[0], originalRow)
  assert.equal(sha256File(fixture.lifeDbPath), lifeShaBefore)

  // 启动检查：不再有未迁移旧行，旧行由账本 revocation 覆盖。
  assert.equal(result.after.startup.ok, true)
  assert.deepEqual(result.after.startup.codes, [])
  assert.equal(result.after.startup.coveredByRevocation.length, 1)
  assert.equal(result.after.startup.coveredByRevocation[0].id, AUTH_ID)
  assert.equal(result.after.startup.coveredByRevocation[0].revocationSeq, 1)
  assert.equal(result.after.startup.uncovered.length, 0)

  // 回执文件与 .sha256 边车。
  assert.equal(existsSync(result.receipt.path), true)
  assert.equal(sha256File(result.receipt.path), result.receipt.sha256)
  assert.equal(readFileSync(result.receipt.sha256File, 'utf8').split(/\s+/)[0], result.receipt.sha256)

  // 全量 checks 均为 true。
  for (const [key, value] of Object.entries(result.checks)) {
    assert.equal(value, true, `check ${key} should be true`)
  }
})

test('幂等：重复 apply 不重复追加 revocation/条目', (t) => {
  const fixture = createFixture(t)
  const first = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(first.ok, true, JSON.stringify(first.error))
  assert.equal(ledgerCount(fixture.governanceDbPath), 1)

  const second = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true, now: NOW + 60_000 }))
  assert.equal(second.ok, true, JSON.stringify(second.error))
  assert.equal(second.migration.totals.alreadyRevoked, 1)
  assert.equal(second.migration.ledger.appendedEntries, 0)
  assert.equal(second.migration.ledger.before.seq, 1)
  assert.equal(second.migration.ledger.after.seq, 1)
  assert.equal(ledgerCount(fixture.governanceDbPath), 1)
  assert.equal(second.ledger.after.entries, 1)
  const manifest = readLegacyDeprecationManifest(fixture.manifestPath)
  assert.equal(manifest.ok, true)
  assert.equal(manifest.manifest.rows[0].deprecated, true)
  assert.equal(manifest.manifest.totals.deprecated, 1)
  const after = legacyDetection(fixture.lifeDbPath)
  assert.equal(after.totalRows, 1)
  assert.equal(after.activeRows, 1)
})

test('apply 未 confirm 直接拒绝，且零写入', (t) => {
  const fixture = createFixture(t)
  const result = runLegacyGovernanceApply(fixture.options({ apply: true }))
  assert.equal(result.ok, false)
  assert.equal(result.refusal, true)
  assert.equal(result.error.stage, 'validate')
  assert.equal(result.error.code, 'LEGACY_APPLY_CONFIRM_REQUIRED')
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.manifestPath), false)
  assert.equal(existsSync(fixture.backupDir), false)
})

test('fail-closed：账本高水位异常时拒绝，不备份不追加不写清单', (t) => {
  const fixture = createFixture(t)
  const hwm = JSON.parse(readFileSync(fixture.hwmPath, 'utf8'))
  writeFileSync(fixture.hwmPath, JSON.stringify({ ...hwm, seq: 5 }))
  const result = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(result.ok, false)
  assert.match(result.error.code, /HWM/)
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.manifestPath), false)
  assert.equal(existsSync(fixture.backupDir), false)
})

test('fail-closed：已有 sidecar 清单损坏时拒绝，不改写清单、不追加', (t) => {
  const fixture = createFixture(t)
  const corrupt = '{"version":1, "kind":"broken"'
  writeFileSync(fixture.manifestPath, corrupt)
  const result = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'LEGACY_MANIFEST_INVALID')
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(readFileSync(fixture.manifestPath, 'utf8'), corrupt)
  assert.equal(existsSync(fixture.backupDir), false)
})

test('fail-closed：清单声明的 deprecated 行在账本里无 revocation 时拒绝', (t) => {
  const fixture = createFixture(t)
  const forged = {
    version: 1,
    kind: 'life-core/governance-legacy-deprecation',
    generatedAt: NOW,
    updatedAt: NOW,
    lifeDbPath: fixture.lifeDbPath,
    mode: 'deprecate',
    ledger: { seq: 0, head: '0'.repeat(64) },
    totals: { rows: 1, deprecated: 1, migrated: 0 },
    rows: [{
      table: 'owner_authorizations',
      id: 'auth-forged-other',
      rowHash: 'f'.repeat(64),
      lifecycle: 'active',
      disposition: 'deprecated',
      action: 'revoke',
      deprecated: true,
      migrated: false,
      ledgerSeq: null,
      issues: [],
      row: {},
      recordedAt: NOW,
    }],
  }
  writeFileSync(fixture.manifestPath, JSON.stringify(forged, null, 2))
  const result = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'LEGACY_APPLY_MANIFEST_LEDGER_MISMATCH')
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.backupDir), false)
})

test('life.db 与 governance.db 指向同一文件时拒绝', (t) => {
  const fixture = createFixture(t)
  const result = runLegacyGovernanceApply({
    lifeDbPath: fixture.lifeDbPath,
    governanceDbPath: join(fixture.dir, '.', 'life.db'),
    manifestPath: fixture.manifestPath,
    backupDir: fixture.backupDir,
    now: NOW,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'LEGACY_APPLY_SAME_DATABASE')
  assert.equal(result.refusal, true)
  assert.equal(existsSync(fixture.backupDir), false)
})

test('无旧表行时 noop：不备份、不写清单、账本不变', (t) => {
  const fixture = createFixture(t, { legacy: false })
  const result = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(result.ok, true)
  assert.equal(result.noop, true)
  assert.equal(result.apply, true)
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.manifestPath), false)
  assert.equal(existsSync(fixture.backupDir), false)
})

test('WAL 未 checkpoint 时备份仍包含已提交旧行（VACUUM INTO 快照）', (t) => {
  const fixture = createFixture(t, { keepStoreOpen: true })
  assert.equal(existsSync(`${fixture.lifeDbPath}-wal`), true)
  assert.ok(statSync(`${fixture.lifeDbPath}-wal`).size > 0)
  const result = runLegacyGovernanceApply(fixture.options({ apply: true, confirm: true }))
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.equal(result.backup.sourceState.lifeWal.present, true)
  assert.ok(result.backup.sourceState.lifeWal.bytes > 0)
  assert.equal(result.checks.lifeDbUntouched, true)
  const backupLife = legacyDetection(join(result.backup.dir, 'life.db'))
  assert.equal(backupLife.totalRows, 1)
  assert.equal(backupLife.activeRows, 1)
  // 原 store 连接仍只见旧行 active（life.db 未被改写），账本只追加了 revocation。
  assert.equal(fixture.store.db.prepare('SELECT COUNT(*) AS n FROM owner_authorizations').get().n, 1)
  const row = fixture.store.db.prepare('SELECT revoked_at FROM owner_authorizations WHERE authorization_id = ?').get(AUTH_ID)
  assert.equal(row.revoked_at, null)
  assert.equal(ledgerCount(fixture.governanceDbPath), 1)
})

test('CLI：默认 dry-run；--apply 需 --confirm；--apply --confirm 成功并输出回执', (t) => {
  const fixture = createFixture(t)
  const base = [
    APPLY_MODULE,
    '--life-db', fixture.lifeDbPath,
    '--governance-db', fixture.governanceDbPath,
    '--manifest', fixture.manifestPath,
    '--backup-dir', fixture.backupDir,
    '--now', String(NOW),
  ]

  const dry = spawnSync(process.execPath, base, { encoding: 'utf8' })
  assert.equal(dry.status, 0, dry.stderr)
  const dryJson = JSON.parse(dry.stdout)
  assert.equal(dryJson.ok, true)
  assert.equal(dryJson.dryRun, true)
  assert.equal(dryJson.schema, LEGACY_APPLY_SCHEMA)
  assert.equal(dryJson.plan.rows[0].disposition, 'deprecated')
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.manifestPath), false)

  const refused = spawnSync(process.execPath, [...base, '--apply'], { encoding: 'utf8' })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /--confirm/)
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.manifestPath), false)

  const unknown = spawnSync(process.execPath, [...base, '--bogus'], { encoding: 'utf8' })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /unknown argument/)

  const applied = spawnSync(process.execPath, [...base, '--apply', '--confirm'], { encoding: 'utf8' })
  assert.equal(applied.status, 0, applied.stderr)
  const appliedJson = JSON.parse(applied.stdout)
  assert.equal(appliedJson.ok, true)
  assert.equal(appliedJson.apply, true)
  assert.equal(appliedJson.migration.totals.deprecated, 1)
  assert.equal(ledgerCount(fixture.governanceDbPath), 1)
  assert.equal(existsSync(fixture.manifestPath), true)
  assert.equal(existsSync(appliedJson.receipt.path), true)
  assert.equal(sha256File(appliedJson.receipt.path), appliedJson.receipt.sha256)
  assert.equal(existsSync(appliedJson.receipt.sha256File), true)
  const manifest = readLegacyDeprecationManifest(fixture.manifestPath)
  assert.equal(manifest.ok, true)
  assert.equal(manifest.manifest.rows[0].deprecated, true)
  const after = legacyDetection(fixture.lifeDbPath)
  assert.equal(after.totalRows, 1)
  assert.equal(after.activeRows, 1)
})

test('CLI：--backup-only 只产出校验备份，不追加账本/不写清单', (t) => {
  const fixture = createFixture(t)
  const args = [
    APPLY_MODULE,
    '--life-db', fixture.lifeDbPath,
    '--governance-db', fixture.governanceDbPath,
    '--manifest', fixture.manifestPath,
    '--backup-dir', fixture.backupDir,
    '--now', String(NOW),
    '--backup-only',
  ]
  const run = spawnSync(process.execPath, args, { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const json = JSON.parse(run.stdout)
  assert.equal(json.ok, true)
  assert.equal(json.backupOnly, true)
  assert.equal(json.backup.verified, true)
  assert.equal(existsSync(json.backup.dir), true)
  assert.equal(existsSync(json.receipt.path), true)
  assert.equal(ledgerCount(fixture.governanceDbPath), 0)
  assert.equal(existsSync(fixture.manifestPath), false)
  const backupLife = legacyDetection(join(json.backup.dir, 'life.db'))
  assert.equal(backupLife.totalRows, 1)
})
