#!/usr/bin/env node
/**
 * v0.9.x 校准只读快照（C1–C17）。
 *
 * 给《硅基生命-v0.9.x-校准清单.md》§2 的 01-02 / 01-09 / 01-23 复查用：
 * 一条命令把清单每一项需要的库内计数拉出来，按 C1–C17 分组。
 *
 * 用法：
 *   node life-core/scripts/calibration-snapshot.mjs <life.db> [--json]
 *         [--now <ISO 时间 | epoch 毫秒>]
 *
 *   --json   输出确定性 JSON（键排序、2 空格缩进）；默认输出人类可读文本。
 *   --now    计算「当日」用的时刻（默认 Date.now()）。仅影响「当日」字段与 day 标签，
 *            不会写进输出；同一天内重复运行结果逐字节一致（无随机、无运行时间戳）。
 *
 * 只读保证：`new DatabaseSync(path, { readOnly: true })`，不建表、不写库、
 * 不创建 `-wal` / `-shm`。不要传真实库原件——先复制到 /tmp 再跑
 * （可用 experiment-te-a.mjs 的 `copyLiveSnapshot`；有 -wal 时先把副本
 * checkpoint 成单文件，再交给本脚本）。
 *
 * 容错：表不存在 / 列不存在 / trace_json 不是 JSON → 对应字段记 null（不崩）。
 * 不外泄原文：habit_patterns 只输出 cue/action 两个词元；affect 只输出数值与
 * 时间；self_state 只输出长度，不输出 text；embeddings 只输出计数与状态。
 *
 * 分组（对照清单 §2）：
 *   C01_C02  recall_traces 总数 / 非空 usage_signal 条数 / 按天计数
 *   C03_C04_C05  affect_markers 按 kind / 未过期 / 最近 3 条（数值字段）
 *   C06      self_state_versions 按 layer 最新 version、text 长度、created_at
 *   C07_C08  relations、relation_evidence、relationships、relationship_evidence 计数；
 *            process_runs 按 process×status 计数
 *   C09_C10  habit_patterns 行数 + 每行 cue/action/strength/use_count/success/failure/corrected
 *   C11      process_runs 按 process、当日 run 数、最近 5 条 duration、p95
 *   C12      wake_events 当日条数、按 source 计数
 *   C13_C14  sleep_runs 行数、最新一行 status/window/attempts/budget/created_at
 *   C15      self_state_versions slow 行数、最新 created_at
 *   C16      episode_corrections 计数、trace_json 里 correction 相关计数、mid 版本数
 *   C17      embeddings 计数、embedding_meta 状态
 *   other    episodes/diary_entries/reflections/memory_entries/context_tags/audit_log 计数、
 *            最新 recall_traces 的 turn_id/时间/traceVersion
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CALIBRATION_SNAPSHOT_FORMAT = 'calibration-snapshot-v1'
/** 清单 §2 的「当日」按 Asia/Shanghai 切日（中国无夏令时，固定 +8h）。 */
export const CALIBRATION_SNAPSHOT_TZ = 'Asia/Shanghai'
const TZ_OFFSET_MS = 8 * 3600 * 1000
const DAY_MS = 24 * 3600 * 1000

// ---------- 时间 ----------

function resolveNow(now) {
  if (now === undefined || now === null) return Date.now()
  if (typeof now === 'number') {
    if (!Number.isFinite(now)) throw new Error('CALIBRATION_SNAPSHOT_INVALID_NOW')
    return now
  }
  if (typeof now === 'string') {
    const trimmed = now.trim()
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
    const parsed = Date.parse(trimmed)
    if (Number.isNaN(parsed)) throw new Error(`CALIBRATION_SNAPSHOT_INVALID_NOW: ${now}`)
    return parsed
  }
  throw new Error('CALIBRATION_SNAPSHOT_INVALID_NOW')
}

export function dayKey(ms) {
  return new Date(Number(ms) + TZ_OFFSET_MS).toISOString().slice(0, 10)
}

export function dayBounds(nowMs) {
  const local = nowMs + TZ_OFFSET_MS
  const startLocal = Math.floor(local / DAY_MS) * DAY_MS
  return {
    day: new Date(startLocal).toISOString().slice(0, 10),
    start: startLocal - TZ_OFFSET_MS,
    end: startLocal - TZ_OFFSET_MS + DAY_MS,
  }
}

