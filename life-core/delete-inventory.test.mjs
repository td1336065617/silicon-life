import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import {
  DELETE_RECEIPT_SCHEMA,
  DEFAULT_UNCONTROLLED,
  DeleteInventoryError,
  buildDeleteInventory,
  deleteWithInventory,
  discoverDshSessionPaths,
  executeDeleteInventory,
  inspectLifeDb,
  readLedgerEntries,
} from './delete-inventory.mjs'

function makeFixture({ keepOpen = false, withBackup = true } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'life-delete-inv-'))
  const dataDir = join(ws, 'life')
  mkdirSync(dataDir, { recursive: true })
  const dbPath = join(dataDir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid promise eleven' })
  store.addCandidate({ id: 'c1', subjectId: 's1', kind: 'fact', content: 'candidate orchid', sourceRef: 'e1' })
  store.addDiary({ id: 'd1', subjectId: 's1', day: '2026-12-24', text: '日记内容 orchid' })
  store.addReflection({ id: 'r1', subjectId: 's1', day: '2026-12-24', text: '反思内容' })
  store.addSandboxItem({ id: 'sb1', subjectId: 's1', content: '沙箱注记' })
  store.addRecallTrace({
    id: 'rt1', sessionId: 'sess-1', cue: ['orchid'], candidateIds: ['e1'], selectedIds: ['e1'], reason: 'fts_hit',
  })
  store.addHabitPattern({ id: 'h1', subjectId: 's1', cue: 'c', action: 'a' })

  const backupsDir = join(dataDir, 'backups')
  mkdirSync(backupsDir, { recursive: true })
  const backupPath = join(backupsDir, 'life-1.db')
  if (withBackup) {
    store.backupTo(backupPath)
    store.writeBackupManifest(backupPath)
    writeFileSync(join(backupsDir, 'life-1.db.sha256'), 'sha')
    writeFileSync(join(backupsDir, 'life-2.life'), 'package')
    writeFileSync(join(backupsDir, 'life-2.life.manifest.json'), '{}')
    writeFileSync(join(backupsDir, 'keep.txt'), 'keep')
  }

  const logsDir = join(dataDir, 'logs')
  mkdirSync(logsDir, { recursive: true })
  writeFileSync(join(logsDir, 'events.ndjson'), '{"type":"capture"}\n')
  writeFileSync(join(logsDir, 'keep.txt'), 'keep')

  const keysDir = join(dataDir, 'keys')
  mkdirSync(keysDir, { recursive: true })
  writeFileSync(join(keysDir, 'backup.key'), 'secret-key-material')

  const restoreDir = join(ws, 'restore')
  mkdirSync(restoreDir, { recursive: true })
  const restoredPath = join(restoreDir, 'restored.db')
  writeFileSync(restoredPath, 'restored-copy')

  const cloneRoot = join(ws, 'clones')
  const clonePath = join(cloneRoot, 'run-1')
  mkdirSync(clonePath, { recursive: true })
  writeFileSync(join(clonePath, 'clone.db'), 'clone')
  writeFileSync(join(clonePath, 'transcript.jsonl'), '{}')

  const sessionRoot = join(ws, 'sessions')
  const sessionPath = join(sessionRoot, 'scope-a', 'session-abc')
  mkdirSync(sessionPath, { recursive: true })
  writeFileSync(join(sessionPath, 'session.v4.jsonl.zstd'), 'session-bytes')
  writeFileSync(join(sessionPath, 'session.lock'), '')

  const ledgerDir = join(ws, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const ledgerPath = join(ledgerDir, 'ledger.db')
  const hwmPath = join(ledgerDir, 'ledger.hwm')
  const receiptPath = join(ws, 'delete-receipt.json')

  if (!keepOpen) store.close()
  return {
    ws, dataDir, dbPath, store, backupsDir, backupPath, logsDir, keysDir, restoreDir, restoredPath,
    cloneRoot, clonePath, sessionRoot, sessionPath, ledgerDir, ledgerPath, hwmPath, receiptPath,
  }
}

function fullOptions(f, extra = {}) {
  return {
    dbPath: f.dbPath,
    backupDirs: [f.backupsDir],
    restorePaths: [f.restoredPath],
    logDirs: [f.logsDir],
    clonePaths: [f.clonePath],
    cloneRoot: f.cloneRoot,
    sessionRoot: f.sessionRoot,
    sessionIds: ['session-abc'],
    keepPaths: [f.keysDir],
    ledgerPath: f.ledgerPath,
    hwmPath: f.hwmPath,
    // Internal mechanics tests: no UI/CLI caller may use this escape hatch.
    allowUnauthenticated: true,
    ...extra,
  }
}

function safeClose(store) {
  try { store.close() } catch {}
}

test('buildDeleteInventory covers all FR-10 copy categories without deleting anything', () => {
  const f = makeFixture()
  try {
    const inventory = buildDeleteInventory(fullOptions(f))
    const categories = new Set(inventory.items.map((item) => item.category))
    for (const required of [
      'life.db', 'life.db-wal', 'life.db-shm', 'fts5', 'recall_traces', 'diary_reflections', 'sandbox',
      'backup', 'restore_copy', 'log', 'experiment_clone', 'dsh_session',
    ]) {
      assert.ok(categories.has(required), `missing category ${required}`)
    }

    // 库内计数（只读）
    assert.equal(inventory.counts.episodes, 1)
    assert.equal(inventory.counts.fts_rows, 1)
    assert.equal(inventory.counts.recall_traces, 1)
    assert.equal(inventory.counts.diary_entries, 1)
    assert.equal(inventory.counts.reflections, 1)
    assert.equal(inventory.counts.sandbox_items, 1)
    assert.equal(inventory.fts5.rows, 1)
    assert.ok(inventory.fts5.shadowTables.length >= 1)

    const scope = (id) => inventory.items.find((item) => item.id === `scope:${id}`)
    assert.equal(scope('fts5').rows, 1)
    assert.equal(scope('recall_traces').rows, 1)
    assert.equal(scope('diary_reflections').rows, 2)
    assert.equal(scope('diary_reflections').detail.diary_entries, 1)
    assert.equal(scope('sandbox').rows, 1)
    for (const id of ['fts5', 'recall_traces', 'diary_reflections', 'sandbox']) {
      assert.equal(scope(id).copyClass, 'local')
      assert.equal(scope(id).plan, 'delete_with_db')
      assert.equal(scope(id).state, 'planned')
    }

    // 本地文件清单
    const backupItems = inventory.items.filter((item) => item.category === 'backup')
    assert.equal(backupItems.length, 5) // db + manifest + sha256 + .life + .life.manifest.json；keep.txt 不在内
    assert.ok(!backupItems.some((item) => item.path.endsWith('keep.txt')))
    assert.equal(inventory.items.filter((item) => item.category === 'restore_copy').length, 1)
    assert.equal(inventory.items.filter((item) => item.category === 'log').length, 1) // 只有 events.ndjson
    assert.equal(inventory.items.filter((item) => item.category === 'experiment_clone').length, 1)
    const session = inventory.items.find((item) => item.id === 'dsh_session:session-abc')
    assert.ok(session)
    assert.equal(session.path, f.sessionPath)
    assert.equal(session.active, false)
    assert.equal(session.state, 'planned')
    assert.equal(inventory.items.filter((item) => item.category === 'kept').length, 1)
    assert.equal(inventory.items.find((item) => item.id === 'kept:0').state, 'kept')

    // 分类：local vs uncontrolled
    for (const item of inventory.items) {
      assert.ok(['local', 'uncontrolled'].includes(item.copyClass))
    }
    for (const entry of inventory.uncontrolled) {
      assert.equal(entry.copyClass, 'uncontrolled')
      assert.equal(entry.reachable, false)
      assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0)
    }
    for (const entry of DEFAULT_UNCONTROLLED) {
      assert.ok(inventory.uncontrolled.some((u) => u.id === entry.id), `missing uncontrolled ${entry.id}`)
    }
    assert.match(inventory.digest, /^[0-9a-f]{64}$/)
    assert.ok(inventory.totals.deletableExisting > 0)

    // 只读：什么都没删
    assert.equal(existsSync(f.dbPath), true)
    assert.equal(existsSync(f.backupPath), true)
    assert.equal(existsSync(f.restoredPath), true)
    assert.equal(existsSync(f.clonePath), true)
    assert.equal(existsSync(f.sessionPath), true)
    assert.equal(existsSync(join(f.logsDir, 'events.ndjson')), true)

    // DSH 会话发现
    const discovered = discoverDshSessionPaths({ root: f.sessionRoot, sessionIds: ['session-abc', 'missing'] })
    assert.deepEqual(discovered, [
      { id: 'session-abc', path: f.sessionPath },
      { id: 'missing', path: null },
    ])

    // 路径护栏：越界、包含 life.db、账本自身、越出 clone root 都拒绝
    const rejects = (options) => assert.throws(
      () => buildDeleteInventory({ dbPath: f.dbPath, ...options }),
      (error) => error instanceof DeleteInventoryError && error.code === 'UNSAFE_PATH',
    )
    rejects({ sessionRoot: f.sessionRoot, sessionPaths: [join(f.ws, 'outside-session')] })
    rejects({ backupDirs: [f.dataDir] })
    rejects({ ledgerPath: f.ledgerPath, hwmPath: f.hwmPath, backupPaths: [f.ledgerPath] })
    rejects({ cloneRoot: f.cloneRoot, clonePaths: [f.ws] })
    rejects({ cloneRoot: f.cloneRoot, clonePaths: [f.cloneRoot] })
  } finally {
    safeClose(f.store)
    rmSync(f.ws, { recursive: true, force: true })
  }
})

