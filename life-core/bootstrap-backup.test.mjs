import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import { verifyBackupManifest } from './maintenance.mjs'
import {
  ACTIVE_BACKUP_REASON,
  SEED_BACKUP_REASON,
  ensureActiveBackup,
  verifyBootstrapSequence,
} from './bootstrap-backup.mjs'

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-bootstrap-backup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function openStore(t, dir) {
  const store = new LifeStore(join(dir, 'life.db'))
  t.after(() => { try { store.close() } catch {} })
  return store
}

function appendMemory(store, id, createdAt = Date.now(), subjectId = 's1') {
  store.appendEpisode({
    id, subjectId, sessionId: 'sess-1', turnId: `turn-${id}`, kind: 'message', role: 'user',
    content: '今天第一次醒来，记忆从今天开始。', sourceId: 'first-day', createdAt,
  })
  return store.getEpisode(id)
}

function listBackups(backupDir) {
  if (!existsSync(backupDir)) return []
  return readdirSync(backupDir).sort()
}

function firstDay(t, { withMemory = true } = {}) {
  const dir = makeDir(t)
  const backupDir = join(dir, 'backups')
  const store = openStore(t, dir)
  store.addSubject('s1', 'test')
  store.createGenesis({
    subjectId: 's1', createdBy: 'owner', host: 'local',
    modelProvider: 'qianwen', modelId: 'deepseek-v4.1-flash-1214', seedHash: 'seed-hash',
  })
  store.createIdentityContract({ subjectId: 's1', voiceAndName: { name: '小硅' } })
  store.initLifecycle('s1')
  const bootstrap = store.bootstrapLifecycle('s1', { seedBackupDir: backupDir })
  const episode = withMemory ? appendMemory(store, 'ep:first') : null
  return { dir, store, backupDir, bootstrap, episode }
}

test('first day: seed backup → active → first memory → second active backup, sequence verifiable', (t) => {
  const { store, backupDir, bootstrap, episode } = firstDay(t)
  assert.equal(bootstrap.lifecycle.state, 'active')
  assert.ok(existsSync(bootstrap.seedBackup))

  const before = verifyBootstrapSequence(store, 's1', { backupDir, now: () => 1 })
  assert.equal(before.ok, false)
  assert.ok(before.violations.some((item) => item.code === 'active-backup-missing'))
  assert.equal(before.steps.find((step) => step.name === 'seed-backup').ok, true)
  assert.equal(before.steps.find((step) => step.name === 'first-memory').ok, true)
  assert.equal(before.steps.find((step) => step.name === 'genesis').ok, true)

  const seedManifest = JSON.parse(readFileSync(`${bootstrap.seedBackup}.manifest.json`, 'utf8'))
  assert.equal(seedManifest.reason, SEED_BACKUP_REASON)
  assert.equal(seedManifest.lifecycle.state, 'seed')
  assert.equal(listBackups(backupDir).filter((name) => name.endsWith('.db')).length, 1)

  const result = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(result.ok, true)
  assert.equal(result.backedUp, true)
  assert.equal(result.skipped, false)
  assert.equal(result.reason, 'created')
  assert.ok(existsSync(result.backupPath))
  assert.equal(result.manifest.reason, ACTIVE_BACKUP_REASON)
  assert.equal(result.manifest.subject_id, 's1')
  assert.equal(result.manifest.lifecycle.state, 'active')
  const hash = createHash('sha256').update(readFileSync(result.backupPath)).digest('hex')
  assert.equal(result.manifest.checksum.value, hash)
  assert.ok(result.manifest.created_at >= episode.created_at)
  assert.ok(result.auditId)
  assert.equal(store.listAudit('s1').filter((row) => row.event === 'active_backup_created').length, 1)

  const after = verifyBootstrapSequence(store, 's1', { backupDir, now: () => 1 })
  assert.equal(after.ok, true, JSON.stringify(after.violations))
  assert.deepEqual(after.violations, [])
  assert.ok(after.seedBackup && after.activeBackup)
  assert.notEqual(after.seedBackup.path, after.activeBackup.path)
  assert.equal(after.seedBackup.manifest.reason, SEED_BACKUP_REASON)
  assert.equal(after.activeBackup.manifest.reason, ACTIVE_BACKUP_REASON)
  assert.ok(after.seedBackup.manifest.created_at <= after.activation.at)
  assert.ok(after.activeBackup.manifest.created_at >= after.firstMemory.createdAt)
  assert.ok(after.steps.length >= 8)
  assert.ok(after.steps.every((step) => step.ok))
  assert.equal(listBackups(backupDir).filter((name) => name.endsWith('.db')).length, 2)
})

