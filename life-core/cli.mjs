#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createHmac, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { LifeStore } from './index.mjs'
import { verifyBackup, verifyBackupManifest, restoreBackup, pruneBackups } from './maintenance.mjs'
import { createLifePackage, verifyLifePackage, HwmAnchorStore } from './backup-hwm.mjs'
import {
  assertDeleteAuthorization, deleteWithInventory, readLedgerEntries, readLifecycleSnapshot,
} from './delete-inventory.mjs'
import { restoreLifePackage } from './restore-package.mjs'
import { WriterLease } from './writer-lease.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { Ledger } from './ledger.mjs'
import { findHabitNoise, byReason, deleteHabitRowsWithTombstone } from './habit-noise.mjs'
import { planAgentCaptureCleanup, applyAgentCaptureCleanup } from './agent-noise.mjs'
import { planMemoryHygiene, applyMemoryHygiene } from './memory-hygiene.mjs'
import { planEpisodeDecay, applyEpisodeDecay } from './episode-decay.mjs'
import { resolveEmotionMemoryBoost, readEmotionMemorySettings } from './emotion-memory.mjs'
import {
  planCandidateAutoReview, runCandidateAutoReview, undoCandidateAutoPromotion,
  normalizeCandidateAutoReviewLevel,
} from './candidate-auto-review.mjs'
import {
  summarizeDiaryBackfill, pruneDeadDiaryRefs, drainDiaryBackfill, createHttpDiaryModel, recordDiaryBackfillAudit,
} from './diary-backfill.mjs'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations, dryRunMigrations, CURRENT_SCHEMA_VERSION } from './migrations.mjs'
import {
  EmbeddingClient, backfillEmbeddings, embeddingStatus, resetEmbeddings, resolveEmbedConfig,
} from './embeddings.mjs'
import { EgressCoverageGate } from './egress-coverage.mjs'
import { ModelBudget, localEmbedRowsRemaining } from './budget.mjs'
import {
  DEFAULT_SLEEP_POLICY, resolveSleepPolicy, readSleepNoticeSeen, markSleepNoticeSeen,
  readSleepState, shouldRunSleep, runSleepSweep, rollbackSleepRun, SleepRollbackError,
} from './sleep.mjs'

const usage = `usage:
  node cli.mjs status <life.db>
  node cli.mjs backup <life.db> <backup.db>
  node cli.mjs verify <backup.db>
  node cli.mjs restore <backup.db> <target.db> --disaster-recovery
      DISASTER RECOVERY ONLY: bypasses C-08 authorization / HWM / tombstone merge.
      Refused unless --disaster-recovery is explicit, a matching signed-ish backup
      manifest proves tombstone_checkpoint.ledger_seq === 0, and the snapshot has
      no deleted subject. Use restore-package for every normal restore.
  node cli.mjs package <life.db> <out.life> <ledgerSeq> [keyPath]
  node cli.mjs verify-package <out.life> [keyPath]
  node cli.mjs restore-package <package.life> <target.db> --ledger <entries.json> --hwm <anchor.json> --authorization <authRef> --session <sessionRef> --epoch <n> --live <life.db> [--governance <governance.db>] [--key <keyPath>] [--subject <id>] [--guarantee <name>] [--allow-untrusted-anchor] [--targets <target>]...
      --live is the live instance db (its lifecycle epoch must equal --epoch; the
      authorization is validated against the live governance ledger, never the
      request entries; the live instance is superseded after the restore).
  node cli.mjs delete <life.db> <ledger.db> <ledger.hwm> [backup...] [options]
      options: --backup <file> --backup-dir <dir> --log <file> --log-dir <dir>
               --restore <path> --keep <path> --receipt <path> --subject <id> --reason <code>
               --authorization-ref <authRef> --session <sessionRef> --epoch <n> [--governance <governance.db>] [--idempotency-key <key>] [--targets <target>]...
  node cli.mjs prune <backup-dir> [days=14] [--include-plaintext]
      default prunes only *.life (+ *.life.manifest.json); --include-plaintext
      additionally prunes legacy *.db (+ *.sha256) by mtime
  node cli.mjs migrate <life.db> [--to=<n>] [--dry-run] [--key <keyFile>] [--backup-dir <dir>]
      versioned schema migration (NFR-13) under the cross-process WriterLease.
      Without --dry-run an existing database is backed up (encrypted) first:
      the 32-byte key comes from --key, LIFE_BACKUP_KEY or <db dir>/keys/backup.key,
      and the migration is REFUSED (MIGRATION_BACKUP_KEY_MISSING) when none exists.
      --to defaults to the current schema version (${CURRENT_SCHEMA_VERSION}); --dry-run
      migrates a /tmp copy and never writes the source database.
  node cli.mjs embed <life.db> --status
      read-only semantic-index health (configured model/dim, meta, total/embedded/fresh,
      coverage, status, last error, local embed budget). Loopback-only URL.
  node cli.mjs embed <life.db> --backfill [--limit=n] [--dry-run]
      embed canonical rows under the WriterLease + active lifecycle (bounded by
      LIFE_EMBED_MAX_ROWS_PER_DAY, 1 row reserved for query vectorization);
      starts with status=rebuilding and switches model/dim to ready in one transaction
      only when coverage is complete. --dry-run plans without writing/embedding.
  node cli.mjs reindex <life.db> --category=fts|embeddings|all [--dry-run]
      rebuild derived indexes under the WriterLease + active lifecycle. fts rebuilds
      episodes_fts/episodes_fts_tokens/memory_entries_fts; embeddings clears derived
      vectors, sets rebuild_required and re-embeds (same daily row cap).
  node cli.mjs sleep <life.db> --dry-run [--now=ms] [--subject <id>]
      quiet-organize ("安静整理") plan only: replay + deterministic merge + gates
      statistics. Zero writes, zero model calls.
  node cli.mjs sleep <life.db> --run [--now=ms] [--trigger=owner] [--notice-seen]
      run one quiet-organize sweep under the WriterLease + active lifecycle. The
      unread notice gate becomes skipped_notice; budget/daily-run-key gates still
      apply. This CLI has no cloud model port: the abstract stage is skipped here
      (the DSH capture scheduler owns the model call).
  node cli.mjs sleep <life.db> --rollback <runId> --authorization-ref <authRef>
      --session <sessionRef> --epoch <n> [--governance <governance.db>]
      [--ledger <ledger.db>] [--hwm <ledger.hwm>] [--idempotency-key <key>]
      [--targets <target>]... [--now=ms]
      C-08 owner rollback of one applied quiet-organize run: old ids are restored
      only when their version still matches the preimage (otherwise conflicts[]
      and a non-zero exit), new ids become tombstones (ledger + HWM + audit).
  node cli.mjs habits-noise <life.db> --dry-run | --apply --ledger <ledger.db> --hwm <ledger.hwm> [--subject <id>]
  node cli.mjs agent-noise <life.db> --dry-run | --apply [--subject <id>]
  node cli.mjs diary-backfill <life.db> --dry-run | --drain [--max n] [--prune-refs] [--model-url URL] [--model-key KEY] [--model-name NAME]
  node cli.mjs candidate-auto-review <life.db> --level off|A|AB [--apply] [--undo <candidateId>] [--subject id] [--now ms]
  node cli.mjs episode-decay <life.db> --dry-run | --apply [--days n] [--subject <id>] [--now ms] [--emotion-boost | --no-emotion-boost]
      v2.17.0: today-first plan + backlog drain; --drain needs a diary model (or LIFE_DIARY_MODEL_URL/KEY/NAME).
      clean subagent-session capture noise: sessions whose first episode starts with
      "Agent lead sent a message" or is a tool message get their episodes soft-deleted
      (+FTS), derived candidates and source envelopes removed, count-only audit.
      PR-1 one-off cleanup of noise habit rows (cue/action stopword, <2 chars,
      numeric or symbol). --dry-run is read-only (opens the db readOnly and
      prints counts + habit ids + reason codes only). --apply takes the writer
      lease, requires existing --ledger/--hwm, writes the tombstone FIRST,
      deletes the exact ids in one transaction, then audits counts only.
  node cli.mjs --help`

/** One-line next step appended to C-08 / binding refusals (message only; code/exit unchanged). */
const C08_NEXT_STEP = 'next: get an owner authorization (GovernanceLedger.createOwnerAuthorization → authorizationId) whose grantorSessionRef/grantorEpoch match this execution, pass it as --authorization-ref, and use the live lifecycle epoch (SELECT epoch FROM lifecycle_states WHERE subject_id=<id>; usually 1 before the first restore) for --session/--epoch.'

/** 参数 / 用法错误（退出码 2）；与运行时失败（退出码 1）区分。 */
class CliError extends Error {
  constructor(code, message, exitCode = 2) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.exitCode = exitCode
  }
}

// FR-02 / task-57 cross-process single-writer guard for CLI mutations. Delete,
// restore/restore-package, backup and package take a DB-backed WriterLease
// (writer_lease row in the target life.db) before touching the database, so a
// CLI invocation cannot run while capture/UI (or another CLI) is the active
// writer. The lease is released/closed in a finally block on success and
// failure. Operations that create a brand-new target DB (restore forms) lease
// a sibling `<target>.writer-lease.db` sidecar because the target must not
// exist yet; that sidecar is removed afterwards. Reads (status/verify/
// verify-package) never take the lease.
function envLeaseInt(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) return fallback
  return Math.floor(n)
}
// Env overrides exist for tests/ops: a bounded wait keeps a CLI invocation
// from hanging indefinitely behind a long capture encode job.
const LEASE_WAIT_MS = envLeaseInt('LIFE_CLI_LEASE_WAIT_MS', 5000, { allowZero: true })
const LEASE_TTL_MS = envLeaseInt('LIFE_CLI_LEASE_TTL_MS', 15000)
const LEASE_BUSY_TIMEOUT_MS = envLeaseInt('LIFE_CLI_LEASE_BUSY_TIMEOUT_MS', 5000)
const LEASE_LOSS_CODES = new Set(['OLD_EPOCH', 'EPOCH_MISMATCH', 'LEASE_EXPIRED', 'LEASE_LOST', 'LEASE_HELD', 'BUSY'])

