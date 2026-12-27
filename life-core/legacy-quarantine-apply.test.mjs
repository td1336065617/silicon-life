import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import {
  LEGACY_DISPOSITION,
  LEGACY_STATUS,
  QUARANTINE_EVENT,
  openLifeDbReadOnly,
  scanLegacyDiaries,
} from './legacy-audit.mjs'
import {
  LEGACY_APPLY_SCHEMA,
  applyLegacyQuarantineMarks,
  inspectLegacyQuarantineAudit,
  planLegacyQuarantineMarks,
} from './legacy-quarantine-apply.mjs'

const NOW = 1_900_000_000_000
const APPLY_MODULE = fileURLToPath(new URL('./legacy-quarantine-apply.mjs', import.meta.url))

/** 临时文件 DB（非真实库）：6 条日记，其中 4 条应被隔离。 */
function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-apply-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('s1', 'test')

  // 首个来源信封创建于 1000 → legacyEraCutoffAt = 1000
  store.db.prepare(`INSERT INTO source_envelopes(id, source_kind, trust, sensitivity, scope, expires_at, created_at, meta_json)
    VALUES ('se:modern', 'user_direct', 'trusted_user', 'normal', 'local', NULL, 1000, '{}')`).run()
  const ep = store.db.prepare(`INSERT INTO episodes(id, subject_id, session_id, turn_id, seq, kind, role, content, source_id, created_at, deleted)
    VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`)
  ep.run('ep:pre', 's1', 'user/message', 'user', '信封启用前的历史来源', null, 600, 0)
  ep.run('ep:deleted', 's1', 'assistant/message', 'assistant', '已被删除的来源', null, 700, 1)

  const add = (id, refs, createdAt) => store.addDiary({
    id, subjectId: 's1', day: '2026-01-01', text: `text:${id}`, sourceRefs: refs, createdAt,
  })
  add('diary:verified', ['se:modern'], 2000) // allow
  add('diary:pre', ['ep:pre'], 2000) // allow_labeled（信封启用前的历史迁移）
  add('diary:unsourced-legacy', [], 500) // legacy_unsourced → quarantine
  add('diary:unknown', ['ep:missing'], 2000) // source_unknown → quarantine
  add('diary:deleted', ['ep:deleted'], 2000) // source_deleted → quarantine
  add('diary:forged', [], 5000) // 来源追踪之后仍无来源 → forged_suspected → quarantine
  return { dir, dbPath, store }
}

function cleanup(fixture) {
  try {
    fixture.store?.close()
  } catch {
    // already closed by the test
  }
  rmSync(fixture.dir, { recursive: true, force: true })
}

function diarySnapshot(db) {
  return JSON.stringify(db.prepare(
    'SELECT id, subject_id, day, text, source_refs_json, created_at, updated_at FROM diary_entries ORDER BY id ASC',
  ).all())
}

function quarantineAuditRows(db) {
  return db.prepare(
    'SELECT id, subject_id, event, payload_json, created_at FROM audit_log WHERE event = ? ORDER BY created_at ASC, id ASC',
  ).all(QUARANTINE_EVENT)
}

