/**
 * v1.0 batch 1 — NFR-19/NFR-23: schema v5 → v6 migration (15 context/
 * documents/graph tables), idempotency, encrypted backup, strong post-check
 * (v4+v5 retained + v6 added), startup-guard whitelist, and the five-way
 * registration (delete-inventory / restore-package / governance export /
 * index export-import / restore drill) plus guard restore merge.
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
  CURRENT_SCHEMA_VERSION, KNOWN_SCHEMA_VERSIONS, MIGRATION_CODES, MIGRATIONS, STARTABLE_SCHEMA_VERSIONS,
  V6_REQUIRED_COLUMNS, V6_REQUIRED_INDEXES, V6_REQUIRED_TABLES, ensureV6Ddl,
  getSchemaVersion, postMigrationCheck, preMigrationCheck, runMigrations,
} from './migrations.mjs'
import { buildDeleteInventory, inspectLifeDb, TOMBSTONE_TARGET_KINDS } from './delete-inventory.mjs'
import { applyRestoreMerge } from './restore-package.mjs'
import { runStartupGuard, guardAllowsWrites } from './startup-guard.mjs'

const BACKUP_KEY = Buffer.alloc(32, 0x6b)
const V6_TABLES = [...V6_REQUIRED_TABLES]
const V6_EXPORT_KEYS = {
  context_tags: 'contextTags', context_vocab: 'contextVocab', groups: 'groups', item_groups: 'itemGroups',
  recall_guards: 'recallGuards', documents: 'documents', document_versions: 'documentVersions',
  documents_fts: 'documentsFts', document_proposals: 'documentProposals', entities: 'entities',
  entity_aliases: 'entityAliases', relations: 'relations', relation_evidence: 'relationEvidence',
  graph_extraction_candidates: 'graphExtractionCandidates', graph_extraction_runs: 'graphExtractionRuns',
}

function tempDir(t, prefix = 'life-migration-v5-v6-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name))
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((row) => row.name))
}

function indexNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name))
}

function makeV5Database(dir, name = 'life.db') {
  const dbPath = join(dir, name)
  const store = new LifeStore(dbPath, { targetVersion: 5, backup: false })
  store.addSubject('s1', 'v5-seed')
  store.appendEpisode({ id: 'e1', subjectId: 's1', kind: 'event', content: 'v5 片段', createdAt: 10 })
  store.db.prepare(`INSERT INTO process_runs
    (id, run_key, process, subject_id, trigger, epoch, status, window_start, window_end, input_count, input_json,
     output_count, output_json, gates_json, lease_epoch, attempts, started_at, finished_at, error)
    VALUES ('pr1','sentiment:s1:2026-12-25:timer:1','sentiment','s1','timer',1,'succeeded',1,2,1,'{}',1,'{}','{}',1,1,1,2,NULL)`).run()
  store.close()
  return dbPath
}

function makeV3Database(dir, name = 'v3.db') {
  const dbPath = join(dir, name)
  const store = new LifeStore(dbPath, { targetVersion: 3, backup: false })
  store.addSubject('s1', 'v3-seed')
  store.db.prepare("INSERT INTO episodes (id, subject_id, kind, content, created_at) VALUES ('e-v3','s1','event','v3 片段',10)").run()
  store.close()
  return dbPath
}

/** Insert one row (or two where a tombstone test needs a survivor) into all 15 v6 tables. */
function seedV6(store, subject = 's1') {
  const run = (sql, ...args) => store.db.prepare(sql).run(...args)
  run(`INSERT INTO context_tags (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
    VALUES ('tag1', ?, 'episode', 'e1', 'topic', '部署', 'owner', 1, 'active', 10, 10),
           ('tag2', ?, 'episode', 'e2', 'topic', '旅行', 'rule', 0.8, 'active', 10, 10),
           ('tag3', ?, 'episode', 'e2', 'state', 'warmth', 'process', 0.9, 'active', 10, 10)`, subject, subject, subject)
  run(`INSERT INTO context_vocab (subject_id, dim, value, aliases_json, weight_multiplier, created_at, updated_at)
    VALUES (?, 'topic', '部署', '["deploy"]', 0.5, 10, 10)`, subject)
  run("INSERT INTO groups (id, subject_id, name, sort_order, created_at) VALUES ('g1', ?, '工作', 0, 10)", subject)
  run("INSERT INTO item_groups (group_id, owner_kind, owner_id, created_at) VALUES ('g1', 'memory_entry', 'm1', 10)")
  run(`INSERT INTO recall_guards (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
    VALUES ('guard1', ?, 'episode', 'e1', 'never_mention', '原因', 'auth1', 10, 10, NULL),
           ('guard2', ?, 'episode', 'e2', 'private', NULL, NULL, 10, 10, NULL)`, subject, subject)
  run(`INSERT INTO documents (id, subject_id, group_id, title, slug, status, current_version, content_hash, origin_type, created_at, updated_at, archived_at)
    VALUES ('doc1', ?, 'g1', '部署手册', 'deploy', 'active', 1, 'hash1', 'user_direct', 10, 10, NULL),
           ('doc2', ?, NULL, '随手记', 'notes', 'draft', 0, NULL, 'user_direct', 10, 10, NULL)`, subject, subject)
  run(`INSERT INTO document_versions (document_id, version, content_md, author, origin_type, source_envelope_id, reason, content_hash, created_at)
    VALUES ('doc1', 1, '# 部署', 'owner', 'user_direct', NULL, '初始', 'hash1', 10)`)
  run("INSERT INTO documents_fts (document_id, content_tokens) VALUES ('doc1', '部署 手册')")
  run(`INSERT INTO document_proposals (id, subject_id, document_id, base_version, title, content_md, status, origin_type, trust_level, author_ref, reason, created_at, decided_at, decided_by)
    VALUES ('prop1', ?, 'doc1', 1, '部署手册 v2', '# 部署 v2', 'proposed', 'agent_derived', 'derived', 'agent:1', '建议', 10, NULL, NULL)`, subject)
  run(`INSERT INTO entities (id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
    VALUES ('ent1', ?, 'project', '硅基生命', 'confirmed', NULL, 10, 10),
           ('ent2', ?, 'person', '小林', 'proposed', NULL, 10, 10)`, subject, subject)
  run("INSERT INTO entity_aliases (subject_id, alias, entity_id, created_at) VALUES (?, 'life-core', 'ent1', 10)", subject)
  run(`INSERT INTO relations (id, subject_id, from_entity_id, to_entity_id, kind, status, evidence_refs_json, confidence, origin_type, created_at, updated_at, invalidated_at, invalidated_reason)
    VALUES ('rel1', ?, 'ent1', 'ent2', 'owner_of', 'confirmed', '["e1"]', 0.9, 'user_direct', 10, 10, NULL, NULL)`, subject)
  run(`INSERT INTO relation_evidence (id, subject_id, relation_id, evidence_kind, evidence_ref, source_key, excerpt_hash, observed_at, state, created_at)
    VALUES ('re1', ?, 'rel1', 'episode', 'e1', 'src1', 'hash', 10, 'active', 10)`, subject)
  run(`INSERT INTO graph_extraction_runs (id, subject_id, run_key, model, budget_scope, tokens, egress_ref, status, trigger, started_at, finished_at, error)
    VALUES ('run1', ?, 'run-key-1', 'model-x', 'graph_extraction', 100, 'egress1', 'succeeded', 'explicit', 10, 20, NULL)`, subject)
  run(`INSERT INTO graph_extraction_candidates (id, subject_id, run_id, kind, payload_json, evidence_refs_json, status, model, prompt_hash, origin_type, trust_level, created_at, decided_at, decided_by, reason)
    VALUES ('cand1', ?, 'run1', 'relation', '{"kind":"x"}', '["e1"]', 'proposed', 'model-x', 'phash1', 'model_inference', 'derived', 10, NULL, NULL, NULL)`, subject)
}