// ---------- 确定性 ----------

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key])
    return out
  }
  return value
}

export function stableStringify(value) {
  return JSON.stringify(sortDeep(value), null, 2)
}

// ---------- SQLite 只读小工具 ----------

function tableExists(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
  } catch {
    return false
  }
}

function columnSet(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name))
  } catch {
    return new Set()
  }
}

function countRows(db, table) {
  if (!tableExists(db, table)) return null
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c)
  } catch {
    return null
  }
}

function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params)
  } catch {
    return null
  }
}

function safeOne(db, sql, params = []) {
  try {
    return db.prepare(sql).get(...params) ?? null
  } catch {
    return null
  }
}

function safeCount(db, sql, params = []) {
  const row = safeOne(db, sql, params)
  return row ? Number(row.c) : null
}

function groupCount(db, table, column, where = '', params = []) {
  const cols = columnSet(db, table)
  if (!cols.has(column)) return null
  const rows = safeAll(
    db,
    `SELECT "${column}" AS k, COUNT(*) AS c FROM "${table}" ${where} GROUP BY "${column}" ORDER BY "${column}" ASC`,
    params,
  )
  if (rows === null) return null
  const out = {}
  for (const row of rows) out[row.k === null || row.k === undefined ? 'null' : String(row.k)] = Number(row.c)
  return out
}

function isNonEmptySignal(signal) {
  if (signal === null || signal === undefined || signal === false || signal === '') return false
  if (Array.isArray(signal)) return signal.length > 0
  if (typeof signal === 'object') return Object.keys(signal).length > 0
  return true
}

function parseJsonLoose(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function pick(row, key) {
  if (!row || row[key] === undefined) return null
  return row[key]
}

/** nearest-rank p95；空样本 → null。 */
export function nearestRankPercentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[index]
}

// ---------- 各分组 ----------

function scanRecallTraces(db) {
  const out = {
    exists: false,
    total: null,
    usageSignalNonnull: null,
    byDay: null,
    usageSignalByDay: null,
    traceVersions: null,
    correctionTraceCount: null,
    latest: null,
  }
  if (!tableExists(db, 'recall_traces')) return out
  out.exists = true
  out.total = countRows(db, 'recall_traces')
  const cols = columnSet(db, 'recall_traces')
  if (!cols.has('created_at')) return out

  const hasTrace = cols.has('trace_json')
  const rows = safeAll(db, `SELECT created_at${hasTrace ? ', trace_json' : ''} FROM recall_traces`)
  if (rows === null) return out

  const byDay = {}
  let usageNonnull = null
  const usageByDay = {}
  const traceVersions = {}
  let correctionTraceCount = null

  if (hasTrace) {
    usageNonnull = 0
    correctionTraceCount = 0
    for (const row of rows) {
      const day = dayKey(row.created_at)
      const trace = parseJsonLoose(row.trace_json)
      if (trace && typeof trace === 'object' && !Array.isArray(trace)) {
        const version = trace.traceVersion === undefined || trace.traceVersion === null ? 'null' : String(trace.traceVersion)
        traceVersions[version] = (traceVersions[version] || 0) + 1
        if (isNonEmptySignal(trace.usage_signal)) {
          usageNonnull += 1
          usageByDay[day] = (usageByDay[day] || 0) + 1
        }
        if (typeof row.trace_json === 'string' && /correction|corrected/i.test(row.trace_json)) correctionTraceCount += 1
      } else {
        traceVersions.null = (traceVersions.null || 0) + 1
      }
      byDay[day] = (byDay[day] || 0) + 1
    }
  } else {
    for (const row of rows) {
      const day = dayKey(row.created_at)
      byDay[day] = (byDay[day] || 0) + 1
    }
  }

  out.usageSignalNonnull = usageNonnull
  out.byDay = byDay
  out.usageSignalByDay = hasTrace ? usageByDay : null
  out.traceVersions = hasTrace ? traceVersions : null
  out.correctionTraceCount = correctionTraceCount

  const order = ['created_at', 'id'].filter((col) => cols.has(col)).map((col) => `"${col}" DESC`).join(', ')
  const latestRow = order ? safeOne(db, `SELECT * FROM recall_traces ORDER BY ${order} LIMIT 1`) : null
  if (latestRow) {
    const trace = parseJsonLoose(pick(latestRow, 'trace_json'))
    out.latest = {
      turn_id: pick(latestRow, 'turn_id'),
      created_at: pick(latestRow, 'created_at'),
      trace_version: trace && trace.traceVersion !== undefined ? trace.traceVersion : null,
      latency_ms: pick(latestRow, 'latency_ms'),
      reason: pick(latestRow, 'reason'),
    }
  }
  return out
}

