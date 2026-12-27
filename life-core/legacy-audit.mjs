/**
 * FR-09 / FR-13 无来源历史日记审计与隔离（legacy-audit）。
 *
 * 设计要点：
 * - 只读扫描 diary_entries：找出 source_refs 为空 / 未知（无法解析）/ 指向已删除来源的日记，
 *   同时识别 source_refs 指向未来、跨主体、类型不符、部分可解析等伪造/篡改迹象。
 * - 区分「正常历史迁移」与「伪造」：
 *     · verified                全部来源可解析到有效 episode 且有 source envelope（现代链路）。
 *     · legacy_migration        全部来源可解析，但是 source envelope 启用前的历史 episode，
 *                               或经 audit_log `import_mnemon` 可追溯的 Mnemon 导入。
 *                               → 允许使用，但必须带 provenanceLabel（不静默）。
 *     · legacy_unsourced        source_refs 为空，且日记创建于来源追踪启用之前（正常历史遗留）。
 *                               → 隔离（quarantine），不删除原文。
 *     · source_deleted          至少一个来源 episode 已删除（deleted=1）。→ 隔离。
 *     · source_unknown          非空 source_refs 全部无法解析到 episode/信封。→ 隔离。
 *     · forged_suspected        存在决定性伪造/篡改信号（未知与有效来源混杂、未来来源、
 *                               跨主体来源、空来源但创建于来源追踪之后、非法 JSON/条目、
 *                               声称 Mnemon 导入但 audit_log 无记录等）。→ 隔离，critical。
 * - 本模块不删除、不改写任何 diary_entries 行；quarantine 是「标记 + 禁止静默使用」：
 *   `buildQuarantineMark` 生成不可变标记，`applyQuarantineMarks` 只能通过调用方注入的
 *   store.recordAudit / write 落账（默认无 writer 时返回 pending，绝不假装已持久化）。
 * - 报告带 hash 链（replay.events）与 reportHash，可 `verifyLegacyAuditReport` 自校验、
 *   可 `replayLegacyAudit` 对同一 DB 重跑比对。报告只含 textSha256 / 长度，默认不复制原文。
 * - 扫描只执行 SELECT；`openLifeDbReadOnly` 以 SQLITE 只读方式打开 DB。
 *
 * CLI（只读）：
 *   node life-core/legacy-audit.mjs /path/to/life.db [--text] [--excerpt]
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const LEGACY_AUDIT_SCHEMA = 'life.legacy-audit.v1'
export const LEGACY_REPLAY_VERSION = 'life.legacy-audit.replay.v1'
export const LEGACY_MARK_SCHEMA = 'life.legacy-audit.mark.v1'
export const QUARANTINE_EVENT = 'legacy_diary_quarantined'
export const GENESIS_HASH = '0'.repeat(64)

export const LEGACY_STATUS = Object.freeze({
  VERIFIED: 'verified',
  LEGACY_MIGRATION: 'legacy_migration',
  LEGACY_UNSOURCED: 'legacy_unsourced',
  SOURCE_DELETED: 'source_deleted',
  SOURCE_UNKNOWN: 'source_unknown',
  FORGED_SUSPECTED: 'forged_suspected',
})

export const LEGACY_DISPOSITION = Object.freeze({
  ALLOW: 'allow',
  ALLOW_LABELED: 'allow_labeled',
  QUARANTINE: 'quarantine',
})

export const STATUS_POLICY = Object.freeze({
  verified: { disposition: 'allow', severity: 'none' },
  legacy_migration: { disposition: 'allow_labeled', severity: 'info' },
  legacy_unsourced: { disposition: 'quarantine', severity: 'medium' },
  source_deleted: { disposition: 'quarantine', severity: 'high' },
  source_unknown: { disposition: 'quarantine', severity: 'high' },
  forged_suspected: { disposition: 'quarantine', severity: 'critical' },
})

const STATUS_ORDER = Object.freeze([
  'verified', 'legacy_migration', 'legacy_unsourced', 'source_deleted', 'source_unknown', 'forged_suspected',
])
const DISPOSITION_ORDER = Object.freeze(['allow', 'allow_labeled', 'quarantine'])
const SEVERITY_ORDER = Object.freeze(['none', 'info', 'medium', 'high', 'critical'])

/** 决定性伪造信号：任一出现即把日记判为 forged_suspected。 */
const DECISIVE_SIGNALS = Object.freeze(new Set([
  'malformed_source_refs',
  'invalid_ref_entry',
  'empty_refs_after_provenance_era',
  'partial_resolution',
  'ref_subject_mismatch',
  'future_dated_ref',
  'import_claim_without_audit',
  'ref_type_mismatch',
]))

const IMPORT_EVENTS = Object.freeze(['import_mnemon', 'subject_imported'])