test('deleteWithInventory writes tombstone first, removes all local copies, verifies and claims no full erasure', () => {
  const f = makeFixture({ keepOpen: true })
  try {
    assert.equal(existsSync(`${f.dbPath}-wal`), true, 'WAL should exist before delete')
    assert.equal(existsSync(`${f.dbPath}-shm`), true, 'SHM should exist before delete')

    let observed = null
    const receipt = deleteWithInventory(fullOptions(f, {
      reason: 'user_delete',
      receiptPath: f.receiptPath,
      onTombstoned: ({ seq }) => {
        const entries = readLedgerEntries({ ledgerPath: f.ledgerPath, hwmPath: f.hwmPath })
        observed = {
          seq,
          entries: entries.length,
          firstKind: entries[0]?.kind,
          dbExists: existsSync(f.dbPath),
          backupExists: existsSync(f.backupPath),
          sessionExists: existsSync(f.sessionPath),
        }
      },
    }))

    // 先墓碑：onTombstoned 时账本已有 tombstone，但所有文件仍在
    assert.deepEqual(observed, {
      seq: 1, entries: 1, firstKind: 'tombstone', dbExists: true, backupExists: true, sessionExists: true,
    })

    assert.equal(receipt.schema, DELETE_RECEIPT_SCHEMA)
    assert.equal(receipt.ok, true)
    assert.equal(receipt.status, 'complete')
    assert.equal(receipt.claims.fullyErased, false)
    assert.match(receipt.claims.statement, /不能宣称已彻底删除/)
    assert.deepEqual(receipt.failures, [])

    // local / physical / uncontrolled 三段
    assert.ok(Array.isArray(receipt.local.deleted))
    assert.equal(receipt.local.failed.length, 0)
    for (const id of [
      'file:life.db', 'file:life.db-wal', 'file:life.db-shm',
      'scope:fts5', 'scope:recall_traces', 'scope:diary_reflections', 'scope:sandbox',
      'restore_copy:0', 'log:0', 'experiment_clone:0', 'dsh_session:session-abc',
    ]) {
      assert.ok(receipt.local.deleted.includes(id), `expected deleted: ${id}`)
    }
    assert.equal(receipt.local.kept.length, 1)
    assert.equal(receipt.physical.state, 'done')
    assert.ok(receipt.physical.bytesReclaimed > 0)
    assert.ok(receipt.uncontrolled.some((entry) => entry.id === 'provider-side-copies'))
    assert.ok(receipt.uncontrolled.some((entry) => entry.id === 'dsh-default-telemetry'))

    // 核验
    assert.equal(receipt.verification.dbAbsent, true)
    assert.equal(receipt.verification.walAbsent, true)
    assert.equal(receipt.verification.shmAbsent, true)
    assert.equal(receipt.verification.fts5Absent, true)
    assert.deepEqual(receipt.verification.tablesAbsent, {
      recall_traces: true, diary_entries: true, reflections: true, sandbox_items: true,
    })
    assert.deepEqual(receipt.verification.remaining, [])

    // 本地副本全部消失
    for (const path of [
      f.dbPath, `${f.dbPath}-wal`, `${f.dbPath}-shm`, f.restoredPath, f.backupPath,
      join(f.backupsDir, 'life-1.db.manifest.json'), join(f.backupsDir, 'life-1.db.sha256'),
      join(f.backupsDir, 'life-2.life'), join(f.backupsDir, 'life-2.life.manifest.json'),
      join(f.logsDir, 'events.ndjson'), f.clonePath, f.sessionPath,
    ]) {
      assert.equal(existsSync(path), false, `expected removed: ${path}`)
    }
    // 保留项仍在
    assert.equal(existsSync(join(f.backupsDir, 'keep.txt')), true)
    assert.equal(existsSync(join(f.logsDir, 'keep.txt')), true)
    assert.equal(existsSync(join(f.keysDir, 'backup.key')), true)
    // 墓碑账本与 HWM 本身保留
    assert.equal(existsSync(f.ledgerPath), true)
    assert.equal(existsSync(f.hwmPath), true)

    // 回执文件
    assert.equal(existsSync(f.receiptPath), true)
    assert.equal(statSync(f.receiptPath).mode & 0o777, 0o600)
    const written = JSON.parse(readFileSync(f.receiptPath, 'utf8'))
    assert.equal(written.receiptId, receipt.receiptId)
    assert.equal(written.status, 'complete')

    // 账本事件顺序与内容边界
    const entries = readLedgerEntries({ ledgerPath: f.ledgerPath, hwmPath: f.hwmPath })
    assert.deepEqual(entries.map((entry) => entry.kind), [
      'tombstone', 'physical_cleanup', 'physical_cleanup', 'delete_receipt',
    ])
    assert.equal(entries[1].status, 'pending')
    assert.equal(entries[2].status, 'done')
    assert.equal(entries[3].ok, true)
    assert.equal(entries[3].status, 'complete')
    assert.ok(Array.isArray(entries[3].removed) && entries[3].removed.length > 0)
    assert.equal(entries[3].claims.fullyErased, false)
    assert.ok(entries[3].uncontrolled.includes('provider-side-copies'))
    assert.deepEqual(
      { t: receipt.ledger.tombstoneSeq, p: receipt.ledger.pendingSeq, d: receipt.ledger.doneSeq, r: receipt.ledger.receiptSeq },
      { t: 1, p: 2, d: 3, r: 4 },
    )
    assert.equal(receipt.ledger.finalized, true)
    assert.equal(readFileSync(f.hwmPath, 'utf8').trim(), '4')
    // 账本不写记忆原文
    const ledgerText = JSON.stringify(entries)
    assert.ok(!ledgerText.includes('orchid'))
    assert.ok(!ledgerText.includes('日记内容'))
    assert.ok(!ledgerText.includes('沙箱注记'))
  } finally {
    safeClose(f.store)
    rmSync(f.ws, { recursive: true, force: true })
  }
})