function cleanupLeaseSidecar(sidecarPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try { rmSync(`${sidecarPath}${suffix}`, { force: true }) } catch {}
  }
}

function cleanupOrphanWal(dbPath) {
  if (existsSync(dbPath)) return
  for (const suffix of ['-wal', '-shm']) {
    try { rmSync(`${dbPath}${suffix}`, { force: true }) } catch {}
  }
}

function leaseCliError(error, targetPath) {
  const raw = error && typeof error.code === 'string' ? error.code : 'ERROR'
  const code = raw === 'LEASE_HELD' || raw === 'BUSY'
    ? 'WRITER_LEASE_BUSY'
    : raw === 'OLD_EPOCH'
      ? 'WRITER_LEASE_OLD_EPOCH'
      : raw === 'LEASE_EXPIRED'
        ? 'WRITER_LEASE_EXPIRED'
        : raw === 'LEASE_LOST'
          ? 'WRITER_LEASE_LOST'
          : 'WRITER_LEASE_FAILED'
  return new CliError(code, `writer lease unavailable for ${targetPath}: ${error?.message ?? error}`, 1)
}

/** Run `fn` while holding the cross-process writer lease on targetPath. */
async function withWriterLease({ targetPath, label, sidecar = false, waitMs = LEASE_WAIT_MS, ttlMs = LEASE_TTL_MS }, fn) {
  const leasePath = sidecar ? `${targetPath}.writer-lease.db` : targetPath
  let lease = null
  try {
    lease = new WriterLease(leasePath, {
      holder: `life-cli:${process.pid}:${label}`,
      ttlMs,
      busyTimeoutMs: LEASE_BUSY_TIMEOUT_MS,
    })
    await lease.acquire({ waitMs, ttlMs, autoRenew: true, renewIntervalMs: Math.max(50, Math.floor(ttlMs / 3)) })
  } catch (error) {
    try { lease?.close() } catch {}
    // Do NOT delete the sidecar here: a LEASE_HELD failure means another
    // process owns that sidecar lease, and removing its DB would break fencing.
    throw leaseCliError(error, targetPath)
  }
  try {
    return await fn(lease)
  } catch (error) {
    if (error instanceof Error && LEASE_LOSS_CODES.has(error.code)) throw leaseCliError(error, targetPath)
    throw error
  } finally {
    try { lease.close() } catch {}
    if (sidecar) cleanupLeaseSidecar(leasePath)
    else cleanupOrphanWal(targetPath)
  }
}

