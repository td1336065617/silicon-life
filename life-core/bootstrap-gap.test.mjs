import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { ensureActiveBackup } from './bootstrap-backup.mjs'
import {
  BOOTSTRAP_GAP_SCHEMA,
  GAP_CODES,
  GAP_CLASSIFICATION,
  LEGACY_ACTIVATION_REASON,
  REMEDIATION_IDS,
  SEED_ACTIVATION_REASON,
  inspectBootstrapGap,
  renderBootstrapGapReport,
  verifyBootstrapGapReport,
} from './bootstrap-gap.mjs'

const LIFE_CORE_DIR = fileURLToPath(new URL('.', import.meta.url))

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-bootstrap-gap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function openStore(t, dir) {
  const store = new LifeStore(join(dir, 'life.db'))
  t.after(() => { try { store.close() } catch {} })
  return store
}

function newFixture(t, subjectId = 's1') {
  const dir = makeDir(t)
  const dbPath = join(dir, 'life.db')
  const backupDir = join(dir, 'backups')
  const store = openStore(t, dir)
  store.addSubject(subjectId, 'test')
  store.createGenesis({
    subjectId, createdBy: 'owner', host: 'local',
    modelProvider: 'qianwen', modelId: 'deepseek-v4.1-flash-1214', seedHash: 'seed-hash',
  })
  return { dir, dbPath, backupDir, store, subjectId }
}

function appendMemory(store, subjectId, id, createdAt, kind = 'message') {
  store.appendEpisode({
    id, subjectId, sessionId: 'sess-1', turnId: `turn-${id}`, kind, role: 'user',
    content: '今天第一次醒来，记忆从今天开始。', sourceId: 'first-day', createdAt,
  })
  return store.getEpisode(id)
}

function activationAt(store, subjectId) {
  // lifecycle_states.last_transition_at 与 lifecycle_transitions.at 是两次 Date.now()，
  // 以 transitions.at 为准（verifyBootstrapSequence 也用这个）。
  return store.db.prepare(
    "SELECT at FROM lifecycle_transitions WHERE subject_id = ? AND from_state = 'seed' AND to_state = 'active' ORDER BY at ASC, rowid ASC LIMIT 1",
  ).get(subjectId).at
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function snapshotTree(dir) {
  if (!existsSync(dir)) return null
  const out = {}
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    out[name] = sha256File(path)
  }
  return out
}

function writeFakeSeedManifest(backupDir, subjectId, { backupPath, createdAt, lifecycleState, withFile = true, body = null }) {
  if (withFile) {
    if (!existsSync(backupPath)) copyFileSync(join(backupDir, '.source.db'), backupPath)
  }
  const manifestPath = `${backupPath}.manifest.json`
  const manifest = body ?? {
    format_version: 1,
    schema_version: 2,
    subject_id: subjectId,
    reason: 'seed',
    created_at: createdAt,
    lifecycle: { state: lifecycleState, epoch: 1 },
    excluded: ['keys', 'model-weights', 'DSH-session-external-copies'],
    checksum: { algorithm: 'sha256', value: existsSync(backupPath) ? sha256File(backupPath) : '0'.repeat(64) },
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  return manifestPath
}

test('compliant first day: bootstrapLifecycle → seed backup → active → first memory → active backup is ok', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  const bootstrap = store.bootstrapLifecycle(subjectId, { seedBackupDir: backupDir })
  assert.equal(bootstrap.lifecycle.state, 'active')
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)
  const active = ensureActiveBackup(store, subjectId, { backupDir })
  assert.equal(active.reason, 'created')

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 111 })
  assert.equal(report.schema, BOOTSTRAP_GAP_SCHEMA)
  assert.equal(report.readOnly, true)
  assert.equal(report.ok, true)
  assert.equal(report.gap, false)
  assert.equal(report.status, 'compliant')
  assert.equal(report.classification, GAP_CLASSIFICATION.BOOTSTRAP)
  assert.deepEqual(report.gapCodes, [])
  assert.equal(report.evidence.activation.reason, SEED_ACTIVATION_REASON)
  assert.equal(report.evidence.seedBackup.found, true)
  assert.equal(report.evidence.activeBackup.found, true)
  assert.equal(report.sequence.ok, true)
  assert.equal(report.simulation.requireSeedBackupTrue.reason, 'already-backed-up')
  assert.deepEqual(report.remediation, [])
  assert.equal(report.userConfirmation.requiredForRemediation, false)
  assert.equal(verifyBootstrapGapReport(report).ok, true)
  const markdown = renderBootstrapGapReport(report)
  assert.match(markdown, /FR-01 bootstrap gap 报告/)
  assert.match(markdown, /compliant/)
})