test('默认 dry-run：只读计算，不写 audit_log，不改 diary_entries', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    assert.equal(report.summary.quarantined, 4)
    assert.equal(report.quarantine.length, 4)
    assert.equal(report.entries.filter((e) => e.disposition === LEGACY_DISPOSITION.ALLOW).length, 1)
    assert.equal(report.entries.filter((e) => e.disposition === LEGACY_DISPOSITION.ALLOW_LABELED).length, 1)

    const before = diarySnapshot(fixture.store.db)
    const result = applyLegacyQuarantineMarks({ report, store: fixture.store })
    assert.equal(result.schema, LEGACY_APPLY_SCHEMA)
    assert.equal(result.dryRun, true)
    assert.equal(result.ok, true)
    assert.equal(result.persisted, false)
    assert.equal(result.event, QUARANTINE_EVENT)
    assert.deepEqual(result.counts, {
      marks: 4, toApply: 4, applied: 0, alreadyApplied: 0, duplicate: 0, invalid: 0, pending: 4, blocked: 0,
    })
    assert.equal(result.mutation.inserts, 0)
    assert.equal(result.mutation.updates, 0)
    assert.equal(result.mutation.deletes, 0)
    assert.equal(result.mutation.diaryEntriesTouched, false)
    assert.equal(result.diary.unchanged, true)
    assert.equal(result.receipts.length, 4)
    assert.ok(result.receipts.every((r) => r.action === 'would_apply' && r.receiptId === null))
    assert.ok(result.receipts.every((r) => typeof r.markId === 'string' && r.markId.startsWith('legacy-quarantine:')))
    assert.equal(result.originalRetained, true)
    assert.equal(result.deleteOriginal, false)
    assert.equal(result.silentUse, false)

    // 磁盘上确实没有任何写入
    assert.equal(quarantineAuditRows(fixture.store.db).length, 0)
    assert.equal(diarySnapshot(fixture.store.db), before)

    // 语义别名同样只读
    const planned = planLegacyQuarantineMarks({ report, store: fixture.store })
    assert.equal(planned.dryRun, true)
    assert.equal(planned.counts.pending, 4)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 0)

    const inspected = inspectLegacyQuarantineAudit({ store: fixture.store })
    assert.equal(inspected.total, 0)
    assert.deepEqual(inspected.entries, [])
  } finally {
    cleanup(fixture)
  }
})

test('真实落账（临时 DB）：只追加 audit_log，原文逐字段不变，回执可追溯', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const before = diarySnapshot(fixture.store.db)
    const result = applyLegacyQuarantineMarks({ report, store: fixture.store, dryRun: false })

    assert.equal(result.ok, true)
    assert.equal(result.dryRun, false)
    assert.equal(result.persisted, true)
    assert.deepEqual(result.counts, {
      marks: 4, toApply: 4, applied: 4, alreadyApplied: 0, duplicate: 0, invalid: 0, pending: 0, blocked: 0,
    })
    assert.equal(result.mutation.inserts, 4)
    assert.equal(result.mutation.updates, 0)
    assert.equal(result.mutation.deletes, 0)
    assert.equal(result.mutation.diaryEntriesTouched, false)
    assert.equal(result.diary.unchanged, true)
    assert.equal(result.diary.before.sha256, result.diary.after.sha256)
    assert.equal(result.diary.before.rows, 6)

    // 原文逐字段不变
    assert.equal(diarySnapshot(fixture.store.db), before)

    const rows = quarantineAuditRows(fixture.store.db)
    assert.equal(rows.length, 4)
    const marksById = new Map(report.quarantine.map((mark) => [mark.markId, mark]))
    const receiptsById = new Map(result.receipts.map((receipt) => [receipt.markId, receipt]))
    for (const row of rows) {
      assert.equal(row.subject_id, 's1')
      assert.equal(row.event, QUARANTINE_EVENT)
      const payload = JSON.parse(row.payload_json)
      const mark = marksById.get(payload.markId)
      assert.ok(mark, `audit row references unknown mark ${payload.markId}`)
      assert.equal(payload.markId, mark.markId)
      assert.equal(payload.idempotencyKey, mark.markId)
      assert.equal(payload.diaryId, mark.diaryId)
      assert.equal(payload.markHash, mark.markHash)
      assert.equal(payload.entryHash, mark.entryHash)
      assert.equal(payload.textSha256, mark.textSha256)
      assert.equal(payload.status, mark.status)
      assert.equal(payload.severity, mark.severity)
      assert.equal(payload.originalRetained, true)
      assert.equal(payload.deleteOriginal, false)
      assert.equal(payload.silentUse, false)
      assert.equal(payload.usagePolicy, 'deny_until_review')
      assert.equal(payload.actor, 'legacy-audit')
      assert.equal(payload.markedAt, mark.markedAt)

      const receipt = receiptsById.get(payload.markId)
      assert.equal(receipt.action, 'applied')
      assert.equal(receipt.receiptId, row.id)
      assert.equal(receipt.channel, 'store.recordAudit')
      assert.match(receipt.receiptId, /^audit:/)
      assert.equal(receipt.diaryId, mark.diaryId)
      assert.equal(receipt.subjectId, 's1')
    }
    const statuses = new Set(rows.map((row) => JSON.parse(row.payload_json).status))
    assert.ok(statuses.has(LEGACY_STATUS.LEGACY_UNSOURCED))
    assert.ok(statuses.has(LEGACY_STATUS.SOURCE_UNKNOWN))
    assert.ok(statuses.has(LEGACY_STATUS.SOURCE_DELETED))
    assert.ok(statuses.has(LEGACY_STATUS.FORGED_SUSPECTED))

    const inspected = inspectLegacyQuarantineAudit({ store: fixture.store })
    assert.equal(inspected.total, 4)
    assert.equal(inspected.unreadable, 0)
    assert.deepEqual(inspected.unreadableIds, [])
    assert.deepEqual(inspected.entries.map((e) => e.markId).sort(), report.quarantine.map((m) => m.markId).sort())
    assert.ok(inspected.entries.every((e) => e.originalRetained === true && e.deleteOriginal === false && e.silentUse === false))

    // 关闭后重开文件，确认审计行确实持久化
    fixture.store.close()
    const reopened = new DatabaseSync(fixture.dbPath)
    try {
      assert.equal(quarantineAuditRows(reopened).length, 4)
      assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM diary_entries').get().n, 6)
    } finally {
      reopened.close()
    }
  } finally {
    cleanup(fixture)
  }
})

