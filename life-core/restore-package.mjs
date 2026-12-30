/**
 * FR-11 LifePackage restore integration.
 *
 * This module wraps the lower-level `preRestoreCheck` and `restoreLifePackage`
 * from `backup-hwm.mjs` (it does NOT modify them) and adds the lifecycle
 * obligations from C-06 / P0 contract / implementation doc 5.5:
 *
 *   1. verify the LifePackage manifest/checksum/signature and the checkpoint;
 *   2. verify the governance ledger hash chain and the independent HWM anchor;
 *   3. refuse a subject that the latest ledger has tombstoned/deleted;
 *   4. require a valid C-08 owner authorization (from the latest ledger,
 *      a caller supplied validator, or an explicit verified authorization);
 *   5. decrypt only after every pre-restore check passed;
 *   6. keep the SAME canonical subject id (never fork);
 *   7. merge the latest tombstones/revocations into the restored snapshot
 *      (deleted content/derived rows are physically removed, legacy
 *      authorization/expression rows are marked revoked);
 *   8. bump epoch by one, rotate write_authority (old instance loses write
 *      authority), record the missing segment and the first-turn interruption
 *      notice, and append audit/state-version records;
 *   9. fail closed: on any failure the new target file is removed, the old
 *      instance is not touched, and the caller gets a stable error code.
 *
 * `entries` uses the hash-chained ledger entry shape produced by
 * `buildLedgerChain` (seq/prev_hash/record_hash/signature). It may be either
 * flat event objects or `{ body: JSON.stringify(event) }` rows; event payloads
 * may be flat or nested under `payload`.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { LifeStore } from './index.mjs'
import { normalizeEvidenceRefs, preimageSha256 } from './contracts-v08.mjs'
import {
  isAntiRollbackGuaranteed,
  preRestoreCheck as backupPreRestoreCheck,
  restoreLifePackage as backupRestoreLifePackage,
  verifyLifePackage,
} from './backup-hwm.mjs'
import { mergeGuards, guardKey } from './recall-guard.mjs'

export const RESTORE_PACKAGE_EVENT = 'life_package_restored'
export const RESTORE_DECISION_CODES = Object.freeze(['owner_exit', 'owner_request', 'safety', 'legal', 'other'])
export const RESTORE_AUTHORIZATION_ACTIONS = Object.freeze(['active', 'restore'])

const AUTHORIZATION_KINDS = new Set(['owner_authorization', 'ownerAuthorization', 'authorization', 'owner_authorisation'])
const REVOCATION_KINDS = new Set(['revocation', 'owner_authorization_revoked'])
const TOMBSTONE_KINDS = new Set(['tombstone', 'delete'])
const NON_OWNER_AUTHORITY = /\b(model|worker|system|assistant|llm|agent|bot|ai)\b/i
const MAX_INTERRUPTION_NOTICE_LENGTH = 4000

export class RestorePackageError extends Error {
  constructor(code, message, details = {}, options = {}) {
    super(message, options)
    this.name = 'RestorePackageError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details) {
  throw new RestorePackageError(code, message, details)
}

function toRestoreError(error, fallbackCode = 'RESTORE_FAILED') {
  if (error instanceof RestorePackageError) return error
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : fallbackCode
  const details = {
    originalName: error?.name ?? null,
    originalCode: error?.code ?? null,
  }
  return new RestorePackageError(code, error?.message ?? String(error), details, { cause: error })
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asArray(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string' && value.length > 0) return [value]
  return []
}

/** Parse a chained ledger entry (flat event or `{ body: json }` row). */
function parseLedgerEntry(entry, fallbackSeq = null) {
  if (!isPlainObject(entry)) return null
  let event = entry
  if (typeof entry.body === 'string') {
    try {
      const parsed = JSON.parse(entry.body)
      if (isPlainObject(parsed)) event = { ...parsed, ...entry }
    } catch {
      // Opaque non-JSON body: keep the outer entry as data only.
    }
  }
  const seq = Number.isSafeInteger(entry.seq) ? entry.seq : fallbackSeq
  return { ...event, seq }
}

function ledgerEvents(entries) {
  if (!Array.isArray(entries)) return []
  return entries.map((entry, index) => parseLedgerEntry(entry, index + 1)).filter(Boolean)
}

/** Event payload flattened: supports flat events and governance-row payload_json. */
function eventRecord(event) {
  let payload = {}
  if (isPlainObject(event.payload)) payload = event.payload
  if (typeof event.payload_json === 'string') {
    try {
      const parsed = JSON.parse(event.payload_json)
      if (isPlainObject(parsed)) payload = { ...payload, ...parsed }
    } catch {
      // Ignore unreadable payloads; the record then relies on top-level fields.
    }
  }
  if (isPlainObject(event.record)) payload = { ...payload, ...event.record }
  return { ...payload, ...event }
}

function authorizationIdOf(record) {
  return record.entry_id ?? record.authorization_id ?? record.authorizationId ?? record.id ?? null
}

/* -------------------------------------------------------------------------- */
/* Manifest helpers                                                           */
/* -------------------------------------------------------------------------- */

function requireSubjectId(manifest) {
  const subjectId = manifest?.subject_id ?? manifest?.subjectId
  if (typeof subjectId !== 'string' || subjectId.trim().length === 0) {
    fail('MANIFEST_SUBJECT_MISSING', 'manifest.subject_id is required for restore')
  }
  return subjectId
}

function resolveManifestEpoch(manifest) {
  const lifecycleEpoch = manifest?.lifecycle?.epoch
  const directEpoch = manifest?.epoch
  const hasLifecycle = lifecycleEpoch !== undefined && lifecycleEpoch !== null
  const hasDirect = directEpoch !== undefined && directEpoch !== null
  if (hasLifecycle && hasDirect && lifecycleEpoch !== directEpoch) {
    fail('MANIFEST_EPOCH_CONFLICT', 'manifest.epoch and manifest.lifecycle.epoch disagree', {
      epoch: directEpoch,
      lifecycleEpoch,
    })
  }
  const value = hasLifecycle ? lifecycleEpoch : hasDirect ? directEpoch : 0
  if (!Number.isSafeInteger(value) || value < 0) {
    fail('MANIFEST_EPOCH_INVALID', 'manifest epoch must be a non-negative integer', { value })
  }
  return value
}

/* -------------------------------------------------------------------------- */
/* Authorization (C-08)                                                       */
/* -------------------------------------------------------------------------- */

function refOf(options) {
  return options.authorizationRef ?? options.authorization?.ref ?? options.authorization?.authorizationId ?? null
}

