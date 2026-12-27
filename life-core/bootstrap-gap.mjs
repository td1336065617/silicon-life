/**
 * FR-01 bootstrap gap 只读审计（bootstrap-gap）。
 *
 * 背景：真实库 `~/.dsh/life/life.db` 的 lifecycle 是旧 `LifeStore.ensureLifecycle`
 * 激活的（lifecycle_transitions.reason = `initial activation`），不是
 * `bootstrapLifecycle`（`seed backup completed`），且 `backups/` 下没有任何
 * reason=`seed` 的备份 manifest。本模块只读地收集证据、判定缺口，并给出透明的
 * 补救/迁移选项；它**不写真实 DB、不创建备份、不改 manifest、不补写历史**。
 *
 * 透明原则（不得伪造 seed 快照）：
 * - `seed` 备份必须来自「生命周期仍是 seed 时」的真实快照，并有对应 manifest 与
 *   校验和。事后用 active 库或激活前的旧 DB 改名为 seed，属于伪造，本模块一律不提供。
 * - 缺口可以「如实知悉」（追加 audit_log），但知悉不等于 FR-01 合规；校验器仍然报缺口。
 * - 补救选项中任何会写入真实库或替换活动库的动作都标记 requiresUserConfirmation=true，
 *   且本模块不执行它们。
 *
 * 只读保证：
 * - `inspectBootstrapGap` 以 SQLite `readOnly: true` 打开 life.db 与备份 DB；
 * - 只执行 SELECT/PRAGMA，不调用 LifeStore 的任何写方法；
 * - 验证复用 `maintenance.mjs` 的 `verifyBackup` / `verifyBackupManifest`（两者都只读）；
 * - 顺序校验复用 `bootstrap-backup.mjs` 的 `verifyBootstrapSequence`，只传入只读适配器。
 *
 * CLI（只读）：
 *   node life-core/bootstrap-gap.mjs [dbPath] [--json] [--fail-on-gap] [--subject <id>]
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ACTIVE_BACKUP_REASON,
  SEED_BACKUP_REASON,
  verifyBootstrapSequence,
} from './bootstrap-backup.mjs'
import { verifyBackup, verifyBackupManifest } from './maintenance.mjs'

export const BOOTSTRAP_GAP_SCHEMA = 'life.bootstrap-gap.v1'
export const SEED_ACTIVATION_REASON = 'seed backup completed'
export const LEGACY_ACTIVATION_REASON = 'initial activation'

export const GAP_CLASSIFICATION = Object.freeze({
  BOOTSTRAP: 'bootstrap-lifecycle',
  LEGACY: 'legacy-ensure-lifecycle',
  OTHER: 'other-transition',
  NONE: 'no-activation',
})

export const GAP_CODES = Object.freeze({
  GENESIS_MISSING: 'genesis-missing',
  LIFECYCLE_MISSING: 'lifecycle-missing',
  ACTIVATION_MISSING: 'activation-missing',
  LIFECYCLE_FROM_LEGACY_ENSURE: 'lifecycle-from-legacy-ensure',
  LIFECYCLE_REASON_UNKNOWN: 'lifecycle-transition-reason-unknown',
  SEED_BACKUP_MISSING: 'seed-backup-missing',
  SEED_BACKUP_INVALID: 'seed-backup-invalid',
  SEED_BACKUP_AFTER_ACTIVATION: 'seed-backup-after-activation',
  SUSPICIOUS_SEED_EVIDENCE: 'suspicious-seed-evidence',
  FIRST_MEMORY_MISSING: 'first-memory-missing',
  FIRST_MEMORY_BEFORE_ACTIVATION: 'first-memory-before-activation',
  ACTIVE_BACKUP_MISSING: 'active-backup-missing',
  ACTIVE_BACKUP_BEFORE_ACTIVATION: 'active-backup-before-activation',
  ACTIVE_BACKUP_BEFORE_FIRST_MEMORY: 'active-backup-before-first-memory',
  BACKUP_MANIFEST_UNREADABLE: 'backup-manifest-unreadable',
  BACKUP_FILE_MISSING: 'backup-file-missing',
})

export const REMEDIATION_IDS = Object.freeze({
  LEAVE_AS_IS: 'leave-as-is',
  ACKNOWLEDGE_GAP_AUDIT: 'acknowledge-gap-audit',
  FORWARD_BOOTSTRAP_NEW_SUBJECTS: 'forward-bootstrap-new-subjects',
  RESTORE_DRILL_EXISTING_BACKUP: 'restore-drill-existing-backup',
  FABRICATE_SEED_SNAPSHOT: 'fabricate-seed-snapshot',
  REWRITE_TRANSITION_REASON: 'rewrite-transition-reason',
  NEW_SEED_BACKUP_NOW: 'new-seed-backup-now',
})

const BOOTSTRAP_AUDIT_EVENTS = Object.freeze([
  'backup_created',
  'active_backup_created',
  'seed_backup_created',
  'first_day_disclosure',
  'bootstrap_gap_acknowledged',
])

export class BootstrapGapError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'BootstrapGapError'
    this.code = code
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isoOrNull(value) {
  return isFiniteNumber(value) ? new Date(value).toISOString() : null
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key])
  }
  return out
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function sha256File(path) {
  return sha256Hex(readFileSync(path))
}

/**
 * 以 SQLite 只读方式打开；不存在时 fail-closed。
 * - 有 -wal/-shm 时走普通 readOnly 连接（必须看到 WAL 里最新已提交的数据）；
 * - 没有 -wal/-shm 时用 URI `mode=ro&immutable=1`，避免只读打开在目录里新建空的
 *   -wal/-shm 侧车文件（对被审计的备份目录做到零副作用）。
 */
function openReadOnlyConnection(dbPath) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new BootstrapGapError('DB_MISSING', `life database missing: ${dbPath}`)
  // 只有存在 -wal 时才必须走普通只读连接（写入中的最新数据在 WAL 里）。
  // 单独的 -shm（或什么都没有）不会丢失数据，走 immutable 连接以免触碰任何侧车文件。
  const hasWal = existsSync(`${resolved}-wal`)
  let location = resolved
  if (!hasWal) {
    const url = pathToFileURL(resolved)
    url.searchParams.set('mode', 'ro')
    url.searchParams.set('immutable', '1')
    location = url.href
  }
  const db = new DatabaseSync(location, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    db.exec('PRAGMA query_only = ON')
  } catch {
    // 连接本身已是只读；PRAGMA 失败不改变只读语义。
  }
  return db
}

