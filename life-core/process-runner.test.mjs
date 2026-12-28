/**
 * v0.9 batch 1 — FR-29 process runner (C-16) + NFR-15 boundedness + NFR-18
 * observability-facing switches. Every case uses a temp database; no model,
 * no egress surface change.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { WriterLease } from './writer-lease.mjs'
import { SURFACES, COVERAGE_MATRIX } from './egress-coverage.mjs'
import {
  PROCESS_LIMITS, PROCESS_NAMES, PROCESS_NOTICE_VERSION, PROCESS_RUN_VERSION, PROCESS_SWITCH_FILE,
  localDayOf, runKeyFor, readProcessSwitches, writeProcessSwitches, readProcessesNoticeSeen,
  markProcessesNoticeSeen, processGate, runProcess, createProcessTick, sanitizeProcessReceipt,
  claimQueueRows,
} from './process-runner.mjs'
import { registryEntry, registryParamsHash } from './process-registry.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const DAY = localDayOf(NOW)

function setup(t, { active = true, enable = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-runner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  if (active) store.ensureLifecycle('default')
  if (enable) {
    writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
    markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  }
  return { dir, store }
}

function fakeLease(overrides = {}) {
  return {
    held: true,
    epoch: 1,
    assertHeld() {},
    commit(key, fn) {
      const result = fn()
      return { ok: true, duplicate: false, result, commitKey: key }
    },
    ...overrides,
  }
}

async function realLease(store) {
  const lease = new WriterLease(store, { holder: 'process-test', ttlMs: 30_000 })
  await lease.acquire({ waitMs: 500, ttlMs: 30_000 })
  return lease
}

function handlerFor(name = 'sentiment', calls = { plan: [], apply: [] }, options = {}) {
  return {
    name,
    ops: ['upsert_affect', 'write_self_state'],
    plan(input) {
      calls.plan.push(input)
      if (options.failPlan) throw Object.assign(new Error('plan failed'), { code: 'TEST_PLAN_FAIL' })
      if (options.skip) return { ops: [], skip: options.skip }
      if (options.plan) return options.plan(input)
      const items = input.items ?? []
      return {
        ops: items.map((item) => ({ op: 'upsert_affect', evidence_refs: [`item:${item.item_key}`] })),
        cursorAfter: items.length ? { created_at: items[items.length - 1].created_at, id: items[items.length - 1].id } : input.cursor,
        receipt: { processed: items.length, kind: 'summary' },
        inputCount: items.length,
      }
    },
    apply({ store, subjectId, op }) {
      calls.apply.push(op)
      if (options.failApply) throw Object.assign(new Error('apply failed'), { code: 'TEST_APPLY_FAIL' })
      store.addAffectMarker({ subjectId, kind: 'warmth', intensity: 0.5, causeSummary: '测试标记', evidenceRefs: op.evidence_refs, createdAt: NOW })
    },
  }
}

function counts(store) {
  const n = (table) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
  return { runs: n('process_runs'), queue: n('process_queue'), state: n('process_state'), audit: n('audit_log') }
}

function seedQueue(store, processName = 'sentiment', count = 3) {
  for (let i = 0; i < count; i += 1) {
    store.enqueueProcessItem({
      process: processName, subjectId: 'default', itemKey: `ep:e${i}`, payload: { secret: 'raw body' },
      dueAt: NOW - 1000 + i, now: NOW - 2000 + i,
    })
  }
}

function params(dir, store, overrides = {}) {
  return {
    store, root: dir, env: {}, clock: () => NOW, subjectId: 'default', process: 'sentiment',
    trigger: 'timer', bucket: 'b1', handler: handlerFor(), lease: fakeLease(), ...overrides,
  }
}

test('constants and run_key: fixed five processes, frozen limits, deterministic key', () => {
  assert.deepEqual([...PROCESS_NAMES], ['sentiment', 'relationship', 'metacognition', 'narrative', 'habit'])
  assert.deepEqual({ ...PROCESS_LIMITS }, {
    maxInput: 40, maxOps: 20, maxQueue: 200, perDay: 6, sentimentPerDay: 24, leaseWaitMs: 200,
    queueMaxAttempts: 2, runMaxAttempts: 3, pauseAfterFailures: 3, bucketMs: 300000,
  })
  assert.equal(PROCESS_RUN_VERSION, 'process-runner-v1')
  assert.equal(localDayOf(NOW), DAY)
  assert.equal(runKeyFor({ process: 'sentiment', subjectId: 's1', localDay: '2026-12-25', trigger: 'timer', bucket: 42 }),
    'sentiment:s1:2026-12-25:timer:42')
  assert.throws(() => runKeyFor({ process: 'nope', subjectId: 's1', localDay: DAY, trigger: 'timer', bucket: 1 }),
    (error) => error.code === 'PROCESS_INVALID')
})

test('switches: owner file > env > 0, heartbeat = processes ∧ (file ?? env ?? true), corrupt flagged', (t) => {
  const { dir } = setup(t, { enable: false })
  const defaults = readProcessSwitches({ root: dir, env: {} })
  assert.equal(defaults.processes, false)
  assert.equal(defaults.heartbeat, false)
  assert.equal(defaults.usedWriteback, false)
  assert.equal(defaults.noticeSeenAt, null)
  assert.equal(defaults.corrupt, false)
  assert.equal(defaults.sources.processes, 'default')

  writeProcessSwitches(dir, { processes: true }, { now: NOW })
  const fromFile = readProcessSwitches({ root: dir, env: { LIFE_PROCESSES_ENABLED: '0' } })
  assert.equal(fromFile.processes, true, 'owner file wins over env')
  assert.equal(fromFile.heartbeat, true, 'heartbeat defaults on when processes is on')
  assert.equal(fromFile.sources.processes, 'file')

  writeProcessSwitches(dir, { heartbeat: false }, { now: NOW })
  assert.equal(readProcessSwitches({ root: dir, env: {} }).heartbeat, false)

  const fromEnv = readProcessSwitches({ root: null, env: { LIFE_PROCESSES_ENABLED: '1', LIFE_HEARTBEAT_ENABLED: '0', LIFE_USED_WRITEBACK_ENABLED: '1' } })
  assert.deepEqual([fromEnv.processes, fromEnv.heartbeat, fromEnv.usedWriteback], [true, false, true])
  const off = readProcessSwitches({ root: null, env: { LIFE_PROCESSES_ENABLED: '0', LIFE_HEARTBEAT_ENABLED: '1' } })
  assert.equal(off.heartbeat, false, 'heartbeat is always off when processes is off')

  writeFileSync(join(dir, PROCESS_SWITCH_FILE), '{not json', { mode: 0o600 })
  const corrupt = readProcessSwitches({ root: dir, env: {} })
  assert.equal(corrupt.corrupt, true)
  assert.equal(corrupt.processes, false)
  assert.equal(statSync(join(dir, PROCESS_SWITCH_FILE)).mode & 0o777, 0o600)
})

test('notice: audit is authoritative, unseen → skipped_notice with zero writes', (t) => {
  const { dir, store } = setup(t, { enable: false })
  writeProcessSwitches(dir, { processes: true }, { now: NOW })
  seedQueue(store, 'sentiment', 1)
  const before = counts(store)

  assert.deepEqual(readProcessesNoticeSeen(store, 'default', { root: dir }), { seen: false, seenAt: null, source: 'none' })
  const blocked = runProcess(params(dir, store, { env: { LIFE_PROCESSES_ENABLED: '1' } }))
  assert.equal(blocked.skipped, 'skipped_notice')
  assert.equal(blocked.recorded, false)
  assert.deepEqual(counts(store), before, 'skipped_notice must write and audit nothing')

  const marked = markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  assert.equal(marked.seen, true)
  assert.equal(marked.recorded, true)
  const audit = store.db.prepare("SELECT * FROM audit_log WHERE event = 'processes_notice_seen' ORDER BY created_at DESC LIMIT 1").get()
  assert.ok(audit)
  assert.equal(JSON.parse(audit.payload_json).notice_version, PROCESS_NOTICE_VERSION)
  const seen = readProcessesNoticeSeen(store, 'default', { root: dir })
  assert.equal(seen.seen, true)
  assert.equal(seen.source, 'audit')
  const again = markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW + 1 })
  assert.equal(again.recorded, false, 'a second mark is idempotent')

  // File cache alone is accepted when the audit row is gone, with source=file.
  store.db.prepare("DELETE FROM audit_log WHERE event = 'processes_notice_seen'").run()
  const cached = readProcessesNoticeSeen(store, 'default', { root: dir })
  assert.equal(cached.seen, true)
  assert.equal(cached.source, 'file')
})

test('gate: disabled / lifecycle / paused / daily rate limit / queue budget each skip with zero writes', (t) => {
  // disabled
  const off = setup(t, { enable: false })
  seedQueue(off.store, 'sentiment', 1)
  const c0 = counts(off.store)
  assert.equal(processGate({ ...params(off.dir, off.store), env: {} }).skipped, 'skipped_disabled')
  assert.equal(processGate({ ...params(off.dir, off.store), env: { LIFE_PROCESSES_ENABLED: '1' } }).skipped, 'skipped_notice')
  assert.deepEqual(counts(off.store), c0)

  // lifecycle not active (notice is seen, processes on)
  const noLife = setup(t, { active: false, enable: true })
  seedQueue(noLife.store, 'sentiment', 1)
  const c1 = counts(noLife.store)
  assert.equal(processGate(params(noLife.dir, noLife.store)).skipped, 'skipped_lifecycle')
  assert.deepEqual(counts(noLife.store), c1)

  // paused
  const paused = setup(t)
  paused.store.db.prepare("INSERT INTO process_state (process, subject_id, cursor_json, consecutive_failures, paused, paused_reason, updated_at) VALUES ('sentiment','default','{}',3,1,'consecutive_failures',?)").run(NOW)
  seedQueue(paused.store, 'sentiment', 1)
  const c2 = counts(paused.store)
  assert.equal(processGate(params(paused.dir, paused.store)).skipped, 'skipped_paused')
  const pausedRun = runProcess(params(paused.dir, paused.store, { handler: handlerFor() }))
  assert.equal(pausedRun.skipped, 'skipped_paused')
  assert.deepEqual(counts(paused.store), c2)

  // daily rate limit (limit overridden for the test)
  const limited = setup(t)
  const habitHandler = handlerFor('habit')
  const first = runProcess(params(limited.dir, limited.store, { process: 'habit', handler: habitHandler, limits: { perDay: 1 } }))
  assert.equal(first.status, 'succeeded')
  seedQueue(limited.store, 'habit', 1)
  const c3 = counts(limited.store)
  const second = runProcess(params(limited.dir, limited.store, { process: 'habit', handler: habitHandler, bucket: 'b2', limits: { perDay: 1 } }))
  assert.equal(second.skipped, 'skipped_rate_limit')
  assert.deepEqual(counts(limited.store), c3)

  // queue budget: >200 pending rows
  const full = setup(t)
  seedQueue(full.store, 'sentiment', 201)
  const c4 = counts(full.store)
  assert.equal(processGate(params(full.dir, full.store)).skipped, 'skipped_budget')
  assert.deepEqual(counts(full.store), c4)
})

test('success: 3 items → 1 run, 3 done, cursor advances, receipt is text-free, same run_key is a duplicate', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 3)
  const calls = { plan: [], apply: [] }
  const handler = handlerFor('sentiment', calls)
  const before = counts(store)
  const result = runProcess(params(dir, store, { handler }))
  assert.equal(result.status, 'succeeded')
  assert.equal(result.recorded, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.inputCount, 3)
  assert.equal(result.outputCount, 3)
  assert.equal(result.runKey, `sentiment:default:${DAY}:timer:b1`)
  assert.equal(result.receipt.runKey, result.runKey)
  assert.equal(calls.plan.length, 1)
  assert.equal(calls.plan[0].items.length, 3)
  assert.deepEqual(calls.plan[0].items[0].payload, { secret: 'raw body' })

  const queue = store.listProcessQueue('sentiment', 'default')
  assert.equal(queue.length, 3)
  assert.ok(queue.every((row) => row.status === 'done'))
  const state = store.getProcessState('sentiment', 'default')
  assert.equal(state.last_status, 'succeeded')
  assert.equal(JSON.parse(state.cursor_json).id, queue[2].id)
  const run = store.getProcessRun(result.runKey)
  assert.equal(run.id, result.runId)
  assert.equal(run.attempts, 1)
  assert.equal(run.status, 'succeeded')
  assert.equal(run.output_count, 3)
  assert.equal(run.lease_epoch, 1)
  assert.equal(run.input_json.includes('raw body'), false, 'input_json stores refs/keys only')
  assert.ok(JSON.parse(run.input_json).itemKeys.length === 3)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'process_run'").get().n, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM affect_markers').get().n, 3)

  const again = runProcess(params(dir, store, { handler }))
  assert.equal(again.duplicate, true)
  assert.equal(again.recorded, false)
  assert.equal(again.status, 'succeeded')
  assert.equal(calls.plan.length, 1, 'duplicate must not call plan()')
  assert.equal(counts(store).runs, before.runs + 1)
})

test('two run keys never claim the same queue row twice', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  const calls = { plan: [], apply: [] }
  const handler = handlerFor('sentiment', calls)
  const first = runProcess(params(dir, store, { handler, bucket: 'b1' }))
  const second = runProcess(params(dir, store, { handler, bucket: 'b2' }))
  assert.equal(first.inputCount, 1)
  assert.equal(second.inputCount, 0)
  assert.equal(second.status, 'succeeded')
  assert.equal(calls.plan[0].items.length, 1)
  assert.equal(calls.plan[1].items.length, 0)
  const queue = store.listProcessQueue('sentiment', 'default')
  assert.equal(queue.length, 1)
  assert.equal(queue[0].status, 'done')
  assert.equal(queue[0].attempts, 0)
})

test('ops without evidence_refs: whole batch rejected, attempts+1, no apply; 3 failures pause the process', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 2)
  const calls = { plan: [], apply: [] }
  const handler = handlerFor('sentiment', calls, { plan: () => ({ ops: [{ op: 'upsert_affect' }], inputCount: 2 }) })
  const r1 = runProcess(params(dir, store, { handler }))
  assert.equal(r1.status, 'failed')
  assert.equal(r1.error, 'PROCESS_INVALID_OPS')
  assert.equal(calls.apply.length, 0, 'no op may be applied when validation fails')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM affect_markers').get().n, 0)
  const run1 = store.getProcessRun(r1.runKey)
  assert.equal(run1.status, 'failed')
  assert.equal(run1.output_json, '{}', 'a failed run never writes output')
  assert.equal(run1.attempts, 1)
  let queue = store.listProcessQueue('sentiment', 'default')
  assert.ok(queue.every((row) => row.status === 'pending' && row.attempts === 1))

  const r2 = runProcess(params(dir, store, { handler }))
  assert.equal(r2.status, 'failed')
  assert.equal(store.getProcessRun(r1.runKey).attempts, 2)
  const r3 = runProcess(params(dir, store, { handler }))
  assert.equal(r3.status, 'failed')
  assert.equal(store.getProcessRun(r1.runKey).attempts, 3)
  queue = store.listProcessQueue('sentiment', 'default')
  assert.ok(queue.every((row) => row.attempts === 3 && row.status === 'failed'), 'queue attempts > 2 mark the item failed')
  const state = store.getProcessState('sentiment', 'default')
  assert.equal(state.consecutive_failures, 3)
  assert.equal(state.paused, 1)

  const before = counts(store)
  const r4 = runProcess(params(dir, store, { handler }))
  assert.equal(r4.skipped, 'skipped_paused')
  assert.deepEqual(counts(store), before)
})

test('failed run is retried on the same row (attempts+1, same run id); exhausted run_key is a duplicate', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  const failing = handlerFor('sentiment', { plan: [], apply: [] }, { failPlan: true })
  const first = runProcess(params(dir, store, { handler: failing }))
  assert.equal(first.status, 'failed')
  assert.equal(first.error, 'TEST_PLAN_FAIL')
  const runId = first.runId
  assert.equal(store.getProcessRun(first.runKey).attempts, 1)

  const calls = { plan: [], apply: [] }
  const good = handlerFor('sentiment', calls)
  const second = runProcess(params(dir, store, { handler: good }))
  assert.equal(second.status, 'succeeded')
  assert.equal(second.runId, runId)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM process_runs').get().n, 1)
  assert.equal(store.getProcessRun(second.runKey).attempts, 2)
  assert.equal(calls.plan.length, 1)

  const third = runProcess(params(dir, store, { handler: good }))
  assert.equal(third.duplicate, true)
  assert.equal(calls.plan.length, 1)
})

test('apply failure rolls back ops via SAVEPOINT; queue attempt recorded; partial rows never survive', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  let applied = 0
  const handler = {
    name: 'sentiment',
    ops: ['upsert_affect'],
    plan: () => ({ ops: [{ op: 'upsert_affect', evidence_refs: ['a'] }, { op: 'upsert_affect', evidence_refs: ['b'] }], inputCount: 1 }),
    apply({ store, subjectId, op }) {
      applied += 1
      if (op.evidence_refs[0] === 'b') throw Object.assign(new Error('apply boom'), { code: 'TEST_APPLY_FAIL' })
      store.addAffectMarker({ subjectId, kind: 'warmth', intensity: 0.5, causeSummary: 'x', evidenceRefs: op.evidence_refs, createdAt: NOW })
    },
  }
  const result = runProcess(params(dir, store, { handler }))
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'TEST_APPLY_FAIL')
  assert.equal(applied, 2)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM affect_markers').get().n, 0, 'the first op must be rolled back')
  const queue = store.listProcessQueue('sentiment', 'default')
  assert.equal(queue[0].status, 'pending')
  assert.equal(queue[0].attempts, 1)
  const run = store.getProcessRun(result.runKey)
  assert.equal(run.status, 'failed')
  assert.equal(run.output_json, '{}')
})

test('plan skip rolls the claim back (skipped_no_work, 0 rows written, queue untouched)', async (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 2)
  const before = counts(store)
  const lease = await realLease(store)
  try {
    const skip = runProcess(params(dir, store, { handler: handlerFor('sentiment', { plan: [], apply: [] }, { skip: 'no_work' }), lease }))
    assert.equal(skip.skipped, 'skipped_no_work')
    assert.equal(skip.recorded, false)
    const budget = runProcess(params(dir, store, { handler: handlerFor('sentiment', { plan: [], apply: [] }, { skip: 'budget' }), lease, bucket: 'b2' }))
    assert.equal(budget.skipped, 'skipped_budget')
  } finally { lease.close() }
  assert.deepEqual(counts(store), before)
  assert.ok(store.listProcessQueue('sentiment', 'default').every((row) => row.status === 'pending' && row.attempts === 0))
  assert.equal(store.getProcessState('sentiment', 'default'), null)
})

test('lease takeover and stale commit keys reject the whole run with zero rows', async (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)

  // A commit that reports OLD_EPOCH (stale writer) writes nothing.
  let commitKeySeen = null
  const stale = fakeLease({ commit(key) { commitKeySeen = key; throw Object.assign(new Error('stale epoch'), { code: 'OLD_EPOCH' }) } })
  const before = counts(store)
  const rejected = runProcess(params(dir, store, { lease: stale }))
  assert.equal(rejected.skipped, 'skipped_epoch')
  assert.equal(commitKeySeen, `process:sentiment:default:${DAY}:timer:b1`)
  assert.deepEqual(counts(store), before)

  // Real lease: another writer takes over after expiry → old lease rejected.
  let clock = NOW
  const lease1 = new WriterLease(store, { holder: 'one', ttlMs: 1000, now: () => clock })
  await lease1.acquire({ waitMs: 100, ttlMs: 1000 })
  clock = NOW + 5000
  const lease2 = new WriterLease(store, { holder: 'two', ttlMs: 1000, now: () => clock })
  await lease2.acquire({ waitMs: 100, ttlMs: 1000 })
  try {
    const before2 = counts(store)
    const result = runProcess(params(dir, store, { lease: lease1 }))
    assert.ok(['skipped_epoch', 'skipped_lease'].includes(result.skipped), `got ${result.skipped}`)
    assert.deepEqual(counts(store), before2)
    assert.equal(store.listProcessQueue('sentiment', 'default')[0].status, 'pending')

    // Same run with the live lease succeeds.
    const fresh = runProcess(params(dir, store, { lease: lease2 }))
    assert.equal(fresh.status, 'succeeded')
  } finally {
    lease1.close()
    lease2.close()
  }
})

test('createProcessTick: fixed serial order, 5-minute bucket, busy mutex, no runLeased degrades', async (t) => {
  const { dir, store } = setup(t)
  const order = []
  const handlers = Object.fromEntries(PROCESS_NAMES.map((name) => [name, handlerFor(name, { plan: [], apply: [] }, { skip: 'no_work' })]))
  const tick = createProcessTick({
    store, root: dir, env: {}, clock: () => NOW, subjectId: 'default', handlers,
    limits: { bucketMs: 1000 },
    log: () => {},
    runLeased: async (label, fn) => {
      order.push(label)
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { ok: true, value: fn(fakeLease()) }
    },
  })
  const pending = tick({ trigger: 'timer' })
  const concurrent = await tick({ trigger: 'timer' })
  assert.equal(concurrent.busy, true)
  assert.equal(concurrent.ran, false)
  const result = await pending
  assert.equal(result.busy, false)
  assert.equal(result.bucket, Math.floor(NOW / 1000))
  assert.deepEqual(result.results.map((item) => item.process), PROCESS_NAMES)
  assert.deepEqual(order, PROCESS_NAMES.map((name) => `capture.process.${name}`))
  assert.ok(result.results.every((item) => item.skipped === 'skipped_no_work'))

  const unavailable = createProcessTick({ store, root: dir, env: {}, clock: () => NOW, handlers })
  const u = await unavailable({ trigger: 'timer' })
  assert.equal(u.reason, 'unavailable')
})

test('sanitizeProcessReceipt drops raw text keys and truncates long strings', () => {
  const row = {
    run_id: 'process_run:k', run_key: 'k', process: 'sentiment', subject_id: 's', trigger: 'timer', epoch: 1,
    status: 'succeeded', window_start: 1, window_end: 2, input_count: 1, output_count: 1, attempts: 1,
    lease_epoch: 1, started_at: 1, finished_at: 2, error: null, gates_json: '{"queue":1}',
    output_json: JSON.stringify({
      count: 2, phrase: '秘密原文', nested: { content: '原文', ok: true }, note: 'x'.repeat(200),
    }),
  }
  const receipt = sanitizeProcessReceipt(row)
  assert.equal(receipt.receipt.count, 2)
  assert.equal(receipt.receipt.phrase, undefined)
  assert.equal(receipt.receipt.nested.content, undefined)
  assert.equal(receipt.receipt.nested.ok, true)
  assert.equal(receipt.receipt.note.length, 120)
  assert.equal(sanitizeProcessReceipt(null), null)
})

test('zero model calls and no egress surface change', () => {
  assert.deepEqual(Object.keys(SURFACES), [
    'MAIN', 'DIARY', 'REFLECTION', 'ENCODING', 'SLEEP', 'EMBEDDING', 'WAKE', 'TELEMETRY', 'ERROR_STACK', 'LOGS', 'EXPORT', 'PROACTIVE',
    'GRAPH_EXTRACTION', 'PROCESS_MODEL',
  ])
  assert.deepEqual(Object.keys(COVERAGE_MATRIX), [
    'main_conversation', 'background_diary', 'background_reflection', 'background_encoding', 'background_sleep',
    'background_embedding', 'wake', 'dsh_telemetry', 'error_stack', 'logs', 'export', 'proactive_message',
    'graph_extraction', 'process_model',
  ])
  const source = readFileSync(new URL('./process-runner.mjs', import.meta.url), 'utf8')
  assert.equal(/fetch\s*\(|node:https?|https?:\/\//.test(source), false, 'runner must not call the network')
  assert.equal(/from\s+['"][^'"]*(egress|adapter|provider|model)[^'"]*['"]/.test(source), false, 'runner must not import a model/egress adapter')
})

test('v0.9 fix: concurrent claim — exactly one claimer gets changes===1; a racer between SELECT and UPDATE wins and the stale candidate is skipped', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  const row = store.db.prepare('SELECT * FROM process_queue').get()
  assert.equal(row.status, 'pending')
  // Second connection races between the runner's SELECT and its conditional UPDATE.
  const other = new DatabaseSync(join(dir, 'life.db'))
  t.after(() => { try { other.close() } catch {} })
  let otherChanges = null
  const racingDb = {
    prepare(sql) {
      const stmt = store.db.prepare(sql)
      if (sql.includes('SELECT * FROM process_queue')) {
        return {
          all(...args) {
            const rows = stmt.all(...args)
            otherChanges = Number(other.prepare("UPDATE process_queue SET status = 'claimed', claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
              .run(NOW, NOW, row.id).changes)
            return rows
          },
        }
      }
      return stmt
    },
  }
  const claimed = claimQueueRows(racingDb, { processName: 'sentiment', subjectId: 'default', now: NOW, limit: 10 })
  assert.equal(otherChanges, 1, 'the competing claimer is the only one whose changes===1')
  assert.equal(claimed.length, 0, 'the stale candidate must not be claimed a second time')
  assert.equal(store.db.prepare('SELECT status FROM process_queue WHERE id = ?').get(row.id).status, 'claimed')
  // Pre-set claimed rows are never selected/claimed again.
  const again = claimQueueRows(store.db, { processName: 'sentiment', subjectId: 'default', now: NOW, limit: 10 })
  assert.equal(again.length, 0)
})

test('v0.9 fix: heartbeat defaults to 0 (processes alone does not turn it on); only an owner enable writes heartbeat=true', (t) => {
  const { dir } = setup(t, { enable: false })
  const fromEnv = readProcessSwitches({ root: dir, env: { LIFE_PROCESSES_ENABLED: '1' } })
  assert.equal(fromEnv.processes, true)
  assert.equal(fromEnv.heartbeat, false, 'env processes=1 without heartbeat stays heartbeat=0')
  assert.equal(fromEnv.sources.heartbeat, 'default')
  const written = writeProcessSwitches(dir, { processes: true }, { now: NOW })
  assert.equal(written.heartbeat, true, 'owner enabling processes sets heartbeat on')
  assert.equal(readProcessSwitches({ root: dir, env: {} }).heartbeat, true)
  writeProcessSwitches(dir, { processes: true, heartbeat: false }, { now: NOW })
  assert.equal(readProcessSwitches({ root: dir, env: {} }).heartbeat, false, 'explicit heartbeat:false is respected')
})

test('v0.9 fix: process_runs.output_json stores no bare ids (entry_id/trace_id/evidence_refs stripped before storage)', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  const calls = { plan: [], apply: [] }
  const handler = handlerFor('sentiment', calls, {
    plan: (input) => ({
      ops: input.items.map((item) => ({ op: 'upsert_affect', evidence_refs: [`item:${item.item_key}`] })),
      receipt: {
        scanned: input.items.length, kind: 'summary',
        entry_id: 'entry:secret-1', trace_id: 'trace:secret-2',
        nested: { episode_id: 'ep-raw', count: 2, evidence_refs: ['episode:e1#h1'] },
      },
    }),
  })
  const result = runProcess(params(dir, store, { handler, bucket: 'receipt' }))
  assert.equal(result.status, 'succeeded')
  const row = store.db.prepare('SELECT output_json FROM process_runs WHERE run_key = ?').get(result.runKey)
  const raw = row.output_json
  assert.equal(raw.includes('entry:secret-1'), false)
  assert.equal(raw.includes('trace:secret-2'), false)
  assert.equal(raw.includes('ep-raw'), false)
  assert.equal(raw.includes('episode:e1'), false)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.scanned, 1)
  assert.equal(parsed.nested.count, 2)
  assert.equal(parsed.entry_id, undefined)
  assert.equal(parsed.nested.episode_id, undefined)
  assert.equal(parsed.nested.evidence_refs, undefined)
  assert.equal(result.receipt.receipt.entry_id, undefined)
  // Legacy rows written before the fix are still redacted by the receipt view.
  const legacy = sanitizeProcessReceipt({ output_json: '{"entry_id":"old-id","count":2,"nested":{"trace_id":"t-1"}}' })
  assert.equal(legacy.receipt.entry_id, undefined)
  assert.equal(legacy.receipt.nested.trace_id, undefined)
  assert.equal(legacy.receipt.count, 2)
})

test('timing: finished_at - started_at records the measured elapse, not one shared clock instant', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  let mono = 5_000
  const handler = {
    name: 'sentiment',
    ops: ['upsert_affect'],
    plan(input) {
      mono += 7
      const items = input.items ?? []
      return {
        ops: items.map((item) => ({ op: 'upsert_affect', evidence_refs: [`item:${item.item_key}`] })),
        receipt: { processed: items.length },
        inputCount: items.length,
      }
    },
    apply({ store: s, subjectId, op }) {
      mono += 3
      s.addAffectMarker({
        subjectId, kind: 'warmth', intensity: 0.5, causeSummary: '耗时测量',
        evidenceRefs: op.evidence_refs, createdAt: NOW,
      })
    },
  }
  const result = runProcess(params(dir, store, { handler, monotonic: () => mono }))
  assert.equal(result.status, 'succeeded')
  const run = store.getProcessRun(result.runKey)
  assert.equal(run.started_at, NOW, 'the logical clock still stamps started_at')
  assert.equal(run.finished_at - run.started_at, 10, 'plan (7ms) + apply (3ms) is the recorded elapse')
  assert.equal(result.receipt.finishedAt - result.receipt.startedAt, 10)
  assert.ok(run.finished_at > run.started_at, '0ms is allowed but a slow run must not stay equal')

  // The failure receipt measures the same way (plan threw after 5ms).
  const failedSetup = setup(t)
  let failMono = 100
  const failing = {
    name: 'sentiment',
    ops: ['upsert_affect'],
    plan() {
      failMono += 5
      throw Object.assign(new Error('boom'), { code: 'TEST_FAIL' })
    },
    apply() {},
  }
  const failed = runProcess(params(failedSetup.dir, failedSetup.store, { handler: failing, monotonic: () => failMono }))
  assert.equal(failed.status, 'failed')
  const failedRun = failedSetup.store.getProcessRun(failed.runKey)
  assert.equal(failedRun.finished_at - failedRun.started_at, 5)
})

test('timing: the default monotonic source captures real wall-clock elapse', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  const handler = handlerFor('sentiment', { plan: [], apply: [] }, {
    plan: (input) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
      const items = input.items ?? []
      return {
        ops: items.map((item) => ({ op: 'upsert_affect', evidence_refs: [`item:${item.item_key}`] })),
        receipt: { processed: items.length },
        inputCount: items.length,
      }
    },
  })
  const result = runProcess(params(dir, store, { handler }))
  const run = store.getProcessRun(result.runKey)
  const elapsed = run.finished_at - run.started_at
  assert.ok(elapsed >= 10, `elapsed ${elapsed}ms must reflect the 15ms plan`)
  assert.equal(elapsed, result.receipt.finishedAt - result.receipt.startedAt)
})

test('timing: the serial tick stamps each run with its own start time', async (t) => {
  const { dir, store } = setup(t)
  const handlers = Object.fromEntries(PROCESS_NAMES.map((name) => [name, handlerFor(name)]))
  let clockNow = NOW
  const tick = createProcessTick({
    store, root: dir, env: {}, clock: () => clockNow, subjectId: 'default', handlers, log: () => {},
    runLeased: async (label, fn) => { clockNow += 1000; return { ok: true, value: fn(fakeLease()) } },
  })
  const result = await tick({ trigger: 'timer' })
  assert.equal(result.ran, true)
  const rows = store.db.prepare('SELECT started_at, finished_at FROM process_runs ORDER BY id').all()
  assert.equal(rows.length, PROCESS_NAMES.length)
  assert.equal(new Set(rows.map((row) => row.started_at)).size, PROCESS_NAMES.length,
    'each process starts at its own clock read, not the tick start')
  assert.ok(rows.every((row) => row.finished_at >= row.started_at))
})

test('v2.1: perProcess only tightens — processes=false + perProcess[sentiment]=true is skipped_disabled with 0 runs/writes', (t) => {
  const { dir, store } = setup(t, { enable: false })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  writeProcessSwitches(dir, { processes: false, perProcess: { sentiment: true } }, { now: NOW })
  const gate = processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW })
  assert.equal(gate.allowed, false)
  assert.equal(gate.skipped, 'skipped_disabled')
  assert.equal(gate.reason, 'disabled')
  seedQueue(store, 'sentiment', 1)
  const before = counts(store)
  const result = runProcess(params(dir, store, { bucket: 'pp-off' }))
  assert.equal(result.skipped, 'skipped_disabled')
  assert.equal(result.recorded, false)
  assert.deepEqual(counts(store), before, '0 new run, 0 new writes')
  assert.equal(readProcessSwitches({ root: dir, env: {} }).perProcess.sentiment, true)

  // processes=true + perProcess.sentiment=false → that process is skipped,
  // the others still run; removing the override restores it.
  writeProcessSwitches(dir, { processes: true, perProcess: { sentiment: false } }, { now: NOW })
  assert.equal(processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW }).skipped, 'skipped_disabled')
  assert.equal(processGate({ store, root: dir, env: {}, process: 'relationship', now: NOW }).allowed, true)
  assert.equal(processGate({ store, root: dir, env: {}, process: 'habit', now: NOW }).allowed, true)
  writeProcessSwitches(dir, { perProcess: { sentiment: true } }, { now: NOW })
  assert.equal(processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW }).allowed, true)
  // Unknown keys / non-booleans are dropped by the switch writer.
  const written = writeProcessSwitches(dir, { perProcess: { sentiment: false, unknown: false, habit: 'yes' } }, { now: NOW })
  assert.deepEqual(written.perProcess, { sentiment: false })
  // Sources: per-process entries report file vs default.
  const resolved = readProcessSwitches({ root: dir, env: {} })
  assert.equal(resolved.sources.perProcess.sentiment, 'file')
  assert.equal(resolved.sources.perProcess.narrative, 'default')
})

test('v2.1: habit needs perProcess AND habits.enabled; daily caps come from the registry (habit 2, sentiment 24)', (t) => {
  const { dir, store } = setup(t)
  // perProcess.habit=true is not enough when the second-layer habit switch is off.
  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ version: 1, habits: { enabled: false } }), { mode: 0o600 })
  writeProcessSwitches(dir, { processes: true, perProcess: { habit: true } }, { now: NOW })
  const habitGate = processGate({ store, root: dir, env: {}, process: 'habit', now: NOW })
  assert.equal(habitGate.allowed, false)
  assert.equal(habitGate.skipped, 'skipped_disabled')
  assert.equal(habitGate.reason, 'habit_disabled')
  // With habits.enabled true the gate allows and reports the registry cap 2.
  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ version: 1, habits: { enabled: true } }), { mode: 0o600 })
  const allowedHabit = processGate({ store, root: dir, env: {}, process: 'habit', now: NOW })
  assert.equal(allowedHabit.allowed, true)
  assert.equal(allowedHabit.cap, 2)
  const allowedSentiment = processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW })
  assert.equal(allowedSentiment.cap, 24)
  const allowedNarrative = processGate({ store, root: dir, env: {}, process: 'narrative', now: NOW })
  assert.equal(allowedNarrative.cap, 6, 'perDay null defers to PROCESS_LIMITS.perDay')

  // Seed daily runs directly: 2 habit runs → rate limited; 24 sentiment runs → rate limited.
  const insertRun = (id, processName, startedAt) => store.db.prepare(`INSERT INTO process_runs
    (id, run_key, process, subject_id, trigger, epoch, status, started_at, attempts)
    VALUES (?, ?, ?, 'default', 'timer', 1, 'succeeded', ?, 1)`).run(id, `seed:${id}`, processName, startedAt)
  insertRun('h1', 'habit', NOW - 1000)
  insertRun('h2', 'habit', NOW - 500)
  const limitedHabit = processGate({ store, root: dir, env: {}, process: 'habit', now: NOW })
  assert.equal(limitedHabit.skipped, 'skipped_rate_limit')
  assert.equal(limitedHabit.cap, 2)
  for (let i = 0; i < 24; i += 1) insertRun(`s${i}`, 'sentiment', NOW - 1000 + i)
  const limitedSentiment = processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW })
  assert.equal(limitedSentiment.skipped, 'skipped_rate_limit')
  assert.equal(limitedSentiment.cap, 24)
  // Explicit limits override the registry cap (test/caller escape hatch).
  const override = processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW, limits: { perDay: 100 } })
  assert.equal(override.allowed, true)
})

test('v2.1: receipts carry processVersion/processParamsHash; first-run audit once, version/params change audits, failed run does not', (t) => {
  const { dir, store } = setup(t)
  seedQueue(store, 'sentiment', 1)
  const version = registryEntry('sentiment').version
  const paramsHash = registryParamsHash(registryEntry('sentiment'))
  const auditRows = () => store.db.prepare("SELECT * FROM audit_log WHERE event = 'process_version_first_run' ORDER BY created_at, rowid").all()

  const first = runProcess(params(dir, store, { bucket: 'v1' }))
  assert.equal(first.status, 'succeeded')
  assert.equal(first.receipt.receipt.processVersion, version)
  assert.equal(first.receipt.receipt.processParamsHash, paramsHash)
  let rows = auditRows()
  assert.equal(rows.length, 1)
  let payload = JSON.parse(rows[0].payload_json)
  assert.deepEqual(payload, {
    process: 'sentiment', version, paramsHash, fromVersion: null, fromParamsHash: null,
  })

  // Same version/params second run → no new audit row.
  seedQueue(store, 'sentiment', 1)
  const second = runProcess(params(dir, store, { bucket: 'v2' }))
  assert.equal(second.status, 'succeeded')
  assert.equal(auditRows().length, 1, 'same version + same params does not re-audit')

  // Version change: make the latest success receipt carry an older version.
  const latest = store.db.prepare(`SELECT run_key, output_json FROM process_runs
    WHERE process = 'sentiment' AND status = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1`).get()
  const oldReceipt = JSON.parse(latest.output_json)
  store.db.prepare('UPDATE process_runs SET output_json = ? WHERE run_key = ?')
    .run(JSON.stringify({ ...oldReceipt, processVersion: 'sentiment-v0' }), latest.run_key)
  seedQueue(store, 'sentiment', 1)
  const third = runProcess(params(dir, store, { bucket: 'v3' }))
  assert.equal(third.status, 'succeeded')
  rows = auditRows()
  assert.equal(rows.length, 2)
  payload = JSON.parse(rows[1].payload_json)
  assert.equal(payload.fromVersion, 'sentiment-v0')
  assert.equal(payload.version, version)
  assert.equal(payload.fromParamsHash, paramsHash)

  // Params change: same version, different params hash.
  const latest2 = store.db.prepare(`SELECT run_key, output_json FROM process_runs
    WHERE process = 'sentiment' AND status = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1`).get()
  const receipt2 = JSON.parse(latest2.output_json)
  store.db.prepare('UPDATE process_runs SET output_json = ? WHERE run_key = ?')
    .run(JSON.stringify({ ...receipt2, processParamsHash: 'oldhash000000000' }), latest2.run_key)
  seedQueue(store, 'sentiment', 1)
  const fourth = runProcess(params(dir, store, { bucket: 'v4' }))
  assert.equal(fourth.status, 'succeeded')
  rows = auditRows()
  assert.equal(rows.length, 3)
  payload = JSON.parse(rows[2].payload_json)
  assert.equal(payload.fromVersion, version)
  assert.equal(payload.fromParamsHash, 'oldhash000000000')

  // Failed run writes no version audit; the retry that succeeds writes one (first success for that run).
  const failedSetup = setup(t)
  seedQueue(failedSetup.store, 'sentiment', 1)
  const failing = handlerFor('sentiment', { plan: [], apply: [] }, { failPlan: true })
  const failed = runProcess(params(failedSetup.dir, failedSetup.store, { bucket: 'fail', handler: failing }))
  assert.equal(failed.status, 'failed')
  assert.equal(failedSetup.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'process_version_first_run'").get().n, 0)
  const retry = runProcess(params(failedSetup.dir, failedSetup.store, { bucket: 'fail' }))
  assert.equal(retry.status, 'succeeded')
  assert.equal(failedSetup.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'process_version_first_run'").get().n, 1)
})

test('v2.1: failure isolation — a throwing handler / missing handler / lease error never stops the next process', async (t) => {
  const { dir, store } = setup(t)
  const handlers = {
    sentiment: handlerFor('sentiment', { plan: [], apply: [] }, { failPlan: true }),
    relationship: handlerFor('relationship'),
    metacognition: handlerFor('metacognition'),
    // narrative intentionally missing → skipped_no_work/no_handler
    habit: handlerFor('habit'),
  }
  const tick = createProcessTick({
    store, root: dir, env: {}, clock: () => NOW, subjectId: 'default', handlers, log: () => {},
    runLeased: async (label, fn) => {
      if (label === 'capture.process.relationship') throw Object.assign(new Error('boom'), { code: 'TEST_TICK_FAIL' })
      return { ok: true, value: fn(fakeLease()) }
    },
  })
  const result = await tick({ trigger: 'timer' })
  assert.equal(result.busy, false)
  assert.deepEqual(result.results.map((item) => item.process), PROCESS_NAMES)
  const byName = Object.fromEntries(result.results.map((item) => [item.process, item]))
  assert.equal(byName.sentiment.status, 'failed')
  assert.equal(byName.relationship.status, 'failed')
  assert.equal(byName.relationship.error, 'TEST_TICK_FAIL')
  assert.equal(byName.metacognition.recorded, true)
  assert.equal(byName.narrative.skipped, 'skipped_no_work')
  assert.equal(byName.narrative.reason, 'no_handler')
  assert.equal(byName.habit.recorded, true, 'processes after the throwing ones still run')
  // One failed process's state does not pause the others.
  const paused = store.db.prepare("SELECT process FROM process_state WHERE paused = 1").all()
  assert.deepEqual(paused.map((row) => row.process), [])
})