async function validateAuthorization({
  entries,
  authorizationRef,
  subjectId,
  snapshotEpoch,
  sessionRef,
  epoch,
  targets = null,
  now,
  validator = null,
  actions = RESTORE_AUTHORIZATION_ACTIONS,
} = {}) {
  if (typeof authorizationRef !== 'string' || authorizationRef.trim().length === 0) {
    fail('RESTORE_AUTHORIZATION_REQUIRED', 'C-08 owner authorization_ref is required for restore')
  }
  // C-08 execution binding (P4 close): the restore authorization must be
  // bound to the caller's execution session and epoch. The authorization is
  // granted under the CURRENT epoch N (live lifecycle) and the restore yields
  // epoch N+1, so `epoch` here is the caller/current epoch, NOT snapshotEpoch.
  if (typeof sessionRef !== 'string' || sessionRef.trim().length === 0) {
    fail('RESTORE_AUTHORIZATION_SESSION_REQUIRED', 'restore requires the caller execution sessionRef for C-08 authorization binding')
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    fail('RESTORE_AUTHORIZATION_EPOCH_REQUIRED', 'restore requires the caller execution epoch (non-negative integer) for C-08 authorization binding')
  }
  const requestedTargets = Array.isArray(targets) && targets.length > 0 ? targets : null
  const allowedActions = Array.isArray(actions) && actions.length > 0 ? actions : RESTORE_AUTHORIZATION_ACTIONS

  if (validator && typeof validator.isAuthorizationValid === 'function') {
    // Explicit binding failures get stable codes even when the validator only
    // exposes the raw authorization row.
    if (typeof validator.getOwnerAuthorization === 'function') {
      let row = null
      try { row = validator.getOwnerAuthorization(authorizationRef) } catch { row = null }
      if (row && typeof row.grantor_session_ref === 'string'
        && row.grantor_session_ref.length > 0 && row.grantor_session_ref !== sessionRef) {
        fail('RESTORE_AUTHORIZATION_SESSION_MISMATCH', 'owner authorization was granted for a different execution session', {
          authorizationRef, grantorSessionRef: row.grantor_session_ref, sessionRef,
        })
      }
      if (row && row.grantor_epoch !== null && row.grantor_epoch !== undefined
        && row.grantor_epoch !== epoch) {
        fail('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', 'owner authorization was granted for a different execution epoch', {
          authorizationRef, grantorEpoch: row.grantor_epoch, epoch,
        })
      }
      let rowTargets = Array.isArray(row?.targets) ? row.targets : null
      if (row && rowTargets === null && typeof row.targets_json === 'string') {
        try {
          const parsed = JSON.parse(row.targets_json)
          if (Array.isArray(parsed)) rowTargets = parsed
        } catch {
          rowTargets = null
        }
      }
      if (row && Array.isArray(rowTargets) && rowTargets.length > 0) {
        if (requestedTargets === null) {
          fail('RESTORE_AUTHORIZATION_TARGETS_REQUIRED', 'owner authorization is bound to targets; restore must name the execution targets', {
            authorizationRef, targets: rowTargets,
          })
        }
        if (!requestedTargets.every((target) => rowTargets.includes(target))) {
          fail('RESTORE_AUTHORIZATION_TARGETS_MISMATCH', 'owner authorization targets do not cover the restore targets', {
            authorizationRef, grantedTargets: rowTargets, targets: requestedTargets,
          })
        }
      } else if (row && requestedTargets !== null) {
        fail('RESTORE_AUTHORIZATION_TARGETS_MISMATCH', 'owner authorization has no target binding for the requested targets', {
          authorizationRef, targets: requestedTargets,
        })
      }
    }
    for (const action of allowedActions) {
      let ok = false
      try {
        ok = await validator.isAuthorizationValid(authorizationRef, {
          subjectId,
          action,
          now,
          epoch,
          snapshotEpoch,
          sessionRef,
          scope: { action },
          targets: requestedTargets,
        })
      } catch {
        ok = false
      }
      if (ok === true) {
        return {
          ref: authorizationRef,
          source: 'validator',
          action,
          decisionCode: null,
          seq: null,
          sessionRef,
          epoch,
        }
      }
    }
    fail('RESTORE_AUTHORIZATION_INVALID', 'owner authorization is missing, expired, revoked or out of scope', {
      authorizationRef,
    })
  }
  if (typeof validator === 'function') {
    let result = false
    try {
      result = await validator(authorizationRef, {
        subjectId,
        action: allowedActions[0],
        now,
        epoch,
        snapshotEpoch,
        sessionRef,
        targets: requestedTargets,
      })
    } catch {
      result = false
    }
    if (result === true || (isPlainObject(result) && result.valid === true)) {
      return {
        ref: authorizationRef,
        source: 'validator',
        action: isPlainObject(result) && typeof result.action === 'string' ? result.action : allowedActions[0],
        decisionCode: isPlainObject(result) ? (result.decisionCode ?? null) : null,
        seq: isPlainObject(result) && Number.isSafeInteger(result.seq) ? result.seq : null,
        sessionRef,
        epoch,
      }
    }
    fail('RESTORE_AUTHORIZATION_INVALID', 'owner authorization is missing, expired, revoked or out of scope', {
      authorizationRef,
    })
  }

  const events = ledgerEvents(entries)
  const records = events
    .filter((event) => AUTHORIZATION_KINDS.has(event.kind))
    .map((event) => ({ event, record: eventRecord(event), seq: event.seq }))
    .filter(({ record }) => authorizationIdOf(record) === authorizationRef)
  if (records.length === 0) {
    fail('RESTORE_AUTHORIZATION_INVALID', 'authorization_ref is not present in the latest governance ledger', {
      authorizationRef,
    })
  }
  records.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const { record, seq } = records.at(-1)

  if (record.revoked_at !== null && record.revoked_at !== undefined) {
    fail('RESTORE_AUTHORIZATION_REVOKED', 'owner authorization was already revoked', { authorizationRef })
  }
  const recordSubject = record.subject_id ?? record.subjectId ?? null
  if (recordSubject !== null && recordSubject !== subjectId) {
    fail('RESTORE_AUTHORIZATION_SUBJECT_MISMATCH', 'owner authorization belongs to another subject', {
      authorizationRef,
      recordSubject,
      subjectId,
    })
  }
  const action = record.action ?? record.action_name ?? null
  if (!allowedActions.includes(action)) {
    fail('RESTORE_AUTHORIZATION_ACTION_MISMATCH', 'owner authorization is not for restore/active', {
      authorizationRef,
      action,
      allowedActions: [...allowedActions],
    })
  }
  const grantedBy = record.granted_by ?? record.grantedBy ?? record.authority ?? null
  if (typeof grantedBy !== 'string' || grantedBy.length === 0 || NON_OWNER_AUTHORITY.test(grantedBy)) {
    fail('RESTORE_AUTHORIZATION_GRANTOR_INVALID', 'restore authorization must be granted by the owner', {
      authorizationRef,
    })
  }
  const decisionCode = record.decision_code ?? record.decisionCode ?? null
  if (!RESTORE_DECISION_CODES.includes(decisionCode)) {
    fail('RESTORE_AUTHORIZATION_DECISION_INVALID', 'owner authorization requires a valid decision_code', {
      authorizationRef,
      decisionCode,
    })
  }
  const expiresAt = record.expires_at ?? record.expiresAt ?? null
  if (expiresAt !== null) {
    if (!Number.isFinite(expiresAt)) {
      fail('RESTORE_AUTHORIZATION_INVALID', 'owner authorization expiry is invalid', { authorizationRef })
    }
    if (now > expiresAt) {
      fail('RESTORE_AUTHORIZATION_EXPIRED', 'owner authorization has expired', {
        authorizationRef,
        expiresAt,
        now,
      })
    }
  }
  // C-08 execution binding: the authorization must have been granted by this
  // execution session/epoch and may not be replayed under another session or
  // under a later epoch (e.g. after a restore that already bumped the epoch).
  const grantorSessionRef = record.grantor_session_ref ?? record.grantorSessionRef ?? null
  if (typeof grantorSessionRef !== 'string' || grantorSessionRef.length === 0 || grantorSessionRef !== sessionRef) {
    fail('RESTORE_AUTHORIZATION_SESSION_MISMATCH', 'owner authorization was granted for a different execution session', {
      authorizationRef,
      grantorSessionRef,
      sessionRef,
    })
  }
  const grantorEpoch = record.grantor_epoch ?? record.grantorEpoch ?? null
  if (!Number.isSafeInteger(grantorEpoch) || grantorEpoch !== epoch) {
    fail('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', 'owner authorization was granted for a different execution epoch', {
      authorizationRef,
      grantorEpoch,
      epoch,
      snapshotEpoch,
    })
  }
  const recordTargets = Array.isArray(record.targets) ? record.targets : []
  if (recordTargets.length > 0) {
    if (requestedTargets === null) {
      fail('RESTORE_AUTHORIZATION_TARGETS_REQUIRED', 'owner authorization is bound to targets; restore must name the execution targets', {
        authorizationRef,
        targets: recordTargets,
      })
    }
    if (!requestedTargets.every((target) => recordTargets.includes(target))) {
      fail('RESTORE_AUTHORIZATION_TARGETS_MISMATCH', 'owner authorization targets do not cover the restore targets', {
        authorizationRef,
        grantedTargets: recordTargets,
        targets: requestedTargets,
      })
    }
  } else if (requestedTargets !== null) {
    fail('RESTORE_AUTHORIZATION_TARGETS_MISMATCH', 'owner authorization has no target binding for the requested targets', {
      authorizationRef,
      targets: requestedTargets,
    })
  }

  for (const event of events) {
    if (!REVOCATION_KINDS.has(event.kind)) continue
    if (event.seq <= seq) continue
    const rev = eventRecord(event)
    const revExpires = rev.expires_at ?? rev.expiresAt ?? null
    if (revExpires !== null && Number.isFinite(revExpires) && now > revExpires) continue
    const revSubject = rev.subject_id ?? rev.subjectId ?? null
    if (revSubject !== null && revSubject !== subjectId) continue
    const target = rev.target_ref ?? rev.targetRef ?? null
    const capability = rev.capability ?? null
    const targetsThis = target === authorizationRef
    const revokesAllAuthorizations = capability === 'owner_authorization'
    const revokesAction = typeof capability === 'string' && allowedActions.includes(capability)
    if (targetsThis || revokesAllAuthorizations || revokesAction) {
      fail('RESTORE_AUTHORIZATION_REVOKED', 'owner authorization was revoked in the latest governance ledger', {
        authorizationRef,
        revocationSeq: event.seq,
      })
    }
  }

  return {
    ref: authorizationRef,
    source: 'ledger',
    seq,
    action,
    decisionCode,
    grantedBy,
    expiresAt,
    sessionRef,
    epoch,
  }
}

/* -------------------------------------------------------------------------- */
/* Tombstone / revocation merge plan                                          */
/* -------------------------------------------------------------------------- */

