#!/usr/bin/env node
/**
 * v2.15.0 — 召回质量报告（只读）。
 *
 *   node life-core/scripts/recall-quality-report.mjs <life.db> [--days N] [--json]
 *          [--samples N] [--out <file.md>] [--subject <id>]
 *
 * 只读：`new DatabaseSync(path, { readOnly: true })`，不建表、不写库。
 * 指标口径见 life-core/recall-quality-report.mjs 顶部注释 / 《硅基生命-设计-v2.15.md》。
 */
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import {
  buildRecallQualityReport, renderRecallQualityMarkdown, RECALL_QUALITY_LIMITS,
} from '../recall-quality-report.mjs'

const HELP = `用法：node life-core/scripts/recall-quality-report.mjs <life.db> [--days N] [--json] [--samples N] [--out file.md] [--subject id]

  --days N      统计窗口（1..80，默认 ${RECALL_QUALITY_LIMITS.defaultDays}）
  --json        输出 JSON（默认输出 markdown 摘要）
  --samples N   抽 N 条有注入的 trace 做抽检样本（默认 0，最多 ${RECALL_QUALITY_LIMITS.maxSamples}）
  --out file    把输出写到文件（markdown 或 JSON）
  --subject id  只统计这个 subject 的 trace（默认不过滤）
`

function parseArgs(argv) {
  const opts = { db: null, days: RECALL_QUALITY_LIMITS.defaultDays, json: false, samples: 0, out: null, subject: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { opts.help = true; continue }
    if (arg === '--json') { opts.json = true; continue }
    if (arg === '--days') { opts.days = Number(argv[i + 1]); i += 1; continue }
    if (arg === '--samples') { opts.samples = Number(argv[i + 1]); i += 1; continue }
    if (arg === '--out') { opts.out = argv[i + 1] ?? null; i += 1; continue }
    if (arg === '--subject') { opts.subject = argv[i + 1] ?? null; i += 1; continue }
    if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`)
    if (!opts.db) opts.db = arg
  }
  return opts
}

try {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.db) {
    process.stdout.write(opts.help ? HELP : `缺少 <life.db>\n\n${HELP}`)
    process.exit(opts.help ? 0 : 2)
  }
  const db = new DatabaseSync(opts.db, { readOnly: true })
  try {
    const report = buildRecallQualityReport(db, {
      now: Date.now(), days: opts.days, samples: opts.samples, subjectId: opts.subject,
    })
    const text = opts.json ? JSON.stringify(report, null, 2) : renderRecallQualityMarkdown(report)
    if (opts.out) writeFileSync(opts.out, `${text}\n`)
    process.stdout.write(`${text}\n`)
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
} catch (error) {
  process.stderr.write(`recall-quality-report: ${error?.message ?? error}\n`)
  process.exit(1)
}
