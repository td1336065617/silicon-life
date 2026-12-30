import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { decryptBackup } from './encryption.mjs'
import {
  CURRENT_SCHEMA_VERSION, MIGRATION_CODES, MigrationError, MIGRATIONS, dryRunMigrations, getSchemaVersion,
  postMigrationCheck, preMigrationCheck, runMigrations,
} from './migrations.mjs'
import { WriterLease } from './writer-lease.mjs'

const BACKUP_KEY = Buffer.alloc(32, 0x7b)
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

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-migration-v3-v4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Build a realistic v3 database (legacy tables + old FTS + data, no v4 tables). */
function makeV3Database(dir) {
  const dbPath = join(dir, 'life.db')
  let store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')
  store.addSource({ id: 'src-1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  const episodes = [
    ['ep-1', '我喜欢在傍晚散步，苹果很甜。'],
    ['ep-2', '周末去云栖市图书馆还书。'],
    ['ep-3', '把旧吉他卖了换电子琴。'],
    ['ep-4', '响应头 X-RateLimit-Remaining 归零时要退避。'],
  ]
  for (const [id, content] of episodes) {
    store.appendEpisode({ id, subjectId: 's1', content, sourceId: 'src-1', createdAt: 1_700_000_000_000 })
  }
  store.appendEpisode({ id: 'ep-deleted', subjectId: 's1', content: '这条后来被删了', sourceId: 'src-1' })
  store.deleteEpisode('ep-deleted')
  store.addCandidate({ id: 'c-1', subjectId: 's1', kind: 'fact', content: '苹果很甜', sourceRef: 'ep-1', confidence: 0.8 })
  store.addCandidate({ id: 'c-2', subjectId: 's1', kind: 'preference', content: '喜欢傍晚散步', sourceRef: 'ep-1', confidence: 0.7 })
  store.close()

  // Strip everything v4 so the file is indistinguishable from a real v3 database.
  const db = new DatabaseSync(dbPath)
  try {
    for (const table of V4_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of V5_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of V6_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.exec('DROP TABLE IF EXISTS initiatives')
    db.exec('DROP TABLE IF EXISTS identity_proposals')
    db.exec('DELETE FROM schema_migrations WHERE version IN (4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19)')
    // Legacy text confidence written by an older process (REAL affinity keeps it TEXT).
    db.prepare(`INSERT INTO encoding_candidates
      (id, subject_id, kind, content, source_ref, status, confidence, created_at, updated_at, payload_json)
      VALUES ('c-legacy', 's1', 'fact', '旧文本置信度', 'ep-2', 'candidate', 'high', 0, 0, '{}')`).run()
  } finally {
    db.close()
  }
  return dbPath
}

function snapshotEpisodes(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT id, subject_id, content, deleted, created_at FROM episodes ORDER BY id').all()
  } finally { db.close() }
}

test('前检：合法 v3 不被“还不是 v4”误拒；未知版本/版本缺口被拒', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const pre = preMigrationCheck(db)
    assert.equal(pre.ok, true, pre.errors.join('; '))
    assert.equal(pre.fromVersion, 3)
    assert.equal(pre.integrity, 'ok')
    assert.equal(pre.targetVersion, CURRENT_SCHEMA_VERSION)
    assert.equal(pre.knownVersions.includes(3), true)
  } finally { db.close() }

  // 未知/未来版本
  const futurePath = join(dir, 'future.db')
  const future = new LifeStore(futurePath)
  future.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (20, 1)').run()
  future.close()
  const fdb = new DatabaseSync(futurePath, { readOnly: true })
  try {
    const pre = preMigrationCheck(fdb)
    assert.equal(pre.ok, false)
    assert.ok(pre.errors.some((error) => error.includes('unknown/future')))
  } finally { fdb.close() }
  assert.throws(() => runMigrations({ dbPath: futurePath, backupKey: BACKUP_KEY }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.PRE_CHECK_FAILED)
    return true
  })

  // 版本历史缺口（删掉 version 2 行）
  const gapPath = makeV3Database(join(dir, 'gap'))
  const gap = new DatabaseSync(gapPath)
  gap.prepare('DELETE FROM schema_migrations WHERE version = 2').run()
  gap.close()
  const gdb = new DatabaseSync(gapPath, { readOnly: true })
  try {
    const pre = preMigrationCheck(gdb)
    assert.equal(pre.ok, false)
    assert.ok(pre.errors.some((error) => error.includes('gap')))
  } finally { gdb.close() }
})