function mergeGovernance(check, entries, now) {
  const events = ledgerEvents(entries)
  const rawBySeq = new Map(events.map((event) => [event.seq, event]))

  const tombstoneByTarget = new Map()
  for (const tombstone of check.tombstones ?? []) {
    for (const id of tombstone.targets ?? []) {
      const previous = tombstoneByTarget.get(id)
      if (!previous || tombstone.seq > previous.seq) {
        tombstoneByTarget.set(id, {
          id,
          seq: tombstone.seq,
          scope: tombstone.scope ?? null,
          at: tombstone.at ?? null,
        })
      }
    }
  }

  const activeRevocations = []
  for (const revocation of check.revocations ?? []) {
    if (revocation.expires_at !== null && revocation.expires_at !== undefined && now > revocation.expires_at) continue
    const raw = rawBySeq.get(revocation.seq) ?? {}
    const record = eventRecord(raw)
    activeRevocations.push({
      ...revocation,
      subject_id: record.subject_id ?? record.subjectId ?? null,
      action: record.action ?? null,
    })
  }

  const revokedTargets = [...new Set(activeRevocations.map((rev) => rev.target_ref).filter(Boolean))]
  const revokedCapabilities = [...new Set(activeRevocations.map((rev) => rev.capability).filter(Boolean))]

  return {
    ledgerSeq: check.ledgerSeq,
    ledgerHeadHash: check.ledgerHeadHash,
    tombstones: check.tombstones ?? [],
    revocations: check.revocations ?? [],
    activeRevocations,
    tombstoneByTarget: [...tombstoneByTarget.values()].sort((a, b) => a.seq - b.seq),
    revokedTargets,
    revokedCapabilities,
    blockedIds: check.blockedIds ?? [],
    tombstoneKinds: [...TOMBSTONE_KINDS],
  }
}

/**
 * v0.9 audit fix: fold tombstones from the live deletion ledger (`ledger.db`,
 * a separate append-only chain that is not part of the signed governance
 * entries) into the restore filter. They are appended after the verified
 * chain as `source:'deletion_ledger'` records, so they never weaken chain
 * verification; they only add ids that must not come back from a snapshot.
 */
function mergeExtraTombstones(check, extraTombstones) {
  const sources = Array.isArray(extraTombstones) ? extraTombstones : []
  if (sources.length === 0) return check
  let nextSeq = Number(check.ledgerSeq) || 0
  const extras = []
  for (const source of sources) {
    if (!isPlainObject(source)) continue
    const targets = [...new Set([
      ...asArray(source.targets),
      ...asArray(source.new_ids),
      ...asArray(source.restored_ids),
      ...(typeof source.target_ref === 'string' && source.target_ref.length > 0 && source.target_ref !== 'processes:purge'
        ? [source.target_ref] : []),
    ].filter((id) => typeof id === 'string' && id.length > 0))]
    if (targets.length === 0) continue
    nextSeq += 1
    extras.push({
      seq: nextSeq,
      kind: 'tombstone',
      targets,
      scope: source.scope ?? null,
      derived_from: asArray(source.derived_from),
      at: source.at ?? source.recorded_at ?? null,
      source: 'deletion_ledger',
    })
  }
  if (extras.length === 0) return check
  const blockedIds = [...new Set([...(check.blockedIds ?? []), ...extras.flatMap((tomb) => tomb.targets)])]
  const blocked = new Set(blockedIds)
  const baseFiltered = check.isFiltered
  const isFiltered = (record) => {
    if (!record || typeof record !== 'object') return true
    if (typeof baseFiltered === 'function' && baseFiltered(record)) return true
    const ids = [record.id, record.target_ref, record.targetRef].filter((value) => typeof value === 'string')
    if (ids.some((id) => blocked.has(id))) return true
    return asArray(record.derived_from).some((id) => blocked.has(id))
  }
  return {
    ...check,
    tombstones: [...(check.tombstones ?? []), ...extras],
    blockedIds,
    isFiltered,
  }
}

/* -------------------------------------------------------------------------- */
/* Missing segment and interruption notice                                    */
/* -------------------------------------------------------------------------- */

function iso(value) {
  if (!Number.isFinite(value)) return 'unknown'
  try { return new Date(value).toISOString() } catch { return 'unknown' }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0 分钟'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} 小时 ${minutes % 60} 分钟`
  const days = Math.floor(hours / 24)
  return `${days} 天 ${hours % 24} 小时`
}

function buildMissingSegment({ manifest, checkpoint, now, override = null } = {}) {
  if (override !== null && override !== undefined) {
    if (typeof override === 'string') {
      if (override.trim().length === 0) fail('RESTORE_ARG_INVALID', 'missingSegment must not be empty')
      return { value: override, text: override }
    }
    if (isPlainObject(override)) {
      return { value: override, text: JSON.stringify(override) }
    }
    fail('RESTORE_ARG_INVALID', 'missingSegment must be a string or an object')
  }
  const snapshotAt = manifest?.created_at ?? checkpoint?.taken_at
  if (!Number.isFinite(snapshotAt)) {
    fail('MANIFEST_TIMESTAMP_INVALID', 'manifest.created_at or checkpoint.taken_at is required to record the missing segment')
  }
  const from = Math.min(snapshotAt, now)
  const segment = {
    from,
    to: now,
    reason: 'restore_from_life_package',
    snapshot_at: snapshotAt,
    checkpoint_seq: checkpoint?.ledger_seq ?? null,
    duration_ms: Math.max(0, now - from),
  }
  return { value: segment, text: JSON.stringify(segment) }
}

export function buildInterruptionNotice({
  subjectId,
  now,
  epoch,
  previousEpoch,
  manifest,
  checkpoint,
  missingSegment,
  governance,
  merge,
  invalidated,
} = {}) {
  const segment = isPlainObject(missingSegment) ? missingSegment : null
  const from = segment?.from
  const to = segment?.to ?? now
  const snapshotAt = manifest?.created_at ?? checkpoint?.taken_at ?? from
  const parts = []
  parts.push(`【恢复中断声明】本实例于 ${iso(now)} 从 ${iso(snapshotAt)} 的生命包恢复（主体 ${subjectId}，保持同一规范 ID）。`)
  parts.push(`时间线在 ${iso(from)} 至 ${iso(to)}（约 ${formatDuration(to - from)}）之间存在缺失段，这段空白中的经历与记忆没有被保留，时间线不连续。`)
  parts.push(`恢复后 epoch=${epoch}（恢复前 epoch=${previousEpoch}），旧实例写权限已失效。`)
  parts.push(
    `已合并最新治理账本（seq=${governance?.ledgerSeq ?? 0}）：墓碑 ${governance?.tombstones?.length ?? 0} 条、` +
    `生效撤回 ${governance?.activeRevocations?.length ?? 0} 条，过滤恢复记录 ${merge?.total ?? 0} 条。`,
  )
  const pendingWakes = invalidated?.pendingWakeQueueIds?.length ?? 0
  const overdue = invalidated?.overdueProspectiveIds?.length ?? 0
  if (pendingWakes > 0 || overdue > 0 || (invalidated?.openDecisionCount ?? 0) > 0) {
    parts.push(
      `快照中 ${pendingWakes} 条待处理唤醒队列已作废、${overdue} 条已到期承诺转为待复核，` +
      `${invalidated?.openDecisionCount ?? 0} 条未决事项保持等待；需向用户重新确认后再行动，不要自动重发。`,
    )
  }
  parts.push('在用户明确确认前，不要假装缺失区间内的经历发生过，也不要声称自己记得。')
  const notice = parts.join('')
  if (notice.length > MAX_INTERRUPTION_NOTICE_LENGTH) {
    fail('RESTORE_NOTICE_TOO_LONG', 'interruption notice exceeds the allowed length', { length: notice.length })
  }
  return notice
}

/* -------------------------------------------------------------------------- */
/* Apply merge to the restored snapshot                                       */
/* -------------------------------------------------------------------------- */