const OPTION_SPECS = {
  'habits-noise': {
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--apply': { key: 'apply', kind: 'flag' },
    '--ledger': { key: 'ledgerPath', kind: 'single' },
    '--hwm': { key: 'hwmPath', kind: 'single' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
  },
  'agent-noise': {
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--apply': { key: 'apply', kind: 'flag' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
  },
  'diary-backfill': {
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--drain': { key: 'drain', kind: 'flag' },
    '--prune-refs': { key: 'pruneRefs', kind: 'flag' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
    '--max': { key: 'max', kind: 'single' },
    '--backup-dir': { key: 'backupDir', kind: 'single' },
    '--model-url': { key: 'modelUrl', kind: 'single' },
    '--model-key': { key: 'modelKey', kind: 'single' },
    '--model-name': { key: 'modelName', kind: 'single' },
  },
  'memory-hygiene': {
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--apply': { key: 'apply', kind: 'flag' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
    '--backup-dir': { key: 'backupDir', kind: 'single' },
  },
  'candidate-auto-review': {
    '--level': { key: 'level', kind: 'single' },
    '--apply': { key: 'apply', kind: 'flag' },
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--undo': { key: 'undo', kind: 'single' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
    '--backup-dir': { key: 'backupDir', kind: 'single' },
  },
  'episode-decay': {
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--apply': { key: 'apply', kind: 'flag' },
    '--days': { key: 'days', kind: 'single' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
    '--backup-dir': { key: 'backupDir', kind: 'single' },
    '--emotion-boost': { key: 'emotionBoost', kind: 'flag' },
    '--no-emotion-boost': { key: 'noEmotionBoost', kind: 'flag' },
  },
  restore: {
    '--disaster-recovery': { key: 'disasterRecovery', kind: 'flag' },
    '--tombstone-ledger': { key: 'tombstoneLedgerPath', kind: 'single' },
    '--tombstone-hwm': { key: 'tombstoneHwmPath', kind: 'single' },
    '--tombstone-ledger-lost': { key: 'tombstoneLedgerLost', kind: 'flag' },
  },
  delete: {
    '--backup': { key: 'backupPaths', kind: 'multi' },
    '--backup-dir': { key: 'backupDirs', kind: 'multi' },
    '--log': { key: 'logPaths', kind: 'multi' },
    '--log-dir': { key: 'logDirs', kind: 'multi' },
    '--restore': { key: 'restorePaths', kind: 'multi' },
    '--keep': { key: 'keepPaths', kind: 'multi' },
    '--receipt': { key: 'receiptPath', kind: 'single' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--reason': { key: 'reason', kind: 'single' },
    '--authorization-ref': { key: 'authorizationRef', kind: 'single' },
    '--authorization': { key: 'authorizationRef', kind: 'single' },
    '--session': { key: 'sessionRef', kind: 'single' },
    '--session-ref': { key: 'sessionRef', kind: 'single' },
    '--epoch': { key: 'epoch', kind: 'single' },
    '--governance': { key: 'governancePath', kind: 'single' },
    '--idempotency-key': { key: 'idempotencyKey', kind: 'single' },
    '--targets': { key: 'targets', kind: 'multi' },
  },
  'restore-package': {
    '--ledger': { key: 'ledgerPath', kind: 'single' },
    '--hwm': { key: 'hwmPath', kind: 'single' },
    '--authorization': { key: 'authorizationRef', kind: 'single' },
    '--authorization-ref': { key: 'authorizationRef', kind: 'single' },
    '--key': { key: 'keyPath', kind: 'single' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--guarantee': { key: 'guarantee', kind: 'single' },
    '--session': { key: 'sessionRef', kind: 'single' },
    '--session-ref': { key: 'sessionRef', kind: 'single' },
    '--epoch': { key: 'epoch', kind: 'single' },
    '--live': { key: 'livePath', kind: 'single' },
    '--live-db': { key: 'livePath', kind: 'single' },
    '--governance': { key: 'governancePath', kind: 'single' },
    '--allow-untrusted-anchor': { key: 'allowUntrustedAnchor', kind: 'flag' },
    '--targets': { key: 'targets', kind: 'multi' },
  },
  migrate: {
    '--to': { key: 'targetVersion', kind: 'single' },
    '--target': { key: 'targetVersion', kind: 'single' },
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--key': { key: 'keyPath', kind: 'single' },
    '--backup-key': { key: 'keyPath', kind: 'single' },
    '--backup-dir': { key: 'backupDir', kind: 'single' },
  },
  embed: {
    '--status': { key: 'status', kind: 'flag' },
    '--backfill': { key: 'backfill', kind: 'flag' },
    '--limit': { key: 'limit', kind: 'single' },
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--json': { key: 'json', kind: 'flag' },
    '--url': { key: 'url', kind: 'single' },
    '--model': { key: 'model', kind: 'single' },
    '--dim': { key: 'dim', kind: 'single' },
  },
  reindex: {
    '--category': { key: 'category', kind: 'single' },
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--json': { key: 'json', kind: 'flag' },
    '--url': { key: 'url', kind: 'single' },
    '--model': { key: 'model', kind: 'single' },
    '--dim': { key: 'dim', kind: 'single' },
  },
  sleep: {
    '--dry-run': { key: 'dryRun', kind: 'flag' },
    '--run': { key: 'run', kind: 'flag' },
    '--rollback': { key: 'rollback', kind: 'single' },
    '--now': { key: 'now', kind: 'single' },
    '--trigger': { key: 'trigger', kind: 'single' },
    '--subject': { key: 'subjectId', kind: 'single' },
    '--authorization-ref': { key: 'authorizationRef', kind: 'single' },
    '--authorization': { key: 'authorizationRef', kind: 'single' },
    '--session': { key: 'sessionRef', kind: 'single' },
    '--session-ref': { key: 'sessionRef', kind: 'single' },
    '--epoch': { key: 'epoch', kind: 'single' },
    '--governance': { key: 'governancePath', kind: 'single' },
    '--ledger': { key: 'ledgerPath', kind: 'single' },
    '--hwm': { key: 'hwmPath', kind: 'single' },
    '--idempotency-key': { key: 'idempotencyKey', kind: 'single' },
    '--targets': { key: 'targets', kind: 'multi' },
    '--state-dir': { key: 'stateDir', kind: 'single' },
    '--notice-seen': { key: 'noticeSeen', kind: 'flag' },
  },
}

/** 解析位置参数与 --flag value / --flag=value；未知选项与缺值一律报错（fail-closed）。 */
function parseCommandArgs(cmd, rawArgs) {
  const spec = OPTION_SPECS[cmd] ?? {}
  const positionals = []
  const options = {}
  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]
    if (token === '--') { positionals.push(...rawArgs.slice(i + 1)); break }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      const name = eq === -1 ? token : token.slice(0, eq)
      const entry = spec[name]
      if (!entry) throw new CliError('CLI_USAGE', `unknown option for ${cmd}: ${name} (see --help)`)
      if (entry.kind === 'flag') {
        if (eq !== -1) {
          const flagValue = token.slice(eq + 1)
          if (flagValue !== 'true' && flagValue !== 'false') {
            throw new CliError('CLI_USAGE', `option ${name} only accepts true/false`)
          }
          options[entry.key] = flagValue === 'true'
        } else {
          options[entry.key] = true
        }
        continue
      }
      let value
      if (eq !== -1) {
        value = token.slice(eq + 1)
      } else {
        value = rawArgs[i + 1]
        if (value === undefined || value.startsWith('--')) {
          throw new CliError('CLI_USAGE', `option ${name} requires a value`)
        }
        i += 1
      }
      if (value.length === 0) throw new CliError('CLI_USAGE', `option ${name} requires a non-empty value`)
      if (entry.kind === 'multi') {
        ;(options[entry.key] ??= []).push(value)
      } else {
        if (options[entry.key] !== undefined) {
          throw new CliError('CLI_USAGE', `option ${name} may only be given once`)
        }
        options[entry.key] = value
      }
    } else {
      positionals.push(token)
    }
  }
  return { positionals, options }
}

/** 读取 backup.key 并派生 package/restore 使用的加密/签名 key（与 package 命令一致）。 */
function loadKeys(keyPath) {
  const resolved = keyPath ?? `${homedir()}/.dsh/life/keys/backup.key`
  if (!existsSync(resolved)) {
    throw new CliError('KEY_MISSING', `backup key not found: ${resolved}`, 1)
  }
  const key = readFileSync(resolved)
  if (key.length === 0) throw new CliError('KEY_INVALID', `backup key is empty: ${resolved}`, 1)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  return { keyPath: resolved, encryptionKey: key, signingKey }
}

/** 读取 restore-package 的治理账本链（JSON 数组，或 { entries: [...] }）。 */
function readLedgerEntriesFile(path) {
  if (!existsSync(path)) {
    throw new CliError('LEDGER_UNREADABLE', `governance ledger entries file not found: ${path}`, 1)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new CliError('LEDGER_UNREADABLE', `governance ledger entries file is not valid JSON: ${path}`, 1)
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.entries) ? parsed.entries : null)
  if (entries === null) {
    throw new CliError('LEDGER_UNREADABLE', 'governance ledger entries file must contain a JSON array of hash-chained entries', 1)
  }
  if (entries.length === 0) {
    throw new CliError('LEDGER_UNREADABLE', 'governance ledger entries file is empty; restore refused', 1)
  }
  return entries
}

/**
 * S3: the plaintext `restore` is a DISASTER-RECOVERY ONLY path. It has no
 * C-08 authorization and no HWM/tombstone merge, so it is refused unless:
 *   - `--disaster-recovery` is explicit;
 *   - the backup manifest exists, verifies, and proves tombstone_checkpoint
 *     ledger_seq === 0 and a non-deleted lifecycle;
 *   - the snapshot has no deleted subject;
 *   - the tombstone ledger is either present and empty, or the operator
 *     explicitly asserts it was lost (`--tombstone-ledger-lost`).
 * Any tombstone row at all refuses the restore (a plaintext copy could revive
 * deleted content). Normal restores must use `restore-package`.
 */
function assertDisasterRecoveryAllowed(backupPath, options) {
  if (!existsSync(backupPath)) {
    throw new CliError('BACKUP_MISSING', `backup missing: ${backupPath}`, 1)
  }
  const manifestPath = `${backupPath}.manifest.json`
  if (!existsSync(manifestPath)) {
    throw new CliError(
      'RESTORE_TOMBSTONE_CHECKPOINT_UNVERIFIED',
      `disaster recovery requires the backup manifest at ${manifestPath} to prove no tombstone checkpoint was crossed; use restore-package for a normal restore`,
      1,
    )
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new CliError('RESTORE_TOMBSTONE_CHECKPOINT_UNVERIFIED', `backup manifest is not valid JSON: ${manifestPath}`, 1)
  }
  const checkpoint = manifest?.tombstone_checkpoint
  if (!checkpoint || !Number.isSafeInteger(checkpoint.ledger_seq) || checkpoint.ledger_seq < 0) {
    throw new CliError('RESTORE_TOMBSTONE_CHECKPOINT_UNVERIFIED', 'backup manifest has no valid tombstone_checkpoint; disaster recovery refused', 1)
  }
  if (checkpoint.ledger_seq > 0) {
    throw new CliError(
      'RESTORE_TOMBSTONES_PRESENT',
      `backup manifest records a tombstone checkpoint (ledger_seq=${checkpoint.ledger_seq}); a plaintext restore could revive deleted content and is refused — use restore-package`,
      1,
    )
  }
  if (manifest?.lifecycle?.state === 'deleted') {
    throw new CliError('RESTORE_SUBJECT_DELETED', 'backup manifest lifecycle is deleted; disaster recovery refused', 1)
  }
  try {
    verifyBackupManifest(backupPath)
  } catch (error) {
    throw new CliError('BACKUP_MANIFEST_INVALID', `backup manifest verification failed: ${error?.message ?? error}`, 1)
  }

  let db
  try {
    db = new DatabaseSync(backupPath, { readOnly: true })
  } catch (error) {
    throw new CliError('BACKUP_UNREADABLE', `cannot open backup for tombstone inspection: ${error?.message ?? error}`, 1)
  }
  try {
    let deletedSubjects
    try {
      deletedSubjects = db.prepare("SELECT COUNT(*) AS n FROM lifecycle_states WHERE state = 'deleted'").get().n
    } catch (error) {
      throw new CliError('RESTORE_TOMBSTONE_CHECKPOINT_UNVERIFIED', `cannot inspect backup lifecycle_states: ${error?.message ?? error}`, 1)
    }
    if (deletedSubjects > 0) {
      throw new CliError('RESTORE_SUBJECT_DELETED', `backup contains ${deletedSubjects} deleted subject lifecycle row(s); a plaintext restore would revive deleted data and is refused — use restore-package`, 1)
    }
  } finally {
    try { db.close() } catch {}
  }

  const explicitLedger = options.tombstoneLedgerPath ?? null
  const ledgerPath = explicitLedger ?? join(dirname(resolve(backupPath)), 'ledger.db')
  const hwmPath = options.tombstoneHwmPath ?? `${ledgerPath}.hwm`
  if (!existsSync(ledgerPath)) {
    if (explicitLedger !== null) {
      throw new CliError('TOMBSTONE_LEDGER_UNREADABLE', `tombstone ledger not found: ${ledgerPath}; disaster recovery refused`, 1)
    }
    if (options.tombstoneLedgerLost !== true) {
      throw new CliError(
        'RESTORE_TOMBSTONE_LEDGER_REQUIRED',
        `no tombstone ledger found at ${ledgerPath}; pass --tombstone-ledger <ledger.db> (and --tombstone-hwm) so deletions can be checked, or --tombstone-ledger-lost to assert the deletion ledger itself was lost`,
        1,
      )
    }
    return
  }
  if (options.tombstoneLedgerLost === true) {
    throw new CliError('CLI_USAGE', '--tombstone-ledger-lost cannot be combined with an existing tombstone ledger', 2)
  }
  let entries
  try {
    entries = readLedgerEntries({ ledgerPath, hwmPath })
  } catch (error) {
    throw new CliError(error?.code ?? 'TOMBSTONE_LEDGER_UNREADABLE', `tombstone ledger is unreadable/inconsistent (${ledgerPath}): ${error?.message ?? error}; disaster recovery refused`, 1)
  }
  if (entries.length > 0) {
    throw new CliError(
      'RESTORE_TOMBSTONES_PRESENT',
      `tombstone ledger has ${entries.length} deletion event(s); a plaintext restore could revive deleted content and is refused — use restore-package (C-08 + HWM + tombstone merge)`,
      1,
    )
  }
}

async function handleDelete(args) {
  const { positionals, options } = parseCommandArgs('delete', args)
  const [db, ledger, hwm, ...positionalBackups] = positionals
  if (!db || !ledger || !hwm) {
    throw new CliError('CLI_MISSING_ARGS', 'delete requires <life.db> <ledger.db> <ledger.hwm> [backup...] (see --help)')
  }
  const missing = []
  if (!options.authorizationRef) missing.push('--authorization-ref <authRef>')
  if (!options.sessionRef) missing.push('--session <sessionRef>')
  if (options.epoch === undefined) missing.push('--epoch <n>')
  if (missing.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', `delete is fail-closed; missing required C-08 binding option(s): ${missing.join(', ')}. ${C08_NEXT_STEP}`)
  }
  const epoch = Number(options.epoch)
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new CliError('CLI_USAGE', `--epoch must be a non-negative integer. ${C08_NEXT_STEP}`)
  }
  // C-08: verify the owner authorization against the governance ledger before
  // any file is touched. Default ledger: governance.db next to life.db (the
  // same location the UI and capture use).
  const governancePath = options.governancePath ?? join(dirname(resolve(db)), 'governance.db')
  if (!existsSync(governancePath)) {
    throw new CliError('GOVERNANCE_LEDGER_MISSING', `governance ledger not found: ${governancePath}; delete needs owner authorization and is refused`, 1)
  }
  let governance
  try {
    governance = new GovernanceLedger(governancePath)
  } catch (error) {
    throw new CliError('GOVERNANCE_LEDGER_UNREADABLE', `governance ledger unavailable at ${governancePath}: ${error?.message ?? error}`, 1)
  }
  const subjectId = options.subjectId ?? 'default'
  // S1: read the live lifecycle epoch from the database being deleted. The
  // request epoch and the authorization's grantor epoch must both equal it.
  let liveLifecycle
  try {
    liveLifecycle = readLifecycleSnapshot(db, subjectId)
  } catch (error) {
    try { governance.close() } catch {}
    throw new CliError(error?.code ?? 'DELETE_LIFECYCLE_UNAVAILABLE', `${error?.message ?? error} (${C08_NEXT_STEP})`, 1)
  }
  const requestTargets = options.targets ?? null
  const authorizationOptions = {
    dbPath: db,
    liveLifecycle,
    authorizationValidator: governance,
    authorizationRef: options.authorizationRef,
    sessionRef: options.sessionRef,
    epoch,
    scope: { action: 'deleted' },
    targets: requestTargets,
    idempotencyKey: options.idempotencyKey ?? null,
    subjectId,
  }
  // Fail closed before the writer lease or any file operation if the
  // authorization is not valid for this execution context.
  try {
    assertDeleteAuthorization({ ...authorizationOptions, now: () => Date.now() })
  } catch (error) {
    try { governance.close() } catch {}
    throw new CliError(error?.code ?? 'DELETE_AUTHORIZATION_INVALID', `${error?.message ?? String(error)} (${C08_NEXT_STEP})`, 1)
  }
  // 严格入口 deleteWithInventory：回执 ok=false 时抛错（错误对象带 receipt），不再静默返回。
  const runDelete = () => deleteWithInventory({
    dbPath: db,
    ledgerPath: ledger,
    hwmPath: hwm,
    backupPaths: [...positionalBackups, ...(options.backupPaths ?? [])],
    backupDirs: options.backupDirs,
    logPaths: options.logPaths,
    logDirs: options.logDirs,
    restorePaths: options.restorePaths,
    keepPaths: options.keepPaths,
    receiptPath: options.receiptPath,
    subjectId,
    reason: options.reason ?? 'life-cli-user-delete',
    liveLifecycle,
    authorizationRef: options.authorizationRef,
    sessionRef: options.sessionRef,
    epoch,
    scope: { action: 'deleted' },
    targets: requestTargets,
    idempotencyKey: options.idempotencyKey ?? null,
    authorizationValidator: governance,
  })
  try {
    // Fence the delete behind the target life.db's writer lease so it cannot run
    // while capture/UI (or another CLI) holds the active writer role.
    const receipt = existsSync(db)
      ? await withWriterLease({ targetPath: db, label: 'delete' }, runDelete)
      : runDelete()
    console.log(JSON.stringify(receipt, null, 2))
  } finally {
    try { governance.close() } catch {}
  }
}