test('v5→v6: 15 tables/17 indexes, CHECK/partial-unique, idempotent, backup restores as v5', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV5Database(dir)
  const before = new DatabaseSync(dbPath, { readOnly: true })
  try { assert.equal(getSchemaVersion(before), 5) } finally { before.close() }

  const first = runMigrations({ dbPath, backupKey: BACKUP_KEY, now: () => 1_800_000_000_000 })
  assert.equal(first.ok, true)
  assert.equal(first.fromVersion, 5)
  assert.equal(first.toVersion, 19)
  assert.deepEqual(first.applied, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(first.noop, false)
  assert.equal(first.postCheck.ok, true, first.postCheck.errors.join('; '))
  assert.equal(V6_TABLES.length, 15, 'design §5 lists 15 v6 tables')
  assert.equal(V6_REQUIRED_INDEXES.length, 17, 'v6 DDL declares 17 named indexes')

  // Encrypted backup: 0600, sha256 recorded, decrypts to a v5 snapshot.
  assert.ok(first.backup)
  assert.ok(existsSync(first.backup.path))
  assert.equal(statSync(first.backup.path).mode & 0o077, 0)
  assert.equal(createHash('sha256').update(readFileSync(first.backup.path)).digest('hex'), first.backup.sha256)
  const restored = join(dir, 'restored-v5.db')
  decryptBackup(first.backup.path, restored, BACKUP_KEY)
  const rdb = new DatabaseSync(restored, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(rdb), 5)
    const names = tableNames(rdb)
    for (const table of V6_TABLES) assert.equal(names.has(table), false, `backup must not contain ${table}`)
    assert.equal(rdb.prepare("SELECT content FROM episodes WHERE id = 'e1'").get().content, 'v5 片段')
    assert.equal(rdb.prepare('SELECT COUNT(*) AS n FROM process_runs').get().n, 1)
  } finally { rdb.close() }

  const after = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(after), 19)
    assert.deepEqual(after.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    const names = tableNames(after)
    for (const table of V6_TABLES) {
      assert.ok(names.has(table), `missing table ${table}`)
      const have = columns(after, table)
      for (const column of V6_REQUIRED_COLUMNS[table]) assert.ok(have.has(column), `${table}.${column}`)
    }
    const indexes = indexNames(after)
    for (const index of V6_REQUIRED_INDEXES) assert.ok(indexes.has(index), `missing index ${index}`)
    assert.equal(columns(after, 'groups').has('active'), false, 'groups has no active column')
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM process_runs').get().n, 1)
    assert.equal(after.prepare("SELECT content FROM episodes WHERE id = 'e1'").get().content, 'v5 片段')
  } finally { after.close() }

  // Constraints: owner_kind excludes document; weight_multiplier in [0,1];
  // one active guard per (target_kind,target_id) via the partial unique index.
  const db = new DatabaseSync(dbPath)
  try {
    assert.throws(() => db.prepare(`INSERT INTO context_tags
      (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
      VALUES ('bad','s1','document','doc1','topic','x','owner',1,'active',1,1)`).run(), /CHECK constraint failed/)
    assert.throws(() => db.prepare(`INSERT INTO context_vocab
      (subject_id, dim, value, aliases_json, weight_multiplier, created_at, updated_at)
      VALUES ('s1','topic','x','[]',1.5,1,1)`).run(), /CHECK constraint failed/)
    assert.throws(() => db.prepare(`INSERT INTO documents
      (id, subject_id, group_id, title, slug, status, current_version, content_hash, origin_type, created_at, updated_at, archived_at)
      VALUES ('d','s1',NULL,'t','s','active',1,NULL,'owner_document',1,1,NULL)`).run(), /CHECK constraint failed/)
    const insertGuard = db.prepare(`INSERT INTO recall_guards
      (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
      VALUES (?, 's1', 'episode', 'e1', 'never_mention', NULL, NULL, 1, 1, ?)`)
    insertGuard.run('g-active', null)
    assert.throws(() => insertGuard.run('g-active-2', null), /UNIQUE constraint failed/)
    insertGuard.run('g-revoked', 5)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recall_guards WHERE target_kind='episode' AND target_id='e1' AND revoked_at IS NULL").get().n, 1)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recall_guards WHERE target_kind='episode' AND target_id='e1'").get().n, 2)
  } finally { db.close() }

  const second = runMigrations({ dbPath, backupKey: BACKUP_KEY })
  assert.equal(second.noop, true)
  assert.deepEqual(second.applied, [])
  assert.equal(second.backup, null)
  assert.equal(second.postCheck.ok, true)
  assert.equal(currentVersion(dbPath), 19)
})

function currentVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return getSchemaVersion(db) } finally { db.close() }
}

test('v3→v6: runs v4/v5/v6 in one migration and keeps data', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const report = runMigrations({ dbPath, backupKey: BACKUP_KEY, now: () => 1_700_000_000_000 })
  assert.equal(report.fromVersion, 3)
  assert.equal(report.toVersion, 19)
  assert.deepEqual(report.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(report.postCheck.ok, true, report.postCheck.errors.join('; '))
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(db), 19)
    assert.equal(db.prepare("SELECT content FROM episodes WHERE id = 'e-v3'").get().content, 'v3 片段')
    assert.deepEqual(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    const names = tableNames(db)
    for (const table of V6_TABLES) assert.ok(names.has(table), `missing ${table}`)
  } finally { db.close() }
  assert.deepEqual(MIGRATIONS.map((step) => step.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(MIGRATIONS[5].name, 'v6-context-documents-graph')
  assert.equal(CURRENT_SCHEMA_VERSION, 19)
})

test('ensureV6Ddl is idempotent: repeated runs add no duplicate column and keep rows', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV5Database(dir)
  runMigrations({ dbPath, backupKey: BACKUP_KEY })
  const db = new DatabaseSync(dbPath)
  try {
    const beforeColumns = Object.fromEntries(V6_TABLES.map((table) => [table, [...columns(db, table)].sort()]))
    db.prepare(`INSERT INTO context_tags (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
      VALUES ('keep','s1','episode','e1','topic','部署','owner',1,'active',1,1)`).run()
    ensureV6Ddl(db)
    ensureV6Ddl(db)
    for (const table of V6_TABLES) {
      assert.deepEqual([...columns(db, table)].sort(), beforeColumns[table], `${table} columns unchanged`)
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM context_tags WHERE id = 'keep'").get().n, 1)
    assert.equal(postMigrationCheck(db).ok, true)
  } finally { db.close() }
})

test('post-migration check: missing v6 table or index refuses start; v4/v5 strong checks retained', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV5Database(dir, 'healthy.db')
  runMigrations({ dbPath, backupKey: BACKUP_KEY })
  const healthy = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const post = postMigrationCheck(healthy)
    assert.equal(post.ok, true, post.errors.join('; '))
    for (const table of V6_TABLES) {
      assert.ok(post.checks.tables.some((entry) => entry.table === table && entry.ok === true && entry.version === 6), `${table} checked as v6`)
    }
    assert.ok(post.checks.fts.some((entry) => entry.table === 'documents_fts' && entry.ok === true && entry.isFts5 === true))
  } finally { healthy.close() }

  // Missing v6 table.
  const missingTable = new DatabaseSync(dbPath)
  missingTable.exec('DROP TABLE entities')
  assert.equal(postMigrationCheck(missingTable).ok, false)
  assert.ok(postMigrationCheck(missingTable).errors.some((line) => line.includes('missing table: entities')))
  missingTable.close()
  assert.throws(() => runMigrations({ dbPath, backup: false }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.POST_CHECK_FAILED)
    assert.ok(error.details.errors.some((line) => line.includes('missing table: entities')))
    return true
  })

  // Missing v6 index (built from a fresh copy so the table check stays green).
  const copyPath = join(dir, 'missing-index.db')
  const src = new DatabaseSync(dbPath, { readOnly: true })
  try { src.exec(`VACUUM INTO '${copyPath.replaceAll("'", "''")}'`) } finally { src.close() }
  const missingIndex = new DatabaseSync(copyPath)
  missingIndex.exec('DROP INDEX idx_guard_target')
  const postIndex = postMigrationCheck(missingIndex)
  assert.equal(postIndex.ok, false)
  assert.ok(postIndex.errors.some((line) => line.includes('missing index: idx_guard_target')))
  missingIndex.close()

  // v5 / v4 strong checks are still enforced on a v6 database.
  const dropV5 = new DatabaseSync(dbPath)
  dropV5.exec('DROP TABLE process_runs')
  const postV5 = postMigrationCheck(dropV5)
  assert.equal(postV5.ok, false)
  assert.ok(postV5.errors.some((line) => line.includes('missing table: process_runs')))
  dropV5.close()

  const dropV4 = new DatabaseSync(dbPath)
  dropV4.exec('DROP TABLE memory_entries_fts')
  const postV4 = postMigrationCheck(dropV4)
  assert.equal(postV4.ok, false)
  assert.ok(postV4.errors.some((line) => line.includes('memory_entries_fts')))
  assert.ok(String(postV4.errors.join(';')).includes('memory_entries_fts'))
  dropV4.close()
})

