#!/usr/bin/env node
/**
 * 端到端 restore-package 演练（真实数据只读；所有写入都在 /tmp，结束默认清理）。
 *
 * 用法:
 *   node life-core/scripts/restore-drill-e2e.mjs [--life-dir <dir>] [--keep] [--session <ref>]
 *
 * 流程（对真实 ~/.dsh/life 只读）:
 *   1. 只读连接 life.db 执行 VACUUM INTO，生成一致快照到临时目录（失败时退化为复制副本再 VACUUM）；
 *   2. 在 /tmp 新建临时治理账本 GovernanceLedger，写一条 owner_authorization
 *      （action 'restore'、grantorSessionRef、grantorEpoch = liveEpoch、短过期、
 *      scope {action:'restore'}）；该账本作为演练的 live 治理校验器
 *      （authorizationValidator）保持打开，真实 governance.db 不打开；
 *      用 exportGovernanceChain 把治理账本重链成 backup-hwm 形状的 entries + anchor；
 *   3. 用 keys/backup.key 的派生 key 调 createLifePackage 打包快照 → *.life，verifyLifePackage 复核；
 *      HwmAnchorStore 在 /tmp 写 anchor（guarantee 'file'）；
 *   4. restoreLifePackage 恢复到 /tmp/.../restored.db（allowUntrustedAnchor:true，file 锚点需人工确认），
 *      传 authorizationValidator（临时治理账本）、liveEpoch/liveState（取自快照的 live 生命周期）；
 *   5. 断言：目标库存在、integrity ok、核心表计数与快照一致、epoch = max(...)+1 > liveEpoch、
 *      antiRollback === 'unverified-manual-audit'；
 *   6. 反向：错 sessionRef / 错 epoch 再恢复 → 必须被拒（RESTORE_AUTHORIZATION_SESSION_MISMATCH /
 *      RESTORE_AUTHORIZATION_EPOCH_MISMATCH），且不留下目标文件。
 *
 * 不触碰真实 life.db / governance.db / ledger.db 本体，不重启服务；--keep 时保留临时目录。
 */
import { createHash, createHmac } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from '../index.mjs'
import { CURRENT_SCHEMA_VERSION } from '../migrations.mjs'
import { HwmAnchorStore, createLifePackage, verifyLifePackage } from '../backup-hwm.mjs'
import { restoreLifePackage } from '../restore-package.mjs'
import { GovernanceLedger } from '../governance-ledger.mjs'
import { exportGovernanceChain } from '../governance-chain-export.mjs'

const argv = process.argv.slice(2)
const argValue = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null
}
const keep = argv.includes('--keep')
const lifeDir = resolve(argValue('--life-dir') ?? join(homedir(), '.dsh', 'life'))
const dbPath = join(lifeDir, 'life.db')
const keyPath = join(lifeDir, 'keys', 'backup.key')
const SESSION = argValue('--session') ?? 'drill-session'
const HOUR = 3600 * 1000

