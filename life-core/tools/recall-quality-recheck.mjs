#!/usr/bin/env node
/**
 * recall-quality-recheck.mjs — v2.67.0「召回质量复盘」只读小工具。
 *
 * 给 owner / lead 隔段时间抽一眼「最近注入的记忆到底对不对题」用：
 *
 *   node life-core/tools/recall-quality-recheck.mjs [--days N] [--limit N] [--db PATH] [--json]
 *
 * - 默认读 `$LIFE_DB` 或 `~/.dsh/life/life.db`，**只读**打开（readOnly + 只 SELECT）；
 * - 取 `recall_traces` 里最近 `--limit` 条（默认 100；`--days` 默认 7，0 = 不限时间）；
 * - 每条 trace 打印：时间 / turn / 会话 / 注入模式 / reason / 注入条数 / 弱相关数；
 *   cue 摘要；每条注入条目的 sem / lex / score / 是否弱相关 / 内容摘要（截 60 字）；
 *   top-5 候选被 cooldown / 质量门压掉的个数；
 * - 汇总：注入条目数、平均 sem/lex、弱相关注入率（`lex=0 且 sem<0.82`）、
 *   空注入率、top 被 cooldown/质量门压掉的 trace 占比；
 * - 缺表 / 空库 / trace_json 坏 → 不崩，打印说明即可。
 *
 * 「弱相关」口径与 v2.66 的 `semanticOnlyFloor` 默认值一致（0.82）：词面完全
 * 没撞上（lexicalScore === 0）且语义相似 < 0.82。注意这只是复盘参考，**不是**
 * 新的过滤规则——记忆与群聊/私聊之间不做隔离（v2.67 用户拍板）。
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { lookupInjectedContent } from '../recall-quality-report.mjs'

export const RECHECK_DEFAULTS = Object.freeze({
  days: 7,
  limit: 100,
  maxLimit: 1000,
  weakSemanticBelow: 0.82,
  topK: 5,
  snippetChars: 60,
  cueChars: 70,
})

const DAY_MS = 86_400_000

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function parseTrace(json) {
  try {
    const value = JSON.parse(String(json ?? ''))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

function cleanSnippet(text, maxChars) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxChars) return s
  return s.slice(0, Math.max(0, maxChars - 1)) + '…'
}

function pad2(n) { return String(n).padStart(2, '0') }

/** 本地时间 MM-DD HH:MM；invalid → ''。 */
export function formatClock(ts) {
  const n = finiteNumber(ts)
  if (n === null) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function classifyDroppedReason(reason) {
  const value = String(reason ?? '')
  if (value === 'cooldown') return 'cooldown'
  if (value === 'uncertain_tier' || value === 'semantic_only_weak' || value === 'near_duplicate') return 'quality'
  if (value === 'weak_after_cooldown') return 'relative'
  return 'other'
}

/**
 * 只读复盘：从已打开的 db 取最近 traces，返回结构化报告（纯读，不写库）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ days?: number, limit?: number, now?: number, weakSemanticBelow?: number, topK?: number }} [options]
 */
export function buildRecheckReport(db, options = {}) {
  const now = finiteNumber(options.now) ?? Date.now()
  const days = finiteNumber(options.days) === null ? RECHECK_DEFAULTS.days : Math.max(0, Number(options.days))
  const limitRaw = finiteNumber(options.limit) === null ? RECHECK_DEFAULTS.limit : Number(options.limit)
  const limit = Math.min(RECHECK_DEFAULTS.maxLimit, Math.max(1, Math.round(limitRaw)))
  const weakBelow = finiteNumber(options.weakSemanticBelow) === null
    ? RECHECK_DEFAULTS.weakSemanticBelow : Number(options.weakSemanticBelow)
  const topK = Math.max(1, Math.round(finiteNumber(options.topK) ?? RECHECK_DEFAULTS.topK))
  const since = days > 0 ? now - days * DAY_MS : null
  const emptySummary = {
    traces: 0, tracesParsed: 0, skipped: 0,
    injectedItems: 0, injectedTraces: 0,
    avgSemantic: null, avgLexical: null,
    weakInjected: 0, weakUnknown: 0, weakRate: null,
    emptyRate: null,
    cooldownTopTraces: 0, qualityTopTraces: 0, otherTopTraces: 0,
    cooldownTopCount: 0, qualityTopCount: 0,
    cooldownTopRate: null, qualityTopRate: null,
  }

  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, error: 'db_required', generatedAt: now, filters: { days, limit, weakBelow, topK }, traces: [], summary: emptySummary }
  }

  let rows = []
  let note = null
  try {
    const sql = `SELECT session_id, turn_id, trace_json, reason, created_at, cue_json FROM recall_traces
      ${since === null ? '' : 'WHERE created_at >= ? '}
      ORDER BY created_at DESC, id DESC LIMIT ?`
    rows = since === null
      ? db.prepare(sql).all(limit) ?? []
      : db.prepare(sql).all(since, limit) ?? []
  } catch {
    note = 'no_recall_traces'
    rows = []
  }

  const traces = []
  let tracesParsed = 0
  let skipped = 0
  const semSamples = []
  const lexSamples = []
  const summary = { ...emptySummary, traces: rows.length }

  for (const row of rows) {
    const trace = parseTrace(row.trace_json)
    if (!trace) { skipped += 1; continue }
    tracesParsed += 1
    const checked = Array.isArray(trace.checked) ? trace.checked : []
    const byId = new Map()
    for (const item of checked) {
      if (!item || typeof item !== 'object' || item.id === undefined) continue
      byId.set(String(item.id), {
        score: finiteNumber(item.score),
        semantic: finiteNumber(item.semanticScore),
        lexical: finiteNumber(item.lexicalScore),
      })
    }
    // topK checked（按 score 排）——用于统计「被压掉的 top」
    const topIds = checked
      .filter((item) => item && typeof item === 'object' && item.id !== undefined)
      .map((item) => ({ id: String(item.id), score: finiteNumber(item.score) ?? 0 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((item) => item.id)
    const droppedReasons = new Map()
    const collectDropped = (list) => {
      if (!Array.isArray(list)) return
      for (const entry of list) {
        if (!entry || typeof entry !== 'object' || entry.id === undefined) continue
        const id = String(entry.id)
        if (!droppedReasons.has(id)) droppedReasons.set(id, String(entry.reason ?? ''))
      }
    }
    collectDropped(trace.suppressed)
    collectDropped(trace.ignored)
    const droppedTop = { cooldown: 0, quality: 0, relative: 0, other: 0 }
    for (const id of topIds) {
      const reason = droppedReasons.get(id)
      if (reason === undefined) continue
      droppedTop[classifyDroppedReason(reason)] += 1
    }

    // 审计-267 一般项 1：`injected: []` 是「这轮一条都没注入」（例如 forbidden_claim
    // 全部拦掉后 selected 仍非空），不能因为空数组就回退去看 selected——那会把
    // 实际空注入的轮次算成注入了。只有缺 injected 字段的老 trace 才回退。
    const injectedList = Array.isArray(trace.injected)
      ? trace.injected
      : (Array.isArray(trace.selected) ? trace.selected : [])
    const injected = []
    for (const entry of injectedList) {
      if (!entry || typeof entry !== 'object' || entry.id === undefined) continue
      const id = String(entry.id)
      const meta = byId.get(id) ?? { score: null, semantic: null, lexical: null }
      let weak = null
      if (meta.lexical !== null && meta.semantic !== null) {
        weak = meta.lexical === 0 && meta.semantic < weakBelow
        if (weak) summary.weakInjected += 1
        else if (meta.lexical === 0) { /* 语义够强的纯语义命中：不算弱 */ }
      } else {
        summary.weakUnknown += 1
      }
      let content = ''
      try {
        const found = lookupInjectedContent(db, id)
        content = found && found.content ? found.content : ''
      } catch { content = '' }
      if (meta.semantic !== null) semSamples.push(meta.semantic)
      if (meta.lexical !== null) lexSamples.push(meta.lexical)
      summary.injectedItems += 1
      injected.push({
        id,
        semantic: meta.semantic,
        lexical: meta.lexical,
        score: meta.score,
        weak,
        content: cleanSnippet(content, RECHECK_DEFAULTS.snippetChars),
      })
    }
    if (injected.length > 0) summary.injectedTraces += 1
    if (droppedTop.cooldown > 0) summary.cooldownTopTraces += 1
    if (droppedTop.quality > 0) summary.qualityTopTraces += 1
    if (droppedTop.other > 0) summary.otherTopTraces += 1
    summary.cooldownTopCount += droppedTop.cooldown
    summary.qualityTopCount += droppedTop.quality

    const governance = trace.governance && typeof trace.governance === 'object' ? trace.governance : {}
    let rawCue = trace.cue && typeof trace.cue === 'object' ? String(trace.cue.summary ?? '') : ''
    if (!rawCue) {
      try {
        const parsed = JSON.parse(row.cue_json ?? '[]')
        rawCue = Array.isArray(parsed) ? String(parsed[0] ?? '') : ''
      } catch { rawCue = '' }
    }
    traces.push({
      createdAt: finiteNumber(row.created_at),
      turn: row.turn_id === undefined || row.turn_id === null ? '' : String(row.turn_id),
      sessionId: String(row.session_id ?? ''),
      reason: String(trace.reason ?? row.reason ?? ''),
      mode: String(governance.mode ?? ''),
      memoryMode: String(governance.memoryMode ?? ''),
      cue: cleanSnippet(rawCue, RECHECK_DEFAULTS.cueChars),
      injected,
      injectedCount: injected.length,
      weakCount: injected.filter((x) => x.weak === true).length,
      topDropped: droppedTop,
    })
  }

  summary.tracesParsed = tracesParsed
  summary.skipped = skipped
  summary.avgSemantic = semSamples.length > 0
    ? Number((semSamples.reduce((a, b) => a + b, 0) / semSamples.length).toFixed(4)) : null
  summary.avgLexical = lexSamples.length > 0
    ? Number((lexSamples.reduce((a, b) => a + b, 0) / lexSamples.length).toFixed(4)) : null
  // 审计-267 一般项 2：分母只算「有 sem/lex 可判定」的注入条目（weakUnknown 不参与），
  // 否则缺分的条目会把弱相关率稀释。
  const weakKnown = summary.injectedItems - summary.weakUnknown
  summary.weakRate = weakKnown > 0
    ? Number((summary.weakInjected / weakKnown).toFixed(4)) : null
  summary.emptyRate = tracesParsed > 0
    ? Number(((tracesParsed - summary.injectedTraces) / tracesParsed).toFixed(4)) : null
  summary.cooldownTopRate = tracesParsed > 0
    ? Number((summary.cooldownTopTraces / tracesParsed).toFixed(4)) : null
  summary.qualityTopRate = tracesParsed > 0
    ? Number((summary.qualityTopTraces / tracesParsed).toFixed(4)) : null

  return {
    ok: true,
    generatedAt: now,
    filters: { days, limit, weakBelow, topK },
    note,
    traces: traces.reverse(),
    summary,
  }
}

function pct(rate) {
  return rate === null || rate === undefined ? '—' : `${(Number(rate) * 100).toFixed(1)}%`
}

function num(value, digits = 2) {
  return value === null || value === undefined ? '—' : Number(value).toFixed(digits)
}

/** 把 buildRecheckReport 的返回渲染成可直接粘贴的纯文本。 */
export function renderRecheckText(report) {
  if (!report || report.ok !== true) {
    return `召回质量复盘：读不到数据库（${report && report.error ? report.error : 'unknown'}）`
  }
  const lines = []
  const f = report.filters
  lines.push(`召回质量复盘 · ${formatClock(report.generatedAt)} · 最近 ${f.days > 0 ? f.days + ' 天' : '不限时间'} / 最多 ${f.limit} 条 · 实际 ${report.traces.length} 条`)
  if (report.note === 'no_recall_traces') {
    lines.push('（库里没有 recall_traces 表或读不到——可能还没跑过召回，或库不对）')
  }
  for (const t of report.traces) {
    const tag = [t.mode, t.memoryMode].filter(Boolean).join('/')
    lines.push(`[${formatClock(t.createdAt)}] turn ${t.turn} · ${t.sessionId.slice(-8)}${tag ? ' · ' + tag : ''} · reason=${t.reason || '—'} · 注入 ${t.injectedCount} 条 · 弱 ${t.weakCount}`)
    if (t.cue) lines.push(`  cue: ${t.cue}`)
    for (const item of t.injected) {
      const weakTag = item.weak === true ? ' · weak' : ''
      lines.push(`  inj: sem ${num(item.semantic)} / lex ${num(item.lexical)} / 分 ${num(item.score)}${weakTag} · ${item.content || '（找不到内容）'}`)
    }
    const d = t.topDropped
    if (d.cooldown + d.quality + d.relative + d.other > 0) {
      lines.push(`  top${f.topK} 被压: cooldown ${d.cooldown} · 质量 ${d.quality} · 相对门 ${d.relative} · 其它 ${d.other}`)
    }
  }
  const s = report.summary
  lines.push('')
  lines.push('== 汇总 ==')
  lines.push(`trace ${s.tracesParsed} 条（解析失败 ${s.skipped}）· 注入 ${s.injectedItems} 条 / 有注入 ${s.injectedTraces} 条 · 空注入率 ${pct(s.emptyRate)}`)
  lines.push(`平均 sem ${num(s.avgSemantic)} / lex ${num(s.avgLexical)}`)
  lines.push(`弱相关注入（lex=0 且 sem<${f.weakBelow}）: ${s.weakInjected}/${s.injectedItems} = ${pct(s.weakRate)}${s.weakUnknown > 0 ? `（${s.weakUnknown} 条缺 sem/lex）` : ''}`)
  lines.push(`top${f.topK} 被 cooldown 压的 trace: ${s.cooldownTopTraces}/${s.tracesParsed} = ${pct(s.cooldownTopRate)}（共 ${s.cooldownTopCount} 条）`)
  lines.push(`top${f.topK} 被质量门压的 trace: ${s.qualityTopTraces}/${s.tracesParsed} = ${pct(s.qualityTopRate)}（共 ${s.qualityTopCount} 条）`)
  return lines.join('\n')
}

const USAGE = [
  '用法: node life-core/tools/recall-quality-recheck.mjs [选项]',
  '  --days N    只看最近 N 天（默认 7；0 = 不限时间）',
  '  --limit N   最多看最近 N 条 trace（默认 100，最大 1000）',
  '  --db PATH   指定 life.db（默认 $LIFE_DB 或 ~/.dsh/life/life.db）',
  '  --json      输出 JSON（默认输出可粘贴文本）',
  '  --help      显示这段帮助',
].join('\n')

/** 解析命令行参数（不抛：未知参数记入 errors）。 */
export function parseArgs(argv = []) {
  const args = { days: RECHECK_DEFAULTS.days, limit: RECHECK_DEFAULTS.limit, db: null, json: false, help: false, errors: [] }
  const list = Array.isArray(argv) ? argv.slice() : []
  for (let i = 0; i < list.length; i += 1) {
    const item = String(list[i])
    if (item === '--json') { args.json = true; continue }
    if (item === '--help' || item === '-h') { args.help = true; continue }
    if (item === '--days' || item === '--limit' || item === '--db') {
      const value = list[i + 1]
      if (value === undefined) { args.errors.push(`${item} 缺参数`); continue }
      i += 1
      if (item === '--db') { args.db = String(value); continue }
      const n = Number(value)
      if (!Number.isFinite(n)) { args.errors.push(`${item} 需要数字`); continue }
      if (item === '--days') {
        if (n < 0) { args.errors.push('--days 不能是负数'); continue }
        args.days = n
      } else {
        if (n < 1) { args.errors.push('--limit 需要 >= 1'); continue }
        args.limit = n
      }
      continue
    }
    args.errors.push(`未知参数: ${item}`)
  }
  return args
}

function defaultDbPath(env = process.env) {
  const fromEnv = typeof env?.LIFE_DB === 'string' ? env.LIFE_DB.trim() : ''
  return fromEnv || join(homedir(), '.dsh', 'life', 'life.db')
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv)
  if (args.help) { console.log(USAGE); return 0 }
  const dbPath = args.db || defaultDbPath(env)
  if (args.errors.length > 0) {
    console.error(args.errors.join('; '))
    console.error(USAGE)
    return 2
  }
  if (!existsSync(dbPath)) {
    console.error(`找不到 life.db: ${dbPath}（可用 --db 指定）`)
    return 1
  }
  let db = null
  try { db = new DatabaseSync(dbPath, { readOnly: true }) } catch (error) {
    console.error(`打不开 life.db（只读）: ${error?.message ?? error}`)
    return 1
  }
  try {
    const report = buildRecheckReport(db, { days: args.days, limit: args.limit })
    if (args.json) console.log(JSON.stringify(report, null, 2))
    else console.log(renderRecheckText(report))
    return report.ok === true ? 0 : 1
  } catch (error) {
    console.error(`复盘失败: ${error?.message ?? error}`)
    return 1
  } finally {
    try { db.close() } catch {}
  }
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (invoked && import.meta.url === invoked) {
  process.exitCode = main()
}
