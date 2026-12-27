/**
 * FR-09 / FR-13 无来源历史日记隔离标记落账（legacy-quarantine-apply）。
 *
 * 职责：把 legacy-audit 生成的 quarantine mark 追加进调用方 store 的 `audit_log`
 * （event = `legacy_diary_quarantined`），绝不 UPDATE / DELETE `diary_entries`，
 * 也绝不删除任何原文。
 *
 * 安全与运维约束：
 * - 本模块**从不按路径打开数据库**，必须显式传入已打开的 LifeStore 或 DatabaseSync；
 *   因此不会被误用来写「真实库」。
 * - 默认 dryRun=true：只读地计算「待落账 / 已落账 / 无效」，不写任何行；
 *   只有显式 `dryRun: false` 才会追加 audit_log。
 * - 幂等：以 mark.markId 为幂等键（同时写入 payload.idempotencyKey）。
 *   audit_log 里已有同一 markId 的行就视为已落账，不再重复插入，也不覆盖旧行。
 * - 原子：真实写入在一个事务里「重新检查 → 插入」；遇到无效/被篡改的 mark
 *   或写失败时整批回滚（fail-closed），不留下半批。
 * - 回执：返回逐 mark 的 receipt（applied / already_applied / would_apply /
 *   invalid / blocked）、写入通道与 audit id；并给出写入前后 diary_entries 指纹，
 *   证明原文未被改动。
 *
 * CLI：
 *   node life-core/legacy-quarantine-apply.mjs <life.db>               # 只读 dry-run
 *   node life-core/legacy-quarantine-apply.mjs <life.db> --apply --confirm  # 追加审计行
 */

import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  QUARANTINE_EVENT,
  canonicalJson,
  openLifeDbReadOnly,
  scanLegacyDiaries,
  sha256Hex,
  verifyQuarantineMark,
} from './legacy-audit.mjs'

export const LEGACY_APPLY_SCHEMA = 'life.legacy-quarantine-apply.v1'

export class LegacyQuarantineApplyError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'LegacyQuarantineApplyError'
    this.code = code
  }
}

const DIARY_COLUMNS = 'id, subject_id, day, text, source_refs_json, created_at, updated_at'

// ---------------------------------------------------------------------------
// 输入 / 目标解析
// ---------------------------------------------------------------------------

function resolveMarks(options) {
  if (Array.isArray(options.marks)) return options.marks
  if (options.report && typeof options.report === 'object') {
    if (!Array.isArray(options.report.quarantine)) {
      throw new LegacyQuarantineApplyError('LEGACY_APPLY_INPUT_REQUIRED', 'report.quarantine must be an array')
    }
    return options.report.quarantine
  }
  throw new LegacyQuarantineApplyError('LEGACY_APPLY_INPUT_REQUIRED', 'marks (array) or report is required')
}

/** 只接受调用方已打开的 LifeStore / DatabaseSync；拒绝字符串路径。 */
function resolveTarget(options) {
  if (typeof options.store === 'string' || typeof options.db === 'string' || options.dbPath !== undefined) {
    throw new LegacyQuarantineApplyError(
      'LEGACY_APPLY_PATH_NOT_ALLOWED',
      'this module never opens a DB by path; pass an opened LifeStore or DatabaseSync (use openLifeDbReadOnly for read-only scans)',
    )
  }
  const { store, db } = options
  let handle = null
  if (db !== undefined && db !== null) {
    if (typeof db.prepare !== 'function') {
      throw new LegacyQuarantineApplyError('LEGACY_APPLY_BAD_TARGET', 'db must be an opened DatabaseSync (with prepare())')
    }
    handle = db
  } else if (store !== undefined && store !== null) {
    if (typeof store.prepare === 'function') handle = store
    else if (store.db && typeof store.db.prepare === 'function') handle = store.db
  }
  if (!handle) {
    throw new LegacyQuarantineApplyError('LEGACY_APPLY_TARGET_REQUIRED', 'store or db (opened SQLite handle) is required; refusing to guess a database')
  }
  const auditWriter = store && typeof store.recordAudit === 'function' ? store.recordAudit.bind(store) : null
  const transaction = store && typeof store.transaction === 'function' ? store.transaction.bind(store) : null
  return { db: handle, auditWriter, transaction }
}

function tableExists(db, name) {
  return db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name) !== undefined
}

function readDiaryFingerprint(db) {
  let exists = false
  try {
    exists = tableExists(db, 'diary_entries')
  } catch {
    return null
  }
  if (!exists) return { present: false, rows: 0, sha256: null }
  const rows = db.prepare(`SELECT ${DIARY_COLUMNS} FROM diary_entries ORDER BY id ASC`).all()
  return { present: true, rows: rows.length, sha256: sha256Hex(canonicalJson(rows)) }
}