test('version guard: v19 is startable, v20 is rejected by pre-check and startup guard', (t) => {
  assert.deepEqual(KNOWN_SCHEMA_VERSIONS, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.deepEqual(STARTABLE_SCHEMA_VERSIONS, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])

  const dir = tempDir(t)
  for (const version of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]) {
    const dbPath = join(dir, `v${version}.db`)
    const store = new LifeStore(dbPath, { targetVersion: version, backup: false })
    store.close()
    const report = runStartupGuard({ dbPath })
    assert.equal(report.checks.schema.version, version)
    assert.equal(report.alerts.some((alert) => alert.code === 'schema_version_unknown'), false, `v${version} startable`)
    assert.equal(guardAllowsWrites(report), true, `v${version} allows writes`)
  }

  // v6 database plus a future v7 row → refused by pre-check, runMigrations and guard.
  const futurePath = makeV5Database(dir, 'future20.db')
  runMigrations({ dbPath: futurePath, backupKey: BACKUP_KEY })
  const future = new DatabaseSync(futurePath)
  future.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (20, 1)').run()
  future.close()
  const fdb = new DatabaseSync(futurePath, { readOnly: true })
  try {
    const pre = preMigrationCheck(fdb)
    assert.equal(pre.ok, false)
    assert.ok(pre.errors.some((line) => line.includes('unknown/future schema version 20')))
    assert.equal(preMigrationCheck(fdb, { targetVersion: 7 }).ok, false)
  } finally { fdb.close() }
  assert.throws(() => runMigrations({ dbPath: futurePath, backupKey: BACKUP_KEY }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.PRE_CHECK_FAILED)
    return true
  })
  const guard = runStartupGuard({ dbPath: futurePath })
  assert.equal(guard.checks.schema.version, 20)
  assert.equal(guard.checks.schema.status, 'unsupported')
  assert.ok(guard.alerts.some((alert) => alert.code === 'schema_version_unknown'))
  assert.equal(guardAllowsWrites(guard), false)

  // Unknown target version is refused before touching the database.
  const okPath = makeV5Database(dir, 'target.db')
  assert.throws(() => runMigrations({ dbPath: okPath, targetVersion: 20, backupKey: BACKUP_KEY }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.INVALID_TARGET)
    return true
  })
})