function affectSection(db, nowMs) {
  const out = {
    affect_markers_total: null,
    by_kind: null,
    by_state: null,
    not_expired: null,
    expired: null,
    recent: null,
  }
  if (!tableExists(db, 'affect_markers')) return out
  const cols = columnSet(db, 'affect_markers')
  out.affect_markers_total = countRows(db, 'affect_markers')
  out.by_kind = groupCount(db, 'affect_markers', 'kind')
  out.by_state = groupCount(db, 'affect_markers', 'state')
  if (cols.has('expires_at')) {
    const row = safeOne(
      db,
      'SELECT SUM(CASE WHEN expires_at > ? THEN 1 ELSE 0 END) AS not_expired, SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END) AS expired FROM affect_markers',
      [nowMs, nowMs],
    )
    if (row) {
      out.not_expired = Number(row.not_expired || 0)
      out.expired = Number(row.expired || 0)
    }
  }
  const wanted = ['kind', 'intensity', 'half_life_hours', 'expires_at', 'created_at']
  if (wanted.every((col) => cols.has(col))) {
    const order = cols.has('id') ? 'created_at DESC, id DESC' : 'created_at DESC'
    const rows = safeAll(
      db,
      `SELECT kind, intensity, half_life_hours, expires_at, created_at FROM affect_markers ORDER BY ${order} LIMIT 3`,
    )
    out.recent = rows
      ? rows.map((row) => ({
        kind: row.kind,
        intensity: row.intensity,
        half_life_hours: row.half_life_hours,
        expires_at: row.expires_at,
        created_at: row.created_at,
      }))
      : null
  }
  return out
}

function selfStateByLayerSection(db) {
  const out = { self_state_versions_total: null, by_layer: null }
  if (!tableExists(db, 'self_state_versions')) return out
  const cols = columnSet(db, 'self_state_versions')
  out.self_state_versions_total = countRows(db, 'self_state_versions')
  if (!['layer', 'version', 'created_at', 'text'].every((col) => cols.has(col))) return out
  const layers = safeAll(db, 'SELECT DISTINCT layer FROM self_state_versions ORDER BY layer ASC')
  if (layers === null) return out
  const byLayer = {}
  for (const layerRow of layers) {
    const sourceExpr = cols.has('source') ? 'source' : 'NULL AS source'
    const row = safeOne(
      db,
      `SELECT version, length(text) AS text_length, created_at, ${sourceExpr} FROM self_state_versions WHERE layer = ? ORDER BY version DESC, created_at DESC LIMIT 1`,
      [layerRow.layer],
    )
    if (row) {
      byLayer[layerRow.layer] = {
        version: row.version,
        text_length: Number(row.text_length),
        created_at: row.created_at,
        source: row.source ?? null,
      }
    }
  }
  out.by_layer = byLayer
  return out
}

function relationsSection(db) {
  const out = {
    relations: countRows(db, 'relations'),
    relation_evidence: countRows(db, 'relation_evidence'),
    relationships: countRows(db, 'relationships'),
    relationship_evidence: countRows(db, 'relationship_evidence'),
    process_runs_by_process_status: null,
    process_runs_by_process: null,
  }
  if (tableExists(db, 'process_runs')) {
    const cols = columnSet(db, 'process_runs')
    if (cols.has('process') && cols.has('status')) {
      const rows = safeAll(
        db,
        'SELECT process, status, COUNT(*) AS c FROM process_runs GROUP BY process, status ORDER BY process ASC, status ASC',
      )
      if (rows) {
        const byProcessStatus = {}
        for (const row of rows) {
          if (!byProcessStatus[row.process]) byProcessStatus[row.process] = {}
          byProcessStatus[row.process][row.status] = Number(row.c)
        }
        out.process_runs_by_process_status = byProcessStatus
      }
    }
    if (cols.has('process')) {
      out.process_runs_by_process = groupCount(db, 'process_runs', 'process')
    }
  }
  return out
}