test('bootstrapLifecycle with seed backup but no active backup: only active-backup-missing remains', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.bootstrapLifecycle(subjectId, { seedBackupDir: backupDir })
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 222 })
  assert.equal(report.gap, true)
  assert.deepEqual(report.gapCodes, [GAP_CODES.ACTIVE_BACKUP_MISSING])
  assert.equal(report.classification, GAP_CLASSIFICATION.BOOTSTRAP)
  assert.equal(report.evidence.seedBackup.found, true)
  assert.equal(report.simulation.requireSeedBackupTrue.outcome, 'would-create')
  assert.ok(report.remediation.some((option) => option.id === REMEDIATION_IDS.LEAVE_AS_IS && option.recommendation === 'default'))
})

test('legacy ensureLifecycle + post-activation first memory: seed missing is the next blocker (SEED_BACKUP_MISSING)', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 333 })
  assert.equal(report.gap, true)
  assert.equal(report.status, 'legacy-bootstrap-gap')
  assert.equal(report.classification, GAP_CLASSIFICATION.LEGACY)
  assert.equal(report.evidence.activation.reason, LEGACY_ACTIVATION_REASON)
  assert.equal(report.evidence.seedBackup.found, false)
  assert.ok(report.gapCodes.includes(GAP_CODES.SEED_BACKUP_MISSING))
  assert.ok(report.gapCodes.includes(GAP_CODES.LIFECYCLE_FROM_LEGACY_ENSURE))
  assert.ok(report.gapCodes.includes(GAP_CODES.ACTIVE_BACKUP_MISSING))
  assert.ok(!report.gapCodes.includes(GAP_CODES.FIRST_MEMORY_BEFORE_ACTIVATION))

  assert.equal(report.sequence.ok, false)
  assert.ok(report.sequence.violations.some((item) => item.code === 'seed-backup-missing'))
  assert.equal(report.simulation.requireSeedBackupTrue.outcome, 'throws')
  assert.equal(report.simulation.requireSeedBackupTrue.code, 'SEED_BACKUP_MISSING')
  assert.equal(report.simulation.requireSeedBackupFalse.outcome, 'would-create')

  // 只读：报告不创建备份目录，不改 DB
  assert.equal(existsSync(backupDir), false)
  assert.equal(report.evidence.backups.manifests.length, 0)
  assert.ok(report.notes.some((note) => note.includes(LEGACY_ACTIVATION_REASON)))
  assert.ok(report.notes.some((note) => note.includes(SEED_ACTIVATION_REASON)))
})