test('backup can be restored after a failed v6 runtime check and keeps v5 data intact', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV5Database(dir)
  const first = runMigrations({ dbPath, backupKey: BACKUP_KEY, now: () => 1_800_000_000_000 })
  assert.ok(first.backup)
  const restoredPath = join(dir, 'restored-from-backup.db')
  const result = decryptBackup(first.backup.path, restoredPath, BACKUP_KEY)
  assert.ok(result)
  const rdb = new DatabaseSync(restoredPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(rdb), 5)
    assert.deepEqual(rdb.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3, 4, 5])
    assert.equal(rdb.prepare("SELECT content FROM episodes WHERE id = 'e1'").get().content, 'v5 片段')
    assert.equal(rdb.prepare('SELECT COUNT(*) AS n FROM process_runs').get().n, 1)
    const names = tableNames(rdb)
    for (const table of V6_TABLES) assert.equal(names.has(table), false, `restored v5 backup must not contain ${table}`)
    assert.equal(rdb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally { rdb.close() }
})

test('five-way registration: all 15 tables appear in delete/restore/governance/drill/export', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV5Database(dir, 'five-way.db')
  runMigrations({ dbPath, backupKey: BACKUP_KEY })
  const inspection = inspectLifeDb(dbPath)
  for (const table of V6_TABLES) {
    assert.ok(Object.hasOwn(inspection.counts, table), `delete-inventory counts missing ${table}`)
    assert.equal(inspection.counts[table], 0)
    assert.equal(inspection.tables[table], true)
  }
  for (const kind of ['document', 'entity', 'relation', 'guard']) {
    assert.ok(TOMBSTONE_TARGET_KINDS.includes(kind), `tombstone target kind missing ${kind}`)
  }
  const inventory = buildDeleteInventory({ dbPath, ledgerPath: join(dir, 'ledger.jsonl'), hwmPath: join(dir, 'ledger.hwm') })
  assert.equal(inventory.counts.context_tags, 0)
  assert.equal(inventory.counts.documents, 0)

  const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')
  const block = (source, pattern) => {
    const match = source.match(pattern)
    assert.ok(match, `block not found: ${pattern}`)
    return match[1]
  }
  const restoreSource = read('restore-package.mjs')
  const restoreRules = block(restoreSource, /const FILTER_RULES = Object\.freeze\(\[([\s\S]*?)\n\]\)/)
  for (const table of V6_TABLES) assert.ok(restoreRules.includes(`table: '${table}'`), `FILTER_RULES missing ${table}`)

  const governanceSource = read('governance-chain-export.mjs')
  const governanceTables = block(governanceSource, /const LIFE_DB_TABLES = Object\.freeze\(\[([\s\S]*?)\]\)/)
  for (const table of V6_TABLES) assert.ok(governanceTables.includes(`'${table}'`), `LIFE_DB_TABLES missing ${table}`)

  const drillSource = read('scripts/restore-drill-e2e.mjs')
  const drillTables = block(drillSource, /const V6_TABLES = \[([\s\S]*?)\n\]/)
  for (const table of V6_TABLES) assert.ok(drillTables.includes(`'${table}'`), `restore-drill V6_TABLES missing ${table}`)

  const store = new LifeStore(':memory:')
  try {
    store.addSubject('s1', 'export')
    const exported = store.exportSubject('s1')
    for (const table of V6_TABLES) {
      assert.ok(Array.isArray(exported[V6_EXPORT_KEYS[table]]), `exportSubject missing ${V6_EXPORT_KEYS[table]}`)
    }
  } finally { store.close() }
})