function habitSection(db) {
  const out = { habit_patterns_count: null, rows: null }
  if (!tableExists(db, 'habit_patterns')) return out
  const cols = columnSet(db, 'habit_patterns')
  out.habit_patterns_count = countRows(db, 'habit_patterns')
  if (!['cue', 'action', 'strength', 'use_count'].every((col) => cols.has(col))) return out
  const expr = (col, alias = col) => (cols.has(col) ? `"${col}" AS "${alias}"` : `NULL AS "${alias}"`)
  const rows = safeAll(
    db,
    `SELECT ${[
      expr('cue'),
      expr('action'),
      expr('strength'),
      expr('use_count'),
      expr('success_count'),
      expr('failure_count'),
      expr('corrected_count'),
    ].join(', ')} FROM habit_patterns ORDER BY "cue" ASC, "action" ASC`,
  )
  out.rows = rows
    ? rows.map((row) => ({
      // 只输出这两个原文词元；其余均为数值/计数（不外泄 result/evidence 原文）。
      cue: row.cue,
      action: row.action,
      strength: row.strength,
      use_count: row.use_count,
      success_count: row.success_count,
      failure_count: row.failure_count,
      corrected_count: row.corrected_count,
    }))
    : null
  return out
}

function processSection(db, bounds) {
  const out = {
    process_runs_by_process: null,
    today_run_count: null,
    recent_durations: null,
    p95_duration_ms: null,
    duration_sample_count: null,
    zero_duration_count: null,
    process_queue_by_status: null,
  }
  if (tableExists(db, 'process_runs')) {
    const cols = columnSet(db, 'process_runs')
    out.process_runs_by_process = groupCount(db, 'process_runs', 'process')
    if (cols.has('started_at')) {
      out.today_run_count = safeCount(
        db,
        'SELECT COUNT(*) AS c FROM process_runs WHERE started_at >= ? AND started_at < ?',
        [bounds.start, bounds.end],
      )
      const order = ['started_at', 'id'].filter((col) => cols.has(col)).map((col) => `"${col}" DESC`).join(', ')
      const rows = safeAll(
        db,
        `SELECT process, started_at, finished_at FROM process_runs ORDER BY ${order} LIMIT 5`,
      )
      out.recent_durations = rows
        ? rows.map((row) => ({
          process: row.process ?? null,
          started_at: row.started_at ?? null,
          finished_at: row.finished_at ?? null,
          duration_ms: row.finished_at === null || row.finished_at === undefined ? null : row.finished_at - row.started_at,
        }))
        : null
    }
    if (cols.has('started_at') && cols.has('finished_at')) {
      const rows = safeAll(
        db,
        'SELECT finished_at - started_at AS d FROM process_runs WHERE finished_at IS NOT NULL AND finished_at >= started_at',
      )
      if (rows) {
        const durations = rows.map((row) => Number(row.d))
        out.duration_sample_count = durations.length
        out.p95_duration_ms = nearestRankPercentile(durations, 0.95)
        out.zero_duration_count = safeCount(
          db,
          'SELECT COUNT(*) AS c FROM process_runs WHERE finished_at IS NOT NULL AND finished_at = started_at',
        )
      }
    }
  }
  if (tableExists(db, 'process_queue')) {
    out.process_queue_by_status = groupCount(db, 'process_queue', 'status')
  }
  return out
}

function wakeSection(db, bounds) {
  const out = { wake_events_total: null, today_count: null, by_source: null }
  if (!tableExists(db, 'wake_events')) return out
  const cols = columnSet(db, 'wake_events')
  out.wake_events_total = countRows(db, 'wake_events')
  out.by_source = groupCount(db, 'wake_events', 'source')
  if (cols.has('created_at')) {
    out.today_count = safeCount(
      db,
      'SELECT COUNT(*) AS c FROM wake_events WHERE created_at >= ? AND created_at < ?',
      [bounds.start, bounds.end],
    )
  }
  return out
}

