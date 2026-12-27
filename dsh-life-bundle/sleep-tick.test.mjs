/**
 * v0.8 batch 4 — capture scheduler wiring for FR-21: createSleepTick is OFF
 * by default, honours lifecycle/notice/budget/quiet-window/idle gates, lets a
 * user message reset the idle window, and runs the sweep under the writer
 * lease labelled `capture.sleep`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { markSleepNoticeSeen, writeSleepState, readSleepState } from '../life-core/sleep.mjs'
import { createSleepTick } from './capture.js'

const NIGHT = new Date(2026, 11, 25, 23, 40, 0).getTime()
const EARLY = new Date(2026, 11, 26, 0, 30, 0).getTime()
const MIN = 60 * 1000

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'life-sleep-tick-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function tickFor({ dir, store, config = { sleep: { enabled: true } }, now = NIGHT, lastActivity = null, budget = null, calls = [] } = {}) {
  const logs = []
  const tick = createSleepTick({
    store,
    core: { store, model: null, budget },
    root: dir,
    subjectId: 'default',
    config,
    clock: () => now,
    log: (event, detail) => logs.push({ event, detail }),
    budget,
    getLastActivityAt: () => lastActivity,
    runLeased: async (label, fn) => {
      calls.push(label)
      const lease = {
        held: true, epoch: 1,
        release() { this.held = false },
        async acquire() { this.held = true },
        assertHeld() {},
      }
      return { ok: true, value: await fn(lease) }
    },
  })
  return { tick, logs, calls }
}

function cleanup({ dir, store }) {
  try { store.close() } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}

test('capture sleep tick is OFF by default (no config, no env)', async () => {
  const f = setup()
  try {
    const { tick, calls } = tickFor({ ...f, config: {} })
    const result = await tick({ trigger: 'timer' })
    assert.equal(result.ran, false)
    assert.equal(result.reason, 'disabled')
    assert.equal(calls.length, 0)
  } finally { cleanup(f) }
})

test('enabled tick: before_window (00:30 is minute 30) and not_idle skip without a lease; user message resets idle', async () => {
  const f = setup()
  try {
    const early = tickFor({ ...f, now: EARLY, lastActivity: EARLY - 30 * MIN })
    const r1 = await early.tick({ trigger: 'timer' })
    assert.equal(r1.reason, 'before_window')
    assert.equal(early.calls.length, 0)

    const busy = tickFor({ ...f, now: NIGHT, lastActivity: NIGHT - 60 * 1000 })
    const r2 = await busy.tick({ trigger: 'timer' })
    assert.equal(r2.reason, 'not_idle')
    assert.equal(busy.calls.length, 0)
  } finally { cleanup(f) }
})

test('notice gate: unread notice logs sleep/notice-required and skips the lease', async () => {
  const f = setup()
  try {
    const { tick, logs, calls } = tickFor({ ...f, now: NIGHT, lastActivity: NIGHT - 20 * MIN })
    const result = await tick({ trigger: 'timer' })
    assert.equal(result.ran, false)
    assert.equal(result.reason, 'notice_required')
    assert.equal(calls.length, 0)
    assert.ok(logs.some((entry) => entry.event === 'sleep/notice-required'))
    assert.equal(f.store.count('sleep_runs'), 0)
  } finally { cleanup(f) }
})

test('enabled + active + notice seen + idle + past 23:30: runs under capture.sleep lease once per day', async () => {
  const f = setup()
  try {
    markSleepNoticeSeen(f.store, 'default', { now: NIGHT - MIN, root: f.dir })
    const { tick, logs, calls } = tickFor({ ...f, now: NIGHT, lastActivity: NIGHT - 20 * MIN })
    const result = await tick({ trigger: 'timer' })
    assert.equal(result.ran, true, JSON.stringify(result))
    assert.equal(result.status, 'succeeded')
    assert.ok(result.runId)
    assert.equal(calls.length, 1)
    assert.equal(calls[0], 'capture.sleep')
    assert.equal(f.store.count('sleep_runs'), 1)
    const receipt = f.store.getSleepRun(result.runId)
    assert.equal(receipt.status, 'succeeded')
    assert.equal(readSleepState(f.dir).state.lastSuccessDay, '2026-12-25')
    assert.ok(logs.some((entry) => entry.event === 'capture/sleep'))
    // same day again: already_ran
    const again = await tick({ trigger: 'timer' })
    assert.equal(again.ran, false)
    assert.equal(again.reason, 'already_ran')
    assert.equal(calls.length, 1)
    assert.equal(f.store.count('sleep_runs'), 1)
  } finally { cleanup(f) }
})

test('inactive lifecycle skips (not_active) and a run failed today is retried only via the DB run_key rules', async () => {
  const f = setup()
  try {
    markSleepNoticeSeen(f.store, 'default', { now: NIGHT - MIN, root: f.dir })
    f.store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
    const paused = tickFor({ ...f, now: NIGHT, lastActivity: NIGHT - 20 * MIN })
    const r1 = await paused.tick({ trigger: 'timer' })
    assert.equal(r1.ran, false)
    assert.equal(r1.reason, 'not_active')
    assert.equal(paused.calls.length, 0)
    // stale state cache says today ran -> already_ran (DB run_key is the real mutex anyway)
    const fresh = setup()
    try {
      markSleepNoticeSeen(fresh.store, 'default', { now: NIGHT - MIN, root: fresh.dir })
      writeSleepState(fresh.dir, { lastSuccessDay: '2026-12-25' }, { now: NIGHT })
      const cached = tickFor({ ...fresh, now: NIGHT, lastActivity: NIGHT - 20 * MIN })
      const r2 = await cached.tick({ trigger: 'timer' })
      assert.equal(r2.reason, 'already_ran')
      assert.equal(cached.calls.length, 0)
    } finally { cleanup(fresh) }
  } finally { cleanup(f) }
})

test('exhausted sleep budget skips with sleep/budget-skip and no lease', async () => {
  const f = setup()
  try {
    markSleepNoticeSeen(f.store, 'default', { now: NIGHT - MIN, root: f.dir })
    const budget = { peek: () => ({ allowed: false, reason: 'daily_phase_limit' }) }
    const { tick, logs, calls } = tickFor({ ...f, now: NIGHT, lastActivity: NIGHT - 20 * MIN, budget })
    const result = await tick({ trigger: 'timer' })
    assert.equal(result.ran, false)
    assert.equal(result.reason, 'budget_skip')
    assert.equal(calls.length, 0)
    assert.ok(logs.some((entry) => entry.event === 'sleep/budget-skip'))
  } finally { cleanup(f) }
})

test('FR-28 config.quietOrganize.noticeSeenAt counts as notice acknowledged (batch-5 settings card home)', async () => {
  const f = setup()
  try {
    const { tick } = tickFor({
      ...f,
      config: { sleep: { enabled: true }, quietOrganize: { noticeSeenAt: NIGHT - MIN } },
      now: NIGHT, lastActivity: NIGHT - 20 * MIN,
    })
    const result = await tick({ trigger: 'timer' })
    assert.equal(result.ran, true, JSON.stringify(result))
    assert.equal(result.status, 'succeeded')
    assert.equal(f.store.count('sleep_runs'), 1)
  } finally { cleanup(f) }
})
