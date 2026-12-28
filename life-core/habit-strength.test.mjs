/**
 * v0.9 batch 5 — FR-38: shadow habit strength (C-19). Every case uses a temp
 * database; no model, no egress, no real `~/.dsh/life` database.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import {
  HABIT_LIMITS, HABIT_OUTCOMES, HABIT_SOURCE, habitId, applyHabitOutcome, fadeHabitStrength,
  extractHabitCandidates, normalizeHabitCursor, habitHandler,
} from './habit-strength.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

function setup(t, { enable = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-strength-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  if (enable) {
    writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
    markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  }
  return { dir, store }
}

function fakeLease() {
  return {
    held: true,
    epoch: 1,
    assertHeld() {},
    commit(key, fn) { return { ok: true, duplicate: false, result: fn(), commitKey: key } },
  }
}

function runHabit({ dir, store, now = NOW, bucket = 'b1', lease = fakeLease(), handler = habitHandler }) {
  return runProcess({
    store, root: dir, env: {}, clock: () => now, subjectId: 'default',
    process: 'habit', trigger: 'timer', bucket, handler, lease,
  })
}

function seedEpisode(store, { id, content, role = 'user', createdAt = NOW - 1000, sessionId = 's1', turnId = 't1' }) {
  store.appendEpisode({
    id, subjectId: 'default', sessionId, turnId, kind: 'message', role, content, createdAt, sourceId: null,
  })
}

/** Three user episodes with the 咖啡 cue + two assistant replies with the 散步 action. */
function seedCoffeeCohort(store, { base = NOW + 1000, prefix = 'e' } = {}) {
  const rows = [
    ['每天早上一杯咖啡提提神', '那我们下楼散步吧'],
    ['下午又来一杯咖啡', '先去散步十分钟'],
    ['咖啡对我来说很重要', '晚上也去散步'],
  ]
  rows.forEach(([user, assistant], index) => {
    const turnId = `t-${prefix}-${index + 1}`
    const at = base + index * 1000
    seedEpisode(store, { id: `${prefix}-u${index + 1}`, content: user, role: 'user', createdAt: at, turnId })
    seedEpisode(store, { id: `${prefix}-a${index + 1}`, content: assistant, role: 'assistant', createdAt: at + 400, turnId })
  })
  padWindow(store, { base: base + 10000, prefix: `${prefix}p` })
}

/**
 * PR-1 (v2.0): 12 unique user+assistant filler turns so the window is 15 and
 * the 3-episode cohort is 20% (< maxCueShare/maxActionShare = 25%).
 */
function padWindow(store, { base = NOW + 50000, count = 12, prefix = 'pad' } = {}) {
  for (let index = 0; index < count; index += 1) {
    const at = base + index * 1000
    const turnId = `t-${prefix}-${index}`
    seedEpisode(store, { id: `${prefix}-u${index}`, content: `zzq${prefix}${index}`, role: 'user', createdAt: at, turnId })
    seedEpisode(store, { id: `${prefix}-a${index}`, content: `wwk${prefix}${index}`, role: 'assistant', createdAt: at + 400, turnId })
  }
}

function habitRows(store) {
  return store.db.prepare('SELECT * FROM habit_patterns WHERE subject_id = ? ORDER BY id').all('default')
}

test('FR-38 constants, habit id (sha256 subject|cue|action) and subject scoping', () => {
  assert.deepEqual({ ...HABIT_LIMITS }, {
    min: 0.05, max: 0.95, reinforceDelta: 0.10, weakenFactor: 0.70, fadeFactor: 0.80,
    fadeAfterDays: 30, failureFactor: 0.80, minCueEpisodes: 3, minActionCount: 2,
    maxCueShare: 0.25, maxActionShare: 0.25, maxPerSubject: 200,
    updatesPerRun: 5, perDay: 2,
  })
  assert.deepEqual([...HABIT_OUTCOMES], ['success', 'failure', 'corrected', 'faded'])
  assert.equal(HABIT_SOURCE, 'process:habit')
  const expected = `habit:${createHash('sha256').update('default|咖啡|散步').digest('hex')}`
  assert.equal(habitId('default', '咖啡', '散步'), expected)
  assert.equal(habitId('default', '咖啡', '散步'), expected, 'deterministic')
  assert.notEqual(habitId('other', '咖啡', '散步'), expected, 'subject is part of the id')
  assert.notEqual(habitId('default', '茶', '散步'), expected)
  assert.notEqual(habitId('default', '咖啡', '跑步'), expected)
  assert.deepEqual([...habitHandler.ops], ['upsert_habit'])
  assert.equal(habitHandler.name, 'habit')
})

