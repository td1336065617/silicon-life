/**
 * Batch 5 settings bridge (capture side): the 3210 "安静整理" switch is written
 * to <root>/ui-settings.json and wins over config/env at tick time, so
 * "一键关闭" and the first-enable notice gate really stop / hold the run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { createSleepTick } from './capture.js'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-settings-'))
  const store = new LifeStore(':memory:')
  store.ensureLifecycle('default')
  const quietNow = new Date(2026, 11, 25, 23, 30, 0).getTime()
  const tick = createSleepTick({
    store,
    core: null,
    root: dir,
    config: { sleep: { enabled: true, quietMinuteOfDay: 1410, minIdleMs: 0 } },
    clock: () => quietNow,
    getLastActivityAt: () => 0,
    log: () => {},
  })
  return { dir, store, tick }
}

test('ui-settings quietOrganize.enabled=false overrides config enabled=true (one-click off)', async () => {
  const { dir, store, tick } = fixture()
  try {
    writeUiSettings(dir, { quietOrganize: { enabled: false } })
    const result = await tick({ trigger: 'timer' })
    assert.equal(result.ran, false)
    assert.equal(result.reason, 'disabled')
  } finally {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ui-settings enabled=true enables a config-off run, but the notice gate still holds it', async () => {
  const { dir, store } = fixture()
  try {
    // config.enabled false would normally return disabled; the settings file wins.
    const tick = createSleepTick({
      store,
      core: null,
      root: dir,
      config: { sleep: { enabled: false, quietMinuteOfDay: 1410, minIdleMs: 0 } },
      clock: () => new Date(2026, 11, 25, 23, 30, 0).getTime(),
      getLastActivityAt: () => 0,
      log: () => {},
    })
    writeUiSettings(dir, { quietOrganize: { enabled: true } })
    const first = await tick({ trigger: 'timer' })
    assert.equal(first.ran, false)
    assert.equal(first.reason, 'notice_required', 'first enable must surface the notice card, not run')

    // acknowledging via the settings file (noticeSeenAt) clears the gate; the
    // run then reaches the sweep (here "unavailable" because no core is wired).
    writeUiSettings(dir, { quietOrganize: { enabled: true, noticeSeenAt: Date.now() } })
    const second = await tick({ trigger: 'timer' })
    assert.equal(second.ran, false)
    assert.equal(second.reason, 'unavailable')
  } finally {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