test('ledger unavailable / HWM mismatch / missing HWM fail closed and delete nothing', () => {
  const f = makeFixture()
  try {
    // 1) 账本目录不存在 → 打不开账本
    assert.throws(
      () => deleteWithInventory({
        dbPath: f.dbPath,
        backupDirs: [f.backupsDir],
        ledgerPath: join(f.ws, 'no-such-dir', 'ledger.db'),
        hwmPath: join(f.ws, 'no-such-dir', 'ledger.hwm'),
        allowUnauthenticated: true,
      }),
      (error) => error instanceof DeleteInventoryError && error.code === 'LEDGER_UNREADABLE',
    )
    assert.equal(existsSync(f.dbPath), true)
    assert.equal(existsSync(f.backupPath), true)

    // 2) 账本可读但 HWM 不一致（hwm 领先/被改）→ fail-closed
    const ledger = new Ledger(f.ledgerPath, f.hwmPath)
    ledger.append(JSON.stringify({ kind: 'tombstone', reason: 'pre_existing', at: 1 }))
    ledger.close()
    writeFileSync(f.hwmPath, '7')
    assert.throws(
      () => deleteWithInventory({ dbPath: f.dbPath, backupDirs: [f.backupsDir], ledgerPath: f.ledgerPath, hwmPath: f.hwmPath, allowUnauthenticated: true }),
      (error) => error instanceof DeleteInventoryError && error.code === 'LEDGER_UNREADABLE',
    )
    assert.equal(existsSync(f.dbPath), true)
    assert.equal(existsSync(f.backupPath), true)
    assert.throws(
      () => readLedgerEntries({ ledgerPath: f.ledgerPath, hwmPath: f.hwmPath }),
      (error) => error instanceof DeleteInventoryError && error.code === 'LEDGER_INCONSISTENT',
    )

    // 3) HWM 缺失 → fail-closed
    rmSync(f.hwmPath)
    assert.throws(
      () => deleteWithInventory({ dbPath: f.dbPath, backupDirs: [f.backupsDir], ledgerPath: f.ledgerPath, hwmPath: f.hwmPath, allowUnauthenticated: true }),
      (error) => error instanceof DeleteInventoryError && error.code === 'LEDGER_UNREADABLE',
    )
    assert.equal(existsSync(f.dbPath), true)
    assert.equal(existsSync(f.backupPath), true)
  } finally {
    safeClose(f.store)
    rmSync(f.ws, { recursive: true, force: true })
  }
})

