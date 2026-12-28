#!/usr/bin/env node
/**
 * TE-A tagged-snapshot fixture builder (run B; audit P1-2 follow-up).
 *
 * Run A used the real snapshot as-is, where `context_tags` and `context_vocab`
 * were both empty, so 36/36 ON runs had `contextApplied=false` (`no_tags`) and
 * the ON/OFF difference could only be attributed to the candidate pool / gate
 * chain. Run B needs a snapshot where the context layer actually has something
 * to score, WITHOUT writing to the live database.
 *
 * This script copies a frozen snapshot to a new directory and inserts a
 * deterministic, rule-based set of ACTIVE tags + vocab rows into the copy:
 *
 *   topic:  for each query cue, extract candidate terms (ASCII tokens >= 3
 *           chars + CJK bigrams), keep up to 3 terms that occur in at most 2 of
 *           the 36 cues (specificity), then tag every owner whose content
 *           contains a vocab term (up to 8 topic tags per owner). Vocab gets
 *           one `topic` row per term.
 *   time_band: for every tagged owner, the band of its own `created_at` in
 *           `Asia/Shanghai` (so only items created in the query clock's band —
 *           22:20 -> `evening` — match the query's time_band dim).
 *
 * Owner set = the 36 source episodes + every episode that appears in any
 * query's ON candidate pool (`recall(cue, { candidateLimit: 20 })`). Candidate
 * pools are probed on a SEPARATE read-only copy, so the output snapshot differs
 * from the input only by the `context_tags` / `context_vocab` rows.
 *
 * Fixed rule -> reproducible: no randomness, tag ids = sha256(kind|id|dim|value),
 * same input snapshot + same query set => same rows.
 *
 * Usage:
 *   node scripts/te-a-tag-snapshot.mjs \
 *     --snapshot /tmp/te-a-snapshot-2026-12-27/life.db \
 *     --queries ../硅基生命-实验记录-v1.0-TE-A-queries.json \
 *     --out-dir /tmp/te-a-tagged-snapshot-2026-12-28 \
 *     --manifest ../硅基生命-实验记录-v1.0-TE-A-tagged-tags.json \
 *     --clock 2026-12-27T22:20:00+08:00
 */
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from '../index.mjs'
import { LifeCore } from '../core.mjs'
import { CURRENT_SCHEMA_VERSION } from '../migrations.mjs'
import { DEFAULT_TE_A_PARAMS } from '../experiment-te-a.mjs'