export class LegacyAuditError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'LegacyAuditError'
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** 稳定序列化：对象键排序、忽略 undefined，保证同一内容 hash 一致。 */
export function canonicalJson(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

function toInt(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function uniqSorted(list) {
  return [...new Set(list)].sort()
}

function safeJson(text, fallback = null) {
  if (typeof text !== 'string') return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

// ---------------------------------------------------------------------------
// source_refs 解析
// ---------------------------------------------------------------------------

/**
 * 解析 diary 的 source_refs（接受 DB 的 `source_refs_json` 字符串、已解析数组或 null）。
 * 永不 throw；畸形输入以 malformed / invalid 字段报告。
 */
export function parseSourceRefs(raw) {
  const out = {
    refs: [],
    invalid: [],
    duplicates: [],
    malformed: false,
    malformedReason: null,
    rawKind: raw === null || raw === undefined ? 'null' : Array.isArray(raw) ? 'array' : typeof raw,
  }
  let value
  if (raw === null || raw === undefined) {
    value = []
  } else if (Array.isArray(raw)) {
    value = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') {
      value = []
    } else {
      try {
        value = JSON.parse(trimmed)
      } catch {
        out.malformed = true
        out.malformedReason = 'invalid_json'
        return out
      }
      if (!Array.isArray(value)) {
        out.malformed = true
        out.malformedReason = 'not_array'
        return out
      }
    }
  } else {
    out.malformed = true
    out.malformedReason = `unsupported_type:${typeof raw}`
    return out
  }

  const seen = new Set()
  const duplicates = new Set()
  value.forEach((item, index) => {
    if (typeof item !== 'string') {
      out.invalid.push({ index, reason: 'non_string', valueType: typeof item })
      return
    }
    const ref = item.trim()
    if (ref === '') {
      out.invalid.push({ index, reason: 'empty_string', valueType: 'string' })
      return
    }
    if (seen.has(ref)) duplicates.add(ref)
    else {
      seen.add(ref)
      out.refs.push(ref)
    }
  })
  out.duplicates = [...duplicates].sort()
  return out
}

// ---------------------------------------------------------------------------
// 只读 DB 打开
// ---------------------------------------------------------------------------

/** 以只读（SQLITE_OPEN_READONLY）方式打开 SQLite 文件；不会创建或改写数据。 */
export function openLifeDbReadOnly(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') throw new LegacyAuditError('LEGACY_AUDIT_DB_PATH_REQUIRED', 'dbPath required')
  if (!existsSync(dbPath)) throw new LegacyAuditError('LEGACY_AUDIT_DB_MISSING', `life.db not found: ${dbPath}`)
  return new DatabaseSync(dbPath, { readOnly: true })
}

/** 打开真实 life.db（只读）→ 扫描 → 关闭。供离线审计/测试使用。 */
export function scanLifeDbReadOnly(dbPath, options = {}) {
  const db = openLifeDbReadOnly(dbPath)
  try {
    return scanLegacyDiaries(db, options)
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// 扫描上下文
// ---------------------------------------------------------------------------

function readTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return new Set(rows.map((row) => row.name))
}

function collectImportAudit(db, tables) {
  const events = []
  const ids = new Set()
  if (!tables.has('audit_log')) return { events, ids }
  const rows = db.prepare(
    `SELECT id, subject_id, event, payload_json, created_at FROM audit_log
     WHERE event IN (${IMPORT_EVENTS.map(() => '?').join(',')}) ORDER BY created_at ASC, id ASC`,
  ).all(...IMPORT_EVENTS)
  for (const row of rows) {
    const payload = safeJson(row.payload_json, {}) ?? {}
    const referenced = new Set()
    const add = (value) => {
      if (typeof value === 'string' && value.trim()) referenced.add(value.trim())
    }
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (!item || typeof item !== 'object') continue
        add(item.episodeId)
        add(item.id)
        add(item.sourceRef)
      }
    }
    add(payload.episodeId)
    add(payload.insightId)
    if (Array.isArray(payload.episodeIds)) payload.episodeIds.forEach(add)
    for (const id of referenced) ids.add(id)
    events.push({
      auditId: row.id,
      event: row.event,
      createdAt: toInt(row.created_at, null),
      subjectId: row.subject_id ?? null,
      ids: [...referenced].sort(),
    })
  }
  return { events, ids }
}

function buildContext(db, tables, options = {}) {
  const firstEnvelopeAt = tables.has('source_envelopes')
    ? toInt(db.prepare('SELECT MIN(created_at) AS t FROM source_envelopes').get()?.t, null)
    : null
  const schemaV2At = tables.has('schema_migrations')
    ? toInt(db.prepare('SELECT applied_at FROM schema_migrations WHERE version >= 2 ORDER BY version ASC LIMIT 1').get()?.applied_at, null)
    : null
  const importAudit = collectImportAudit(db, tables)
  // 来源追踪实际启用的时间：优先用首个 source envelope 的创建时间；库中从未有过信封时退回 schema v2 时间。
  const derivedCutoff = firstEnvelopeAt ?? schemaV2At ?? null
  const legacyEraCutoffAt = options.legacyEraBefore !== undefined ? options.legacyEraBefore : derivedCutoff
  return {
    tables,
    firstEnvelopeAt,
    schemaV2At,
    legacyEraCutoffAt,
    hasSourceEnvelopes: tables.has('source_envelopes'),
    hasAuditLog: tables.has('audit_log'),
    importAuditEvents: importAudit.events,
    importAuditIds: importAudit.ids,
    queries: {
      episodeById: tables.has('episodes')
        ? db.prepare('SELECT id, subject_id, kind, role, source_id, created_at, deleted FROM episodes WHERE id = ?')
        : null,
      episodeBySourceId: tables.has('episodes')
        ? db.prepare('SELECT id, subject_id, kind, role, source_id, created_at, deleted FROM episodes WHERE source_id = ? LIMIT 1')
        : null,
      envelopeById: tables.has('source_envelopes')
        ? db.prepare('SELECT id, source_kind, trust, sensitivity, scope, created_at FROM source_envelopes WHERE id = ?')
        : null,
    },
  }
}

// ---------------------------------------------------------------------------
// 来源解析
// ---------------------------------------------------------------------------

function findImportEvidence(ref, episode, ctx) {
  if (!episode) return null
  for (const event of ctx.importAuditEvents) {
    if (event.ids.includes(ref) || event.ids.includes(episode.id) || (episode.source_id && event.ids.includes(episode.source_id))) {
      return `${event.event}:${event.auditId}`
    }
  }
  return null
}

/**
 * 解析单个来源引用。
 * resolution ∈ resolved | deleted | unknown | wrong_subject | future_dated
 */
export function resolveSourceRef(ref, diary, ctx) {
  const { queries } = ctx
  let episode = queries.episodeById ? queries.episodeById.get(ref) ?? null : null
  let envelope = queries.envelopeById ? queries.envelopeById.get(ref) ?? null : null
  let matchedBy = episode ? 'episode' : envelope ? 'envelope' : null

  if (!episode && !envelope && ref.startsWith('se:') && queries.episodeBySourceId) {
    episode = queries.episodeBySourceId.get(ref) ?? null
    if (episode) matchedBy = 'episode.source_id'
  }
  if (!episode && !envelope && queries.episodeBySourceId) {
    episode = queries.episodeBySourceId.get(ref) ?? null
    if (episode) matchedBy = 'episode.source_id'
  }
  if (episode && !envelope && episode.source_id && queries.envelopeById) {
    envelope = queries.envelopeById.get(episode.source_id) ?? null
  }

  const base = {
    ref,
    matchedBy,
    episodeId: episode?.id ?? null,
    episodeKind: episode?.kind ?? null,
    episodeRole: episode?.role ?? null,
    episodeCreatedAt: episode ? toInt(episode.created_at, null) : null,
    episodeSourceId: episode?.source_id ?? null,
    deleted: episode ? Number(episode.deleted ?? 0) : null,
    envelopeId: envelope?.id ?? null,
    envelopeCreatedAt: envelope ? toInt(envelope.created_at, null) : null,
    envelopeTrust: envelope?.trust ?? null,
    preEnvelope: false,
    legacyMnemon: false,
    importEvidence: null,
    resolution: 'unknown',
  }

  if (!episode && !envelope) return base

  if (episode && episode.subject_id !== diary.subjectId) {
    return { ...base, resolution: 'wrong_subject' }
  }
  if (episode && Number(episode.deleted ?? 0) === 1) {
    return { ...base, resolution: 'deleted' }
  }
  const sourceAt = episode ? base.episodeCreatedAt : base.envelopeCreatedAt
  if (sourceAt !== null && sourceAt !== undefined && sourceAt > diary.createdAt) {
    return { ...base, resolution: 'future_dated' }
  }

  const preEnvelope = Boolean(episode) && episode.source_id == null
    && (ctx.firstEnvelopeAt === null || (base.episodeCreatedAt !== null && base.episodeCreatedAt < ctx.firstEnvelopeAt))
  const legacyMnemon = Boolean(episode) && ref.startsWith('mnemon:') && episode.kind === 'legacy_insight'
  return {
    ...base,
    resolution: 'resolved',
    preEnvelope,
    legacyMnemon,
    importEvidence: findImportEvidence(ref, episode, ctx),
  }
}

// ---------------------------------------------------------------------------
// 分类
// ---------------------------------------------------------------------------

function statusReason(status, subkind, ctx, signals) {
  switch (status) {
    case 'verified':
      return '全部来源可解析到当前有效的 episode / source envelope'
    case 'legacy_migration':
      if (subkind === 'mnemon_import') return '来源为 Mnemon 导入，audit_log 的 import_mnemon 记录可追溯；无 source envelope'
      return '来源为 source envelope 启用前的历史 episode，全部可解析且未删除'
    case 'legacy_unsourced':
      return ctx.legacyEraCutoffAt === null
        ? 'source_refs 为空，且当前库无来源追踪设施（旧库）；按历史遗留隔离，保留原文'
        : 'source_refs 为空，日记创建于来源追踪启用之前；按历史遗留隔离，保留原文'
    case 'source_deleted':
      return '存在已删除（deleted=1）的来源 episode；原文保留，隔离且不再静默使用'
    case 'source_unknown':
      return 'source_refs 非空但无法解析到任何 episode 或 source envelope；原文保留，隔离'
    case 'forged_suspected':
      return `存在伪造/篡改迹象（${[...new Set(signals.filter((s) => DECISIVE_SIGNALS.has(s.code)).map((s) => s.code))].join('、') || '决定性信号'}）；原文保留，隔离`
    default:
      return ''
  }
}

function classifyDiary(parsed, resolutions, diary, ctx) {
  const signals = []
  if (parsed.malformed) signals.push({ code: 'malformed_source_refs', detail: parsed.malformedReason ?? 'malformed' })
  for (const item of parsed.invalid) signals.push({ code: 'invalid_ref_entry', detail: `index ${item.index}: ${item.reason}` })
  if (parsed.duplicates.length > 0) signals.push({ code: 'duplicate_refs', detail: parsed.duplicates.join(', ') })

  const refs = parsed.refs
  let status = null
  let subkind = null
  const migrationEvidence = []

  if (parsed.malformed || parsed.invalid.length > 0) {
    status = 'forged_suspected'
  } else if (refs.length === 0) {
    const legacyEra = ctx.legacyEraCutoffAt === null || diary.createdAt < ctx.legacyEraCutoffAt
    if (legacyEra) {
      status = 'legacy_unsourced'
      migrationEvidence.push(ctx.legacyEraCutoffAt === null ? 'no_provenance_infrastructure' : `created_before_provenance_era:${ctx.legacyEraCutoffAt}`)
    } else {
      status = 'forged_suspected'
      signals.push({ code: 'empty_refs_after_provenance_era', detail: `createdAt=${diary.createdAt} >= cutoff=${ctx.legacyEraCutoffAt}` })
    }
  } else {
    const live = resolutions.filter((r) => r.resolution === 'resolved')
    const unknown = resolutions.filter((r) => r.resolution === 'unknown')
    const deleted = resolutions.filter((r) => r.resolution === 'deleted')
    const wrongSubject = resolutions.filter((r) => r.resolution === 'wrong_subject')
    const future = resolutions.filter((r) => r.resolution === 'future_dated')

    for (const r of wrongSubject) signals.push({ code: 'ref_subject_mismatch', detail: `${r.ref} → episode ${r.episodeId}` })
    for (const r of future) signals.push({ code: 'future_dated_ref', detail: `${r.ref} created ${r.episodeCreatedAt ?? r.envelopeCreatedAt} > diary ${diary.createdAt}` })
    for (const r of live) {
      if (r.ref.startsWith('mnemon:') && r.episodeId && r.episodeKind !== 'legacy_insight' && !r.importEvidence) {
        signals.push({ code: 'ref_type_mismatch', detail: `${r.ref} → episode.kind=${r.episodeKind}` })
      }
      if (r.ref.startsWith('session-') && r.episodeKind === 'legacy_insight') {
        signals.push({ code: 'ref_type_mismatch', detail: `${r.ref} → episode.kind=${r.episodeKind}` })
      }
      if (r.legacyMnemon && !r.importEvidence) {
        signals.push({ code: 'import_claim_without_audit', detail: r.ref })
      }
    }
    if (live.length > 0 && unknown.length > 0) {
      signals.push({ code: 'partial_resolution', detail: `${live.length} resolved / ${unknown.length} unknown` })
    }
    if (unknown.length > 0 && deleted.length > 0 && live.length === 0) {
      signals.push({ code: 'mixed_broken_refs', detail: `${unknown.length} unknown / ${deleted.length} deleted` })
    }

    const decisive = signals.some((s) => DECISIVE_SIGNALS.has(s.code))
    if (decisive) {
      status = 'forged_suspected'
    } else if (unknown.length > 0 && live.length === 0) {
      status = 'source_unknown'
    } else if (deleted.length > 0) {
      status = 'source_deleted'
    } else if (live.length === resolutions.length && live.length > 0) {
      const mnemon = live.filter((r) => r.legacyMnemon && r.importEvidence)
      const preEnvelope = live.filter((r) => r.preEnvelope)
      if (mnemon.length === live.length) {
        status = 'legacy_migration'
        subkind = 'mnemon_import'
        for (const id of uniqSorted(mnemon.map((r) => r.importEvidence))) migrationEvidence.push(`mnemon_import_audit:${id}`)
      } else if (preEnvelope.length === live.length) {
        status = 'legacy_migration'
        subkind = 'pre_envelope_capture'
        migrationEvidence.push(`pre_envelope_episodes:${preEnvelope.length}/${live.length}`)
      } else {
        status = 'verified'
      }
    } else if (live.length === 0 && unknown.length === 0 && deleted.length === 0) {
      status = 'source_unknown'
    } else {
      // 兜底：任何未归类情况都保守隔离。
      status = 'forged_suspected'
      signals.push({ code: 'unclassified_ref_state', detail: `live=${live.length} unknown=${unknown.length} deleted=${deleted.length}` })
    }
  }

  const policy = STATUS_POLICY[status]
  const provenanceLabel = status === 'legacy_migration' ? `legacy-migration:${subkind}` : null
  const severity = policy.severity
  const disposition = policy.disposition
  const sortedSignals = signals.slice().sort((a, b) => (a.code === b.code ? a.detail.localeCompare(b.detail) : a.code.localeCompare(b.code)))
  return {
    status,
    subkind,
    disposition,
    severity,
    provenanceLabel,
    migrationEvidence: uniqSorted(migrationEvidence),
    forgerySignals: sortedSignals,
    reason: statusReason(status, subkind, ctx, sortedSignals),
    usage: {
      allowed: disposition !== LEGACY_DISPOSITION.QUARANTINE,
      requiresLabel: disposition === LEGACY_DISPOSITION.ALLOW_LABELED,
      label: provenanceLabel,
      reason: disposition === LEGACY_DISPOSITION.QUARANTINE
        ? 'quarantined: 不得被召回/反思静默使用，需人工复核或显式解除'
        : disposition === LEGACY_DISPOSITION.ALLOW_LABELED
          ? 'allowed_with_label: 使用时必须展示 provenanceLabel'
          : 'allowed',
    },
  }
}

// ---------------------------------------------------------------------------
// 条目 / 报告
// ---------------------------------------------------------------------------

function normalizeDiaryRow(row) {
  return {
    diaryId: String(row.id),
    subjectId: String(row.subject_id ?? row.subjectId ?? 'default'),
    day: row.day ?? null,
    text: typeof row.text === 'string' ? row.text : '',
    rawRefs: row.source_refs_json !== undefined ? row.source_refs_json : row.sourceRefs,
    createdAt: toInt(row.created_at ?? row.createdAt, 0),
    updatedAt: toInt(row.updated_at ?? row.updatedAt, null),
  }
}

function buildEntry(row, ctx, options = {}) {
  const diary = normalizeDiaryRow(row)
  const parsed = parseSourceRefs(diary.rawRefs)
  const resolutions = parsed.refs.map((ref) => resolveSourceRef(ref, diary, ctx))
  const classification = classifyDiary(parsed, resolutions, diary, ctx)
  const entry = {
    diaryId: diary.diaryId,
    subjectId: diary.subjectId,
    day: diary.day,
    createdAt: diary.createdAt,
    updatedAt: diary.updatedAt,
    textSha256: sha256Hex(diary.text),
    textChars: diary.text.length,
    sourceRefs: parsed.refs,
    parse: {
      rawKind: parsed.rawKind,
      malformed: parsed.malformed,
      malformedReason: parsed.malformedReason,
      invalid: parsed.invalid,
      duplicates: parsed.duplicates,
    },
    refs: resolutions,
    ...classification,
  }
  if (options.excerptChars > 0) {
    entry.excerpt = diary.text.length > options.excerptChars
      ? `${diary.text.slice(0, options.excerptChars)}…`
      : diary.text
  }
  entry.entryHash = sha256Hex(canonicalJson(entryCore(entry)))
  return entry
}

function entryCore(entry) {
  return {
    diaryId: entry.diaryId,
    subjectId: entry.subjectId,
    day: entry.day,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    textSha256: entry.textSha256,
    textChars: entry.textChars,
    sourceRefs: entry.sourceRefs,
    parse: entry.parse,
    refs: entry.refs,
    status: entry.status,
    subkind: entry.subkind ?? null,
    disposition: entry.disposition,
    severity: entry.severity,
    provenanceLabel: entry.provenanceLabel ?? null,
    migrationEvidence: entry.migrationEvidence,
    forgerySignals: entry.forgerySignals,
    reason: entry.reason,
    usage: entry.usage,
  }
}

function emptyCounts(keys) {
  return Object.fromEntries(keys.map((key) => [key, 0]))
}

export function summarizeLegacyEntries(entries) {
  const byStatus = emptyCounts(STATUS_ORDER)
  const byDisposition = emptyCounts(DISPOSITION_ORDER)
  const bySeverity = emptyCounts(SEVERITY_ORDER)
  const anomalies = {
    emptyRefs: 0,
    entriesWithUnknownRefs: 0,
    entriesWithDeletedRefs: 0,
    unknownRefs: 0,
    deletedRefs: 0,
    invalidRefs: 0,
    entriesWithForgerySignals: 0,
    entriesQuarantined: 0,
    entriesAllowed: 0,
    entriesAllowedLabeled: 0,
  }
  for (const entry of entries) {
    if (byStatus[entry.status] !== undefined) byStatus[entry.status] += 1
    if (byDisposition[entry.disposition] !== undefined) byDisposition[entry.disposition] += 1
    if (bySeverity[entry.severity] !== undefined) bySeverity[entry.severity] += 1
    if (!entry.parse.malformed && entry.parse.invalid.length === 0 && entry.sourceRefs.length === 0) anomalies.emptyRefs += 1
    const unknown = entry.refs.filter((r) => r.resolution === 'unknown').length
    const deleted = entry.refs.filter((r) => r.resolution === 'deleted').length
    if (unknown > 0) anomalies.entriesWithUnknownRefs += 1
    if (deleted > 0) anomalies.entriesWithDeletedRefs += 1
    anomalies.unknownRefs += unknown
    anomalies.deletedRefs += deleted
    anomalies.invalidRefs += entry.parse.invalid.length
    if (entry.forgerySignals.length > 0) anomalies.entriesWithForgerySignals += 1
    if (entry.disposition === 'quarantine') anomalies.entriesQuarantined += 1
    if (entry.disposition === 'allow') anomalies.entriesAllowed += 1
    if (entry.disposition === 'allow_labeled') anomalies.entriesAllowedLabeled += 1
  }
  return {
    total: entries.length,
    allowed: byDisposition.allow,
    allowedLabeled: byDisposition.allow_labeled,
    quarantined: byDisposition.quarantine,
    byStatus,
    byDisposition,
    bySeverity,
    anomalies,
  }
}

/** 生成隔离标记（纯函数；不改动原文、不访问 DB）。非 quarantine 条目返回 null。 */
export function buildQuarantineMark(entry, options = {}) {
  if (!entry || entry.disposition !== 'quarantine') return null
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const mark = {
    schema: LEGACY_MARK_SCHEMA,
    markId: `legacy-quarantine:${entry.diaryId}`,
    markType: 'quarantine',
    diaryId: entry.diaryId,
    subjectId: entry.subjectId,
    day: entry.day ?? null,
    status: entry.status,
    severity: entry.severity,
    reason: entry.reason,
    signals: entry.forgerySignals.map((s) => s.code),
    sourceRefs: entry.sourceRefs,
    textSha256: entry.textSha256,
    entryHash: entry.entryHash,
    originalRetained: true,
    deleteOriginal: false,
    silentUse: false,
    usagePolicy: 'deny_until_review',
    actor: options.actor ?? 'legacy-audit',
    markedAt: now,
  }
  mark.markHash = sha256Hex(canonicalJson(mark))
  return mark
}

export function verifyQuarantineMark(mark) {
  if (!mark || typeof mark !== 'object') return { ok: false, detail: 'mark missing' }
  if (mark.schema !== LEGACY_MARK_SCHEMA) return { ok: false, detail: 'mark schema mismatch' }
  if (typeof mark.markHash !== 'string' || mark.markHash.length !== 64) return { ok: false, detail: 'markHash missing' }
  const expected = sha256Hex(canonicalJson({ ...mark, markHash: undefined }))
  if (expected !== mark.markHash) return { ok: false, detail: 'markHash mismatch' }
  if (mark.originalRetained !== true || mark.deleteOriginal !== false || mark.silentUse !== false) {
    return { ok: false, detail: 'mark must retain original and forbid silent use' }
  }
  return { ok: true }
}

function reportCore(report) {
  return {
    schema: report.schema,
    scope: report.scope,
    context: report.context,
    summary: report.summary,
    entries: report.entries.map(entryCore),
    quarantine: report.quarantine.map((m) => ({
      markId: m.markId,
      diaryId: m.diaryId,
      subjectId: m.subjectId,
      status: m.status,
      severity: m.severity,
      entryHash: m.entryHash,
      usagePolicy: m.usagePolicy,
    })),
  }
}

export function computeReportHash(report) {
  return sha256Hex(canonicalJson(reportCore(report)))
}

function buildReplayEvents(report) {
  const events = []
  const push = (type, data) => {
    const seq = events.length
    const prevHash = seq === 0 ? GENESIS_HASH : events[seq - 1].hash
    const body = { seq, type, data, prevHash }
    events.push({ ...body, hash: sha256Hex(canonicalJson(body)) })
  }
  push('legacy_audit.opened', {
    schema: report.schema,
    scope: report.scope,
    contextHash: sha256Hex(canonicalJson(report.context)),
    reportHash: report.replay?.reportHash ?? computeReportHash(report),
  })
  for (const entry of report.entries) {
    push('diary.classified', {
      diaryId: entry.diaryId,
      status: entry.status,
      disposition: entry.disposition,
      severity: entry.severity,
      refCount: entry.sourceRefs.length,
      entryHash: entry.entryHash,
    })
  }
  for (const mark of report.quarantine) {
    push('diary.quarantined', {
      markId: mark.markId,
      diaryId: mark.diaryId,
      entryHash: mark.entryHash,
      status: mark.status,
    })
  }
  push('legacy_audit.closed', {
    total: report.entries.length,
    quarantined: report.quarantine.length,
  })
  return events
}

/**
 * 只读扫描 diary_entries，返回审计报告。
 * 只执行 SELECT；不创建/不更新任何表、文件。
 *
 * @param {object} db  DatabaseSync 或 LifeStore.db（任何有 prepare() 的 SQLite 连接）
 * @param {object} [options]
 * @param {string|null} [options.subjectId]      只扫描指定 subject
 * @param {number} [options.now]                 标记/报告时间戳（默认 Date.now）
 * @param {number} [options.excerptChars]        0 = 报告不复制原文（默认）；>0 时附带截断摘要
 * @param {number|null} [options.legacyEraBefore] 覆盖「来源追踪启用时间」判定
 */
export function scanLegacyDiaries(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') throw new LegacyAuditError('LEGACY_AUDIT_DB_REQUIRED', 'db with prepare() required')
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const subjectId = options.subjectId ?? null
  const excerptChars = Number.isFinite(options.excerptChars) ? Math.max(0, Math.min(200, Math.floor(options.excerptChars))) : 0

  const tables = readTables(db)
  if (!tables.has('diary_entries')) throw new LegacyAuditError('LEGACY_AUDIT_NO_DIARY_TABLE', 'diary_entries table missing')
  const ctx = buildContext(db, tables, { legacyEraBefore: options.legacyEraBefore })

  const selectCols = 'SELECT id, subject_id, day, text, source_refs_json, created_at, updated_at FROM diary_entries'
  const rows = subjectId === null
    ? db.prepare(`${selectCols} ORDER BY created_at ASC, id ASC`).all()
    : db.prepare(`${selectCols} WHERE subject_id = ? ORDER BY created_at ASC, id ASC`).all(subjectId)

  const entries = rows.map((row) => buildEntry(row, ctx, { excerptChars }))
  const summary = summarizeLegacyEntries(entries)
  const quarantine = entries
    .filter((entry) => entry.disposition === LEGACY_DISPOSITION.QUARANTINE)
    .map((entry) => buildQuarantineMark(entry, { now }))
    .filter(Boolean)

  const context = {
    subjectId,
    diaryCount: entries.length,
    firstEnvelopeAt: ctx.firstEnvelopeAt,
    schemaV2At: ctx.schemaV2At,
    legacyEraCutoffAt: ctx.legacyEraCutoffAt,
    hasSourceEnvelopes: ctx.hasSourceEnvelopes,
    hasAuditLog: ctx.hasAuditLog,
    importAuditIds: [...ctx.importAuditIds].sort(),
    importAuditEvents: ctx.importAuditEvents.map((event) => ({
      auditId: event.auditId,
      event: event.event,
      createdAt: event.createdAt,
      subjectId: event.subjectId,
      ids: event.ids,
    })),
  }

  const report = {
    schema: LEGACY_AUDIT_SCHEMA,
    generatedAt: now,
    readOnly: true,
    scope: { subjectId, diaryCount: entries.length },
    context,
    summary,
    entries,
    quarantine,
    replay: { version: LEGACY_REPLAY_VERSION, hashAlgorithm: 'sha256', reportHash: null, events: [], headHash: null },
  }
  report.replay.reportHash = computeReportHash(report)
  report.replay.events = buildReplayEvents(report)
  report.replay.headHash = report.replay.events.length > 0
    ? report.replay.events[report.replay.events.length - 1].hash
    : GENESIS_HASH
  return report
}

// ---------------------------------------------------------------------------
// 报告自校验 / 回放
// ---------------------------------------------------------------------------

export function verifyLegacyAuditReport(report) {
  const checks = []
  const mismatches = []
  const check = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), ...(ok ? {} : { detail: detail ?? 'failed' }) })
    if (!ok) mismatches.push({ name, detail: detail ?? 'failed' })
    return Boolean(ok)
  }
  if (!report || typeof report !== 'object') {
    return { ok: false, checks: [{ name: 'report.object', ok: false, detail: 'report missing' }], mismatches: [{ name: 'report.object', detail: 'report missing' }] }
  }
  check('schema', report.schema === LEGACY_AUDIT_SCHEMA, `schema=${report.schema}`)
  const entries = Array.isArray(report.entries) ? report.entries : []
  const marks = Array.isArray(report.quarantine) ? report.quarantine : []

  let entriesOk = Array.isArray(report.entries)
  for (const entry of entries) {
    const expectedHash = sha256Hex(canonicalJson(entryCore(entry)))
    if (entry.entryHash !== expectedHash) { entriesOk = false; mismatches.push({ name: 'entry.hash', detail: entry.diaryId }) }
    const policy = STATUS_POLICY[entry.status]
    if (!policy || policy.disposition !== entry.disposition || policy.severity !== entry.severity) {
      entriesOk = false
      mismatches.push({ name: 'entry.status_policy', detail: `${entry.diaryId}: ${entry.status}/${entry.disposition}` })
    }
    const usage = entry.usage ?? {}
    if (usage.allowed !== (entry.disposition !== 'quarantine')
      || usage.requiresLabel !== (entry.disposition === 'allow_labeled')
      || usage.label !== (entry.provenanceLabel ?? null)) {
      entriesOk = false
      mismatches.push({ name: 'entry.usage', detail: entry.diaryId })
    }
  }
  check('entries.consistent', entriesOk, mismatches.filter((m) => m.name.startsWith('entry.')).map((m) => m.detail).join('; '))
  check('summary.matches_entries', canonicalJson(report.summary) === canonicalJson(summarizeLegacyEntries(entries)), 'summary recomputed differs')

  const quarantineIds = entries.filter((e) => e.disposition === 'quarantine').map((e) => e.diaryId).sort()
  const markIds = marks.map((m) => m.diaryId).sort()
  check('quarantine.marks_cover_entries', canonicalJson(quarantineIds) === canonicalJson(markIds),
    `entries=${quarantineIds.join(',')} marks=${markIds.join(',')}`)
  let marksOk = true
  for (const mark of marks) {
    const entry = entries.find((e) => e.diaryId === mark.diaryId)
    const verified = verifyQuarantineMark(mark)
    if (!verified.ok) { marksOk = false; mismatches.push({ name: 'mark.hash', detail: `${mark.diaryId}: ${verified.detail}` }) }
    if (!entry || entry.entryHash !== mark.entryHash || entry.disposition !== 'quarantine') {
      marksOk = false
      mismatches.push({ name: 'mark.entry', detail: mark.diaryId })
    }
  }
  check('quarantine.marks_valid', marksOk, mismatches.filter((m) => m.name.startsWith('mark.')).map((m) => m.detail).join('; '))

  const expectedReportHash = computeReportHash(report)
  check('replay.reportHash', report.replay?.reportHash === expectedReportHash,
    `expected=${expectedReportHash} actual=${report.replay?.reportHash}`)
  let replayOk = report.replay?.version === LEGACY_REPLAY_VERSION
  if (replayOk) {
    const events = Array.isArray(report.replay.events) ? report.replay.events : []
    const expectedEvents = buildReplayEvents(report)
    replayOk = events.length === expectedEvents.length
    if (replayOk) {
      for (let i = 0; i < expectedEvents.length; i += 1) {
        if (canonicalJson(events[i]) !== canonicalJson(expectedEvents[i])) { replayOk = false; break }
      }
    }
    const head = events.length > 0 ? events[events.length - 1].hash : GENESIS_HASH
    if (report.replay.headHash !== head) replayOk = false
  }
  check('replay.chain', replayOk, 'replay events/headHash differ from report content')

  return { ok: mismatches.length === 0, checks, mismatches }
}

