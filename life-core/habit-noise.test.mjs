/**
 * PR-1 §2.3 — one-off noise cleanup CLI: read-only dry-run, fail-closed apply
 * (lease, required existing ledger/HWM, tombstone first, single transaction,
 * count-only audit, no cue/action echo, no resurrection on re-import).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import { WriterLease } from './writer-lease.mjs'
import { DatabaseSync } from 'node:sqlite'
import { findHabitNoise } from './habit-noise.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, LIFE_CLI_LEASE_WAIT_MS: '50', LIFE_CLI_LEASE_TTL_MS: '5000', ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      let json = null
      try { json = JSON.parse(stdout) } catch {}
      resolve({ status, stdout, stderr, json })
    })
  })
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-noise-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const noiseA = store.addHabitPattern({ subjectId: 'default', cue: 'and', action: 'dsh', strength: 0.95, useCount: 5 })
  const noiseB = store.addHabitPattern({ subjectId: 'default', cue: 'and', action: 'core', strength: 0.95, useCount: 5 })
  const keep = store.addHabitPattern({ subjectId: 'default', cue: '咖啡', action: '散步', strength: 0.5, useCount: 1 })
  store.close()
  return { dir, dbPath, noiseA: noiseA.id, noiseB: noiseB.id, keep: keep.id, ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm') }
}

function sha256(path) { return createHash('sha256').update(readFileSync(path)).digest('hex') }
function rowIds(dbPath) {
  const store = new LifeStore(dbPath, { backup: false })
  try { return store.db.prepare('SELECT id FROM habit_patterns ORDER BY id').all().map((r) => r.id) }
  finally { store.close() }
}

test('findHabitNoise is pure and never echoes cue/action', () => {
  const targets = findHabitNoise([
    { id: 'a', cue: 'and', action: 'dsh' },
    { id: 'b', cue: '咖啡', action: '散步' },
    { id: 'c', cue: 'x', action: 'y' },
    { id: 'd', cue: '123', action: '散步' },
  ])
  assert.deepEqual(targets.map((t) => t.id), ['a', 'c', 'd'])
  assert.equal(targets[0].reason, 'stopword')
  assert.equal(JSON.stringify(targets).includes('and'), false)
  assert.equal(JSON.stringify(targets).includes('咖啡'), false)
})

test('--dry-run is strictly read-only and prints ids/reasons only', async () => {
  const fx = fixture()
  try {
    const before = sha256(fx.dbPath)
    const res = await runCli(['habits-noise', fx.dbPath, '--dry-run', '--ledger', fx.ledgerPath, '--hwm', fx.hwmPath])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.json.mode, 'dry-run')
    assert.equal(res.json.matched, 2)
    assert.equal(res.json.deleted, 0)
    assert.deepEqual(res.json.targets.map((t) => t.id).sort(), [fx.noiseA, fx.noiseB].sort())
    assert.deepEqual(res.json.byReason, { stopword: 2 })
    assert.equal(sha256(fx.dbPath), before, 'dry-run must not change the database file')
    assert.equal(existsSync(fx.ledgerPath), false, 'dry-run must not create a ledger')
    assert.equal(existsSync(fx.hwmPath), false, 'dry-run must not create an HWM file')
    for (const word of ['and', 'dsh', 'core', '咖啡']) assert.equal(res.stdout.includes(word), false)
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})

test('--apply is fail-closed: missing ledger/hwm or mode -> nonzero, nothing written', async () => {
  const fx = fixture()
  try {
    const before = rowIds(fx.dbPath)
    const missing = await runCli(['habits-noise', fx.dbPath, '--apply'])
    assert.notEqual(missing.status, 0)
    assert.deepEqual(rowIds(fx.dbPath), before)
    const neither = await runCli(['habits-noise', fx.dbPath])
    assert.notEqual(neither.status, 0)
    const both = await runCli(['habits-noise', fx.dbPath, '--dry-run', '--apply'])
    assert.notEqual(both.status, 0)
    const absent = await runCli(['habits-noise', fx.dbPath, '--apply', '--ledger', fx.ledgerPath, '--hwm', fx.hwmPath])
    assert.notEqual(absent.status, 0)
    assert.equal(existsSync(fx.ledgerPath), false)
    assert.deepEqual(rowIds(fx.dbPath), before)
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})

test('--apply: tombstone first, single transaction delete, count-only audit, HWM advances', async () => {
  const fx = fixture()
  try {
    const l0 = new Ledger(fx.ledgerPath, fx.hwmPath); l0.close()
    const res = await runCli(['habits-noise', fx.dbPath, '--apply', '--ledger', fx.ledgerPath, '--hwm', fx.hwmPath, '--now', '1700000000000'])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.json.mode, 'apply')
    assert.equal(res.json.deleted, 2)
    assert.equal(res.json.tombstoneSeq, 1)
    assert.equal(res.json.ledger.hwm, 1)
    assert.equal(res.json.auditLogged, true)
    assert.deepEqual(rowIds(fx.dbPath), [fx.keep])
    const entries = readLedgerEntries({ ledgerPath: fx.ledgerPath, hwmPath: fx.hwmPath })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].kind, 'tombstone')
    assert.equal(entries[0].target_kind, 'habit')
    assert.equal(entries[0].scope, 'habit_noise_cleanup')
    assert.deepEqual(entries[0].targets.slice().sort(), [fx.noiseA, fx.noiseB].sort())
    const store = new LifeStore(fx.dbPath, { backup: false })
    try {
      const audits = store.listAudit('default', 50).filter((row) => row.event === 'habit_noise_cleared')
      assert.equal(audits.length, 1)
      assert.deepEqual(JSON.parse(audits[0].payload_json), { count: 2, dryRun: false })
      // Re-importing the old rows with the ledger tombstones does not revive them.
      const oldRows = [
        { id: fx.noiseA, subject_id: 'default', cue: 'and', action: 'dsh', created_at: 1 },
        { id: fx.noiseB, subject_id: 'default', cue: 'and', action: 'core', created_at: 1 },
      ]
      const imported = store.importSubject({ subjectId: 'default', habitPatterns: oldRows }, { tombstones: entries })
      assert.equal(imported.skippedV5.habitPatterns, 2)
      assert.deepEqual(store.db.prepare('SELECT id FROM habit_patterns').all().map((r) => r.id), [fx.keep])
    } finally { store.close() }
    for (const word of ['and', 'dsh', 'core', '咖啡']) assert.equal(res.stdout.includes(word), false)
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})

test('--apply rejects HWM mismatch, a corrupt/read-only ledger, and a busy writer lease without deleting', async () => {
  const fx = fixture()
  try {
    const before = rowIds(fx.dbPath)
    const l0 = new Ledger(fx.ledgerPath, fx.hwmPath); l0.close()
    writeFileSync(fx.hwmPath, '5')
    const mismatch = await runCli(['habits-noise', fx.dbPath, '--apply', '--ledger', fx.ledgerPath, '--hwm', fx.hwmPath])
    assert.notEqual(mismatch.status, 0)
    assert.deepEqual(rowIds(fx.dbPath), before)
    writeFileSync(fx.hwmPath, '0')

    const lease = new WriterLease(fx.dbPath, { holder: 'habit-noise-test', ttlMs: 5000, busyTimeoutMs: 50 })
    await lease.acquire({ waitMs: 0, ttlMs: 5000, autoRenew: true, renewIntervalMs: 1000 })
    try {
      const busy = await runCli(['habits-noise', fx.dbPath, '--apply', '--ledger', fx.ledgerPath, '--hwm', fx.hwmPath], { LIFE_CLI_LEASE_WAIT_MS: '0' })
      assert.notEqual(busy.status, 0)
      assert.match(busy.stderr, /WRITER_LEASE_BUSY/)
      assert.deepEqual(rowIds(fx.dbPath), before)
    } finally {
      try { lease.release() } catch {}
    }

    // Tombstone-first ordering: a ledger whose INSERT fails must abort the
    // whole apply before any habit row is deleted.
    const blocked = new DatabaseSync(fx.ledgerPath)
    blocked.exec("CREATE TRIGGER no_insert BEFORE INSERT ON ledger BEGIN SELECT RAISE(ABORT, 'blocked'); END")
    blocked.close()
    const appendFail = await runCli(['habits-noise', fx.dbPath, '--apply', '--ledger', fx.ledgerPath, '--hwm', fx.hwmPath])
    assert.notEqual(appendFail.status, 0)
    assert.match(appendFail.stderr, /HABIT_TOMBSTONE_FAILED/)
    assert.deepEqual(rowIds(fx.dbPath), before, 'tombstone append failure must leave the habit rows untouched')
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})

test('--apply validates ledger/HWM inside the writer lease (TOCTOU: busy lease wins over missing ledger)', async () => {
  const fx = fixture()
  try {
    const before = rowIds(fx.dbPath)
    const lease = new WriterLease(fx.dbPath, { holder: 'habit-noise-toctou', ttlMs: 5000, busyTimeoutMs: 50 })
    await lease.acquire({ waitMs: 0, ttlMs: 5000, autoRenew: true, renewIntervalMs: 1000 })
    try {
      // Missing ledger/HWM + held lease: the lease check must fire first, which
      // proves the ledger/HWM validation now runs INSIDE the lease callback.
      const busy = await runCli([
        'habits-noise', fx.dbPath, '--apply',
        '--ledger', join(fx.dir, 'missing.ledger'), '--hwm', join(fx.dir, 'missing.hwm'),
      ], { LIFE_CLI_LEASE_WAIT_MS: '0' })
      assert.notEqual(busy.status, 0)
      assert.match(busy.stderr, /WRITER_LEASE_BUSY/)
      assert.doesNotMatch(busy.stderr, /HABIT_LEDGER_MISSING/)
      assert.deepEqual(rowIds(fx.dbPath), before)
    } finally {
      try { lease.release() } catch {}
    }
    // Once the lease is free the same invocation fails closed on the ledger.
    const missing = await runCli([
      'habits-noise', fx.dbPath, '--apply',
      '--ledger', join(fx.dir, 'missing.ledger'), '--hwm', join(fx.dir, 'missing.hwm'),
    ])
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /HABIT_LEDGER_MISSING/)
    assert.deepEqual(rowIds(fx.dbPath), before)
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})