export const TE_A_TAG_VERSION = 'te-a-tag-fixture-v1'
export const TE_A_TAG_TERMS_PER_QUERY = 3
export const TE_A_TAG_MAX_TOPIC_TAGS = 8
export const TE_A_TAG_MAX_CUE_SHARE = 2
export const TE_A_TAG_TZ = 'Asia/Shanghai'

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function sha256Text(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

function asciiWord(value) {
  return /^[a-z0-9_.#/-]+$/i.test(value)
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Same matching rule as context.mjs: whole ASCII token / CJK substring. */
function containsTerm(text, needle) {
  const haystack = String(text ?? '').toLowerCase()
  const term = String(needle ?? '').toLowerCase().trim()
  if (!term) return false
  if (asciiWord(term)) {
    return new RegExp(`(^|[^a-z0-9])${escapeRegExp(term)}([^a-z0-9]|$)`, 'i').test(haystack)
  }
  return haystack.includes(term)
}

/** Candidate cue terms: ASCII tokens (>=3 chars) and CJK bigrams, in order. */
export function cueTerms(cue) {
  const text = String(cue ?? '')
  const lower = text.toLowerCase()
  const found = []
  for (const match of lower.matchAll(/[a-z][a-z0-9_.#/-]{2,}/g)) {
    const term = match[0].replace(/[._#/-]+$/, '')
    if (term.length < 3 || term.length > 24) continue
    if (/^[0-9]+$/.test(term)) continue
    found.push({ term, index: match.index })
  }
  for (const match of text.matchAll(/[\u3400-\u9fff]{2,}/g)) {
    const run = match[0]
    for (let index = 0; index + 1 < run.length; index += 1) {
      found.push({ term: run.slice(index, index + 2), index: match.index + index })
    }
  }
  found.sort((a, b) => a.index - b.index)
  const seen = new Set()
  const out = []
  for (const item of found) {
    if (seen.has(item.term)) continue
    seen.add(item.term)
    out.push(item)
  }
  return out
}

/** Keep the first `maxTerms` terms that are shared by at most `maxShare` cues. */
export function selectTerms(terms, shareByTerm, maxTerms = TE_A_TAG_TERMS_PER_QUERY, maxShare = TE_A_TAG_MAX_CUE_SHARE) {
  const chosen = []
  const push = (term) => {
    if (!chosen.includes(term) && chosen.length < maxTerms) chosen.push(term)
  }
  for (const item of terms) {
    if ((shareByTerm.get(item.term) ?? 0) <= maxShare) push(item.term)
    if (chosen.length >= maxTerms) break
  }
  if (chosen.length < maxTerms) {
    for (const item of terms) {
      push(item.term)
      if (chosen.length >= maxTerms) break
    }
  }
  return chosen
}

export function timeBandLocal(epochMs, tz = TE_A_TAG_TZ) {
  const date = new Date(Number.isFinite(Number(epochMs)) ? Number(epochMs) : 0)
  let hour = date.getUTCHours()
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour: '2-digit', hourCycle: 'h23',
    }).format(date)
    const parsed = Number(String(formatted).slice(0, 2))
    if (Number.isFinite(parsed)) hour = parsed
  } catch { /* fall back to UTC hour */ }
  if (hour >= 5 && hour < 9) return 'morning'
  if (hour >= 9 && hour < 12) return 'forenoon'
  if (hour >= 12 && hour < 18) return 'afternoon'
  if (hour >= 18 && hour < 23) return 'evening'
  return 'late'
}

function tagId(kind, ownerId, dim, value) {
  return `tea-${sha256Text(`${kind}|${ownerId}|${dim}|${value}`).slice(0, 32)}`
}

function parseArgs(argv) {
  const options = {
    snapshot: null,
    queries: null,
    outDir: null,
    manifest: null,
    clock: '2026-12-27T22:20:00+08:00',
    subject: 'default',
  }
  for (let index = 2; index < argv.length; index += 1) {
    const key = argv[index]
    const value = argv[index + 1]
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`)
    const rawName = key.slice(2)
    const name = rawName === 'out-dir' ? 'outDir' : rawName
    if (!(name in options)) throw new Error(`unknown option: ${key}`)
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}`)
    options[name] = value
    index += 1
  }
  for (const name of ['snapshot', 'queries', 'outDir']) {
    if (!options[name]) throw new Error(`--${name} is required`)
  }
  return options
}

function readQueries(filePath) {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  const list = Array.isArray(parsed) ? parsed : parsed.queries
  if (!Array.isArray(list) || list.length === 0) throw new Error('query set JSON must be a non-empty array or { queries: [...] }')
  return list
}

export async function buildTaggedSnapshot(options) {
  const {
    snapshot: snapshotInput, queries: queriesPath, outDir, manifest: manifestPath,
    clock, subject,
  } = options
  const snapshotPath = resolve(snapshotInput)
  const targetDir = resolve(outDir)
  const outputPath = resolve(targetDir, 'life.db')
  if (outputPath === snapshotPath) throw new Error('refusing to overwrite the input snapshot')
  if (!existsSync(snapshotPath)) throw new Error(`snapshot does not exist: ${snapshotPath}`)

  const clockMs = Number.isFinite(Number(clock)) ? Number(clock) : Date.parse(clock)
  if (!Number.isFinite(clockMs) || clockMs <= 0) throw new Error('--clock must be epoch ms or an ISO date')
  const queries = readQueries(queriesPath)

  const beforeSha = sha256File(snapshotPath)
  const beforeStat = statSync(snapshotPath)
  mkdirSync(targetDir, { recursive: true })

  // ---- 1. probe candidate pools on a separate copy (never the output copy) --
  const probePath = resolve(targetDir, '.probe.db')
  if (existsSync(probePath)) rmSync(probePath, { force: true })
  copyFileSync(snapshotPath, probePath)
  const pools = new Map()
  let poolHits = 0
  const allOwners = new Set()
  try {
    const store = new LifeStore(probePath, { backup: false })
    try {
      const core = new LifeCore(store, { name: 'te-a-tag-fixture' }, { now: () => clockMs })
      for (const query of queries) {
        const cue = String(query.cue ?? query.query ?? '').trim()
        const hits = (await core.recall(cue, { candidateLimit: DEFAULT_TE_A_PARAMS.candidateLimit, now: clockMs })) ?? []
        const ids = (Array.isArray(hits) ? hits : []).filter((hit) => hit && hit.id).map((hit) => String(hit.id))
        pools.set(String(query.id), ids)
        poolHits += ids.length
        for (const id of ids) allOwners.add(id)
      }
    } finally {
      try { store.close() } catch { /* temp probe */ }
    }
  } finally {
    for (const leftover of [probePath, `${probePath}-wal`, `${probePath}-shm`]) {
      if (existsSync(leftover)) rmSync(leftover, { force: true })
    }
  }
  const sourceIds = queries.map((query) => String(query.expectedIds?.[0] ?? query.sourceEpisodeId ?? '')).filter(Boolean)
  for (const id of sourceIds) allOwners.add(id)

  // ---- 2. vocab + tag plan (pure, computed before writing) ------------------
  const termLists = queries.map((query) => cueTerms(query.cue ?? query.query ?? ''))
  const shareByTerm = new Map()
  for (const terms of termLists) {
    for (const term of new Set(terms.map((item) => item.term))) {
      shareByTerm.set(term, (shareByTerm.get(term) ?? 0) + 1)
    }
  }
  const selectedByQuery = queries.map((query, index) => ({
    queryId: String(query.id),
    sourceEpisodeId: sourceIds[index] ?? null,
    terms: selectTerms(termLists[index], shareByTerm),
  }))
  const vocabValues = [...new Set(selectedByQuery.flatMap((item) => item.terms))].sort((a, b) => b.length - a.length || a.localeCompare(b))

  // ---- 3. write tags into a fresh copy, then VACUUM INTO one clean file -----
  const workPath = resolve(targetDir, '.tagged-work.db')
  for (const leftover of [workPath, `${workPath}-wal`, `${workPath}-shm`, outputPath]) {
    if (existsSync(leftover)) rmSync(leftover, { force: true })
  }
  copyFileSync(snapshotPath, workPath)
  const manifest = {
    meta: {
      experiment: 'TE-A',
      fixture: TE_A_TAG_VERSION,
      builtAt: new Date().toISOString(),
      purpose: 'run B：在 /tmp 快照副本上注入确定性 active 标签（context_tags/context_vocab），不改真实库',
      rules: [
        `topic：每条 query 的 cue 抽 ASCII token(>=3) 与 CJK 二元组，保留全 36 条 cue 中出现 ≤${TE_A_TAG_MAX_CUE_SHARE} 次的前 ${TE_A_TAG_TERMS_PER_QUERY} 个词作 vocab；owner 内容命中 vocab 词即打 topic 标签（每个 owner ≤${TE_A_TAG_MAX_TOPIC_TAGS} 个）`,
        'time_band：每个被打标签的 owner 按其自身 created_at 在 Asia/Shanghai 的时段打 1 个标签（查询时钟 22:20 → evening）',
        `owner 集合 = 36 个源 episode + 任一 query 的 ON 候选池（candidateLimit=${DEFAULT_TE_A_PARAMS.candidateLimit}）里的全部 episode`,
        '标签 source=rule、confidence=1、state=active；无随机性；tag id = sha256(kind|ownerId|dim|value)',
      ],
      clock: clockMs,
      tz: TE_A_TAG_TZ,
      subject,
      termsPerQuery: TE_A_TAG_TERMS_PER_QUERY,
      maxTopicTagsPerOwner: TE_A_TAG_MAX_TOPIC_TAGS,
      maxCueShare: TE_A_TAG_MAX_CUE_SHARE,
    },
    queries: selectedByQuery,
    vocab: { count: vocabValues.length, values: vocabValues },
    tags: { total: 0, byDim: {}, bySource: {}, ownersTagged: 0, ownersScanned: 0, ownersSkippedNoTerm: 0 },
    candidatePool: { queries: queries.length, hits: poolHits, uniqueOwners: allOwners.size },
    snapshot: {
      input: snapshotPath,
      sha256Before: beforeSha,
      bytesBefore: beforeStat.size,
    },
  }

  let store = null
  try {
    store = new LifeStore(workPath, { backup: false })
    const db = store.db
    const insertVocab = db.prepare(`INSERT OR IGNORE INTO context_vocab
      (subject_id, dim, value, aliases_json, weight_multiplier, created_at, updated_at)
      VALUES (?, 'topic', ?, '[]', 1.0, ?, ?)`)
    const insertTag = db.prepare(`INSERT OR IGNORE INTO context_tags
      (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
      VALUES (?, ?, 'episode', ?, ?, ?, 'rule', 1.0, 'active', ?, ?)`)
    const getEpisode = db.prepare('SELECT id, content, created_at FROM episodes WHERE id = ?')
    for (const value of vocabValues) insertVocab.run(subject, value, clockMs, clockMs)

    const byDim = {}
    let tagTotal = 0
    let ownersTagged = 0
    let ownersSkipped = 0
    for (const ownerId of [...allOwners].sort()) {
      const row = getEpisode.get(ownerId)
      if (!row) continue
      const content = String(row.content ?? '')
      const isSource = sourceIds.includes(ownerId)
      const matched = vocabValues
        .filter((term) => containsTerm(content, term))
        .sort((a, b) => b.length - a.length || a.localeCompare(b))
        .slice(0, TE_A_TAG_MAX_TOPIC_TAGS)
      if (matched.length === 0 && !isSource) {
        ownersSkipped += 1
        continue
      }
      const tags = matched.map((term) => ({ dim: 'topic', value: term }))
      tags.push({ dim: 'time_band', value: timeBandLocal(Number(row.created_at), TE_A_TAG_TZ) })
      for (const tag of tags) {
        const result = insertTag.run(tagId('episode', ownerId, tag.dim, tag.value), subject, ownerId, tag.dim, tag.value, clockMs, clockMs)
        if (result.changes === 1) {
          tagTotal += 1
          byDim[tag.dim] = (byDim[tag.dim] ?? 0) + 1
        }
      }
      ownersTagged += 1
    }
    manifest.tags = {
      total: tagTotal,
      byDim,
      bySource: { rule: tagTotal },
      ownersTagged,
      ownersScanned: allOwners.size,
      ownersSkippedNoTerm: ownersSkipped,
      states: { active: tagTotal },
    }
    manifest.tags.activeRows = tagTotal
    db.exec(`VACUUM INTO '${outputPath.replace(/'/g, "''")}'`)
  } finally {
    if (store) { try { store.close() } catch { /* temp copy only */ } }
    for (const leftover of [workPath, `${workPath}-wal`, `${workPath}-shm`]) {
      if (existsSync(leftover)) rmSync(leftover, { force: true })
    }
  }

  const afterSha = sha256File(snapshotPath)
  const afterStat = statSync(snapshotPath)
  manifest.snapshot = {
    input: snapshotPath,
    sha256Before: beforeSha,
    sha256After: afterSha,
    bytesBefore: beforeStat.size,
    bytesAfter: afterStat.size,
    unchanged: afterSha === beforeSha && afterStat.mtimeMs === beforeStat.mtimeMs,
    output: outputPath,
    outputSha256: sha256File(outputPath),
    outputBytes: statSync(outputPath).size,
    schemaVersion: CURRENT_SCHEMA_VERSION,
  }

  // Self-check on the output file (read-only): rows actually landed.
  const check = new DatabaseSync(outputPath, { readOnly: true })
  try {
    manifest.tags.outputRows = check.prepare('SELECT COUNT(*) AS n FROM context_tags').get().n
    manifest.tags.outputActiveRows = check.prepare("SELECT COUNT(*) AS n FROM context_tags WHERE state = 'active'").get().n
    manifest.vocab.outputRows = check.prepare('SELECT COUNT(*) AS n FROM context_vocab').get().n
    manifest.tags.byDimOutput = Object.fromEntries(check.prepare('SELECT dim, COUNT(*) AS n FROM context_tags GROUP BY dim ORDER BY dim').all()
      .map((row) => [row.dim, row.n]))
    manifest.tags.ownersOutput = check.prepare('SELECT COUNT(DISTINCT owner_id) AS n FROM context_tags').get().n
  } finally {
    check.close()
  }

  if (manifestPath) {
    const target = resolve(manifestPath)
    writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(target, 0o600) } catch { /* platform without chmod */ }
    manifest.manifestPath = target
  }
  return manifest
}

async function main() {
  const options = parseArgs(process.argv)
  const manifest = await buildTaggedSnapshot(options)
  console.log(JSON.stringify({
    outDir: options.outDir,
    snapshot: manifest.snapshot,
    tags: manifest.tags,
    vocab: { count: manifest.vocab.count },
    candidatePool: manifest.candidatePool,
    manifestPath: manifest.manifestPath ?? null,
    queries: manifest.queries.map((item) => ({ id: item.queryId, terms: item.terms })),
  }, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