test('FR-38 applyHabitOutcome: success +0.10, corrected *0.70, clamp [0.05, 0.95], counts', () => {
  let row = { strength: 0.5, use_count: 0, success_count: 0, failure_count: 0, corrected_count: 0 }
  for (let index = 0; index < 3; index += 1) row = applyHabitOutcome(row, 'success', { now: NOW })
  assert.equal(row.strength, 0.8, 'strength 0.5 after the 3rd success -> 0.8')
  assert.equal(row.success_count, 3)
  assert.equal(row.use_count, 3)
  assert.equal(row.last_outcome, 'success')
  assert.equal(row.last_outcome_at, NOW)
  assert.equal(row.updated_at, NOW)

  // 0.5 第 3 次成功 -> 0.8 是一个完整对象结果
  const threeSuccesses = applyHabitOutcome(applyHabitOutcome(
    applyHabitOutcome({ strength: 0.5 }, 'success', { now: NOW }), 'success', { now: NOW },
  ), 'success', { now: NOW })
  assert.deepEqual([threeSuccesses.strength, threeSuccesses.success_count], [0.8, 3])

  for (let index = 0; index < 10; index += 1) row = applyHabitOutcome(row, 'success', { now: NOW + index })
  assert.equal(row.strength, 0.95, 'ten successes stop at 0.95, never 1')

  let weak = { strength: 0.5 }
  for (let index = 0; index < 10; index += 1) weak = applyHabitOutcome(weak, 'corrected', { now: NOW + index })
  assert.equal(weak.strength, 0.05, 'ten corrections stop at 0.05, never 0')
  assert.equal(weak.corrected_count, 10)

  const one = applyHabitOutcome({ strength: 0.5, corrected_count: 2 }, 'corrected', { now: NOW })
  assert.equal(one.strength, 0.35, 'correction weakens by x0.70')
  assert.equal(one.corrected_count, 3)
  assert.equal(one.use_count, 0, 'a correction does not count as use')
  assert.equal(one.last_outcome, 'corrected')

  // Faded is the fade formula, with counts untouched.
  const faded = applyHabitOutcome({ strength: 0.5, use_count: 4, success_count: 4, last_used_at: NOW - 61 * DAY }, 'faded', { now: NOW })
  assert.equal(faded.strength, 0.32)
  assert.equal(faded.last_outcome, 'faded')
  assert.deepEqual([faded.use_count, faded.success_count], [4, 4])
  assert.throws(() => applyHabitOutcome({ strength: 0.5 }, 'exploded'), /unknown habit outcome/)
})

test('FR-38 fadeHabitStrength: >30 days, x0.80 per 30 days, floor 0.05', () => {
  const at = (days) => ({ strength: 0.5, last_used_at: NOW - days * DAY, created_at: NOW - 400 * DAY })
  assert.equal(fadeHabitStrength(at(29), NOW), 0.5)
  assert.equal(fadeHabitStrength(at(30), NOW), 0.5, 'exactly 30 days does not fade yet')
  assert.equal(fadeHabitStrength(at(31), NOW), 0.4)
  assert.equal(fadeHabitStrength(at(61), NOW), 0.32)
  assert.equal(fadeHabitStrength({ strength: 0.95, last_used_at: NOW - 31 * DAY }, NOW), 0.76)
  assert.equal(fadeHabitStrength({ strength: 0.5, last_used_at: NOW - 3650 * DAY }, NOW), 0.05, 'never below 0.05')
  // A more recent correction/fade resets the anchor.
  assert.equal(fadeHabitStrength({ strength: 0.5, last_used_at: NOW - 61 * DAY, last_outcome_at: NOW - 10 * DAY }, NOW), 0.5)
  assert.equal(fadeHabitStrength({ strength: 0.5, last_used_at: 0 }, NOW), 0.5)
})