test('v3→v4：后检通过、数据保留、token 回填覆盖、旧表双写兼容、加密备份可恢复', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const episodesBefore = snapshotEpisodes(dbPath)

  const report = runMigrations({ dbPath, backupKey: BACKUP_KEY, now: () => 1_800_000_000_000 })
  assert.equal(report.ok, true)
  assert.equal(report.fromVersion, 3)
  assert.equal(report.toVersion, 19)
  assert.deepEqual(report.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(report.noop, false)
  assert.equal(report.postCheck.ok, true, report.postCheck.errors.join('; '))
  assert.equal(report.postCheck.checks.counts.live, 4)
  assert.equal(report.postCheck.checks.counts.tokens, 4)
  assert.equal(report.postCheck.checks.counts.orphans, 0)
  assert.equal(report.postCheck.checks.counts.missing, 0)

  // 加密备份：文件存在、0600、可解密、恢复出来仍是 v3（没有 v4 表）。
  assert.ok(report.backup, '已有库升级必须先做加密备份')
  assert.ok(existsSync(report.backup.path))
  assert.equal(statSync(report.backup.path).mode & 0o077, 0)
  assert.equal(sha256(readFileSync(report.backup.path)), report.backup.sha256)
  const restorePath = join(dir, 'restore.db')
  decryptBackup(report.backup.path, restorePath, BACKUP_KEY)
  const restore = new DatabaseSync(restorePath, { readOnly: true })
  try {
    assert.equal(restore.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 3)
    assert.equal(restore.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'memory_entries'").get(), undefined)
    assert.equal(restore.prepare('SELECT COUNT(*) AS n FROM episodes').get().n, 5)
  } finally { restore.close() }

  // 数据守恒（L4）：episodes 逐行完全不变，candidates 不丢。
  const after = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.deepEqual(after.prepare('SELECT id, subject_id, content, deleted, created_at FROM episodes ORDER BY id').all(), episodesBefore)
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM encoding_candidates').get().n, 3)
    assert.deepEqual(after.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    // 新表存在且为空（embeddings 初始为空；memory_entries 不自动回填旧 promoted）。
    for (const table of ['memory_entries', 'embeddings', 'sleep_runs', 'sleep_preimages', 'sleep_watermarks']) {
      assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table)
    }
    const meta = after.prepare('SELECT * FROM embedding_meta WHERE id = 1').get()
    assert.ok(meta)
    assert.equal(meta.status, 'disabled')
    assert.equal(meta.model_id, 'bge-small-zh-v1.5')
    assert.equal(meta.dim, 512)
    // 旧 episodes_fts 保留一版且与新 token 表行数一致（活片段 4 条）。
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM episodes_fts').get().n, 4)
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 4)
    // token 内容确为 bigram 流（“苹果”以独立 token 存在）。
    const row = after.prepare("SELECT content_tokens FROM episodes_fts_tokens WHERE episode_id = 'ep-1'").get()
    assert.ok(row.content_tokens.split(' ').includes('苹果'))
    assert.equal(after.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally { after.close() }

  // 新代码查询命中中文两字词与长句（迁移后的真实数据）。
  const reopened = new LifeStore(dbPath)
  try {
    assert.deepEqual(reopened.searchEpisodes('苹果').map((row) => row.id), ['ep-1'])
    assert.deepEqual(reopened.searchEpisodes('喜欢').map((row) => row.id), ['ep-1'])
    assert.ok(reopened.searchEpisodes('我傍晚的时候喜欢出门走走').some((row) => row.id === 'ep-1'))
    assert.ok(reopened.searchEpisodes('X-RateLimit-Remaining').some((row) => row.id === 'ep-4'))
    // 软删的 episode 不进结果
    assert.equal(reopened.searchEpisodes('后来被删').length, 0)
  } finally { reopened.close() }
})

test('幂等：v5 上重跑不应用任何步骤、不重复写版本/备份；LifeStore 再次打开无需 backupKey', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const first = runMigrations({ dbPath, backupKey: BACKUP_KEY })
  assert.deepEqual(first.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  const second = runMigrations({ dbPath, backupKey: BACKUP_KEY })
  assert.equal(second.noop, true)
  assert.deepEqual(second.applied, [])
  assert.equal(second.backup, null)
  assert.equal(second.postCheck.ok, true)

  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version)
    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 4)
  } finally { db.close() }

  // 已在 v5：打开不会再要求备份 key，且连续两次打开数据/版本不变。
  const a = new LifeStore(dbPath)
  assert.equal(a.migration.noop, true)
  assert.equal(a.migration.postCheck.ok, true)
  a.close()
  const b = new LifeStore(dbPath)
  assert.equal(b.migration.noop, true)
  assert.equal(getSchemaVersion(b.db), 19)
  b.close()
})