test('幂等：重复落账不产生重复审计行，也不覆盖旧行', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const first = applyLegacyQuarantineMarks({ report, store: fixture.store, dryRun: false })
    assert.equal(first.counts.applied, 4)
    const rowsAfterFirst = JSON.stringify(quarantineAuditRows(fixture.store.db))
    const firstReceipts = new Map(first.receipts.map((r) => [r.markId, r.receiptId]))

    // 同一份报告再次落账：全部 already_applied，markHash 完全一致
    const same = applyLegacyQuarantineMarks({ report, store: fixture.store, dryRun: false })
    assert.equal(same.ok, true)
    assert.equal(same.persisted, true)
    assert.deepEqual(same.counts, {
      marks: 4, toApply: 0, applied: 0, alreadyApplied: 4, duplicate: 0, invalid: 0, pending: 0, blocked: 0,
    })
    assert.equal(same.mutation.inserts, 0)
    assert.ok(same.receipts.every((r) => r.action === 'already_applied' && r.markHashMatched === true))
    for (const receipt of same.receipts) {
      assert.equal(receipt.receiptId, firstReceipts.get(receipt.markId))
      assert.equal(receipt.existingReceiptId, firstReceipts.get(receipt.markId))
    }
    assert.equal(JSON.stringify(quarantineAuditRows(fixture.store.db)), rowsAfterFirst)

    // 重新扫描（markedAt 不同 → markHash 不同）：仍按 markId 幂等，不重复写入
    const rescan = scanLegacyDiaries(fixture.store.db, { now: NOW + 1000 })
    assert.notEqual(rescan.quarantine[0].markHash, report.quarantine[0].markHash)
    const later = applyLegacyQuarantineMarks({ report: rescan, store: fixture.store, dryRun: false })
    assert.equal(later.ok, true)
    assert.equal(later.counts.applied, 0)
    assert.equal(later.counts.alreadyApplied, 4)
    assert.ok(later.receipts.every((r) => r.action === 'already_applied' && r.markHashMatched === false))
    assert.equal(quarantineAuditRows(fixture.store.db).length, 4)
    assert.equal(JSON.stringify(quarantineAuditRows(fixture.store.db)), rowsAfterFirst)

    // dry-run 同样识别已落账
    const dry = applyLegacyQuarantineMarks({ report, store: fixture.store })
    assert.equal(dry.ok, true)
    assert.deepEqual(dry.counts, {
      marks: 4, toApply: 0, applied: 0, alreadyApplied: 4, duplicate: 0, invalid: 0, pending: 0, blocked: 0,
    })
    assert.equal(dry.persisted, false)

    // 其它事件不算隔离标记
    fixture.store.recordAudit('s1', 'some_other_event', { markId: 'legacy-quarantine:diary:verified' })
    assert.equal(inspectLegacyQuarantineAudit({ store: fixture.store }).total, 4)
  } finally {
    cleanup(fixture)
  }
})