test('FR-38 extraction thresholds: cue >= 3 user episodes, action >= 2 assistant episodes, same-turn only', (t) => {
  const { store } = setup(t)
  seedCoffeeCohort(store)
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.scanned, 15)
  assert.equal(extracted.candidates.length, 3, 'one independent observation per cue episode')
  const expectedId = habitId('default', '咖啡', '散步')
  for (const candidate of extracted.candidates) {
    assert.equal(candidate.cue, '咖啡')
    assert.equal(candidate.action, '散步')
    assert.equal(candidate.id, expectedId)
    assert.equal(candidate.outcome, 'success')
    assert.deepEqual(candidate.evidence_refs, [`episode:${candidate.episode_id}`])
  }
  assert.deepEqual(extracted.candidates.map((row) => row.episode_id).sort(), ['e-u1', 'e-u2', 'e-u3'])

  // Only 2 cue episodes -> no habit yet.
  const two = setup(t)
  seedEpisode(two.store, { id: 'u1', content: '早上一杯咖啡', createdAt: NOW + 1000 })
  seedEpisode(two.store, { id: 'u2', content: '下午一杯咖啡', createdAt: NOW + 2000 })
  seedEpisode(two.store, { id: 'a1', role: 'assistant', content: '去散步吧', turnId: 't1', createdAt: NOW + 1400 })
  seedEpisode(two.store, { id: 'a2', role: 'assistant', content: '一起散步', turnId: 't2', createdAt: NOW + 2400 })
  assert.equal(extractHabitCandidates({ store: two.store, subjectId: 'default', cursor: {}, limit: 40 }).candidates.length, 0)

  // 3 cue episodes but only 1 assistant action -> no habit either.
  const oneAction = setup(t)
  seedEpisode(oneAction.store, { id: 'u1', content: '早上一杯咖啡', createdAt: NOW + 1000, turnId: 't1' })
  seedEpisode(oneAction.store, { id: 'u2', content: '下午一杯咖啡', createdAt: NOW + 2000, turnId: 't2' })
  seedEpisode(oneAction.store, { id: 'u3', content: '晚上一杯咖啡', createdAt: NOW + 3000, turnId: 't3' })
  seedEpisode(oneAction.store, { id: 'a1', role: 'assistant', content: '去散步吧', turnId: 't1', createdAt: NOW + 1400 })
  assert.equal(extractHabitCandidates({ store: oneAction.store, subjectId: 'default', cursor: {}, limit: 40 }).candidates.length, 0)

  // Assistant action in an unrelated turn does not count.
  const otherTurn = setup(t)
  seedEpisode(otherTurn.store, { id: 'u1', content: '早上一杯咖啡', createdAt: NOW + 1000, turnId: 't1' })
  seedEpisode(otherTurn.store, { id: 'u2', content: '下午一杯咖啡', createdAt: NOW + 2000, turnId: 't2' })
  seedEpisode(otherTurn.store, { id: 'u3', content: '晚上一杯咖啡', createdAt: NOW + 3000, turnId: 't3' })
  seedEpisode(otherTurn.store, { id: 'a1', role: 'assistant', content: '去散步吧', turnId: 'other', createdAt: NOW + 1400 })
  seedEpisode(otherTurn.store, { id: 'a2', role: 'assistant', content: '一起散步', turnId: 'other2', createdAt: NOW + 2400 })
  assert.equal(extractHabitCandidates({ store: otherTurn.store, subjectId: 'default', cursor: {}, limit: 40 }).candidates.length, 0)
})