export function openLifeDbReadOnly(dbPath) {
  if (!dbPath) throw new BootstrapGapError('DB_PATH_REQUIRED', 'dbPath required')
  return openReadOnlyConnection(dbPath)
}

function hasTable(db, name) {
  try {
    return db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  } catch {
    return false
  }
}

function safeAll(db, sql, ...args) {
  try {
    return db.prepare(sql).all(...args)
  } catch {
    return []
  }
}

function safeGet(db, sql, ...args) {
  try {
    return db.prepare(sql).get(...args) ?? null
  } catch {
    return null
  }
}

/** 读取一个备份 DB 的 seed/生命周期证据；只读，失败只记录不抛出。 */
function inspectBackupDb(backupPath) {
  let db = null
  try {
    db = openReadOnlyConnection(backupPath)
    const genesisTable = hasTable(db, 'genesis_records')
    const lifecycleTable = hasTable(db, 'lifecycle_states')
    const transitionsTable = hasTable(db, 'lifecycle_transitions')
    const episodesTable = hasTable(db, 'episodes')
    const genesisRow = genesisTable ? safeGet(db, 'SELECT born_at FROM genesis_records LIMIT 1') : null
    const lifecycleRow = lifecycleTable ? safeGet(db, 'SELECT state, epoch, last_transition_at FROM lifecycle_states LIMIT 1') : null
    const activationRow = transitionsTable
      ? safeGet(db, "SELECT reason, at FROM lifecycle_transitions WHERE from_state = 'seed' AND to_state = 'active' ORDER BY at ASC, rowid ASC LIMIT 1")
      : null
    return {
      readable: true,
      hasGenesisTable: genesisTable,
      genesisBornAt: isFiniteNumber(genesisRow?.born_at) ? genesisRow.born_at : null,
      lifecycle: lifecycleRow ? { state: lifecycleRow.state ?? null, epoch: lifecycleRow.epoch ?? null } : null,
      activationReason: activationRow?.reason ?? null,
      episodes: episodesTable ? (safeGet(db, 'SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0')?.n ?? null) : null,
    }
  } catch (error) {
    return { readable: false, error: errorMessage(error) }
  } finally {
    try { db?.close() } catch {}
  }
}

function summarizeManifestEntry(entry) {
  return {
    dir: entry.dir,
    file: entry.file,
    backupPath: entry.backupPath,
    manifestPath: entry.manifestPath,
    reason: entry.reason,
    subjectId: entry.subjectId,
    createdAt: entry.createdAt,
    createdAtIso: isoOrNull(entry.createdAt),
    lifecycle: entry.lifecycle,
    backupExists: entry.backupExists,
    checksumPresent: entry.checksumPresent,
    valid: entry.valid,
    error: entry.error ?? null,
  }
}

/**
 * 扫描一个备份目录：解析 manifest、校验 seed/active 条目、检查未带 manifest 的 .db 内容。
 * 只读；只对 reason=seed/active 且 subject 匹配的条目做完整校验。
 */
function scanBackupDir(dir, { subjectId, activationAt }) {
  const result = {
    dir,
    exists: false,
    files: [],
    manifests: [],
    unmanifestedBackups: [],
    invalidManifests: [],
    suspiciousSeedEvidence: [],
    unmanifestedSeedCandidates: [],
    seedNamedWithoutManifest: [],
  }
  if (!dir || !existsSync(dir)) return result
  result.exists = true
  let names
  try {
    names = readdirSync(dir).sort()
  } catch (error) {
    result.readError = errorMessage(error)
    return result
  }

  for (const name of names) {
    let size = null
    try { size = statSync(join(dir, name)).size } catch {}
    result.files.push({ name, size })
  }

  const manifestNames = names.filter((name) => name.endsWith('.manifest.json'))
  const covered = new Set(manifestNames.map((name) => name.slice(0, -'.manifest.json'.length)))

  for (const name of manifestNames) {
    const manifestPath = join(dir, name)
    const backupName = name.slice(0, -'.manifest.json'.length)
    const backupPath = join(dir, backupName)
    const record = {
      dir, file: backupName, backupPath, manifestPath,
      reason: null, subjectId: null, createdAt: null, lifecycle: null,
      checksumPresent: false, backupExists: existsSync(backupPath),
      valid: null, error: null, content: null,
    }
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest is not an object')
      record.reason = typeof manifest.reason === 'string' ? manifest.reason : null
      record.subjectId = typeof manifest.subject_id === 'string' ? manifest.subject_id : null
      record.createdAt = isFiniteNumber(manifest.created_at) ? manifest.created_at : null
      record.lifecycle = manifest.lifecycle && typeof manifest.lifecycle === 'object'
        ? { state: manifest.lifecycle.state ?? null, epoch: manifest.lifecycle.epoch ?? null }
        : null
      record.checksumPresent = Boolean(manifest.checksum && typeof manifest.checksum.value === 'string')
    } catch (error) {
      record.error = errorMessage(error)
      result.invalidManifests.push({ manifestPath, error: record.error })
      result.manifests.push(record)
      continue
    }

    if (backupName.endsWith('.db') && record.backupExists) record.content = inspectBackupDb(backupPath)

    const sameSubject = record.subjectId === subjectId
    if (sameSubject && (record.reason === SEED_BACKUP_REASON || record.reason === ACTIVE_BACKUP_REASON)) {
      const expectedState = record.reason === SEED_BACKUP_REASON ? 'seed' : 'active'
      const problems = []
      if (!record.backupExists) problems.push('backup file missing')
      if (record.createdAt == null) problems.push('manifest created_at missing')
      if (record.lifecycle?.state !== expectedState) problems.push(`lifecycle state ${record.lifecycle?.state ?? 'null'} != ${expectedState}`)
      if (!record.checksumPresent) problems.push('manifest checksum missing')
      if (record.backupExists) {
        try { verifyBackup(backupPath) } catch (error) { problems.push(errorMessage(error)) }
        try { verifyBackupManifest(backupPath) } catch (error) { problems.push(errorMessage(error)) }
      }
      record.valid = problems.length === 0
      if (!record.valid) record.error = problems.join('; ')
    }

    if (sameSubject && record.reason === SEED_BACKUP_REASON) {
      if (record.lifecycle?.state !== 'seed') {
        result.suspiciousSeedEvidence.push({
          kind: 'seed-manifest-lifecycle-not-seed', manifestPath,
          detail: `manifest.lifecycle.state=${record.lifecycle?.state ?? 'null'}`,
        })
      }
      if (activationAt != null && record.createdAt != null && record.createdAt > activationAt) {
        result.suspiciousSeedEvidence.push({
          kind: 'seed-manifest-after-activation', manifestPath,
          detail: `manifest.created_at=${record.createdAt} > activation=${activationAt}`,
        })
      }
      if (record.content?.readable && record.content.lifecycle && record.content.lifecycle.state !== 'seed') {
        result.suspiciousSeedEvidence.push({
          kind: 'seed-backup-content-not-seed', backupPath,
          detail: `backup DB lifecycle_states.state=${record.content.lifecycle.state}`,
        })
      }
    }
    result.manifests.push(record)
  }

  for (const name of names) {
    if (!name.endsWith('.db') || covered.has(name)) continue
    const backupPath = join(dir, name)
    const content = inspectBackupDb(backupPath)
    result.unmanifestedBackups.push({ dir, file: name, backupPath, hasManifest: false, content })
    if (content.readable && content.lifecycle?.state === 'seed') {
      result.unmanifestedSeedCandidates.push({
        backupPath,
        lifecycle: content.lifecycle,
        activationReason: content.activationReason,
      })
    }
    if (/^seed[-_.]/i.test(name)) result.seedNamedWithoutManifest.push(backupPath)
  }

  for (const name of names.filter((item) => item.endsWith('.db.sha256'))) {
    const targetName = name.slice(0, -'.sha256'.length)
    const targetPath = join(dir, targetName)
    if (!existsSync(targetPath)) continue
    try {
      const [expected] = readFileSync(join(dir, name), 'utf8').trim().split(/\s+/)
      const actual = sha256File(targetPath)
      const target = result.manifests.find((entry) => entry.backupPath === targetPath)
        ?? result.unmanifestedBackups.find((entry) => entry.backupPath === targetPath)
      if (target) target.sidecar = { expected, actual, match: expected === actual }
    } catch (error) {
      result.suspiciousSeedEvidence.push({ kind: 'sidecar-unreadable', manifestPath: join(dir, name), detail: errorMessage(error) })
    }
  }

  return result
}