if (!existsSync(dbPath)) {
  console.error(JSON.stringify({ ok: false, error: `life.db not found: ${dbPath}` }))
  process.exit(2)
}
if (!existsSync(keyPath)) {
  console.error(JSON.stringify({ ok: false, error: `backup key not found: ${keyPath}` }))
  process.exit(2)
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`

const CORE_TABLES = [
  'subjects', 'episodes', 'episodes_fts', 'encoding_candidates', 'diary_entries', 'reflections',
  'recall_traces', 'prospective_items', 'open_decisions', 'relationships', 'self_state_versions',
  'source_envelopes', 'wake_events', 'audit_log', 'owner_authorizations', 'subject_expressions',
  'lifecycle_states', 'lifecycle_transitions', 'state_versions', 'genesis_records', 'identity_contracts',
  'habit_patterns', 'sandbox_items', 'wake_queue', 'consolidation_retries', 'episode_corrections',
]
// v0.9 新表：只在源快照已经是 v5 时做 1:1 计数比对（旧库迁移建的空表不算差异）。
const V5_TABLES = ['process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence']
// v1.0 新表：只在源快照已经是 v6 时做 1:1 计数比对。
const V6_TABLES = [
  'context_tags', 'context_vocab', 'groups', 'item_groups', 'recall_guards',
  'documents', 'document_versions', 'documents_fts', 'document_proposals',
  'entities', 'entity_aliases', 'relations', 'relation_evidence',
  'graph_extraction_candidates', 'graph_extraction_runs',
]
const MUST_MATCH = [
  'subjects', 'episodes', 'episodes_fts', 'encoding_candidates', 'diary_entries', 'reflections',
  'recall_traces', 'prospective_items', 'open_decisions', 'relationships', 'self_state_versions',
  'source_envelopes', 'wake_events', 'owner_authorizations', 'subject_expressions', 'genesis_records',
  'identity_contracts', 'habit_patterns', 'sandbox_items', 'wake_queue', 'consolidation_retries',
  'episode_corrections',
]
// 恢复过程按设计会追加/改写这些表：audit_log +1、state_versions +1、lifecycle_transitions +1、lifecycle_states 更新。
const RESTORE_EXPECTED_MUTATIONS = ['audit_log', 'state_versions', 'lifecycle_transitions', 'lifecycle_states']

function tableCounts(db) {
  const out = {}
  for (const table of CORE_TABLES) {
    try { out[table] = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { out[table] = null }
  }
  return out
}

function optionalTableCounts(db, tables) {
  const out = {}
  for (const table of tables) {
    try { out[table] = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { out[table] = null }
  }
  return out
}

/** 只读快照；失败时退化为临时副本（真实目录始终不被写）。 */
function makeSnapshot(tmpRoot, snapshotPath) {
  try {
    const source = new DatabaseSync(dbPath, { readOnly: true })
    try {
      source.exec(`VACUUM INTO ${sqlString(snapshotPath)}`)
      return { method: 'readonly-vacuum-into' }
    } finally {
      source.close()
    }
  } catch (error) {
    const copyDb = join(tmpRoot, 'source-copy.db')
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) copyFileSync(`${dbPath}${suffix}`, `${copyDb}${suffix}`)
    }
    const copy = new DatabaseSync(copyDb)
    try {
      copy.exec(`VACUUM INTO ${sqlString(snapshotPath)}`)
    } finally {
      copy.close()
    }
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(`${copyDb}${suffix}`)) rmSync(`${copyDb}${suffix}`, { force: true })
    }
    return { method: 'temp-copy-vacuum-into', fallbackReason: String(error?.message ?? error) }
  }
}

async function expectRejected(fn) {
  try {
    await fn()
    return { rejected: false, code: null, message: null }
  } catch (error) {
    return { rejected: true, code: error?.code ?? null, message: String(error?.message ?? error) }
  }
}

let report
let exitCode = 0
let ledger = null
const tmpRoot = mkdtempSync(join(tmpdir(), 'life-restore-e2e-'))
try {
  const now = Date.now()
  const snapshotPath = join(tmpRoot, 'source-snapshot.db')
  const snapInfo = makeSnapshot(tmpRoot, snapshotPath)
  const snapshotInfo = new DatabaseSync(snapshotPath, { readOnly: true })
  let snapshot
  try {
    snapshot = {
      integrity: snapshotInfo.prepare('PRAGMA integrity_check').get().integrity_check,
      versions: snapshotInfo.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version),
      counts: tableCounts(snapshotInfo),
      v5Counts: optionalTableCounts(snapshotInfo, V5_TABLES),
      v6Counts: optionalTableCounts(snapshotInfo, V6_TABLES),
      subjects: snapshotInfo.prepare('SELECT id, name FROM subjects').all(),
      lifecycle: snapshotInfo.prepare('SELECT subject_id, state, epoch FROM lifecycle_states').all(),
    }
  } finally {
    snapshotInfo.close()
  }
  const subjectId = snapshot.lifecycle[0]?.subject_id ?? snapshot.subjects[0]?.id ?? 'default'
  const lifecycleState = snapshot.lifecycle[0]?.state ?? 'active'
  const snapshotEpoch = Number(snapshot.lifecycle[0]?.epoch ?? 0)
  if (lifecycleState === 'deleted') throw new Error(`subject ${subjectId} is deleted; restore drill needs an active/archived subject`)
  const callerEpoch = snapshotEpoch

  // 1) 临时治理账本（/tmp）：C-08 owner authorization for restore。
  const govDbPath = join(tmpRoot, 'governance.db')
  const govHwmPath = join(tmpRoot, 'governance.db.hwm')
  ledger = new GovernanceLedger(govDbPath, govHwmPath)
  const authorization = ledger.createOwnerAuthorization({
    subjectId,
    action: 'restore',
    grantedBy: 'owner',
    decisionCode: 'owner_request',
    decisionNote: '端到端 restore-package 演练（/tmp 临时账本）',
    grantorSessionRef: SESSION,
    grantorEpoch: callerEpoch,
    expiresAt: now + HOUR,
    scope: { action: 'restore' },
    targets: [],
    auditRef: 'drill-restore-e2e',
    idempotencyKey: `drill-restore-e2e:${now}`,
  })
  const authorizationRef = authorization.authorizationId

  // 2) 从真实密钥派生 package/restore 用的两个 key（与 CLI 相同）。
  const keyMaterial = readFileSync(keyPath)
  const encryptionKey = keyMaterial
  const signingKey = createHmac('sha256', keyMaterial).update('life-package-sign').digest()
  // 源快照低于当前 schema 时，restore 内部 new LifeStore(targetPath) 会做
  // v3→v4→v5 迁移，迁移前的加密备份需要一个 key（默认找目标目录的
  // keys/backup.key，而目标在 /tmp）。这里只用已经只读读入的 backup.key 经
  // 进程内环境变量提供，备份仍然只落 /tmp。
  if (!snapshot.versions.includes(CURRENT_SCHEMA_VERSION)) {
    process.env.LIFE_BACKUP_KEY = keyMaterial.toString('hex')
  }

  // 3) 治理账本 → backup-hwm 形状 entries + anchor。
  const exported = exportGovernanceChain({ dbPath: govDbPath, hwmPath: govHwmPath, signingKey, now })
  const entriesPath = join(tmpRoot, 'ledger-entries.json')
  writeFileSync(entriesPath, JSON.stringify({ entries: exported.entries }, null, 2), { mode: 0o600 })
  const entries = exported.entries

  // 4) 加密 + 签名打包快照。
  const packagePath = join(tmpRoot, 'life-drill.life')
  const created = createLifePackage({
    sourcePath: snapshotPath,
    destination: packagePath,
    encryptionKey,
    signingKey,
    manifest: {
      subject_id: subjectId,
      epoch: snapshotEpoch,
      lifecycle: { state: lifecycleState, epoch: snapshotEpoch },
      created_at: now,
      reason: 'restore-drill-e2e (tmp)',
    },
    ledgerSeq: entries.length,
    ledgerHeadHash: exported.anchor.head_hash,
    now,
  })
  const verifiedPackage = verifyLifePackage(packagePath, { encryptionKey, signingKey, now, expectedSubjectId: subjectId })

  // 5) 独立 HWM anchor（/tmp，file guarantee；防回滚只到人工确认级别）。
  const anchorPath = join(tmpRoot, 'anchor.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({
    seq: exported.anchor.seq,
    headHash: exported.anchor.head_hash,
    headSignature: exported.anchor.head_signature,
  })

  // 6) 正式恢复（全新目标 /tmp/.../restored.db）。
  const targetPath = join(tmpRoot, 'restored.db')
  const restoreStarted = performance.now()
  const result = await restoreLifePackage({
    packagePath,
    targetPath,
    encryptionKey,
    signingKey,
    entries,
    anchorStore,
    anchorGuarantee: 'file',
    allowUntrustedAnchor: true,
    expectedSubjectId: subjectId,
    authorizationRef,
    authorizationValidator: ledger,
    sessionRef: SESSION,
    epoch: callerEpoch,
    liveEpoch: snapshotEpoch,
    liveState: lifecycleState,
    targets: [],
    now,
  })
  const restoreMs = +(performance.now() - restoreStarted).toFixed(2)

  // 7) 断言恢复结果。
  if (!existsSync(targetPath)) throw new Error('restored target missing')
  const restoredDb = new DatabaseSync(targetPath, { readOnly: true })
  let restored
  try {
    restored = {
      integrity: restoredDb.prepare('PRAGMA integrity_check').get().integrity_check,
      counts: tableCounts(restoredDb),
      v5Counts: optionalTableCounts(restoredDb, V5_TABLES),
      v6Counts: optionalTableCounts(restoredDb, V6_TABLES),
      lifecycle: restoredDb.prepare('SELECT subject_id, state, epoch FROM lifecycle_states').all(),
      versions: restoredDb.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version),
    }
  } finally {
    restoredDb.close()
  }
  const lifecycleAfter = restored.lifecycle.find((row) => row.subject_id === subjectId) ?? restored.lifecycle[0]
  const countDiffs = {}
  for (const table of CORE_TABLES) {
    if (snapshot.counts[table] !== restored.counts[table]) {
      countDiffs[table] = { snapshot: snapshot.counts[table], restored: restored.counts[table] }
    }
  }
  const unexpectedCountDiffs = Object.keys(countDiffs).filter((table) => !RESTORE_EXPECTED_MUTATIONS.includes(table))
  const v5CountDiffs = {}
  for (const table of V5_TABLES) {
    if (snapshot.v5Counts[table] === null) continue
    if (snapshot.v5Counts[table] !== restored.v5Counts[table]) {
      v5CountDiffs[table] = { snapshot: snapshot.v5Counts[table], restored: restored.v5Counts[table] }
    }
  }
  const v6CountDiffs = {}
  for (const table of V6_TABLES) {
    if (snapshot.v6Counts[table] === null) continue
    if (snapshot.v6Counts[table] !== restored.v6Counts[table]) {
      v6CountDiffs[table] = { snapshot: snapshot.v6Counts[table], restored: restored.v6Counts[table] }
    }
  }

  // 8) 反向用例：错 sessionRef / 错 epoch 必须被拒。
  const wrongSession = await expectRejected(() => restoreLifePackage({
    packagePath,
    targetPath: join(tmpRoot, 'restored-wrong-session.db'),
    encryptionKey,
    signingKey,
    entries,
    anchorStore,
    anchorGuarantee: 'file',
    allowUntrustedAnchor: true,
    expectedSubjectId: subjectId,
    authorizationRef,
    authorizationValidator: ledger,
    sessionRef: `${SESSION}-other`,
    epoch: callerEpoch,
    liveEpoch: snapshotEpoch,
    liveState: lifecycleState,
    targets: [],
    now,
  }))
  const wrongEpoch = await expectRejected(() => restoreLifePackage({
    packagePath,
    targetPath: join(tmpRoot, 'restored-wrong-epoch.db'),
    encryptionKey,
    signingKey,
    entries,
    anchorStore,
    anchorGuarantee: 'file',
    allowUntrustedAnchor: true,
    expectedSubjectId: subjectId,
    authorizationRef,
    authorizationValidator: ledger,
    sessionRef: SESSION,
    epoch: callerEpoch + 1,
    liveEpoch: snapshotEpoch,
    liveState: lifecycleState,
    targets: [],
    now,
  }))

  const checks = {
    snapshotIntegrity: snapshot.integrity === 'ok',
    packageVerified: verifiedPackage.ok === true,
    restoredExists: existsSync(targetPath),
    restoredIntegrity: restored.integrity === 'ok',
    coreCountsPreserved: unexpectedCountDiffs.length === 0,
    v5CountsPreserved: Object.keys(v5CountDiffs).length === 0,
    v6CountsPreserved: Object.keys(v6CountDiffs).length === 0,
    epochBumpedByOne: Number(lifecycleAfter?.epoch) === callerEpoch + 1,
    epochStrictlyAboveLive: Number(result.epoch.restored) > snapshotEpoch,
    antiRollbackManualAudit: result.antiRollback === 'unverified-manual-audit',
    anchorGuaranteeFile: result.anchorGuarantee === 'file',
    wrongSessionRejected: wrongSession.rejected && wrongSession.code === 'RESTORE_AUTHORIZATION_SESSION_MISMATCH',
    wrongEpochRejected: wrongEpoch.rejected && wrongEpoch.code === 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH',
    rejectedLeftNoTarget: !existsSync(join(tmpRoot, 'restored-wrong-session.db'))
      && !existsSync(join(tmpRoot, 'restored-wrong-epoch.db')),
  }
  const ok = Object.values(checks).every((value) => value === true)
  if (!ok) exitCode = 1
  report = {
    ok,
    at: new Date(now).toISOString(),
    mode: 'end-to-end restore-package drill (reads real life.db read-only; all writes under /tmp)',
    lifeDir,
    tempDir: keep ? tmpRoot : '(removed after drill)',
    sessionRef: SESSION,
    callerEpoch,
    snapshot: {
      method: snapInfo.method,
      fallbackReason: snapInfo.fallbackReason ?? null,
      size: statSync(snapshotPath).size,
      sha256: sha256(snapshotPath),
      schemaVersions: snapshot.versions,
      ...snapshot,
    },
    governance: {
      dbPath: '(tmp)',
      authorizationRef,
      action: 'restore',
      grantorSessionRef: SESSION,
      grantorEpoch: callerEpoch,
      validator: 'tmp GovernanceLedger (drill live governance; real governance.db not opened)',
      liveEpoch: snapshotEpoch,
      liveState: lifecycleState,
      entries: entries.length,
      ledgerSeq: exported.source.ledgerSeq,
      exportIntegrity: exported.source.integrity,
      anchorSeq: exported.anchor.seq,
    },
    package: {
      path: keep ? packagePath : '(removed after drill)',
      checksum: verifiedPackage.checksum,
      manifest: {
        package_id: verifiedPackage.manifest.package_id,
        subject_id: verifiedPackage.manifest.subject_id,
        epoch: verifiedPackage.manifest.epoch,
        schema_version: verifiedPackage.manifest.schema_version,
      },
    },
    restore: {
      durationMs: restoreMs,
      targetPath: keep ? targetPath : '(removed after drill)',
      epoch: result.epoch.restored,
      epochDetail: result.epoch,
      antiRollback: result.antiRollback,
      anchorGuarantee: result.anchorGuarantee,
      mergeTotal: result.merge.total,
      auditId: result.auditId,
      stateVersion: result.stateVersion,
      restoredLifecycle: lifecycleAfter,
      restoredSchemaVersions: restored.versions,
      // v4 表（长时记忆/向量/睡眠）在源快照为 v3 时由恢复内迁移创建，
      // 不与快照做 1:1 计数比对；这里保留恢复后的 v4 表计数作为证据。
      v4TableCounts: result.v4TableCounts ?? null,
      v5TableCounts: result.v5TableCounts ?? restored.v5Counts,
      v6TableCounts: result.v6TableCounts ?? restored.v6Counts,
      countDiffs,
      v5CountDiffs,
      v6CountDiffs,
      unexpectedCountDiffs,
    },
    negative: {
      wrongSession: { ...wrongSession, expectedCode: 'RESTORE_AUTHORIZATION_SESSION_MISMATCH' },
      wrongEpoch: { ...wrongEpoch, expectedCode: 'RESTORE_AUTHORIZATION_EPOCH_MISMATCH' },
      rejectedTargetsExist: existsSync(join(tmpRoot, 'restored-wrong-session.db'))
        || existsSync(join(tmpRoot, 'restored-wrong-epoch.db')),
    },
    checks,
    limitations: [
      'anchorGuarantee=file 不是硬件防回滚：本次以 allowUntrustedAnchor:true 显式承认，结果标记 antiRollback=unverified-manual-audit，生产恢复仍需人工离线核对高水位。',
      '临时治理账本是 /tmp 下新建的单条授权（owner_request、1 小时过期），它同时是本次演练的 live 治理校验器；真实 governance.db 未被打开，该授权不代表生产账本当前内容。',
      '快照来自真实 life.db 的只读 VACUUM INTO 副本；真实 life.db / governance.db / ledger.db 均未被写入。',
      '源快照 schema < 5 时，恢复内部 LifeStore 会先做 v4→v5（或 v3→v5）迁移（迁移前加密备份落 /tmp），因此 v5 新表只存在于恢复目标、不参与与快照的计数比对。',
      '恢复结果只落在 /tmp，演练结束即删除（--keep 例外）。',
      '未调用真实 CLI（脚本直接调用 restoreLifePackage）；CLI 路径由 cli-integration.test.mjs 覆盖。',
    ],
  }
} catch (error) {
  report = {
    ok: false,
    at: new Date().toISOString(),
    lifeDir,
    tempDir: keep ? tmpRoot : '(removed after drill)',
    error: String(error?.stack ?? error),
    errorCode: error?.code ?? null,
  }
  exitCode = 1
} finally {
  try { ledger?.close() } catch {}
  if (!keep) {
    try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
  }
}

console.log(JSON.stringify(report, null, 2))
process.exitCode = exitCode