test('importSubject merges guards by (target_kind,target_id): newer updated_at wins, tombstoned targets dropped', () => {
  const source = new LifeStore(':memory:')
  const target = new LifeStore(':memory:')
  try {
    source.addSubject('s1', 'src')
    target.addSubject('s1', 'dst')
    const insertGuard = (store, id, targetId, policy, updatedAt, revokedAt = null) => store.db.prepare(`INSERT INTO recall_guards
      (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
      VALUES (?, 's1', 'episode', ?, ?, NULL, NULL, ?, ?, ?)`).run(id, targetId, policy, updatedAt, updatedAt, revokedAt)
    // Incoming guards.
    insertGuard(source, 'src-e2-old', 'e2', 'private', 100)
    insertGuard(source, 'src-e3-new', 'e3', 'never_mention', 300)
    insertGuard(source, 'src-e4-tie', 'e4', 'never_mention', 400)
    insertGuard(source, 'src-e5-revoke', 'e5', 'never_mention', 500, 500)
    insertGuard(source, 'src-e7-dead', 'e7', 'never_mention', 600)
    // Existing target decisions.
    insertGuard(target, 'dst-e2-new', 'e2', 'never_mention', 200)
    insertGuard(target, 'dst-e3-old', 'e3', 'private', 100)
    insertGuard(target, 'dst-e4-tie', 'e4', 'private', 400)
    insertGuard(target, 'dst-e5-active', 'e5', 'never_mention', 100)

    // v1.0 batch 5: `private` content is excluded from a default export; this
    // roundtrip test covers all 15 tables, so it exports with C-08 scope.
    const exported = source.exportSubject('s1', { includePrivate: true })
    assert.equal(exported.recallGuards.length, 5)
    const result = target.importSubject(exported, { tombstones: ['e7'] })
    assert.equal(result.recallGuards, 2, 'e3 (newer) and e5 (revoked) imported')
    assert.equal(result.skippedV6.recallGuards, 3, 'e2 older, e4 tie, e7 tombstoned')

    const rowOf = (targetId) => target.db.prepare(
      "SELECT * FROM recall_guards WHERE subject_id = 's1' AND target_kind = 'episode' AND target_id = ?").all(targetId)
    assert.equal(rowOf('e2').length, 1)
    assert.equal(rowOf('e2')[0].policy, 'never_mention', 'newer existing decision kept')
    assert.equal(rowOf('e2')[0].updated_at, 200)
    assert.equal(rowOf('e3').length, 1)
    assert.equal(rowOf('e3')[0].policy, 'never_mention', 'newer incoming decision wins')
    assert.equal(rowOf('e3')[0].updated_at, 300)
    assert.equal(rowOf('e4')[0].policy, 'private', 'tie keeps existing')
    assert.equal(rowOf('e5').length, 1)
    assert.equal(rowOf('e5')[0].revoked_at, 500, 'newer revocation replaces the active guard')
    assert.equal(rowOf('e7').length, 0, 'guard of a tombstoned target is not restored')
    // Re-import is a no-op for guards.
    const again = target.importSubject(exported, { tombstones: ['e7'] })
    assert.equal(again.recallGuards, 0)
  } finally {
    source.close()
    target.close()
  }
})

