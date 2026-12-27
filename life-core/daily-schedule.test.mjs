import test from 'node:test'
import assert from 'node:assert/strict'
import { nextDailyDelay } from './daily-schedule.mjs'

test('nextDailyDelay targets local 00:05 across midnight', () => {
  assert.equal(nextDailyDelay(new Date(2026, 11, 24, 0, 4, 0)), 60_000)
  assert.equal(nextDailyDelay(new Date(2026, 11, 24, 0, 5, 0)), 24 * 3600_000)
  assert.equal(nextDailyDelay(new Date(2026, 11, 24, 23, 59, 0)), 6 * 60_000)
})
