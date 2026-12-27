/**
 * v0.8 audit fix-closure — sleep items:
 *   G3  a model that is called but never answers must fail the sweep
 *       (status 'failed', audit sleep_failed, budget charged, retryable),
 *       not report a successful no-op; a valid empty ops response still
 *       succeeds.
 *   A3  a `running` row left by a crash (stale start or older lease epoch) is
 *       reclaimed as failed so the same day can run again.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { ModelBudget } from './budget.mjs'
import { runSleepSweep, runKeyFor, SLEEP_BUDGET_PHASE } from './sleep.mjs'

const NOW = new Date(2026, 11, 25, 23, 40, 0).getTime()
const DAY = 24 * 60 * 60 * 1000
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'life-fix-sleep-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'env1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  store.appendEpisode({ id: 'e1', subjectId: 'default', content: '我周末也喝咖啡', createdAt: NOW - 5000, sourceId: 'env1' })
  store.addCandidate({
    id: 'c1', subjectId: 'default', kind: 'fact', content: '我周末也喝咖啡', sourceRef: 'e1',
    confidence: 0.75, createdAt: NOW - 1000,
    payload: { envelope: { ...ENV }, episodeIds: ['e1'], episode_id: 'e1' },
  })
  return { dir, store }
}

function cleanup(dir, store) {
  try { store?.close() } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}

function failingModel(error = new Error('shim down')) {
  const calls = []
  return {
    calls,
    async abstract(input) { calls.push(input); throw error },
  }
}

function emptyModel() {
  const calls = []
  return { calls, async abstract(input) { calls.push(input); return [] } }
}

function run(store, dir, { model = null, budget = null, now = NOW, options = {}, lease = null } = {}) {
  return runSleepSweep({ store, model, budget, now }, {
    now, subjectId: 'default', trigger: 'owner', stateRoot: dir, ...(lease ? { lease } : {}), ...options,
  })
}

const noopLease = (epoch) => ({
  held: false, epoch,
  release() { this.held = false }, async acquire() { this.held = true }, assertHeld() {},
})

test('G3: model called but always failing → status failed, sleep_failed audit, budget charged, same-day retry then 409', async () => {
  const { dir, store } = setup()
  try {
    const budget = new ModelBudget({ root: dir, env: { ...process.env, LIFE_MODEL_BUDGET_MAX_CALLS: '100' } })
    const model = failingModel()
    const failed = await run(store, dir, { model, budget })
    assert.equal(failed.ok, false)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.persisted, true)
    assert.equal(failed.receipt.status, 'failed')
    assert.equal(failed.error, 'model_all_attempts_failed')
    const row = store.getSleepRun(failed.runId)
    assert.equal(row.status, 'failed')
    assert.equal(row.error, 'model_all_attempts_failed')
    const attempts = JSON.parse(row.model_attempts_json)
    assert.ok(attempts.length >= 1, 'model attempts are recorded')
    assert.ok(attempts.every((attempt) => attempt.ok === false && attempt.calls === 1 && attempt.reason === 'model_error'))
    assert.equal(model.calls.length, attempts.length)
    // Every attempt was charged to the sleep budget (no free retries).
    assert.equal(budget.usage(NOW).byPhase[SLEEP_BUDGET_PHASE], attempts.length)
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'sleep_failed'").get().n, 1)

    // Retryable: a second run on the same day is allowed and succeeds with a
    // valid (empty) ops response.
    const retried = await run(store, dir, { model: emptyModel(), budget })
    assert.equal(retried.ok, true)
    assert.equal(retried.status, 'succeeded')
    assert.equal(retried.receipt.input_json.includes('"retryCount":1'), true, 'same-day retry increments retryCount')
    // The day's unique run key is now used: a third run is refused.
    const blocked = await run(store, dir, { model: emptyModel(), budget })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'SLEEP_ALREADY_RUNNING')

    // Next day: a fresh run key runs again.
    const nextDay = await run(store, dir, { model: emptyModel(), budget, now: NOW + DAY })
    assert.equal(nextDay.ok, true)
    assert.equal(nextDay.status, 'succeeded')
    assert.notEqual(nextDay.runId, retried.runId)
  } finally { cleanup(dir, store) }
})

test('G3: a valid empty ops response is still a successful sweep', async () => {
  const { dir, store } = setup()
  try {
    const result = await run(store, dir, { model: emptyModel() })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'succeeded')
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'sleep_failed'").get().n, 0)
  } finally { cleanup(dir, store) }
})

test('A3: a stale running row (old start) is reclaimed as failed and the day can run again', async () => {
  const { dir, store } = setup()
  try {
    const runKey = runKeyFor('default', NOW)
    store.addSource({ id: 'env2', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
    store.insertSleepRunIfAbsent({
      run_id: 'sleep:crashed', run_key: runKey, subject_id: 'default', epoch: 1,
      status: 'running', started_at: NOW - 2 * 60 * 60 * 1000,
      input_json: '{}', lease_epoch: 1,
    })
    const result = await run(store, dir, { model: emptyModel() })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.runId, 'sleep:crashed', 'the crashed row is reclaimed and retried')
    assert.equal(store.getSleepRun('sleep:crashed').status, 'succeeded')
    assert.ok(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'sleep_failed' AND payload_json LIKE '%stale_running_reclaimed%'").get().n >= 1)
  } finally { cleanup(dir, store) }
})

test('A3: a running row written by an older lease epoch is reclaimed even when it started recently', async () => {
  const { dir, store } = setup()
  try {
    const runKey = runKeyFor('default', NOW)
    store.insertSleepRunIfAbsent({
      run_id: 'sleep:old-epoch', run_key: runKey, subject_id: 'default', epoch: 1,
      status: 'running', started_at: NOW - 1000,
      input_json: '{}', lease_epoch: 1,
    })
    const lease = noopLease(5)
    const result = await run(store, dir, { model: emptyModel(), lease })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.runId, 'sleep:old-epoch')
  } finally { cleanup(dir, store) }
})
