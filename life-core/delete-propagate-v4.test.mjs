/**
 * v0.8 batch 2 — delete/restore propagation for the v4 tables + CLI migration.
 *
 *  - delete-inventory inventories + verifies the v4 tables (memory_entries,
 *    memory_entries_fts, episodes_fts_tokens, embeddings, embedding_meta,
 *    sleep_*);
 *  - restore-package drops filtered episodes from BOTH lexical tables
 *    (legacy episodes_fts + bigram episodes_fts_tokens — the b01 leftover),
 *    filters memory_entries by evidence lineage, removes their FTS rows, drops
 *    orphan embeddings and flags embedding_meta = rebuild_required;
 *  - `cli.mjs migrate` runs under WriterLease, refuses without a 32-byte key
 *    (MIGRATION_BACKUP_KEY_MISSING, nothing written), and --dry-run mutates
 *    nothing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { contentHash } from './text-index.mjs'
import { buildDeleteInventory, deleteWithInventory } from './delete-inventory.mjs'
import { applyRestoreMerge } from './restore-package.mjs'
import { getSchemaVersion } from './migrations.mjs'
import { WriterLease } from './writer-lease.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const NOW = 1_700_000_000_000
const V4_TABLES = [
  'memory_entries_fts', 'memory_entries', 'episodes_fts_tokens', 'embeddings',
  'embedding_meta', 'sleep_runs', 'sleep_preimages', 'sleep_watermarks',
]
const V5_TABLES = ['process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence']
const V6_TABLES = [
  'context_tags', 'context_vocab', 'groups', 'item_groups', 'recall_guards',
  'documents', 'document_versions', 'documents_fts', 'document_proposals',
  'entities', 'entity_aliases', 'relations', 'relation_evidence',
  'graph_extraction_candidates', 'graph_extraction_runs',
]

function tempDir(t, prefix = 'life-b2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runCli(args, env = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, LIFE_BACKUP_KEY: '', ...env },
  })
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

/** Build a v3-shaped database by stripping the v4 objects from a fresh file. */
function makeV3Database(dir) {
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')
  store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  store.appendEpisode({ id: 'ep-1', subjectId: 's1', content: '我喜欢在傍晚散步，苹果很甜。', role: 'user', sourceId: 'src-1', createdAt: NOW })
  store.appendEpisode({ id: 'ep-2', subjectId: 's1', content: '周末去云栖市图书馆还书。', role: 'user', sourceId: 'src-1', createdAt: NOW + 1 })
  store.addCandidate({ id: 'c-1', subjectId: 's1', kind: 'fact', content: '苹果很甜', sourceRef: 'ep-1', confidence: 0.8 })
  store.close()
  const db = new DatabaseSync(dbPath)
  try {
    for (const table of V4_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of V5_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of V6_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.exec('DROP TABLE IF EXISTS initiatives')
    db.exec('DROP TABLE IF EXISTS identity_proposals')
    db.exec('DELETE FROM schema_migrations WHERE version IN (4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19)')
  } finally { db.close() }
  return dbPath
}

function readSchemaVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return getSchemaVersion(db) } finally { db.close() }
}

function objectNames(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
  } finally { db.close() }
}

/* ------------------------------- delete ---------------------------------- */