test('pre-activation episodes (legacy history) make ensureActiveBackup skip first-memory-before-activation before seed check', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:legacy', at - 60_000, 'legacy_insight')
  appendMemory(store, subjectId, 'ep:post', at)

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 444 })
  assert.equal(report.evidence.firstMemory.id, 'ep:legacy')
  assert.equal(report.evidence.firstMemory.beforeActivation, true)
  assert.equal(report.evidence.episodes.preActivation, 1)
  assert.ok(report.gapCodes.includes(GAP_CODES.FIRST_MEMORY_BEFORE_ACTIVATION))
  assert.ok(report.gapCodes.includes(GAP_CODES.SEED_BACKUP_MISSING))

  assert.equal(report.simulation.requireSeedBackupTrue.outcome, 'skipped')
  assert.equal(report.simulation.requireSeedBackupTrue.reason, 'first-memory-before-activation')
  assert.equal(report.simulation.requireSeedBackupFalse.reason, 'first-memory-before-activation')
  const hypothetical = report.simulation.hypotheticalIfFirstMemoryIsFirstPostActivation
  assert.ok(hypothetical)
  assert.equal(hypothetical.firstMemory.id, 'ep:post')
  assert.equal(hypothetical.requireSeedBackupTrue.outcome, 'throws')
  assert.equal(hypothetical.requireSeedBackupTrue.code, 'SEED_BACKUP_MISSING')
  assert.ok(report.notes.some((note) => note.includes('first-memory-before-activation')))
})

test('bootstrapLifecycle reason without a seed backup is still a gap (reason string is not trusted)', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.bootstrapLifecycle(subjectId, { seedBackupDir: null })
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 555 })
  assert.equal(report.classification, GAP_CLASSIFICATION.BOOTSTRAP)
  assert.equal(report.evidence.activation.reason, SEED_ACTIVATION_REASON)
  assert.equal(report.evidence.seedBackup.found, false)
  assert.ok(report.gapCodes.includes(GAP_CODES.SEED_BACKUP_MISSING))
  assert.ok(report.notes.some((note) => note.includes('证据矛盾')))
})

test('a fake seed manifest is never accepted; suspicious evidence is flagged and not counted as valid', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  // 用 active 库做一个真实可校验的备份，然后伪造 seed manifest
  const backupPath = join(backupDir, 'seed-fake.db')
  store.backupTo(backupPath)
  writeFakeSeedManifest(backupDir, subjectId, {
    backupPath,
    createdAt: at + 1,
    lifecycleState: 'active',
    withFile: false,
  })

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 666 })
  assert.equal(report.evidence.seedBackup.found, false)
  assert.equal(report.evidence.seedBackup.valid.length, 0)
  assert.ok(report.evidence.seedBackup.rejected.length >= 1)
  assert.ok(report.evidence.seedBackup.rejected[0].error.includes('lifecycle state active != seed'))
  const kinds = report.evidence.seedBackup.suspicious.map((item) => item.kind)
  assert.ok(kinds.includes('seed-manifest-lifecycle-not-seed'))
  assert.ok(kinds.includes('seed-manifest-after-activation'))
  assert.ok(kinds.includes('seed-backup-content-not-seed'))
  assert.ok(report.gapCodes.includes(GAP_CODES.SUSPICIOUS_SEED_EVIDENCE))
  assert.ok(report.gapCodes.includes(GAP_CODES.SEED_BACKUP_MISSING))
  assert.ok(report.gapCodes.includes(GAP_CODES.SEED_BACKUP_INVALID))

  // 补救列表里没有“伪造”选项；伪造只出现在禁止清单
  assert.ok(report.remediation.every((option) => option.fabricatesSeedSnapshot === false))
  assert.ok(report.prohibited.some((item) => item.id === REMEDIATION_IDS.FABRICATE_SEED_SNAPSHOT))
  assert.ok(report.prohibited.some((item) => item.id === REMEDIATION_IDS.REWRITE_TRANSITION_REASON))
  assert.ok(report.prohibited.some((item) => item.id === REMEDIATION_IDS.NEW_SEED_BACKUP_NOW))
  assert.equal(report.userConfirmation.requiredForRemediation, true)
  assert.ok(report.userConfirmation.actionsRequiringConfirmation.includes(REMEDIATION_IDS.ACKNOWLEDGE_GAP_AUDIT))
})