function mergeScan(target, source) {
  target.exists = target.exists || source.exists
  target.files.push(...source.files)
  target.manifests.push(...source.manifests)
  target.unmanifestedBackups.push(...source.unmanifestedBackups)
  target.invalidManifests.push(...source.invalidManifests)
  target.suspiciousSeedEvidence.push(...source.suspiciousSeedEvidence)
  target.unmanifestedSeedCandidates.push(...source.unmanifestedSeedCandidates)
  target.seedNamedWithoutManifest.push(...source.seedNamedWithoutManifest)
  if (source.readError) target.readError = source.readError
}

function classifyActivation(activation) {
  if (!activation) return GAP_CLASSIFICATION.NONE
  if (activation.reason === SEED_ACTIVATION_REASON) return GAP_CLASSIFICATION.BOOTSTRAP
  if (activation.reason === LEGACY_ACTIVATION_REASON) return GAP_CLASSIFICATION.LEGACY
  return GAP_CLASSIFICATION.OTHER
}

/**
 * 镜像 `ensureActiveBackup` 的判断顺序（不执行任何备份/写操作），预测当前库上的结果。
 * 顺序必须与 bootstrap-backup.mjs 保持一致：
 *   lifecycle → already-backed-up → first-memory → first-memory-before-activation → seed → create
 */
function simulateEnsureActiveBackup({ lifecycle, activeBackups, firstMemory, activation, seedBackups, requireSeedBackup }) {
  if (!lifecycle) return { requireSeedBackup, outcome: 'skipped', reason: 'lifecycle-missing', code: null }
  if (lifecycle.state !== 'active') {
    return {
      requireSeedBackup, outcome: 'skipped',
      reason: lifecycle.state === 'seed' ? 'lifecycle-seed' : 'lifecycle-not-active', code: null,
    }
  }
  if (activeBackups.length > 0) {
    return { requireSeedBackup, outcome: 'skipped', reason: 'already-backed-up', code: null, backupPath: activeBackups[0].backupPath }
  }
  if (!firstMemory) return { requireSeedBackup, outcome: 'skipped', reason: 'no-first-memory', code: null }
  if (activation && activation.at != null && (firstMemory.createdAt == null || firstMemory.createdAt < activation.at)) {
    return {
      requireSeedBackup, outcome: 'skipped', reason: 'first-memory-before-activation', code: null,
      firstMemory,
    }
  }
  if (requireSeedBackup && seedBackups.length === 0) {
    return { requireSeedBackup, outcome: 'throws', reason: 'seed-backup-missing', code: 'SEED_BACKUP_MISSING', firstMemory }
  }
  return { requireSeedBackup, outcome: 'would-create', reason: 'created', code: null, firstMemory }
}