async function handleRestorePackage(args) {
  const { positionals, options } = parseCommandArgs('restore-package', args)
  const [packagePath, targetPath, ...extra] = positionals
  if (!packagePath || !targetPath || extra.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', 'restore-package requires exactly <package.life> <target.db> (see --help)')
  }
  const missing = []
  if (!options.ledgerPath) missing.push('--ledger <entries.json>')
  if (!options.hwmPath) missing.push('--hwm <anchor.json>')
  if (!options.authorizationRef) missing.push('--authorization <authRef>')
  if (!options.sessionRef) missing.push('--session <sessionRef>')
  if (options.epoch === undefined) missing.push('--epoch <n>')
  if (!options.livePath) missing.push('--live <life.db>')
  if (missing.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', `restore-package is fail-closed; missing required option(s): ${missing.join(', ')}. ${C08_NEXT_STEP} Generate the entries/anchor pair from the governance ledger with governance-chain-export (writeGovernanceChainExport → --ledger/--hwm).`)
  }
  const epoch = Number(options.epoch)
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new CliError('CLI_USAGE', `--epoch must be a non-negative integer. ${C08_NEXT_STEP}`)
  }
  const entries = readLedgerEntriesFile(options.ledgerPath)
  const { encryptionKey, signingKey } = loadKeys(options.keyPath)
  const guarantee = options.guarantee ?? 'file'
  const anchorStore = new HwmAnchorStore(options.hwmPath, { signingKey, guarantee })
  if (!anchorStore.exists()) {
    throw new CliError('HWM_MISSING', `high-water anchor missing: ${options.hwmPath}; restore refused. next: export the governance ledger with governance-chain-export (writeGovernanceChainExport → anchorPath) and pass that file as --hwm.`, 1)
  }
  const subjectId = options.subjectId ?? 'default'
  // S2/S3: authorization is validated against the LIVE governance ledger and
  // bound to the LIVE lifecycle epoch. The request entries/anchor remain only
  // inputs to the chain/HWM/tombstone checks.
  let liveLifecycle
  try {
    liveLifecycle = readLifecycleSnapshot(options.livePath, subjectId)
  } catch (error) {
    throw new CliError(error?.code ?? 'RESTORE_LIVE_LIFECYCLE_MISSING', `${error?.message ?? error} (${C08_NEXT_STEP})`, 1)
  }
  const governancePath = options.governancePath ?? join(dirname(resolve(options.livePath)), 'governance.db')
  if (!existsSync(governancePath)) {
    throw new CliError('GOVERNANCE_LEDGER_MISSING', `governance ledger not found: ${governancePath}; restore requires the live governance ledger and is refused`, 1)
  }
  let governance
  try {
    governance = new GovernanceLedger(governancePath)
  } catch (error) {
    throw new CliError('GOVERNANCE_LEDGER_UNREADABLE', `governance ledger unavailable at ${governancePath}: ${error?.message ?? error}`, 1)
  }
  let liveStore
  try {
    liveStore = new LifeStore(options.livePath)
  } catch (error) {
    try { governance.close() } catch {}
    throw new CliError('LIVE_STORE_UNREADABLE', `live instance unreadable at ${options.livePath}: ${error?.message ?? error}`, 1)
  }
  const runRestore = () => restoreLifePackage({
    packagePath,
    targetPath,
    encryptionKey,
    signingKey,
    entries,
    anchorStore,
    anchorGuarantee: guarantee,
    expectedSubjectId: subjectId,
    authorizationRef: options.authorizationRef,
    sessionRef: options.sessionRef,
    epoch,
    authorizationValidator: governance,
    liveEpoch: liveLifecycle.epoch,
    liveState: liveLifecycle.state,
    previousInstanceStore: liveStore,
    targets: options.targets ?? null,
    allowUntrustedAnchor: options.allowUntrustedAnchor === true,
  })
  try {
    // A restore target must not exist yet, so concurrent restores to the same
    // target serialize through a sibling sidecar lease DB (removed afterwards).
    // The live instance is fenced by its own writer lease because the restore
    // supersedes it (rotates its write authority).
    const runWithTargetLease = () => (existsSync(dirname(resolve(targetPath)))
      ? withWriterLease({ targetPath, label: 'restore-package', sidecar: true }, runRestore)
      : runRestore())
    const result = await withWriterLease(
      { targetPath: options.livePath, label: 'restore-package-live' },
      runWithTargetLease,
    )
    console.log(JSON.stringify(result, null, 2))
  } finally {
    try { liveStore.close() } catch {}
    try { governance.close() } catch {}
  }
}

/**
 * `migrate <life.db> [--to=n] [--dry-run] [--key <file>] [--backup-dir <dir>]`
 *
 * Runs the versioned migration runner (NFR-13) on the live database under the
 * cross-process WriterLease. An existing database that needs an upgrade is
 * backed up encrypted BEFORE any DDL; a missing 32-byte key is a hard refusal
 * (the runner throws MIGRATION_BACKUP_KEY_MISSING — fail closed, nothing is
 * migrated). `--dry-run` delegates to `dryRunMigrations` (/tmp copy, zero
 * writes to the source, no key required). No existing command changes meaning.
 */
async function handleMigrate(args) {
  const parsed = parseCommandArgs('migrate', args)
  const [dbPath, ...extra] = parsed.positionals
  if (!dbPath || extra.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', 'migrate requires exactly <life.db> [--to=<n>] [--dry-run] [--key <keyFile>] [--backup-dir <dir>]')
  }
  const dbAbs = resolve(dbPath)
  if (!existsSync(dbAbs)) throw new CliError('CLI_DB_NOT_FOUND', `migrate: database not found: ${dbAbs}`, 1)
  let targetVersion
  if (parsed.options.targetVersion !== undefined) {
    targetVersion = Number(parsed.options.targetVersion)
    if (!Number.isInteger(targetVersion) || targetVersion < 1 || targetVersion > CURRENT_SCHEMA_VERSION) {
      throw new CliError('CLI_USAGE', `migrate: --to must be an integer 1..${CURRENT_SCHEMA_VERSION}, got ${parsed.options.targetVersion}`, 2)
    }
  }
  const baseOptions = {
    dbPath: dbAbs,
    ...(targetVersion === undefined ? {} : { targetVersion }),
    ...(parsed.options.backupDir ? { backupDir: resolve(parsed.options.backupDir) } : {}),
  }
  if (parsed.options.dryRun === true) {
    // The dry-run migrates a /tmp copy; the source is never opened for writing
    // and no encrypted backup (hence no key) is needed.
    const report = dryRunMigrations(baseOptions)
    console.log(JSON.stringify(report, null, 2))
    return
  }
  let backupKey
  if (parsed.options.keyPath !== undefined) {
    if (!existsSync(parsed.options.keyPath)) {
      throw new CliError('CLI_BACKUP_KEY_MISSING', `migrate: backup key file not found: ${parsed.options.keyPath}`, 1)
    }
    backupKey = readFileSync(parsed.options.keyPath)
  }
  const report = await withWriterLease({ targetPath: dbAbs, label: 'migrate' }, (lease) => runMigrations({
    ...baseOptions,
    lease,
    ...(backupKey === undefined ? {} : { backupKey }),
  }))
  console.log(JSON.stringify(report, null, 2))
}

/** Lifecycle must be `active` before any index/embedding write. */
function requireActiveLifecycle(dbAbs, subjectId) {
  let snapshot
  try {
    snapshot = readLifecycleSnapshot(dbAbs, subjectId)
  } catch (error) {
    throw new CliError(error?.code ?? 'LIFECYCLE_UNAVAILABLE', `lifecycle check failed: ${error?.message ?? error}`, 1)
  }
  if (snapshot.state !== 'active') {
    throw new CliError('LIFECYCLE_NOT_WRITABLE', `refusing write: lifecycle state is ${snapshot.state} (active required)`, 1)
  }
  return snapshot
}