function sleepSection(db) {
  const out = { sleep_runs_count: null, latest: null }
  if (!tableExists(db, 'sleep_runs')) return out
  const cols = columnSet(db, 'sleep_runs')
  out.sleep_runs_count = countRows(db, 'sleep_runs')
  const orderCols = ['started_at', 'run_id'].filter((col) => cols.has(col))
  if (orderCols.length === 0) return out
  const row = safeOne(
    db,
    `SELECT * FROM sleep_runs ORDER BY ${orderCols.map((col) => `"${col}" DESC`).join(', ')} LIMIT 1`,
  )
  if (!row) return out
  const modelAttempts = cols.has('model_attempts_json') ? parseJsonLoose(row.model_attempts_json) : undefined
  const budget = cols.has('budget_json') ? parseJsonLoose(row.budget_json) : undefined
  out.latest = {
    status: pick(row, 'status'),
    run_key: pick(row, 'run_key'),
    window_start: pick(row, 'window_start'),
    window_end: pick(row, 'window_end'),
    attempts: modelAttempts === undefined ? null : modelAttempts,
    budget: budget === undefined ? null : budget,
    created_at: pick(row, 'started_at'),
    finished_at: pick(row, 'finished_at'),
    error: pick(row, 'error'),
  }
  return out
}

function slowSection(db) {
  const out = { slow_count: null, latest_created_at: null, latest_version: null, latest_text_length: null }
  if (!tableExists(db, 'self_state_versions')) return out
  const cols = columnSet(db, 'self_state_versions')
  if (!cols.has('layer')) return out
  out.slow_count = safeCount(db, "SELECT COUNT(*) AS c FROM self_state_versions WHERE layer = 'slow'")
  if (!cols.has('created_at') || !cols.has('version')) return out
  const lengthExpr = cols.has('text') ? 'length(text) AS text_length' : 'NULL AS text_length'
  const row = safeOne(
    db,
    `SELECT version, created_at, ${lengthExpr} FROM self_state_versions WHERE layer = 'slow' ORDER BY version DESC, created_at DESC LIMIT 1`,
  )
  if (row) {
    out.latest_created_at = row.created_at
    out.latest_version = row.version
    out.latest_text_length = row.text_length === null || row.text_length === undefined ? null : Number(row.text_length)
  }
  return out
}

function correctionSection(db, recall) {
  const out = {
    episode_corrections_count: countRows(db, 'episode_corrections'),
    recall_traces_with_correction: recall.correctionTraceCount,
    metacognition_runs: null,
    mid_versions_count: null,
  }
  if (tableExists(db, 'process_runs') && columnSet(db, 'process_runs').has('process')) {
    out.metacognition_runs = safeCount(
      db,
      "SELECT COUNT(*) AS c FROM process_runs WHERE process = 'metacognition'",
    )
  }
  if (tableExists(db, 'self_state_versions') && columnSet(db, 'self_state_versions').has('layer')) {
    out.mid_versions_count = safeCount(
      db,
      "SELECT COUNT(*) AS c FROM self_state_versions WHERE layer = 'mid'",
    )
  }
  return out
}

function embeddingSection(db) {
  const out = { embeddings_count: countRows(db, 'embeddings'), embedding_meta: null }
  if (!tableExists(db, 'embedding_meta')) return out
  const cols = columnSet(db, 'embedding_meta')
  const row = cols.has('id')
    ? safeOne(db, 'SELECT * FROM embedding_meta ORDER BY id ASC LIMIT 1')
    : safeOne(db, 'SELECT * FROM embedding_meta LIMIT 1')
  if (row) {
    out.embedding_meta = {
      status: pick(row, 'status'),
      model_id: pick(row, 'model_id'),
      dim: pick(row, 'dim'),
      total_rows: pick(row, 'total_rows'),
      embedded_rows: pick(row, 'embedded_rows'),
      last_error: pick(row, 'last_error'),
      updated_at: pick(row, 'updated_at'),
    }
  }
  return out
}

// ---------- 组装 ----------

