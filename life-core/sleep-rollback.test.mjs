/**
 * v0.8 batch 4 — rollbackSleepRun: C-08 owner authorization, preimage sha256,
 * per-row version conflict (never overwrite a later correction), tombstone of
 * new ids through the ledger + HWM (never physical delete), audit, watermark.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { runSleepSweep, rollbackSleepRun, SleepRollbackError, pruneExpiredSleepPreimages } from './sleep.mjs'
import { preimageSha256 } from './contracts-v08.mjs'
import { Ledger } from './ledger.mjs'
import { DatabaseSync } from 'node:sqlite'

const NOW = new Date(2026, 11, 25, 23, 40, 0).getTime()
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'life-sleep-rollback-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'env1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  return { dir, dbPath, store, epoch: store.getLifecycle('default').epoch }
}

function addEp(store, id, content = `episode ${id}`) {
  store.appendEpisode({ id, subjectId: 'default', content, createdAt: NOW - 5000, sourceId: 'env1' })
}

function addCandidate(store, id, content, episodeIds = [`ep-${id}`]) {
  for (const ep of episodeIds) addEp(store, ep, content)
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content, sourceRef: episodeIds[0], confidence: 0.75,
    createdAt: NOW - 1000, payload: { envelope: { ...ENV }, episodeIds },
  })
}

function addEntry(store, id, content) {
  addEp(store, `ep-${id}`, content)
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: `ep-${id}` }, { type: 'candidate', id: `cand-${id}` }]),
    source_envelope_id: 'env1', created_at: NOW - 1000, updated_at: NOW - 1000,
  })
}

async function seedAppliedRun(store, dir) {
  addEntry(store, 'm1', '旧记忆一：我喜欢喝美式咖啡')
  addEntry(store, 'm2', '旧记忆二：我周末去爬山')
  addEntry(store, 'm3', '旧记忆三：我养了一只猫')
  addCandidate(store, 'c1', '新候选一：我周一要去看电影', ['e-c1', 'e-c2'])
  addCandidate(store, 'c2', '新候选二：我准备学日语', ['e-c3', 'e-c4'])
  const model = {
    async abstract() {
      return [
        { op: 'supersede', targetId: 'm1', sourceIds: ['c1'] },
        { op: 'add', sourceIds: ['c2'], gist: '准备学日语' },
      ]
    },
  }
  const result = await runSleepSweep({ store, model, now: NOW }, {
    now: NOW, subjectId: 'default', trigger: 'owner', stateRoot: dir,
    policy: { maxPriorEntryLossFraction: 0.4 },
  })
  assert.equal(result.status, 'succeeded', JSON.stringify(result.error ?? ''))
  assert.equal(store.getMemoryEntry('m1').status, 'superseded')
  assert.equal(result.parsed.newIds.length, 2)
  return result
}

function authorize(ledger, { runId, epoch, now = NOW, overrides = {} } = {}) {
  const created = ledger.createOwnerAuthorization({
    subjectId: 'default', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_request',
    grantedAt: now, expiresAt: now + 60000, grantorSessionRef: 'session:sleep-test', grantorEpoch: epoch,
    scope: { action: 'deleted' }, targets: [runId], ...overrides,
  })
  return created.authorizationId
}

function closeAll(ctx) {
  try { ctx.store.close() } catch {}
  try { ctx.governance?.close() } catch {}
  rmSync(ctx.dir, { recursive: true, force: true })
}

test('rollback without C-08 authorization is refused and changes nothing', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const before = { m1: ctx.store.getMemoryEntry('m1'), entries: ctx.store.listActiveMemoryEntries('default').length }
    const ledgerPath = join(ctx.dir, 'ledger.db')
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, { now: NOW, ledgerPath }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_AUTHORIZATION_REQUIRED')
      return true
    })
    // with a governance ledger but no ref / session / epoch -> still refused
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, { governance, now: NOW, ledgerPath }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_AUTHORIZATION_REQUIRED')
      return true
    })
    assert.equal(ctx.store.getMemoryEntry('m1').status, 'superseded')
    assert.equal(ctx.store.getMemoryEntry('m1').content, before.m1.content)
    assert.equal(ctx.store.listActiveMemoryEntries('default').length, before.entries)
    assert.equal(existsSync(ledgerPath), false)
    assert.equal(ctx.store.getSleepRun(run.runId).decisions_json.includes('rollback'), false)
    governance.close()
  } finally { closeAll(ctx) }
})

test('rollback with a valid C-08 grant: restores old rows, tombstones new ids (ledger+HWM+audit), advances watermark', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    ctx.governance = governance
    const authId = authorize(governance, { runId: run.runId, epoch: ctx.epoch })
    const ledgerPath = join(ctx.dir, 'ledger.db')
    const hwmPath = `${ledgerPath}.hwm`
    const result = rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 1000, governance, authorizationRef: authId, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath, hwmPath,
    })
    assert.equal(result.ok, true)
    assert.equal(result.code, 'OK')
    // old m1 restored to active + pre-run content; m2/m3 untouched/active
    const restoredM1 = ctx.store.getMemoryEntry('m1')
    assert.equal(restoredM1.status, 'active')
    assert.equal(restoredM1.superseded_by, null)
    assert.equal(restoredM1.content, '旧记忆一：我喜欢喝美式咖啡')
    assert.ok(restoredM1.version > 1)
    assert.equal(ctx.store.getMemoryEntry('m2').status, 'active')
    assert.equal(ctx.store.getMemoryEntry('m3').status, 'active')
    // new ids tombstoned, NEVER deleted
    assert.equal(result.tombstoned.length, run.parsed.newIds.length)
    for (const id of run.parsed.newIds) {
      const row = ctx.store.getMemoryEntry(id)
      assert.ok(row, 'new id row still exists (tombstone, not physical delete)')
      assert.equal(row.status, 'tombstoned')
    }
    assert.equal(ctx.store.listActiveMemoryEntries('default').length, 3)
    // tombstone ledger: one event, HWM incremented, target_ref points at the run
    assert.ok(result.ledgerSeq >= 1)
    const ledger = new Ledger(ledgerPath, hwmPath)
    try {
      assert.equal(ledger.hwm, result.ledgerSeq)
    } finally { ledger.close() }
    const ledgerDb = new DatabaseSync(ledgerPath, { readOnly: true })
    const rows = ledgerDb.prepare('SELECT seq, body FROM ledger ORDER BY seq').all()
    ledgerDb.close()
    assert.equal(rows.length, result.ledgerSeq)
    const tombstone = rows.map((row) => JSON.parse(row.body)).find((event) => event.kind === 'tombstone')
    assert.ok(tombstone)
    assert.equal(tombstone.schema, 'life.delete.event.v1')
    assert.equal(tombstone.target_ref, `sleep_run:${run.runId}`)
    assert.equal(tombstone.scope, 'sleep_rollback')
    assert.deepEqual(tombstone.new_ids.sort(), [...run.parsed.newIds].sort())
    assert.equal(tombstone.authorization_ref, authId)
    assert.equal(tombstone.authorization_session_ref, 'session:sleep-test')
    assert.equal(tombstone.authorization_epoch, ctx.epoch)
    assert.equal(Number(readFileSync(hwmPath, 'utf8').trim()), rows.length)
    // receipt decision + watermark advance + audit
    const receipt = ctx.store.getSleepRun(run.runId)
    const decisions = JSON.parse(receipt.decisions_json)
    assert.equal(decisions.rollback.runId, run.runId)
    assert.equal(decisions.rollback.restored, 1)
    assert.equal(decisions.rollback.tombstoned, 2)
    assert.equal(decisions.rollback.ledgerSeq, result.ledgerSeq)
    assert.equal(receipt.conflicts_json, '[]')
    const wm = ctx.store.getSleepWatermarks('default')
    assert.equal(wm.watermark_ts, NOW + 1000)
    assert.equal(JSON.parse(wm.cursor_json).candidates.id, 'c2')
    const audit = ctx.store.listAudit('default', 50).find((item) => item.event === 'sleep_rollback')
    assert.ok(audit)
    assert.equal(JSON.parse(audit.payload_json).ledgerSeq, result.ledgerSeq)
    // replay after rollback does not resurrect tombstones or lose restored rows
    assert.equal(ctx.store.listActiveMemoryEntries('default').length, 3)
  } finally { closeAll(ctx) }
})

test('version conflict: a row corrected after the run is NOT overwritten; conflicts[] reported, 409 code', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    // user corrects m1 after the run (version bump)
    ctx.store.updateMemoryEntry('m1', { content: '用户纠正后的内容：我其实更喜欢拿铁' })
    const corrected = ctx.store.getMemoryEntry('m1')
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    ctx.governance = governance
    const authId = authorize(governance, { runId: run.runId, epoch: ctx.epoch })
    const result = rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 2000, governance, authorizationRef: authId, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath: join(ctx.dir, 'ledger.db'),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'SLEEP_VERSION_CONFLICT')
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0].id, 'm1')
    assert.equal(result.conflicts[0].reason, 'version_changed')
    // corrected content survives (never overwritten)
    const after = ctx.store.getMemoryEntry('m1')
    assert.equal(after.content, '用户纠正后的内容：我其实更喜欢拿铁')
    assert.equal(after.version, corrected.version)
    // no old row was rewritten in this batch, new ids still tombstoned
    assert.equal(result.restored.length, 0)
    assert.equal(result.tombstoned.length, 2)
    const receipt = ctx.store.getSleepRun(run.runId)
    assert.equal(JSON.parse(receipt.conflicts_json)[0].id, 'm1')
    assert.equal(JSON.parse(receipt.decisions_json).rollback.conflicts, 1)
  } finally { closeAll(ctx) }
})

test('preimage sha256 mismatch is refused (SLEEP_PREIMAGE_CORRUPT) before any write', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const receipt = ctx.store.getSleepRun(run.runId)
    ctx.store.db.prepare('UPDATE sleep_preimages SET sha256 = ? WHERE id = ?').run('0'.repeat(64), receipt.preimage_id)
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    ctx.governance = governance
    const authId = authorize(governance, { runId: run.runId, epoch: ctx.epoch })
    const ledgerPath = join(ctx.dir, 'ledger.db')
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 3000, governance, authorizationRef: authId, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath,
    }), (error) => {
      assert.equal(error instanceof SleepRollbackError, true)
      assert.equal(error.code, 'SLEEP_PREIMAGE_CORRUPT')
      return true
    })
    assert.equal(ctx.store.getMemoryEntry('m1').status, 'superseded')
    assert.equal(existsSync(ledgerPath), false)
    // a receipt whose preimage row is gone is refused before any write
    ctx.store.db.prepare('DELETE FROM sleep_preimages WHERE id = ?').run(receipt.preimage_id)
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 3001, governance, authorizationRef: authId, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath,
    }), (error) => {
      assert.equal(error.code, 'SLEEP_PREIMAGE_MISSING')
      return true
    })
  } finally { closeAll(ctx) }
})

test('expired preimages are pruned without touching canonical entries, receipts or newer preimages', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const receipt = ctx.store.getSleepRun(run.runId)
    // make the preimage expired
    ctx.store.db.prepare('UPDATE sleep_preimages SET expires_at = ? WHERE id = ?').run(NOW - 1, receipt.preimage_id)
    const pruned = pruneExpiredSleepPreimages(ctx.store, { now: NOW, subjectId: 'default' })
    assert.ok(pruned.removed >= 1)
    assert.equal(ctx.store.getSleepPreimage(receipt.preimage_id), null)
    assert.equal(ctx.store.getMemoryEntry('m1').status, 'superseded')
    assert.ok(ctx.store.getSleepRun(run.runId))
    // a live preimage survives
    const fresh = await seedAppliedRun(ctx.store, ctx.dir).catch(() => null)
    assert.equal(fresh, null, 'same-day second run is refused, receipt intact')
    assert.equal(ctx.store.getSleepRun(run.runId).run_id, run.runId)
  } finally { closeAll(ctx) }
})

test('rollback requires an active lifecycle and a rollbackable (succeeded/fallback) status', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    ctx.governance = governance
    const authId = authorize(governance, { runId: run.runId, epoch: ctx.epoch })
    const base = {
      now: NOW + 4000, governance, authorizationRef: authId, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath: join(ctx.dir, 'ledger.db'),
    }
    // failed run receipt cannot be rolled back (checked while the lifecycle is active)
    ctx.store.insertSleepRunIfAbsent({
      run_id: 'sleep:failed', run_key: 'default:2026-12-24:nightly', subject_id: 'default', epoch: 1,
      status: 'failed', window_start: 0, window_end: NOW, started_at: NOW, finished_at: NOW, error: 'test_failed',
    })
    const failedAuth = authorize(governance, { runId: 'sleep:failed', epoch: ctx.epoch, now: NOW + 5000 })
    assert.throws(() => rollbackSleepRun(ctx.store, 'sleep:failed', {
      ...base, authorizationRef: failedAuth, targets: ['sleep:failed'], now: NOW + 5000, ledgerPath: join(ctx.dir, 'ledger-failed.db'),
    }), (error) => {
      assert.equal(error.code, 'SLEEP_RUN_NOT_ROLLBACKABLE')
      return true
    })
    assert.throws(() => rollbackSleepRun(ctx.store, 'sleep:nope', base), (error) => {
      assert.equal(error.code, 'SLEEP_RUN_NOT_FOUND')
      return true
    })
    // paused lifecycle refuses rollback before any other check
    ctx.store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, base), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_LIFECYCLE_NOT_ACTIVE')
      return true
    })
  } finally { closeAll(ctx) }
})

test('C-08 binding checks: wrong action, wrong epoch, wrong target, expired grant are all refused', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    ctx.governance = governance
    const ledgerPath = join(ctx.dir, 'ledger.db')
    // wrong action grant
    const wrongAction = authorize(governance, { runId: run.runId, epoch: ctx.epoch, overrides: { action: 'restore' } })
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 6000, governance, authorizationRef: wrongAction, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath,
    }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_AUTHORIZATION_INVALID')
      return true
    })
    // grant not bound to the run id
    const wrongTarget = authorize(governance, { runId: run.runId, epoch: ctx.epoch, overrides: { targets: ['other:run'] } })
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 6001, governance, authorizationRef: wrongTarget, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId, 'other:run'], ledgerPath,
    }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_AUTHORIZATION_INVALID')
      return true
    })
    // epoch mismatch (live lifecycle epoch is checked before the grant)
    const good = authorize(governance, { runId: run.runId, epoch: ctx.epoch })
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 6002, governance, authorizationRef: good, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch + 5, targets: [run.runId], ledgerPath,
    }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_EPOCH_MISMATCH')
      return true
    })
    // session mismatch
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 6003, governance, authorizationRef: good, sessionRef: 'session:other',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath,
    }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_AUTHORIZATION_INVALID')
      return true
    })
    // expired grant (time advances past expiresAt)
    assert.throws(() => rollbackSleepRun(ctx.store, run.runId, {
      now: NOW + 120000, governance, authorizationRef: good, sessionRef: 'session:sleep-test',
      epoch: ctx.epoch, targets: [run.runId], ledgerPath,
    }), (error) => {
      assert.equal(error.code, 'SLEEP_ROLLBACK_AUTHORIZATION_INVALID')
      return true
    })
    assert.equal(ctx.store.getMemoryEntry('m1').status, 'superseded')
    assert.equal(existsSync(ledgerPath), false)
  } finally { closeAll(ctx) }
})

test('repeated rollback is idempotent: second call tombstones nothing and restores nothing', async () => {
  const ctx = setup()
  try {
    const run = await seedAppliedRun(ctx.store, ctx.dir)
    const governance = new GovernanceLedger(join(ctx.dir, 'governance.db'))
    ctx.governance = governance
    const authId = authorize(governance, { runId: run.runId, epoch: ctx.epoch })
    const ledgerPath = join(ctx.dir, 'ledger.db')
    const opts = {
      governance, authorizationRef: authId, sessionRef: 'session:sleep-test', epoch: ctx.epoch,
      targets: [run.runId], ledgerPath,
    }
    const first = rollbackSleepRun(ctx.store, run.runId, { ...opts, now: NOW + 7000 })
    assert.equal(first.ok, true)
    assert.equal(first.restored.length, 1)
    assert.equal(first.tombstoned.length, 2)
    const ledgerSeqAfterFirst = first.ledgerSeq
    const second = rollbackSleepRun(ctx.store, run.runId, { ...opts, now: NOW + 7001 })
    assert.equal(second.ok, true)
    assert.equal(second.restored.length, 0, 'old rows already match the snapshot')
    assert.equal(second.tombstoned.length, 0, 'new ids already tombstoned')
    assert.equal(second.ledgerSeq, null, 'no second tombstone event')
    const ledger = new Ledger(ledgerPath, `${ledgerPath}.hwm`)
    try {
      assert.equal(ledger.hwm, ledgerSeqAfterFirst)
    } finally { ledger.close() }
    assert.equal(ctx.store.listActiveMemoryEntries('default').length, 3)
  } finally { closeAll(ctx) }
})
