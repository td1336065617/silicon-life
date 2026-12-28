/**
 * FR-60 §3.7 — "record only" red line: no recall / injection / authorization
 * path reads habit_patterns; habit writes never touch canonical tables; the
 * hybrid/context scoring constants and a real recall golden are byte-identical
 * whether the habit engine has rows or not.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import { habitHandler, habitId } from './habit-strength.mjs'
import { SCORING_HYBRID_V1 } from './hybrid-retrieval.mjs'
import { SCORING_CONTEXT_V1, CONTEXT_VERSION } from './context.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()

test('no recall / injection / authorization path reads habit_patterns', () => {
  // Design v2.0 §3.7 forbidden list (verbatim) + every other `process-*.mjs`
  // below. `process-runner.mjs` only registers handlers (asserted separately);
  // `process-privacy.mjs` reads habit ids ONLY for the `process_purge`
  // governance tombstone + delete (explicitly allowlisted, asserted below).
  const forbidden = [
    'core.mjs', 'trust-gate.mjs', 'hybrid-retrieval.mjs', 'budget.mjs', 'egress-coverage.mjs',
    'recall-reconstruct.mjs', 'recall-trace.mjs', 'usage-signal.mjs', 'self-state-window.mjs',
    'relationship-service.mjs', 'wake-scheduler.mjs', 'heartbeat.mjs', 'diary-policy.mjs',
    'graph-extraction.mjs', 'documents.mjs', 'context.mjs',
  ]
  for (const file of forbidden) {
    const text = readFileSync(join(HERE, file), 'utf8')
    assert.equal(text.includes('habit_patterns'), false, `${file} must not read habit_patterns`)
    assert.equal(text.includes('habit-strength'), false, `${file} must not import the habit module`)
  }
  // Every `process-*.mjs` except the handler registry and the purge-governance
  // reader is forbidden too (process-sentiment / -metacognition / -narrative /
  // -privacy must never feed habits into inference or ranking).
  const topLevel = readdirSync(HERE).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
  for (const file of topLevel.filter((name) => /^process-.*\.mjs$/.test(name))) {
    // v2.1: `process-registry.mjs` is declaration-only (input names + the
    // habit per-day budget constant); it reads no table (asserted below).
    if (file === 'process-runner.mjs' || file === 'process-privacy.mjs' || file === 'process-registry.mjs') continue
    const text = readFileSync(join(HERE, file), 'utf8')
    assert.equal(text.includes('habit_patterns'), false, `${file} must not read habit_patterns`)
    assert.equal(text.includes('habit-strength'), false, `${file} must not import the habit module`)
  }
  const runner = readFileSync(join(HERE, 'process-runner.mjs'), 'utf8')
  assert.equal(runner.includes('habit_patterns'), false, 'process-runner only registers the habit handler')
  // The registry only DECLARES the habit input and imports the per-day budget
  // constant; it must never query a table or import the store.
  const registry = readFileSync(join(HERE, 'process-registry.mjs'), 'utf8')
  assert.equal(/SELECT\s|db\.prepare|FROM\s+habit_patterns|from\s+['"]\.\/index\.mjs['"]/.test(registry), false,
    'process-registry must stay pure data + validation')

  // Allowed readers (design §3.7 "允许读"): display / management / governance
  // only. Every top-level module that mentions habit_patterns must be listed
  // here with its reason, so a new reader cannot appear silently.
  const allowedReaders = new Map([
    ['habit-strength.mjs', 'shadow habit engine (read/write owner)'],
    ['index.mjs', 'store APIs, export/import, evidence-detach propagation'],
    ['observability.mjs', 'owner-facing summary (safe projection)'],
    ['ui.mjs', '3210 owner endpoints / page (safe projection)'],
    ['migrations.mjs', 'schema table list'],
    ['delete-inventory.mjs', 'full-subject delete table list'],
    ['restore-package.mjs', 'restore package table list'],
    ['governance-chain-export.mjs', 'governance chain export table list'],
    ['import-preview.mjs', 'owner import preview counts existing rows'],
    ['cli.mjs', 'habits-noise CLI (dry-run read / apply delete)'],
    ['habit-noise.mjs', 'tombstone-first noise cleanup helper'],
    ['process-privacy.mjs', 'purge governance ONLY: process_purge tombstone ids + DELETE'],
    // v2.1.0: FR-64 hint selector (called only by process-workspace; never by
    // recall/injection) and the declaration-only process registry.
    ['habit-hint.mjs', 'FR-64 hint selector: read-only, guard/trust-gate filtered, workspace-only'],
    ['process-registry.mjs', 'declarative registry: habit input name + per-day budget constant only'],
  ])
  for (const file of topLevel) {
    const text = readFileSync(join(HERE, file), 'utf8')
    if (!text.includes('habit_patterns')) continue
    assert.ok(allowedReaders.has(file), `${file} reads habit_patterns but is not in the allowed-reader list`)
  }
  // process-privacy is a purge-governance reader only: it may select rows for
  // tombstone ids and delete the subject's rows; it must not project, rank or
  // expose cue/action/strength.
  const privacy = readFileSync(join(HERE, 'process-privacy.mjs'), 'utf8')
  assert.ok(privacy.includes("SELECT * FROM habit_patterns WHERE subject_id = ?"), 'purge reads ids for tombstones')
  assert.ok(privacy.includes("DELETE FROM habit_patterns WHERE subject_id = ?"), 'purge deletes habit rows')
  for (const leak of ['habitRowSummary', 'listHabitPatterns', 'habit-strength', 'evidenceState', 'guardTouched']) {
    assert.equal(privacy.includes(leak), false, `process-privacy must not use ${leak}`)
  }
  // capture.js may only register the habit handler (plus its existing retention
  // housekeeping); it must not use any habit read API.
  const capture = readFileSync(join(HERE, '..', 'dsh-life-bundle', 'capture.js'), 'utf8')
  assert.ok(capture.includes('habitHandler'), 'capture registers the habit handler')
  for (const reader of ['listHabitPatterns', 'getHabitPattern', 'habitRowSummary', 'habit-strength.mjs']) {
    if (reader === 'habit-strength.mjs') continue
    assert.equal(capture.includes(reader), false, `capture.js must not call ${reader}`)
  }
  assert.ok(capture.includes('pruneGrouped(\'habit_patterns\''), 'capture.js only prunes habit rows by retention')
})

test('scoring constants do not mention habits and remain the v1 constants', () => {
  assert.equal(JSON.stringify(SCORING_HYBRID_V1).includes('habit'), false)
  assert.equal(JSON.stringify(SCORING_CONTEXT_V1).includes('habit'), false)
  assert.equal(CONTEXT_VERSION, 'context-v1')
  assert.equal(SCORING_HYBRID_V1.rrfK, 60)
})

test('golden: habits on vs off, recall hits and trace rows are byte-identical', async () => {
  async function run(withHabits) {
    const store = new LifeStore(':memory:')
    try {
      store.addSubject('s1', 'test')
      store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid promise', createdAt: NOW })
      if (withHabits) {
        store.upsertHabitPattern({
          id: habitId('s1', 'orchid', 'promise'), subjectId: 's1', cue: 'orchid', action: 'promise',
          strength: 0.9, useCount: 9, successCount: 9,
        })
      }
      const core = new LifeCore(store, DeterministicModel, { now: () => NOW })
      await core.encodeEpisode('e1')
      await core.consolidate('s1')
      const hits = core.recall('orchid', { sessionId: 'sess1', turnId: 't1' })
      const traces = store.db.prepare('SELECT * FROM recall_traces ORDER BY id').all()
      return JSON.stringify({ hits, traces })
    } finally { store.close() }
  }
  assert.equal(await run(true), await run(false))
})

test('habit writes never touch memory_entries / context_tags / recall_guards / authorization', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-redline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  const counts = () => ({
    memoryEntries: store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n,
    contextTags: store.db.prepare('SELECT COUNT(*) AS n FROM context_tags').get().n,
    recallGuards: store.db.prepare('SELECT COUNT(*) AS n FROM recall_guards').get().n,
  })
  const before = counts()
  const lease = { held: true, epoch: 1, assertHeld() {}, commit(key, fn) { return { ok: true, duplicate: false, result: fn(), commitKey: key } } }
  const run = (now, bucket) => runProcess({
    store, root: dir, env: {}, clock: () => now, subjectId: 'default', process: 'habit', trigger: 'timer', bucket, handler: habitHandler, lease,
  })
  run(NOW, 'b1')
  // wide-enough window so the 3-episode cohort passes PR-1 (15 rows total)
  const rows = [
    ['每天早上一杯咖啡', '散步'],
    ['下午又来一杯咖啡', '散步'],
    ['咖啡很重要', '散步'],
  ]
  rows.forEach(([u, a], i) => {
    const at = NOW + 1000 + i * 1000
    store.appendEpisode({ id: `h-u${i}`, subjectId: 'default', sessionId: 's1', turnId: `t-${i}`, role: 'user', content: u, createdAt: at })
    store.appendEpisode({ id: `h-a${i}`, subjectId: 'default', sessionId: 's1', turnId: `t-${i}`, role: 'assistant', content: a, createdAt: at + 400 })
  })
  for (let i = 0; i < 12; i += 1) {
    const at = NOW + 10000 + i * 1000
    store.appendEpisode({ id: `h-p${i}`, subjectId: 'default', sessionId: 's1', turnId: `t-p${i}`, role: 'user', content: `zzq${i}`, createdAt: at })
    store.appendEpisode({ id: `h-q${i}`, subjectId: 'default', sessionId: 's1', turnId: `t-p${i}`, role: 'assistant', content: `wwk${i}`, createdAt: at + 400 })
  }
  const outcome = run(NOW + 60000, 'b2')
  assert.equal(outcome.status, 'succeeded')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM habit_patterns').get().n, 1)
  assert.deepEqual(counts(), before)
})