function safeFingerprint(db) {
  try {
    return readDiaryFingerprint(db)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 已落账标记读取
// ---------------------------------------------------------------------------

function readExistingAudit(db) {
  if (!tableExists(db, 'audit_log')) {
    throw new LegacyQuarantineApplyError('LEGACY_APPLY_NO_AUDIT_TABLE', 'audit_log table missing; cannot apply quarantine marks')
  }
  const rows = db.prepare(
    'SELECT id, subject_id, event, payload_json, created_at FROM audit_log WHERE event = ? ORDER BY created_at ASC, id ASC',
  ).all(QUARANTINE_EVENT)
  const byMarkId = new Map()
  const unreadable = []
  for (const row of rows) {
    let payload = null
    try {
      payload = JSON.parse(row.payload_json ?? '{}')
    } catch {
      unreadable.push(row.id)
      continue
    }
    if (!payload || typeof payload !== 'object') {
      unreadable.push(row.id)
      continue
    }
    const key = typeof payload.idempotencyKey === 'string' && payload.idempotencyKey
      ? payload.idempotencyKey
      : typeof payload.markId === 'string' && payload.markId
        ? payload.markId
        : null
    if (!key) {
      unreadable.push(row.id)
      continue
    }
    if (!byMarkId.has(key)) {
      byMarkId.set(key, { auditId: row.id, subjectId: row.subject_id ?? null, createdAt: row.created_at ?? null, payload })
    }
  }
  return { byMarkId, unreadable, total: rows.length }
}

function validateMark(mark) {
  const verified = verifyQuarantineMark(mark)
  if (!verified.ok) return verified
  if (typeof mark.markId !== 'string' || mark.markId.trim() === '') {
    return { ok: false, detail: 'markId missing' }
  }
  if (typeof mark.diaryId !== 'string' || mark.diaryId.trim() === '') {
    return { ok: false, detail: 'diaryId missing' }
  }
  return { ok: true }
}

function planMarks(db, marks) {
  const existing = readExistingAudit(db)
  const entries = []
  const seenInBatch = new Map()
  for (const mark of marks) {
    const verified = validateMark(mark)
    if (!verified.ok) {
      entries.push({ kind: 'invalid', mark, reason: verified.detail })
      continue
    }
    // 同一批里重复出现的 mark 只落账一次；后续出现记为 duplicate（不重复 INSERT）。
    if (seenInBatch.has(mark.markId)) {
      entries.push({ kind: 'duplicate', mark, first: seenInBatch.get(mark.markId) })
      continue
    }
    const prior = existing.byMarkId.get(mark.markId)
    let entry
    if (prior) entry = { kind: 'already_applied', mark, prior }
    else entry = { kind: 'apply', mark }
    entries.push(entry)
    seenInBatch.set(mark.markId, entry)
  }
  return { entries, unreadable: existing.unreadable }
}

// ---------------------------------------------------------------------------
// 写入 audit_log（只 INSERT）
// ---------------------------------------------------------------------------

function auditPayloadFor(mark, options) {
  return {
    markId: mark.markId,
    markType: mark.markType,
    diaryId: mark.diaryId,
    status: mark.status,
    severity: mark.severity,
    reason: mark.reason,
    signals: mark.signals ?? [],
    sourceRefs: mark.sourceRefs ?? [],
    textSha256: mark.textSha256 ?? null,
    entryHash: mark.entryHash ?? null,
    markHash: mark.markHash,
    originalRetained: true,
    deleteOriginal: false,
    silentUse: false,
    usagePolicy: mark.usagePolicy ?? 'deny_until_review',
    actor: options.actor ?? mark.actor ?? 'legacy-audit',
    markedAt: mark.markedAt ?? null,
    idempotencyKey: mark.markId,
  }
}

function insertAudit(target, mark, options) {
  const subjectId = mark.subjectId ?? options.subjectId ?? 'default'
  const payload = auditPayloadFor(mark, options)
  if (target.auditWriter) {
    const id = target.auditWriter(subjectId, QUARANTINE_EVENT, payload)
    return { receiptId: typeof id === 'string' ? id : null, channel: 'store.recordAudit' }
  }
  const id = `audit:${randomUUID()}`
  target.db.prepare(
    'INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, subjectId, QUARANTINE_EVENT, JSON.stringify(payload), Date.now())
  return { receiptId: id, channel: 'audit_log.insert' }
}

function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // rollback best-effort; original error wins
    }
    throw error
  }
}

// ---------------------------------------------------------------------------
// 结果 / 回执
// ---------------------------------------------------------------------------