const FILTER_RULES = Object.freeze([
  { table: 'episodes', derived: (row) => [row.source_id], fts: ['episodes_fts', 'episodes_fts_tokens'] },
  { table: 'encoding_candidates', derived: (row) => [row.source_ref] },
  { table: 'diary_entries', derived: (row) => parseJsonArray(row.source_refs_json) },
  { table: 'reflections', derived: () => [] },
  { table: 'self_state_versions', derived: () => [] },
  { table: 'open_decisions', derived: (row) => [row.action_ref, row.result_ref, row.wake_id] },
  { table: 'prospective_items', derived: (row) => [row.wake_id] },
  {
    table: 'recall_traces',
    derived: (row) => [
      ...parseJsonArray(row.candidate_ids_json),
      ...parseJsonArray(row.selected_ids_json),
      ...parseJsonArray(row.injected_ids_json),
    ],
  },
  { table: 'sandbox_items', derived: () => [] },
  { table: 'habit_patterns', derived: () => [] },
  { table: 'relationships', derived: (row) => parseJsonArray(row.evidence_refs_json) },
  // v0.9 (FR-30/FR-31): derived rows follow their evidence refs; a tombstoned
  // episode/evidence must not come back through a restored package.
  { table: 'affect_markers', derived: (row) => expandRefVariants(parseJsonArray(row.evidence_refs_json)) },
  {
    table: 'relationship_evidence',
    derived: (row) => expandRefVariants([
      row.evidence_ref,
      row.source_key,
      typeof row.evidence_ref === 'string' ? row.evidence_ref.split('#')[0] : null,
    ]),
  },
  { table: 'episode_corrections', derived: (row) => [row.episode_id] },
  // v2.50.0 回忆分层：episode_gists 跟着它的 episode 走墓碑；episode 被删就不复活。
  { table: 'episode_gists', derived: (row) => [row.episode_id, `episode:${row.episode_id}`] },
  // v2.58.0 会话级记忆档位：subject 级设置，没有 derived 引用。
  { table: 'session_memory_modes', derived: () => [] },
  { table: 'state_versions', derived: (row) => [row.entity_id] },
  { table: 'wake_queue', derived: (row) => [row.wake_id] },
  { table: 'wake_events', derived: () => [] },
  // v0.9 (FR-39): cleared inferences. A purge tombstone names the process
  // receipt/queue ids, so a restore merge never brings them back.
  { table: 'process_runs', derived: (row) => [row.run_key] },
  { table: 'process_queue', derived: (row) => [row.item_key] },
  // v0.8 long-term layer (FR-20): an entry is derived from all of its
  // evidence refs (source episodes + candidates). A tombstoned source filters
  // the entry out of the restored snapshot; its FTS row goes with it.
  {
    table: 'memory_entries',
    derived: (row) => normalizeEvidenceRefs(row.evidence_refs_json).map((ref) => ref.id),
    fts: ['memory_entries_fts'],
    ftsColumn: 'entry_id',
  },
  // v1.0 (NFR-23): context / documents / graph. Tombstoned owners, targets,
  // documents, relations and entities never come back through a restore.
  {
    table: 'context_tags',
    derived: (row) => expandRefVariants([row.owner_id, `${row.owner_kind}:${row.owner_id}`]),
  },
  { table: 'context_vocab', derived: () => [], keyColumns: ['subject_id', 'dim', 'value'], rowKey: (row) => `${row.subject_id}:${row.dim}:${row.value}` },
  { table: 'groups', derived: () => [] },
  {
    table: 'item_groups',
    derived: (row) => expandRefVariants([row.owner_id, `${row.owner_kind}:${row.owner_id}`]),
    keyColumns: ['group_id', 'owner_kind', 'owner_id'],
    rowKey: (row) => `${row.group_id}:${row.owner_kind}:${row.owner_id}`,
  },
  {
    table: 'recall_guards',
    derived: (row) => expandRefVariants([row.target_id, `${row.target_kind}:${row.target_id}`]),
  },
  { table: 'documents', derived: (row) => [row.group_id] },
  {
    table: 'document_versions',
    derived: (row) => [row.document_id],
    keyColumns: ['document_id', 'version'],
    rowKey: (row) => `${row.document_id}:${row.version}`,
  },
  {
    table: 'documents_fts',
    derived: (row) => [row.document_id],
    keyColumns: ['document_id'],
    rowKey: (row) => row.document_id,
  },
  { table: 'document_proposals', derived: (row) => [row.document_id] },
  { table: 'entities', derived: (row) => [row.merged_into] },
  {
    table: 'entity_aliases',
    derived: (row) => expandRefVariants([row.entity_id, `entity:${row.entity_id}`]),
    keyColumns: ['subject_id', 'alias', 'entity_id'],
    rowKey: (row) => `${row.subject_id}:${row.alias}:${row.entity_id}`,
  },
  {
    table: 'relations',
    derived: (row) => expandRefVariants([
      row.from_entity_id,
      row.to_entity_id,
      ...parseJsonArray(row.evidence_refs_json),
    ]),
  },
  {
    table: 'relation_evidence',
    derived: (row) => expandRefVariants([
      row.relation_id,
      row.evidence_ref,
      typeof row.evidence_ref === 'string' ? row.evidence_ref.split('#')[0] : null,
    ]),
  },
  {
    table: 'graph_extraction_candidates',
    derived: (row) => expandRefVariants([row.run_id, ...parseJsonArray(row.evidence_refs_json)]),
  },
  { table: 'graph_extraction_runs', derived: (row) => [row.run_key] },
  // v2.42.0 审计 P1-1: people / mood_states 也走恢复合并的墓碑过滤。
  { table: 'people', derived: (row) => expandRefVariants([row.id, `person:${row.id}`, ...parseJsonArray(row.external_ids_json)]) },
  { table: 'mood_states', derived: (row) => expandRefVariants(parseJsonArray(row.evidence_refs_json)) },
  // v2.44.0 审计 P1-3: relationship_events（D4 关系事件账本）走恢复合并的墓碑过滤。
  {
    table: 'relationship_events',
    derived: (row) => expandRefVariants([
      row.evidence_ref,
      typeof row.evidence_ref === 'string' ? row.evidence_ref.split('#')[0] : null,
    ]),
  },
  // v2.69.0: people_interaction_states（短期互动状态/边界罚分）跟着 person 走墓碑。
  { table: 'people_interaction_states', derived: (row) => expandRefVariants([row.person_id]) },
])

/** v2.42.0 审计 P1-1: 恢复合并覆盖的表清单（table-inventory 门禁用）。 */
export const RESTORE_FILTER_TABLES = Object.freeze(FILTER_RULES.map((rule) => rule.table))

function tableExists(db, name) {
  return db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name) !== undefined
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * Evidence refs exist in prefixed form (`episode:e1#h8`) while a ledger
 * tombstone may name the bare episode id (`e1`). Return the original ref plus
 * the bare id so the restore filter matches either shape (never the reverse:
 * an unmatched ref is simply kept).
 */
function expandRefVariants(refs) {
  const out = []
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref.length === 0) continue
    out.push(ref)
    const base = ref.split('#')[0]
    if (base !== ref) out.push(base)
    const bare = base.replace(/^episode:/, '')
    if (bare !== base) out.push(bare)
  }
  return [...new Set(out)]
}

function matchesRevocation(row, revocations, kind) {
  for (const revocation of revocations ?? []) {
    const revSubject = revocation.subject_id ?? null
    if (revSubject !== null && row.subject_id && revSubject !== row.subject_id) continue
    if (kind === 'owner_authorization') {
      if (revocation.target_ref && revocation.target_ref === row.authorization_id) return revocation
      if (revocation.capability === 'owner_authorization') return revocation
    } else {
      if (revocation.target_ref && revocation.target_ref === row.id) return revocation
      if (revocation.capability === 'subject_expression') return revocation
    }
  }
  return null
}