test('delete-inventory inventories and verifies the v4 tables (memory_entries, FTS tokens, embeddings, sleep_*)', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')
  store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '用户喜欢苹果。', role: 'user', sourceId: 'src-1' })
  store.addCandidate({ id: 'c1', subjectId: 's1', kind: 'fact', content: '用户喜欢苹果。', sourceRef: 'e1', confidence: 0.8 })
  const entry = store.insertMemoryEntry({
    id: 'entry-1', subject_id: 's1', kind: 'fact', content: '用户喜欢苹果。',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' }]),
  })
  // embeddings / embedding_meta / sleep_* rows (written directly: batch 3/4 own their APIs)
  store.db.prepare(`INSERT INTO embeddings(owner_type, owner_id, model, dim, normalize, content_hash, vector, created_at)
    VALUES ('episode', 'e1', 'bge-small-zh-v1.5', 4, 1, ?, ?, ?)`).run(contentHash('用户喜欢苹果。'), Buffer.alloc(16), NOW)
  store.db.prepare(`INSERT OR REPLACE INTO embedding_meta(id, model_id, dim, metric, normalize, status, total_rows, embedded_rows, updated_at)
    VALUES (1, 'bge-small-zh-v1.5', 4, 'cosine', 1, 'ready', 1, 1, ?)`).run(NOW)
  store.db.prepare(`INSERT INTO sleep_runs(run_id, subject_id, epoch, run_key, status, started_at)
    VALUES ('run-1', 's1', 1, 's1:2026-12-25:nightly', 'succeeded', ?)`).run(NOW)
  store.db.prepare(`INSERT INTO sleep_preimages(id, subject_id, scope, snapshot_json, entry_count, sha256, created_at)
    VALUES ('pre-1', 's1', 'entries', '{}', 0, ?, ?)`).run('0'.repeat(64), NOW)
  store.db.prepare(`INSERT INTO sleep_watermarks(subject_id, updated_at) VALUES ('s1', ?)`).run(NOW)
  store.close()

  const inventory = buildDeleteInventory({ dbPath })
  assert.equal(inventory.counts.memory_entries, 1)
  assert.equal(inventory.counts.embeddings, 1)
  assert.equal(inventory.counts.embedding_meta, 1)
  assert.equal(inventory.counts.sleep_runs, 1)
  assert.equal(inventory.counts.sleep_preimages, 1)
  assert.equal(inventory.counts.sleep_watermarks, 1)
  assert.equal(inventory.fts5.rows, 1, 'legacy episodes_fts count is unchanged')
  assert.equal(inventory.fts5.tokensRows, 1, 'episodes_fts_tokens row count is verified separately')
  assert.equal(inventory.fts5.entryFtsRows, 1, 'memory_entries_fts row count is verified separately')

  const scope = (id) => inventory.items.find((item) => item.id === `scope:${id}`)
  for (const id of ['fts5', 'episodes_fts_tokens', 'memory_entries', 'embeddings', 'sleep']) {
    assert.ok(scope(id), `missing scope item ${id}`)
    assert.equal(scope(id).kind, 'db_scope')
    assert.equal(scope(id).plan, 'delete_with_db')
  }
  assert.equal(scope('episodes_fts_tokens').rows, 1)
  assert.equal(scope('memory_entries').rows, 2, 'entries + entry FTS rows')
  assert.equal(scope('memory_entries').detail.memory_entries, 1)
  assert.equal(scope('memory_entries').detail.memory_entries_fts, 1)
  assert.equal(scope('embeddings').rows, 2)
  assert.equal(scope('sleep').rows, 3)
  assert.ok(entry.id)

  const ledgerDir = join(dir, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const receipt = deleteWithInventory({
    dbPath, ledgerPath: join(ledgerDir, 'ledger.db'), hwmPath: join(ledgerDir, 'ledger.hwm'),
    allowUnauthenticated: true, reason: 'user_delete',
  })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.verification.dbAbsent, true)
  assert.equal(receipt.verification.fts5Absent, true)
  assert.equal(receipt.verification.fts5TokensAbsent, true)
  assert.equal(receipt.verification.entriesFtsAbsent, true)
  assert.deepEqual(receipt.verification.v4TablesAbsent, {
    memory_entries: true, embeddings: true, embedding_meta: true,
    sleep_runs: true, sleep_preimages: true, sleep_watermarks: true,
    episodes_fts_tokens: true, memory_entries_fts: true,
  })
  for (const id of ['scope:memory_entries', 'scope:episodes_fts_tokens', 'scope:embeddings', 'scope:sleep']) {
    assert.ok(receipt.local.deleted.includes(id), `receipt should record ${id} deleted`)
  }
  assert.equal(existsSync(dbPath), false)
})

/* ------------------------------- restore --------------------------------- */

