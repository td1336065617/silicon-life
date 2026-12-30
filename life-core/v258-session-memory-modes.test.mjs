/**
 * v2.58.0 会话级记忆档位（三档）：session_memory_modes 存储 / 迁移 v15→v16 /
 * 导出导入 / 删除清单与治理链清单。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  SESSION_MEMORY_MODES, DEFAULT_SESSION_MEMORY_MODE, parseSessionMemoryMode,
  normalizeSessionMemoryMode, getSessionMemoryMode,
} from './session-modes.mjs'
import {
  CURRENT_SCHEMA_VERSION, KNOWN_SCHEMA_VERSIONS, STARTABLE_SCHEMA_VERSIONS, getSchemaVersion,
} from './migrations.mjs'
import { DB_COUNT_TABLES } from './delete-inventory.mjs'
import { LIFE_DB_TABLES } from './governance-chain-export.mjs'
import { IMPORT_EXPORT_KEYS } from './import-preview.mjs'
import { buildImportPlan } from './import-preview.mjs'
import { RESTORE_FILTER_TABLES } from './restore-package.mjs'

function openStore(t, prefix = 'life-v258-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => {
    try { store.close() } catch {}
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return { dir, store }
}

test('v2.58 档位解析：三档 + 中文别名，非法值落默认 all', () => {
  assert.deepEqual([...SESSION_MEMORY_MODES], ['long', 'work', 'all'])
  assert.equal(DEFAULT_SESSION_MEMORY_MODE, 'all')
  assert.equal(parseSessionMemoryMode('long'), 'long')
  assert.equal(parseSessionMemoryMode('WORK'), 'work')
  assert.equal(parseSessionMemoryMode('all'), 'all')
  assert.equal(parseSessionMemoryMode('长期记忆'), 'long')
  assert.equal(parseSessionMemoryMode('工作经验'), 'work')
  assert.equal(parseSessionMemoryMode('全部记忆'), 'all')
  assert.equal(parseSessionMemoryMode('bogus'), null)
  assert.equal(parseSessionMemoryMode(null), null)
  assert.equal(normalizeSessionMemoryMode('bogus'), 'all')
  assert.equal(normalizeSessionMemoryMode(undefined), 'all')
  assert.equal(normalizeSessionMemoryMode('long'), 'long')
})

test('v2.58 读写：默认 all；set 写入后 get 读到；非法 mode 抛错；clear 回落默认', (t) => {
  const { store } = openStore(t)
  assert.equal(getSessionMemoryMode(store.db, { subjectId: 'default', sessionId: 's1' }), 'all')
  assert.equal(store.getSessionMemoryMode('s1'), 'all')

  const first = store.setSessionMemoryMode({ subjectId: 'default', sessionId: 's1', mode: 'work', now: 1000 })
  assert.equal(first.mode, 'work')
  assert.equal(first.previous, 'all')
  assert.equal(first.changed, true)
  assert.equal(store.getSessionMemoryMode('s1'), 'work')

  const same = store.setSessionMemoryMode({ sessionId: 's1', mode: 'work', now: 2000 })
  assert.equal(same.changed, false)
  assert.equal(same.previous, 'work')

  const changed = store.setSessionMemoryMode({ sessionId: 's1', mode: 'long', now: 3000 })
  assert.equal(changed.previous, 'work')
  assert.equal(changed.changed, true)
  assert.equal(store.getSessionMemoryMode('s1'), 'long')

  assert.throws(
    () => store.setSessionMemoryMode({ sessionId: 's1', mode: 'bogus' }),
    (error) => error.code === 'SESSION_MODE_INVALID',
  )
  assert.throws(
    () => store.setSessionMemoryMode({ sessionId: '', mode: 'work' }),
    (error) => error.code === 'SESSION_MODE_SESSION_REQUIRED',
  )

  // 每个会话互不影响；没设过的会话还是默认 all。
  assert.equal(store.getSessionMemoryMode('s2'), 'all')

  assert.equal(store.clearSessionMemoryMode('s1').deleted, 1)
  assert.equal(store.getSessionMemoryMode('s1'), 'all')
  assert.equal(store.clearSessionMemoryMode('s1').deleted, 0)
})

test('v2.58 listSessionMemoryModes：已知会话行 + 最近 episode 会话（默认 all）合并', (t) => {
  const { store } = openStore(t)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({
    id: 'e-a', subjectId: 'default', sessionId: 'sess-a', role: 'user', kind: 'turn_user',
    content: '甲', createdAt: 1000,
  })
  store.appendEpisode({
    id: 'e-b', subjectId: 'default', sessionId: 'sess-b', role: 'user', kind: 'turn_user',
    content: '乙', createdAt: 2000,
  })
  store.setSessionMemoryMode({ sessionId: 'sess-a', mode: 'work', now: 5000 })
  const rows = store.listSessionMemoryModes('default')
  const byId = Object.fromEntries(rows.map((row) => [row.sessionId, row]))
  assert.equal(byId['sess-a'].mode, 'work')
  assert.equal(byId['sess-a'].source, 'manual')
  assert.equal(byId['sess-a'].episodeCount, 1)
  assert.equal(byId['sess-a'].updatedAt, 5000)
  assert.equal(byId['sess-b'].mode, 'all')
  assert.equal(byId['sess-b'].source, 'default')
  assert.equal(byId['sess-b'].episodeCount, 1)
  assert.equal(byId['sess-b'].updatedAt, null)
})

test('v2.58 导出导入：sessionMemoryModes 跟着 subject 走，导入覆盖同会话、坏 mode 跳过', (t) => {
  const source = openStore(t, 'life-v258-export-src-')
  source.store.addSubject('default', 'test')
  source.store.ensureLifecycle('default')
  source.store.setSessionMemoryMode({ sessionId: 'sess-l', mode: 'long', now: 1000 })
  source.store.setSessionMemoryMode({ sessionId: 'sess-w', mode: 'work', now: 2000 })
  const exported = source.store.exportSubject('default')
  assert.equal(exported.sessionMemoryModes.length, 2, 'export carries both mode rows')

  const target = openStore(t, 'life-v258-export-dst-')
  target.store.addSubject('default', 'test')
  target.store.ensureLifecycle('default')
  target.store.setSessionMemoryMode({ sessionId: 'sess-l', mode: 'all', now: 500 })
  const withBad = {
    ...exported,
    sessionMemoryModes: [
      ...exported.sessionMemoryModes,
      { id: 'bad-row', subject_id: 'default', session_id: 'sess-bad', mode: 'bogus', source: 'manual', created_at: 1, updated_at: 2 },
    ],
  }
  const result = target.store.importSubject(withBad)
  assert.equal(result.sessionMemoryModes, 2, 'two valid rows imported (one overwrites)')
  assert.ok(result.skippedV11.sessionMemoryModes >= 1, 'bad mode row skipped')
  assert.equal(target.store.getSessionMemoryMode('sess-l'), 'long', 'import overwrites the same session')
  assert.equal(target.store.getSessionMemoryMode('sess-w'), 'work')
  assert.equal(target.store.getSessionMemoryMode('sess-bad'), 'all')
})

test('v2.58 五件套清单：删除清单/治理导出/导入预览/恢复过滤都带上 session_memory_modes', () => {
  assert.ok(DB_COUNT_TABLES.includes('session_memory_modes'), 'delete inventory includes session_memory_modes')
  assert.ok(LIFE_DB_TABLES.includes('session_memory_modes'), 'governance export refuses life.db table list includes it')
  assert.ok(IMPORT_EXPORT_KEYS.includes('sessionMemoryModes'), 'import preview export keys include sessionMemoryModes')
  assert.ok(RESTORE_FILTER_TABLES.includes('session_memory_modes'), 'restore filter tables include session_memory_modes')
})

test('v2.58 import-preview：sessionMemoryModes 计入 counts（add/update/conflict）', (t) => {
  const { store } = openStore(t)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.setSessionMemoryMode({ sessionId: 'sess-have', mode: 'long', now: 1000 })
  const plan = buildImportPlan({
    store,
    subjectId: 'default',
    data: {
      sessionMemoryModes: [
        { id: 'm1', subject_id: 'default', session_id: 'sess-have', mode: 'work', source: 'manual', created_at: 1, updated_at: 2 },
        { id: 'm2', subject_id: 'default', session_id: 'sess-new', mode: 'all', source: 'manual', created_at: 1, updated_at: 2 },
        { id: 'm3', subject_id: 'default', session_id: 'sess-bad', mode: 'bogus', source: 'manual', created_at: 1, updated_at: 2 },
      ],
    },
  })
  assert.equal(plan.counts.sessionMemoryModes.update, 1, 'same (subject,session) is an update')
  assert.equal(plan.counts.sessionMemoryModes.add, 1, 'new session is an add')
  assert.equal(plan.counts.sessionMemoryModes.conflicts, 1, 'bad mode is a conflict')
  assert.equal(plan.totals.add, 1)
  assert.equal(plan.totals.update, 1)
})

test('v2.58 缺表/坏行读回退：没有 session_memory_modes 表时读档位 = all，写入报 TABLE_MISSING', (t) => {
  const { store } = openStore(t)
  store.setSessionMemoryMode({ sessionId: 'sess-x', mode: 'work', now: 1000 })
  store.db.exec('DROP TABLE session_memory_modes')
  assert.equal(store.getSessionMemoryMode('sess-x'), 'all', 'missing table reads back as default all')
  assert.throws(
    () => store.setSessionMemoryMode({ sessionId: 'sess-x', mode: 'work' }),
    (error) => error.code === 'SESSION_MODE_TABLE_MISSING',
  )
})

test('v2.58 迁移 v15→v16：旧库升到 16，建好表、约束生效、旧数据保留', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v258-mig-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const old = new LifeStore(dbPath, { targetVersion: 15, backup: false })
  try {
    assert.equal(getSchemaVersion(old.db), 15)
    old.addSubject('default', 'test')
    old.ensureLifecycle('default')
    old.appendEpisode({
      id: 'e-old', subjectId: 'default', role: 'user', kind: 'turn_user', content: '迁移前写下的片段', createdAt: 1000,
    })
  } finally { old.close() }

  const store = new LifeStore(dbPath, { backup: false })
  t.after(() => { try { store.close() } catch {} })
  assert.equal(getSchemaVersion(store.db), 18)
  assert.equal(CURRENT_SCHEMA_VERSION, 18)
  assert.ok(KNOWN_SCHEMA_VERSIONS.includes(17))
  assert.ok(STARTABLE_SCHEMA_VERSIONS.includes(17))
  const table = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_memory_modes'").get()
  assert.ok(table, 'session_memory_modes table exists after migration')
  const columns = store.db.prepare('PRAGMA table_info(session_memory_modes)').all().map((row) => row.name)
  assert.deepEqual(columns, ['id', 'subject_id', 'session_id', 'mode', 'source', 'created_at', 'updated_at'])
  // 旧数据保留
  const episode = store.db.prepare("SELECT content FROM episodes WHERE id = 'e-old'").get()
  assert.equal(episode?.content, '迁移前写下的片段')
  // CHECK 约束：非法档位写不进去
  assert.throws(() => {
    store.db.prepare(`INSERT INTO session_memory_modes (id, subject_id, session_id, mode, source, created_at, updated_at)
      VALUES ('bad', 'default', 's', 'bogus', 'manual', 1, 1)`).run()
  }, /CHECK/)
  // 迁移后可以正常读写
  store.setSessionMemoryMode({ sessionId: 's1', mode: 'work', now: 3000 })
  assert.equal(store.getSessionMemoryMode('s1'), 'work')
  // v16 的迁移行只有一条
  const rows = store.db.prepare('SELECT version FROM schema_migrations WHERE version = 16').all()
  assert.equal(rows.length, 1)
})