test('ensureActiveBackup is idempotent across repeated calls and a missing audit marker', (t) => {
  const { store, backupDir } = firstDay(t)
  const first = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(first.backedUp, true)
  const filesBefore = listBackups(backupDir)

  const second = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(second.ok, true)
  assert.equal(second.backedUp, false)
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'already-backed-up')
  assert.equal(second.backupPath, first.backupPath)
  assert.deepEqual(listBackups(backupDir), filesBefore)

  // Crash after the manifest was written but before the audit marker: the manifest alone prevents a third backup.
  store.db.prepare("DELETE FROM audit_log WHERE event = 'active_backup_created'").run()
  const third = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(third.reason, 'already-backed-up')
  assert.deepEqual(listBackups(backupDir), filesBefore)
  assert.equal(listBackups(backupDir).filter((name) => name.startsWith('active-first-memory-') && name.endsWith('.db')).length, 1)
  assert.equal(listBackups(backupDir).filter((name) => name.endsWith('.db')).length, 2)
})

test('no first memory: no active backup is taken and the sequence stays incomplete', (t) => {
  const { store, backupDir, bootstrap } = firstDay(t, { withMemory: false })
  const dbBefore = listBackups(backupDir).filter((name) => name.endsWith('.db'))

  const result = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(result.ok, true)
  assert.equal(result.backedUp, false)
  assert.equal(result.skipped, true)
  assert.equal(result.reason, 'no-first-memory')
  assert.equal(result.backupPath, null)
  assert.deepEqual(listBackups(backupDir).filter((name) => name.endsWith('.db')), dbBefore)

  const check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'first-memory-missing'))
  assert.ok(check.violations.some((item) => item.code === 'active-backup-missing'))
  assert.ok(existsSync(bootstrap.seedBackup))

  appendMemory(store, 'ep:first')
  const afterMemory = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(afterMemory.backedUp, true)
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)
})

test('lifecycle not active: the active backup is refused, including seed and paused states', (t) => {
  // seed state with a (premature) episode row: still must not take the active backup
  const seedDir = makeDir(t)
  const seedBackupDir = join(seedDir, 'backups')
  const seedStore = openStore(t, seedDir)
  seedStore.addSubject('s1', 'test')
  seedStore.createGenesis({ subjectId: 's1', seedHash: 'seed' })
  seedStore.createIdentityContract({ subjectId: 's1' })
  seedStore.initLifecycle('s1')
  appendMemory(seedStore, 'ep:in-seed')
  const seedResult = ensureActiveBackup(seedStore, 's1', { backupDir: seedBackupDir })
  assert.equal(seedResult.backedUp, false)
  assert.equal(seedResult.skipped, true)
  assert.equal(seedResult.reason, 'lifecycle-seed')
  assert.equal(listBackups(seedBackupDir).filter((name) => name.startsWith('active-first-memory-')).length, 0)

  // after a normal first day, pausing refuses another backup
  const { store, backupDir } = firstDay(t)
  const created = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(created.backedUp, true)
  const files = listBackups(backupDir)
  store.transitionLifecycle('s1', 'paused', { by: 'owner' })
  const paused = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(paused.backedUp, false)
  assert.equal(paused.reason, 'lifecycle-not-active')
  assert.deepEqual(listBackups(backupDir), files)
})

test('first memory before activation is not backed up and is reported by verification', (t) => {
  const dir = makeDir(t)
  const backupDir = join(dir, 'backups')
  const store = openStore(t, dir)
  store.addSubject('s1', 'test')
  store.createGenesis({ subjectId: 's1', seedHash: 'seed' })
  store.createIdentityContract({ subjectId: 's1' })
  store.initLifecycle('s1')
  store.bootstrapLifecycle('s1', { seedBackupDir: backupDir })
  const activation = store.db.prepare(
    "SELECT at FROM lifecycle_transitions WHERE subject_id = 's1' AND from_state = 'seed' AND to_state = 'active'",
  ).get()
  appendMemory(store, 'ep:early', activation.at - 5000)

  const result = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(result.backedUp, false)
  assert.equal(result.skipped, true)
  assert.equal(result.reason, 'first-memory-before-activation')
  assert.equal(listBackups(backupDir).filter((name) => name.startsWith('active-first-memory-')).length, 0)

  const check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'first-memory-before-activation'))
  assert.ok(check.violations.some((item) => item.code === 'active-backup-missing'))
})