function buildRemediation({ gap, classification, seedEvidence, activeEvidence, firstMemory, firstPostActivation, backups }) {
  if (!gap) return []
  const options = []
  options.push({
    id: REMEDIATION_IDS.LEAVE_AS_IS,
    title: '保留现状，让缺口持续可见（只读）',
    recommendation: 'default',
    recommended: true,
    appliesTo: 'current-subject',
    writesRealDb: false,
    writesFiles: false,
    requiresUserConfirmation: false,
    fabricatesSeedSnapshot: false,
    summary: '不创建、不改名、不补写任何 seed 备份或生命周期记录；本模块持续报告 gap，FR-01 校验保持未通过。',
    steps: [
      '保持当前活动库与本模块只读报告不变',
      '在验收/审计记录中附上本报告 reportHash',
      '不要把 FR-01 标记为“已满足”',
    ],
    risks: [
      'FR-01 的“seed 备份可恢复”仍不可证明',
      '如果后续把“首条记忆”定义为激活后首条 episode，ensureActiveBackup 会抛 SEED_BACKUP_MISSING',
    ],
  })
  options.push({
    id: REMEDIATION_IDS.ACKNOWLEDGE_GAP_AUDIT,
    title: '追加一条“缺口已知悉”审计记录（需用户确认，本模块不执行）',
    recommendation: 'optional',
    recommended: false,
    appliesTo: 'current-subject',
    writesRealDb: true,
    writesFiles: false,
    requiresUserConfirmation: true,
    fabricatesSeedSnapshot: false,
    summary: '只向 audit_log 追加一行 event=bootstrap_gap_acknowledged，记录缺口代码、激活证据和报告哈希；不改 lifecycle、不创建 seed 备份，也不改变 verifyBootstrapSequence 的结论。',
    steps: [
      '由用户明确确认写入范围（仅 INSERT 一条 audit_log）',
      '在单独迁移任务中写入带 reportHash、acknowledgedBy=owner 的记录',
      '重跑本报告并保留审计回执',
    ],
    risks: [
      '这是“如实知悉”，不是 FR-01 合规',
      '任何据此把 FR-01 标为通过的做法都不成立',
    ],
    proposedAuditEvent: {
      event: 'bootstrap_gap_acknowledged',
      payloadFields: [
        'subjectId', 'schema', 'gapCodes', 'classification', 'activation',
        'seedBackupAvailable', 'firstMemoryId', 'firstMemoryBeforeActivation',
        'reportHash', 'acknowledgedBy', 'at',
      ],
    },
  })
  options.push({
    id: REMEDIATION_IDS.FORWARD_BOOTSTRAP_NEW_SUBJECTS,
    title: '仅对未来的新主体/新库走 bootstrapLifecycle（不回填当前库）',
    recommendation: 'optional',
    recommended: false,
    appliesTo: 'future-subjects',
    writesRealDb: false,
    writesFiles: false,
    requiresUserConfirmation: false,
    fabricatesSeedSnapshot: false,
    summary: '新主体先 initLifecycle(seed) → bootstrapLifecycle({ seedBackupDir }) 生成 seed 备份与 manifest → 再 seed→active → 首条记忆 → ensureActiveBackup。',
    steps: [
      '新主体创建流程强制传 seedBackupDir',
      '用 verifyBootstrapSequence 验证新主体',
      '当前主体的历史缺口仍由本报告单独呈现',
    ],
    risks: ['对当前已激活主体没有追溯效力'],
  })
  if (backups.anyDatabase) {
    options.push({
      id: REMEDIATION_IDS.RESTORE_DRILL_EXISTING_BACKUP,
      title: '用现有备份做恢复演练（只恢复到新路径；不能当作 seed 备份）',
      recommendation: 'optional',
      recommended: false,
      appliesTo: 'disaster-recovery-only',
      writesRealDb: false,
      writesFiles: true,
      requiresUserConfirmation: true,
      fabricatesSeedSnapshot: false,
      summary: `现有备份 ${backups.manifestCount} 个 manifest、${backups.unmanifestedDbCount} 个无 manifest 的 .db；可恢复到新路径并校验完整性，但它们都不是 seed 状态的快照，不能转化为 seed 备份。`,
      steps: [
        '选择要演练的备份（优先有 manifest 且校验通过的条目）',
        'restoreBackup 到新路径，PRAGMA integrity_check 并核对内容',
        '不要覆盖活动库；覆盖活动库属于另一项高风险操作，必须另行明确确认',
      ],
      risks: [
        '恢复旧快照会丢失快照之后的记忆',
        '演练不能把 FR-01 的 seed 证据补齐',
      ],
    })
  }
  if (classification === GAP_CLASSIFICATION.LEGACY && !seedEvidence.found) {
    options[0].risks.push('当前 lifecycle 由旧 ensureLifecycle 激活，且没有任何 seed 备份证据')
  }
  if (firstMemory && firstPostActivation && firstMemory.createdAt < firstPostActivation.createdAt) {
    options[0].risks.push('当前最早 episode 早于激活时间（历史/导入记忆），所以 ensureActiveBackup 目前先被 first-memory-before-activation 跳过')
  }
  if (activeEvidence.found === false) {
    options[0].risks.push('active_first_memory 备份也缺失')
  }
  return options
}

function buildProhibited() {
  return [
    {
      id: REMEDIATION_IDS.FABRICATE_SEED_SNAPSHOT,
      title: '把现有备份改名为 seed 或复制后补写 reason=seed 的 manifest',
      why: 'seed 备份的定义是“生命周期仍为 seed 时”的真实快照；事后改名/补 manifest 只满足校验字段，不满足事实，属于伪造。',
    },
    {
      id: REMEDIATION_IDS.REWRITE_TRANSITION_REASON,
      title: '把 lifecycle_transitions.reason 从 initial activation 改成 seed backup completed',
      why: '改写历史迁移记录会掩盖真实经过，且与 seed 备份缺失的事实冲突。',
    },
    {
      id: REMEDIATION_IDS.NEW_SEED_BACKUP_NOW,
      title: '在 active 状态现在补做“seed 备份”',
      why: '当前库已 active，任何新备份的 lifecycle.state 都是 active；标成 seed 就是伪造。',
    },
  ]
}

function collectGapCodes({ genesis, lifecycle, activation, classification, seedEvidence, activeEvidence, firstMemory, invalidManifests }) {
  const codes = new Set()
  if (!genesis.present) codes.add(GAP_CODES.GENESIS_MISSING)
  if (!lifecycle.present) codes.add(GAP_CODES.LIFECYCLE_MISSING)
  if (lifecycle.present && !activation) codes.add(GAP_CODES.ACTIVATION_MISSING)
  if (activation && classification === GAP_CLASSIFICATION.LEGACY) codes.add(GAP_CODES.LIFECYCLE_FROM_LEGACY_ENSURE)
  if (activation && classification === GAP_CLASSIFICATION.OTHER) codes.add(GAP_CODES.LIFECYCLE_REASON_UNKNOWN)

  if (seedEvidence.valid.length === 0) codes.add(GAP_CODES.SEED_BACKUP_MISSING)
  if (seedEvidence.rejected.length > 0) codes.add(GAP_CODES.SEED_BACKUP_INVALID)
  if (seedEvidence.suspicious.length > 0) codes.add(GAP_CODES.SUSPICIOUS_SEED_EVIDENCE)
  if (seedEvidence.valid.length > 0 && activation?.at != null) {
    const tooLate = seedEvidence.valid.some((entry) => entry.createdAt != null && entry.createdAt > activation.at)
    if (tooLate) codes.add(GAP_CODES.SEED_BACKUP_AFTER_ACTIVATION)
  }
  if (!firstMemory) codes.add(GAP_CODES.FIRST_MEMORY_MISSING)
  if (firstMemory && activation?.at != null && (firstMemory.createdAt == null || firstMemory.createdAt < activation.at)) {
    codes.add(GAP_CODES.FIRST_MEMORY_BEFORE_ACTIVATION)
  }
  if (activeEvidence.valid.length === 0) codes.add(GAP_CODES.ACTIVE_BACKUP_MISSING)
  if (activeEvidence.valid.length > 0 && activation?.at != null) {
    const beforeActivation = activeEvidence.valid.some((entry) => entry.createdAt != null && entry.createdAt < activation.at)
    if (beforeActivation) codes.add(GAP_CODES.ACTIVE_BACKUP_BEFORE_ACTIVATION)
    if (firstMemory?.createdAt != null) {
      const beforeMemory = activeEvidence.valid.some((entry) => entry.createdAt != null && entry.createdAt < firstMemory.createdAt)
      if (beforeMemory) codes.add(GAP_CODES.ACTIVE_BACKUP_BEFORE_FIRST_MEMORY)
    }
  }
  if (invalidManifests.length > 0) codes.add(GAP_CODES.BACKUP_MANIFEST_UNREADABLE)
  const missingFile = seedEvidence.rejected.some((entry) => !entry.backupExists)
    || activeEvidence.rejected.some((entry) => !entry.backupExists)
  if (missingFile) codes.add(GAP_CODES.BACKUP_FILE_MISSING)
  return [...codes].sort()
}