test('同一批里重复出现同一 mark：只落账一次，不重复 INSERT', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const doubled = [...report.quarantine, ...report.quarantine]

    const dry = applyLegacyQuarantineMarks({ marks: doubled, store: fixture.store })
    assert.equal(dry.ok, true)
    assert.equal(dry.counts.marks, 8)
    assert.equal(dry.counts.toApply, 4)
    assert.equal(dry.counts.duplicate, 4)
    assert.equal(dry.counts.pending, 4)
    assert.equal(dry.receipts.filter((r) => r.action === 'duplicate').length, 4)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 0)

    const real = applyLegacyQuarantineMarks({ marks: doubled, store: fixture.store, dryRun: false })
    assert.equal(real.ok, true)
    assert.equal(real.persisted, true)
    assert.equal(real.counts.marks, 8)
    assert.equal(real.counts.applied, 4)
    assert.equal(real.counts.duplicate, 4)
    assert.equal(real.mutation.inserts, 4)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 4)
    const appliedReceipts = new Map(real.receipts.filter((r) => r.action === 'applied').map((r) => [r.markId, r.receiptId]))
    for (const receipt of real.receipts.filter((r) => r.action === 'duplicate')) {
      assert.equal(receipt.receiptId, appliedReceipts.get(receipt.markId))
    }
  } finally {
    cleanup(fixture)
  }
})

test('兼容只带 payload.markId 的旧审计行：识别为已落账', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const mark = report.quarantine[0]
    const oldAuditId = fixture.store.recordAudit(mark.subjectId, QUARANTINE_EVENT, {
      markId: mark.markId, diaryId: mark.diaryId, markHash: mark.markHash,
    })
    const result = applyLegacyQuarantineMarks({ report, store: fixture.store, dryRun: false })
    assert.equal(result.ok, true)
    assert.deepEqual(result.counts, {
      marks: 4, toApply: 3, applied: 3, alreadyApplied: 1, duplicate: 0, invalid: 0, pending: 0, blocked: 0,
    })
    const already = result.receipts.find((r) => r.markId === mark.markId)
    assert.equal(already.action, 'already_applied')
    assert.equal(already.receiptId, oldAuditId)
    assert.equal(already.markHashMatched, true)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 4)
  } finally {
    cleanup(fixture)
  }
})

test('无效/被篡改的 mark：整批 fail-closed，不写任何行', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const before = diarySnapshot(fixture.store.db)
    const tamperedIndex = 0
    const badReport = {
      ...report,
      quarantine: report.quarantine.map((mark, index) => (
        index === tamperedIndex ? { ...mark, deleteOriginal: true } : mark
      )),
    }

    const dry = applyLegacyQuarantineMarks({ report: badReport, store: fixture.store })
    assert.equal(dry.ok, false)
    assert.equal(dry.persisted, false)
    assert.equal(dry.counts.marks, 4)
    assert.equal(dry.counts.invalid, 1)
    assert.equal(dry.counts.toApply, 3)
    assert.equal(dry.counts.pending, 3)
    const invalidReceipt = dry.receipts.find((r) => r.markId === badReport.quarantine[tamperedIndex].markId)
    assert.equal(invalidReceipt.action, 'invalid')
    assert.equal(invalidReceipt.receiptId, null)
    assert.ok(invalidReceipt.reason)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 0)

    const real = applyLegacyQuarantineMarks({ report: badReport, store: fixture.store, dryRun: false })
    assert.equal(real.ok, false)
    assert.equal(real.persisted, false)
    assert.equal(real.counts.invalid, 1)
    assert.equal(real.counts.applied, 0)
    assert.equal(real.counts.blocked, 3)
    assert.equal(real.mutation.inserts, 0)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 0)
    assert.equal(real.receipts.filter((r) => r.action === 'blocked').length, 3)
    assert.ok(real.receipts.filter((r) => r.action === 'blocked').every((r) => r.reason === 'invalid_marks'))
    assert.equal(diarySnapshot(fixture.store.db), before)
    assert.equal(real.diary.unchanged, true)
  } finally {
    cleanup(fixture)
  }
})