test('active backup refuses to run without a valid seed backup unless explicitly allowed', (t) => {
  const dir = makeDir(t)
  const backupDir = join(dir, 'backups')
  const store = openStore(t, dir)
  store.addSubject('s1', 'test')
  store.createGenesis({ subjectId: 's1', seedHash: 'seed' })
  store.createIdentityContract({ subjectId: 's1' })
  store.ensureLifecycle('s1') // seed→active without bootstrapLifecycle: no seed backup
  appendMemory(store, 'ep:first')

  assert.throws(
    () => ensureActiveBackup(store, 's1', { backupDir }),
    (error) => error.code === 'SEED_BACKUP_MISSING' && /seed backup missing/.test(error.message),
  )
  assert.equal(listBackups(backupDir).filter((name) => name.startsWith('active-first-memory-')).length, 0)

  const result = ensureActiveBackup(store, 's1', { backupDir, requireSeedBackup: false })
  assert.equal(result.backedUp, true)
  const check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'seed-backup-missing'))
})

test('backup failure is reported as failure, leaves no success marker, and retry succeeds', (t) => {
  const { store, backupDir } = firstDay(t)
  const before = listBackups(backupDir)

  const failingBackup = new Proxy(store, {
    get(target, prop) {
      if (prop === 'backupTo') return () => { throw new Error('disk full') }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  assert.throws(
    () => ensureActiveBackup(failingBackup, 's1', { backupDir }),
    (error) => error.code === 'ACTIVE_BACKUP_FAILED' && /disk full/.test(error.message),
  )
  assert.deepEqual(listBackups(backupDir), before)
  assert.equal(store.listAudit('s1').filter((row) => row.event === 'active_backup_created').length, 0)
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, false)

  // The db copy exists but the manifest write fails: still failure, not a half-success.
  const failingManifest = new Proxy(store, {
    get(target, prop) {
      if (prop === 'writeBackupManifest') return () => { throw new Error('manifest io error') }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  assert.throws(
    () => ensureActiveBackup(failingManifest, 's1', { backupDir }),
    (error) => error.code === 'ACTIVE_BACKUP_FAILED' && /manifest io error/.test(error.message),
  )
  assert.equal(listBackups(backupDir).filter((name) => name.startsWith('active-first-memory-') && name.endsWith('.db')).length, 1)
  assert.equal(listBackups(backupDir).filter((name) => name.startsWith('active-first-memory-') && name.endsWith('.manifest.json')).length, 0)
  assert.equal(store.listAudit('s1').filter((row) => row.event === 'active_backup_created').length, 0)
  const incomplete = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(incomplete.ok, false)
  assert.ok(incomplete.violations.some((item) => item.code === 'active-backup-missing'))

  const retry = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(retry.backedUp, true)
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)
  assert.equal(listBackups(backupDir).filter((name) => name.startsWith('active-first-memory-') && name.endsWith('.db')).length, 2)
})

test('verification failure throws instead of reporting success', (t) => {
  const { store, backupDir } = firstDay(t)
  const rejectActive = (path) => {
    if (String(path).includes('active-first-memory-')) throw new Error('checksum mismatch')
  }
  assert.throws(
    () => ensureActiveBackup(store, 's1', { backupDir, verifyBackupFile: rejectActive }),
    (error) => error.code === 'ACTIVE_BACKUP_VERIFY_FAILED' && /checksum mismatch/.test(error.message),
  )
  assert.equal(store.listAudit('s1').filter((row) => row.event === 'active_backup_created').length, 0)
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)
})

test('tampered backup bytes and an unreadable manifest fail verification', (t) => {
  const { store, backupDir } = firstDay(t)
  const created = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)

  const original = readFileSync(created.backupPath)
  writeFileSync(created.backupPath, Buffer.concat([original, Buffer.from('x')]))
  let check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'active-backup-missing'))
  assert.ok(check.rejectedBackups.length >= 1)
  writeFileSync(created.backupPath, original)
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)

  const manifestPath = `${created.backupPath}.manifest.json`
  const manifestRaw = readFileSync(manifestPath, 'utf8')
  writeFileSync(manifestPath, '{not json')
  check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'active-backup-missing'))
  assert.ok(check.violations.some((item) => item.code === 'manifest-unreadable'))
  writeFileSync(manifestPath, manifestRaw)
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)
})

