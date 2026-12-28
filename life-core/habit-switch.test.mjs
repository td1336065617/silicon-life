/**
 * FR-60 §3.2 — two-layer habit switch: processes master switch first, then
 * `habits.enabled` (ui-settings > LIFE_HABIT_ENABLED > default true).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, processGate } from './process-runner.mjs'
import { writeUiSettings } from './observability.mjs'
import { readHabitSwitch } from './habit-switch.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-switch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

test('readHabitSwitch priority: ui-settings > env > default true, corrupt fails safe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-switch-prio-'))
  try {
    assert.deepEqual(readHabitSwitch({ root: dir, env: {} }),
      { enabled: true, source: 'default', noticeSeenAt: null, corrupt: false })
    assert.equal(readHabitSwitch({ root: dir, env: { LIFE_HABIT_ENABLED: '0' } }).enabled, false)
    assert.equal(readHabitSwitch({ root: dir, env: { LIFE_HABIT_ENABLED: '0' } }).source, 'env')
    assert.equal(readHabitSwitch({ root: dir, env: { LIFE_HABIT_ENABLED: '1' } }).enabled, true)
    writeUiSettings(dir, { habits: { enabled: false, noticeSeenAt: 123 } })
    const file = readHabitSwitch({ root: dir, env: { LIFE_HABIT_ENABLED: '1' } })
    assert.equal(file.enabled, false)
    assert.equal(file.source, 'ui-settings')
    assert.equal(file.noticeSeenAt, 123)
    writeUiSettings(dir, { habits: { enabled: true } })
    assert.equal(readHabitSwitch({ root: dir, env: { LIFE_HABIT_ENABLED: '0' } }).enabled, true)
    // corrupt settings file: fall back to env/default and flag corrupt, never throw
    writeFileSync(join(dir, 'ui-settings.json'), '{not json')
    const corruptEnv = readHabitSwitch({ root: dir, env: { LIFE_HABIT_ENABLED: '0' } })
    assert.equal(corruptEnv.enabled, false)
    assert.equal(corruptEnv.source, 'env')
    assert.equal(corruptEnv.corrupt, true)
    const corruptDefault = readHabitSwitch({ root: dir, env: {} })
    assert.equal(corruptDefault.enabled, true)
    assert.equal(corruptDefault.source, 'default')
    assert.equal(corruptDefault.corrupt, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('processGate: processes=false still skips habit (first layer); habits.enabled=false skips only habit', (t) => {
  const { dir, store } = setup(t)
  writeProcessSwitches(dir, { processes: true, heartbeat: true })
  markProcessesNoticeSeen(store, 'default', { root: dir })
  const gate = (process) => processGate({ store, root: dir, env: {}, subjectId: 'default', process })

  // processes=true + no ui-settings (default true) -> habit allowed
  assert.equal(gate('habit').allowed, true)
  // four combinations
  writeUiSettings(dir, { habits: { enabled: false } })
  const habitOff = gate('habit')
  assert.deepEqual([habitOff.allowed, habitOff.reason, habitOff.skipped], [false, 'habit_disabled', 'skipped_disabled'])
  assert.equal(gate('sentiment').allowed, true, 'other processes are untouched')
  // env only
  rmSync(join(dir, 'ui-settings.json'))
  const envOff = processGate({ store, root: dir, env: { LIFE_HABIT_ENABLED: '0' }, subjectId: 'default', process: 'habit' })
  assert.equal(envOff.reason, 'habit_disabled')
  // first layer: processes=false -> skipped_disabled regardless of habits
  writeUiSettings(dir, { habits: { enabled: true } })
  writeProcessSwitches(dir, { processes: false })
  const masterOff = gate('habit')
  assert.deepEqual([masterOff.allowed, masterOff.skipped], [false, 'skipped_disabled'])
  assert.equal(gate('sentiment').allowed, false)
})