test('只读 DB：dry-run 可读；真实写入被拒绝且文件不变', () => {
  const fixture = makeFixture()
  fixture.store.close()
  const readOnly = openLifeDbReadOnly(fixture.dbPath)
  try {
    const report = scanLegacyDiaries(readOnly, { now: NOW })
    const before = diarySnapshot(readOnly)

    const dry = applyLegacyQuarantineMarks({ report, db: readOnly })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.counts.toApply, 4)
    assert.equal(dry.counts.pending, 4)
    assert.equal(quarantineAuditRows(readOnly).length, 0)

    const real = applyLegacyQuarantineMarks({ report, db: readOnly, dryRun: false })
    assert.equal(real.ok, false)
    assert.equal(real.persisted, false)
    assert.equal(real.error?.code, 'LEGACY_APPLY_WRITE_FAILED')
    assert.equal(real.counts.applied, 0)
    assert.equal(real.counts.blocked, 4)
    assert.equal(real.mutation.inserts, 0)
    assert.ok(real.receipts.every((r) => r.action === 'blocked'))
    assert.equal(diarySnapshot(readOnly), before)
    assert.equal(quarantineAuditRows(readOnly).length, 0)
  } finally {
    readOnly.close()
    cleanup(fixture)
  }
})

test('目标与输入校验：必须显式传已打开 store/db，按路径打开一律拒绝', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const expectCode = (code) => (error) => error?.code === code

    assert.throws(() => applyLegacyQuarantineMarks({ report }), expectCode('LEGACY_APPLY_TARGET_REQUIRED'))
    assert.throws(() => applyLegacyQuarantineMarks({ report, store: fixture.dbPath }), expectCode('LEGACY_APPLY_PATH_NOT_ALLOWED'))
    assert.throws(() => applyLegacyQuarantineMarks({ report, db: fixture.dbPath }), expectCode('LEGACY_APPLY_PATH_NOT_ALLOWED'))
    assert.throws(
      () => applyLegacyQuarantineMarks({ report, store: fixture.store, dbPath: fixture.dbPath }),
      expectCode('LEGACY_APPLY_PATH_NOT_ALLOWED'),
    )
    assert.throws(() => applyLegacyQuarantineMarks({ store: fixture.store }), expectCode('LEGACY_APPLY_INPUT_REQUIRED'))
    assert.throws(
      () => applyLegacyQuarantineMarks({ store: fixture.store, report: { quarantine: 'nope' } }),
      expectCode('LEGACY_APPLY_INPUT_REQUIRED'),
    )
    assert.throws(() => applyLegacyQuarantineMarks({ store: fixture.store, report: { quarantine: 42 } }), expectCode('LEGACY_APPLY_INPUT_REQUIRED'))
    assert.throws(() => applyLegacyQuarantineMarks(null), expectCode('LEGACY_APPLY_INPUT_REQUIRED'))
    assert.throws(
      () => applyLegacyQuarantineMarks({ store: {}, report }),
      expectCode('LEGACY_APPLY_TARGET_REQUIRED'),
    )

    // 以上全部没有触发任何写入
    assert.equal(quarantineAuditRows(fixture.store.db).length, 0)
  } finally {
    cleanup(fixture)
  }
})

test('直接传 DatabaseSync（无 recordAudit）：走 audit_log INSERT 通道；空 marks 安全', () => {
  const fixture = makeFixture()
  try {
    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const before = diarySnapshot(fixture.store.db)
    const result = applyLegacyQuarantineMarks({ report, db: fixture.store.db, dryRun: false })
    assert.equal(result.ok, true)
    assert.equal(result.persisted, true)
    assert.equal(result.counts.applied, 4)
    assert.ok(result.receipts.every((r) => r.action === 'applied' && r.channel === 'audit_log.insert'))
    assert.ok(result.receipts.every((r) => /^audit:[0-9a-f-]{36}$/.test(r.receiptId)))
    const rows = quarantineAuditRows(fixture.store.db)
    assert.equal(rows.length, 4)
    assert.ok(rows.every((row) => row.id.startsWith('audit:')))
    assert.equal(diarySnapshot(fixture.store.db), before)

    // 空 marks：不写、不报错
    const empty = applyLegacyQuarantineMarks({ marks: [], store: fixture.store, dryRun: false })
    assert.equal(empty.ok, true)
    assert.equal(empty.counts.marks, 0)
    assert.equal(empty.counts.applied, 0)
    assert.equal(empty.persisted, true)
    assert.equal(empty.mutation.inserts, 0)
    const emptyDry = applyLegacyQuarantineMarks({ marks: [], db: fixture.store.db })
    assert.equal(emptyDry.ok, true)
    assert.equal(emptyDry.dryRun, true)
    assert.equal(emptyDry.persisted, false)
    assert.equal(quarantineAuditRows(fixture.store.db).length, 4)
  } finally {
    cleanup(fixture)
  }
})