/**
 * 对同一 DB 重新只读扫描并与给定报告逐条比对（可回放性验证）。
 * 默认沿用 report.generatedAt 作为 now，保证 quarantine 标记时间一致。
 */
export function replayLegacyAudit(db, report, options = {}) {
  if (!report || typeof report !== 'object') throw new LegacyAuditError('LEGACY_AUDIT_REPORT_REQUIRED', 'report required')
  const now = Number.isFinite(options.now) ? options.now : report.generatedAt
  const fresh = scanLegacyDiaries(db, {
    subjectId: report.scope?.subjectId ?? null,
    now,
    excerptChars: 0,
    legacyEraBefore: options.legacyEraBefore,
  })
  const freshVerify = verifyLegacyAuditReport(fresh)
  const differences = []
  if (fresh.replay.reportHash !== report.replay?.reportHash) {
    differences.push({ type: 'report_hash', expected: report.replay?.reportHash ?? null, actual: fresh.replay.reportHash })
  }
  const oldById = new Map((report.entries ?? []).map((e) => [e.diaryId, e]))
  const newById = new Map(fresh.entries.map((e) => [e.diaryId, e]))
  for (const id of uniqSorted([...oldById.keys(), ...newById.keys()])) {
    const before = oldById.get(id)
    const after = newById.get(id)
    if (!before) { differences.push({ type: 'entry_added', diaryId: id, status: after.status }); continue }
    if (!after) { differences.push({ type: 'entry_removed', diaryId: id, status: before.status }); continue }
    if (before.entryHash !== after.entryHash) {
      differences.push({ type: 'entry_changed', diaryId: id, before: before.status, after: after.status })
    }
  }
  const freshMarks = new Map(fresh.quarantine.map((m) => [m.markId, m]))
  for (const mark of report.quarantine ?? []) {
    const after = freshMarks.get(mark.markId)
    if (!after || after.markHash !== mark.markHash) differences.push({ type: 'mark_changed', markId: mark.markId })
  }
  for (const mark of fresh.quarantine) {
    if (!(report.quarantine ?? []).some((m) => m.markId === mark.markId)) differences.push({ type: 'mark_added', markId: mark.markId })
  }
  return {
    ok: freshVerify.ok && differences.length === 0,
    reportHashMatches: fresh.replay.reportHash === report.replay?.reportHash,
    expectedReportHash: report.replay?.reportHash ?? null,
    actualReportHash: fresh.replay.reportHash,
    differences,
    verify: freshVerify,
    fresh,
  }
}