// C9 (v0.9.x calibration): real data showed habit_patterns rows
// cue="and" -> action="dsh"/"core". `tokenize()` lowercases ASCII words, so
// English function words must be filtered before a token becomes a cue/action.
test('FR-38 C9: English stopword "and" never becomes a habit cue (old code produced cue="and")', (t) => {
  const { store } = setup(t)
  const rows = [
    ['we and you', 'core dsh and core'],
    ['this and that', 'core dsh and dsh'],
    ['they and them', 'core dsh and core'],
  ]
  rows.forEach(([user, assistant], index) => {
    const turnId = `t-and-${index + 1}`
    const at = NOW + 1000 + index * 1000
    seedEpisode(store, { id: `and-u${index + 1}`, content: user, role: 'user', createdAt: at, turnId })
    seedEpisode(store, { id: `and-a${index + 1}`, content: assistant, role: 'assistant', createdAt: at + 400, turnId })
  })
  padWindow(store, { base: NOW + 50000, prefix: 'andp' })
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  const stopwordHabits = extracted.candidates.filter(
    (candidate) => candidate.cue === 'and' || candidate.action === 'and',
  )
  assert.deepEqual(stopwordHabits, [], '"and" must not become a cue or action')
  assert.equal(extracted.candidates.length, 0, 'stopword-only user episodes must yield no candidate')
})

test('FR-38 C9: Chinese content cue still extracts after English stopword filtering', (t) => {
  const { store } = setup(t)
  seedCoffeeCohort(store)
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 3)
  for (const candidate of extracted.candidates) {
    assert.equal(candidate.cue, '咖啡')
    assert.equal(candidate.action, '散步')
  }
})

test('FR-38 C9: English content word "coffee" still extracts (>=3 user episodes, action >=2)', (t) => {
  const { store } = setup(t)
  const rows = [
    ['I drink coffee and tea', 'we go walk and run'],
    ['coffee and cake', 'walk and talk'],
    ['more coffee and water', 'we walk and rest'],
  ]
  rows.forEach(([user, assistant], index) => {
    const turnId = `t-coffee-${index + 1}`
    const at = NOW + 1000 + index * 1000
    seedEpisode(store, { id: `coffee-u${index + 1}`, content: user, role: 'user', createdAt: at, turnId })
    seedEpisode(store, { id: `coffee-a${index + 1}`, content: assistant, role: 'assistant', createdAt: at + 400, turnId })
  })
  padWindow(store, { base: NOW + 50000, prefix: 'coffeep' })
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 3)
  for (const candidate of extracted.candidates) {
    assert.equal(candidate.cue, 'coffee')
    assert.equal(candidate.action, 'walk')
  }
  assert.deepEqual(
    extracted.candidates.filter((candidate) => candidate.cue === 'and' || candidate.action === 'and'),
    [],
  )
})

test('FR-38 handler: baseline, then a new habit starts at 0.5 and the 3-episode cohort reaches 0.8/success_count=3', (t) => {
  const { dir, store } = setup(t)
  const baseline = runHabit({ dir, store, now: NOW, bucket: 'b1' })
  assert.equal(baseline.status, 'succeeded')
  assert.equal(baseline.receipt.receipt.baseline, true)
  assert.equal(habitRows(store).length, 0)
  const cursorAfterBaseline = store.db.prepare("SELECT cursor_json FROM process_state WHERE process = 'habit' AND subject_id = 'default'").get()
  assert.equal(normalizeHabitCursor(cursorAfterBaseline.cursor_json).created_at, NOW)

  seedCoffeeCohort(store, { base: NOW + 1000 })
  const created = runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(created.status, 'succeeded')
  assert.equal(created.receipt.receipt.created, 1)
  const rows = habitRows(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, habitId('default', '咖啡', '散步'))
  assert.equal(rows[0].cue, '咖啡')
  assert.equal(rows[0].action, '散步')
  assert.equal(rows[0].strength, 0.8, '0.5 after 3 independent successes')
  assert.equal(rows[0].success_count, 3)
  assert.equal(rows[0].use_count, 3)
  assert.equal(rows[0].corrected_count, 0)
  assert.equal(rows[0].last_outcome, 'success')
  assert.equal(rows[0].last_outcome_at, NOW + 60 * 1000)
  assert.equal(rows[0].subject_id, 'default')

  // Same-day 3rd run is capped at 2 runs/day (budget).
  const capped = runHabit({ dir, store, now: NOW + 120 * 1000, bucket: 'b3' })
  assert.equal(capped.skipped, 'skipped_rate_limit')
  assert.equal(habitRows(store).length, 1)

  // Same episodes re-run on the next day: no double counting (+0.10 each time).
  const replay = runHabit({ dir, store, now: NOW + DAY + HOUR, bucket: 'b4' })
  assert.equal(replay.status, 'succeeded')
  assert.equal(replay.receipt.receipt.updates, 0)
  const afterReplay = habitRows(store)[0]
  assert.equal(afterReplay.strength, 0.8)
  assert.equal(afterReplay.success_count, 3)
  assert.equal(afterReplay.use_count, 3)
})