test('audit_log 中已有损坏行：不匹配任何 mark，不计入已落账，单独报告', () => {
  const fixture = makeFixture()
  try {
    fixture.store.db.prepare(
      'INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('audit:broken', 's1', QUARANTINE_EVENT, '{not json', NOW)

    const report = scanLegacyDiaries(fixture.store.db, { now: NOW })
    const inspected = inspectLegacyQuarantineAudit({ store: fixture.store })
    assert.equal(inspected.total, 0)
    assert.equal(inspected.unreadable, 1)
    assert.deepEqual(inspected.unreadableIds, ['audit:broken'])

    const result = applyLegacyQuarantineMarks({ report, store: fixture.store, dryRun: false })
    assert.equal(result.ok, true)
    assert.equal(result.counts.applied, 4)
    assert.equal(result.unreadableAuditRows, 1)
    assert.deepEqual(result.unreadableAuditIds, ['audit:broken'])
    assert.equal(quarantineAuditRows(fixture.store.db).length, 5) // 4 新行 + 1 条损坏旧行保留
  } finally {
    cleanup(fixture)
  }
})

test('CLI：默认只读 dry-run；--apply 需 --confirm；写入幂等', () => {
  const fixture = makeFixture()
  fixture.store.close()
  try {
    const dry = spawnSync(process.execPath, [APPLY_MODULE, fixture.dbPath], { encoding: 'utf8' })
    assert.equal(dry.status, 0, dry.stderr)
    const dryOut = JSON.parse(dry.stdout)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.ok, true)
    assert.equal(dryOut.counts.toApply, 4)
    assert.equal(dryOut.mutation.inserts, 0)

    let ro = openLifeDbReadOnly(fixture.dbPath)
    try {
      assert.equal(quarantineAuditRows(ro).length, 0)
    } finally {
      ro.close()
    }

    const refused = spawnSync(process.execPath, [APPLY_MODULE, fixture.dbPath, '--apply'], { encoding: 'utf8' })
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /--confirm/)
    ro = openLifeDbReadOnly(fixture.dbPath)
    try {
      assert.equal(quarantineAuditRows(ro).length, 0)
    } finally {
      ro.close()
    }

    const applied = spawnSync(process.execPath, [APPLY_MODULE, fixture.dbPath, '--apply', '--confirm'], { encoding: 'utf8' })
    assert.equal(applied.status, 0, applied.stderr)
    const appliedOut = JSON.parse(applied.stdout)
    assert.equal(appliedOut.dryRun, false)
    assert.equal(appliedOut.ok, true)
    assert.equal(appliedOut.persisted, true)
    assert.equal(appliedOut.counts.applied, 4)

    const again = spawnSync(process.execPath, [APPLY_MODULE, fixture.dbPath, '--apply', '--confirm'], { encoding: 'utf8' })
    assert.equal(again.status, 0, again.stderr)
    const againOut = JSON.parse(again.stdout)
    assert.equal(againOut.ok, true)
    assert.equal(againOut.counts.applied, 0)
    assert.equal(againOut.counts.alreadyApplied, 4)

    ro = openLifeDbReadOnly(fixture.dbPath)
    try {
      assert.equal(quarantineAuditRows(ro).length, 4)
      assert.equal(ro.prepare('SELECT COUNT(*) AS n FROM diary_entries').get().n, 6)
    } finally {
      ro.close()
    }
  } finally {
    cleanup(fixture)
  }
})