/**
 * 只读检查一个 life.db 及其备份目录，返回 FR-01 bootstrap gap 报告。
 * 不写任何文件、不打开任何写连接。所有文件/DB 读取失败都进入报告，不静默吞掉。
 */
export function inspectBootstrapGap(options = {}) {
  const {
    dbPath,
    subjectId = 'default',
    backupDir = dbPath ? join(resolve(dbPath, '..'), 'backups') : join(homedir(), '.dsh', 'life', 'backups'),
    seedBackupDir = backupDir,
    now = Date.now(),
  } = options
  if (!dbPath) throw new BootstrapGapError('DB_PATH_REQUIRED', 'dbPath required')
  if (!subjectId) throw new BootstrapGapError('SUBJECT_REQUIRED', 'subjectId required')

  const db = openLifeDbReadOnly(dbPath)
  let genesisRow = null
  let lifecycleRow = null
  let transitionRows = []
  let episodeRows = []
  let auditRows = []
  let lifeTables = {}
  try {
    lifeTables = {
      genesis_records: hasTable(db, 'genesis_records'),
      lifecycle_states: hasTable(db, 'lifecycle_states'),
      lifecycle_transitions: hasTable(db, 'lifecycle_transitions'),
      episodes: hasTable(db, 'episodes'),
      audit_log: hasTable(db, 'audit_log'),
    }
    if (lifeTables.genesis_records) genesisRow = safeGet(db, 'SELECT * FROM genesis_records WHERE subject_id = ?', subjectId)
    if (lifeTables.lifecycle_states) lifecycleRow = safeGet(db, 'SELECT * FROM lifecycle_states WHERE subject_id = ?', subjectId)
    if (lifeTables.lifecycle_transitions) {
      transitionRows = safeAll(db, 'SELECT * FROM lifecycle_transitions WHERE subject_id = ? ORDER BY at ASC, rowid ASC', subjectId)
    }
    if (lifeTables.episodes) {
      episodeRows = safeAll(db, 'SELECT id, kind, created_at FROM episodes WHERE subject_id = ? AND deleted = 0', subjectId)
    }
    if (lifeTables.audit_log) {
      const placeholders = BOOTSTRAP_AUDIT_EVENTS.map(() => '?').join(', ')
      auditRows = safeAll(db, `SELECT id, event, payload_json, created_at FROM audit_log WHERE event IN (${placeholders}) ORDER BY created_at ASC`, ...BOOTSTRAP_AUDIT_EVENTS)
    }
  } finally {
    try { db.close() } catch {}
  }

  const genesis = genesisRow
    ? {
        present: true,
        bornAt: isFiniteNumber(genesisRow.born_at) ? genesisRow.born_at : null,
        bornAtIso: isoOrNull(genesisRow.born_at),
        createdBy: genesisRow.created_by ?? null,
        host: genesisRow.host ?? null,
        seedVersion: genesisRow.seed_version ?? null,
        seedHash: genesisRow.seed_hash ?? null,
        generation: genesisRow.generation ?? null,
        recordHash: genesisRow.record_hash ?? null,
      }
    : { present: false }

  const lifecycle = lifecycleRow
    ? {
        present: true,
        state: lifecycleRow.state ?? null,
        epoch: lifecycleRow.epoch ?? null,
        lastTransitionAt: isFiniteNumber(lifecycleRow.last_transition_at) ? lifecycleRow.last_transition_at : null,
        lastTransitionAtIso: isoOrNull(lifecycleRow.last_transition_at),
        lastTransitionBy: lifecycleRow.last_transition_by ?? null,
        authorizationRef: lifecycleRow.authorization_ref ?? null,
      }
    : { present: false }

  const transitions = transitionRows.map((row) => ({
    id: row.id ?? null,
    fromState: row.from_state ?? null,
    toState: row.to_state ?? null,
    epoch: row.epoch ?? null,
    at: isFiniteNumber(row.at) ? row.at : null,
    atIso: isoOrNull(row.at),
    by: row.by ?? null,
    authorizationRef: row.authorization_ref ?? null,
    reason: row.reason ?? null,
  }))
  const activationRow = transitions
    .filter((row) => row.fromState === 'seed' && row.toState === 'active')
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))[0] ?? null
  const activation = activationRow
    ? {
        id: activationRow.id,
        at: activationRow.at,
        atIso: activationRow.atIso,
        epoch: activationRow.epoch,
        by: activationRow.by,
        reason: activationRow.reason,
        authorizationRef: activationRow.authorizationRef,
      }
    : null
  const classification = classifyActivation(activation)
  const activationAt = activation?.at ?? null

  const liveEpisodes = episodeRows
    .map((row) => ({ id: row.id, kind: row.kind ?? null, createdAt: isFiniteNumber(row.created_at) ? row.created_at : null }))
    .filter((episode) => episode.id != null)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)))
  const firstMemory = liveEpisodes[0] ?? null
  const firstPostActivation = activationAt != null
    ? liveEpisodes.find((episode) => episode.createdAt != null && episode.createdAt >= activationAt) ?? null
    : null
  const preActivationEpisodeCount = activationAt != null
    ? liveEpisodes.filter((episode) => episode.createdAt == null || episode.createdAt < activationAt).length
    : 0
  const preGenesisEpisodeCount = genesis.bornAt != null
    ? liveEpisodes.filter((episode) => episode.createdAt == null || episode.createdAt < genesis.bornAt).length
    : 0

  const audit = {
    events: auditRows.map((row) => {
      let payload = null
      try { payload = JSON.parse(row.payload_json ?? 'null') } catch { payload = null }
      return {
        event: row.event ?? null,
        at: isFiniteNumber(row.created_at) ? row.created_at : null,
        atIso: isoOrNull(row.created_at),
        payload,
      }
    }),
    seedBackupAudited: auditRows.some((row) => {
      if (row.event !== 'backup_created') return false
      try {
        const payload = JSON.parse(row.payload_json ?? '{}')
        if (typeof payload.destination !== 'string') return false
        // bootstrapLifecycle 的 seed 备份名固定为 seed-<timestamp>.db；其他 seed-* 名称不算证据
        return /^seed-\d+\.db$/i.test(payload.destination.split(/[\\/]/).pop() ?? '')
      } catch {
        return false
      }
    }),
    firstDayDisclosure: auditRows.some((row) => row.event === 'first_day_disclosure'),
    gapAcknowledged: auditRows.some((row) => row.event === 'bootstrap_gap_acknowledged'),
  }

  // 备份证据（两个目录可以是同一个）
  const merged = {
    exists: false, files: [], manifests: [], unmanifestedBackups: [], invalidManifests: [],
    suspiciousSeedEvidence: [], unmanifestedSeedCandidates: [], seedNamedWithoutManifest: [],
  }
  const scannedDirs = new Set()
  for (const dir of [backupDir, seedBackupDir]) {
    if (!dir) continue
    const key = resolve(dir)
    if (scannedDirs.has(key)) continue
    scannedDirs.add(key)
    mergeScan(merged, scanBackupDir(dir, { subjectId, activationAt }))
  }

  const seedEntries = merged.manifests.filter((entry) => entry.subjectId === subjectId && entry.reason === SEED_BACKUP_REASON)
  const seedValid = seedEntries.filter((entry) => entry.valid === true)
  const seedRejected = seedEntries.filter((entry) => entry.valid !== true)
  const activeEntries = merged.manifests.filter((entry) => entry.subjectId === subjectId && entry.reason === ACTIVE_BACKUP_REASON)
  const activeValid = activeEntries.filter((entry) => entry.valid === true)
  const activeRejected = activeEntries.filter((entry) => entry.valid !== true)

  const seedEvidence = {
    found: seedValid.length > 0,
    valid: seedValid.map(summarizeManifestEntry),
    rejected: seedRejected.map(summarizeManifestEntry),
    suspicious: merged.suspiciousSeedEvidence,
    unmanifestedSeedCandidates: merged.unmanifestedSeedCandidates,
    seedNamedWithoutManifest: merged.seedNamedWithoutManifest,
    audited: audit.seedBackupAudited,
  }
  const activeEvidence = {
    found: activeValid.length > 0,
    valid: activeValid.map(summarizeManifestEntry),
    rejected: activeRejected.map(summarizeManifestEntry),
  }

  const gapCodes = collectGapCodes({
    genesis, lifecycle, activation, classification, seedEvidence, activeEvidence, firstMemory,
    invalidManifests: merged.invalidManifests,
  })
  const gap = gapCodes.length > 0
  const status = !gap
    ? 'compliant'
    : classification === GAP_CLASSIFICATION.LEGACY
      ? 'legacy-bootstrap-gap'
      : 'bootstrap-gap'

  const simulation = {
    requireSeedBackupTrue: simulateEnsureActiveBackup({
      lifecycle, activeBackups: activeValid, firstMemory, activation, seedBackups: seedValid, requireSeedBackup: true,
    }),
    requireSeedBackupFalse: simulateEnsureActiveBackup({
      lifecycle, activeBackups: activeValid, firstMemory, activation, seedBackups: seedValid, requireSeedBackup: false,
    }),
  }
  if (
    firstMemory && firstPostActivation && activationAt != null
    && (firstMemory.createdAt == null || firstMemory.createdAt < activationAt)
  ) {
    simulation.hypotheticalIfFirstMemoryIsFirstPostActivation = {
      note: '仅用于展示：若产品把“首条记忆”改为激活后第一条 episode，当前缺口会变成什么结果（本模块不执行）。',
      firstMemory: firstPostActivation,
      requireSeedBackupTrue: simulateEnsureActiveBackup({
        lifecycle, activeBackups: activeValid, firstMemory: firstPostActivation, activation, seedBackups: seedValid, requireSeedBackup: true,
      }),
      requireSeedBackupFalse: simulateEnsureActiveBackup({
        lifecycle, activeBackups: activeValid, firstMemory: firstPostActivation, activation, seedBackups: seedValid, requireSeedBackup: false,
      }),
    }
  }

  // 与规范校验器交叉验证（只读适配器；不提供任何写方法）
  let sequence = null
  const adapter = {
    getGenesis: () => (genesisRow ? { born_at: genesisRow.born_at } : null),
    getLifecycle: () => lifecycleRow,
    // verifyBootstrapSequence 读的是 snake_case 的 created_at（与 LifeStore 行一致）
    listEpisodes: () => liveEpisodes.map((episode) => ({
      id: episode.id, kind: episode.kind, created_at: episode.createdAt, deleted: 0,
    })),
    listLifecycleTransitions: () => transitionRows,
  }
  try {
    sequence = verifyBootstrapSequence(adapter, subjectId, { backupDir, seedBackupDir, now })
  } catch (error) {
    sequence = { error: errorMessage(error) }
  }

  const backups = {
    dirs: [...scannedDirs],
    manifestCount: merged.manifests.length,
    unmanifestedDbCount: merged.unmanifestedBackups.length,
    invalidManifestCount: merged.invalidManifests.length,
    anyDatabase: merged.files.some((file) => file.name.endsWith('.db')),
    files: merged.files,
    manifests: merged.manifests.map(summarizeManifestEntry),
    unmanifestedBackups: merged.unmanifestedBackups.map((entry) => ({
      file: entry.file,
      backupPath: entry.backupPath,
      content: entry.content,
    })),
    invalidManifests: merged.invalidManifests,
  }

  const remediation = buildRemediation({
    gap, classification, seedEvidence, activeEvidence, firstMemory, firstPostActivation, backups,
  })
  const prohibited = buildProhibited()
  const actionsRequiringConfirmation = remediation
    .filter((option) => option.requiresUserConfirmation)
    .map((option) => option.id)

  const notes = []
  if (activation && classification === GAP_CLASSIFICATION.LEGACY) {
    notes.push(`lifecycle 激活原因="${activation.reason}"，对应旧 ensureLifecycle；bootstrapLifecycle 会写 reason="${SEED_ACTIVATION_REASON}" 并先生成 reason=seed 的备份 manifest。`)
  }
  if (classification === GAP_CLASSIFICATION.BOOTSTRAP && !seedEvidence.found) {
    notes.push(`激活原因="${activation.reason}" 声称 seed 备份已完成，但找不到有效 seed 备份；这属于证据矛盾，需重点核对。`)
  }
  if (firstMemory && preActivationEpisodeCount > 0) {
    notes.push(`存在 ${preActivationEpisodeCount} 条激活前 episode（${preGenesisEpisodeCount} 条早于 genesis）；最早 episode=${firstMemory.id}（${firstMemory.createdAt}，${isoOrNull(firstMemory.createdAt)}）。readFirstMemory 会选中它，因此 ensureActiveBackup 先跳过 first-memory-before-activation，而不是先抛 SEED_BACKUP_MISSING。`)
  }
  if (merged.unmanifestedSeedCandidates.length > 0) {
    notes.push(`发现 ${merged.unmanifestedSeedCandidates.length} 个无 manifest 但内容为 lifecycle=seed 的候选快照（${merged.unmanifestedSeedCandidates.map((item) => item.backupPath).join(', ')}）；它们不会被自动提升为 seed 备份，需人工核对来源后再决定，本模块不补 manifest。`)
  } else if (merged.unmanifestedBackups.length > 0) {
    notes.push(`已检查 ${merged.unmanifestedBackups.length} 个无 manifest 的 .db 备份内容：没有 lifecycle=seed 的快照，不能回填为 seed 备份。`)
  }
  if (seedEvidence.suspicious.length > 0) {
    notes.push(`发现 ${seedEvidence.suspicious.length} 条可疑 seed 证据（manifest 或备份内容与 seed 状态矛盾），不存在可信 seed 备份。`)
  }
  if (gap && seedEvidence.found && !firstMemory) notes.push('seed 备份存在，但没有非删除 episode。')

  const report = {
    schema: BOOTSTRAP_GAP_SCHEMA,
    subjectId,
    generatedAt: now,
    generatedAtIso: isoOrNull(now),
    dbPath,
    backupDir,
    seedBackupDir,
    readOnly: true,
    ok: !gap,
    gap,
    status,
    classification,
    gapCodes,
    summary: gap
      ? `FR-01 bootstrap 顺序不完整：${gapCodes.join(', ')}。`
      : 'FR-01 bootstrap 顺序证据完整。',
    evidence: {
      tables: lifeTables,
      genesis,
      lifecycle,
      activation,
      transitions,
      firstMemory: firstMemory
        ? {
            ...firstMemory,
            createdAtIso: isoOrNull(firstMemory.createdAt),
            beforeActivation: activationAt != null && (firstMemory.createdAt == null || firstMemory.createdAt < activationAt),
          }
        : null,
      episodes: {
        live: liveEpisodes.length,
        preActivation: preActivationEpisodeCount,
        preGenesis: preGenesisEpisodeCount,
        firstPostActivation: firstPostActivation
          ? { ...firstPostActivation, createdAtIso: isoOrNull(firstPostActivation.createdAt) }
          : null,
      },
      seedBackup: seedEvidence,
      activeBackup: activeEvidence,
      audit,
      backups,
    },
    sequence: sequence
      ? {
          ok: sequence.ok ?? null,
          violations: sequence.violations ?? [],
          steps: sequence.steps ?? [],
          error: sequence.error ?? null,
        }
      : null,
    simulation,
    remediation,
    prohibited,
    notes,
    userConfirmation: {
      requiredForReport: false,
      requiredForRemediation: actionsRequiringConfirmation.length > 0,
      actionsRequiringConfirmation,
      summary: actionsRequiringConfirmation.length > 0
        ? '只读报告本身不需要确认；任何写入真实库或替换活动库的补救都必须由用户明确确认后另行实施。'
        : '无需确认。',
    },
  }
  report.reportHash = sha256Hex(canonicalJson(report))
  return report
}

