/**
 * FR-60 §3 — habit engine v1: default-on switch, failure outcome, versioned
 * result sidecar + safe projection, evidence/guard propagation, no-resurrect
 * delete, observability fields, and the count-only audit / projection rules
 * on the owner APIs. Temp databases only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import { writeUiSettings } from './observability.mjs'
import { createLifeUiServer } from './ui.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import {
  HABIT_LIMITS, applyHabitOutcome, habitId, habitParamsHash, habitRowSummary, parseHabitSidecar,
  habitHandler, extractHabitCandidates, detachHabitEvidence,
} from './habit-strength.mjs'
import { computeObservability, publicSettings } from './observability.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const DAY = 24 * 60 * 60 * 1000
const TOKEN = 'habit-engine-ui-token-2026'

function setup(t, { enable = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-engine-'))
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

function seed(store, id, content, role = 'user', at = NOW + 1000, turnId = 't1', sessionId = 's1') {
  store.appendEpisode({ id, subjectId: 'default', sessionId, turnId, kind: 'message', role, content, createdAt: at, sourceId: null })
}

function seedCohort(store, { base = NOW + 1000, prefix = 'e' } = {}) {
  const rows = [
    ['每天早上一杯咖啡提提神', '散步一下'],
    ['下午又来一杯咖啡', '散步十分钟'],
    ['咖啡对我来说很重要', '晚上散步'],
  ]
  rows.forEach(([user, assistant], index) => {
    const at = base + index * 1000
    seed(store, `${prefix}-u${index}`, user, 'user', at, `t-${prefix}-${index}`)
    seed(store, `${prefix}-a${index}`, assistant, 'assistant', at + 400, `t-${prefix}-${index}`)
  })
  for (let index = 0; index < 12; index += 1) {
    const at = base + 10000 + index * 1000
    seed(store, `${prefix}-p${index}`, `zzq${prefix}${index}`, 'user', at, `t-${prefix}-p${index}`)
    seed(store, `${prefix}-q${index}`, `wwk${prefix}${index}`, 'assistant', at + 400, `t-${prefix}-p${index}`)
  }
}

function runHabit({ dir, store, now = NOW, bucket = 'b1', handler = habitHandler }) {
  const lease = { held: true, epoch: 1, assertHeld() {}, commit(key, fn) { return { ok: true, duplicate: false, result: fn(), commitKey: key } } }
  return runProcess({ store, root: dir, env: {}, clock: () => now, subjectId: 'default', process: 'habit', trigger: 'timer', bucket, handler, lease })
}

function addHabit(store, { id, cue, action, strength = 0.5, refs = [], state = 'active', guard = false, lastOutcome = null }) {
  store.upsertHabitPattern({ id, subjectId: 'default', cue, action, strength, useCount: 0, successCount: 0, failureCount: 0, correctedCount: 0, lastOutcome })
  store.updateHabitMeta(id, {
    subjectId: 'default',
    result: JSON.stringify({
      v: 1, paramsVersion: 'habit-v2', paramsHash: habitParamsHash(), context: { time_band: 'morning' }, contextKind: 'scene',
      evidenceRefs: refs, evidenceState: state, guardTouched: guard,
    }),
  })
}

test('failure outcome: *0.80, failure_count+1, clamp floor; unknown outcome rejected', (t) => {
  const row = applyHabitOutcome({ strength: 0.5, failure_count: 0 }, 'failure', { now: NOW })
  assert.equal(row.strength, 0.4)
  assert.equal(row.failure_count, 1)
  assert.equal(row.last_outcome, 'failure')
  assert.equal(row.last_outcome_at, NOW)
  assert.equal(row.use_count, 0)
  assert.equal(applyHabitOutcome({ strength: 0.05 }, 'failure', { now: NOW }).strength, 0.05)
  assert.equal(applyHabitOutcome({ strength: 0.95 }, 'success', { now: NOW }).strength, 0.95)

  const { store } = setup(t)
  assert.throws(
    () => habitHandler.apply({ store, op: { op: 'upsert_habit', outcome: 'bogus', habit_id: 'habit:x' } }),
    (error) => error.code === 'PROCESS_INVALID_OPS',
  )
})

test('default-on engine run writes the versioned sidecar; habits.enabled=false skips with habit_disabled', (t) => {
  const { dir, store } = setup(t)
  const baseline = runHabit({ dir, store, now: NOW, bucket: 'b1' })
  assert.equal(baseline.status, 'succeeded')
  seedCohort(store, { base: NOW + 1000 })
  const created = runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(created.status, 'succeeded')
  const row = store.db.prepare('SELECT * FROM habit_patterns').get()
  const sidecar = parseHabitSidecar(row.result)
  assert.equal(sidecar.v, 1)
  assert.equal(sidecar.paramsVersion, 'habit-v2')
  assert.equal(sidecar.paramsHash, habitParamsHash())
  assert.match(sidecar.paramsHash, /^[0-9a-f]{16}$/)
  assert.equal(sidecar.evidenceRefs.length, 3)
  assert.ok(sidecar.evidenceRefs.every((ref) => ref.startsWith('episode:')))
  assert.equal(sidecar.evidenceState, 'active')
  assert.equal(sidecar.guardTouched, false)
  assert.equal(typeof sidecar.context.time_band, 'string')
  assert.notEqual(habitParamsHash({ ...HABIT_LIMITS, maxCueShare: 0.30 }), habitParamsHash())

  const safe = habitRowSummary(row)
  assert.equal(safe.cue, '咖啡')
  assert.equal(safe.action, '散步')
  assert.equal(safe.evidenceCount, 3)
  assert.equal(safe.evidenceState, 'active')
  assert.deepEqual(Object.keys(safe.result).sort(), ['evidenceCount', 'lastOutcomeAt', 'outcome', 'v'])
  const text = JSON.stringify(safe)
  assert.equal(text.includes('episode:'), false, 'projection never exposes evidence refs')
  assert.equal(text.includes('evidenceRefs'), false)
  assert.equal(JSON.stringify(safe.result).includes('episode:'), false)

  // legacy / broken result values project as result:null, never guessed
  const legacy = habitRowSummary({ id: 'x', cue: '咖啡', action: '散步', strength: 0.5, result: '清醒' })
  assert.equal(legacy.result, null)
  assert.equal(legacy.evidenceState, 'active')
  assert.equal(legacy.cue, '咖啡')
  assert.equal(habitRowSummary({ id: 'y', cue: 'a', action: 'b', result: '{bad' }).result, null)

  // second layer off: 0 writes, skipped_disabled with reason habit_disabled
  writeUiSettings(dir, { habits: { enabled: false } })
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM habit_patterns').get().n
  const off = runHabit({ dir, store, now: NOW + DAY, bucket: 'b3' })
  assert.equal(off.skipped, 'skipped_disabled')
  assert.equal(off.error, 'habit_disabled')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM habit_patterns').get().n, before)
})

test('detachHabitEvidence: source deletion -> insufficient, guard -> guarded (priority), projection hides cue/action', (t) => {
  const { store } = setup(t)
  const id = habitId('default', '咖啡', '散步')
  for (const ep of ['e1', 'e2', 'e3']) seed(store, ep, '咖啡 内容', 'user', NOW + 4000, `t-${ep}`)
  addHabit(store, { id, cue: '咖啡', action: '散步', strength: 0.8, refs: ['episode:e1', 'episode:e2', 'episode:e3'] })
  // plain deletion of one source: 2 valid refs -> insufficient + cue/action hidden
  const one = store.deleteEpisode('e1')
  assert.equal(one, true)
  let row = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
  let sidecar = parseHabitSidecar(row.result)
  assert.deepEqual(sidecar.evidenceRefs, ['episode:e2', 'episode:e3'])
  assert.equal(sidecar.evidenceState, 'insufficient')
  assert.equal(sidecar.guardTouched, false)
  assert.equal(habitRowSummary(row).cue, null)
  assert.equal(habitRowSummary(row).action, null)
  assert.equal(habitRowSummary(row).evidenceState, 'insufficient')
  const detached = store.listAudit('default', 20).filter((a) => a.event === 'habit_evidence_detached')
  assert.ok(detached.length >= 1)
  assert.deepEqual(Object.keys(JSON.parse(detached[0].payload_json)).sort(), ['count', 'state'])

  // guard on a remaining ref: guarded wins over insufficient and hides cue/action
  store.setGuard({ subjectId: 'default', targetKind: 'episode', targetId: 'e2', policy: 'never_mention', confirmed: true })
  row = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
  sidecar = parseHabitSidecar(row.result)
  assert.equal(sidecar.guardTouched, true)
  assert.equal(sidecar.evidenceState, 'guarded')
  assert.equal(habitRowSummary(row).evidenceState, 'guarded')
  assert.equal(habitRowSummary(row).cue, null)
  // direct helper is pure DB read/write and reports counts only
  const direct = detachHabitEvidence(store.db, 'default', 'e3', { guard: true, now: NOW })
  assert.equal(direct.count, 1)
  assert.equal(direct.state, 'guarded')
})

test('guard excludes episodes from the habit window; extraction never uses guarded evidence', (t) => {
  const { store } = setup(t)
  seedCohort(store)
  seed(store, 'e-u0', '第二天咖啡', 'user', NOW + 200000, 't-extra')
  store.setGuard({ subjectId: 'default', targetKind: 'episode', targetId: 'e-u0', policy: 'never_mention', confirmed: true })
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.some((c) => c.episode_id === 'e-u0'), false)
})

test('guarded habit: plan and apply never auto-success (row unchanged, stays guarded, clear only)', (t) => {
  const { dir, store } = setup(t)
  const id = habitId('default', '咖啡', '散步')
  const baseline = runHabit({ dir, store, now: NOW, bucket: 'b1' })
  assert.equal(baseline.status, 'succeeded')
  addHabit(store, {
    id, cue: '咖啡', action: '散步', strength: 0.5,
    refs: ['episode:e1', 'episode:e2', 'episode:e3'], state: 'guarded', guard: true,
  })
  seed(store, 'g-u1', '咖啡 新的一天', 'user', NOW + 1000, 't-g1')
  seed(store, 'g-a1', '散步 去', 'assistant', NOW + 1400, 't-g1')
  const before = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
  const beforeSidecar = parseHabitSidecar(before.result)

  // plan: the new independent episode matches the cue/action but is skipped
  const run = runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  assert.equal(run.status, 'succeeded')
  const afterRun = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
  assert.equal(afterRun.strength, before.strength)
  assert.equal(afterRun.use_count, before.use_count)
  assert.equal(afterRun.success_count, before.success_count)
  assert.equal(afterRun.failure_count, before.failure_count)
  assert.equal(afterRun.corrected_count, before.corrected_count)
  assert.equal(afterRun.last_outcome, before.last_outcome)
  assert.equal(afterRun.updated_at, before.updated_at)
  const afterSidecar = parseHabitSidecar(afterRun.result)
  assert.deepEqual(afterSidecar.evidenceRefs, beforeSidecar.evidenceRefs)
  assert.equal(afterSidecar.evidenceState, 'guarded')
  assert.equal(afterSidecar.guardTouched, true)
  assert.equal(habitRowSummary(afterRun).evidenceState, 'guarded')
  assert.equal(habitRowSummary(afterRun).cue, null)

  // apply: even a directly supplied success/faded op leaves the row untouched
  for (const op of [
    { op: 'upsert_habit', habit_id: id, cue: '咖啡', action: '散步', outcome: 'success', episode_id: 'g-u1', evidence_refs: ['episode:g-u1'] },
    { op: 'upsert_habit', habit_id: id, cue: '咖啡', action: '散步', outcome: 'faded', episode_id: null, evidence_refs: ['habit:fade'] },
  ]) {
    habitHandler.apply({ store, op, now: NOW + 120000 })
    const after = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
    assert.equal(after.strength, before.strength)
    assert.equal(after.success_count, before.success_count)
    assert.equal(after.updated_at, before.updated_at)
    assert.deepEqual(parseHabitSidecar(after.result).evidenceRefs, beforeSidecar.evidenceRefs)
    assert.equal(parseHabitSidecar(after.result).evidenceState, 'guarded')
  }
})

test('API: /api/habits + /api/extras project safely; shadows placeholder; correct/delete audit only counts', async (t) => {
  const { dir, store } = setup(t)
  writeUiSettings(dir, { habits: { enabled: true } })
  const id = habitId('default', '咖啡', '散步')
  addHabit(store, { id, cue: '咖啡', action: '散步', strength: 0.8, refs: ['episode:e1', 'episode:e2', 'episode:e3'], lastOutcome: 'success' })
  const insufficientId = habitId('default', '旧触发', '旧做法')
  addHabit(store, { id: insufficientId, cue: '旧触发', action: '旧做法', strength: 0.3, refs: ['episode:e9'], state: 'insufficient' })
  const guardedId = habitId('default', '秘密', '做法')
  addHabit(store, { id: guardedId, cue: '秘密', action: '做法', strength: 0.5, refs: ['episode:g1', 'episode:g2', 'episode:g3'], state: 'guarded', guard: true })
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: TOKEN,
    ledgerPath, hwmPath,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const headers = { 'content-type': 'application/json', 'x-life-ui-token': TOKEN, origin: base }
  const call = async (path, payload) => {
    const init = { method: payload === undefined ? 'GET' : 'POST', headers }
    if (payload !== undefined) init.body = JSON.stringify(payload)
    const response = await fetch(`${base}${path}`, init)
    return { status: response.status, body: await response.json() }
  }
  try {
    const habits = await call('/api/habits')
    assert.equal(habits.status, 200)
    assert.equal(habits.body.ok, true)
    assert.equal(habits.body.readonly, true)
    assert.equal(habits.body.total, 3)
    const active = habits.body.items.find((item) => item.id === id)
    assert.equal(active.cue, '咖啡')
    assert.equal(active.evidenceCount, 3)
    assert.equal(habits.body.items.find((item) => item.id === insufficientId).cue, null)
    assert.equal(habits.body.items.find((item) => item.id === guardedId).cue, null)
    assert.equal(habits.body.items.find((item) => item.id === guardedId).evidenceState, 'guarded')
    const habitsText = JSON.stringify(habits.body)
    assert.equal(habitsText.includes('evidenceRefs'), false)
    assert.equal(habitsText.includes('episode:'), false)
    assert.equal(habitsText.includes('"result":"{'), false, 'raw sidecar never returned')

    const extras = await call('/api/extras')
    assert.equal(extras.status, 200)
    assert.equal(JSON.stringify(extras.body.habits).includes('evidenceRefs'), false)
    assert.equal(JSON.stringify(extras.body.habits).includes('episode:'), false)

    // FR-60 §3.2 settings bridge: GET exposes habits, POST toggles + audits once
    const settingsBefore = await call('/api/settings')
    assert.equal(settingsBefore.body.habits.enabled, true)
    const toggled = await call('/api/settings/habits', { enabled: false, acknowledgeNotice: true })
    assert.equal(toggled.status, 200)
    assert.equal(toggled.body.habits.enabled, false)
    assert.equal((await call('/api/settings')).body.habits.enabled, false)
    assert.equal((await call('/api/settings/habits', { enabled: true })).body.habits.enabled, true)
    const switchEvents = store.listAudit('default', 100).map((row) => row.event)
    assert.ok(switchEvents.includes('habits_switch_changed'))
    assert.equal(switchEvents.filter((event) => event === 'habits_notice_issued').length, 1)

    const shadows = await call('/api/habit-shadows')
    assert.equal(shadows.body.readonly, true)
    assert.equal(shadows.body.items.find((item) => item.label === '咖啡 → 散步') !== undefined, true)
    assert.equal(shadows.body.items.find((item) => item.label === '依据不足') !== undefined, true)
    assert.equal(shadows.body.items.find((item) => item.label === '受 guard 限制') !== undefined, true)
    assert.equal(JSON.stringify(shadows.body).includes('episode:'), false)
    assert.equal(JSON.stringify(shadows.body).includes('evidenceRefs'), false)

    // owner correction -> *0.70 + count-only audit
    const wrong = await call('/api/habits/correct', { id, kind: 'wrong' })
    assert.equal(wrong.status, 200)
    assert.equal(wrong.body.changed, true)
    assert.equal(wrong.body.strengthBefore, 0.8)
    assert.equal(wrong.body.strengthAfter, 0.56)
    // owner "did not happen" -> *0.80 + count-only audit
    const missed = await call('/api/habits/correct', { id, kind: 'missed' })
    assert.equal(missed.status, 200)
    assert.equal(missed.body.strengthAfter, 0.448)
    const bad = await call('/api/habits/correct', { id, kind: 'nope' })
    assert.equal(bad.status, 400)
    // guarded: server rejects corrections too (design §3.4: clear only)
    for (const kind of ['wrong', 'missed']) {
      const rejected = await call('/api/habits/correct', { id: guardedId, kind })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.body.ok, false)
    }
    const guardedRow = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(guardedId)
    assert.equal(guardedRow.strength, 0.5)
    assert.equal(guardedRow.corrected_count, 0)
    assert.equal(guardedRow.failure_count, 0)
    const rowAfter = store.db.prepare('SELECT * FROM habit_patterns WHERE id = ?').get(id)
    assert.equal(rowAfter.failure_count, 1)
    assert.equal(rowAfter.corrected_count, 1)

    // owner clear -> tombstone first + delete + count-only audit
    const cleared = await call('/api/habit/delete', { id })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.changed, true)
    assert.equal(store.db.prepare('SELECT 1 AS found FROM habit_patterns WHERE id = ?').get(id), undefined)
    const entries = readLedgerEntries({ ledgerPath, hwmPath: `${hwmPath}` })
    assert.equal(entries.some((entry) => entry.kind === 'tombstone' && entry.targets.includes(id)
      && entry.target_kind === 'habit' && entry.scope === 'habit_clear'), true)

    // every new audit row is count-only: no cue/action/evidenceRefs/episode id
    const audits = store.listAudit('default', 100)
    const events = ['habit_corrected', 'habit_failed', 'habit_cleared', 'write_gate_committed']
    const fresh = audits.filter((row) => events.includes(row.event))
    assert.ok(fresh.length >= 4)
    for (const row of fresh) {
      const payload = String(row.payload_json ?? '')
      for (const banned of ['evidenceRefs', 'episode:', '咖啡', '散步']) {
        assert.equal(payload.includes(banned), false, `${row.event} leaks ${banned}: ${payload}`)
      }
    }
    const extrasAfter = await call('/api/extras')
    assert.equal(JSON.stringify(extrasAfter.body.audit).includes('evidenceRefs'), false)
    assert.equal(JSON.stringify(extrasAfter.body.audit).includes('咖啡'), false)

    // no resurrection: re-importing the old row with the ledger tombstones skips it
    const imported = store.importSubject({
      subjectId: 'default',
      habitPatterns: [{ id, subject_id: 'default', cue: '咖啡', action: '散步', created_at: 1 }],
    }, { tombstones: entries })
    assert.equal(imported.skippedV5.habitPatterns, 1)
    assert.equal(store.db.prepare('SELECT 1 AS found FROM habit_patterns WHERE id = ?').get(id), undefined)
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
  }
})

test('observability habits: enabled/lastRun/noiseSkipped + safe item fields', (t) => {
  const { dir, store } = setup(t)
  runHabit({ dir, store, now: NOW, bucket: 'b1' })
  seedCohort(store, { base: NOW + 1000 })
  runHabit({ dir, store, now: NOW + 60 * 1000, bucket: 'b2' })
  const obs = computeObservability(store, { root: dir, now: NOW + 120 * 1000, subjectId: 'default', env: {} })
  assert.equal(obs.habits.enabled, true)
  assert.equal(obs.habits.readonly, true)
  assert.equal(obs.habits.total, 1)
  assert.equal(obs.habits.lastRun.status, 'succeeded')
  assert.equal(typeof obs.habits.noiseSkipped, 'number')
  const item = obs.habits.items[0]
  assert.equal(item.state, 'active')
  assert.equal(item.evidenceCount, 3)
  assert.equal(item.failureCount, 0)
  const text = JSON.stringify(obs.habits)
  assert.equal(text.includes('咖啡'), false)
  assert.equal(text.includes('episode:'), false)
  assert.equal(text.includes('evidenceRefs'), false)
  // the settings bridge exposes the second-layer switch (default true)
  const view = publicSettings(dir, { env: {} })
  assert.equal(view.habits.enabled, true)
  assert.equal(view.habits.noticeSeenAt, null)
})