/** Remove tombstoned rows/derived rows and revoke legacy authorization rows. No transaction. */
function applyRestoreMergeUnsafe(store, check, { now = Date.now(), governance = check.governance, liveStore = null } = {}) {
  if (!check || typeof check.isFiltered !== 'function') {
    fail('RESTORE_CHECK_INVALID', 'a valid preRestoreCheck result is required')
  }
  const filtered = {}
  const counts = {}
  let total = 0
  const removedRelationshipEvidence = new Set()

  for (const rule of FILTER_RULES) {
    const rows = store.db.prepare(`SELECT * FROM ${rule.table}`).all()
    const removed = []
    for (const row of rows) {
      const derived = asArray(rule.derived(row)).filter((id) => typeof id === 'string' && id.length > 0)
      const rowId = typeof rule.rowKey === 'function' ? rule.rowKey(row) : row.id
      const record = { id: rowId, derived_from: derived }
      if (!check.isFiltered(record)) continue
      removed.push(rowId)
      if (rule.table === 'relationship_evidence' && typeof row.relationship_id === 'string') {
        removedRelationshipEvidence.add(row.relationship_id)
      }
      if (rule.fts) {
        const column = rule.ftsColumn ?? 'episode_id'
        for (const ftsTable of (Array.isArray(rule.fts) ? rule.fts : [rule.fts])) {
          if (tableExists(store.db, ftsTable)) store.db.prepare(`DELETE FROM ${ftsTable} WHERE ${column} = ?`).run(rowId)
        }
      }
      if (Array.isArray(rule.keyColumns)) {
        const where = rule.keyColumns.map((column) => `${column} = ?`).join(' AND ')
        store.db.prepare(`DELETE FROM ${rule.table} WHERE ${where}`).run(...rule.keyColumns.map((column) => row[column]))
      } else {
        store.db.prepare(`DELETE FROM ${rule.table} WHERE id = ?`).run(row.id)
      }
    }
    if (removed.length > 0) {
      filtered[rule.table] = removed
      counts[rule.table] = removed.length
      total += removed.length
    }
  }

  // v0.9 (FR-31): filtered-out evidence recomputes the relationship count.
  // < 2 independent sources marks review_needed=1 + "依据不足"; the summary
  // itself is never rolled back by a restore merge (D11).
  let relationshipEvidenceRecomputed = 0
  // v1.0 (NFR-23 / C-22): guard restore merge. Exactly one row per
  // (target_kind, target_id) survives — the newest `updated_at` wins between
  // the snapshot and the live store — and a guard whose target is tombstoned
  // is never restored (an old backup cannot resurrect a deleted target or
  // overwrite a later guard decision).
  let recallGuardsRestored = 0
  let recallGuardsFromLive = 0
  if (tableExists(store.db, 'recall_guards')) {
    const targetFiltered = (row) => check.isFiltered({
      id: row.target_id,
      derived_from: [`${row.target_kind}:${row.target_id}`, row.target_id],
    })
    const snapshotRows = store.db.prepare('SELECT * FROM recall_guards').all()
      .filter((row) => row && typeof row === 'object' && !targetFiltered(row))
    let liveReadable = false
    let liveRows = []
    if (liveStore && liveStore.db) {
      try {
        if (tableExists(liveStore.db, 'recall_guards')) {
          liveReadable = true
          liveRows = liveStore.db.prepare('SELECT * FROM recall_guards').all()
            .filter((row) => row && typeof row === 'object' && !targetFiltered(row))
        }
      } catch { liveReadable = false }
    }
    const merged = mergeGuards(snapshotRows, liveRows)
    const snapshotUpdated = new Map()
    for (const row of snapshotRows) snapshotUpdated.set(guardKey(row), Number(row.updated_at ?? row.created_at ?? 0))
    const liveUpdated = new Map()
    for (const row of liveRows) {
      const key = guardKey(row)
      liveUpdated.set(key, Math.max(liveUpdated.get(key) ?? -Infinity, Number(row.updated_at ?? row.created_at ?? 0)))
    }
    // Without a live store the snapshot's own guard rows are left as filtered
    // (the unique index already keeps at most one active row per target); the
    // merge collapse only happens when a live store contributes newer state.
    if (liveReadable) {
      store.db.prepare('DELETE FROM recall_guards').run()
      const insertGuard = store.db.prepare(`INSERT INTO recall_guards
        (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const row of merged) {
        insertGuard.run(row.id, row.subject_id, row.target_kind, row.target_id, row.policy, row.reason ?? null,
          row.authorization_ref ?? null, row.created_at ?? null, row.updated_at ?? null, row.revoked_at ?? null)
        recallGuardsRestored += 1
        const key = guardKey(row)
        const liveAt = liveUpdated.get(key)
        if (liveAt !== undefined && liveAt > (snapshotUpdated.get(key) ?? -Infinity)) recallGuardsFromLive += 1
      }
    }
  }
  if (removedRelationshipEvidence.size > 0
    && tableExists(store.db, 'relationship_evidence') && tableExists(store.db, 'relationships')) {
    for (const relationshipId of removedRelationshipEvidence) {
      const relationship = store.db.prepare('SELECT id, review_needed, review_note FROM relationships WHERE id = ?')
        .get(relationshipId)
      if (!relationship) continue
      const evidence = store.db.prepare(
        "SELECT evidence_ref, source_key FROM relationship_evidence WHERE relationship_id = ? AND state = 'active'",
      ).all(relationshipId)
      const keys = new Set(evidence.map((row) => row.source_key || `ref:${row.evidence_ref}`))
      const count = keys.size
      const reviewNeeded = Number(relationship.review_needed) === 1 || count < 2 ? 1 : 0
      const reviewNote = count < 2 ? '依据不足' : (relationship.review_note ?? null)
      store.db.prepare('UPDATE relationships SET evidence_count = ?, review_needed = ?, review_note = ? WHERE id = ?')
        .run(count, reviewNeeded, reviewNote, relationshipId)
      relationshipEvidenceRecomputed += 1
    }
  }
  // v0.9 (FR-39): process_state has no single `id` column (keyed by process +
  // subject). A purge tombstone targets `<process>:<subject>`; reset those
  // cursors so a restore does not bring cleared process state back.
  let purgedProcessStates = 0
  if (tableExists(store.db, 'process_state')) {
    for (const row of store.db.prepare('SELECT process, subject_id FROM process_state').all()) {
      if (!check.isFiltered({ id: `${row.process}:${row.subject_id}`, derived_from: [] })) continue
      store.db.prepare('DELETE FROM process_state WHERE process = ? AND subject_id = ?').run(row.process, row.subject_id)
      purgedProcessStates += 1
    }
  }

  const revokedAuthorizations = []
  const authorizationRows = store.db.prepare('SELECT * FROM owner_authorizations WHERE revoked_at IS NULL').all()
  for (const row of authorizationRows) {
    const revocation = matchesRevocation(row, governance?.activeRevocations, 'owner_authorization')
    if (!revocation) continue
    store.db.prepare('UPDATE owner_authorizations SET revoked_at = ? WHERE authorization_id = ?').run(now, row.authorization_id)
    revokedAuthorizations.push(row.authorization_id)
  }

  const revokedExpressions = []
  const expressionRows = store.db.prepare('SELECT * FROM subject_expressions WHERE revoked_at IS NULL').all()
  for (const row of expressionRows) {
    const revocation = matchesRevocation(row, governance?.activeRevocations, 'subject_expression')
    if (!revocation) continue
    store.db.prepare('UPDATE subject_expressions SET revoked_at = ? WHERE id = ?').run(now, row.id)
    revokedExpressions.push(row.id)
  }

  // v0.8: derived indexes are rebuilt from canonical rows, never trusted from
  // the snapshot. Drop any index row whose owner no longer exists/is live
  // (episodes_fts*, memory_entries_fts, embeddings) and mark vectors for rebuild.
  let derivedCleanup = { episodeFts: 0, episodeTokens: 0, entryFts: 0, embeddings: 0 }
  // A2 (v0.8 audit): `sleep_preimages.snapshot_json` mirrors old
  // memory_entries rows. Rows filtered/tombstoned by this merge are removed
  // from the canonical tables above; the mirror is trimmed in step (and
  // old_ids/versions/entry_count/sha256 recomputed) so deleted content does
  // not linger in the snapshot and a later rollback cannot resurrect it.
  let preimagesTrimmed = 0
  let preimageRowsRemoved = 0
  const removedIds = new Set()
  for (const ids of Object.values(filtered)) for (const id of ids) removedIds.add(id)
  if (tableExists(store.db, 'sleep_preimages')) {
    const preimages = store.db.prepare('SELECT * FROM sleep_preimages').all()
    for (const preimage of preimages) {
      let snapshot = null
      try { snapshot = JSON.parse(preimage.snapshot_json) } catch { continue }
      const list = Array.isArray(snapshot) ? snapshot : (Array.isArray(snapshot?.entries) ? snapshot.entries : null)
      if (!Array.isArray(list)) continue
      const keptRows = list.filter((entry) => entry && typeof entry.id === 'string'
        && !removedIds.has(entry.id)
        && !check.isFiltered({ id: entry.id, derived_from: [] }))
      if (keptRows.length === list.length) continue
      const keptIds = new Set(keptRows.map((entry) => entry.id))
      const nextSnapshot = JSON.stringify(Array.isArray(snapshot) ? keptRows : { ...snapshot, entries: keptRows })
      let oldIds = []
      try { oldIds = JSON.parse(preimage.old_ids_json) } catch { oldIds = [] }
      if (!Array.isArray(oldIds)) oldIds = []
      let versions = {}
      try { versions = JSON.parse(preimage.versions_json) } catch { versions = {} }
      if (!versions || typeof versions !== 'object' || Array.isArray(versions)) versions = {}
      const nextVersions = {}
      for (const [id, version] of Object.entries(versions)) if (keptIds.has(id)) nextVersions[id] = version
      store.db.prepare(`UPDATE sleep_preimages SET snapshot_json = ?, old_ids_json = ?, versions_json = ?,
        entry_count = ?, sha256 = ? WHERE id = ?`).run(
        nextSnapshot, JSON.stringify(oldIds.filter((id) => keptIds.has(id))), JSON.stringify(nextVersions),
        keptRows.length, preimageSha256(nextSnapshot), preimage.id)
      preimagesTrimmed += 1
      preimageRowsRemoved += list.length - keptRows.length
    }
  }
  if (tableExists(store.db, 'episodes_fts')) {
    derivedCleanup.episodeFts = store.db.prepare(`DELETE FROM episodes_fts WHERE NOT EXISTS (
      SELECT 1 FROM episodes e WHERE e.id = episodes_fts.episode_id AND e.deleted = 0)`).run().changes
  }
  if (tableExists(store.db, 'episodes_fts_tokens')) {
    derivedCleanup.episodeTokens = store.db.prepare(`DELETE FROM episodes_fts_tokens WHERE NOT EXISTS (
      SELECT 1 FROM episodes e WHERE e.id = episodes_fts_tokens.episode_id AND e.deleted = 0)`).run().changes
  }
  if (tableExists(store.db, 'memory_entries_fts')) {
    derivedCleanup.entryFts = store.db.prepare(`DELETE FROM memory_entries_fts WHERE NOT EXISTS (
      SELECT 1 FROM memory_entries m WHERE m.id = memory_entries_fts.entry_id AND m.status = 'active')`).run().changes
  }
  if (tableExists(store.db, 'embeddings')) {
    derivedCleanup.embeddings = store.db.prepare(`DELETE FROM embeddings WHERE
      (owner_type = 'episode' AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = embeddings.owner_id AND e.deleted = 0))
      OR (owner_type = 'memory_entry' AND NOT EXISTS (SELECT 1 FROM memory_entries m WHERE m.id = embeddings.owner_id AND m.status = 'active'))`).run().changes
  }
  let reindex = { rebuild_required: false }
  if (tableExists(store.db, 'embedding_meta')) {
    const meta = store.db.prepare('SELECT id FROM embedding_meta WHERE id = 1').get()
    if (meta) {
      store.db.prepare("UPDATE embedding_meta SET status = 'rebuild_required', updated_at = ? WHERE id = 1").run(now)
      reindex = { rebuild_required: true, reason: 'restored_snapshot' }
    }
  }
  // Counts of the v4 canonical/derived tables after the merge (restore audit).
  const v4TableCounts = {}
  for (const table of ['memory_entries', 'episodes_fts_tokens', 'memory_entries_fts', 'embeddings', 'embedding_meta', 'sleep_runs', 'sleep_preimages', 'sleep_watermarks']) {
    if (!tableExists(store.db, table)) continue
    try { v4TableCounts[table] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { v4TableCounts[table] = null }
  }
  // Counts of the v5 tables after the merge (restore audit).
  const v5TableCounts = {}
  for (const table of ['process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence']) {
    if (!tableExists(store.db, table)) continue
    try { v5TableCounts[table] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { v5TableCounts[table] = null }
  }
  // Counts of the v6 tables after the merge (restore audit).
  const v6TableCounts = {}
  for (const table of ['context_tags', 'context_vocab', 'groups', 'item_groups', 'recall_guards',
    'documents', 'document_versions', 'documents_fts', 'document_proposals',
    'entities', 'entity_aliases', 'relations', 'relation_evidence',
    'graph_extraction_candidates', 'graph_extraction_runs']) {
    if (!tableExists(store.db, table)) continue
    try { v6TableCounts[table] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { v6TableCounts[table] = null }
  }

  return {
    filtered,
    counts,
    total,
    revokedAuthorizations,
    revokedExpressions,
    derivedCleanup,
    preimagesTrimmed,
    preimageRowsRemoved,
    reindex,
    v4TableCounts,
    v5TableCounts,
    v6TableCounts,
    recallGuardsRestored,
    recallGuardsFromLive,
    relationshipEvidenceRecomputed,
    purgedProcessStates,
  }
}

/** Public, transactional version of applyRestoreMerge (useful for drills/tests). */
export function applyRestoreMerge(store, check, options = {}) {
  return store.transaction(() => applyRestoreMergeUnsafe(store, check, options))
}

/** Invalidate snapshot queues/promises that are no longer trustworthy after the gap. No transaction. */
function invalidateQueuesUnsafe(store, { subjectId, now }) {
  const pendingWakeQueueIds = store.db.prepare(
    "SELECT id FROM wake_queue WHERE subject_id = ? AND status = 'pending'",
  ).all(subjectId).map((row) => row.id)
  if (pendingWakeQueueIds.length > 0) {
    store.db.prepare(
      "UPDATE wake_queue SET status = 'superseded_restore', updated_at = ? WHERE subject_id = ? AND status = 'pending'",
    ).run(now, subjectId)
  }
  const overdueProspectiveIds = store.db.prepare(
    "SELECT id FROM prospective_items WHERE subject_id = ? AND status = 'active' AND due_at IS NOT NULL AND due_at <= ?",
  ).all(subjectId, now).map((row) => row.id)
  if (overdueProspectiveIds.length > 0) {
    store.db.prepare(
      "UPDATE prospective_items SET status = 'needs_review', updated_at = ? WHERE subject_id = ? AND status = 'active' AND due_at IS NOT NULL AND due_at <= ?",
    ).run(now, subjectId, now)
  }
  const openDecisionCount = store.db.prepare(
    "SELECT COUNT(*) AS n FROM open_decisions WHERE subject_id = ? AND status IN ('open', 'waiting', 'review_due')",
  ).get(subjectId).n
  return { pendingWakeQueueIds, overdueProspectiveIds, openDecisionCount }
}

/* -------------------------------------------------------------------------- */
/* preRestoreCheck wrapper                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Verify package (when packagePath is given), ledger chain, HWM anchor and
 * checkpoint; then expose the merged governance view and the planned epoch.
 * Read-only apart from the audited HWM backfill behavior already performed by
 * backup-hwm's preRestoreCheck. Nothing is decrypted or written to a target.
 */
export function preRestoreCheck({
  manifest,
  packagePath = null,
  encryptionKey = null,
  signingKey,
  entries,
  anchor = null,
  anchorGuarantee = 'file',
  anchorStore = null,
  now = Date.now(),
  maxCheckpointAgeMs,
  expectedSubjectId = null,
  extraTombstones = [],
} = {}) {
  try {
    if (!signingKey) fail('RESTORE_KEY_REQUIRED', 'signingKey is required')

    let verified = null
    let resolvedManifest = manifest
    if (packagePath !== null && packagePath !== undefined) {
      verified = verifyLifePackage(packagePath, {
        encryptionKey,
        signingKey,
        now,
        maxCheckpointAgeMs,
        expectedSubjectId,
      })
      // Always trust the verified manifest, not a caller-supplied copy.
      resolvedManifest = verified.manifest
    }
    if (!resolvedManifest || typeof resolvedManifest !== 'object') {
      fail('MANIFEST_MISSING', 'manifest is required for restore')
    }
    const subjectId = requireSubjectId(resolvedManifest)
    if (expectedSubjectId !== null && subjectId !== expectedSubjectId) {
      fail('MANIFEST_SUBJECT_MISMATCH', 'backup package subject does not match expected subject', {
        expectedSubjectId,
        subjectId,
      })
    }
    const snapshotEpoch = resolveManifestEpoch(resolvedManifest)

    const check = mergeExtraTombstones(backupPreRestoreCheck({
      manifest: resolvedManifest,
      entries,
      anchor,
      anchorGuarantee,
      signingKey,
      anchorStore,
      now,
      maxCheckpointAgeMs,
    }), extraTombstones)

    if (Array.isArray(check.blockedIds) && check.blockedIds.includes(subjectId)) {
      fail('RESTORE_SUBJECT_TOMBSTONED', 'the latest governance ledger tombstones this subject; restore from snapshot is refused', {
        subjectId,
      })
    }

    const governance = mergeGovernance(check, entries, now)
    const missingSegment = buildMissingSegment({ manifest: resolvedManifest, checkpoint: check.checkpoint, now })

    return {
      ok: true,
      manifest: resolvedManifest,
      packageId: resolvedManifest.package_id ?? null,
      subjectId,
      package: verified
        ? { packagePath, manifestPath: verified.manifestPath, checksum: verified.checksum }
        : null,
      checkpoint: check.checkpoint,
      ledger: { seq: check.ledgerSeq, headHash: check.ledgerHeadHash },
      hwm: check.hwm,
      anchorGuarantee,
      governance,
      tombstones: check.tombstones,
      revocations: check.revocations,
      blockedIds: check.blockedIds,
      epoch: { snapshot: snapshotEpoch, planned: snapshotEpoch + 1 },
      missingSegment,
      restoredAt: now,
      isFiltered: check.isFiltered,
      filterRecords: check.filterRecords,
    }
  } catch (error) {
    throw toRestoreError(error, 'PRERESTORE_CHECK_FAILED')
  }
}

/* -------------------------------------------------------------------------- */
/* Previous instance write-authority revocation                               */
/* -------------------------------------------------------------------------- */

function supersedePreviousInstance(previousStore, { subjectId, now, authorizationRef = null, targetPath = null }) {
  if (!previousStore || typeof previousStore.getLifecycle !== 'function' || typeof previousStore.transaction !== 'function') {
    fail('RESTORE_PREVIOUS_INSTANCE_INVALID', 'previousInstanceStore must be a LifeStore-compatible object')
  }
  const lifecycle = previousStore.getLifecycle(subjectId)
  if (!lifecycle) {
    fail('RESTORE_PREVIOUS_INSTANCE_MISSING', 'previous instance has no lifecycle state for this subject', { subjectId })
  }
  const previousState = lifecycle.state
  const previousWriteAuthority = lifecycle.write_authority
  const nextState = previousState === 'active' ? 'archived' : previousState
  const nextAuthority = randomUUID()
  previousStore.transaction(() => {
    previousStore.db.prepare(
      `UPDATE lifecycle_states SET state = ?, superseded_by = ?, write_authority = ?,
        last_transition_at = ?, last_transition_by = 'restore' WHERE subject_id = ?`,
    ).run(nextState, subjectId, nextAuthority, now, subjectId)
    if (nextState !== previousState) {
      previousStore.db.prepare(
        `INSERT INTO lifecycle_transitions (id, subject_id, from_state, to_state, epoch, at, by, authorization_ref, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `lifecycle:${randomUUID()}`, subjectId, previousState, nextState, lifecycle.epoch,
        now, 'restore', authorizationRef, 'superseded by restored instance',
      )
    }
    if (typeof previousStore.appendStateVersion === 'function') {
      previousStore.appendStateVersion({
        subjectId,
        entityType: 'lifecycle',
        entityId: subjectId,
        diff: {
          supersededBy: subjectId,
          previousState,
          state: nextState,
          writeAuthorityRotated: true,
          restoredTarget: targetPath,
        },
        sourceRef: authorizationRef,
      })
    }
    if (typeof previousStore.recordAudit === 'function') {
      previousStore.recordAudit(subjectId, 'previous_instance_write_authority_revoked', {
        previousState,
        state: nextState,
        supersededBy: subjectId,
        restoredTarget: targetPath,
        authorizationRef,
        at: now,
      })
    }
  })
  return {
    previousState,
    state: nextState,
    previousWriteAuthority,
    writeAuthority: nextAuthority,
    writeAuthorityRevoked: true,
    supersededBy: subjectId,
  }
}