test('FR-38 handler: a new independent episode reinforces +0.10 and one episode never counts twice', (t) => {
  const { dir, store } = setup(t)
  runHabit({ dir, store, now: NOW, bucket: 'b1' })
  seedCoffeeCohort(store, { base: NOW + 1000 })
  runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(habitRows(store)[0].success_count, 3)

  // Day 2: one more independent matching episode.
  seedEpisode(store, { id: 'e-n4', content: '加班前喝咖啡', role: 'user', createdAt: NOW + DAY + 1000, turnId: 't-n4' })
  seedEpisode(store, { id: 'e-n4a', content: '饭后去散步', role: 'assistant', createdAt: NOW + DAY + 1400, turnId: 't-n4' })
  const fourth = runHabit({ dir, store, now: NOW + DAY + HOUR, bucket: 'b4' })
  assert.equal(fourth.receipt.receipt.updates, 1)
  let row = habitRows(store)[0]
  assert.equal(row.strength, 0.9)
  assert.equal(row.success_count, 4)
  assert.equal(row.use_count, 4)

  // Re-running the exact same episode later (queue hint replay) does not +1 again.
  store.enqueueProcessItem({
    process: 'habit', subjectId: 'default', itemKey: 'habit:replay-e-n4',
    payload: { cue: '咖啡', action: '散步', episodeId: 'e-n4' }, dueAt: NOW + 2 * DAY, now: NOW + 2 * DAY,
  })
  const replay = runHabit({ dir, store, now: NOW + 2 * DAY + HOUR, bucket: 'b5' })
  assert.equal(replay.status, 'succeeded')
  assert.equal(replay.receipt.receipt.updates, 0)
  row = habitRows(store)[0]
  assert.equal(row.strength, 0.9)
  assert.equal(row.success_count, 4)
})

test('FR-38 handler: user correction weakens x0.70 and bumps corrected_count (never injects)', (t) => {
  const { dir, store } = setup(t)
  runHabit({ dir, store, now: NOW, bucket: 'b1' })
  seedCoffeeCohort(store, { base: NOW + 1000 })
  // Correct the third cue episode to a negation that still contains the cue.
  store.correctEpisode('e-u3', '不是这样，我很少喝咖啡', { reason: 'owner correction', correctedBy: 'owner' })
  const run = runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(run.status, 'succeeded')
  const row = habitRows(store)[0]
  // success 0.5->0.6, success 0.6->0.7, corrected 0.7*0.7=0.49
  assert.equal(row.strength, 0.49)
  assert.equal(row.success_count, 2)
  assert.equal(row.corrected_count, 1)
  assert.equal(row.use_count, 2)
  assert.equal(row.last_outcome, 'corrected')
})