test('index export/import roundtrip: all 15 v6 tables, tombstones skip targets and owners', () => {
  const source = new LifeStore(':memory:')
  const target = new LifeStore(':memory:')
  try {
    source.addSubject('s1', 'src')
    seedV6(source, 's1')
    const exported = source.exportSubject('s1', { includePrivate: true })
    const expected = {
      contextTags: 3, contextVocab: 1, groups: 1, itemGroups: 1, recallGuards: 2, documents: 2,
      documentVersions: 1, documentsFts: 1, documentProposals: 1, entities: 2, entityAliases: 1,
      relations: 1, relationEvidence: 1, graphExtractionCandidates: 1, graphExtractionRuns: 1,
    }
    for (const [key, count] of Object.entries(expected)) {
      assert.equal(exported[key].length, count, `export ${key}`)
    }

    target.addSubject('s1', 'dst')
    const result = target.importSubject(exported)
    for (const [key, count] of Object.entries(expected)) {
      if (key === 'documentsFts') assert.equal(result.documentsFts, 1)
      else assert.equal(result[key], count, `import ${key}`)
    }
    assert.deepEqual(target.importSubject(exported).recallGuards, 0, 'second import is idempotent')
    const roundtrip = target.exportSubject('s1', { includePrivate: true })
    for (const [key, count] of Object.entries(expected)) {
      assert.equal(roundtrip[key].length, count, `roundtrip ${key}`)
    }
    assert.equal(roundtrip.documentsFts[0].document_id, 'doc1')

    // Tombstone 'e1': owner tags, guard target, relation evidence and graph
    // candidates that depend on e1 are skipped; independent rows survive.
    const filtered = new LifeStore(':memory:')
    try {
      filtered.addSubject('s1', 'dst')
      const out = filtered.importSubject(exported, { tombstones: ['e1'] })
      assert.equal(out.contextTags, 2)
      assert.equal(out.recallGuards, 1)
      assert.equal(out.relations, 0)
      assert.equal(out.relationEvidence, 0)
      assert.equal(out.graphExtractionCandidates, 0)
      assert.equal(out.documents, 2)
      assert.equal(out.entities, 2)
    } finally { filtered.close() }

    // Tombstone 'document:doc1' + 'entity:ent1': documents, versions, FTS,
    // proposals, entities, aliases and edges from ent1 are skipped.
    const docFiltered = new LifeStore(':memory:')
    try {
      docFiltered.addSubject('s1', 'dst')
      const out = docFiltered.importSubject(exported, { tombstones: ['document:doc1', 'entity:ent1'] })
      assert.equal(out.documents, 1)
      assert.equal(out.documentVersions, 0)
      assert.equal(out.documentsFts, 0)
      assert.equal(out.documentProposals, 0)
      assert.equal(out.entities, 1)
      assert.equal(out.entityAliases, 0)
      assert.equal(out.relations, 0)
      assert.equal(out.skippedV6.documents, 1)
    } finally { docFiltered.close() }
  } finally {
    source.close()
    target.close()
  }
})