test('an unmanifested backup taken while lifecycle is seed is reported as a candidate, not auto-promoted', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  // 在 seed 状态下复制一份 DB 作为“无 manifest 的候选”，但模块不会把它当 seed 备份
  store.backupTo(join(backupDir, 'seed-candidate.db'))

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 777 })
  assert.equal(report.evidence.seedBackup.found, false)
  assert.equal(report.evidence.seedBackup.unmanifestedSeedCandidates.length, 1)
  assert.ok(report.gapCodes.includes(GAP_CODES.SEED_BACKUP_MISSING))
  assert.ok(report.notes.some((note) => note.includes('无 manifest')))
})

test('malformed manifest is reported, not silently ignored', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  mkdirSync(backupDir, { recursive: true })
  const manifestPath = join(backupDir, 'seed-broken.db.manifest.json')
  writeFileSync(manifestPath, '{ not valid json')
  writeFileSync(join(backupDir, 'seed-broken.db'), 'not a database')

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 888 })
  assert.equal(report.evidence.backups.invalidManifests.length, 1)
  assert.equal(report.evidence.backups.invalidManifests[0].manifestPath, manifestPath)
  assert.ok(report.gapCodes.includes(GAP_CODES.BACKUP_MANIFEST_UNREADABLE))
  const manifestStep = report.sequence.steps.find((step) => step.name === 'manifests-readable')
  assert.equal(manifestStep.ok, false)
})

test('missing database fails closed; valid report hash is deterministic and tamper-evident', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  const first = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 999 })
  const second = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 999 })
  assert.equal(first.reportHash, second.reportHash)
  assert.equal(verifyBootstrapGapReport(first).ok, true)

  const tampered = { ...first, gapCodes: ['tampered'] }
  assert.equal(verifyBootstrapGapReport(tampered).ok, false)

  const missing = join(makeDir(t), 'absent.db')
  assert.throws(() => inspectBootstrapGap({ dbPath: missing }), (error) => error.code === 'DB_MISSING')
  assert.equal(existsSync(missing), false)
})

test('inspection is read-only: DB bytes and backup directory are unchanged', (t) => {
  const { dir, dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)
  store.close()

  const before = { db: snapshotTree(dir), backups: snapshotTree(backupDir) }
  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 1234 })
  const after = { db: snapshotTree(dir), backups: snapshotTree(backupDir) }
  assert.equal(report.gap, true)
  assert.deepEqual(after, before)
  assert.equal(existsSync(backupDir), false)
})

test('CLI is read-only and --fail-on-gap exits 2 for a legacy gap', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)
  store.close()

  const before = snapshotTree(backupDir)
  const result = spawnSync(process.execPath, [
    join(LIFE_CORE_DIR, 'bootstrap-gap.mjs'), dbPath, '--json', '--fail-on-gap', '--subject', subjectId,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 2, result.stderr)
  const parsed = JSON.parse(result.stdout)
  assert.equal(parsed.schema, BOOTSTRAP_GAP_SCHEMA)
  assert.equal(parsed.gap, true)
  assert.equal(parsed.readOnly, true)
  assert.deepEqual(snapshotTree(backupDir), before)
})

test('markdown report renders evidence, remediation options and user-confirmation gate', (t) => {
  const { dbPath, backupDir, store, subjectId } = newFixture(t)
  store.initLifecycle(subjectId)
  store.ensureLifecycle(subjectId)
  const at = activationAt(store, subjectId)
  appendMemory(store, subjectId, 'ep:first', at)

  const report = inspectBootstrapGap({ dbPath, backupDir, subjectId, now: 4321 })
  const markdown = renderBootstrapGapReport(report)
  assert.match(markdown, /legacy-bootstrap-gap/)
  assert.match(markdown, /seed-backup-missing/)
  assert.match(markdown, /initial activation/)
  assert.match(markdown, /acknowledge-gap-audit/)
  assert.match(markdown, /fabricate-seed-snapshot/)
  assert.match(markdown, /需用户确认|需要确认/)
  assert.ok(markdown.includes(report.reportHash))
})