test('FR-38 handler: >30-day idle habits fade through the process, and are never deleted', (t) => {
  const { dir, store } = setup(t)
  const idleId = habitId('default', '旧触发', '旧做法')
  store.addHabitPattern({
    id: idleId, subjectId: 'default', cue: '旧触发', action: '旧做法', strength: 0.5, useCount: 4,
    lastUsedAt: NOW - 61 * DAY, createdAt: NOW - 100 * DAY,
  })
  const before = habitRows(store).length
  const run = runHabit({ dir, store, now: NOW, bucket: 'b1' })
  assert.equal(run.status, 'succeeded')
  assert.equal(run.receipt.receipt.faded, 1)
  const row = habitRows(store).find((item) => item.id === idleId)
  assert.equal(row.strength, 0.32, '0.5 * 0.8^2 after 61 idle days')
  assert.equal(row.last_outcome, 'faded')
  assert.equal(habitRows(store).length, before, 'fading never deletes a row')
  // A second run on the next day does not fade again (last_outcome_at resets the anchor).
  const again = runHabit({ dir, store, now: NOW + DAY + HOUR, bucket: 'b2' })
  assert.equal(again.receipt.receipt.faded ?? 0, 0)
  assert.equal(habitRows(store).find((item) => item.id === idleId).strength, 0.32)
})