test('dry-run：在 /tmp 副本上迁移并后检，源库逐字节不变', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  const beforeBytes = readFileSync(dbPath)
  const beforeHash = sha256(beforeBytes)
  const beforeWal = existsSync(`${dbPath}-wal`)

  const report = dryRunMigrations({ dbPath })
  assert.equal(report.dryRun, true)
  assert.deepEqual(report.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(report.postCheck.ok, true, report.postCheck.errors.join('; '))
  assert.equal(report.backup, null, 'dry-run 不需要也不应生成真备份')

  // 源库没被写：字节哈希不变、仍是 v3、没有 v4 表。
  assert.equal(sha256(readFileSync(dbPath)), beforeHash, 'dry-run 不得改动源库文件')
  assert.equal(existsSync(`${dbPath}-wal`), beforeWal)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(db), 3)
    assert.equal(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'memory_entries'").get(), undefined)
  } finally { db.close() }

  // dry-run 之后真迁移仍可正常执行。
  const real = runMigrations({ dbPath, backupKey: BACKUP_KEY })
  assert.deepEqual(real.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(real.postCheck.ok, true)
})

test('后检强校验：缺表拒启；token 覆盖在迁移当次严格、后续打开降级为 warning', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  runMigrations({ dbPath, backupKey: BACKUP_KEY })

  // 缺表 → 后续打开直接 POST_CHECK_FAILED（强校验）。
  const missingPath = join(dir, 'missing.db')
  const copy = new DatabaseSync(dbPath)
  copy.exec(`VACUUM INTO '${missingPath.replaceAll("'", "''")}'`)
  copy.close()
  const broken = new DatabaseSync(missingPath)
  broken.exec('DROP TABLE memory_entries')
  broken.close()
  assert.throws(() => runMigrations({ dbPath: missingPath, backup: false }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.POST_CHECK_FAILED)
    assert.ok(error.details.errors.some((line) => line.includes('missing table: memory_entries')))
    return true
  })

  // 少一个 token 行：严格后检失败；普通打开只给 warning（legacy/restore 路径可能漂移）。
  const driftPath = join(dir, 'drift.db')
  const copy2 = new DatabaseSync(dbPath)
  copy2.exec(`VACUUM INTO '${driftPath.replaceAll("'", "''")}'`)
  copy2.close()
  const drift = new DatabaseSync(driftPath)
  drift.prepare("DELETE FROM episodes_fts_tokens WHERE episode_id = 'ep-1'").run()
  const strict = postMigrationCheck(drift)
  assert.equal(strict.ok, false)
  assert.ok(strict.errors.some((line) => line.includes('live episodes have no episodes_fts_tokens row')))
  const lenient = postMigrationCheck(drift, { strictCounts: false })
  assert.equal(lenient.ok, true)
  assert.ok(lenient.warnings.some((line) => line.includes('no episodes_fts_tokens row')))
  drift.close()

  const store = new LifeStore(driftPath)
  try {
    assert.equal(store.migration.postCheck.ok, true)
    assert.ok(store.migration.postCheck.warnings.length > 0)
    // G1 (v0.8 audit): opening the store repairs the drifted token index in
    // the same transaction (a v3 writer can no longer hide episodes from
    // searchEpisodes()). After repair the episode is reachable again and the
    // token table covers all live episodes.
    assert.ok(store.ftsDriftRepair, 'drift repair must run on open')
    assert.equal(store.searchEpisodes('苹果').length, 1)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 4)
  } finally { store.close() }
  // A clean database performs no repair write on open.
  const clean = new LifeStore(driftPath)
  try { assert.equal(clean.ftsDriftRepair, null) } finally { clean.close() }
})

