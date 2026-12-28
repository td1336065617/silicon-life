#!/usr/bin/env node
/**
 * TE-A real-DB run (v1.0 leftover FR-52).
 *
 * Wraps `runTeA()`: fixed clock, default local-only model (no network), the
 * default TE-A params (including orderSeed 20261226), and the query set JSON
 * built by `scripts/te-a-queryset-build.mjs`. The source database is only
 * read by file copy inside `runTeA()`; this script never opens it.
 *
 * Usage:
 *   node scripts/te-a-run.mjs \
 *     --db /tmp/te-a-snapshot/life.db \
 *     --queries ../硅基生命-实验记录-v1.0-TE-A-queries.json \
 *     --out ../硅基生命-实验记录-v1.0-TE-A.json \
 *     --frozen v1.0-te-a-real-2026-12-27 \
 *     --run-id te-a-real-2026-12-27T1420Z \
 *     --clock 2026-12-27T22:20:00+08:00
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTeA } from '../experiment-te-a.mjs'

export const TE_A_REAL_FROZEN_VERSION = 'v1.0-te-a-real-2026-12-27'
export const TE_A_REAL_CLOCK_ISO = '2026-12-27T22:20:00+08:00'

export function parseArgs(argv) {
  const options = {
    db: null,
    queries: null,
    out: null,
    frozen: TE_A_REAL_FROZEN_VERSION,
    clock: TE_A_REAL_CLOCK_ISO,
    subject: 'default',
    runId: null,
  }
  for (let index = 2; index < argv.length; index += 1) {
    const key = argv[index]
    const value = argv[index + 1]
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`)
    const rawName = key.slice(2)
    const name = rawName === 'run-id' ? 'runId' : rawName
    if (!(name in options)) throw new Error(`unknown option: ${key}`)
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}`)
    options[name] = value
    index += 1
  }
  for (const name of ['db', 'queries', 'out']) {
    if (!options[name]) throw new Error(`--${name} is required`)
  }
  return options
}

export async function runRealTeA(options) {
  const parsed = JSON.parse(readFileSync(options.queries, 'utf8'))
  const querySet = Array.isArray(parsed) ? parsed : parsed.queries
  if (!Array.isArray(querySet) || querySet.length === 0) {
    throw new Error('query set JSON must be a non-empty array or { queries: [...] }')
  }
  const clockMs = Number.isFinite(Number(options.clock)) ? Number(options.clock) : Date.parse(options.clock)
  if (!Number.isFinite(clockMs) || clockMs <= 0) throw new Error('--clock must be epoch ms or an ISO date')
  return runTeA({
    dbPath: options.db,
    querySet,
    // model omitted -> LOCAL_TE_A_MODEL (local-no-network, deterministic)
    clock: clockMs,
    frozenVersion: options.frozen,
    ...(options.runId ? { runId: options.runId } : {}),
    subjectId: options.subject,
    outPath: options.out,
  })
}

async function main() {
  const options = parseArgs(process.argv)
  const result = await runRealTeA(options)
  console.log(JSON.stringify({
    out: options.out,
    status: result.status,
    runId: result.runId,
    frozenVersion: result.frozenVersion,
    fingerprint: result.freeze.fingerprint,
    queryCount: result.freeze.queryCount,
    querySetHash: result.freeze.querySetHash,
    clockAt: result.freeze.clockAt,
    modelName: result.freeze.modelName,
    modelInjected: result.freeze.modelInjected,
    sourceUnchanged: result.source.unchanged,
    sourceSha256Before: result.source.sha256Before,
    sourceSha256After: result.source.sha256After,
    snapshot: result.snapshot,
    metrics: {
      finalHitAt3: result.metrics.finalHitAt3,
      untaggedSqueezeRate: result.metrics.untaggedSqueezeRate,
      forbiddenInjections: result.metrics.forbiddenInjections,
      latencyP95Ms: result.metrics.latencyP95Ms,
    },
    conclusion: result.conclusion,
  }, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
