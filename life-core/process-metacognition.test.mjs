/**
 * v0.9 batch 3 — FR-32: metacognition process (counts in the receipt only;
 * one digit-free experience phrase on the `mid` layer; C-18).
 * Every case uses a temp database; no model, no egress.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import { impressionFor } from './trust-gate.mjs'
import {
  METACOG_LIMITS, METACOG_SOURCE, METACOG_MID_PER_DAY, METACOG_MID_MAX_CHARS,
  computeMetacogSignals, midExperiencePhrase, scanMetacogText, metacognitionHandler,
} from './process-metacognition.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-metacognition-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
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

function runMetacog({ dir, store, now = NOW, bucket = 'b1' }) {
  return runProcess({
    store, root: dir, env: {}, clock: () => now, subjectId: 'default',
    process: 'metacognition', trigger: 'timer', bucket, handler: metacognitionHandler, lease: fakeLease(),
  })
}

function addTrace(store, { id, turnId, injected = [], createdAt = NOW - 60_000, sessionId = 's1' }) {
  store.addRecallTrace({
    id, sessionId, turnId, injectedIds: injected, createdAt,
  })
}

function addCorrection(store, { id, episodeId, createdAt = NOW - 30_000, newContent = '新的说法。' }) {
  store.db.prepare(`INSERT INTO episode_corrections (id, episode_id, old_content, new_content, reason, corrected_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, episodeId, '旧的说法。', newContent, null, 'owner', createdAt)
}

function addEntry(store, { id, episodeId = 'e1', updatedAt = NOW - 50_000, status = 'active' }) {
  const createdAt = Math.min(updatedAt - 1000, NOW - 500_000)
  return store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content: `条目 ${id}`,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: episodeId }, { type: 'candidate', id: `cand:${id}` }]),
    status, created_at: createdAt, updated_at: updatedAt,
  })
}

function metacogRow(store) {
  const row = store.db.prepare("SELECT * FROM process_runs WHERE process = 'metacognition' ORDER BY started_at DESC, id DESC LIMIT 1").get()
  return row ? JSON.parse(row.output_json) : null
}

test('FR-32 constants, text scan (no digits/percent/personhood) and the three natural phrases', () => {
  assert.deepEqual({ ...METACOG_LIMITS }, { windowDays: 7, tracesPerRun: 200, signalsPerRun: 20, perDay: 6 })
  assert.equal(METACOG_SOURCE, 'process:metacognition')
  assert.equal(METACOG_MID_PER_DAY, 3)
  assert.equal(METACOG_MID_MAX_CHARS, 40)

  for (const text of ['纠错率 0.2', '有两成 20% 被纠正', '我成熟了', '我一定会记住', 'self_state_versions 里写着', '这是我的人生 layer']) {
    assert.equal(scanMetacogText(text).ok, false, `must reject: ${text}`)
  }
  for (const text of ['近来有几件事我记岔过，先别说得太满', '有些事我看到两种说法，先不急着下结论']) {
    assert.equal(scanMetacogText(text).ok, true, `must accept: ${text}`)
  }

  const misremembered = midExperiencePhrase({ injected: 10, corrected: 2, stale_claims: [], overclaim_flags: [], conflict_unresolved: 0 })
  assert.equal(misremembered, '近来有几件事我记岔过，先别说得太满')
  assert.ok(misremembered.length <= METACOG_MID_MAX_CHARS)
  assert.equal(/[0-9０-９%％]/.test(misremembered), false)
  assert.equal(midExperiencePhrase({ injected: 10, corrected: 0, stale_claims: [], overclaim_flags: [], conflict_unresolved: 0 }), null)
  assert.equal(midExperiencePhrase({ injected: 0, corrected: 0, stale_claims: [], overclaim_flags: [{ correction_id: 'c1' }], conflict_unresolved: 0 }), '近来有些话说得太满了，先留点余地')
  assert.equal(midExperiencePhrase({ injected: 0, corrected: 0, stale_claims: [], overclaim_flags: [], conflict_unresolved: 2 }), '有些事我看到两种说法，先不急着下结论')
  for (const phrase of [misremembered, '近来有些话说得太满了，先留点余地', '有些事我看到两种说法，先不急着下结论']) {
    assert.equal(scanMetacogText(phrase).ok, true)
  }
})

test('computeMetacogSignals: 10 injected / 2 corrected → correction_rate 0.2; stale_claims carry corrected:true; conflicts counted', (t) => {
  const { store } = setup(t)
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user',
    content: '旧的说法。', createdAt: NOW - 200_000, sourceId: null,
  })
  addTrace(store, { id: 'trace:1', turnId: 't1', injected: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'] })
  addCorrection(store, { id: 'c1', episodeId: 'e1', createdAt: NOW - 40_000 })
  addCorrection(store, { id: 'c2', episodeId: 'e1', createdAt: NOW - 20_000 })
  addEntry(store, { id: 'entry:stale', episodeId: 'e1', updatedAt: NOW - 100_000 })
  addEntry(store, { id: 'entry:confirmed', episodeId: 'e1', updatedAt: NOW - 5_000 })
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('rel:1', 'default', 'alice', '旧结论', '[]', NOW - 10_000, 2, 1, '存在不同说法，待确认', 2)

  const signals = computeMetacogSignals({ store, subjectId: 'default', now: NOW })
  assert.equal(signals.injected, 10)
  assert.equal(signals.corrected, 2)
  assert.equal(signals.correction_rate, 0.2)
  assert.equal(signals.conflict_unresolved, 1)

  const stale = signals.stale_claims.find((item) => item.entryId === 'entry:stale')
  assert.ok(stale, 'corrected and not re-confirmed entry is stale')
  assert.equal(stale.corrected, true)
  assert.equal(stale.reason, 'corrected_unconfirmed')
  assert.ok(stale.evidence_refs.includes('correction:c2'), 'latest correction is the evidence')
  assert.equal(signals.stale_claims.some((item) => item.entryId === 'entry:confirmed'), false, 're-confirmed entry is not stale')

  const flags = signals.overclaim_flags
  assert.equal(flags.length >= 2, true)
  assert.equal(flags[0].turn_id, 't1')
  assert.ok(flags[0].evidence_refs.some((ref) => ref.startsWith('correction:')))

  // The correction field is only passed through; trust-gate still grades a
  // corrected item as uncertain (and an uncorrected strong one as stable).
  const strong = {
    candidate: { source_kind: 'memory_entry', derivation: 'direct', semanticScore: 0.9, strength: 0.9 },
    source_kind: 'memory_entry', derivation: 'direct', semanticScore: 0.9, strength: 0.9,
  }
  assert.equal(impressionFor(strong).tier, 'stable')
  assert.equal(impressionFor({ ...strong, corrected: true }).tier, 'uncertain')
  assert.equal(impressionFor({ ...strong, corrected: stale.corrected }).tier, 'uncertain')
})

test('a run writes the receipt with correction_rate and one digit-free mid phrase; counts never enter the text', (t) => {
  const { dir, store } = setup(t)
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user',
    content: '旧的说法。', createdAt: NOW - 200_000, sourceId: null,
  })
  addTrace(store, { id: 'trace:1', turnId: 't1', injected: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10'] })
  addCorrection(store, { id: 'c1', episodeId: 'e1', createdAt: NOW - 40_000 })
  addCorrection(store, { id: 'c2', episodeId: 'e1', createdAt: NOW - 20_000 })
  addEntry(store, { id: 'entry:stale', episodeId: 'e1', updatedAt: NOW - 100_000 })

  const result = runMetacog({ dir, store, bucket: 'm1' })
  assert.equal(result.status, 'succeeded')
  assert.equal(result.outputCount, 1)

  const receipt = metacogRow(store)
  assert.equal(receipt.metacog_signals.correction_rate, 0.2)
  assert.equal(receipt.metacog_signals.injected, 10)
  assert.equal(receipt.metacog_signals.corrected, 2)
  assert.equal(receipt.metacog_signals.stale_claims.length, 1)
  assert.equal(receipt.mid_written, true)

  const mid = store.db.prepare("SELECT * FROM self_state_versions WHERE layer = 'mid' ORDER BY version").all()
  assert.equal(mid.length, 1)
  assert.equal(mid[0].version, 1)
  assert.equal(mid[0].source, METACOG_SOURCE)
  assert.equal(mid[0].text, '近来有几件事我记岔过，先别说得太满')
  assert.ok(mid[0].text.length <= 40)
  assert.equal(/[0-9０-９%％]/.test(mid[0].text), false, 'mid must not carry any count')
  assert.ok(JSON.parse(mid[0].evidence_refs_json).length > 0)
  const diff = JSON.parse(mid[0].diff_json)
  assert.deepEqual(diff.changed_facets, ['mid_experience'])
  assert.deepEqual(diff.evidence_refs, JSON.parse(mid[0].evidence_refs_json))

  // The stored receipt counts are the only place the numbers live; nothing
  // numeric is in the injected mid text.
  assert.equal(JSON.stringify(receipt.metacog_signals).includes('0.2'), true)
  assert.equal(/[0-9]/.test(mid[0].text), false)
})

test('no trace and no correction → skipped_no_work, no receipt, no version; a second run with no new input writes nothing', (t) => {
  const { dir, store } = setup(t)
  const empty = runMetacog({ dir, store, bucket: 'e1' })
  assert.equal(empty.skipped, 'skipped_no_work')
  assert.equal(store.count('process_runs'), 0)
  assert.equal(store.count('self_state_versions'), 0)

  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user',
    content: '旧的说法。', createdAt: NOW - 200_000, sourceId: null,
  })
  addTrace(store, { id: 'trace:1', turnId: 't1', injected: ['m1', 'm2'], createdAt: NOW - 60_000 })
  addCorrection(store, { id: 'c1', episodeId: 'e1', createdAt: NOW - 30_000 })
  addEntry(store, { id: 'entry:stale', episodeId: 'e1', updatedAt: NOW - 100_000 })
  const first = runMetacog({ dir, store, bucket: 'first' })
  assert.equal(first.status, 'succeeded')
  const versionsAfterFirst = store.count('self_state_versions')
  assert.equal(versionsAfterFirst, 1)

  const again = runMetacog({ dir, store, now: NOW + 300_000, bucket: 'second' })
  assert.equal(again.skipped, 'skipped_no_work')
  assert.equal(store.count('self_state_versions'), versionsAfterFirst)
  assert.equal(store.count('process_runs'), 1)
})

test('mid ceiling (3/day shared with FR-32) → skipped_rate_limit', (t) => {
  const { dir, store } = setup(t)
  for (let index = 0; index < METACOG_MID_PER_DAY; index += 1) {
    store.writeSelfState({ subjectId: 'default', layer: 'mid', text: `中层已写第${index}次。`, evidenceRefs: [`reflection:old${index}`] })
  }
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user',
    content: '旧的说法。', createdAt: NOW - 200_000, sourceId: null,
  })
  addTrace(store, { id: 'trace:1', turnId: 't1', injected: ['m1', 'm2'], createdAt: NOW - 60_000 })
  addCorrection(store, { id: 'c1', episodeId: 'e1', createdAt: NOW - 30_000 })
  const result = runMetacog({ dir, store })
  assert.equal(result.skipped, 'skipped_rate_limit')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM self_state_versions WHERE layer = 'mid'").get().n, 3)
})

test('daily run ceiling: the 7th metacognition run in one day is skipped_rate_limit (perDay 6)', (t) => {
  const { dir, store } = setup(t)
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user',
    content: '旧的说法。', createdAt: NOW - 200_000, sourceId: null,
  })
  addCorrection(store, { id: 'c1', episodeId: 'e1', createdAt: NOW - 30_000 })
  for (let index = 0; index < 6; index += 1) {
    const now = NOW + index * 1000
    addTrace(store, { id: `trace:${index}`, turnId: `t${index}`, injected: ['m1'], createdAt: now - 500 })
    const result = runMetacog({ dir, store, now, bucket: `b${index}` })
    assert.equal(result.status, 'succeeded', `run ${index}`)
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM process_runs WHERE process = 'metacognition'").get().n, 6)
  addTrace(store, { id: 'trace:final', turnId: 'tfinal', injected: ['m1'], createdAt: NOW + 7000 })
  const seventh = runMetacog({ dir, store, now: NOW + 8000, bucket: 'b7' })
  assert.equal(seventh.skipped, 'skipped_rate_limit')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM process_runs WHERE process = 'metacognition'").get().n, 6)
})

test('conflict-only signals still produce the digit-free conflict phrase with relationship evidence', (t) => {
  const { dir, store } = setup(t)
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('rel:2', 'default', 'bob', '旧结论', '[]', NOW - 10_000, 2, 1, '存在不同说法，待确认', 2)
  const result = runMetacog({ dir, store })
  assert.equal(result.status, 'succeeded')
  const mid = store.db.prepare("SELECT * FROM self_state_versions WHERE layer = 'mid'").all()
  assert.equal(mid.length, 1)
  assert.equal(mid[0].text, '有些事我看到两种说法，先不急着下结论')
  assert.deepEqual(JSON.parse(mid[0].evidence_refs_json), ['relationship:rel:2'])
  const receipt = metacogRow(store)
  assert.equal(receipt.metacog_signals.conflict_unresolved, 1)
  assert.equal(receipt.metacog_signals.correction_rate, null, '0 injected → null rate')
})

test('signal caps: <=200 traces scanned, <=20 signal array entries, >=0 correction_rate edge', (t) => {
  const { store } = setup(t)
  for (let index = 0; index < 205; index += 1) {
    addTrace(store, { id: `trace:${index}`, turnId: `t${index}`, injected: ['m1'], createdAt: NOW - 10_000 - index })
  }
  const tracesOnly = computeMetacogSignals({ store, subjectId: 'default', now: NOW })
  assert.equal(tracesOnly.injected, 200, 'only tracesPerRun=200 traces are scanned')
  assert.equal(tracesOnly.correction_rate, 0, '0 corrected / 200 injected → 0')
  assert.equal(midExperiencePhrase(tracesOnly), null, 'no correction → no phrase')

  // 25 stale entries + 25 corrections → the array caps at signalsPerRun=20.
  const capped = setup(t)
  for (let index = 0; index < 25; index += 1) {
    capped.store.appendEpisode({
      id: `e${index}`, subjectId: 'default', sessionId: 's1', turnId: null, kind: 'message', role: 'user',
      content: '旧的说法。', createdAt: NOW - 300_000 - index, sourceId: null,
    })
    addCorrection(capped.store, { id: `c${index}`, episodeId: `e${index}`, createdAt: NOW - 100_000 - index })
    addEntry(capped.store, { id: `entry:${index}`, episodeId: `e${index}`, updatedAt: NOW - 200_000 - index })
  }
  const signals = computeMetacogSignals({ store: capped.store, subjectId: 'default', now: NOW })
  assert.equal(signals.stale_claims.length, 20)
  assert.ok(signals.stale_claims.length + signals.overclaim_flags.length <= 20)
  assert.equal(signals.corrected, 25)
})