// ---------------------------------------------------------------------------
// 使用闸门（不静默使用）
// ---------------------------------------------------------------------------

/** 纯函数：给定审计条目，决定它是否可被召回/反思使用，以及必须展示的标签。 */
export function diaryUsageDecision(entry) {
  if (!entry || typeof entry !== 'object') throw new LegacyAuditError('LEGACY_AUDIT_ENTRY_REQUIRED', 'entry required')
  if (entry.disposition === LEGACY_DISPOSITION.QUARANTINE) {
    return {
      allowed: false,
      requiresLabel: false,
      label: null,
      status: entry.status,
      disposition: entry.disposition,
      reason: entry.reason ?? 'quarantined',
    }
  }
  if (entry.disposition === LEGACY_DISPOSITION.ALLOW_LABELED) {
    return {
      allowed: true,
      requiresLabel: true,
      label: entry.provenanceLabel ?? 'legacy-migration',
      status: entry.status,
      disposition: entry.disposition,
      reason: entry.reason ?? 'allowed_with_label',
    }
  }
  return { allowed: true, requiresLabel: false, label: null, status: entry.status, disposition: entry.disposition, reason: entry.reason ?? 'allowed' }
}

/** 使用闸门：被隔离的日记调用方必须捕获此错误；绝不静默使用。 */
export function assertDiaryUsable(entry) {
  const decision = diaryUsageDecision(entry)
  if (!decision.allowed) {
    throw new LegacyAuditError('LEGACY_DIARY_QUARANTINED', `diary ${entry.diaryId} is quarantined (${entry.status}); review before use`)
  }
  return decision
}