function buildResult(input) {
  const {
    now,
    dryRun,
    plan,
    before,
    after,
    inserted,
    abortedReason,
    error,
    fallbackSubjectId,
  } = input
  const receipts = []
  let toApply = 0
  let applied = 0
  let alreadyApplied = 0
  let duplicate = 0
  let invalid = 0
  let pending = 0
  let blocked = 0

  for (const entry of plan ? plan.entries : []) {
    const mark = entry.mark ?? {}
    const base = {
      markId: typeof mark.markId === 'string' ? mark.markId : null,
      diaryId: typeof mark.diaryId === 'string' ? mark.diaryId : null,
      subjectId: typeof mark.subjectId === 'string' ? mark.subjectId : (fallbackSubjectId ?? null),
      markHash: typeof mark.markHash === 'string' ? mark.markHash : null,
    }
    if (entry.kind === 'invalid') {
      invalid += 1
      receipts.push({ ...base, action: 'invalid', receiptId: null, reason: entry.reason ?? 'invalid mark' })
      continue
    }
    if (entry.kind === 'already_applied') {
      alreadyApplied += 1
      receipts.push({
        ...base,
        action: 'already_applied',
        receiptId: entry.prior.auditId,
        existingReceiptId: entry.prior.auditId,
        priorSubjectId: entry.prior.subjectId ?? null,
        markHashMatched: entry.prior.payload?.markHash === mark.markHash,
      })
      continue
    }
    if (entry.kind === 'duplicate') {
      duplicate += 1
      const first = entry.first
      const wroteFirst = inserted ? inserted.get(mark.markId) : null
      receipts.push({
        ...base,
        action: 'duplicate',
        receiptId: wroteFirst?.receiptId ?? first?.prior?.auditId ?? null,
        duplicateOf: mark.markId,
      })
      continue
    }
    toApply += 1
    if (dryRun) {
      pending += 1
      receipts.push({ ...base, action: 'would_apply', receiptId: null })
      continue
    }
    if (abortedReason) {
      blocked += 1
      receipts.push({ ...base, action: 'blocked', receiptId: null, reason: abortedReason })
      continue
    }
    const wrote = inserted ? inserted.get(mark.markId) : null
    if (wrote) {
      applied += 1
      receipts.push({ ...base, action: 'applied', receiptId: wrote.receiptId, channel: wrote.channel })
    } else {
      blocked += 1
      receipts.push({ ...base, action: 'blocked', receiptId: null, reason: 'not_applied' })
    }
  }

  const diaryUnchanged = Boolean(before && after && before.sha256 === after.sha256 && before.rows === after.rows)
  const ok = !error && invalid === 0 && blocked === 0 && diaryUnchanged
  const persisted = !dryRun && !error && invalid === 0 && blocked === 0 && applied === toApply

  return {
    schema: LEGACY_APPLY_SCHEMA,
    generatedAt: now,
    dryRun,
    ok,
    event: QUARANTINE_EVENT,
    counts: {
      marks: plan ? plan.entries.length : 0,
      toApply,
      applied,
      alreadyApplied,
      duplicate,
      invalid,
      pending,
      blocked,
    },
    persisted,
    originalRetained: true,
    deleteOriginal: false,
    silentUse: false,
    mutation: {
      channel: 'audit_log',
      inserts: dryRun ? 0 : applied,
      updates: 0,
      deletes: 0,
      diaryEntriesTouched: false,
    },
    diary: { before: before ?? null, after: after ?? null, unchanged: diaryUnchanged },
    receipts,
    unreadableAuditRows: plan ? (plan.unreadable?.length ?? 0) : 0,
    unreadableAuditIds: plan ? [...(plan.unreadable ?? [])] : [],
    error: error ?? null,
  }
}

// ---------------------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------------------

/**
 * 将 quarantine marks 追加到 audit_log。
 *
 * @param {object} options
 * @param {object} [options.store]      已打开的 LifeStore（使用 store.recordAudit / store.transaction）
 * @param {object} [options.db]         已打开的 DatabaseSync（与 store 二选一）
 * @param {object} [options.report]     legacy-audit 报告（取 report.quarantine）
 * @param {object[]} [options.marks]    或直接给 marks 数组
 * @param {boolean} [options.dryRun=true] 默认只读 dry-run；显式 false 才写 audit_log
 * @param {string} [options.subjectId]  mark 缺 subjectId 时的兜底
 * @param {string} [options.actor]      落账人（默认 mark.actor / 'legacy-audit'）
 * @param {number} [options.now]        result.generatedAt
 * @returns {object} 结果与逐 mark 回执
 */
