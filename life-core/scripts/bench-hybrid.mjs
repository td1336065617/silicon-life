#!/usr/bin/env node
/**
 * v0.8 L3 benchmark (FR-22 / NFR-11) — `node life-core/scripts/bench-hybrid.mjs`
 *
 * - Loads tests/fixtures/recall-bench-30.json (30 queries: 10 semantic /
 *   10 exact / 10 temporal), writes the 30 memories as episodes in an
 *   in-memory LifeStore, backfills embeddings through the REAL local shim
 *   (127.0.0.1:11434, LIFE_EMBED_URL/MODEL override honoured).
 * - Compares FTS-only recall with hybrid FTS+vector recall: recall@3 per
 *   group and overall, plus per-query latency (p50/p95).
 * - Measures brute-force cosine latency (10k x 512-d vectors, p95).
 * - If the shim is unavailable the script prints `SKIP: ...` and exits 2 —
 *   it never silently passes.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LifeStore } from '../index.mjs'
import { LifeCore, DeterministicModel } from '../core.mjs'
import { EmbeddingClient, backfillEmbeddings, resolveEmbedConfig } from '../embeddings.mjs'
import { cosine } from '../hybrid-retrieval.mjs'

const FIXTURE = fileURLToPath(new URL('../tests/fixtures/recall-bench-30.json', import.meta.url))
const K = 3
const pct = (values, p) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}
const round = (value, digits = 2) => Number(value.toFixed(digits))

function loadFixture() {
  return JSON.parse(readFileSync(FIXTURE, 'utf8'))
}

function buildStore(fixture) {
  const store = new LifeStore(':memory:', { backup: false })
  for (const memory of fixture.memories) {
    const createdAt = Date.parse(memory.created_at)
    store.appendEpisode({
      id: memory.id,
      subjectId: 'default',
      sessionId: 'bench',
      role: 'user',
      kind: 'turn_user',
      content: memory.content,
      sourceId: 'src-bench',
      createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    })
  }
  return store
}

function scoreQueries(fixture, core) {
  const perGroup = {}
  const timings = []
  const rows = []
  for (const query of fixture.queries) {
    const started = process.hrtime.bigint()
    const result = core.recall(query.query, { budget: K, turnKey: `bench:${query.id}` })
    const hits = result
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
    const ids = hits.map((hit) => hit.id).slice(0, K)
    const expected = query.expected_episode_ids ?? []
    const hit = expected.some((id) => ids.includes(id))
    perGroup[query.group] ??= { total: 0, hits: 0 }
    perGroup[query.group].total += 1
    if (hit) perGroup[query.group].hits += 1
    timings.push(elapsedMs)
    rows.push({ id: query.id, group: query.group, hit, ids, expected, degrade: hits[0]?.degrade ?? null })
  }
  const total = rows.length
  const hits = rows.filter((row) => row.hit).length
  return {
    total, hits,
    recallAt3: total > 0 ? hits / total : 0,
    perGroup,
    latencyMs: { p50: round(pct(timings, 50)), p95: round(pct(timings, 95)), max: round(Math.max(...timings)) },
    rows,
  }
}

async function scoreHybrid(fixture, core) {
  const perGroup = {}
  const timings = []
  const rows = []
  for (const query of fixture.queries) {
    const started = process.hrtime.bigint()
    const hits = await core.recall(query.query, { budget: K, turnKey: `bench:${query.id}` })
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
    const ids = hits.map((hit) => hit.id).slice(0, K)
    const expected = query.expected_episode_ids ?? []
    const hit = expected.some((id) => ids.includes(id))
    perGroup[query.group] ??= { total: 0, hits: 0 }
    perGroup[query.group].total += 1
    if (hit) perGroup[query.group].hits += 1
    timings.push(elapsedMs)
    rows.push({ id: query.id, group: query.group, hit, ids, expected, degrade: hits[0]?.degrade ?? null })
  }
  const total = rows.length
  const hits = rows.filter((row) => row.hit).length
  return {
    total, hits,
    recallAt3: total > 0 ? hits / total : 0,
    perGroup,
    latencyMs: { p50: round(pct(timings, 50)), p95: round(pct(timings, 95)), max: round(Math.max(...timings)) },
    rows,
  }
}

function measureBruteForce({ rows = 10000, dim = 512, runs = 30 } = {}) {
  const vectors = []
  for (let i = 0; i < rows; i += 1) {
    const vector = new Float32Array(dim)
    let seed = i + 1
    let norm = 0
    for (let d = 0; d < dim; d += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      const value = (seed / 2147483648) * 2 - 1
      vector[d] = value
      norm += value * value
    }
    norm = Math.sqrt(norm) || 1
    for (let d = 0; d < dim; d += 1) vector[d] /= norm
    vectors.push(vector)
  }
  const query = new Float32Array(dim).fill(1 / Math.sqrt(dim))
  const times = []
  let best = -Infinity
  for (let run = 0; run < runs; run += 1) {
    const started = process.hrtime.bigint()
    best = -Infinity
    for (const vector of vectors) {
      const score = cosine(query, vector)
      if (score > best) best = score
    }
    times.push(Number(process.hrtime.bigint() - started) / 1e6)
  }
  return {
    rows, dim, runs,
    p50Ms: round(pct(times, 50)), p95Ms: round(pct(times, 95)), maxMs: round(Math.max(...times)),
    topScore: round(best, 4),
  }
}

async function main() {
  const fixture = loadFixture()
  const config = resolveEmbedConfig(process.env, {})
  if (config.error || !config.enabled) {
    console.log(`SKIP: embedding config unusable (${config.error ?? 'LIFE_EMBED_ENABLED=0'})`)
    process.exitCode = 2
    return
  }
  const embedder = new EmbeddingClient({
    url: config.url, model: config.model, dim: config.dim, timeoutMs: config.timeoutMs,
  })
  const store = buildStore(fixture)
  try {
    try {
      await embedder.embedOne('bench connectivity probe')
    } catch (error) {
      console.log(`SKIP: embedding shim not reachable at ${config.url} (${error?.code ?? error?.message ?? error}).`)
      console.log('Start the local embed shim (bge-small-zh-v1.5, 512-d) and re-run; this benchmark never passes silently.')
      process.exitCode = 2
      return
    }
    const backfill = await backfillEmbeddings(store, {
      client: embedder, limit: fixture.memories.length, batchSize: config.batchSize, now: Date.now,
    })
    if (backfill.failed > 0 || backfill.status !== 'ready') {
      console.log(`SKIP: backfill incomplete (embedded=${backfill.embedded} failed=${backfill.failed} status=${backfill.status})`)
      console.log(JSON.stringify(backfill.errors.slice(0, 3)))
      process.exitCode = 2
      return
    }

    const ftsCore = new LifeCore(store, DeterministicModel)
    const hybridCore = new LifeCore(store, DeterministicModel, { embedder })
    const fts = scoreQueries(fixture, ftsCore)
    const hybrid = await scoreHybrid(fixture, hybridCore)
    const brute = measureBruteForce()

    const label = (result) => Object.fromEntries(
      Object.entries(result.perGroup).map(([group, value]) => [group, `${value.hits}/${value.total}`]),
    )
    const semantic = hybrid.perGroup.semantic ?? { hits: 0, total: 0 }
    const report = {
      meta: {
        fixture: 'tests/fixtures/recall-bench-30.json',
        queries: fixture.queries.length,
        memories: fixture.memories.length,
        model: config.model, dim: config.dim, url: config.url,
        seed: 'in-memory LifeStore, episodes + real shim backfill',
        k: K,
      },
      ftsOnly: { recallAt3: round(fts.recallAt3, 4), groups: label(fts), latencyMs: fts.latencyMs },
      hybrid: { recallAt3: round(hybrid.recallAt3, 4), groups: label(hybrid), latencyMs: hybrid.latencyMs },
      semanticGate: {
        requirement: 'semantic group >= 8/10',
        actual: `${semantic.hits}/${semantic.total}`,
        pass: semantic.hits >= 8,
      },
      regressionGate: {
        requirement: 'hybrid recall@3 >= FTS-only recall@3',
        pass: hybrid.hits >= fts.hits,
      },
      bruteForceCosine: brute,
      hybridDegrades: [...new Set(hybrid.rows.map((row) => row.degrade).filter(Boolean))],
      misses: {
        ftsOnly: fts.rows.filter((row) => !row.hit).map((row) => ({ id: row.id, group: row.group, expected: row.expected, got: row.ids })),
        hybrid: hybrid.rows.filter((row) => !row.hit).map((row) => ({ id: row.id, group: row.group, expected: row.expected, got: row.ids })),
      },
    }
    console.log(JSON.stringify(report, null, 2))
    if (!report.semanticGate.pass || !report.regressionGate.pass) process.exitCode = 1
  } finally {
    store.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
