import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import {
  LEGACY_AUDIT_SCHEMA,
  LEGACY_DISPOSITION,
  LEGACY_STATUS,
  QUARANTINE_EVENT,
  LegacyAuditError,
  applyQuarantineMarks,
  assertDiaryUsable,
  buildQuarantineMark,
  diaryUsageDecision,
  parseSourceRefs,
  renderLegacyAuditReport,
  replayLegacyAudit,
  scanLegacyDiaries,
  scanLifeDbReadOnly,
  selectUsableDiaries,
  sha256Hex,
  verifyLegacyAuditReport,
  verifyQuarantineMark,
} from './legacy-audit.mjs'

const NOW = 1_900_000_000_000

const SCHEMA = `
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
CREATE TABLE source_envelopes (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, trust TEXT NOT NULL, sensitivity TEXT NOT NULL,
  scope TEXT NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE episodes (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, session_id TEXT, turn_id TEXT, seq INTEGER,
  kind TEXT NOT NULL, role TEXT, content TEXT NOT NULL, source_id TEXT, created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE diary_entries (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, day TEXT NOT NULL, text TEXT NOT NULL,
  source_refs_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE audit_log (
  id TEXT PRIMARY KEY, subject_id TEXT, event TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);`

const TEXTS = {
  'diary:s1:verified': '现代日记：有 source envelope 支撑。',
  'diary:s1:mnemon': 'Mnemon 导入日记。',
  'diary:s1:pre': '信封启用前的历史日记。',
  'diary:s1:unsourced-legacy': '无来源历史日记（早于来源追踪）。',
  'diary:s1:unsourced-post': '来源追踪之后仍无来源。',
  'diary:s1:deleted': '来源被删除后的日记。',
  'diary:s1:unknown': '来源无法解析的日记。',
  'diary:s1:partial': '部分来源无法解析。',
  'diary:s1:future': '来源时间晚于日记。',
  'diary:s1:wrong-subject': '来源属于另一主体。',
  'diary:s1:malformed': 'source_refs_json 损坏。',
  'diary:s1:invalid': '含非法来源条目。',
  'diary:s1:mnemon-noaudit': '声称导入却无审计记录。',
  'diary:s1:mnemon-kind': 'mnemon 前缀指向非 legacy_insight。',
  'diary:s1:duplicate': '重复来源引用。',
  'diary:s1:mixed-broken': '未知与已删除混杂。',
  'diary:s2:unsourced': '另一主体无来源日记。',
}

function makeFixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (1, 100)').run()
  db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (2, 900)').run()
  db.prepare(`INSERT INTO source_envelopes(id, source_kind, trust, sensitivity, scope, expires_at, created_at)
    VALUES ('se:modern', 'user_direct', 'trusted_user', 'normal', 'local', NULL, 1000)`).run()

  const ep = db.prepare(`INSERT INTO episodes(id, subject_id, kind, role, content, source_id, created_at, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  ep.run('session-s:turn:9:user:1', 's1', 'turn_user', 'user', '现代来源', 'se:modern', 1500, 0)
  ep.run('session-s:1', 's1', 'user/message', 'user', '历史来源 1', null, 50, 0)
  ep.run('session-s:2', 's1', 'assistant/message', 'assistant', '历史来源 2', null, 60, 0)
  ep.run('session-s:3', 's1', 'assistant/message', 'assistant', '被删除来源', null, 80, 1)
  ep.run('session-o:1', 's2', 'user/message', 'user', '别的 subject', null, 70, 0)
  ep.run('session-s:8', 's1', 'turn_user', 'user', '未来来源', 'se:modern', 5000, 0)
  ep.run('mnemon:u1', 's1', 'legacy_insight', null, '已导入洞察', 'mnemon:space:u1', 30, 0)
  ep.run('mnemon:u2', 's1', 'legacy_insight', null, '未导入洞察', 'mnemon:space:u2', 40, 0)
  ep.run('mnemon:u3', 's1', 'turn_user', 'user', '类型不符', null, 45, 0)

  db.prepare(`INSERT INTO audit_log(id, subject_id, event, payload_json, created_at)
    VALUES ('audit:imp1', 's1', 'import_mnemon', ?, 500)`).run(JSON.stringify({
    insights: 1,
    items: [{ id: 'u1', episodeId: 'mnemon:u1' }],
  }))

  const diary = db.prepare(`INSERT INTO diary_entries(id, subject_id, day, text, source_refs_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const add = (id, subject, day, refs, createdAt) => {
    const raw = typeof refs === 'string' ? refs : JSON.stringify(refs)
    diary.run(id, subject, day, TEXTS[id], raw, createdAt, createdAt)
  }
  add('diary:s1:verified', 's1', '2026-01-01', ['session-s:turn:9:user:1'], 2000)
  add('diary:s1:mnemon', 's1', '2026-01-02', ['mnemon:u1'], 2000)
  add('diary:s1:pre', 's1', '2026-01-03', ['session-s:1', 'session-s:2'], 2010)
  add('diary:s1:unsourced-legacy', 's1', '2026-01-04', [], 800)
  add('diary:s1:unsourced-post', 's1', '2026-01-05', [], 1500)
  add('diary:s1:deleted', 's1', '2026-01-06', ['session-s:3'], 2000)
  add('diary:s1:unknown', 's1', '2026-01-07', ['session-s:404'], 2000)
  add('diary:s1:partial', 's1', '2026-01-08', ['session-s:turn:9:user:1', 'session-s:404'], 2000)
  add('diary:s1:future', 's1', '2026-01-09', ['session-s:8'], 2000)
  add('diary:s1:wrong-subject', 's1', '2026-01-10', ['session-o:1'], 2000)
  add('diary:s1:malformed', 's1', '2026-01-11', '{not json', 2000)
  add('diary:s1:invalid', 's1', '2026-01-12', ['session-s:1', 42, ''], 2000)
  add('diary:s1:mnemon-noaudit', 's1', '2026-01-13', ['mnemon:u2'], 2000)
  add('diary:s1:mnemon-kind', 's1', '2026-01-14', ['mnemon:u3'], 2000)
  add('diary:s1:duplicate', 's1', '2026-01-15', ['session-s:1', 'session-s:1'], 2000)
  add('diary:s1:mixed-broken', 's1', '2026-01-16', ['session-s:404', 'session-s:3'], 2000)
  add('diary:s2:unsourced', 's2', '2026-01-17', [], 800)
  return db
}

function scanFixture(options = {}) {
  const db = makeFixture()
  try {
    return scanLegacyDiaries(db, { now: NOW, ...options })
  } finally {
    db.close()
  }
}

function byId(report) {
  return Object.fromEntries(report.entries.map((entry) => [entry.diaryId, entry]))
}

test('parseSourceRefs: 空/畸形/非法条目/重复均不抛错且可报告', () => {
  assert.deepEqual(parseSourceRefs('[]').refs, [])
  assert.deepEqual(parseSourceRefs(null).refs, [])
  assert.deepEqual(parseSourceRefs([' e1 ', 'e1']).refs, ['e1'])
  assert.deepEqual(parseSourceRefs([' e1 ', 'e1']).duplicates, ['e1'])
  const bad = parseSourceRefs('{not json')
  assert.equal(bad.malformed, true)
  assert.equal(bad.malformedReason, 'invalid_json')
  assert.deepEqual(bad.refs, [])
  const notArray = parseSourceRefs('{"a":1}')
  assert.equal(notArray.malformed, true)
  assert.equal(notArray.malformedReason, 'not_array')
  const mixed = parseSourceRefs(['session-s:1', 42, '   '])
  assert.deepEqual(mixed.refs, ['session-s:1'])
  assert.equal(mixed.invalid.length, 2)
  assert.deepEqual(mixed.invalid.map((i) => i.reason), ['non_string', 'empty_string'])
})

test('scanLegacyDiaries: 正确区分正常历史迁移、无来源遗留与伪造', () => {
  const report = scanFixture()
  assert.equal(report.schema, LEGACY_AUDIT_SCHEMA)
  assert.equal(report.readOnly, true)
  assert.equal(report.entries.length, 17)
  const entries = byId(report)

  // 正常现代来源 → allow
  assert.equal(entries['diary:s1:verified'].status, LEGACY_STATUS.VERIFIED)
  assert.equal(entries['diary:s1:verified'].disposition, LEGACY_DISPOSITION.ALLOW)
  assert.equal(entries['diary:s1:verified'].provenanceLabel, null)
  assert.equal(entries['diary:s1:verified'].usage.allowed, true)
  assert.equal(entries['diary:s1:verified'].usage.requiresLabel, false)

  // Mnemon 导入（audit_log 可追溯）→ 正常历史迁移，可用但必须带标签
  const mnemon = entries['diary:s1:mnemon']
  assert.equal(mnemon.status, LEGACY_STATUS.LEGACY_MIGRATION)
  assert.equal(mnemon.subkind, 'mnemon_import')
  assert.equal(mnemon.disposition, LEGACY_DISPOSITION.ALLOW_LABELED)
  assert.equal(mnemon.provenanceLabel, 'legacy-migration:mnemon_import')
  assert.ok(mnemon.migrationEvidence.includes('mnemon_import_audit:import_mnemon:audit:imp1'))
  assert.equal(mnemon.usage.requiresLabel, true)
  assert.equal(mnemon.refs[0].importEvidence, 'import_mnemon:audit:imp1')

  // 信封启用前的历史 episode → 正常历史迁移
  const pre = entries['diary:s1:pre']
  assert.equal(pre.status, LEGACY_STATUS.LEGACY_MIGRATION)
  assert.equal(pre.subkind, 'pre_envelope_capture')
  assert.equal(pre.disposition, LEGACY_DISPOSITION.ALLOW_LABELED)
  assert.ok(pre.migrationEvidence.includes('pre_envelope_episodes:2/2'))
  assert.ok(pre.refs.every((r) => r.resolution === 'resolved' && r.preEnvelope === true))

  // 空 source_refs 且早于来源追踪 → 无来源历史遗留（隔离，不算伪造）
  const unsourced = entries['diary:s1:unsourced-legacy']
  assert.equal(unsourced.status, LEGACY_STATUS.LEGACY_UNSOURCED)
  assert.equal(unsourced.disposition, LEGACY_DISPOSITION.QUARANTINE)
  assert.equal(unsourced.severity, 'medium')
  assert.equal(unsourced.forgerySignals.length, 0)
  assert.equal(unsourced.usage.allowed, false)
  assert.ok(unsourced.migrationEvidence.includes('created_before_provenance_era:1000'))

  // 来源追踪之后仍无来源 → 伪造
  const post = entries['diary:s1:unsourced-post']
  assert.equal(post.status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.ok(post.forgerySignals.some((s) => s.code === 'empty_refs_after_provenance_era'))

  // 已删除来源
  const deleted = entries['diary:s1:deleted']
  assert.equal(deleted.status, LEGACY_STATUS.SOURCE_DELETED)
  assert.equal(deleted.refs[0].resolution, 'deleted')
  assert.equal(deleted.severity, 'high')

  // 未知来源
  assert.equal(entries['diary:s1:unknown'].status, LEGACY_STATUS.SOURCE_UNKNOWN)
  assert.equal(entries['diary:s1:unknown'].refs[0].resolution, 'unknown')

  // 各类伪造信号
  assert.equal(entries['diary:s1:partial'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.ok(entries['diary:s1:partial'].forgerySignals.some((s) => s.code === 'partial_resolution'))
  assert.equal(entries['diary:s1:future'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.equal(entries['diary:s1:future'].refs[0].resolution, 'future_dated')
  assert.ok(entries['diary:s1:future'].forgerySignals.some((s) => s.code === 'future_dated_ref'))
  assert.equal(entries['diary:s1:wrong-subject'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.equal(entries['diary:s1:wrong-subject'].refs[0].resolution, 'wrong_subject')
  assert.equal(entries['diary:s1:malformed'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.ok(entries['diary:s1:malformed'].forgerySignals.some((s) => s.code === 'malformed_source_refs'))
  assert.equal(entries['diary:s1:invalid'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.ok(entries['diary:s1:invalid'].forgerySignals.some((s) => s.code === 'invalid_ref_entry'))
  assert.equal(entries['diary:s1:mnemon-noaudit'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.ok(entries['diary:s1:mnemon-noaudit'].forgerySignals.some((s) => s.code === 'import_claim_without_audit'))
  assert.equal(entries['diary:s1:mnemon-kind'].status, LEGACY_STATUS.FORGED_SUSPECTED)
  assert.ok(entries['diary:s1:mnemon-kind'].forgerySignals.some((s) => s.code === 'ref_type_mismatch'))

  // 重复引用只作提示，不改变「全部可解析的历史来源」判定
  assert.equal(entries['diary:s1:duplicate'].status, LEGACY_STATUS.LEGACY_MIGRATION)
  assert.ok(entries['diary:s1:duplicate'].forgerySignals.some((s) => s.code === 'duplicate_refs'))
  assert.equal(entries['diary:s1:duplicate'].sourceRefs.length, 1)

  // 未知 + 已删除混杂且无有效来源：按未知来源隔离并记录 mixed_broken_refs
  assert.equal(entries['diary:s1:mixed-broken'].status, LEGACY_STATUS.SOURCE_UNKNOWN)
  assert.ok(entries['diary:s1:mixed-broken'].forgerySignals.some((s) => s.code === 'mixed_broken_refs'))

  // 汇总与异常计数
  assert.equal(report.summary.total, 17)
  assert.equal(report.summary.allowed, 1)
  assert.equal(report.summary.allowedLabeled, 3)
  assert.equal(report.summary.quarantined, 13)
  assert.equal(report.summary.byStatus.verified, 1)
  assert.equal(report.summary.byStatus.legacy_migration, 3)
  assert.equal(report.summary.byStatus.legacy_unsourced, 2)
  assert.equal(report.summary.byStatus.source_deleted, 1)
  assert.equal(report.summary.byStatus.source_unknown, 2)
  assert.equal(report.summary.byStatus.forged_suspected, 8)
  assert.equal(report.summary.anomalies.emptyRefs, 3)
  assert.equal(report.summary.anomalies.deletedRefs, 2)
  assert.equal(report.summary.anomalies.unknownRefs, 3)
  assert.equal(report.summary.anomalies.invalidRefs, 2)
  assert.equal(report.summary.anomalies.entriesWithForgerySignals, 10)

  // 报告不复制原文，只保留摘要
  for (const entry of report.entries) {
    assert.equal(entry.textSha256, sha256Hex(TEXTS[entry.diaryId]))
    assert.equal(entry.textChars, TEXTS[entry.diaryId].length)
    assert.equal('text' in entry, false)
    assert.equal('excerpt' in entry, false)
  }

  // 隔离标记只覆盖 quarantine 条目
  assert.equal(report.quarantine.length, 13)
  for (const mark of report.quarantine) {
    assert.equal(verifyQuarantineMark(mark).ok, true)
    assert.equal(mark.originalRetained, true)
    assert.equal(mark.deleteOriginal, false)
    assert.equal(mark.silentUse, false)
    assert.equal(mark.usagePolicy, 'deny_until_review')
    assert.equal(mark.markId, `legacy-quarantine:${mark.diaryId}`)
  }
})

test('scanLegacyDiaries: subjectId 过滤、excerpt 显式开启、报告可确定性复现', () => {
  const db = makeFixture()
  try {
    const s2 = scanLegacyDiaries(db, { subjectId: 's2', now: NOW })
    assert.equal(s2.entries.length, 1)
    assert.equal(s2.entries[0].diaryId, 'diary:s2:unsourced')
    assert.equal(s2.entries[0].status, LEGACY_STATUS.LEGACY_UNSOURCED)
    assert.equal(s2.scope.subjectId, 's2')

    const withExcerpt = scanLegacyDiaries(db, { now: NOW, excerptChars: 8 })
    for (const entry of withExcerpt.entries) {
      if (TEXTS[entry.diaryId].length > 8) assert.ok(entry.excerpt.endsWith('…') && entry.excerpt.length <= 9)
      else assert.equal(entry.excerpt, TEXTS[entry.diaryId])
    }
    // excerpt 属于展示字段，不影响 hash
    assert.equal(withExcerpt.replay.reportHash, scanLegacyDiaries(db, { now: NOW }).replay.reportHash)

    const a = scanLegacyDiaries(db, { now: NOW })
    const b = scanLegacyDiaries(db, { now: NOW })
    assert.equal(a.replay.reportHash, b.replay.reportHash)
    assert.equal(a.replay.headHash, b.replay.headHash)
    assert.deepEqual(a.quarantine, b.quarantine)
    // now 只影响 markedAt/markHash，不影响内容 reportHash
    const c = scanLegacyDiaries(db, { now: NOW + 12345 })
    assert.equal(a.replay.reportHash, c.replay.reportHash)
    assert.notEqual(a.quarantine[0].markHash, c.quarantine[0].markHash)
  } finally {
    db.close()
  }
})

test('verifyLegacyAuditReport: 通过自校验，并检测篡改（条目/汇总/标记/回放链）', () => {
  const report = scanFixture()
  const ok = verifyLegacyAuditReport(report)
  assert.equal(ok.ok, true, JSON.stringify(ok.mismatches))
  assert.ok(ok.checks.length >= 7)
  assert.ok(ok.checks.every((c) => c.ok))

  const t1 = structuredClone(report)
  t1.entries[0].status = LEGACY_STATUS.QUARANTINE
  const v1 = verifyLegacyAuditReport(t1)
  assert.equal(v1.ok, false)
  assert.ok(v1.mismatches.some((m) => m.name === 'entry.hash' || m.name === 'entry.status_policy'))

  const t2 = structuredClone(report)
  t2.summary.total = 99
  const v2 = verifyLegacyAuditReport(t2)
  assert.equal(v2.ok, false)
  assert.ok(v2.mismatches.some((m) => m.name === 'summary.matches_entries'))

  const t3 = structuredClone(report)
  t3.quarantine[0].deleteOriginal = true
  t3.quarantine[0].silentUse = true
  const v3 = verifyLegacyAuditReport(t3)
  assert.equal(v3.ok, false)
  assert.ok(v3.mismatches.some((m) => m.name === 'quarantine.marks_valid'))

  const t4 = structuredClone(report)
  t4.replay.events[2].data.status = 'verified'
  const v4 = verifyLegacyAuditReport(t4)
  assert.equal(v4.ok, false)
  assert.ok(v4.mismatches.some((m) => m.name === 'replay.chain'))

  const t5 = structuredClone(report)
  t5.replay.reportHash = '0'.repeat(64)
  const v5 = verifyLegacyAuditReport(t5)
  assert.equal(v5.ok, false)
  assert.ok(v5.mismatches.some((m) => m.name === 'replay.reportHash'))

  const t6 = structuredClone(report)
  t6.quarantine.pop()
  const v6 = verifyLegacyAuditReport(t6)
  assert.equal(v6.ok, false)
  assert.ok(v6.mismatches.some((m) => m.name === 'quarantine.marks_cover_entries'))
})

test('replayLegacyAudit: 同 DB 重跑 hash 一致；新增日记可被回放发现', () => {
  const db = makeFixture()
  try {
    const report = scanLegacyDiaries(db, { now: NOW })
    const replayed = replayLegacyAudit(db, report)
    assert.equal(replayed.ok, true, JSON.stringify(replayed.differences))
    assert.equal(replayed.reportHashMatches, true)
    assert.equal(replayed.differences.length, 0)
    assert.equal(replayed.verify.ok, true)

    db.prepare(`INSERT INTO diary_entries(id, subject_id, day, text, source_refs_json, created_at, updated_at)
      VALUES ('diary:s1:new', 's1', '2026-02-01', '新插入日记', '[]', 3000, 3000)`).run()
    const after = replayLegacyAudit(db, report)
    assert.equal(after.ok, false)
    assert.equal(after.reportHashMatches, false)
    assert.ok(after.differences.some((d) => d.type === 'report_hash'))
    assert.ok(after.differences.some((d) => d.type === 'entry_added' && d.diaryId === 'diary:s1:new'))
  } finally {
    db.close()
  }
})

test('隔离与使用闸门：不删除原文、不静默使用、无 writer 不假装落账', () => {
  const report = scanFixture()
  const unknown = report.entries.find((e) => e.diaryId === 'diary:s1:unknown')
  const mnemon = report.entries.find((e) => e.diaryId === 'diary:s1:mnemon')

  // 使用闸门
  assert.throws(() => assertDiaryUsable(unknown), (err) => err instanceof LegacyAuditError && err.code === 'LEGACY_DIARY_QUARANTINED')
  const blockedDecision = diaryUsageDecision(unknown)
  assert.equal(blockedDecision.allowed, false)
  assert.equal(blockedDecision.requiresLabel, false)
  const allowedDecision = assertDiaryUsable(mnemon)
  assert.equal(allowedDecision.allowed, true)
  assert.equal(allowedDecision.requiresLabel, true)
  assert.equal(allowedDecision.label, 'legacy-migration:mnemon_import')

  const selected = selectUsableDiaries(report)
  assert.equal(selected.usable.length, 1)
  assert.equal(selected.labeled.length, 3)
  assert.equal(selected.blocked.length, 13)
  assert.ok(selected.blocked.every((b) => b.reason))

  // 非 quarantine 条目不会生成隔离标记
  assert.equal(buildQuarantineMark(mnemon, { now: NOW }), null)

  // 无 writer：pending，不假装持久化
  const noWriter = applyQuarantineMarks(report.quarantine)
  assert.equal(noWriter.marks, 13)
  assert.equal(noWriter.persisted, false)
  assert.equal(noWriter.applied.length, 0)
  assert.equal(noWriter.pending.length, 13)
  assert.equal(noWriter.silent, false)
  assert.deepEqual(noWriter.pending, report.quarantine.map((m) => m.markId))

  // 注入 LifeStore：只追加 audit_log，diary_entries 原文/字段完全不变
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.addDiary({ id: 'diary:s1:unknown', subjectId: 's1', day: '2026-01-07', text: '来源无法解析的日记。', sourceRefs: ['session-s:404'], createdAt: 2000 })
  const before = JSON.stringify(store.db.prepare('SELECT * FROM diary_entries ORDER BY id').all())
  const applied = applyQuarantineMarks(report.quarantine, { store })
  assert.equal(applied.persisted, true)
  assert.equal(applied.applied.length, 13)
  assert.equal(applied.pending.length, 0)
  assert.ok(applied.receipts.every((r) => typeof r.receiptId === 'string' && r.receiptId.startsWith('audit:')))
  const after = JSON.stringify(store.db.prepare('SELECT * FROM diary_entries ORDER BY id').all())
  assert.equal(after, before)
  const audits = store.db.prepare('SELECT * FROM audit_log WHERE event = ? ORDER BY created_at, id').all(QUARANTINE_EVENT)
  assert.equal(audits.length, 13)
  for (const row of audits) {
    const payload = JSON.parse(row.payload_json)
    assert.equal(payload.originalRetained, true)
    assert.equal(payload.deleteOriginal, false)
    assert.equal(payload.silentUse, false)
    assert.equal(payload.usagePolicy, 'deny_until_review')
    assert.equal(payload.idempotencyKey, payload.markId)
    assert.equal(payload.actor, 'legacy-audit')
  }
  const unknownAudit = audits.find((row) => JSON.parse(row.payload_json).diaryId === 'diary:s1:unknown')
  assert.ok(unknownAudit)
  assert.equal(JSON.parse(unknownAudit.payload_json).status, LEGACY_STATUS.SOURCE_UNKNOWN)
  store.close()

  // 自定义 write 通道
  const written = []
  const viaWrite = applyQuarantineMarks(report.quarantine.slice(0, 2), { write: (mark) => { written.push(mark.markId); return `r:${written.length}` } })
  assert.equal(viaWrite.persisted, true)
  assert.equal(viaWrite.applied.length, 2)
  assert.equal(written.length, 2)

  // 标记被篡改则拒绝落账
  const badMark = { ...report.quarantine[0], deleteOriginal: true }
  assert.throws(() => applyQuarantineMarks([badMark]), (err) => err instanceof LegacyAuditError && err.code === 'LEGACY_AUDIT_MARK_INVALID')
})

test('scanLifeDbReadOnly: 真实文件只读扫描，不修改 DB 主文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-audit-'))
  const dbPath = join(dir, 'life.db')
  try {
    const store = new LifeStore(dbPath)
    store.addSubject('s1', 'test')
    store.addDiary({ id: 'diary:s1:legacy', subjectId: 's1', day: '2026-12-24', text: '更早的无来源日记', sourceRefs: [], createdAt: 1000 })
    store.addDiary({ id: 'diary:s1:sourced', subjectId: 's1', day: '2026-12-24', text: '现代日记', sourceRefs: ['session-x:1'], createdAt: 1000 })
    store.db.prepare(`INSERT INTO episodes(id, subject_id, kind, role, content, source_id, created_at, deleted)
      VALUES ('session-x:1', 's1', 'turn_user', 'user', '现代来源', NULL, 1500, 0)`).run()
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    store.close()

    const hashBefore = createHash('sha256').update(readFileSync(dbPath)).digest('hex')
    const report = scanLifeDbReadOnly(dbPath, { now: NOW })
    const hashAfter = createHash('sha256').update(readFileSync(dbPath)).digest('hex')
    assert.equal(hashAfter, hashBefore)
    assert.equal(report.readOnly, true)
    assert.equal(report.entries.length, 2)
    const entries = byId(report)
    // 无信封/无 v2 之后的来源追踪时间：空来源按历史遗留隔离
    assert.equal(entries['diary:s1:legacy'].status, LEGACY_STATUS.LEGACY_UNSOURCED)
    // 来源 episode 无 source_id、创建晚于日记 → 未来来源 → 伪造
    assert.equal(entries['diary:s1:sourced'].status, LEGACY_STATUS.FORGED_SUSPECTED)
    assert.ok(entries['diary:s1:sourced'].forgerySignals.some((s) => s.code === 'future_dated_ref'))
    // 原文仍在
    const db = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(db.prepare("SELECT text FROM diary_entries WHERE id = 'diary:s1:legacy'").get().text, '更早的无来源日记')
    db.close()
    assert.equal(verifyLegacyAuditReport(report).ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('renderLegacyAuditReport: 输出可读清单与隔离标记', () => {
  const report = scanFixture({ excerptChars: 30 })
  const text = renderLegacyAuditReport(report, { excerpts: true })
  assert.match(text, /无来源历史日记审计/)
  assert.match(text, /只读扫描：是/)
  assert.match(text, /共 17 条：可用 1，可用但须带标签 3，隔离 13/)
  assert.match(text, /\[quarantine\/legacy_unsourced\] diary:s1:unsourced-legacy/)
  assert.match(text, /\[quarantine\/forged_suspected\] diary:s1:future/)
  assert.match(text, /mnemon_import_audit:import_mnemon:audit:imp1/)
  assert.match(text, /隔离标记（未写入 DB，待调用方落账；原文保留）/)
  assert.match(text, /excerpt: /)
  assert.match(text, /reportHash=[0-9a-f]{64}/)
})