function embedConfigFromCli(options = {}) {
  const overrides = {}
  if (options.url !== undefined) overrides.url = options.url
  if (options.model !== undefined) overrides.model = options.model
  if (options.dim !== undefined) {
    const dim = Number(options.dim)
    if (!Number.isInteger(dim) || dim <= 0) throw new CliError('CLI_USAGE', `invalid --dim: ${options.dim}`)
    overrides.dim = dim
  }
  return resolveEmbedConfig(process.env, overrides)
}

function assertEmbedConfigUsable(config, label) {
  if (config.error === 'EMBED_NON_LOOPBACK') {
    throw new CliError('EMBED_NON_LOOPBACK', `${label}: LIFE_EMBED_URL must be loopback (127.0.0.1 / ::1 / localhost); non-loopback embedding is refused`, 1)
  }
  if (!config.enabled) throw new CliError('EMBED_DISABLED', `${label}: embedding is disabled (LIFE_EMBED_ENABLED=0)`, 1)
}

/**
 * `embed --status` (read-only, no lease) or `embed --backfill` (WriterLease +
 * active lifecycle, bounded by maxEmbedRowsPerDay with 1 row reserved for
 * foreground query vectorization). The embedding client always goes through
 * the `background_embedding` egress gate (loopback-only, no external egress).
 */
