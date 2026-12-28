/**
 * recall-quality-report.mjs — v2.15.0「召回质量报告」。
 *
 * 只读（SELECT only）：从 recall_traces.trace_json 聚合「注入质量」——
 * 注入率/条数分布、reason、degrade、延迟 p50/p95、tokens、routes、impression tier、
 * trust 分布、重复注入 top、被纠正后又被注入（对齐 memory-reconcile 口径）、
 * suppressed/rejections 原因 top、按天趋势；并可导出抽检样本（cue + 注入条目摘要 + score/tier/trust）
 * 给人或模型打相关性。
 *
 * 口径：
 *  - 只统计窗口内 trace_json 可解析的 recall_traces 行（老的无 trace_json 行只记数，不进指标）；
 *  - 「注入」= trace.injected[]；「注入率」= 注入>0 的 trace / 有 trace_json 的 trace；
 *  - 延迟取 recall_traces.latency_ms；tokens 取 trace.budget.usedTokens；
 *  - correctedStillRecalled 直接复用 memory-reconcile 的 totals（同一口径）。
 */
import { reconcileMemories } from './memory-reconcile.mjs'

export const RECALL_QUALITY_LIMITS = Object.freeze({
  defaultDays: 7,
  maxDays: 90,
  maxTraces: 2000,
  maxSamples: 20,
  snippetChars: 120,
  cueChars: 100,
  topIds: 10,
  topReasons: 8,
  distributionCap: 5,
})

const DAY_MS = 86_400_000

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function dayKeyOf(ms) {
  return new Date(Number(ms)).toISOString().slice(0, 10)
}

