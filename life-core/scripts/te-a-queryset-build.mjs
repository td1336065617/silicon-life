#!/usr/bin/env node
/**
 * TE-A self-labelled query set builder (v1.0 leftover FR-52: real-DB run).
 *
 * Builds the `querySet` consumed by `runTeA()` from a **read-only copy** of the
 * live life.db (db + `-wal` copied with plain file reads; the live path is
 * never opened by SQLite). Every cue is the episode's own text, so the labels
 * are self-labelled ("原文对自身") — not human annotations.
 *
 * Deterministic sampling:
 *   1. qualifying episodes = live, subject `default`, role user/assistant,
 *      kind not a tool kind, trimmed content length >= 40, substantive (not a
 *      harness boilerplate notice, at least 12 letters/CJK chars);
 *   2. order by created_at DESC, id DESC, keep the most recent `pool` (200);
 *   3. Fisher-Yates shuffle with mulberry32(seed = 20261227), take `count`
 *      (36), emit queries in selection order (`te-a-01` ... `te-a-36`);
 *   4. cue = original text prefix of at most 160 chars (whole text when
 *      shorter); expectedIds = [that episode's id].
 *
 * The same seed + the same source snapshot (sha256 recorded in `meta`) rebuild
 * the same query set. Every query carries `sourceEpisodeId`, so the selection
 * can be audited.
 *
 * Usage:
 *   node scripts/te-a-queryset-build.mjs \
 *     --db ~/.dsh/life/life.db \
 *     --out ../硅基生命-实验记录-v1.0-TE-A-queries.json \
 *     [--snapshot-out /tmp/te-a-snapshot] [--count 36] [--pool 200] \
 *     [--seed 20261227] [--min-chars 40] [--max-cue-chars 160]
 */
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyLiveSnapshot } from '../experiment-te-a.mjs'

export const TE_A_QUERYSET_VERSION = 'te-a-queryset-v1'
export const TE_A_QUERYSET_SEED = 20261227
export const TE_A_QUERYSET_COUNT = 36
export const TE_A_QUERYSET_POOL = 200
export const TE_A_QUERYSET_MIN_CHARS = 40
export const TE_A_QUERYSET_MAX_CUE_CHARS = 160

/** Harness boilerplate / system notices are not "substantive" memory content. */
export const HARNESS_NOTICE_PATTERNS = Object.freeze([
  /^Agent Teams is available in this session\./,
  /^Agent [A-Za-z0-9_-]+ sent a message:/,
  /^Background subagent\b[\s\S]*\bfinished\b/,
  /^\[(?:METER|V4\.1-Flash|DSH|tool|state)\b/i,
  /^You are an AI agent powered by DeepSeek Harness/,
  /^System:/,
])

export const TE_A_QUERYSET_FILTERS = Object.freeze([
  "subject_id = 'default'",
  'deleted = 0',
  "role IN ('user','assistant')",
  "kind NOT LIKE '%tool%'",
  'trimmed length(content) >= 40',
  'not a harness boilerplate notice (HARNESS_NOTICE_PATTERNS)',
  '>= 12 letters/CJK characters',
])

/** Deterministic PRNG, same family as experiment-te-a.mjs pair order. */
export function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function seededShuffle(items, seed) {
  const out = [...items]
  const rng = mulberry32(seed)
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1))
    ;[out[index], out[swap]] = [out[swap], out[index]]
  }
  return out
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function letterCount(text) {
  return (String(text).match(/[A-Za-z\u3400-\u9fff]/g) ?? []).length
}

/** Assess one episode row against the documented filters. */
export function qualifies(row, { minChars = TE_A_QUERYSET_MIN_CHARS } = {}) {
  const content = String(row?.content ?? '').trim()
  if (content.length < minChars) return false
  if (HARNESS_NOTICE_PATTERNS.some((pattern) => pattern.test(content))) return false
  if (letterCount(content) < 12) return false
  return true
}

/** cue = original prefix of at most `maxCueChars` characters. */
export function cueFor(content, maxCueChars = TE_A_QUERYSET_MAX_CUE_CHARS) {
  const trimmed = String(content ?? '').trim()
  return trimmed.length <= maxCueChars ? trimmed : trimmed.slice(0, maxCueChars).trim()
}

function parseArgs(argv) {
  const options = {
    db: join(homedir(), '.dsh', 'life', 'life.db'),
    out: null,
    snapshotOut: null,
    count: TE_A_QUERYSET_COUNT,
    pool: TE_A_QUERYSET_POOL,
    seed: TE_A_QUERYSET_SEED,
    minChars: TE_A_QUERYSET_MIN_CHARS,
    maxCueChars: TE_A_QUERYSET_MAX_CUE_CHARS,
    subject: 'default',
  }
  const aliases = {
    'snapshot-out': 'snapshotOut',
    'min-chars': 'minChars',
    'max-cue-chars': 'maxCueChars',
  }
  for (let index = 2; index < argv.length; index += 1) {
    const key = argv[index]
    const value = argv[index + 1]
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`)
    const rawName = key.slice(2)
    const name = aliases[rawName] ?? rawName
    if (!(name in options)) throw new Error(`unknown option: ${key}`)
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}`)
    options[name] = ['count', 'pool', 'seed', 'minChars', 'maxCueChars'].includes(name) ? Number(value) : value
    index += 1
  }
  if (!options.out) throw new Error('--out is required')
  for (const name of ['count', 'pool', 'seed', 'minChars', 'maxCueChars']) {
    if (!Number.isInteger(options[name]) || options[name] < 0) throw new Error(`--${name} must be a non-negative integer`)
  }
  if (options.count === 0 || options.pool === 0) throw new Error('--count and --pool must be positive')
  return options
}