test('physical cleanup failure fails closed with partial receipt and keeps failure in ledger', () => {
  const ws = mkdtempSync(join(tmpdir(), 'life-delete-partial-'))
  const dataDir = join(ws, 'life')
  mkdirSync(dataDir, { recursive: true })
  const dbPath = join(dataDir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'secret-orchid' })
  store.close()

  const lockedDir = join(ws, 'locked-backups')
  mkdirSync(lockedDir)
  const lockedBackup = join(lockedDir, 'life-old.db')
  writeFileSync(lockedBackup, 'backup-bytes')
  chmodSync(lockedDir, 0o500) // 文件在，但无法 unlink
  const ledgerPath = join(ws, 'ledger.db')
  const hwmPath = join(ws, 'ledger.hwm')

  try {
    let error = null
    try {
      deleteWithInventory({ dbPath, backupDirs: [lockedDir], ledgerPath, hwmPath, reason: 'user_delete', allowUnauthenticated: true })
    } catch (caught) {
      error = caught
    }
    assert.ok(error instanceof DeleteInventoryError)
    assert.equal(error.code, 'PHYSICAL_CLEANUP_INCOMPLETE')
    const receipt = error.receipt
    assert.equal(receipt.ok, false)
    assert.equal(receipt.status, 'partial')
    assert.equal(receipt.physical.state, 'failed')
    assert.equal(receipt.claims.fullyErased, false)
    assert.ok(receipt.failures.some((entry) => entry.code === 'DELETE_FAILED' && entry.path === lockedBackup))
    // 主库已删，失败目标仍在并列入 remaining
    assert.equal(existsSync(dbPath), false)
    assert.equal(existsSync(lockedBackup), true)
    assert.ok(receipt.verification.remaining.includes('backup:0'))
    // 未枚举的会话照实写为不可控
    assert.ok(receipt.uncontrolled.some((entry) => entry.id === 'dsh-reachable-sessions'))

    const entries = readLedgerEntries({ ledgerPath, hwmPath })
    assert.deepEqual(entries.map((entry) => entry.kind), [
      'tombstone', 'physical_cleanup', 'physical_cleanup', 'delete_receipt',
    ])
    assert.equal(entries[1].status, 'pending')
    assert.equal(entries[2].status, 'failed')
    assert.equal(entries[3].ok, false)
    assert.equal(entries[3].status, 'partial')
    assert.ok(entries[3].remaining >= 1)
  } finally {
    chmodSync(lockedDir, 0o700)
    rmSync(ws, { recursive: true, force: true })
  }
})

