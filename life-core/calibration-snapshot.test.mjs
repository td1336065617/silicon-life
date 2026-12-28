import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./scripts/calibration-snapshot.mjs', import.meta.url))
// 2026-12-28 16:42 Asia/Shanghai → 当日 = 2026-12-28，日界 2026-12-27T16:00Z。
const NOW_ISO = '2026-12-28T08:42:00.000Z'
const NOW = Date.parse(NOW_ISO)
const DAY_START = Date.parse('2026-12-27T16:00:00.000Z')

function runSnapshot(dbPath, extraArgs = []) {
  return execFileSync(process.execPath, [SCRIPT, dbPath, '--json', '--now', NOW_ISO, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  })
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function makeFixture(dir) {
  const path = join(dir, 'fixture.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE episodes (id TEXT PRIMARY KEY, created_at INTEGER);
    CREATE TABLE recall_traces (
      id TEXT PRIMARY KEY, turn_id TEXT, created_at INTEGER, trace_json TEXT, latency_ms INTEGER, reason TEXT
    );
    CREATE TABLE process_runs (
      id TEXT PRIMARY KEY, process TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE process_queue (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE habit_patterns (
      id TEXT PRIMARY KEY, cue TEXT NOT NULL, action TEXT NOT NULL, strength REAL NOT NULL,
      use_count INTEGER NOT NULL, success_count INTEGER NOT NULL, failure_count INTEGER NOT NULL,
      corrected_count INTEGER NOT NULL
    );
    CREATE TABLE affect_markers (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, intensity REAL NOT NULL, half_life_hours REAL NOT NULL,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE self_state_versions (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
      layer TEXT NOT NULL, source TEXT
    );
    CREATE TABLE sleep_runs (
      run_id TEXT PRIMARY KEY, status TEXT NOT NULL, run_key TEXT, window_start INTEGER, window_end INTEGER,
      started_at INTEGER NOT NULL, finished_at INTEGER, model_attempts_json TEXT, budget_json TEXT, error TEXT
    );
    CREATE TABLE wake_events (id TEXT PRIMARY KEY, source TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE relations (id TEXT PRIMARY KEY);
    CREATE TABLE relation_evidence (id TEXT PRIMARY KEY);
    CREATE TABLE relationships (id TEXT PRIMARY KEY);
    CREATE TABLE relationship_evidence (id TEXT PRIMARY KEY);
    CREATE TABLE episode_corrections (id TEXT PRIMARY KEY);
    CREATE TABLE embeddings (id TEXT PRIMARY KEY);
    CREATE TABLE embedding_meta (
      id INTEGER PRIMARY KEY, model_id TEXT, dim INTEGER, status TEXT, total_rows INTEGER,
      embedded_rows INTEGER, last_error TEXT, updated_at INTEGER
    );
    CREATE TABLE diary_entries (id TEXT PRIMARY KEY);
    CREATE TABLE reflections (id TEXT PRIMARY KEY);
    CREATE TABLE memory_entries (id TEXT PRIMARY KEY);
    CREATE TABLE context_tags (id TEXT PRIMARY KEY);
    CREATE TABLE audit_log (id TEXT PRIMARY KEY);
  `)

  db.prepare('INSERT INTO episodes (id, created_at) VALUES (?, ?)').run('e1', NOW)
  db.prepare('INSERT INTO diary_entries (id) VALUES (?)').run('d1')
  db.prepare('INSERT INTO reflections (id) VALUES (?)').run('r1')
  db.prepare('INSERT INTO audit_log (id) VALUES (?)').run('a1')
  db.prepare('INSERT INTO relations (id) VALUES (?)').run('rel1')
  db.prepare('INSERT INTO relation_evidence (id) VALUES (?)').run('re1')
  db.prepare('INSERT INTO relation_evidence (id) VALUES (?)').run('re2')
  db.prepare('INSERT INTO relationships (id) VALUES (?)').run('rs1')
  db.prepare('INSERT INTO relationship_evidence (id) VALUES (?)').run('rse1')
  db.prepare('INSERT INTO relationship_evidence (id) VALUES (?)').run('rse2')
  db.prepare('INSERT INTO relationship_evidence (id) VALUES (?)').run('rse3')
  db.prepare('INSERT INTO episode_corrections (id) VALUES (?)').run('ec1')
  db.prepare('INSERT INTO embeddings (id) VALUES (?)').run('emb1')
  db.prepare('INSERT INTO embeddings (id) VALUES (?)').run('emb2')
  db.prepare(
    'INSERT INTO embedding_meta (id, model_id, dim, status, total_rows, embedded_rows, last_error, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)',
  ).run('bge-small-zh-v1.5', 512, 'disabled', 0, 0, null, 1)

  // recall_traces：今日 2（1 条 usage_signal 非空 + 1 条 null、含 correction 字样），昨日 2。
  const insertTrace = db.prepare(
    'INSERT INTO recall_traces (id, turn_id, created_at, trace_json, latency_ms, reason) VALUES (?, ?, ?, ?, ?, ?)',
  )
  insertTrace.run(
    'rt1',
    'turn-1',
    NOW - 3600_000,
    JSON.stringify({
      traceVersion: 5,
      usage_signal: { tokens: ['x'], overlap: 1, system_checked: true },
    }),
    12,
    'ok',
  )
  insertTrace.run(
    'rt2',
    'turn-2',
    NOW - 7200_000,
    JSON.stringify({ traceVersion: 4, usage_signal: null, note: 'correction-pending' }),
    20,
    'ok',
  )
  insertTrace.run('rt3', 'turn-3', NOW - 30 * 3600_000, 'not-json', null, 'error')
  insertTrace.run('rt4', 'turn-4', DAY_START - 1000, null, null, 'error')

  // process_runs：今日 3（时长 1000/0/3000），昨日 1；sentiment 2、habit 1、relationship 1。
  const insertRun = db.prepare(
    'INSERT INTO process_runs (id, process, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?)',
  )
  insertRun.run('p1', 'sentiment', 'succeeded', NOW - 10_000, NOW - 9_000)
  insertRun.run('p2', 'habit', 'succeeded', NOW - 20_000, NOW - 20_000)
  insertRun.run('p3', 'relationship', 'failed', NOW - 30_000, NOW - 27_000)
  insertRun.run('p4', 'sentiment', 'succeeded', DAY_START - 3600_000, DAY_START - 3600_000 + 500)
  db.prepare('INSERT INTO process_queue (id, status) VALUES (?, ?)').run('q1', 'pending')
  db.prepare('INSERT INTO process_queue (id, status) VALUES (?, ?)').run('q2', 'done')

  const insertHabit = db.prepare(
    'INSERT INTO habit_patterns (id, cue, action, strength, use_count, success_count, failure_count, corrected_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  insertHabit.run('h1', '咖啡', '散步', 0.5, 3, 2, 1, 0)
  insertHabit.run('h2', 'tea', 'walk', 0.7, 5, 4, 1, 1)

  const insertAffect = db.prepare(
    'INSERT INTO affect_markers (id, kind, intensity, half_life_hours, expires_at, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  insertAffect.run('af1', 'frustration', 0.9, 12, NOW + 3600_000, NOW - 1000, 'active')
  insertAffect.run('af2', 'worry', 0.35, 12, NOW - 1000, NOW - 2000, 'active')
  insertAffect.run('af3', 'frustration', 0.5, 12, NOW + 7200_000, NOW - 500, 'active')

  const insertState = db.prepare(
    'INSERT INTO self_state_versions (id, version, text, created_at, layer, source) VALUES (?, ?, ?, ?, ?, ?)',
  )
  insertState.run('ss1', 1, 'abc', NOW - 2000, 'fast', 'process:sentiment')
  insertState.run('ss2', 2, 'abcdef', NOW - 1000, 'fast', 'process:sentiment')
  insertState.run('ss3', 1, 'narr', NOW - 4000, 'narrative', null)
  insertState.run('ss4', 2, '0123456789', NOW - 3000, 'slow', 'process:narrative')
  insertState.run('ss5', 1, 'm', NOW - 5000, 'mid', 'process:metacognition')

  db.prepare(
    `INSERT INTO sleep_runs (run_id, status, run_key, window_start, window_end, started_at, finished_at, model_attempts_json, budget_json, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    's1',
    'succeeded',
    'default:2026-12-27:nightly',
    0,
    123,
    NOW - 100_000,
    NOW - 90_000,
    JSON.stringify([{ attempt: 1, ok: true }]),
    JSON.stringify({ used: { calls: 1 } }),
    null,
  )

  const insertWake = db.prepare('INSERT INTO wake_events (id, source, created_at) VALUES (?, ?, ?)')
  insertWake.run('w1', 'pre-step', NOW - 1000)
  insertWake.run('w2', 'heartbeat', NOW - 2000)
  insertWake.run('w3', 'pre-step', DAY_START - 1000)

  db.close()
  return path
}

test('collectCalibrationSnapshot outputs C1–C17 values deterministically and leaves the db byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibration-snapshot-test-'))
  try {
    const dbPath = makeFixture(dir)
    const before = sha256(dbPath)
    const first = runSnapshot(dbPath)
    const second = runSnapshot(dbPath)
    const after = sha256(dbPath)

    assert.equal(after, before, 'db sha256 must be unchanged')
    assert.equal(existsSync(`${dbPath}-wal`), false, 'must not create -wal')
    assert.equal(existsSync(`${dbPath}-shm`), false, 'must not create -shm')
    assert.equal(second, first, 'same input + same --now => byte-identical output')

    const snapshot = JSON.parse(first)
    assert.equal(snapshot.format, 'calibration-snapshot-v1')
    assert.equal(snapshot.day, '2026-12-28')
    assert.equal(snapshot.timezone, 'Asia/Shanghai')

    // C1/C2
    assert.equal(snapshot.C01_C02.recall_traces_total, 4)
    assert.equal(snapshot.C01_C02.usage_signal_nonnull, 1)
    assert.deepEqual(snapshot.C01_C02.recall_traces_by_day, { '2026-12-27': 2, '2026-12-28': 2 })
    assert.deepEqual(snapshot.C01_C02.usage_signal_by_day, { '2026-12-28': 1 })

    // C3/C4/C5（未过期=expires_at > now：af1/af3；最近 3 条不输出 cause/原文）
    assert.equal(snapshot.C03_C04_C05.affect_markers_total, 3)
    assert.deepEqual(snapshot.C03_C04_C05.by_kind, { frustration: 2, worry: 1 })
    assert.equal(snapshot.C03_C04_C05.not_expired, 2)
    assert.equal(snapshot.C03_C04_C05.expired, 1)
    assert.equal(snapshot.C03_C04_C05.recent.length, 3)
    assert.deepEqual(Object.keys(snapshot.C03_C04_C05.recent[0]).sort(), [
      'created_at', 'expires_at', 'half_life_hours', 'intensity', 'kind',
    ])
    assert.equal(snapshot.C03_C04_C05.recent[0].kind, 'frustration')
    assert.equal(snapshot.C03_C04_C05.recent[0].intensity, 0.5)

    // C6
    assert.equal(snapshot.C06.self_state_versions_total, 5)
    assert.deepEqual(snapshot.C06.by_layer.fast, {
      version: 2, text_length: 6, created_at: NOW - 1000, source: 'process:sentiment',
    })
    assert.equal(snapshot.C06.by_layer.mid.version, 1)
    assert.equal(snapshot.C06.by_layer.slow.text_length, 10)

    // C7/C8
    assert.equal(snapshot.C07_C08.relations, 1)
    assert.equal(snapshot.C07_C08.relation_evidence, 2)
    assert.equal(snapshot.C07_C08.relationships, 1)
    assert.equal(snapshot.C07_C08.relationship_evidence, 3)
    assert.deepEqual(snapshot.C07_C08.process_runs_by_process_status, {
      habit: { succeeded: 1 },
      relationship: { failed: 1 },
      sentiment: { succeeded: 2 },
    })

    // C9/C10：只应有 7 个字段（cue/action 是仅有的文本），无 result/evidence 原文
    assert.equal(snapshot.C09_C10.habit_patterns_count, 2)
    assert.equal(snapshot.C09_C10.rows.length, 2)
    for (const row of snapshot.C09_C10.rows) {
      assert.deepEqual(Object.keys(row).sort(), [
        'action', 'corrected_count', 'cue', 'failure_count', 'strength', 'success_count', 'use_count',
      ])
    }
    // ORDER BY cue：'tea' < '咖啡'（按码点），行顺序确定、与插入顺序无关
    assert.deepEqual(snapshot.C09_C10.rows[0], {
      cue: 'tea', action: 'walk', strength: 0.7, use_count: 5, success_count: 4, failure_count: 1, corrected_count: 1,
    })
    assert.deepEqual(snapshot.C09_C10.rows[1], {
      cue: '咖啡', action: '散步', strength: 0.5, use_count: 3, success_count: 2, failure_count: 1, corrected_count: 0,
    })

    // C11
    assert.deepEqual(snapshot.C11.process_runs_by_process, { habit: 1, relationship: 1, sentiment: 2 })
    assert.equal(snapshot.C11.today_run_count, 3)
    assert.equal(snapshot.C11.duration_sample_count, 4)
    assert.equal(snapshot.C11.p95_duration_ms, 3000)
    assert.equal(snapshot.C11.zero_duration_count, 1)
    assert.equal(snapshot.C11.recent_durations.length, 4)
    assert.equal(snapshot.C11.recent_durations[0].duration_ms, 1000)
    assert.deepEqual(snapshot.C11.process_queue_by_status, { done: 1, pending: 1 })

    // C12
    assert.equal(snapshot.C12.wake_events_total, 3)
    assert.equal(snapshot.C12.today_count, 2)
    assert.deepEqual(snapshot.C12.by_source, { heartbeat: 1, 'pre-step': 2 })

    // C13/C14
    assert.equal(snapshot.C13_C14.sleep_runs_count, 1)
    assert.deepEqual(snapshot.C13_C14.latest, {
      status: 'succeeded',
      run_key: 'default:2026-12-27:nightly',
      window_start: 0,
      window_end: 123,
      attempts: [{ attempt: 1, ok: true }],
      budget: { used: { calls: 1 } },
      created_at: NOW - 100_000,
      finished_at: NOW - 90_000,
      error: null,
    })

    // C15
    assert.equal(snapshot.C15.slow_count, 1)
    assert.equal(snapshot.C15.latest_created_at, NOW - 3000)
    assert.equal(snapshot.C15.latest_version, 2)

    // C16
    assert.equal(snapshot.C16.episode_corrections_count, 1)
    assert.equal(snapshot.C16.recall_traces_with_correction, 1)
    assert.equal(snapshot.C16.mid_versions_count, 1)
    assert.equal(snapshot.C16.metacognition_runs, 0)

    // C17
    assert.equal(snapshot.C17.embeddings_count, 2)
    assert.deepEqual(snapshot.C17.embedding_meta, {
      status: 'disabled', model_id: 'bge-small-zh-v1.5', dim: 512, total_rows: 0, embedded_rows: 0,
      last_error: null, updated_at: 1,
    })

    // 其它
    assert.equal(snapshot.other.episodes, 1)
    assert.equal(snapshot.other.diary_entries, 1)
    assert.equal(snapshot.other.reflections, 1)
    assert.equal(snapshot.other.memory_entries, 0)
    assert.equal(snapshot.other.context_tags, 0)
    assert.equal(snapshot.other.audit_log, 1)
    assert.deepEqual(snapshot.other.latest_recall_trace, {
      turn_id: 'turn-1', created_at: NOW - 3600_000, trace_version: 5, latency_ms: 12, reason: 'ok',
    })
    assert.deepEqual(snapshot.other.recall_trace_versions, { 4: 1, 5: 1, null: 2 })

    // 默认文本输出：按分组标题输出且不崩
    const text = execFileSync(process.execPath, [SCRIPT, dbPath, '--now', NOW_ISO], {
      encoding: 'utf8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    })
    assert.match(text, /calibration-snapshot calibration-snapshot-v1 · 2026-12-28/)
    assert.match(text, /\[C01_C02\]/)
    assert.match(text, /recall_traces_total: 4/)
    assert.match(text, /\[C17\]/)
    assert.equal(sha256(dbPath), before, 'text mode must also leave the db untouched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing tables or columns yield null fields instead of crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibration-snapshot-missing-'))
  try {
    // 1) 空库（只有一张占位表，没有任何被测表）
    const emptyPath = join(dir, 'empty.db')
    const empty = new DatabaseSync(emptyPath)
    empty.exec('CREATE TABLE placeholder (id INTEGER); DROP TABLE placeholder;')
    empty.close()
    const emptySnapshot = JSON.parse(runSnapshot(emptyPath))
    assert.equal(emptySnapshot.C01_C02.recall_traces_total, null)
    assert.equal(emptySnapshot.C01_C02.usage_signal_nonnull, null)
    assert.equal(emptySnapshot.C01_C02.recall_traces_by_day, null)
    assert.equal(emptySnapshot.C03_C04_C05.affect_markers_total, null)
    assert.equal(emptySnapshot.C03_C04_C05.recent, null)
    assert.equal(emptySnapshot.C06.by_layer, null)
    assert.equal(emptySnapshot.C07_C08.relations, null)
    assert.equal(emptySnapshot.C09_C10.habit_patterns_count, null)
    assert.equal(emptySnapshot.C09_C10.rows, null)
    assert.equal(emptySnapshot.C11.today_run_count, null)
    assert.equal(emptySnapshot.C11.p95_duration_ms, null)
    assert.equal(emptySnapshot.C12.by_source, null)
    assert.equal(emptySnapshot.C13_C14.latest, null)
    assert.equal(emptySnapshot.C15.latest_created_at, null)
    assert.equal(emptySnapshot.C16.episode_corrections_count, null)
    assert.equal(emptySnapshot.C17.embedding_meta, null)
    assert.equal(emptySnapshot.other.latest_recall_trace, null)

    // 2) 列缺失：recall_traces 无 trace_json、habit_patterns 无 cue 列
    const partialPath = join(dir, 'partial.db')
    const partial = new DatabaseSync(partialPath)
    partial.exec(`
      CREATE TABLE recall_traces (id TEXT PRIMARY KEY, turn_id TEXT, created_at INTEGER);
      CREATE TABLE habit_patterns (id TEXT PRIMARY KEY, action TEXT);
      CREATE TABLE self_state_versions (id TEXT PRIMARY KEY, version INTEGER);
    `)
    partial.prepare('INSERT INTO recall_traces (id, turn_id, created_at) VALUES (?, ?, ?)').run('rt1', 't1', NOW)
    partial.prepare('INSERT INTO habit_patterns (id, action) VALUES (?, ?)').run('h1', 'walk')
    partial.close()
    const partialSnapshot = JSON.parse(runSnapshot(partialPath))
    assert.equal(partialSnapshot.C01_C02.recall_traces_total, 1)
    assert.equal(partialSnapshot.C01_C02.usage_signal_nonnull, null)
    assert.deepEqual(partialSnapshot.C01_C02.recall_traces_by_day, { '2026-12-28': 1 })
    assert.equal(partialSnapshot.C01_C02.usage_signal_by_day, null)
    assert.equal(partialSnapshot.C09_C10.habit_patterns_count, 1)
    assert.equal(partialSnapshot.C09_C10.rows, null)
    assert.equal(partialSnapshot.C06.by_layer, null)
    assert.equal(partialSnapshot.other.latest_recall_trace.trace_version, null)
    assert.equal(partialSnapshot.other.latest_recall_trace.turn_id, 't1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
