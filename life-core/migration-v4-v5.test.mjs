/**
 * v0.9 batch 1 — NFR-14: schema v4 → v5 migration, idempotency, encrypted
 * backup, post-migration strong check (v4 retained + v5 added), startup-guard
 * whitelist, and the v5 registration in inventories / restore / export /
 * import / governance.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { decryptBackup } from './encryption.mjs'
import {
  CURRENT_SCHEMA_VERSION, MIGRATION_CODES, MIGRATIONS, V5_ADDED_COLUMNS, V5_REQUIRED_COLUMNS, V5_REQUIRED_INDEXES,
  V5_REQUIRED_TABLES,
  getSchemaVersion, postMigrationCheck, runMigrations,
} from './migrations.mjs'
import { buildDeleteInventory, inspectLifeDb } from './delete-inventory.mjs'
import { applyRestoreMerge } from './restore-package.mjs'
import { runStartupGuard, guardAllowsWrites } from './startup-guard.mjs'
import { computeObservability } from './observability.mjs'

const BACKUP_KEY = Buffer.alloc(32, 0x5a)
const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const V5_TABLES = ['process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence']
const V5_EXTRA_SELECT = {
  relationships: ['evidence_count', 'review_needed', 'review_note', 'version'],
  habit_patterns: ['success_count', 'failure_count', 'corrected_count', 'last_outcome', 'last_outcome_at', 'updated_at'],
  self_state_versions: ['layer', 'source', 'evidence_refs_json', 'expires_at'],
  memory_entries: ['usage_signal_count', 'last_usage_signal_at', 'usage_score'],
}

function tempDir(t, prefix = 'life-migration-v4-v5-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeV4Database(dir, name = 'life.db') {
  const dbPath = join(dir, name)
  const store = new LifeStore(dbPath, { targetVersion: 4, backup: false })
  store.addSubject('default', 'v4-seed')
  // Raw v4-shape rows: the v5 columns do not exist yet.
  store.db.prepare("INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at) VALUES ('rel1','default','person','旧关系','[]',10)").run()
  store.db.prepare("INSERT INTO habit_patterns (id, subject_id, cue, action, result, strength, use_count, last_used_at, created_at) VALUES ('h1','default','cue','action',NULL,0.5,2,10,10)").run()
  store.db.prepare("INSERT INTO self_state_versions (id, subject_id, version, text, diff_json, created_at) VALUES ('ss1','default',1,'旧自述','{}',10)").run()
  store.db.prepare("INSERT INTO memory_entries (id, subject_id, kind, content, content_hash, status, created_at, updated_at) VALUES ('m1','default','fact','旧条目','hash-m1','active',10,10)").run()
  store.close()
  return dbPath
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name))
}

test('v4→v5 migration: tables/columns/indexes, defaults backfilled, idempotent, backup restores as v4', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV4Database(dir)
  const before = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(before.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 4)
  } finally { before.close() }

  const first = runMigrations({ dbPath, backupKey: BACKUP_KEY, now: () => 1_800_000_000_000 })
  assert.equal(first.ok, true)
  assert.equal(first.fromVersion, 4)
  assert.equal(first.toVersion, 19)
  assert.deepEqual(first.applied, [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(first.noop, false)
  assert.equal(first.postCheck.ok, true, first.postCheck.errors.join('; '))

  // Encrypted backup: exists, 0600, sha256 recorded, decrypts to a v4 snapshot.
  assert.ok(first.backup)
  assert.ok(existsSync(first.backup.path))
  assert.equal(statSync(first.backup.path).mode & 0o077, 0)
  assert.equal(createHash('sha256').update(readFileSync(first.backup.path)).digest('hex'), first.backup.sha256)
  const restored = join(dir, 'restored-v4.db')
  decryptBackup(first.backup.path, restored, BACKUP_KEY)
  const rdb = new DatabaseSync(restored, { readOnly: true })
  try {
    assert.equal(rdb.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 4)
    for (const table of V5_TABLES) {
      assert.equal(rdb.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), undefined, `backup must not contain ${table}`)
    }
  } finally { rdb.close() }

  const after = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(after), 19)
    assert.deepEqual(after.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    for (const table of V5_TABLES) {
      assert.ok(after.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), `missing ${table}`)
      const names = columns(after, table)
      for (const column of V5_REQUIRED_COLUMNS[table]) assert.ok(names.has(column), `${table}.${column}`)
    }
    for (const [table, extra] of Object.entries(V5_EXTRA_SELECT)) {
      const names = columns(after, table)
      for (const column of extra) assert.ok(names.has(column), `${table}.${column}`)
      for (const [column] of V5_ADDED_COLUMNS[table]) assert.ok(names.has(column), `${table}.${column}`)
    }
    const indexes = new Set(after.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name))
    for (const index of V5_REQUIRED_INDEXES) assert.ok(indexes.has(index), `missing index ${index}`)
    assert.equal(V5_REQUIRED_INDEXES.length, 8, 'design §8.1 DDL has 8 v5 indexes')

    // Old rows get the documented v5 defaults.
    const relationship = after.prepare("SELECT * FROM relationships WHERE id = 'rel1'").get()
    assert.deepEqual([relationship.evidence_count, relationship.review_needed, relationship.review_note, relationship.version], [0, 0, null, 1])
    const habit = after.prepare("SELECT * FROM habit_patterns WHERE id = 'h1'").get()
    assert.deepEqual([habit.success_count, habit.failure_count, habit.corrected_count, habit.last_outcome, habit.last_outcome_at], [0, 0, 0, null, null])
    assert.equal(habit.updated_at, null)
    const selfState = after.prepare("SELECT * FROM self_state_versions WHERE id = 'ss1'").get()
    assert.deepEqual([selfState.layer, selfState.source, selfState.evidence_refs_json, selfState.expires_at], ['narrative', null, '[]', null])
    const entry = after.prepare("SELECT * FROM memory_entries WHERE id = 'm1'").get()
    assert.deepEqual([entry.usage_signal_count, entry.usage_score, entry.last_usage_signal_at], [0, 0, null])
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM process_runs").get().n, 0)
  } finally { after.close() }

  const second = runMigrations({ dbPath, backupKey: BACKUP_KEY })
  assert.equal(second.noop, true)
  assert.deepEqual(second.applied, [])
  assert.equal(second.backup, null)
  assert.equal(second.postCheck.ok, true)
  assert.equal(getSchemaVersion(new DatabaseSync(dbPath, { readOnly: true })), 19)
})

test('v3→v5 runs both steps in one migration and keeps data', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'v3.db')
  const store = new LifeStore(dbPath, { targetVersion: 3, backup: false })
  store.addSubject('default', 'v3-seed')
  store.db.prepare("INSERT INTO episodes (id, subject_id, kind, content, created_at) VALUES ('e1','default','event','v3 片段',10)").run()
  store.close()
  assert.equal(getSchemaVersion(new DatabaseSync(dbPath, { readOnly: true })), 3)

  const report = runMigrations({ dbPath, backupKey: BACKUP_KEY, now: () => 1_700_000_000_000 })
  assert.equal(report.fromVersion, 3)
  assert.equal(report.toVersion, 19)
  assert.deepEqual(report.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(report.postCheck.ok, true, report.postCheck.errors.join('; '))
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(db), 19)
    assert.equal(db.prepare("SELECT content FROM episodes WHERE id = 'e1'").get().content, 'v3 片段')
    assert.deepEqual(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    for (const table of V5_TABLES) {
      assert.ok(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), `missing ${table}`)
    }
  } finally { db.close() }
  assert.equal(MIGRATIONS.length, 19)
  assert.equal(CURRENT_SCHEMA_VERSION, 19)
})

test('post-migration check: missing v5 table refuses start; v4 strong check retained; hint names restore', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV4Database(dir, 'broken-v5.db')
  const migrated = runMigrations({ dbPath, backupKey: BACKUP_KEY })
  assert.equal(migrated.toVersion, 19)
  const broken = new DatabaseSync(dbPath)
  broken.exec('DROP TABLE process_runs')
  broken.close()
  assert.throws(() => runMigrations({ dbPath, backup: false }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.POST_CHECK_FAILED)
    assert.ok(error.details.errors.some((line) => line.includes('missing table: process_runs')))
    return true
  })

  // v4 strong check still runs on a v5 database.
  const checkDb = new DatabaseSync(dbPath)
  try {
    checkDb.exec('DROP TABLE memory_entries_fts')
    const post = postMigrationCheck(checkDb)
    assert.equal(post.ok, false)
    assert.ok(post.errors.some((line) => line.includes('memory_entries_fts')))
  } finally { checkDb.close() }

  // A v4→v5 migration that ends with a missing v4 table fails in the post
  // check (not the step) and carries the restore hint.
  const hintPath = makeV4Database(dir, 'hint.db')
  const drop = new DatabaseSync(hintPath)
  drop.exec('DROP TABLE episodes_fts_tokens')
  drop.close()
  assert.throws(() => runMigrations({ dbPath: hintPath, backupKey: BACKUP_KEY, now: () => 1_700_000_000_000 }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.POST_CHECK_FAILED)
    assert.ok(error.details.errors.some((line) => line.includes('episodes_fts_tokens')))
    assert.ok(String(error.details.hint ?? '').includes('restore the pre-migration backup'))
    return true
  })
})

test('startup guard: accepts v3..v19, rejects v20; whitelist comes from STARTABLE', (t) => {
  const dir = tempDir(t)
  for (const version of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]) {
    const dbPath = join(dir, `v${version}.db`)
    const store = new LifeStore(dbPath, { targetVersion: version, backup: false })
    store.close()
    const report = runStartupGuard({ dbPath })
    assert.equal(report.checks.schema.version, version)
    assert.equal(report.alerts.some((alert) => alert.code === 'schema_version_unknown'), false, `v${version} should be startable`)
    assert.equal(guardAllowsWrites(report), true, `v${version} should allow writes`)
  }
  const futurePath = join(dir, 'v13.db')
  const future = new LifeStore(futurePath, { backup: false })
  future.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (20, 1)').run()
  future.close()
  const report = runStartupGuard({ dbPath: futurePath })
  assert.equal(report.checks.schema.version, 20)
  assert.ok(report.alerts.some((alert) => alert.code === 'schema_version_unknown'))
  assert.equal(guardAllowsWrites(report), false)
})

test('new tables are registered in delete-inventory (counts + scopes)', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV4Database(dir, 'inventory.db')
  runMigrations({ dbPath, backupKey: BACKUP_KEY })
  const inspection = inspectLifeDb(dbPath)
  for (const table of V5_TABLES) assert.ok(Object.hasOwn(inspection.counts, table), `counts missing ${table}`)
  assert.equal(inspection.counts.process_runs, 0)
  assert.equal(inspection.counts.affect_markers, 0)
  const inventory = buildDeleteInventory({ dbPath, ledgerPath: join(dir, 'ledger.jsonl'), hwmPath: join(dir, 'ledger.hwm') })
  const scopeIds = inventory.local.filter((item) => item.kind === 'db_scope').map((item) => item.id)
  assert.ok(scopeIds.includes('scope:process'))
  assert.ok(scopeIds.includes('scope:affect_markers'))
  assert.ok(scopeIds.includes('scope:relationship_evidence'))
})

test('restore merge filters relationship_evidence by evidence_ref and affect_markers by evidence_refs_json', () => {
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('s1', 'test')
    store.addRelationshipEvidence({ id: 're-keep', subjectId: 's1', relationshipId: 'r1', evidenceKind: 'episode', evidenceRef: 'e2', sourceKey: 'k2', observedAt: 1, createdAt: 1 })
    store.addRelationshipEvidence({ id: 're-drop', subjectId: 's1', relationshipId: 'r1', evidenceKind: 'episode', evidenceRef: 'e1', sourceKey: 'k1', observedAt: 1, createdAt: 1 })
    store.addAffectMarker({ id: 'am-keep', subjectId: 's1', kind: 'warmth', intensity: 0.4, causeSummary: 'x', evidenceRefs: ['e2'], createdAt: 1 })
    store.addAffectMarker({ id: 'am-drop', subjectId: 's1', kind: 'warmth', intensity: 0.4, causeSummary: 'x', evidenceRefs: ['e1'], createdAt: 1 })
    const check = {
      isFiltered: (record) => record.id === 'e1' || (Array.isArray(record.derived_from) && record.derived_from.includes('e1')),
      governance: { activeRevocations: [] },
    }
    const result = applyRestoreMerge(store, check)
    assert.deepEqual(store.listRelationshipEvidence('r1').map((row) => row.id), ['re-keep'])
    assert.deepEqual(store.listAffectMarkers('s1').map((row) => row.id), ['am-keep'])
    assert.deepEqual(result.filtered.relationship_evidence, ['re-drop'])
    assert.deepEqual(result.filtered.affect_markers, ['am-drop'])
    assert.equal(result.v5TableCounts.relationship_evidence, 1)
    assert.equal(result.v5TableCounts.affect_markers, 1)
    assert.equal(result.v5TableCounts.process_runs, 0)
  } finally { store.close() }
})

test('governance-chain-export: LIFE_DB_TABLES registers the five v5 tables', () => {
  const source = readFileSync(new URL('./governance-chain-export.mjs', import.meta.url), 'utf8')
  const match = source.match(/const LIFE_DB_TABLES = Object\.freeze\(\[([\s\S]*?)\]\)/)
  assert.ok(match, 'LIFE_DB_TABLES literal not found')
  for (const table of V5_TABLES) assert.ok(match[1].includes(`'${table}'`), `LIFE_DB_TABLES missing ${table}`)
})

test('observability surfaces processes/heartbeat/usageSignal with null-safe placeholders', (t) => {
  const dir = tempDir(t)
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.addSubject('default', 'obs')
    store.db.prepare(`INSERT INTO process_state
      (process, subject_id, cursor_json, last_run_at, last_status, consecutive_failures, paused, paused_reason, updated_at)
      VALUES ('sentiment','default','{}',123,'succeeded',0,0,NULL,123)`).run()
    const obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
    assert.equal(obs.processes.enabled, false)
    assert.equal(obs.processes.corrupt, false)
    assert.deepEqual(obs.processes.items.map((item) => item.process), ['sentiment', 'relationship', 'metacognition', 'narrative', 'habit'])
    const sentiment = obs.processes.items.find((item) => item.process === 'sentiment')
    assert.equal(sentiment.lastStatus, 'succeeded')
    assert.equal(sentiment.lastRunAt, 123)
    assert.equal(sentiment.paused, false)
    assert.equal(obs.heartbeat.enabled, false)
    assert.equal(obs.heartbeat.lastTickAt, null)
    assert.equal(typeof obs.heartbeat.nextBucket, 'number')
    assert.equal(obs.usageSignal.writebackEnabled, false)
    assert.equal(obs.usageSignal.signalsToday, 0)
  } finally { store.close() }
})

test('index export/import roundtrip: v5 tables, layer, process receipts and tombstone skips', () => {
  const source = new LifeStore(':memory:')
  const target = new LifeStore(':memory:')
  try {
    source.addSubject('s1', 'src')
    source.db.prepare("INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, version) VALUES ('rel1','s1','person','关系','[]',5,2,0,1)").run()
    source.addRelationshipEvidence({ id: 're1', subjectId: 's1', relationshipId: 'rel1', evidenceKind: 'episode', evidenceRef: 'e1', sourceKey: 'k1', observedAt: 5, createdAt: 5 })
    source.addRelationshipEvidence({ id: 're2', subjectId: 's1', relationshipId: 'rel1', evidenceKind: 'episode', evidenceRef: 'e2', sourceKey: 'k2', observedAt: 5, createdAt: 5 })
    source.addAffectMarker({ id: 'a1', subjectId: 's1', kind: 'warmth', intensity: 0.6, causeSummary: '原始原因文本', evidenceRefs: ['e1'], createdAt: 5 })
    source.addAffectMarker({ id: 'a2', subjectId: 's1', kind: 'warmth', intensity: 0.6, causeSummary: '保留', evidenceRefs: ['e2'], createdAt: 5 })
    source.addHabitPattern({ id: 'h1', subjectId: 's1', cue: 'c', action: 'a', success_count: 2, createdAt: 5 })
    source.addSelfState({ id: 'ss1', subjectId: 's1', version: 1, text: '层', layer: 'fast', source: 'test', evidenceRefs: ['e2'], expiresAt: 99, createdAt: 5 })
    source.enqueueProcessItem({ id: 'q1', process: 'sentiment', subjectId: 's1', itemKey: 'e2', dueAt: 5, now: 5 })
    source.db.prepare(`INSERT INTO process_runs
      (id, run_key, process, subject_id, trigger, epoch, status, window_start, window_end, input_count, input_json,
       output_count, output_json, gates_json, lease_epoch, attempts, started_at, finished_at, error)
      VALUES ('pr1','sentiment:s1:2026-12-25:timer:1','sentiment','s1','timer',1,'succeeded',1,2,1,'{"secret":"raw"}',1,'{"secret":"raw"}','{"gate":1}',1,1,1,2,NULL)`).run()

    const exported = source.exportSubject('s1')
    assert.equal(exported.relationships.length, 1)
    assert.equal(exported.relationshipEvidence.length, 2)
    assert.equal(exported.affectMarkers.length, 2)
    assert.equal(exported.affectMarkers[0].cause_summary, undefined, 'affect export carries no cause text')
    assert.equal(exported.habitPatterns.length, 1)
    assert.equal(exported.selfStates[0].layer, 'fast')
    assert.equal(exported.processQueue.length, 1)
    assert.equal(exported.processState.length, 0)
    assert.equal(exported.processRuns.length, 1)
    assert.equal(exported.processRuns[0].input_json, undefined, 'process_runs export is text-free')
    assert.equal(exported.processRuns[0].output_json, undefined)
    assert.equal(exported.processRuns[0].gates_json, undefined)

    const result = target.importSubject(exported, { tombstones: ['e1'] })
    assert.equal(result.relationships, 1)
    assert.equal(result.relationshipEvidence, 1, 're1 (e1) skipped, re2 kept')
    assert.equal(result.affectMarkers, 1, 'a1 (e1) skipped, a2 kept')
    assert.equal(result.habitPatterns, 1)
    assert.equal(result.processRuns, 1)
    assert.equal(result.processQueue, 1)
    assert.equal(result.selfStates, 1)
    assert.deepEqual(result.skippedV5, {
      relationships: 0, relationshipEvidence: 1, affectMarkers: 1, habitPatterns: 0,
      processRuns: 0, processQueue: 0, processStates: 0,
    })
    assert.deepEqual(result.skippedTombstoned, { episodes: 0, candidates: 0, memoryEntries: 0 })
    assert.deepEqual(target.listRelationshipEvidence('rel1').map((row) => row.id), ['re2'])
    assert.deepEqual(target.listAffectMarkers('s1').map((row) => row.id), ['a2'])
    assert.equal(target.getProcessRun('sentiment:s1:2026-12-25:timer:1').status, 'succeeded')
    assert.equal(target.listProcessQueue('sentiment', 's1')[0].item_key, 'e2')
    const roundtrip = target.exportSubject('s1')
    assert.equal(roundtrip.selfStates[0].layer, 'fast')
    assert.equal(roundtrip.processQueue[0].payload_json, undefined, 'queue export carries no payload')
    assert.equal(JSON.parse(roundtrip.selfStates[0].evidence_refs_json)[0], 'e2')
  } finally {
    source.close()
    target.close()
  }
})

test('v0.9 fix: V5_REQUIRED_TABLES is the table list enforced by postMigrationCheck', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV4Database(dir, 'v5-tables.db')
  runMigrations({ dbPath, backupKey: BACKUP_KEY })
  const db = new DatabaseSync(dbPath)
  t.after(() => { try { db.close() } catch {} })
  const healthy = postMigrationCheck(db)
  assert.equal(healthy.ok, true, healthy.errors.join('; '))
  for (const table of V5_REQUIRED_TABLES) {
    assert.ok(
      healthy.checks.tables.some((entry) => entry.table === table && entry.ok === true && entry.version === 5),
      `${table} is reported as a checked v5 table`,
    )
  }
  db.exec('DROP TABLE affect_markers')
  const broken = postMigrationCheck(db)
  assert.equal(broken.ok, false)
  assert.equal(broken.errors.filter((line) => line === 'missing table: affect_markers').length, 1, 'one error, no duplicate')
  assert.ok(broken.checks.tables.some((entry) => entry.table === 'affect_markers' && entry.ok === false && entry.version === 5))
})
