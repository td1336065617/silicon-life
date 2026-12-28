/**
 * reconcile-report.mjs — v2.11.0「记忆对账周报」。
 *
 * 每周至多一份「记忆对账报告」：调 reconcileMemories()（只读对账），把 totals +
 * 重点名单（纠正后仍被引用的纠正条目、被引用 top N）写进 audit_log
 * （event: memory_reconcile_report）。7 天内不重复（读最新一条 audit 行判断）。
 * 任何失败都不抛出：返回 { ran:false, reason }，由调用方决定是否记日志。
 */
import { createHash, randomUUID } from 'node:crypto'
import { reconcileMemories, MEMORY_RECONCILE_LIMITS } from './memory-reconcile.mjs'

export const RECONCILE_REPORT_EVENT = 'memory_reconcile_report'
export const RECONCILE_REPORT_INTERVAL_MS = 7 * 24 * 3600 * 1000
export const RECONCILE_REPORT_MAX_ITEMS = 10

/** v2.21.0 A-9: audit payload keeps a sha256 prefix + byte length, never the memory text. */
function digestOf(text) {
  const value = String(text ?? '')
  return { hash: createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12), len: value.length }
}

function parsePayload(text) {
  try {
    const value = JSON.parse(String(text ?? '{}'))
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

/** 最新一份报告：{ id, createdAt, payload } 或 null。 */
export function findLatestReconcileReport(db, subjectId = 'default') {
  try {
    const row = db.prepare(`SELECT id, payload_json, created_at FROM audit_log
      WHERE subject_id = ? AND event = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(subjectId, RECONCILE_REPORT_EVENT)
    if (!row) return null
    return { id: row.id, createdAt: Number(row.created_at) || 0, payload: parsePayload(row.payload_json) }
  } catch { return null }
}

/** 从一次 reconcileMemories() 的返回值压成周报 payload（截断名单，控制大小）。 */
export function buildReconcileReportPayload(report, { maxItems = RECONCILE_REPORT_MAX_ITEMS } = {}) {
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : RECONCILE_REPORT_MAX_ITEMS
  const corrected = Array.isArray(report?.corrected) ? report.corrected : []
  const referenced = Array.isArray(report?.referenced) ? report.referenced : []
  return {
    generatedAt: Number(report?.generatedAt) || Date.now(),
    windowDays: Number(report?.windowDays) || MEMORY_RECONCILE_LIMITS.defaultDays,
    totals: report?.totals ?? { referenced: 0, corrected: 0, correctedStillRecalled: 0, referencedAndCorrected: 0 },
    correctedStillRecalled: corrected.filter((item) => Number(item.referencedAfter) > 0).slice(0, limit).map((item) => {
      const oldD = digestOf(item.oldContent)
      const newD = digestOf(item.newContent)
      return {
        episodeId: item.episodeId, oldHash: oldD.hash, oldLen: oldD.len, newHash: newD.hash, newLen: newD.len,
        reason: item.reason ?? null, correctedBy: item.correctedBy ?? null, at: Number(item.at) || 0,
        referencedAfter: Number(item.referencedAfter) || 0,
      }
    }),
    correctedCount: corrected.length,
    referencedTop: referenced.slice(0, limit).map((item) => {
      const d = digestOf(item.content)
      return { id: item.id, contentHash: d.hash, contentLen: d.len, recallCount: Number(item.recallCount) || 0, corrected: Boolean(item.corrected) }
    }),
  }
}

/**
 * 到期就生成一份周报（幂等：按最新 audit 行判断 7 天窗口）。
 * 返回 { ran:true, reportId, payload } / { ran:false, reason:'not_due'|'error', ... }。
 */
export function runReconcileReportIfDue({
  db, subjectId = 'default', now = Date.now(), intervalMs = RECONCILE_REPORT_INTERVAL_MS,
} = {}) {
  try {
    const latest = findLatestReconcileReport(db, subjectId)
    if (latest && (Number(now) - latest.createdAt) < intervalMs) {
      return { ran: false, reason: 'not_due', lastAt: latest.createdAt }
    }
    const report = reconcileMemories(db, { subjectId, now, days: MEMORY_RECONCILE_LIMITS.defaultDays })
    if (!report || report.ok !== true) return { ran: false, reason: 'error' }
    const payload = buildReconcileReportPayload(report)
    const reportId = `audit:${randomUUID()}`
    db.prepare(`INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(reportId, subjectId, RECONCILE_REPORT_EVENT, JSON.stringify(payload), Number(now))
    return { ran: true, reportId, payload }
  } catch (error) {
    return { ran: false, reason: 'error', message: String(error?.message ?? error).slice(0, 300) }
  }
}

/** 给 3210 /api/memory-reconcile 的 latestReport 字段（扁平）。 */
export function latestReconcileReportView(db, subjectId = 'default') {
  const latest = findLatestReconcileReport(db, subjectId)
  if (!latest) return null
  const payload = latest.payload ?? {}
  return {
    id: latest.id,
    at: latest.createdAt,
    windowDays: payload.windowDays ?? MEMORY_RECONCILE_LIMITS.defaultDays,
    totals: payload.totals ?? null,
    correctedStillRecalled: Array.isArray(payload.correctedStillRecalled) ? payload.correctedStillRecalled : [],
    referencedTop: Array.isArray(payload.referencedTop) ? payload.referencedTop : [],
  }
}
