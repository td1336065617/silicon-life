import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { EXIT_CODES, runStartupGuard } from './startup-guard.mjs'

const T = Object.freeze({
  walWarnBytes: 1024 * 1024, walCriticalBytes: 2 * 1024 * 1024,
  diskWarnBytes: 1024, diskCriticalBytes: 512, busyTimeoutMs: 500,
})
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
  const dir = mkdtempSync(join(tmpdir(), 'life-guard-v08-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeDb(dir) {
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'default')
  for (let index = 0; index < 6; index += 1) {
    store.appendEpisode({ id: `e${index}`, subjectId: 'default', content: `苹果很甜的测试片段 ${index}` })
  }
  store.close()
  return dbPath
}

function stripV4(dbPath) {
  const db = new DatabaseSync(dbPath)
  try {
    for (const table of V4_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of V5_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    for (const table of V6_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.exec('DROP TABLE IF EXISTS initiatives')
    db.exec('DROP TABLE IF EXISTS identity_proposals')
    db.exec('DELETE FROM schema_migrations WHERE version IN (4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19)')
  } finally { db.close() }
}

function alertCodes(report) {
  return report.alerts.map((alert) => alert.code)
}

test('v0.8 白名单：合法 v3 可启动（不因“还不是 v4”拒启）', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  stripV4(dbPath)
  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.checks.schema.status, 'ok')
  assert.equal(report.checks.schema.version, 3)
  assert.equal(report.canStart, true)
  assert.equal(report.status, 'ok', JSON.stringify(report.alerts))
  assert.equal(report.exitCode, EXIT_CODES.OK)
  assert.ok(!alertCodes(report).includes('schema_version_unknown'))
  assert.equal(report.checks.schema.migrationRun, null, 'v3 不做 v4 结构检查')
})

test('v5：白名单通过并跑 v4+v5 强结构检查', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.checks.schema.version, 19)
  assert.equal(report.checks.schema.status, 'ok')
  assert.equal(report.checks.schema.migrationRun.ok, true, JSON.stringify(report.checks.schema.migrationRun))
  assert.equal(report.status, 'ok')
  assert.equal(report.canStart, true)
})

test('v4 缺表：后检失败拒启，提示恢复备份', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const rw = new DatabaseSync(dbPath)
  rw.exec('DROP TABLE memory_entries')
  rw.close()
  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.status, 'blocked')
  assert.equal(report.canStart, false)
  assert.equal(report.exitCode, EXIT_CODES.BLOCKED)
  assert.ok(alertCodes(report).includes('schema_v4_incomplete'))
  const alert = report.alerts.find((item) => item.code === 'schema_v4_incomplete')
  assert.ok(alert.details.errors.some((line) => line.includes('missing table: memory_entries')))
  assert.match(alert.details.hint, /restore/i)
})

test('未知版本（v20）与旧版本（v2）不在白名单 → 拒启', (t) => {
  const dir = tempDir(t)
  const futurePath = makeDb(join(dir, 'future'))
  const fdb = new DatabaseSync(futurePath)
  fdb.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (20, 1)').run()
  fdb.close()
  const future = runStartupGuard({ dbPath: futurePath, thresholds: T })
  assert.equal(future.status, 'blocked')
  assert.equal(future.checks.schema.version, 20)
  assert.equal(future.checks.schema.status, 'unsupported')
  assert.ok(alertCodes(future).includes('schema_version_unknown'))

  const oldDir = join(dir, 'old')
  mkdirSync(oldDir, { recursive: true })
  const oldPath = join(oldDir, 'life.db')
  const oldStore = new LifeStore(oldPath)
  oldStore.appendEpisode({ id: 'e0', subjectId: 'default', content: '苹果' })
  oldStore.close()
  const odb = new DatabaseSync(oldPath)
  odb.exec('DELETE FROM schema_migrations WHERE version IN (3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19)')
  odb.close()
  const old = runStartupGuard({ dbPath: oldPath, thresholds: T })
  assert.equal(old.status, 'blocked')
  assert.equal(old.checks.schema.version, 2)
  assert.ok(alertCodes(old).includes('schema_version_unknown'))
})

test('v4 token 漂移：只告警不拒启（与旧 episodes_fts 计数告警同语义）', (t) => {
  const dir = tempDir(t)
  const dbPath = makeDb(dir)
  const rw = new DatabaseSync(dbPath)
  rw.prepare("DELETE FROM episodes_fts_tokens WHERE episode_id = 'e0'").run()
  rw.close()
  const report = runStartupGuard({ dbPath, thresholds: T })
  assert.equal(report.canStart, true)
  assert.equal(report.status, 'degraded')
  assert.equal(report.exitCode, EXIT_CODES.OK)
  assert.ok(alertCodes(report).includes('schema_v4_token_drift'))
  assert.equal(report.checks.schema.migrationRun.ok, true)
})