test('importSubject skips purged inferences: graph receipts/candidates and source=process tags', () => {
  const source = new LifeStore(':memory:')
  try {
    source.addSubject('s1', 'src')
    seedV6(source, 's1')
    // A process-written tag older than the purge watermark.
    source.db.prepare(`INSERT INTO context_tags (id, subject_id, owner_kind, owner_id, dim, value, source, confidence, state, created_at, updated_at)
      VALUES ('tag-process-old', 's1', 'episode', 'e2', 'state', 'worry', 'process', 0.9, 'active', 5, 5)`).run()
    const exported = source.exportSubject('s1', { includePrivate: true })
    const target = new LifeStore(':memory:')
    try {
      target.addSubject('s1', 'dst')
      const out = target.importSubject(exported, { purgeBefore: 10 })
      assert.equal(out.skippedPurgedV6.contextTags, 2, 'source=process tags at/before purge skipped')
      assert.equal(out.contextTags, 2, 'owner/rule/import tags keep')
      assert.equal(out.graphExtractionCandidates, 0)
      assert.equal(out.graphExtractionRuns, 0)
      assert.equal(out.skippedPurgedV6.graphExtractionCandidates, 1)
      assert.equal(out.skippedPurgedV6.graphExtractionRuns, 1)
      assert.equal(out.documents, 2, 'documents are canonical and not purged')
      assert.equal(out.relations, 1, 'user_direct relation is not purged')
    } finally { target.close() }
  } finally { source.close() }
})

test('restore merge filters v6 tables by tombstone and keeps the live newer guard', () => {
  const store = new LifeStore(':memory:')
  const live = new LifeStore(':memory:')
  try {
    store.addSubject('s1', 'restored')
    seedV6(store, 's1')
    live.addSubject('s1', 'live')
    // Live store holds a newer guard for e2 and an old one for the dead e1.
    live.db.prepare(`INSERT INTO recall_guards (id, subject_id, target_kind, target_id, policy, reason, authorization_ref, created_at, updated_at, revoked_at)
      VALUES ('live-e2', 's1', 'episode', 'e2', 'private', 'live', NULL, 50, 999, NULL),
             ('live-e1', 's1', 'episode', 'e1', 'never_mention', NULL, NULL, 50, 500, NULL)`).run()
    const check = {
      isFiltered: (record) => record.id === 'e1' || (Array.isArray(record.derived_from) && record.derived_from.includes('e1')),
      governance: { activeRevocations: [] },
    }
    const result = applyRestoreMerge(store, check, { liveStore: live })

    // Snapshot rows depending on e1 are gone.
    assert.deepEqual(store.db.prepare('SELECT id FROM context_tags ORDER BY id').all().map((row) => row.id), ['tag2', 'tag3'])
    assert.deepEqual(store.db.prepare('SELECT id FROM relations').all(), [])
    assert.deepEqual(store.db.prepare('SELECT id FROM relation_evidence').all(), [])
    assert.deepEqual(store.db.prepare('SELECT id FROM graph_extraction_candidates').all(), [])
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM graph_extraction_runs').get().n, 1)
    // Guard merge: one row per (target_kind,target_id); e1 (tombstoned) is not
    // restored, e2 takes the live store's newer updated_at.
    const guards = store.db.prepare('SELECT id, target_id, policy, updated_at FROM recall_guards ORDER BY target_id').all()
    assert.deepEqual(guards.map((row) => [row.target_id, row.policy, row.updated_at]), [['e2', 'private', 999]])
    assert.equal(result.recallGuardsFromLive, 1)
    assert.equal(result.v6TableCounts.recall_guards, 1)
    assert.equal(result.v6TableCounts.context_tags, 2)
    assert.equal(result.v6TableCounts.documents, 2)
    assert.equal(result.v6TableCounts.entities, 2)
    assert.equal(result.v6TableCounts.entity_aliases, 1)
    assert.equal(result.v6TableCounts.document_versions, 1)
    assert.equal(result.v6TableCounts.documents_fts, 1)
    assert.equal(result.v6TableCounts.document_proposals, 1)
  } finally {
    store.close()
    live.close()
  }
})