function sortCounts(counter, limit = null) {
  const entries = Object.entries(counter).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
  const sliced = limit == null ? entries : entries.slice(0, limit)
  return Object.fromEntries(sliced.map(([key, value]) => [key, value]))
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function parseTrace(json) {
  try {
    const value = JSON.parse(String(json ?? ''))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

/** 查一个 id 的短内容（episodes 优先，其次 memory_entries）；找不到返回 null。 */
export function lookupInjectedContent(db, id) {
  try {
    const episode = db.prepare('SELECT content, role FROM episodes WHERE id = ? AND deleted = 0').get(id)
    if (episode) return { kind: 'episode', role: episode.role ?? null, content: String(episode.content ?? '') }
  } catch { /* partial schema */ }
  try {
    const entry = db.prepare('SELECT content FROM memory_entries WHERE id = ?').get(id)
    if (entry) return { kind: 'memory_entry', role: null, content: String(entry.content ?? '') }
  } catch { /* partial schema */ }
  return null
}

export function buildRecallQualityReport(db, {
  now = Date.now(), days = RECALL_QUALITY_LIMITS.defaultDays, samples = 0, subjectId = null,
} = {}) {
  if (!db || typeof db.prepare !== 'function') return { ok: false, error: 'db_required' }
  const windowDays = Math.min(RECALL_QUALITY_LIMITS.maxDays, Math.max(1, Number(days) || RECALL_QUALITY_LIMITS.defaultDays))
  const sampleLimit = Math.min(RECALL_QUALITY_LIMITS.maxSamples, Math.max(0, Number(samples) || 0))
  const since = Number(now) - windowDays * DAY_MS

  let rows = []
  try {
    rows = db.prepare(`SELECT id, trace_json, reason, latency_ms, created_at FROM recall_traces
      WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(since, RECALL_QUALITY_LIMITS.maxTraces) ?? []
  } catch { rows = [] }

  const traces = []
  for (const row of rows) {
    const trace = parseTrace(row.trace_json)
    if (!trace) continue
    if (subjectId && trace.subjectId && trace.subjectId !== subjectId) continue
    traces.push({ row, trace })
  }

  let injectedTraces = 0
  let totalInjected = 0
  let degraded = 0
  let usageSignals = 0
  const latencies = []
  let tokenSum = 0
  let tokenCount = 0
  const injectionDistribution = {}
  const reasons = {}
  const routes = { fts: 0, vector: 0, exact: 0 }
  const impressionTiers = {}
  const trusts = {}
  const suppressedReasons = {}
  const rejectionReasons = {}
  const idCounts = new Map()
  const dayTrend = new Map()
  const samplePool = []

  for (const { row, trace } of traces) {
    const injected = Array.isArray(trace.injected) ? trace.injected : []
    const count = injected.length
    if (count > 0) {
      injectedTraces += 1
      samplePool.push({ row, trace })
    }
    totalInjected += count

    const bucket = count >= RECALL_QUALITY_LIMITS.distributionCap ? `${RECALL_QUALITY_LIMITS.distributionCap}+` : String(count)
    injectionDistribution[bucket] = (injectionDistribution[bucket] ?? 0) + 1

    const reason = typeof trace.reason === 'string' && trace.reason ? trace.reason : (row.reason ?? 'none')
    reasons[reason] = (reasons[reason] ?? 0) + 1
    if (trace.degrade || trace.degraded) degraded += 1
    if (trace.usage_signal && typeof trace.usage_signal === 'object') usageSignals += 1

    const latency = Number(row.latency_ms)
    if (Number.isFinite(latency) && latency >= 0) latencies.push(latency)
    const tokens = Number(trace.budget?.usedTokens)
    if (Number.isFinite(tokens)) { tokenSum += tokens; tokenCount += 1 }

    if (trace.routes && typeof trace.routes === 'object') {
      if (trace.routes.fts === true) routes.fts += 1
      if (trace.routes.vector === true) routes.vector += 1
      if (trace.routes.exact === true) routes.exact += 1
    }
    const tier = trace.impression?.tier ?? 'none'
    impressionTiers[tier] = (impressionTiers[tier] ?? 0) + 1

    for (const item of injected) {
      const trust = item?.sourceEnvelope?.trust_level ?? 'unknown'
      trusts[trust] = (trusts[trust] ?? 0) + 1
      const id = typeof item?.id === 'string' && item.id ? item.id : null
      if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
    }
    for (const item of Array.isArray(trace.suppressed) ? trace.suppressed : []) {
      const why = typeof item?.reason === 'string' && item.reason ? item.reason : 'unspecified'
      suppressedReasons[why] = (suppressedReasons[why] ?? 0) + 1
    }
    for (const item of Array.isArray(trace.rejections) ? trace.rejections : []) {
      const why = typeof item?.reason === 'string' && item.reason ? item.reason : 'unspecified'
      rejectionReasons[why] = (rejectionReasons[why] ?? 0) + 1
    }

    const day = dayKeyOf(row.created_at)
    const trend = dayTrend.get(day) ?? { day, traces: 0, injectedTraces: 0 }
    trend.traces += 1
    if (count > 0) trend.injectedTraces += 1
    dayTrend.set(day, trend)
  }

  const sortedLatency = [...latencies].sort((a, b) => a - b)
  const topInjected = [...idCounts.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, RECALL_QUALITY_LIMITS.topIds)
    .map(([id, count]) => {
      const hit = lookupInjectedContent(db, id)
      return {
        id,
        count,
        kind: hit?.kind ?? null,
        role: hit?.role ?? null,
        content: hit ? clip(hit.content, RECALL_QUALITY_LIMITS.snippetChars) : null,
      }
    })

  let corrected = null
  let correctedStillRecalled = null
  try {
    const reconciled = reconcileMemories(db, { subjectId: subjectId ?? 'default', now, days: windowDays })
    corrected = reconciled.totals?.corrected ?? null
    correctedStillRecalled = reconciled.totals?.correctedStillRecalled ?? null
  } catch { /* reconcile unavailable on partial schema */ }

  const samplesOut = []
  if (sampleLimit > 0 && samplePool.length > 0) {
    const picked = []
    if (samplePool.length <= sampleLimit) {
      picked.push(...samplePool)
    } else {
      for (let i = 0; i < sampleLimit; i += 1) {
        const idx = Math.floor((i * samplePool.length) / sampleLimit)
        picked.push(samplePool[idx])
      }
    }
    for (const { row, trace } of picked) {
      const checked = Array.isArray(trace.checked) ? trace.checked : []
      const scoreOf = (id) => {
        const hit = checked.find((item) => item && item.id === id)
        const value = Number(hit?.hybridScore ?? hit?.score)
        return Number.isFinite(value) ? value : null
      }
      samplesOut.push({
        traceId: row.id,
        at: Number(row.created_at) || 0,
        reason: trace.reason ?? row.reason ?? null,
        cue: clip(trace.cue?.summary ?? '', RECALL_QUALITY_LIMITS.cueChars),
        injected: (Array.isArray(trace.injected) ? trace.injected : []).map((item) => {
          const hit = typeof item?.id === 'string' ? lookupInjectedContent(db, item.id) : null
          return {
            id: item?.id ?? null,
            tier: item?.tier ?? null,
            trust: item?.sourceEnvelope?.trust_level ?? null,
            score: scoreOf(item?.id),
            content: hit ? clip(hit.content, RECALL_QUALITY_LIMITS.snippetChars + 40) : null,
          }
        }),
      })
    }
  }

  const sortedDays = [...dayTrend.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-14)
  return {
    ok: true,
    generatedAt: Number(now),
    windowDays,
    summary: {
      traceRows: rows.length,
      traces: traces.length,
      rowsWithoutTrace: rows.length - traces.length,
      injectedTraces,
      injectionRate: traces.length > 0 ? Number((injectedTraces / traces.length).toFixed(3)) : 0,
      totalInjected,
      avgInjectedPerInjectedTrace: injectedTraces > 0 ? Number((totalInjected / injectedTraces).toFixed(3)) : 0,
      avgInjectedPerTrace: traces.length > 0 ? Number((totalInjected / traces.length).toFixed(3)) : 0,
      injectedDistribution: sortCounts(injectionDistribution),
      reasons: sortCounts(reasons),
      degraded,
      usageSignals,
      latency: { count: sortedLatency.length, p50: percentile(sortedLatency, 50), p95: percentile(sortedLatency, 95) },
      avgTokens: tokenCount > 0 ? Number((tokenSum / tokenCount).toFixed(2)) : null,
      routes,
      impressionTiers: sortCounts(impressionTiers),
      trusts: sortCounts(trusts),
      suppliedReasons: sortCounts(suppressedReasons, RECALL_QUALITY_LIMITS.topReasons),
      rejectionReasons: sortCounts(rejectionReasons, RECALL_QUALITY_LIMITS.topReasons),
      topInjected,
      corrected,
      correctedStillRecalled,
      dayTrend: sortedDays.map((item) => ({
        ...item,
        injectionRate: item.traces > 0 ? Number((item.injectedTraces / item.traces).toFixed(3)) : 0,
      })),
    },
    samples: samplesOut,
  }
}

/** 人读的 markdown 摘要（脚本 --out 与 stdout 用）。 */
export function renderRecallQualityMarkdown(report) {
  if (!report || report.ok !== true) return `# 召回质量报告\n\n无法生成：${report?.error ?? 'unknown'}\n`
  const s = report.summary
  const lines = []
  lines.push('# 召回质量报告')
  lines.push('')
  lines.push(`窗口：近 ${report.windowDays} 天 · 有 trace 的轮次 ${s.traces}（无 trace 的老行 ${s.rowsWithoutTrace}）`)
  lines.push('')
  lines.push('## 总览')
  lines.push('')
  lines.push('| 指标 | 值 |')
  lines.push('| --- | --- |')
  lines.push(`| 注入 >0 的 trace | ${s.injectedTraces} / ${s.traces}（${(s.injectionRate * 100).toFixed(1)}%） |`)
  lines.push(`| 注入条数合计 / 平均（注入轮） | ${s.totalInjected} / ${s.avgInjectedPerInjectedTrace} |`)
  lines.push(`| 延迟 p50 / p95 | ${s.latency.p50 ?? '—'} / ${s.latency.p95 ?? '—'} ms |`)
  lines.push(`| degraded | ${s.degraded} |`)
  lines.push(`| 平均 tokens | ${s.avgTokens ?? '—'} |`)
  lines.push(`| correctedStillRecalled | ${s.correctedStillRecalled ?? '—'}（纠正 ${s.corrected ?? '—'}） |`)
  lines.push('')
  lines.push('### 注入条数分布')
  lines.push(Object.entries(s.injectedDistribution).map(([k, v]) => `- ${k} 条：${v}`).join('\n'))
  lines.push('')
  lines.push('### reason')
  lines.push(Object.entries(s.reasons).map(([k, v]) => `- ${k}：${v}`).join('\n'))
  lines.push('')
  lines.push('### routes / impression tier / trust')
  lines.push(`- routes：${JSON.stringify(s.routes)}`)
  lines.push(`- impression tier：${JSON.stringify(s.impressionTiers)}`)
  lines.push(`- trust：${JSON.stringify(s.trusts)}`)
  lines.push('')
  lines.push('### 重复注入 top')
  if (s.topInjected.length === 0) lines.push('- （无）')
  else for (const item of s.topInjected) lines.push(`- ${item.count}× ${item.id}（${item.kind ?? '?'}${item.role ? '/' + item.role : ''}）— ${item.content ?? '…'}`)
  lines.push('')
  lines.push('### suppressed / rejections 原因 top')
  lines.push(`- suppressed：${JSON.stringify(s.suppliedReasons)}`)
  lines.push(`- rejections：${JSON.stringify(s.rejectionReasons)}`)
  lines.push('')
  lines.push('### 按天趋势')
  lines.push('| 天 | trace | 注入>0 | 注入率 |')
  lines.push('| --- | --- | --- | --- |')
  for (const day of s.dayTrend) lines.push(`| ${day.day} | ${day.traces} | ${day.injectedTraces} | ${(day.injectionRate * 100).toFixed(1)}% |`)
  if (Array.isArray(report.samples) && report.samples.length > 0) {
    lines.push('')
    lines.push(`## 抽检样本（${report.samples.length} 条）`)
    for (const sample of report.samples) {
      lines.push('')
      lines.push(`### ${sample.traceId}（${new Date(sample.at).toISOString()}）`)
      lines.push(`- cue：${sample.cue || '（空）'}`)
      for (const item of sample.injected) {
        lines.push(`- 注入 ${item.id}｜tier=${item.tier ?? '—'}｜trust=${item.trust ?? '—'}｜score=${item.score ?? '—'}`)
        lines.push(`  - ${item.content ?? '（内容未找到）'}`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}
