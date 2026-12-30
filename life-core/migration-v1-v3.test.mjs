import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'

// 迁移前加密备份所需的 32 字节 key（测试专用常量，不是任何真实部署 key）。
const BACKUP_KEY = Buffer.alloc(32, 0x5a)

// v1 → v4 迁移回归（经版本化迁移运行器；v0.8 起 v4 为当前 schema）。
//
// 依据 life-core/migrations.mjs：前检 → 加密备份 → 按版本 DDL/回填（v1 基表、
// v2 给 open_decisions 补 11 列、v3 把文本 confidence 回填成数字、v4 新表 + FTS token 回填）→ 后检。
// 这里构造一个“老库”：只有 v1 标记、open_decisions 是补列前的 7 列形状、
// confidence 仍是模型回填前的文本 'high'，另放一条 episode 一条 candidate 验证数据保留。

const OPEN_DECISION_ADDED_COLUMNS = [
  'options_json', 'wait_condition_json', 'condition_status', 'review_at', 'expected_outcome',
  'action_ref', 'action_idempotency_key', 'result_ref', 'wake_id', 'provenance', 'expires_at',
]

function seedLegacyV1(path) {
  const db = new DatabaseSync(path)
  try {
    const now = 1700000000000
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`)
    db.exec(`CREATE TABLE open_decisions (
      id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, question TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', context TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    db.exec(`CREATE TABLE subjects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL)`)
    db.exec(`CREATE TABLE episodes (
      id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, session_id TEXT, turn_id TEXT, seq INTEGER,
      kind TEXT NOT NULL, role TEXT, content TEXT NOT NULL, source_id TEXT, created_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0)`)
    db.exec(`CREATE TABLE encoding_candidates (
      id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
      source_ref TEXT, status TEXT NOT NULL DEFAULT 'candidate', confidence REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}')`)
    db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (1, ?)').run(now)
    db.prepare('INSERT INTO subjects(id, name, created_at) VALUES (?, ?, ?)').run('default', 'v1 subject', now)
    db.prepare(`INSERT INTO episodes (id, subject_id, session_id, turn_id, seq, kind, role, content, source_id, created_at, deleted)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
      'ep-v1', 'default', 'sess-1', 'turn-1', 1, 'message', 'user', 'v1 保留下来的经历', null, now)
    db.prepare(`INSERT INTO open_decisions (id, subject_id, question, status, context, created_at, updated_at)
                VALUES (?, ?, ?, 'open', ?, ?, ?)`).run('dec-v1', 'default', '继续吗？', 'legacy context', now, now)
    db.prepare(`INSERT INTO encoding_candidates (id, subject_id, kind, content, source_ref, status, confidence, created_at, updated_at, payload_json)
                VALUES (?, ?, ?, ?, ?, 'candidate', 'high', ?, ?, '{}')`).run(
      'cand-v1', 'default', 'fact', '旧候选', 'ep-v1', now, now)
  } finally {
    db.close()
  }
}

function withLegacyDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-migration-v1-v3-'))
  try {
    const dbPath = join(dir, 'life.db')
    seedLegacyV1(dbPath)
    return fn(dbPath, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function migrationVersions(store) {
  return store.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version)
}

function columnNames(store, table) {
  return store.db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
}

test('v1 旧库打开后迁移到 v5：补列、回填 confidence、数据保留', () => withLegacyDir((dbPath) => {
  const store = new LifeStore(dbPath, { backupKey: BACKUP_KEY })
  try {
    assert.deepEqual(migrationVersions(store), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], 'schema_migrations 必须恰好补到 1/2/3/4/5/6')

    const columns = new Set(columnNames(store, 'open_decisions'))
    for (const name of OPEN_DECISION_ADDED_COLUMNS) {
      assert.ok(columns.has(name), `open_decisions 缺少迁移列 ${name}`)
    }

    // 旧行必须保留，且新列拿到默认值（ALTER TABLE 对已存在行生效）。
    const decision = store.db.prepare('SELECT * FROM open_decisions WHERE id = ?').get('dec-v1')
    assert.ok(decision, 'open_decisions 旧行在迁移后必须还在')
    assert.equal(decision.question, '继续吗？')
    assert.equal(decision.context, 'legacy context')
    assert.equal(decision.options_json, '[]')
    assert.equal(decision.wait_condition_json, '{}')
    assert.equal(decision.condition_status, 'pending')
    assert.equal(decision.expires_at, null)

    // 旧文本 confidence（'high'）必须被回填成数字 0.9，而不是丢行。
    const candidate = store.db.prepare('SELECT * FROM encoding_candidates WHERE id = ?').get('cand-v1')
    assert.ok(candidate, 'encoding_candidates 旧行在迁移后必须还在')
    assert.equal(candidate.content, '旧候选')
    assert.equal(candidate.confidence, 0.9)
    assert.equal(typeof candidate.confidence, 'number')

    // 普通数据保留原样。
    assert.equal(store.getEpisode('ep-v1').content, 'v1 保留下来的经历')
    assert.equal(store.listEpisodes('default').length, 1)

    // 回填动作留下审计记录，便于之后追查迁移（不是静默改数）。
    const audit = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'candidate_confidence_normalized'").get().n
    assert.equal(audit, 1)
  } finally {
    store.close()
  }
}))

test('v5 库重复打开幂等：版本行、列、confidence、审计都不再变化', () => withLegacyDir((dbPath) => {
  let store = new LifeStore(dbPath, { backupKey: BACKUP_KEY })
  store.close()

  store = new LifeStore(dbPath, { backupKey: BACKUP_KEY })
  try {
    assert.deepEqual(migrationVersions(store), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], '重复打开不得再插版本行')
    const columnCount = columnNames(store, 'open_decisions').length
    assert.equal(columnCount, new Set(columnNames(store, 'open_decisions')).size, '重复打开不得出现重复列')
    assert.equal(columnCount, 7 + OPEN_DECISION_ADDED_COLUMNS.length)

    const candidate = store.db.prepare('SELECT confidence FROM encoding_candidates WHERE id = ?').get('cand-v1')
    assert.equal(candidate.confidence, 0.9, '已回填的 confidence 不应被再次改写')

    const audit = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'candidate_confidence_normalized'").get().n
    assert.equal(audit, 1, '第二次打开不得再记一次回填审计')

    assert.equal(store.getEpisode('ep-v1').content, 'v1 保留下来的经历')
  } finally {
    store.close()
  }
}))

test('v1 库与新建 v5 库的 open_decisions 列集合一致', () => withLegacyDir((dbPath) => {
  const migrated = new LifeStore(dbPath, { backupKey: BACKUP_KEY })
  const migratedColumns = columnNames(migrated, 'open_decisions').sort()
  migrated.close()

  const fresh = new LifeStore(':memory:')
  try {
    const freshColumns = columnNames(fresh, 'open_decisions').sort()
    assert.deepEqual(migratedColumns, freshColumns, '迁移后的旧表列必须与新建表一致')
    assert.deepEqual(migrationVersions(fresh), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], '新库直接从 v6 开始')
  } finally {
    fresh.close()
  }
}))