test('失败回滚路径：v4 步骤中途失败 → 整个 v4 事务回滚、留在 v3、备份路径写在错误里', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  // 预置一个“同名但缺列”的 embedding_meta：v4 DDL 的 IF NOT EXISTS 会跳过，
  // 随后 seedEmbeddingMeta 插入缺列失败 → 逼出 v4 步骤失败。
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE embedding_meta (id INTEGER PRIMARY KEY)')
  db.close()

  const report = []
  assert.throws(() => {
    const result = runMigrations({ dbPath, backupKey: BACKUP_KEY })
    report.push(result)
  }, (error) => {
    assert.ok(error instanceof MigrationError)
    assert.equal(error.code, MIGRATION_CODES.STEP_FAILED)
    assert.equal(error.details.version, 4)
    assert.ok(error.details.backup?.path, '失败时需要告诉恢复用哪个备份')
    return true
  })
  assert.equal(report.length, 0)

  const after = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(after), 3, 'v4 失败后版本必须仍是 3')
    assert.equal(after.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'memory_entries'").get(), undefined, 'v4 建的表必须随事务回滚')
    assert.equal(after.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'episodes_fts_tokens'").get(), undefined)
    // v3 数据仍在。
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n, 4)
    assert.equal(after.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally { after.close() }
})

test('持 WriterLease：已持有租约才能迁移；失租/未持有直接拒绝且库不被改', async (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(join(dir, 'leased'))
  const lease = new WriterLease(dbPath, { holder: 'test-migrator', ttlMs: 30_000 })
  await lease.acquire()
  try {
    const report = runMigrations({ dbPath, lease, backupKey: BACKUP_KEY })
    assert.deepEqual(report.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    assert.equal(report.postCheck.ok, true)
  } finally { lease.close() }

  const dbPath2 = makeV3Database(join(dir, 'unleased'))
  const released = new WriterLease(dbPath2, { holder: 'test-migrator-2', ttlMs: 30_000 })
  await released.acquire()
  released.release()
  try {
    assert.throws(() => runMigrations({ dbPath: dbPath2, lease: released, backupKey: BACKUP_KEY }), (error) => {
      assert.equal(error.code, MIGRATION_CODES.LEASE_LOST)
      return true
    })
  } finally { released.close() }

  const db = new DatabaseSync(dbPath2, { readOnly: true })
  try {
    assert.equal(getSchemaVersion(db), 3, '未持租约的迁移不得改库')
    assert.equal(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'memory_entries'").get(), undefined)
  } finally { db.close() }
})

test('MIGRATIONS 注册表：版本 1..10 连续、名与目标一致；缺 backupKey 时既有库升级被拒', (t) => {
  assert.deepEqual(MIGRATIONS.map((step) => step.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(CURRENT_SCHEMA_VERSION, 19)
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  assert.throws(() => runMigrations({ dbPath }), (error) => {
    assert.equal(error.code, MIGRATION_CODES.BACKUP_KEY_MISSING)
    return true
  })
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { assert.equal(getSchemaVersion(db), 3) } finally { db.close() }
})

test('部署约定：无显式 key 时从 <db dir>/keys/backup.key 取 32 字节 key，备份落 <db dir>/backups', (t) => {
  const dir = tempDir(t)
  const dbPath = makeV3Database(dir)
  mkdirSync(join(dir, 'keys'), { recursive: true, mode: 0o700 })
  const keyPath = join(dir, 'keys', 'backup.key')
  writeFileSync(keyPath, BACKUP_KEY, { mode: 0o600 })
  chmodSync(keyPath, 0o600)

  // 不传 backupKey：LifeStore 走部署约定路径
  const store = new LifeStore(dbPath)
  try {
    assert.deepEqual(store.migration.applied, [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    assert.ok(store.migration.backup?.path)
    assert.equal(store.migration.backup.keySource, `file:${keyPath}`)
  } finally { store.close() }

  const backupsDir = join(dir, 'backups')
  const files = readdirSync(backupsDir).filter((name) => name.endsWith('.life'))
  assert.equal(files.length, 1)
  assert.match(files[0], /^pre-migration-v3-/)
  // 用同一把 key 能解开备份并看到 v3。
  const restored = join(dir, 'from-keyfile.db')
  decryptBackup(join(backupsDir, files[0]), restored, BACKUP_KEY)
  const db = new DatabaseSync(restored, { readOnly: true })
  try { assert.equal(getSchemaVersion(db), 3) } finally { db.close() }
})