test('active DSH session is reported, not removed, and fails closed', () => {
  const f = makeFixture()
  try {
    const receipt = executeDeleteInventory({
      dbPath: f.dbPath,
      sessionRoot: f.sessionRoot,
      sessionPaths: [f.sessionPath],
      activeSessionIds: ['session-abc'],
      ledgerPath: f.ledgerPath,
      hwmPath: f.hwmPath,
      reason: 'user_delete',
      allowUnauthenticated: true,
    })
    assert.equal(receipt.ok, false)
    assert.equal(receipt.status, 'partial')
    assert.equal(receipt.physical.state, 'failed')
    assert.ok(receipt.failures.some((entry) => entry.code === 'ACTIVE_SESSION'))
    assert.equal(existsSync(f.sessionPath), true)
    assert.equal(existsSync(f.dbPath), false)
    assert.ok(receipt.verification.remaining.includes('dsh_session:session-abc'))
    const entries = readLedgerEntries({ ledgerPath: f.ledgerPath, hwmPath: f.hwmPath })
    assert.equal(entries[0].kind, 'tombstone')
    assert.equal(entries.at(-1).kind, 'delete_receipt')
    assert.equal(entries.at(-1).ok, false)
  } finally {
    safeClose(f.store)
    rmSync(f.ws, { recursive: true, force: true })
  }
})

test('inspectLifeDb is read-only and degrades honestly on unreadable databases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-inspect-'))
  try {
    const dbPath = join(dir, 'life.db')
    const store = new LifeStore(dbPath)
    store.addSubject('s1', 'test')
    store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid' })
    store.close()
    const before = statSync(dbPath).size
    const inspected = inspectLifeDb(dbPath)
    assert.equal(inspected.exists, true)
    assert.equal(inspected.readable, true)
    assert.equal(inspected.counts.episodes, 1)
    assert.equal(inspected.counts.fts_rows, 1)
    assert.equal(statSync(dbPath).size, before)

    const corrupt = join(dir, 'corrupt.db')
    writeFileSync(corrupt, 'not a sqlite database')
    const broken = inspectLifeDb(corrupt)
    assert.equal(broken.exists, true)
    assert.equal(broken.readable, false)
    assert.ok(typeof broken.error === 'string')

    const missing = inspectLifeDb(join(dir, 'missing.db'))
    assert.equal(missing.exists, false)
    assert.equal(missing.counts.episodes, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