/* -------------------------------------------------------------------------- */
/* Restore orchestration                                                      */
/* -------------------------------------------------------------------------- */

function cleanupTarget(targetPath) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { rmSync(`${targetPath}${suffix}`, { force: true }) } catch {}
  }
}

function normalizeNotice(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail('RESTORE_ARG_INVALID', 'interruptionNotice must be a non-empty string')
  }
  if (value.length > MAX_INTERRUPTION_NOTICE_LENGTH) {
    fail('RESTORE_NOTICE_TOO_LONG', 'interruption notice exceeds the allowed length', { length: value.length })
  }
  return value
}

async function performRestore(options) {
  const {
    packagePath,
    targetPath,
    encryptionKey,
    signingKey,
    entries,
    anchor = null,
    anchorGuarantee = 'file',
    anchorStore = null,
    now = Date.now(),
    maxCheckpointAgeMs,
    expectedSubjectId = null,
    authorizationRef: authorizationRefOption = null,
    authorization: authorizationOption = null,
    authorizationValidator = null,
    authorizationActions = RESTORE_AUTHORIZATION_ACTIONS,
    sessionRef = null,
    epoch: callerEpoch = null,
    liveEpoch = null,
    liveState = null,
    allowUnauthenticated = false,
    targets = null,
    allowUntrustedAnchor = false,
    missingSegment = null,
    interruptionNotice = null,
    reason = 'life-package-restore',
    previousInstanceStore = null,
    extraTombstones = [],
  } = options ?? {}

  if (typeof packagePath !== 'string' || packagePath.length === 0) {
    fail('RESTORE_ARG_INVALID', 'packagePath is required')
  }
  if (typeof targetPath !== 'string' || targetPath.length === 0) {
    fail('RESTORE_ARG_INVALID', 'targetPath is required')
  }
  if (!signingKey) fail('RESTORE_KEY_REQUIRED', 'signingKey is required')
  if (!encryptionKey) fail('RESTORE_KEY_REQUIRED', 'encryptionKey is required')
  if (existsSync(targetPath)) {
    fail('RESTORE_TARGET_EXISTS', `restore target already exists: ${targetPath}`)
  }

  // The caller's execution epoch (C-08 binding). Never defaulted on the
  // caller's behalf: missing binding fails closed before any file is touched.
  if (typeof sessionRef !== 'string' || sessionRef.trim().length === 0) {
    fail('RESTORE_AUTHORIZATION_SESSION_REQUIRED', 'restore requires the caller execution sessionRef for C-08 authorization binding')
  }
  if (!Number.isSafeInteger(callerEpoch) || callerEpoch < 0) {
    fail('RESTORE_AUTHORIZATION_EPOCH_REQUIRED', 'restore requires the caller execution epoch (non-negative integer) for C-08 authorization binding')
  }

  // G3 + S2: authorization must come from the live governance ledger, never
  // from the request-supplied entries (which the caller can re-sign with the
  // request's own key). Missing validator = fail closed. The explicit
  // `allowUnauthenticated: true` escape hatch is only for internal tests of
  // the entries/tombstone mechanics.
  if (authorizationValidator === null && allowUnauthenticated !== true) {
    fail(
      'RESTORE_AUTHORIZATION_VALIDATOR_REQUIRED',
      'restore requires the live governance ledger as the authorization validator; request-supplied entries cannot authorize a restore (allowUnauthenticated:true is reserved for explicit internal tests)',
    )
  }
  if (authorizationValidator !== null) {
    // S2: the caller's execution epoch must equal the live lifecycle epoch, and
    // the restore must advance beyond it (checked again when computing `epoch`).
    if (!Number.isSafeInteger(liveEpoch) || liveEpoch < 0) {
      fail('RESTORE_LIVE_EPOCH_REQUIRED', 'restore requires the live lifecycle epoch for C-08 authorization binding')
    }
    if (liveState === 'deleted') {
      fail('RESTORE_LIVE_SUBJECT_DELETED', 'the live subject lifecycle is deleted; a deleted subject cannot be restored', { liveEpoch, liveState })
    }
    if (callerEpoch !== liveEpoch) {
      fail('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', 'caller epoch must equal the live lifecycle epoch', {
        callerEpoch,
        liveEpoch,
      })
    }
  }

  // 1. Verify the package (manifest signature, checksum, checkpoint) before
  //    looking at any mutable state.
  const verified = verifyLifePackage(packagePath, {
    encryptionKey,
    signingKey,
    now,
    maxCheckpointAgeMs,
    expectedSubjectId,
  })
  const manifest = verified.manifest
  const subjectId = requireSubjectId(manifest)
  const snapshotEpoch = resolveManifestEpoch(manifest)

  // N2 (TOCTOU): the caller reads the live lifecycle *before* acquiring the
  // live instance's writer lease, then passes it as liveEpoch/liveState. The
  // restore runs while the caller holds that lease, so re-read the live
  // lifecycle from the live instance now and refuse if it advanced meanwhile;
  // the restored epoch must advance beyond the CURRENT live epoch, never the
  // stale snapshot. (allowUnauthenticated internal mechanics tests have no
  // live binding and keep the supplied value.)
  let effectiveLiveEpoch = liveEpoch
  if (authorizationValidator !== null && previousInstanceStore
    && typeof previousInstanceStore.getLifecycle === 'function') {
    const freshLive = previousInstanceStore.getLifecycle(subjectId)
    if (!freshLive) {
      fail('RESTORE_LIVE_LIFECYCLE_MISSING', 'the live instance has no lifecycle state for this subject; restore refused', { subjectId })
    }
    const freshEpoch = Number(freshLive.epoch)
    if (!Number.isSafeInteger(freshEpoch) || freshEpoch < 0) {
      fail('RESTORE_LIVE_EPOCH_REQUIRED', 'the live lifecycle epoch is invalid; restore refused', { liveEpoch: freshLive.epoch })
    }
    if (freshLive.state === 'deleted') {
      fail('RESTORE_LIVE_SUBJECT_DELETED', 'the live subject lifecycle is deleted; a deleted subject cannot be restored', {
        liveEpoch: freshEpoch,
        liveState: freshLive.state,
      })
    }
    if (freshEpoch !== liveEpoch || freshLive.state !== liveState) {
      fail('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', 'the live lifecycle changed after the caller snapshot was taken; restore refused', {
        suppliedLiveEpoch: liveEpoch,
        suppliedLiveState: liveState,
        liveEpoch: freshEpoch,
        liveState: freshLive.state,
      })
    }
    if (callerEpoch !== freshEpoch) {
      fail('RESTORE_AUTHORIZATION_EPOCH_MISMATCH', 'caller epoch must equal the current live lifecycle epoch', {
        callerEpoch,
        liveEpoch: freshEpoch,
      })
    }
    effectiveLiveEpoch = freshEpoch
  }

  // 2. C-08 authorization is revalidated against the latest ledger (never the
  //    snapshot) before the anchor may even be backfilled or anything decrypted.
  const authorizationRef = refOf({ authorizationRef: authorizationRefOption, authorization: authorizationOption })
  const authorization = await validateAuthorization({
    entries,
    authorizationRef,
    subjectId,
    snapshotEpoch,
    sessionRef,
    epoch: callerEpoch,
    targets: Array.isArray(targets) ? targets : null,
    now,
    validator: authorizationValidator,
    actions: authorizationActions,
  })
  authorization.unauthenticated = authorizationValidator === null

  // P4 close (HWM anti-rollback): a mere on-disk anchor (guarantee "file") can
  // roll back together with the database and still match the anchor, so it is
  // NOT an anti-rollback guarantee. Refuse automatic restore unless the anchor
  // is trusted, or the operator explicitly acknowledges a manual offline
  // audit (allowUntrustedAnchor: true). Checked before any anchor write or
  // decryption; a refusal leaves the target absent.
  const anchorTrusted = isAntiRollbackGuaranteed(anchorGuarantee)
  if (!anchorTrusted && allowUntrustedAnchor !== true) {
    fail(
      'RESTORE_ANCHOR_UNTRUSTED',
      `anchor guarantee "${anchorGuarantee}" is not an anti-rollback guarantee (a rolled-back database + anchor can match); require a trusted monotonic anchor or explicit manual offline audit confirmation (allowUntrustedAnchor: true / ackManualAnchorAudit)`,
      { guarantee: anchorGuarantee, trustedGuarantees: ['hardware-monotonic', 'tpm-nv', 'os-secure-store'] },
    )
  }
  const antiRollback = anchorTrusted ? 'trusted' : 'unverified-manual-audit'

  // 3. Ledger chain + checkpoint + independent HWM + tombstone merge plan.
  const check = preRestoreCheck({
    manifest,
    signingKey,
    entries,
    anchor,
    anchorGuarantee,
    anchorStore,
    now,
    maxCheckpointAgeMs,
    expectedSubjectId,
    extraTombstones,
  })

  // 4. Decrypt only after every pre-restore check passed. backup-hwm restores
  //    to a brand-new targetPath and refuses an existing target.
  let decrypted
  try {
    decrypted = backupRestoreLifePackage({
      packagePath,
      targetPath,
      encryptionKey,
      signingKey,
      entries,
      anchor,
      anchorGuarantee,
      anchorStore,
      now,
      maxCheckpointAgeMs,
      expectedSubjectId: subjectId,
    })
  } catch (error) {
    if (error?.code !== 'RESTORE_TARGET_EXISTS') cleanupTarget(targetPath)
    throw error
  }

  // 5. Post-restore lifecycle work. Any failure removes the new target and
  //    leaves the previous instance untouched (fail closed).
  let store = null
  try {
    store = new LifeStore(targetPath)
    const integrity = store.verifyIntegrity()
    if (integrity !== 'ok') {
      fail('RESTORE_INTEGRITY_FAILED', 'restored database failed integrity_check', { integrity })
    }
    const subjectRow = store.db.prepare('SELECT id FROM subjects WHERE id = ?').get(subjectId)
    if (!subjectRow) {
      fail('RESTORE_SUBJECT_NOT_FOUND', 'restored snapshot does not contain the manifest subject; refusing to fork a new id', {
        subjectId,
      })
    }
    const lifecycle = store.getLifecycle(subjectId)
    if (!lifecycle) {
      fail('RESTORE_LIFECYCLE_MISSING', 'restored snapshot has no lifecycle state for the subject', { subjectId })
    }
    if (lifecycle.state === 'deleted') {
      fail('RESTORE_SUBJECT_DELETED', 'a deleted subject cannot be restored directly from a snapshot', { subjectId })
    }
    const previousEpoch = Number(lifecycle.epoch)
    if (!Number.isSafeInteger(previousEpoch) || previousEpoch < 0) {
      fail('RESTORE_LIFECYCLE_INVALID', 'restored lifecycle epoch is invalid', { previousEpoch: lifecycle.epoch })
    }
    const previousState = lifecycle.state
    // The authorization was granted under the caller's current epoch N, which
    // must equal the live epoch L; the restore must advance beyond BOTH the
    // snapshot epoch and the live epoch (never lower/equal). Unauthenticated
    // internal restores have no live epoch and fall back to the snapshot floor.
    const liveFloor = Number.isSafeInteger(effectiveLiveEpoch) ? effectiveLiveEpoch : 0
    const epoch = Math.max(previousEpoch, snapshotEpoch, callerEpoch, liveFloor) + 1
    if (Number.isSafeInteger(effectiveLiveEpoch) && epoch <= effectiveLiveEpoch) {
      fail('RESTORE_EPOCH_NOT_ADVANCED', 'restored epoch must be strictly greater than the live lifecycle epoch', {
        liveEpoch: effectiveLiveEpoch,
        epoch,
      })
    }

    const overrideNotice = normalizeNotice(interruptionNotice)
    const hasMissingSegmentOverride = missingSegment !== null && missingSegment !== undefined

    const tx = store.transaction(() => {
      const merge = applyRestoreMergeUnsafe(store, check, { now, subjectId, governance: check.governance, liveStore: previousInstanceStore })
      const invalidated = invalidateQueuesUnsafe(store, { subjectId, now })
      const segment = hasMissingSegmentOverride
        ? buildMissingSegment({ manifest, checkpoint: check.checkpoint, now, override: missingSegment })
        : check.missingSegment
      const notice = overrideNotice ?? buildInterruptionNotice({
        subjectId,
        now,
        epoch,
        previousEpoch,
        manifest,
        checkpoint: check.checkpoint,
        missingSegment: segment.value,
        governance: check.governance,
        merge,
        invalidated,
      })
      const writeAuthority = randomUUID()

      store.db.prepare(
        `UPDATE lifecycle_states SET state = 'active', epoch = ?, last_transition_at = ?, last_transition_by = 'restore',
          superseded_by = NULL, missing_segment = ?, write_authority = ?, authorization_ref = ?, interruption_notice = ?
          WHERE subject_id = ?`,
      ).run(epoch, now, segment.text, writeAuthority, authorization.ref, notice, subjectId)
      store.db.prepare(
        `INSERT INTO lifecycle_transitions (id, subject_id, from_state, to_state, epoch, at, by, authorization_ref, reason)
         VALUES (?, ?, ?, 'active', ?, ?, 'restore', ?, ?)`,
      ).run(
        `lifecycle:${randomUUID()}`, subjectId, previousState, epoch, now, authorization.ref, reason,
      )

      const stateVersion = store.appendStateVersion({
        subjectId,
        entityType: 'lifecycle',
        entityId: subjectId,
        diff: {
          restored: true,
          from: previousState,
          to: 'active',
          previousEpoch,
          epoch,
          packageId: check.packageId,
          ledgerSeq: check.ledger.seq,
          filteredTotal: merge.total,
          writeAuthorityRotated: true,
        },
        sourceRef: authorization.ref,
      })

      const auditId = store.recordAudit(subjectId, RESTORE_PACKAGE_EVENT, {
        packageId: check.packageId,
        targetPath,
        manifestCreatedAt: manifest.created_at ?? null,
        checkpointSeq: check.checkpoint.ledger_seq,
        checkpointTakenAt: check.checkpoint.taken_at ?? null,
        ledgerSeq: check.ledger.seq,
        ledgerHeadHash: check.ledger.headHash,
        tombstones: check.governance.tombstones.length,
        revocations: check.governance.activeRevocations.length,
        filteredCounts: merge.counts,
        filteredTotal: merge.total,
        v4TableCounts: merge.v4TableCounts,
        v5TableCounts: merge.v5TableCounts,
        v6TableCounts: merge.v6TableCounts,
        recallGuardsRestored: merge.recallGuardsRestored,
        recallGuardsFromLive: merge.recallGuardsFromLive,
        derivedCleanup: merge.derivedCleanup,
        reindex: merge.reindex,
        revokedAuthorizations: merge.revokedAuthorizations,
        revokedExpressions: merge.revokedExpressions,
        invalidatedWakes: invalidated.pendingWakeQueueIds.length,
        overdueProspective: invalidated.overdueProspectiveIds.length,
        previousEpoch,
        epoch,
        callerEpoch,
        sessionRef,
        anchorGuarantee,
        antiRollback,
        previousState,
        writeAuthorityRotated: true,
        missingSegment: segment.value,
        interruptionNotice: notice,
        authorizationRef: authorization.ref,
        authorizationSource: authorization.source,
        authorizationSeq: authorization.seq,
        at: now,
      })

      return {
        merge,
        invalidated,
        segment,
        notice,
        writeAuthority,
        stateVersion,
        auditId,
      }
    })

    store.close()
    store = null

    let previousInstance = null
    if (previousInstanceStore) {
      previousInstance = supersedePreviousInstance(previousInstanceStore, {
        subjectId,
        now,
        authorizationRef: authorization.ref,
        targetPath,
      })
    }

    return {
      ok: true,
      subjectId,
      sameId: true,
      targetPath,
      hash: decrypted.hash,
      manifest,
      packageId: check.packageId,
      checkpoint: check.checkpoint,
      ledger: check.ledger,
      hwm: check.hwm,
      governance: check.governance,
      merge: tx.merge,
      reindex: tx.merge.reindex,
      v4TableCounts: tx.merge.v4TableCounts,
      v5TableCounts: tx.merge.v5TableCounts,
      v6TableCounts: tx.merge.v6TableCounts,
      invalidated: tx.invalidated,
      epoch: { previous: previousEpoch, restored: epoch, manifest: snapshotEpoch, caller: callerEpoch },
      sessionRef,
      anchorGuarantee,
      antiRollback,
      writeAuthority: tx.writeAuthority,
      previousWriteAuthorityRevoked: true,
      missingSegment: tx.segment.value,
      interruptionNotice: tx.notice,
      authorization,
      auditId: tx.auditId,
      stateVersion: tx.stateVersion,
      previousInstance,
      restoredAt: now,
      verifiedAt: now,
    }
  } catch (error) {
    if (store) {
      try { store.close() } catch {}
    }
    cleanupTarget(targetPath)
    throw error
  }
}

/**
 * Full FR-11 restore. Async because a caller-supplied authorization validator
 * may be async. Always resolves to a result object or rejects with a
 * RestorePackageError carrying a stable `code`.
 */
export async function restoreLifePackage(options = {}) {
  try {
    return await performRestore(options)
  } catch (error) {
    throw toRestoreError(error)
  }
}