test('restore merge filters memory_entries by evidence lineage, clears both episode FTS tables and flags vectors for rebuild', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '被墓碑的片段', createdAt: NOW })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: '正常片段', createdAt: NOW + 1 })
  store.addCandidate({ id: 'c1', subjectId: 's1', kind: 'fact', content: '条目一', sourceRef: 'e1' })
  store.addCandidate({ id: 'c2', subjectId: 's1', kind: 'fact', content: '条目二', sourceRef: 'e2' })
  store.insertMemoryEntry({
    id: 'm1', subject_id: 's1', kind: 'fact', content: '条目一',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' }]),
  })
  store.insertMemoryEntry({
    id: 'm2', subject_id: 's1', kind: 'fact', content: '条目二',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e2' }, { type: 'candidate', id: 'c2' }]),
  })
  // a tombstoned entry that cites the filtered episode must be removed too
  store.insertMemoryEntry({
    id: 'm3', subject_id: 's1', kind: 'fact', content: '已撤下但仍引用 e1', status: 'tombstoned',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' }]),
  })
  for (const [ownerType, ownerId] of [['episode', 'e1'], ['episode', 'e2'], ['memory_entry', 'm1'], ['memory_entry', 'm2']]) {
    store.db.prepare(`INSERT INTO embeddings(owner_type, owner_id, model, dim, normalize, content_hash, vector, created_at)
      VALUES (?, ?, 'bge-small-zh-v1.5', 4, 1, ?, ?, ?)`).run(ownerType, ownerId, contentHash(ownerId), Buffer.alloc(16), NOW)
  }
  store.db.prepare(`INSERT OR REPLACE INTO embedding_meta(id, model_id, dim, metric, normalize, status, total_rows, embedded_rows, updated_at)
    VALUES (1, 'bge-small-zh-v1.5', 4, 'cosine', 1, 'ready', 4, 4, ?)`).run(NOW)

  const check = {
    isFiltered: (record) => record.id === 'e1' || (Array.isArray(record.derived_from) && record.derived_from.includes('e1')),
    governance: { activeRevocations: [] },
  }
  const result = applyRestoreMerge(store, check)

  // episodes: e1 removed; its legacy FTS row AND episodes_fts_tokens row are gone.
  assert.equal(store.getEpisode('e1'), undefined)
  assert.ok(store.getEpisode('e2'))
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM episodes_fts WHERE episode_id = 'e1'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM episodes_fts_tokens WHERE episode_id = 'e1'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM episodes_fts_tokens WHERE episode_id = 'e2'").get().n, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 1)

  // memory_entries: m1 (and m3) filtered by evidence lineage; m2 kept with its FTS row.
  assert.equal(store.getMemoryEntry('m1'), undefined)
  assert.equal(store.getMemoryEntry('m3'), undefined)
  assert.ok(store.getMemoryEntry('m2'))
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM memory_entries_fts WHERE entry_id = 'm1'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM memory_entries_fts WHERE entry_id = 'm2'").get().n, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries_fts').get().n, 1)
  assert.deepEqual(store.searchEntriesFts('条目二', 10).map((row) => row.id), ['m2'])

  // embeddings: only m2's vector survives; embedding_meta requires a rebuild.
  const owners = store.db.prepare('SELECT owner_type, owner_id FROM embeddings ORDER BY owner_id').all()
    .map((row) => ({ owner_type: row.owner_type, owner_id: row.owner_id }))
  assert.deepEqual(owners, [
    { owner_type: 'episode', owner_id: 'e2' },
    { owner_type: 'memory_entry', owner_id: 'm2' },
  ])
  assert.equal(store.db.prepare('SELECT status FROM embedding_meta WHERE id = 1').get().status, 'rebuild_required')
  assert.equal(result.reindex.rebuild_required, true)
  assert.equal(result.derivedCleanup.embeddings, 2, 'embeddings of e1 and m1 are dropped')
  assert.equal(result.v4TableCounts.memory_entries, 1)
  assert.equal(result.v4TableCounts.episodes_fts_tokens, 1)
  assert.equal(result.v4TableCounts.memory_entries_fts, 1)
  assert.equal(result.v4TableCounts.embeddings, 2)
  assert.deepEqual(result.filtered.episodes, ['e1'])
  assert.deepEqual(result.filtered.memory_entries.sort(), ['m1', 'm3'])
  store.close()
})

/* -------------------------------- CLI migrate ----------------------------- */