/** 从报告中分区出可用 / 需带标签 / 被隔离的日记 id。 */
export function selectUsableDiaries(report) {
  const usable = []
  const labeled = []
  const blocked = []
  for (const entry of report?.entries ?? []) {
    const decision = diaryUsageDecision(entry)
    const item = { diaryId: entry.diaryId, day: entry.day, status: entry.status, label: decision.label }
    if (!decision.allowed) blocked.push({ ...item, reason: entry.reason })
    else if (decision.requiresLabel) labeled.push(item)
    else usable.push(item)
  }
  return { usable, labeled, blocked }
}

// ---------------------------------------------------------------------------
// 隔离标记落账（不删除原文）
// ---------------------------------------------------------------------------

/**
 * 将隔离标记写入调用方提供的审计通道：
 * - `store.recordAudit(subjectId, event, payload)`（LifeStore 现有方法）；或
 * - `write(mark)` 自定义追加函数。
 * 绝不 UPDATE/DELETE diary_entries；无 writer 时返回 pending（不假装已持久化）。
 */
export function applyQuarantineMarks(marks, options = {}) {
  const list = Array.isArray(marks) ? marks.filter(Boolean) : []
  const store = options.store ?? null
  const write = typeof options.write === 'function' ? options.write : null
  const receipts = []
  const pending = []
  for (const mark of list) {
    const verified = verifyQuarantineMark(mark)
    if (!verified.ok) throw new LegacyAuditError('LEGACY_AUDIT_MARK_INVALID', `invalid quarantine mark: ${verified.detail}`)
    if (store && typeof store.recordAudit === 'function') {
      const subjectId = mark.subjectId ?? options.subjectId ?? 'default'
      const receiptId = store.recordAudit(subjectId, QUARANTINE_EVENT, {
        markId: mark.markId,
        markType: mark.markType,
        diaryId: mark.diaryId,
        status: mark.status,
        severity: mark.severity,
        reason: mark.reason,
        signals: mark.signals,
        sourceRefs: mark.sourceRefs,
        textSha256: mark.textSha256,
        entryHash: mark.entryHash,
        markHash: mark.markHash,
        originalRetained: true,
        deleteOriginal: false,
        silentUse: false,
        usagePolicy: mark.usagePolicy,
        actor: options.actor ?? mark.actor ?? 'legacy-audit',
        markedAt: mark.markedAt,
        idempotencyKey: mark.markId,
      })
      receipts.push({ markId: mark.markId, receiptId: receiptId ?? null, channel: 'store.recordAudit' })
    } else if (write) {
      const receipt = write(mark)
      receipts.push({ markId: mark.markId, receiptId: receipt ?? null, channel: 'write' })
    } else {
      pending.push(mark.markId)
    }
  }
  return {
    marks: list.length,
    applied: receipts.map((r) => r.markId),
    receipts,
    pending,
    persisted: pending.length === 0 && receipts.length === list.length,
    silent: false,
  }
}