export function applyLegacyQuarantineMarks(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new LegacyQuarantineApplyError('LEGACY_APPLY_INPUT_REQUIRED', 'options object is required')
  }
  const dryRun = options.dryRun !== false
  const marks = resolveMarks(options)
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const target = resolveTarget(options)
  const fallbackSubjectId = options.subjectId ?? null

  if (dryRun) {
    const before = safeFingerprint(target.db)
    const plan = planMarks(target.db, marks)
    const after = safeFingerprint(target.db)
    return buildResult({ now, dryRun: true, plan, before, after, inserted: null, abortedReason: null, error: null, fallbackSubjectId })
  }

  const before = safeFingerprint(target.db)
  let outcome
  try {
    const run = () => {
      const plan = planMarks(target.db, marks)
      if (plan.entries.some((entry) => entry.kind === 'invalid')) {
        return { aborted: 'invalid_marks', plan, inserted: new Map() }
      }
      const inserted = new Map()
      for (const entry of plan.entries) {
        if (entry.kind !== 'apply') continue
        inserted.set(entry.mark.markId, insertAudit(target, entry.mark, { ...options, subjectId: fallbackSubjectId }))
      }
      return { aborted: null, plan, inserted }
    }
    outcome = target.transaction ? target.transaction(run) : runInTransaction(target.db, run)
  } catch (error) {
    const after = safeFingerprint(target.db)
    let plan = null
    try {
      plan = planMarks(target.db, marks)
    } catch {
      plan = null
    }
    return buildResult({
      now,
      dryRun: false,
      plan,
      before,
      after,
      inserted: new Map(),
      abortedReason: 'write_failed',
      error: { code: 'LEGACY_APPLY_WRITE_FAILED', message: error?.message ?? String(error) },
      fallbackSubjectId,
    })
  }

  const after = safeFingerprint(target.db)
  return buildResult({
    now,
    dryRun: false,
    plan: outcome.plan,
    before,
    after,
    inserted: outcome.inserted,
    abortedReason: outcome.aborted,
    error: null,
    fallbackSubjectId,
  })
}

/** 强制 dry-run 的语义别名（永不写 DB）。 */
export function planLegacyQuarantineMarks(options = {}) {
  return applyLegacyQuarantineMarks({ ...options, dryRun: true })
}

/** 查看 audit_log 里已经落账的隔离标记（只读）。 */
export function inspectLegacyQuarantineAudit(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new LegacyQuarantineApplyError('LEGACY_APPLY_INPUT_REQUIRED', 'options object is required')
  }
  const target = resolveTarget(options)
  const existing = readExistingAudit(target.db)
  const entries = [...existing.byMarkId.entries()].map(([markId, item]) => ({
    markId,
    diaryId: item.payload?.diaryId ?? null,
    subjectId: item.subjectId ?? null,
    auditId: item.auditId,
    createdAt: item.createdAt,
    markHash: item.payload?.markHash ?? null,
    status: item.payload?.status ?? null,
    severity: item.payload?.severity ?? null,
    originalRetained: item.payload?.originalRetained ?? null,
    deleteOriginal: item.payload?.deleteOriginal ?? null,
    silentUse: item.payload?.silentUse ?? null,
  })).sort((a, b) => a.markId.localeCompare(b.markId))
  return {
    schema: LEGACY_APPLY_SCHEMA,
    event: QUARANTINE_EVENT,
    total: entries.length,
    auditRows: existing.total,
    entries,
    unreadable: existing.unreadable.length,
    unreadableIds: [...existing.unreadable],
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const confirm = args.includes('--confirm')
  const dbPath = args.find((arg) => !arg.startsWith('--'))
  if (!dbPath) {
    console.error('usage: node life-core/legacy-quarantine-apply.mjs <life.db> [--apply --confirm]')
    process.exitCode = 1
  } else if (apply && !confirm) {
    console.error('refusing to write: --apply requires --confirm (without it, only dry-run is allowed)')
    process.exitCode = 1
  } else {
    try {
      if (apply) {
        const db = new DatabaseSync(dbPath)
        try {
          const report = scanLegacyDiaries(db, { now: Date.now() })
          const result = applyLegacyQuarantineMarks({ report, db, dryRun: false, now: report.generatedAt })
          console.log(JSON.stringify(result, null, 2))
          if (!result.ok) process.exitCode = 2
        } finally {
          db.close()
        }
      } else {
        const db = openLifeDbReadOnly(dbPath)
        try {
          const report = scanLegacyDiaries(db, { now: Date.now() })
          const result = applyLegacyQuarantineMarks({ report, db, now: report.generatedAt })
          console.log(JSON.stringify(result, null, 2))
          if (!result.ok) process.exitCode = 2
        } finally {
          db.close()
        }
      }
    } catch (error) {
      console.error(`${error.code ?? 'LEGACY_APPLY_ERROR'}: ${error.message}`)
      process.exitCode = 1
    }
  }
}