async function handleEmbed(args) {
  const parsed = parseCommandArgs('embed', args)
  const [dbPath, ...extra] = parsed.positionals
  if (!dbPath || extra.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', 'embed requires <life.db> --status | --backfill [--limit=n] [--dry-run]')
  }
  const modeStatus = parsed.options.status === true
  const modeBackfill = parsed.options.backfill === true
  if (modeStatus === modeBackfill) {
    throw new CliError('CLI_USAGE', 'embed requires exactly one of --status or --backfill')
  }
  const dbAbs = resolve(dbPath)
  if (!existsSync(dbAbs)) throw new CliError('CLI_DB_NOT_FOUND', `embed: database not found: ${dbAbs}`, 1)
  const subjectId = parsed.options.subjectId ?? 'default'
  const config = embedConfigFromCli(parsed.options)
  if (config.error === 'EMBED_NON_LOOPBACK') assertEmbedConfigUsable(config, 'embed')

  if (modeStatus) {
    const store = new LifeStore(dbAbs)
    try {
      const status = embeddingStatus(store, { model: config.model, dim: config.dim })
      const budget = new ModelBudget({ root: dirname(dbAbs), env: process.env })
      const local = budget.localUsage('embed')
      console.log(JSON.stringify({
        ok: true,
        db: dbAbs,
        configured: {
          model: config.model, dim: config.dim, url: config.url,
          enabled: config.enabled, maxRowsPerDay: config.maxRowsPerDay,
        },
        ...status,
        budget: { local, remainingForBackfill: localEmbedRowsRemaining(budget, { reserve: 1 }) },
      }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  assertEmbedConfigUsable(config, 'embed --backfill')
  const limitRaw = parsed.options.limit === undefined ? 200 : Number(parsed.options.limit)
  if (!Number.isInteger(limitRaw) || limitRaw < 0) {
    throw new CliError('CLI_USAGE', 'embed --backfill: --limit must be a non-negative integer')
  }
  const budget = new ModelBudget({ root: dirname(dbAbs), env: process.env })
  const remainingBudget = localEmbedRowsRemaining(budget, { reserve: 1 })

  if (parsed.options.dryRun === true) {
    const store = new LifeStore(dbAbs)
    try {
      const status = embeddingStatus(store, { model: config.model, dim: config.dim })
      const pending = Math.max(0, status.total - status.fresh)
      const limit = Math.min(limitRaw, remainingBudget)
      console.log(JSON.stringify({
        ok: true, dryRun: true, db: dbAbs,
        config: { model: config.model, dim: config.dim, url: config.url },
        status,
        total: status.total, fresh: status.fresh, pending,
        limit, budgetRemaining: remainingBudget,
        wouldAttempt: Math.min(limit, pending),
      }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  requireActiveLifecycle(dbAbs, subjectId)
  if (remainingBudget <= 0) {
    console.log(JSON.stringify({
      ok: true, budgetExceeded: true, code: 'EMBED_BUDGET_EXCEEDED', db: dbAbs,
      attempted: 0, embedded: 0, skipped: 0, failed: 0, errors: [],
      budget: { local: budget.localUsage('embed') },
    }, null, 2))
    return
  }
  const limit = Math.min(limitRaw, remainingBudget)
  const egress = new EgressCoverageGate()
  const client = new EmbeddingClient({
    url: config.url, model: config.model, dim: config.dim, timeoutMs: config.timeoutMs, egress,
  })
  const startedAt = Date.now()
  const result = await withWriterLease({ targetPath: dbAbs, label: 'embed' }, async () => {
    const store = new LifeStore(dbAbs)
    try {
      requireActiveLifecycle(dbAbs, subjectId)
      return await backfillEmbeddings(store, {
        client, limit, batchSize: config.batchSize, now: Date.now,
      })
    } finally {
      store.close()
    }
  })
  const ms = Date.now() - startedAt
  const local = result.embedded > 0
    ? budget.recordLocal('embed', { rows: result.embedded, ms })
    : budget.localUsage('embed')
  console.log(JSON.stringify({ ok: true, db: dbAbs, limit, ...result, budget: { local } }, null, 2))
}

/**
 * `reindex --category=fts|embeddings|all` under WriterLease + active
 * lifecycle. fts rebuilds the derived lexical indexes; embeddings clears the
 * derived vectors (status rebuild_required) and re-embeds through the same
 * daily row budget; the identity switch is the single-transaction one from
 * backfillEmbeddings. `--dry-run` plans only.
 */
async function handleReindex(args) {
  const parsed = parseCommandArgs('reindex', args)
  const [dbPath, ...extra] = parsed.positionals
  if (!dbPath || extra.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', 'reindex requires <life.db> --category=fts|embeddings|all')
  }
  const category = String(parsed.options.category ?? '').toLowerCase()
  if (!['fts', 'embeddings', 'all'].includes(category)) {
    throw new CliError('CLI_USAGE', 'reindex: --category must be fts, embeddings or all')
  }
  const dbAbs = resolve(dbPath)
  if (!existsSync(dbAbs)) throw new CliError('CLI_DB_NOT_FOUND', `reindex: database not found: ${dbAbs}`, 1)
  const subjectId = parsed.options.subjectId ?? 'default'
  const wantsEmbed = category === 'embeddings' || category === 'all'
  const config = embedConfigFromCli(parsed.options)
  if (wantsEmbed) assertEmbedConfigUsable(config, 'reindex')
  const budget = new ModelBudget({ root: dirname(dbAbs), env: process.env })
  const remainingBudget = localEmbedRowsRemaining(budget, { reserve: 1 })

  if (parsed.options.dryRun === true) {
    const store = new LifeStore(dbAbs)
    try {
      const out = { ok: true, dryRun: true, db: dbAbs, category }
      if (category === 'fts' || category === 'all') {
        out.fts = {
          episodes: store.count('episodes'),
          entries: store.count('memory_entries'),
          wouldRebuild: ['episodes_fts', 'episodes_fts_tokens', 'memory_entries_fts'],
        }
      }
      if (wantsEmbed) {
        const status = embeddingStatus(store, { model: config.model, dim: config.dim })
        out.embeddings = {
          wouldReset: true, total: status.total, model: config.model, dim: config.dim,
          budgetRemaining: remainingBudget,
        }
      }
      console.log(JSON.stringify(out, null, 2))
    } finally {
      store.close()
    }
    return
  }

  requireActiveLifecycle(dbAbs, subjectId)
  if (wantsEmbed && remainingBudget <= 0) {
    console.log(JSON.stringify({
      ok: true, budgetExceeded: true, code: 'EMBED_BUDGET_EXCEEDED', db: dbAbs, category,
      budget: { local: budget.localUsage('embed') },
    }, null, 2))
    return
  }
  const client = wantsEmbed
    ? new EmbeddingClient({
      url: config.url, model: config.model, dim: config.dim, timeoutMs: config.timeoutMs,
      egress: new EgressCoverageGate(),
    })
    : null
  const startedAt = Date.now()
  const result = await withWriterLease({ targetPath: dbAbs, label: 'reindex' }, async () => {
    const store = new LifeStore(dbAbs)
    try {
      requireActiveLifecycle(dbAbs, subjectId)
      const out = { ok: true, db: dbAbs, category }
      if (category === 'fts' || category === 'all') out.fts = store.rebuildFts()
      if (wantsEmbed) {
        resetEmbeddings(store, { model: config.model, dim: config.dim, now: Date.now() })
        const total = store.listEmbeddableRows().length
        const limit = Math.min(total, remainingBudget)
        const backfill = await backfillEmbeddings(store, {
          client, limit: Math.max(1, limit), batchSize: config.batchSize, now: Date.now,
        })
        out.embeddings = { reset: true, limit, ...backfill }
      }
      return out
    } finally {
      store.close()
    }
  })
  const ms = Date.now() - startedAt
  if (wantsEmbed && result.embeddings) {
    const embedded = result.embeddings.embedded ?? 0
    result.budget = {
      local: embedded > 0
        ? budget.recordLocal('embed', { rows: embedded, ms })
        : budget.localUsage('embed'),
    }
  }
  console.log(JSON.stringify(result, null, 2))
}

/**
 * `sleep --dry-run | --run | --rollback <runId>` (FR-21 quiet organize).
 * Writes go through `withWriterLease` + active lifecycle. The CLI carries no
 * cloud model port: `--run` executes the deterministic stages only (replay,
 * duplicate merge, decay, core gates, receipts); the DSH capture scheduler is
 * the only caller that owns the model adapter. Manual/auto share the same
 * run_key, notice gate, budget and lifecycle gates.
 */
async function handleSleep(args) {
  const parsed = parseCommandArgs('sleep', args)
  const [dbPath, ...extra] = parsed.positionals
  if (!dbPath || extra.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', 'sleep requires <life.db> with --dry-run, --run or --rollback <runId>')
  }
  const options = parsed.options
  const modes = [options.dryRun === true, options.run === true, typeof options.rollback === 'string'].filter(Boolean).length
  if (modes !== 1) throw new CliError('CLI_USAGE', 'sleep requires exactly one of --dry-run, --run or --rollback <runId>')
  const dbAbs = resolve(dbPath)
  if (!existsSync(dbAbs)) throw new CliError('CLI_DB_NOT_FOUND', `sleep: database not found: ${dbAbs}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const nowRaw = options.now === undefined ? Date.now() : Number(options.now)
  if (!Number.isFinite(nowRaw)) throw new CliError('CLI_USAGE', 'sleep: --now must be a finite epoch-millisecond number')
  const now = Math.floor(nowRaw)
  const stateRoot = options.stateDir ?? dirname(dbAbs)
  const policy = resolveSleepPolicy({}, process.env)

  if (options.dryRun === true) {
    requireActiveLifecycle(dbAbs, subjectId)
    const store = new LifeStore(dbAbs)
    try {
      const plan = await runSleepSweep({ store, now }, {
        dryRun: true, now, subjectId, policy, trigger: options.trigger ?? 'timer',
      })
      console.log(JSON.stringify({ ok: true, db: dbAbs, ...plan }, null, 2))
    } finally { store.close() }
    return
  }

  if (options.run === true) {
    const result = await withWriterLease({ targetPath: dbAbs, label: 'sleep-run' }, async (lease) => {
      const store = new LifeStore(dbAbs)
      try {
        requireActiveLifecycle(dbAbs, subjectId)
        const notice = readSleepNoticeSeen(store, subjectId, { root: stateRoot })
        if (options.noticeSeen === true && !notice.seen) {
          markSleepNoticeSeen(store, subjectId, { now, root: stateRoot, actor: 'owner' })
        }
        const noticeSeen = options.noticeSeen === true || notice.seen
        const budget = new ModelBudget({ root: dirname(dbAbs), env: process.env })
        const cached = readSleepState(stateRoot)
        const decision = shouldRunSleep({
          now, state: cached.corrupt ? { corrupt: true } : cached.state, policy,
          lifecycle: store.getLifecycle(subjectId), budget, noticeSeen,
          idleMs: Infinity, trigger: 'owner', subjectId,
        })
        if (!decision.run) {
          const status = decision.reason === 'notice_required' ? 'skipped_notice'
            : decision.reason === 'budget_skip' ? 'skipped_budget' : 'skipped'
          return {
            ok: true, db: dbAbs, status, reason: decision.reason,
            ...(decision.reason === 'notice_required' ? { noticeRequired: true } : {}),
            ...(decision.budget ? { budget: decision.budget } : {}),
            persisted: false,
          }
        }
        const sweep = await runSleepSweep({ store, model: null, budget, now }, {
          now, subjectId, lease, runKey: decision.runKey, trigger: 'owner', policy, stateRoot,
        })
        return {
          ok: sweep.ok, db: dbAbs, status: sweep.status, runId: sweep.runId ?? null,
          runKey: sweep.runKey ?? null, code: sweep.code ?? null,
          ...(sweep.receipt ? { receipt: sweep.parsed } : {}),
        }
      } finally { store.close() }
    })
    console.log(JSON.stringify(result, null, 2))
    if (result && result.code === 'SLEEP_ALREADY_RUNNING') process.exitCode = 1
    return
  }

  // --rollback <runId>: C-08 owner action (fail-closed without a valid grant).
  const runId = options.rollback
  const missing = []
  if (!options.authorizationRef) missing.push('--authorization-ref <authRef>')
  if (!options.sessionRef) missing.push('--session <sessionRef>')
  if (options.epoch === undefined) missing.push('--epoch <n>')
  if (missing.length > 0) {
    throw new CliError('CLI_MISSING_ARGS', `sleep --rollback is fail-closed; missing required C-08 binding option(s): ${missing.join(', ')}. ${C08_NEXT_STEP}`)
  }
  const epoch = Number(options.epoch)
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new CliError('CLI_USAGE', `--epoch must be a non-negative integer. ${C08_NEXT_STEP}`)
  }
  const governancePath = options.governancePath ?? join(dirname(dbAbs), 'governance.db')
  if (!existsSync(governancePath)) {
    throw new CliError('GOVERNANCE_LEDGER_MISSING', `governance ledger not found: ${governancePath}; sleep rollback needs an owner authorization and is refused`, 1)
  }
  let governance
  try {
    governance = new GovernanceLedger(governancePath)
  } catch (error) {
    throw new CliError('GOVERNANCE_LEDGER_UNREADABLE', `governance ledger unavailable at ${governancePath}: ${error?.message ?? error}`, 1)
  }
  try {
    const ledgerPath = options.ledgerPath ?? join(dirname(dbAbs), 'ledger.db')
    const hwmPath = options.hwmPath ?? `${ledgerPath}.hwm`
    const result = await withWriterLease({ targetPath: dbAbs, label: 'sleep-rollback' }, async () => {
      const store = new LifeStore(dbAbs)
      try {
        requireActiveLifecycle(dbAbs, subjectId)
        return rollbackSleepRun(store, runId, {
          actor: 'owner', governance,
          authorizationRef: options.authorizationRef,
          sessionRef: options.sessionRef,
          epoch,
          targets: Array.isArray(options.targets) ? options.targets : [runId],
          idempotencyKey: options.idempotencyKey ?? null,
          ledgerPath, hwmPath, now, subjectId,
        })
      } finally { store.close() }
    })
    console.log(JSON.stringify({ db: dbAbs, ...result }, null, 2))
    if (result && result.ok === false) process.exitCode = 1
  } catch (error) {
    if (error instanceof SleepRollbackError) throw new CliError(error.code, error.message, error.code === 'SLEEP_VERSION_CONFLICT' ? 1 : 1)
    throw error
  } finally {
    try { governance.close() } catch {}
  }
}

async function handleHabitsNoise(args) {
  const { positionals, options } = parseCommandArgs('habits-noise', args)
  const [dbPath] = positionals
  if (!dbPath) {
    throw new CliError('CLI_MISSING_ARGS', 'habits-noise requires <life.db> --dry-run | --apply --ledger <ledger.db> --hwm <ledger.hwm> (see --help)')
  }
  if (Boolean(options.dryRun) === Boolean(options.apply)) {
    throw new CliError('CLI_USAGE', 'habits-noise requires exactly one of --dry-run or --apply', 2)
  }
  if (options.apply === true && (!options.ledgerPath || !options.hwmPath)) {
    throw new CliError('CLI_MISSING_ARGS', 'habits-noise --apply is fail-closed: --ledger <ledger.db> and --hwm <ledger.hwm> are required', 2)
  }
  if (!existsSync(dbPath)) throw new CliError('DB_MISSING', `database not found: ${dbPath}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const now = Number.isFinite(Number(options.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now()

  if (options.dryRun === true) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db.prepare('SELECT id, cue, action FROM habit_patterns WHERE subject_id = ?').all(subjectId)
      const targets = findHabitNoise(rows)
      console.log(JSON.stringify({
        ok: true, mode: 'dry-run', subjectId, matched: targets.length, deleted: 0,
        targets, byReason: byReason(targets),
      }))
    } finally { db.close() }
    return
  }

  const result = await withWriterLease({ targetPath: dbPath, label: 'habits-noise' }, async () => {
    // audit-v200: the ledger/HWM pre-check runs INSIDE the writer lease so the
    // check and the tombstone-first delete cannot be separated by a concurrent
    // writer (TOCTOU). Still fail-closed before opening the db or deleting.
    if (!existsSync(options.ledgerPath) || !existsSync(options.hwmPath)) {
      throw new CliError('HABIT_LEDGER_MISSING', `habits-noise --apply requires existing --ledger and --hwm (${options.ledgerPath}, ${options.hwmPath}); nothing was deleted`, 1)
    }
    // Verify HWM consistency under the lease, before touching habit rows.
    try {
      const probe = new Ledger(options.ledgerPath, options.hwmPath)
      probe.close()
    } catch (error) {
      throw new CliError('HABIT_LEDGER_INVALID', `deletion ledger is unreadable/inconsistent (${options.ledgerPath}): ${error?.message ?? error}; nothing was deleted`, 1)
    }
    const db = new DatabaseSync(dbPath)
    try {
      const rows = db.prepare('SELECT id, cue, action FROM habit_patterns WHERE subject_id = ?').all(subjectId)
      const targets = findHabitNoise(rows)
      if (targets.length === 0) {
        return {
          ok: true, mode: 'apply', deleted: 0, tombstoneSeq: null, auditLogged: false,
          ledger: { ledgerPath: options.ledgerPath, hwmPath: options.hwmPath, hwm: null },
        }
      }
      const ids = targets.map((target) => target.id)
      const removed = deleteHabitRowsWithTombstone({
        db, subjectId, ids,
        ledgerPath: options.ledgerPath, hwmPath: options.hwmPath, now,
        scope: 'habit_noise_cleanup', transaction: true,
        audit: (count) => {
          db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(`audit:${randomUUID()}`, subjectId, 'habit_noise_cleared', JSON.stringify({ count, dryRun: false }), now)
        },
      })
      return {
        ok: true, mode: 'apply', deleted: removed.deleted, tombstoneSeq: removed.tombstoneSeq,
        auditLogged: true,
        ledger: { ledgerPath: options.ledgerPath, hwmPath: options.hwmPath, hwm: removed.tombstoneSeq },
      }
    } finally { db.close() }
  })
  console.log(JSON.stringify(result))
}

async function handleAgentNoise(args) {
  const { positionals, options } = parseCommandArgs('agent-noise', args)
  const [dbPath] = positionals
  if (!dbPath) throw new CliError('CLI_MISSING_ARGS', 'agent-noise requires <life.db> --dry-run | --apply')
  if (Boolean(options.dryRun) === Boolean(options.apply)) {
    throw new CliError('CLI_USAGE', 'agent-noise requires exactly one of --dry-run or --apply', 2)
  }
  if (!existsSync(dbPath)) throw new CliError('DB_MISSING', `database not found: ${dbPath}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const now = Number.isFinite(Number(options.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now()
  if (options.dryRun === true) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const plan = planAgentCaptureCleanup(db, { subjectId })
      console.log(JSON.stringify({ ok: true, mode: 'dry-run', subjectId, ...plan }))
    } finally { db.close() }
    return
  }
  const result = await withWriterLease({ targetPath: dbPath, label: 'agent-noise' }, async () => {
    const store = new LifeStore(dbPath, { backup: false })
    try {
      const removed = applyAgentCaptureCleanup(store, { subjectId, now })
      return { ok: true, mode: 'apply', subjectId, ...removed }
    } finally { store.close() }
  })
  console.log(JSON.stringify(result))
}

async function handleDiaryBackfill(args) {
  const { positionals, options } = parseCommandArgs('diary-backfill', args)
  const [dbPath] = positionals
  if (!dbPath) throw new CliError('CLI_MISSING_ARGS', 'diary-backfill requires <life.db> --dry-run | --drain')
  if (Boolean(options.dryRun) === Boolean(options.drain)) {
    throw new CliError('CLI_USAGE', 'diary-backfill requires exactly one of --dry-run or --drain', 2)
  }
  if (!existsSync(dbPath)) throw new CliError('DB_MISSING', `database not found: ${dbPath}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const now = Number.isFinite(Number(options.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now()
  if (options.dryRun === true) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const summary = summarizeDiaryBackfill(db, { subjectId, now })
      const prune = pruneDeadDiaryRefs(db, { subjectId, dryRun: true, now })
      console.log(JSON.stringify({ ok: true, mode: 'dry-run', subjectId, ...summary, deadRefPrune: prune }))
    } finally { db.close() }
    return
  }
  const modelUrl = options.modelUrl ?? process.env.LIFE_DIARY_MODEL_URL
  const modelKey = options.modelKey ?? process.env.LIFE_DIARY_MODEL_KEY
  const modelName = options.modelName ?? process.env.LIFE_DIARY_MODEL_NAME ?? 'deepseek-v4.1-flash-1214'
  if (!modelUrl || !modelKey) {
    throw new CliError('CLI_USAGE', 'diary-backfill --drain needs a diary model: --model-url/--model-key or LIFE_DIARY_MODEL_URL/LIFE_DIARY_MODEL_KEY', 2)
  }
  const max = options.max === undefined ? 500 : Number(options.max)
  if (!Number.isInteger(max) || max < 1) throw new CliError('CLI_USAGE', 'diary-backfill: --max must be a positive integer', 2)
  const backupDir = options.backupDir ?? process.env.LIFE_BACKUP_DIR ?? join(dirname(dbPath), 'backups')
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const backupPath = join(backupDir, `life-pre-diary-backfill-${stamp}.db`)
  if (existsSync(backupPath)) throw new CliError('BACKUP_EXISTS', `backup already exists: ${backupPath}`, 1)
  mkdirSync(backupDir, { recursive: true })
  const result = await withWriterLease({ targetPath: dbPath, label: 'diary-backfill' }, async () => {
    const store = new LifeStore(dbPath, { backup: false })
    try {
      const backup = store.backupTo(backupPath)
      store.writeBackupManifest(backupPath)
      const before = summarizeDiaryBackfill(store.db, { subjectId, now })
      const pruned = options.pruneRefs
        ? pruneDeadDiaryRefs(store.db, { subjectId, dryRun: false, now })
        : { diaries: before.diaries, touched: 0, removed: 0, skipped: true }
      const model = createHttpDiaryModel({ baseUrl: modelUrl, apiKey: modelKey, model: modelName })
      const drained = await drainDiaryBackfill(store, { subjectId, now, model, max })
      recordDiaryBackfillAudit(store, {
        subjectId, now,
        payload: {
          written: drained.written, attempted: drained.attempted, failures: drained.failures.length,
          lastReason: drained.lastReason, prunedRefs: pruned.removed, touchedDiaries: pruned.touched,
          uncoveredBefore: before.uncovered, deadRefsBefore: before.deadRefs,
        },
      })
      const after = summarizeDiaryBackfill(store.db, { subjectId, now })
      return {
        ok: true, mode: 'drain', subjectId,
        backupPath: backup.destination, backupHash: backup.hash,
        pruned, drained,
        before: { uncovered: before.uncovered, deadRefs: before.deadRefs, plansPending: before.plansPending },
        after: {
          uncovered: after.uncovered, deadRefs: after.deadRefs, plansPending: after.plansPending,
          uncoveredByDay: after.uncoveredByDay,
        },
      }
    } finally { store.close() }
  })
  console.log(JSON.stringify(result))
}

async function handleMemoryHygiene(args) {
  const { positionals, options } = parseCommandArgs('memory-hygiene', args)
  const [dbPath] = positionals
  if (!dbPath) throw new CliError('CLI_MISSING_ARGS', 'memory-hygiene requires <life.db> --dry-run | --apply')
  if (Boolean(options.dryRun) === Boolean(options.apply)) {
    throw new CliError('CLI_USAGE', 'memory-hygiene requires exactly one of --dry-run or --apply', 2)
  }
  if (!existsSync(dbPath)) throw new CliError('DB_MISSING', `database not found: ${dbPath}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const now = Number.isFinite(Number(options.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now()
  if (options.dryRun === true) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const plan = planMemoryHygiene(db, { subjectId })
      console.log(JSON.stringify({ ok: true, mode: 'dry-run', subjectId, ...plan }))
    } finally { db.close() }
    return
  }
  const backupDir = options.backupDir ?? process.env.LIFE_BACKUP_DIR ?? join(dirname(dbPath), 'backups')
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const backupPath = join(backupDir, `life-pre-memory-hygiene-${stamp}.db`)
  if (existsSync(backupPath)) throw new CliError('BACKUP_EXISTS', `backup already exists: ${backupPath}`, 1)
  mkdirSync(backupDir, { recursive: true })
  const result = await withWriterLease({ targetPath: dbPath, label: 'memory-hygiene' }, async () => {
    const store = new LifeStore(dbPath, { backup: false })
    try {
      const backup = store.backupTo(backupPath)
      store.writeBackupManifest(backupPath)
      const removed = applyMemoryHygiene(store, { subjectId, now })
      const remaining = planMemoryHygiene(store.db, { subjectId })
      return { ok: true, mode: 'apply', subjectId, backupPath: backup.destination, backupHash: backup.hash, ...removed, remaining: remaining.totals }
    } finally { store.close() }
  })
  console.log(JSON.stringify(result))
}

async function handleEpisodeDecay(args) {
  const { positionals, options } = parseCommandArgs('episode-decay', args)
  const [dbPath] = positionals
  if (!dbPath) throw new CliError('CLI_MISSING_ARGS', 'episode-decay requires <life.db> --dry-run | --apply')
  if (Boolean(options.dryRun) === Boolean(options.apply)) {
    throw new CliError('CLI_USAGE', 'episode-decay requires exactly one of --dry-run or --apply', 2)
  }
  if (!existsSync(dbPath)) throw new CliError('DB_MISSING', `database not found: ${dbPath}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const now = Number.isFinite(Number(options.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now()
  const days = Number.isFinite(Number(options.days)) && Number(options.days) > 0 ? Number(options.days) : undefined
  // v2.41.0 D5：情绪 → 记忆权重（默认关）。
  // v2.43.0：--emotion-boost / --no-emotion-boost 显式覆盖；否则读 ui-settings.json 的
  // emotionMemoryBoost（默认 `<db 同目录>/ui-settings.json` 或 LIFE_UI_SETTINGS），
  // env LIFE_EMOTION_MEMORY_BOOST 仍优先（resolveEmotionMemoryBoost 内部）。
  const emotionBoost = options.emotionBoost === true
    ? true
    : options.noEmotionBoost === true
      ? false
      : resolveEmotionMemoryBoost(readEmotionMemorySettings(dbPath), process.env)
  if (options.dryRun === true) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const plan = planEpisodeDecay(db, { subjectId, now, ...(days ? { days } : {}), emotionBoost })
      console.log(JSON.stringify({
        ok: true, mode: 'dry-run', subjectId, days: plan.days, cutoff: plan.cutoff,
        counts: plan.counts, sample: plan.sample, emotionBoost: plan.emotionBoost,
      }))
    } finally { db.close() }
    return
  }
  const backupDir = options.backupDir ?? process.env.LIFE_BACKUP_DIR ?? join(dirname(dbPath), 'backups')
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const backupPath = join(backupDir, `life-pre-episode-decay-${stamp}.db`)
  if (existsSync(backupPath)) throw new CliError('BACKUP_EXISTS', `backup already exists: ${backupPath}`, 1)
  mkdirSync(backupDir, { recursive: true })
  const result = await withWriterLease({ targetPath: dbPath, label: 'episode-decay' }, async () => {
    const store = new LifeStore(dbPath, { backup: false })
    try {
      const backup = store.backupTo(backupPath)
      store.writeBackupManifest(backupPath)
      const applied = applyEpisodeDecay(store, { subjectId, now, ...(days ? { days } : {}), emotionBoost })
      const remaining = planEpisodeDecay(store.db, { subjectId, now, ...(days ? { days } : {}), emotionBoost })
      return {
        ok: true, mode: 'apply', subjectId, backupPath: backup.destination, backupHash: backup.hash,
        ...applied, remaining: remaining.counts,
      }
    } finally { store.close() }
  })
  console.log(JSON.stringify(result))
}

async function handleCandidateAutoReview(args) {
  const { positionals, options } = parseCommandArgs('candidate-auto-review', args)
  const [dbPath] = positionals
  if (!dbPath) throw new CliError('CLI_MISSING_ARGS', 'candidate-auto-review requires <life.db> [--level A|AB [--apply]] [--undo <candidateId>]')
  if (!existsSync(dbPath)) throw new CliError('DB_MISSING', `database not found: ${dbPath}`, 1)
  const subjectId = options.subjectId ?? 'default'
  const now = Number.isFinite(Number(options.now)) && Number(options.now) > 0 ? Number(options.now) : Date.now()
  if (options.undo) {
    const result = await withWriterLease({ targetPath: dbPath, label: 'candidate-auto-review' }, async () => {
      const store = new LifeStore(dbPath, { backup: false })
      try { return undoCandidateAutoPromotion(store, String(options.undo), { subjectId, now }) } finally { store.close() }
    })
    console.log(JSON.stringify({ mode: 'undo', subjectId, ...result }))
    if (result.ok !== true) process.exitCode = 1
    return
  }
  const level = normalizeCandidateAutoReviewLevel(options.level)
  if (options.apply === true) {
    if (level === 'off') throw new CliError('CLI_USAGE', 'candidate-auto-review --apply requires --level A|AB', 2)
    const backupDir = options.backupDir ?? process.env.LIFE_BACKUP_DIR ?? join(dirname(dbPath), 'backups')
    const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
    const backupPath = join(backupDir, `life-pre-candidate-auto-review-${stamp}.db`)
    if (existsSync(backupPath)) throw new CliError('BACKUP_EXISTS', `backup already exists: ${backupPath}`, 1)
    mkdirSync(backupDir, { recursive: true })
    const result = await withWriterLease({ targetPath: dbPath, label: 'candidate-auto-review' }, async () => {
      const store = new LifeStore(dbPath, { backup: false })
      try {
        const backup = store.backupTo(backupPath)
        store.writeBackupManifest(backupPath)
        const run = runCandidateAutoReview(store, { subjectId, level, now })
        const after = planCandidateAutoReview(store, { subjectId, level, now: now + 1 })
        return {
          ok: true, mode: 'apply', subjectId, level,
          backupPath: backup.destination, backupHash: backup.hash,
          total: run.total, tiers: run.tiers, reasons: run.reasons,
          promoted: run.promoted, promotedDue: run.promotedDue, markedB: run.markedB,
          blockedNow: run.blockedNow, errors: run.errors,
          remaining: { total: after.total, tiers: after.tiers },
        }
      } finally { store.close() }
    })
    console.log(JSON.stringify(result))
    return
  }
  // dry-run: read-only; never writes, never creates -wal/-shm.
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const storeLike = {
      listCandidates: (sid, status = 'candidate') => db.prepare(
        'SELECT * FROM encoding_candidates WHERE subject_id = ? AND status = ? ORDER BY created_at').all(sid, status),
      getEpisode: (id) => db.prepare('SELECT * FROM episodes WHERE id = ?').get(id) ?? null,
      getSourceEnvelope: (id) => db.prepare('SELECT * FROM source_envelopes WHERE id = ?').get(id) ?? null,
    }
    const plan = planCandidateAutoReview(storeLike, { subjectId, level, now })
    console.log(JSON.stringify({
      ok: true, mode: 'dry-run', subjectId, level: plan.level, total: plan.total,
      tiers: plan.tiers, reasons: plan.reasons,
      plan: {
        promote: plan.promote.length, promoteDue: plan.promoteDue.length,
        markB: plan.markB.length, waiting: plan.waiting, manual: plan.manual, blocked: plan.blocked,
      },
    }))
  } finally { db.close() }
}

async function main() {
  const argv = process.argv.slice(2)
  const [cmd, ...args] = argv

  if (cmd === undefined) {
    console.log(usage)
    process.exitCode = 2
    return
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(usage)
    return
  }

  if (cmd === 'status') {
    const s = new LifeStore(args[0]); const counts = {}
    for (const t of ['episodes','encoding_candidates','diary_entries','reflections','self_state_versions','prospective_items','recall_traces']) counts[t] = s.count(t)
    s.close(); console.log(JSON.stringify({ db: args[0], counts }, null, 2))
  } else if (cmd === 'backup') {
    const dbPath = args[0]
    if (!dbPath || !args[1]) throw new CliError('CLI_MISSING_ARGS', 'backup requires <life.db> <backup.db>')
    const runBackup = () => {
      const s = new LifeStore(dbPath)
      try {
        const result = s.backupTo(args[1])
        s.writeBackupManifest(args[1])
        return result
      } finally { s.close() }
    }
    const result = existsSync(dbPath)
      ? await withWriterLease({ targetPath: dbPath, label: 'backup' }, runBackup)
      : runBackup()
    console.error('WARNING: `backup` writes an UNENCRYPTED SQLite .db copy. Use `package` for an encrypted + signed LifePackage (.life).')
    console.log(JSON.stringify(result))
  } else if (cmd === 'verify') {
    console.log(JSON.stringify(verifyBackup(args[0])))
  } else if (cmd === 'restore') {
    const parsed = parseCommandArgs('restore', args)
    const [backupPath, targetPath, ...extra] = parsed.positionals
    if (!backupPath || !targetPath || extra.length > 0) {
      throw new CliError('CLI_MISSING_ARGS', 'restore requires exactly <backup.db> <target.db> --disaster-recovery')
    }
    if (parsed.options.disasterRecovery !== true) {
      throw new CliError(
        'CLI_DISASTER_RECOVERY_REQUIRED',
        'plaintext restore bypasses C-08 authorization, HWM anti-rollback and tombstone merge and is disabled. Use restore-package; for total-loss disaster recovery pass --disaster-recovery explicitly.',
        2,
      )
    }
    assertDisasterRecoveryAllowed(backupPath, parsed.options)
    const runRestore = () => restoreBackup(backupPath, targetPath)
    const result = existsSync(targetPath)
      ? await withWriterLease({ targetPath, label: 'restore' }, runRestore)
      : await withWriterLease({ targetPath, label: 'restore', sidecar: true }, runRestore)
    console.error('WARNING: DISASTER RECOVERY: C-08 authorization and tombstone merge were bypassed by explicit --disaster-recovery; prefer restore-package.')
    console.log(JSON.stringify(result))
  } else if (cmd === 'package') {
    const sourcePath = args[0]
    if (!sourcePath || !args[1]) throw new CliError('CLI_MISSING_ARGS', 'package requires <life.db> <out.life> <ledgerSeq> [keyPath]')
    const { encryptionKey, signingKey } = loadKeys(args[3])
    const runPackage = () => createLifePackage({
      sourcePath, destination: args[1], encryptionKey, signingKey,
      ledgerSeq: Number(args[2]), manifest: { subject_id: 'default', reason: 'cli-user-package' },
    })
    // The package reads the live source file directly: hold the writer lease
    // so no capture/UI write can change it mid-export.
    const result = existsSync(sourcePath)
      ? await withWriterLease({ targetPath: sourcePath, label: 'package' }, runPackage)
      : runPackage()
    console.log(JSON.stringify(result))
  } else if (cmd === 'verify-package') {
    const { encryptionKey, signingKey } = loadKeys(args[1])
    console.log(JSON.stringify(verifyLifePackage(args[0], { encryptionKey, signingKey, expectedSubjectId: 'default' })))
  } else if (cmd === 'restore-package') {
    await handleRestorePackage(args)
  } else if (cmd === 'delete') {
    await handleDelete(args)
  } else if (cmd === 'prune') {
    const includePlaintext = args.includes('--include-plaintext')
    const positionals = args.filter((arg) => arg !== '--include-plaintext')
    const retentionRaw = positionals[1]
    const retentionDays = retentionRaw === undefined ? 14 : Number(retentionRaw)
    if (!positionals[0]) throw new CliError('CLI_MISSING_ARGS', 'prune requires <backup-dir> [days=14] [--include-plaintext] (see --help)')
    if (!Number.isFinite(retentionDays) || retentionDays < 0) {
      throw new CliError('CLI_USAGE', `prune: days must be a non-negative number, got ${retentionRaw}`)
    }
    const removed = pruneBackups(positionals[0], { retentionDays, includePlaintext })
    console.log(JSON.stringify({ removed }))
  } else if (cmd === 'migrate') {
    await handleMigrate(args)
  } else if (cmd === 'embed') {
    await handleEmbed(args)
  } else if (cmd === 'reindex') {
    await handleReindex(args)
  } else if (cmd === 'sleep') {
    await handleSleep(args)
  } else if (cmd === 'habits-noise') {
    await handleHabitsNoise(args)
  } else if (cmd === 'memory-hygiene') {
    await handleMemoryHygiene(args)
  } else if (cmd === 'episode-decay') {
    await handleEpisodeDecay(args)
  } else if (cmd === 'diary-backfill') {
    await handleDiaryBackfill(args)
  } else if (cmd === 'candidate-auto-review') {
    await handleCandidateAutoReview(args)
  } else if (cmd === 'agent-noise') {
    await handleAgentNoise(args)
  } else {
    console.log(usage); process.exitCode = 2
  }
}

try {
  await main()
} catch (error) {
  // delete 失败但已生成回执时，仍把完整回执（local/physical/uncontrolled）输出到 stdout 供留档。
  if (error?.receipt) {
    console.log(JSON.stringify(error.receipt, null, 2))
  }
  const message = error instanceof Error ? error.message : String(error)
  const code = error && typeof error.code === 'string' ? error.code : null
  const formatted = code && !message.startsWith(`${code}:`) ? `${code}: ${message}` : message
  console.error(formatted)
  process.exitCode = error instanceof CliError ? error.exitCode : 1
}