// ---------------------------------------------------------------------------
// 文本报告
// ---------------------------------------------------------------------------

export function renderLegacyAuditReport(report, options = {}) {
  const useExcerpt = options.excerpts === true
  const lines = []
  lines.push(`无来源历史日记审计（${report.schema}）`)
  lines.push(`只读扫描：${report.readOnly ? '是' : '未知'}；生成时间：${new Date(report.generatedAt).toISOString()}；主体：${report.scope?.subjectId ?? '全部'}`)
  lines.push(`共 ${report.summary.total} 条：可用 ${report.summary.allowed}，可用但须带标签 ${report.summary.allowedLabeled}，隔离 ${report.summary.quarantined}`)
  lines.push(`来源追踪上下文：firstEnvelopeAt=${report.context.firstEnvelopeAt ?? '无'} schemaV2At=${report.context.schemaV2At ?? '无'} legacyEraCutoffAt=${report.context.legacyEraCutoffAt ?? '无'} importAuditIds=${report.context.importAuditIds.length}`)
  lines.push(`状态分布：${STATUS_ORDER.map((s) => `${s}=${report.summary.byStatus[s]}`).join(' ')}`)
  lines.push(`回放摘要：reportHash=${report.replay.reportHash} headHash=${report.replay.headHash} events=${report.replay.events.length}`)
  lines.push('')
  for (const entry of report.entries) {
    lines.push(`- [${entry.disposition}/${entry.status}${entry.provenanceLabel ? ` ${entry.provenanceLabel}` : ''}] ${entry.diaryId} (${entry.day}) refs=${entry.sourceRefs.length} severity=${entry.severity}`)
    lines.push(`  reason: ${entry.reason}`)
    if (entry.migrationEvidence.length > 0) lines.push(`  migration: ${entry.migrationEvidence.join('; ')}`)
    if (entry.forgerySignals.length > 0) lines.push(`  signals: ${entry.forgerySignals.map((s) => `${s.code}(${s.detail})`).join('; ')}`)
    if (entry.parse.invalid.length > 0) lines.push(`  invalidRefs: ${entry.parse.invalid.length}`)
    if (entry.sourceRefs.length > 0 && entry.refs.some((r) => r.resolution !== 'resolved')) {
      const broken = entry.refs.filter((r) => r.resolution !== 'resolved')
      lines.push(`  brokenRefs: ${broken.slice(0, 5).map((r) => `${r.ref}→${r.resolution}`).join(', ')}${broken.length > 5 ? ` …(+${broken.length - 5})` : ''}`)
    }
    if (useExcerpt && entry.excerpt) lines.push(`  excerpt: ${entry.excerpt.replace(/\n/g, ' ')}`)
  }
  if (report.quarantine.length > 0) {
    lines.push('')
    lines.push(`隔离标记（未写入 DB，待调用方落账；原文保留）：${report.quarantine.map((m) => m.markId).join(', ')}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI（只读）
// ---------------------------------------------------------------------------

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const args = process.argv.slice(2)
  const dbPath = args.find((arg) => !arg.startsWith('--'))
  if (!dbPath) {
    console.error('usage: node life-core/legacy-audit.mjs <life.db> [--text] [--excerpt]')
    process.exitCode = 1
  } else {
    try {
      const report = scanLifeDbReadOnly(dbPath, { excerptChars: args.includes('--excerpt') ? 80 : 0 })
      const verify = verifyLegacyAuditReport(report)
      if (args.includes('--text')) {
        console.log(renderLegacyAuditReport(report, { excerpts: args.includes('--excerpt') }))
      } else {
        console.log(JSON.stringify({ report, verify }, null, 2))
      }
      if (!verify.ok) process.exitCode = 2
    } catch (error) {
      console.error(`${error.code ?? 'LEGACY_AUDIT_ERROR'}: ${error.message}`)
      process.exitCode = 1
    }
  }
}