export function verifyBootstrapGapReport(report) {
  if (!report || typeof report !== 'object') return { ok: false, expected: null, actual: null }
  const { reportHash, ...rest } = report
  const expected = sha256Hex(canonicalJson(rest))
  return { ok: expected === reportHash, expected, actual: reportHash ?? null }
}

function formatEvidenceLine(label, value) {
  return `| ${label} | ${value ?? '—'} |`
}

/** 人类可读 Markdown；只包含摘要，不复制 episode 原文。 */
export function renderBootstrapGapReport(report) {
  if (!report || typeof report !== 'object') throw new TypeError('report required')
  const { evidence } = report
  const lines = []
  lines.push('# FR-01 bootstrap gap 报告（只读）')
  lines.push('')
  lines.push(`- schema: \`${report.schema}\``)
  lines.push(`- subject: \`${report.subjectId}\``)
  lines.push(`- db: \`${report.dbPath}\``)
  lines.push(`- backups: \`${report.backupDir}\`${report.seedBackupDir !== report.backupDir ? ` / seed: \`${report.seedBackupDir}\`` : ''}`)
  lines.push(`- generatedAt: \`${report.generatedAtIso}\` (${report.generatedAt})`)
  lines.push(`- readOnly: ${report.readOnly}`)
  lines.push(`- 结论: **${report.status}**（ok=${report.ok}, gap=${report.gap}）`)
  lines.push(`- gapCodes: ${report.gapCodes.length ? report.gapCodes.map((code) => `\`${code}\``).join(', ') : '—'}`)
  lines.push('')
  lines.push('## 证据')
  lines.push('')
  lines.push('| 项 | 值 |')
  lines.push('| --- | --- |')
  lines.push(formatEvidenceLine('genesis', evidence.genesis.present
    ? `born_at=${evidence.genesis.bornAt} (${evidence.genesis.bornAtIso}) created_by=${evidence.genesis.createdBy} host=${evidence.genesis.host} seed=${evidence.genesis.seedVersion}/${evidence.genesis.seedHash}`
    : 'missing'))
  lines.push(formatEvidenceLine('lifecycle', evidence.lifecycle.present
    ? `state=${evidence.lifecycle.state} epoch=${evidence.lifecycle.epoch} last_transition_at=${evidence.lifecycle.lastTransitionAtIso} by=${evidence.lifecycle.lastTransitionBy}`
    : 'missing'))
  lines.push(formatEvidenceLine('activation', evidence.activation
    ? `at=${evidence.activation.at} (${evidence.activation.atIso}) by=${evidence.activation.by} reason="${evidence.activation.reason}" epoch=${evidence.activation.epoch}`
    : 'missing'))
  lines.push(formatEvidenceLine('first-memory', evidence.firstMemory
    ? `id=${evidence.firstMemory.id} kind=${evidence.firstMemory.kind} created_at=${evidence.firstMemory.createdAtIso} beforeActivation=${evidence.firstMemory.beforeActivation}`
    : 'missing'))
  lines.push(formatEvidenceLine('episodes', `live=${evidence.episodes.live} preActivation=${evidence.episodes.preActivation} preGenesis=${evidence.episodes.preGenesis} firstPostActivation=${evidence.episodes.firstPostActivation?.id ?? 'none'}`))
  lines.push(formatEvidenceLine('seed backup', evidence.seedBackup.found
    ? `valid=${evidence.seedBackup.valid.length} path=${evidence.seedBackup.valid[0].backupPath}`
    : `missing (valid=0, rejected=${evidence.seedBackup.rejected.length}, suspicious=${evidence.seedBackup.suspicious.length}, unmanifestedSeedCandidates=${evidence.seedBackup.unmanifestedSeedCandidates.length}, audited=${evidence.seedBackup.audited})`))
  lines.push(formatEvidenceLine('active backup', evidence.activeBackup.found
    ? `valid=${evidence.activeBackup.valid.length} path=${evidence.activeBackup.valid[0].backupPath}`
    : `missing (valid=0, rejected=${evidence.activeBackup.rejected.length})`))
  lines.push(formatEvidenceLine('audit', `events=${evidence.audit.events.length} seedBackupAudited=${evidence.audit.seedBackupAudited} firstDayDisclosure=${evidence.audit.firstDayDisclosure} gapAcknowledged=${evidence.audit.gapAcknowledged}`))
  lines.push(formatEvidenceLine('backup inventory', `dirs=${evidence.backups.dirs.join(', ')} manifests=${evidence.backups.manifestCount} unmanifestedDb=${evidence.backups.unmanifestedDbCount} invalidManifests=${evidence.backups.invalidManifestCount} files=${evidence.backups.files.length}`))
  lines.push('')
  if (evidence.transitions.length > 0) {
    lines.push('## lifecycle_transitions')
    lines.push('')
    lines.push('| from → to | epoch | at | by | reason |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const transition of evidence.transitions) {
      lines.push(`| ${transition.fromState} → ${transition.toState} | ${transition.epoch} | ${transition.atIso} | ${transition.by} | ${transition.reason} |`)
    }
    lines.push('')
  }
  if (evidence.backups.manifests.length > 0) {
    lines.push('## 备份 manifest')
    lines.push('')
    lines.push('| 文件 | reason | lifecycle | created_at | valid | 备注 |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const entry of evidence.backups.manifests) {
      lines.push(`| ${entry.file} | ${entry.reason ?? '—'} | ${entry.lifecycle ? `${entry.lifecycle.state}/epoch ${entry.lifecycle.epoch}` : '—'} | ${entry.createdAtIso ?? '—'} | ${entry.valid === null ? 'not-checked' : entry.valid} | ${entry.error ?? ''} |`)
    }
    lines.push('')
  }
  lines.push('## ensureActiveBackup 影响模拟（不执行写入）')
  lines.push('')
  lines.push('| 场景 | 结果 | 原因/代码 |')
  lines.push('| --- | --- | --- |')
  lines.push(`| requireSeedBackup=true（默认） | ${report.simulation.requireSeedBackupTrue.outcome} | ${report.simulation.requireSeedBackupTrue.reason}${report.simulation.requireSeedBackupTrue.code ? ` / ${report.simulation.requireSeedBackupTrue.code}` : ''} |`)
  lines.push(`| requireSeedBackup=false | ${report.simulation.requireSeedBackupFalse.outcome} | ${report.simulation.requireSeedBackupFalse.reason}${report.simulation.requireSeedBackupFalse.code ? ` / ${report.simulation.requireSeedBackupFalse.code}` : ''} |`)
  const hypothetical = report.simulation.hypotheticalIfFirstMemoryIsFirstPostActivation
  if (hypothetical) {
    lines.push(`| 假设 firstMemory=激活后首条 | ${hypothetical.requireSeedBackupTrue.outcome} | ${hypothetical.requireSeedBackupTrue.reason}${hypothetical.requireSeedBackupTrue.code ? ` / ${hypothetical.requireSeedBackupTrue.code}` : ''} |`)
  }
  lines.push('')
  if (report.remediation.length > 0) {
    lines.push('## 补救/迁移选项')
    lines.push('')
    lines.push('| id | 建议 | 写真实库 | 需用户确认 | 摘要 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const option of report.remediation) {
      lines.push(`| ${option.id} | ${option.recommendation} | ${option.writesRealDb} | ${option.requiresUserConfirmation} | ${option.summary} |`)
    }
    lines.push('')
  }
  lines.push('## 禁止做法（不得伪造 seed 快照）')
  lines.push('')
  for (const item of report.prohibited) lines.push(`- **${item.id}**：${item.title} —— ${item.why}`)
  lines.push('')
  lines.push('## 用户确认')
  lines.push('')
  lines.push(`- 报告本身：${report.userConfirmation.requiredForReport ? '需要' : '不需要'}确认`)
  lines.push(`- 任何补救：${report.userConfirmation.requiredForRemediation ? '需要' : '不需要'}确认`)
  if (report.userConfirmation.actionsRequiringConfirmation.length > 0) {
    lines.push(`- 需确认动作：${report.userConfirmation.actionsRequiringConfirmation.join(', ')}`)
  }
  lines.push('')
  if (report.notes.length > 0) {
    lines.push('## 说明')
    lines.push('')
    for (const note of report.notes) lines.push(`- ${note}`)
    lines.push('')
  }
  lines.push(`reportHash: \`${report.reportHash}\``)
  lines.push('')
  return lines.join('\n')
}

async function main(argv) {
  const args = argv.slice(2)
  let json = false
  let failOnGap = false
  let subjectId = 'default'
  let dbPath = null
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--json') json = true
    else if (arg === '--fail-on-gap') failOnGap = true
    else if (arg === '--subject') {
      subjectId = args[index + 1] ?? ''
      index++
    } else if (arg.startsWith('--')) {
      throw new BootstrapGapError('BAD_ARGUMENT', `unknown option: ${arg}`)
    } else {
      dbPath = arg
    }
  }
  dbPath = dbPath ?? join(homedir(), '.dsh', 'life', 'life.db')
  const report = inspectBootstrapGap({ dbPath, subjectId })
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderBootstrapGapReport(report))
  if (failOnGap && report.gap) process.exitCode = 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