test('cli migrate --dry-run migrates a /tmp copy and leaves the source v3 database byte-identical', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const before = readFileSync(dbPath)

  const res = runCli(['migrate', dbPath, '--dry-run'])
  assert.equal(res.code, 0, res.stderr)
  const report = JSON.parse(res.stdout)
  assert.equal(report.dryRun, true)
  assert.equal(report.fromVersion, 3)
  assert.equal(report.toVersion, 19)
  assert.equal(report.ok, true)
  assert.ok(report.applied.includes(4))
  assert.ok(report.applied.includes(5))

  // Source untouched: still v3, no v4 tables, bytes unchanged.
  assert.equal(readSchemaVersion(dbPath), 3)
  const names = objectNames(dbPath)
  assert.equal(names.has('memory_entries'), false)
  assert.equal(names.has('episodes_fts_tokens'), false)
  assert.deepEqual(readFileSync(dbPath), before)
})

test('cli migrate refuses without a backup key (fail-closed, nothing migrated)', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)

  const res = runCli(['migrate', dbPath])
  assert.equal(res.code, 1)
  assert.match(res.stderr, /MIGRATION_BACKUP_KEY_MISSING/)
  assert.equal(readSchemaVersion(dbPath), 3, 'no migration happened')
  assert.equal(objectNames(dbPath).has('memory_entries'), false)
  assert.equal(objectNames(dbPath).has('episodes_fts_tokens'), false)
})

test('cli migrate upgrades v3→v6 under the WriterLease with an encrypted backup and is idempotent', async (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, randomBytes(32))

  // A held WriterLease blocks the CLI migration (cross-process single writer).
  const lease = new WriterLease(dbPath, { holder: 'test-blocker', ttlMs: 15000, busyTimeoutMs: 2000 })
  await lease.acquire({ waitMs: 2000, ttlMs: 15000, autoRenew: false })
  try {
    const busy = runCli(['migrate', dbPath, '--key', keyPath], { LIFE_CLI_LEASE_WAIT_MS: '0' })
    assert.equal(busy.code, 1)
    assert.match(busy.stderr, /WRITER_LEASE_BUSY/)
    assert.equal(readSchemaVersion(dbPath), 3)
  } finally {
    lease.close()
  }

  const res = runCli(['migrate', dbPath, '--key', keyPath])
  assert.equal(res.code, 0, res.stderr)
  const report = JSON.parse(res.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.fromVersion, 3)
  assert.equal(report.toVersion, 19)
  assert.ok(report.backup?.path && existsSync(report.backup.path), 'encrypted pre-migration backup written')
  assert.match(report.backup.path, /pre-migration-v3-.*\.life$/)
  assert.equal(report.backup.keySource, 'option')

  // v4+v5 structure + data preserved (episodes 2, token coverage = live episodes).
  assert.equal(readSchemaVersion(dbPath), 19)
  const names = objectNames(dbPath)
  for (const table of V4_TABLES) assert.ok(names.has(table), `missing v4 table ${table}`)
  for (const table of V5_TABLES) assert.ok(names.has(table), `missing v5 table ${table}`)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n, 2)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 2)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM encoding_candidates').get().n, 1, 'candidates preserved')
  } finally { db.close() }

  // Running migrate again is a no-op (no second backup, nothing applied).
  const again = runCli(['migrate', dbPath, '--key', keyPath])
  assert.equal(again.code, 0, again.stderr)
  const noop = JSON.parse(again.stdout)
  assert.equal(noop.noop, true)
  assert.equal(noop.applied.length, 0)
  assert.equal(noop.backup, null)
  assert.equal(readSchemaVersion(dbPath), 19)
})

test('cli migrate validates target and database path (exit codes 2 / 1)', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)

  const badTarget = runCli(['migrate', dbPath, '--to=20'])
  assert.equal(badTarget.code, 2)
  assert.match(badTarget.stderr, /CLI_USAGE/)

  const missing = runCli(['migrate', join(dir, 'nope.db'), '--dry-run'])
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /CLI_DB_NOT_FOUND/)

  const missingKey = runCli(['migrate', dbPath, '--key', join(dir, 'no-key.bin')])
  assert.equal(missingKey.code, 1)
  assert.match(missingKey.stderr, /CLI_BACKUP_KEY_MISSING/)
  assert.equal(readSchemaVersion(dbPath), 3)
})