export function collectCalibrationSnapshot(dbPath, options = {}) {
  if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath === ':memory:') {
    throw new Error('CALIBRATION_SNAPSHOT_INVALID: dbPath must be a file path')
  }
  if (!existsSync(dbPath)) throw new Error(`CALIBRATION_SNAPSHOT_DB_NOT_FOUND: ${dbPath}`)
  const nowMs = resolveNow(options.now)
  const bounds = dayBounds(nowMs)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const recall = scanRecallTraces(db)
    const other = {
      episodes: countRows(db, 'episodes'),
      diary_entries: countRows(db, 'diary_entries'),
      reflections: countRows(db, 'reflections'),
      memory_entries: countRows(db, 'memory_entries'),
      context_tags: countRows(db, 'context_tags'),
      audit_log: countRows(db, 'audit_log'),
      latest_recall_trace: recall.latest,
      recall_trace_versions: recall.traceVersions,
    }
    return {
      format: CALIBRATION_SNAPSHOT_FORMAT,
      day: bounds.day,
      timezone: CALIBRATION_SNAPSHOT_TZ,
      C01_C02: {
        recall_traces_total: recall.total,
        usage_signal_nonnull: recall.usageSignalNonnull,
        recall_traces_by_day: recall.byDay,
        usage_signal_by_day: recall.usageSignalByDay,
      },
      C03_C04_C05: affectSection(db, nowMs),
      C06: selfStateByLayerSection(db),
      C07_C08: relationsSection(db),
      C09_C10: habitSection(db),
      C11: processSection(db, bounds),
      C12: wakeSection(db, bounds),
      C13_C14: sleepSection(db),
      C15: slowSection(db),
      C16: correctionSection(db, recall),
      C17: embeddingSection(db),
      other,
    }
  } finally {
    db.close()
  }
}

// ---------- 文本渲染 ----------

function renderValue(value, indent) {
  const pad = ' '.repeat(indent)
  if (value === null) return [`${pad}null`]
  if (typeof value !== 'object') return [`${pad}${String(value)}`]
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`]
    return value.flatMap((item) => {
      if (item && typeof item === 'object') return [`${pad}- ${JSON.stringify(sortDeep(item))}`]
      return [`${pad}- ${String(item)}`]
    })
  }
  const lines = []
  for (const key of Object.keys(value).sort()) {
    const child = value[key]
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
      lines.push(`${pad}${key}:`)
      lines.push(...renderValue(child, indent + 2))
    } else if (Array.isArray(child) && child.length > 0 && typeof child[0] === 'object') {
      lines.push(`${pad}${key}:`)
      lines.push(...renderValue(child, indent + 2))
    } else if (child !== null && typeof child === 'object') {
      lines.push(`${pad}${key}: ${JSON.stringify(sortDeep(child))}`)
    } else {
      lines.push(`${pad}${key}: ${child === null || child === undefined ? 'null' : String(child)}`)
    }
  }
  return lines
}

export function renderCalibrationSnapshotText(snapshot) {
  const lines = [`calibration-snapshot ${snapshot.format} · ${snapshot.day} (${snapshot.timezone})`]
  for (const key of Object.keys(snapshot).sort()) {
    if (key === 'format' || key === 'day' || key === 'timezone') continue
    lines.push('', `[${key}]`)
    lines.push(...renderValue(snapshot[key], 2))
  }
  return `${lines.join('\n')}\n`
}

// ---------- CLI ----------

const USAGE = `用法: node life-core/scripts/calibration-snapshot.mjs <life.db> [--json] [--now <ISO|epoch-ms>]
  --json  输出确定性 JSON（键排序）；默认人类可读文本
  --now   计算「当日」的时刻；默认当前时间
只读：readOnly 打开，不创建 -wal/-shm；请传入 /tmp 副本而非真实库原件。
`

export function parseCliArgs(argv) {
  const out = { dbPath: null, json: false, now: undefined, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--now') {
      const next = argv[i + 1]
      if (next === undefined) throw new Error('CALIBRATION_SNAPSHOT_INVALID: --now needs a value')
      out.now = next
      i += 1
    } else if (arg.startsWith('--now=')) out.now = arg.slice('--now='.length)
    else if (arg.startsWith('-')) throw new Error(`CALIBRATION_SNAPSHOT_UNKNOWN_OPTION: ${arg}`)
    else if (out.dbPath === null) out.dbPath = arg
    else throw new Error(`CALIBRATION_SNAPSHOT_UNEXPECTED_ARG: ${arg}`)
  }
  return out
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}`)
    process.exit(2)
  }
  if (args.help) {
    process.stdout.write(USAGE)
    process.exit(0)
  }
  if (!args.dbPath) {
    process.stderr.write(USAGE)
    process.exit(2)
  }
  try {
    const snapshot = collectCalibrationSnapshot(args.dbPath, { now: args.now })
    process.stdout.write(args.json ? `${stableStringify(snapshot)}\n` : renderCalibrationSnapshotText(snapshot))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exit(1)
  }
}