export async function buildQuerySet(options) {
  const {
    db: dbPath, out, snapshotOut, count, pool, seed, minChars, maxCueChars, subject,
  } = options
  const tempRoot = mkdtempSync(join(tmpdir(), 'life-te-a-qs-'))
  try {
    const copied = copyLiveSnapshot(dbPath, join(tempRoot, 'source'))
    const copiedWalSha256 = existsSync(`${copied.destination}-wal`)
      ? sha256File(`${copied.destination}-wal`) : null
    const snapRoot = snapshotOut ? resolve(snapshotOut) : join(tempRoot, 'snapshot')
    mkdirSync(snapRoot, { recursive: true })
    const snapshotPath = join(snapRoot, 'life.db')
    if (existsSync(snapshotPath)) rmSync(snapshotPath)
    // A clean single-file snapshot (WAL resolved) that runTeA can copy.
    const sourceHandle = new DatabaseSync(copied.destination)
    try {
      sourceHandle.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`)
    } finally {
      sourceHandle.close()
    }
    const snapshot = {
      path: snapshotPath,
      sha256: sha256File(snapshotPath),
      bytes: statSync(snapshotPath).size,
      kept: snapshotOut !== null,
    }

    const db = new DatabaseSync(snapshotPath, { readOnly: true })
    let rows
    try {
      rows = db.prepare(`SELECT id, role, kind, content, created_at FROM episodes
        WHERE deleted = 0 AND subject_id = ? AND role IN ('user','assistant')
          AND kind NOT LIKE '%tool%' AND length(content) >= ?
        ORDER BY created_at DESC, id DESC`).all(subject, minChars)
    } finally {
      db.close()
    }
    const qualifying = rows.filter((row) => qualifies(row, { minChars }))
    const recent = qualifying.slice(0, pool)
    const picked = seededShuffle(recent, seed).slice(0, Math.min(count, recent.length))
    const queries = picked.map((row, index) => {
      const cue = cueFor(row.content, maxCueChars)
      return {
        id: `te-a-${String(index + 1).padStart(2, '0')}`,
        cue,
        expectedIds: [row.id],
        expectedContains: [],
        noAnswer: false,
        sourceEpisodeId: row.id,
        sourceCreatedAt: row.created_at,
        sourceCreatedAtIso: new Date(row.created_at).toISOString(),
        sourceRole: row.role,
        sourceKind: row.kind,
        sourceChars: String(row.content).length,
        cueChars: cue.length,
        cueRule: `原文前 ${maxCueChars} 字（不足则全文）`,
      }
    })
    const result = {
      meta: {
        experiment: 'TE-A',
        querysetVersion: TE_A_QUERYSET_VERSION,
        builtAt: new Date().toISOString(),
        labelRule: '自标注：cue = 该 episode 原文前 160 字，expectedIds = [该 episode id]；非人工标注',
        sampling: {
          seed,
          method: 'qualifying episodes sorted created_at DESC, id DESC → most recent pool → mulberry32 Fisher-Yates shuffle → first count',
          pool,
          count,
          minChars,
          maxCueChars,
          subject,
          qualifyingTotal: qualifying.length,
          recentPool: recent.length,
          selected: queries.length,
        },
        filters: TE_A_QUERYSET_FILTERS,
        source: {
          ...copied.source,
          copiedWal: copied.copiedWal,
          copiedWalSha256,
          copyStable: copied.stable,
          copyAttempts: copied.attempts,
        },
        snapshot,
        env: { node: process.version },
        usage: 'runTeA({ querySet: JSON.parse(readFileSync(...)).queries, dbPath: <snapshot.path> or a copy of it })',
      },
      queries,
    }
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(out, 0o600) } catch { /* platform without chmod */ }
    return result
  } finally {
    if (!snapshotOut) rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function main() {
  const options = parseArgs(process.argv)
  const result = await buildQuerySet(options)
  const { meta } = result
  console.log(JSON.stringify({
    out: options.out,
    queryCount: result.queries.length,
    qualifyingTotal: meta.sampling.qualifyingTotal,
    recentPool: meta.sampling.recentPool,
    seed: meta.sampling.seed,
    sourceSha256: meta.source.sha256Before,
    sourceUnchanged: meta.source.unchanged,
    snapshot: meta.snapshot,
    first3: result.queries.slice(0, 3).map((query) => ({ id: query.id, expected: query.expectedIds, cue: query.cue.slice(0, 60) })),
  }, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