test('out-of-order backup timestamps are detected', (t) => {
  const { store, backupDir, bootstrap, episode } = firstDay(t)
  const created = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(verifyBootstrapSequence(store, 's1', { backupDir }).ok, true)
  const activation = store.db.prepare(
    "SELECT at FROM lifecycle_transitions WHERE subject_id = 's1' AND from_state = 'seed' AND to_state = 'active'",
  ).get()

  const activeManifestPath = `${created.backupPath}.manifest.json`
  const activeManifest = JSON.parse(readFileSync(activeManifestPath, 'utf8'))
  activeManifest.created_at = episode.created_at - 1000
  writeFileSync(activeManifestPath, JSON.stringify(activeManifest))
  let check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'active-backup-before-first-memory'))

  const seedManifestPath = `${bootstrap.seedBackup}.manifest.json`
  const seedManifest = JSON.parse(readFileSync(seedManifestPath, 'utf8'))
  seedManifest.created_at = activation.at + 1000
  writeFileSync(seedManifestPath, JSON.stringify(seedManifest))
  check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'seed-backup-after-activation'))
})

test('missing genesis is reported by verification', (t) => {
  const dir = makeDir(t)
  const backupDir = join(dir, 'backups')
  const store = openStore(t, dir)
  store.addSubject('s1', 'test')
  store.initLifecycle('s1')
  store.bootstrapLifecycle('s1', { seedBackupDir: backupDir })
  appendMemory(store, 'ep:first')

  const result = ensureActiveBackup(store, 's1', { backupDir })
  assert.equal(result.backedUp, true)
  const check = verifyBootstrapSequence(store, 's1', { backupDir })
  assert.equal(check.ok, false)
  assert.ok(check.violations.some((item) => item.code === 'genesis-missing'))
})

test('module is injectable: fake store and injected clock/verifiers pass without SQLite', (t) => {
  const dir = makeDir(t)
  let clock = 1000
  let lifecycle = { subject_id: 's1', state: 'seed', epoch: 1 }
  const episodes = []
  const transitions = []
  const audits = []
  const store = {
    getGenesis: () => ({ subject_id: 's1', born_at: 900 }),
    getLifecycle: () => ({ ...lifecycle }),
    listLifecycleTransitions: () => transitions.map((row) => ({ ...row })),
    listEpisodes: () => episodes.map((row) => ({ ...row })),
    backupTo(path) { writeFileSync(path, `fake:${lifecycle.state}:${episodes.length}:${clock}`) },
    writeBackupManifest(path, { subjectId, reason }) {
      const checksum = createHash('sha256').update(readFileSync(path)).digest('hex')
      const manifest = {
        format_version: 1,
        subject_id: subjectId,
        reason,
        created_at: clock,
        checksum: { algorithm: 'sha256', value: checksum },
        lifecycle: { state: lifecycle.state, epoch: lifecycle.epoch },
        excluded: ['keys'],
      }
      writeFileSync(`${path}.manifest.json`, JSON.stringify(manifest))
      return manifest
    },
    recordAudit(subjectId, event, payload) {
      audits.push({ subjectId, event, payload })
      return `audit:${audits.length}`
    },
  }

  const seedPath = join(dir, 'seed-1000.db')
  store.backupTo(seedPath)
  store.writeBackupManifest(seedPath, { subjectId: 's1', reason: 'seed' })
  clock = 1500
  lifecycle = { ...lifecycle, state: 'active' }
  transitions.push({ from_state: 'seed', to_state: 'active', at: 1500, epoch: 1 })
  clock = 2000
  episodes.push({ id: 'ep:fake', created_at: 2000, kind: 'message', deleted: 0 })
  clock = 3000

  const result = ensureActiveBackup(store, 's1', {
    backupDir: dir,
    now: () => 3000,
    idFactory: () => 'fake-id-1',
    verifyBackupFile: () => {},
    verifyManifestFile: verifyBackupManifest,
  })
  assert.equal(result.backedUp, true)
  assert.equal(result.manifest.reason, ACTIVE_BACKUP_REASON)
  assert.equal(result.manifest.lifecycle.state, 'active')
  assert.equal(result.seedBackup.backupPath, seedPath)
  assert.equal(audits.length, 1)
  assert.equal(audits[0].event, 'active_backup_created')

  const check = verifyBootstrapSequence(store, 's1', {
    backupDir: dir,
    now: () => 4000,
    verifyBackupFile: () => {},
    verifyManifestFile: verifyBackupManifest,
  })
  assert.equal(check.ok, true, JSON.stringify(check.violations))
  assert.equal(check.violations.length, 0)
  assert.equal(check.activation.at, 1500)
  assert.equal(check.firstMemory.id, 'ep:fake')
})