test('FR-38 caps: <= 200 rows/subject, <= 5 updates/run, <= 2 runs/day, no cross-subject writes', (t) => {
  const { dir, store } = setup(t)
  runHabit({ dir, store, now: NOW, bucket: 'b1' }) // baseline
  for (let index = 0; index < 200; index += 1) {
    store.addHabitPattern({
      id: `habit:seed-${index}`, subjectId: 'default', cue: `c${index}`, action: `a${index}`,
      strength: 0.5, useCount: 1, lastUsedAt: NOW, createdAt: NOW,
    })
  }
  seedCoffeeCohort(store, { base: NOW + 1000 })
  const atCap = runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(atCap.status, 'succeeded')
  assert.equal(atCap.receipt.receipt.created, 0, 'a 201st shadow habit is refused')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM habit_patterns WHERE subject_id = 'default'").get().n, 200)
  assert.equal(store.db.prepare('SELECT 1 AS x FROM habit_patterns WHERE id = ?').get(habitId('default', '咖啡', '散步')), undefined)

  // <= 5 updates per run: seven queue hints collapse to five ops.
  const fresh = setup(t)
  runHabit({ dir: fresh.dir, store: fresh.store, now: NOW, bucket: 'b1' })
  const hints = []
  for (let index = 0; index < 7; index += 1) {
    hints.push({
      id: `pq-${index}`, item_key: `habit:hint-${index}`,
      payload: { cue: '咖啡', action: '散步', episodeId: `hint-ep-${index}`, outcome: 'success' },
    })
  }
  const plan = habitHandler.plan({
    store: fresh.store, subjectId: 'default', now: NOW + 60 * 1000, items: hints,
    cursor: normalizeHabitCursor('{}'), limits: {},
  })
  assert.equal(plan.ops.length, 5)
  assert.deepEqual(plan.ops.map((op) => op.episode_id), ['hint-ep-0', 'hint-ep-1', 'hint-ep-2', 'hint-ep-3', 'hint-ep-4'])

  // A habit id owned by another subject is never touched, and no default row appears.
  const cross = setup(t)
  const sharedId = habitId('default', '咖啡', '散步')
  cross.store.addHabitPattern({
    id: sharedId, subjectId: 'other', cue: '咖啡', action: '散步', strength: 0.5, useCount: 7, lastUsedAt: NOW,
  })
  runHabit({ dir: cross.dir, store: cross.store, now: NOW, bucket: 'b1' })
  seedCoffeeCohort(cross.store, { base: NOW + 1000 })
  const crossed = runHabit({ dir: cross.dir, store: cross.store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(crossed.status, 'succeeded')
  const otherRow = cross.store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(sharedId)
  assert.equal(otherRow.subject_id, 'other')
  assert.equal(otherRow.strength, 0.5)
  assert.equal(otherRow.use_count, 7, 'cross-subject row untouched')
  assert.equal(cross.store.db.prepare("SELECT COUNT(*) AS n FROM habit_patterns WHERE subject_id = 'default'").get().n, 0)

  // Switch off -> no writes (same as v0.8).
  const off = setup(t, { enable: false })
  const offRun = runHabit({ dir: off.dir, store: off.store, now: NOW, bucket: 'b1' })
  assert.equal(offRun.skipped, 'skipped_disabled')
  assert.equal(habitRows(off.store).length, 0)
})

test('FR-38 never delete / never read by decision paths (grep) / only shadow writers touch habit_patterns', () => {
  const source = readFileSync(new URL('./habit-strength.mjs', import.meta.url), 'utf8')
  assert.ok(!/DELETE\s+FROM\s+habit_patterns/i.test(source), 'habit-strength never deletes rows')
  assert.ok(!/UPDATE\s+habit_patterns\s+SET\s+subject_id/i.test(source), 'habit-strength never re-subjects a row')

  const decisionFiles = [
    'trust-gate.mjs', 'hybrid-retrieval.mjs', 'core.mjs', 'budget.mjs', 'egress-coverage.mjs',
    'recall-reconstruct.mjs', 'recall-trace.mjs', 'usage-signal.mjs', 'self-state-window.mjs',
    'process-sentiment.mjs', 'process-metacognition.mjs', 'process-narrative.mjs',
    'relationship-service.mjs', 'wake-scheduler.mjs', 'heartbeat.mjs', 'diary-policy.mjs',
  ]
  for (const file of decisionFiles) {
    const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
    assert.ok(!text.includes('habit_patterns'), `${file} must not read habit_patterns`)
  }
})

test('FR-38 observability: shadow habits are text-free and carry no bare row id', async (t) => {
  const { computeObservability } = await import('./observability.mjs')
  const { dir, store } = setup(t)
  const id = habitId('default', '咖啡', '散步')
  store.addHabitPattern({ id, subjectId: 'default', cue: '咖啡', action: '散步', strength: 0.8, useCount: 3, createdAt: NOW, lastUsedAt: NOW })
  store.db.prepare(`UPDATE habit_patterns SET success_count = 3, corrected_count = 1, last_outcome = 'success', last_outcome_at = ? WHERE id = ?`).run(NOW, id)
  const obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.equal(obs.habits.label, '影子习惯（仅记录）')
  assert.equal(obs.habits.readonly, true)
  assert.equal(obs.habits.total, 1)
  assert.equal(obs.habits.items.length, 1)
  const item = obs.habits.items[0]
  assert.equal(item.handle, 'habit-shadow-1')
  assert.equal(item.strength, 0.8)
  assert.deepEqual([item.useCount, item.successCount, item.correctedCount], [3, 3, 1])
  const serialized = JSON.stringify(obs.habits)
  assert.ok(!serialized.includes(id), 'no bare row id')
  assert.ok(!serialized.includes('咖啡') && !serialized.includes('散步'), 'no cue/action text')
})

test('FR-38 ui: settings page has the read-only 影子习惯（仅记录） area and /api/habit-shadows returns no bare id', async (t) => {
  const { createLifeUiServer } = await import('./ui.mjs')
  const { dir, store } = setup(t)
  const id = habitId('default', '咖啡', '散步')
  store.addHabitPattern({ id, subjectId: 'default', cue: '咖啡', action: '散步', strength: 0.8, useCount: 3, createdAt: NOW, lastUsedAt: NOW })
  const token = 'habit-strength-ui-token-2026'
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token,
    ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm'),
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const base = `http://127.0.0.1:${port}`
    const res = await fetch(`${base}/api/habit-shadows`, { headers: { 'x-life-ui-token': token } })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.readonly, true)
    assert.equal(body.label, '影子习惯（仅记录）')
    assert.equal(body.total, 1)
    assert.equal(body.items[0].label, '咖啡 → 散步')
    assert.equal(body.items[0].strength, 0.8)
    assert.equal(body.items[0].id, undefined, 'no bare row id in the read-only list')
    const text = JSON.stringify(body)
    assert.ok(!text.includes(id), 'the hashed row id is never exposed')
    const page = await (await fetch(`${base}/`, { headers: { 'x-life-ui-token': token } })).text()
    assert.ok(page.includes('习惯（仅记录）'), 'settings page labels the area as record-only')
    assert.ok(page.includes('id="habitShadows"'))
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
  }
})
