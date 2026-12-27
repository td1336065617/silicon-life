/**
 * v0.9 batch 2 — FR-30 affect evaluation (C-16/C-18 fast layer; NFR-15).
 * Every case uses a temp database; no model, no egress surface change.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import {
  SENTIMENT_VOCAB_VERSION, SENTIMENT_KINDS, SENTIMENT_VOCAB, SENTIMENT_RULES,
  countVocabHits, detectStructuralSignals, scoreSentiment, affectLeaderLine, affectIntensityAt,
  scanAttribution, scanInferenceText, sentimentHandler, affectMarkerId,
} from './process-sentiment.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const HOUR = 3_600_000

function setup(t, { enable = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-sentiment-'))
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

function seedEpisode(store, { id, content, role = 'user', createdAt = NOW - 1000, sessionId = 's1', turnId = 't1' }) {
  store.appendEpisode({
    id, subjectId: 'default', sessionId, turnId, kind: 'message', role,
    content, createdAt, sourceId: null,
  })
}

function runSentiment({ dir, store, now = NOW, bucket = 'b1', lease = fakeLease() }) {
  return runProcess({
    store, root: dir, env: {}, clock: () => now, subjectId: 'default',
    process: 'sentiment', trigger: 'timer', bucket, handler: sentimentHandler, lease,
  })
}

function markers(store) {
  return store.db.prepare('SELECT * FROM affect_markers ORDER BY created_at, id').all()
}

function fastStates(store) {
  return store.db.prepare("SELECT * FROM self_state_versions WHERE layer = 'fast' ORDER BY version").all()
}

test('sentiment-v1: frozen kinds/vocabulary, countVocabHits, attribution/inference scans', () => {
  assert.equal(SENTIMENT_VOCAB_VERSION, 'sentiment-v1')
  assert.deepEqual([...SENTIMENT_KINDS], ['warmth', 'frustration', 'worry', 'relief', 'uncertain'])
  for (const kind of SENTIMENT_KINDS) {
    assert.ok(Array.isArray(SENTIMENT_VOCAB[kind]) && SENTIMENT_VOCAB[kind].length > 0)
  }
  assert.equal(Object.isFrozen(SENTIMENT_VOCAB), true)
  assert.equal(Object.isFrozen(SENTIMENT_VOCAB.frustration), true)
  assert.deepEqual({ ...SENTIMENT_RULES }, {
    minVocabHits: 2, minIntensityToInject: 0.3, halfLifeHours: 12,
    injectMaxAgeHours: 24, expireHours: 24, fastPerDay: 12,
  })

  const two = countVocabHits('真是烦死了，有点生气')
  assert.ok(two.total >= 2)
  assert.ok(two.byKind.frustration >= 2)
  assert.equal(countVocabHits('今天吃了面条').total, 0)

  assert.equal(scanAttribution('你让我生气').ok, false)
  assert.deepEqual(scanAttribution('你让我生气').issues.map((i) => i.code), ['sentiment_attribution'])
  assert.equal(scanAttribution('刚才那件事没说完').ok, true)
  assert.equal(scanAttribution('都怪你，才变成这样').ok, false)
  assert.equal(scanInferenceText('用户是敏感型人格').ok, false)
  assert.equal(scanInferenceText('可能是抑郁症').ok, false)
  assert.equal(scanInferenceText('刚才那件事没说完').ok, true)
  assert.equal(scanInferenceText('self_state_versions 里写着').ok, false)
})

test('scoreSentiment: one word alone never produces a marker; structural >=1 or vocab >=2; no evidence -> null', () => {
  // One frustration word, no structural signal -> no marker.
  assert.equal(scoreSentiment({ text: '真烦', episodeId: 'e1' }), null)
  // Two vocabulary hits in the same message -> frustration marker.
  const twoWords = scoreSentiment({ text: '烦死了，真烦，真生气', episodeId: 'e1' })
  assert.ok(twoWords)
  assert.equal(twoWords.kind, 'frustration')
  assert.equal(twoWords.intensity, 0.35)
  assert.ok(twoWords.intensity > 0)
  assert.deepEqual(twoWords.evidence_refs, ['episode:e1'])
  assert.ok(twoWords.cause_summary.length <= 40)
  assert.equal(scanAttribution(twoWords.cause_summary).ok, true)
  assert.equal(scanInferenceText(twoWords.cause_summary).ok, true)
  assert.ok(!twoWords.cause_summary.includes('你'))

  // No evidence refs at all -> rejected (no marker), even with strong text.
  assert.equal(scoreSentiment({ text: '烦死了，真烦' }), null)

  // One structural signal is enough even with zero vocabulary hits.
  const corrected = scoreSentiment({
    text: '今天去公园了', episodeId: 'e2', corrections: [{ id: 'c1', episode_id: 'e2', new_content: '今天去公园了' }],
  })
  assert.ok(corrected)
  assert.deepEqual(corrected.structural.map((s) => s.type), ['user_correction'])
  assert.ok(corrected.evidence_refs.includes('correction:c1'))
  assert.ok(corrected.evidence_refs.includes('episode:e2'))
  assert.equal(corrected.intensity, 0.5)
  assert.ok(corrected.cause_summary.length <= 40)
  assert.equal(scanAttribution(corrected.cause_summary).ok, true)

  // Structural + vocabulary raises intensity, capped at 0.9.
  const many = scoreSentiment({
    text: '不对，烦死了，真生气，无语，受不了', episodeId: 'e3',
    corrections: [{ id: 'c2' }, { id: 'c3' }],
  })
  assert.ok(many.intensity <= 0.9 && many.intensity > 0.5)
  assert.equal(many.kind, 'frustration')
})

test('detectStructuralSignals: correction, overdue promise, explicit negation, three short replies', () => {
  const corrections = detectStructuralSignals({ text: '', corrections: [{ id: 'c1', episode_id: 'e1' }] })
  assert.equal(corrections[0].type, 'user_correction')
  assert.deepEqual(corrections[0].refs, ['correction:c1', 'episode:e1'])

  const overdue = detectStructuralSignals({ text: '', overdue: [{ id: 'p1' }] })
  assert.equal(overdue[0].type, 'promise_overdue')
  assert.deepEqual(overdue[0].refs, ['prospective:p1'])

  const negation = detectStructuralSignals({ text: '不对，你记错了', episodeId: 'e1' })
  assert.equal(negation[0].type, 'explicit_negation')

  const shortReplies = detectStructuralSignals({ text: '嗯', episodeId: 'e3', shortReplies: ['e1', 'e2', 'e3'] })
  assert.equal(shortReplies[0].type, 'short_replies_3')
  assert.deepEqual(shortReplies[0].refs, ['episode:e1', 'episode:e2', 'episode:e3'])
})

test('turn/end queued episode with two frustration words -> one marker + fast self-state version', (t) => {
  const { dir, store } = setup(t)
  seedEpisode(store, { id: 'e1', content: '烦死了，真烦，真生气' })
  store.enqueueProcessItem({
    process: 'sentiment', subjectId: 'default', itemKey: 'ep:e1',
    payload: { episodeId: 'e1' }, dueAt: NOW - 1000, now: NOW - 2000,
  })

  const result = runSentiment({ dir, store })
  assert.equal(result.status, 'succeeded')
  assert.equal(result.recorded, true)
  assert.equal(result.receipt.receipt.markers, 1)
  assert.equal(result.receipt.receipt.kind, 'frustration')

  const rows = markers(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'frustration')
  assert.ok(Number(rows[0].intensity) > 0)
  assert.ok(rows[0].cause_summary.length <= 40)
  assert.equal(scanAttribution(rows[0].cause_summary).ok, true)
  assert.equal(scanInferenceText(rows[0].cause_summary).ok, true)
  assert.deepEqual(JSON.parse(rows[0].evidence_refs_json), ['episode:e1'])
  assert.equal(rows[0].expires_at, NOW + SENTIMENT_RULES.expireHours * HOUR)

  const states = fastStates(store)
  assert.equal(states.length, 1)
  assert.equal(states[0].layer, 'fast')
  assert.equal(states[0].source, 'process:sentiment')
  assert.equal(states[0].expires_at, NOW + 24 * HOUR)
  assert.ok(states[0].text.length <= 40)
  assert.ok(JSON.parse(states[0].evidence_refs_json).length >= 1)
  assert.equal(JSON.parse(states[0].diff_json).layer, 'fast')

  // Same run key again -> duplicate, no new rows and no extra marker.
  const again = runSentiment({ dir, store })
  assert.equal(again.duplicate, true)
  assert.equal(markers(store).length, 1)
  assert.equal(fastStates(store).length, 1)
})

test('tick backfill: baseline run then a later episode is picked up without a queue item', (t) => {
  const { dir, store } = setup(t)
  const first = runSentiment({ dir, store, bucket: 'b1' })
  assert.equal(first.status, 'succeeded')
  assert.equal(first.receipt.receipt.baseline, true)

  seedEpisode(store, { id: 'e2', content: '谢谢，真贴心', createdAt: NOW + 1000 })
  const second = runSentiment({ dir, store, now: NOW + 2000, bucket: 'b2' })
  assert.equal(second.status, 'succeeded')
  assert.equal(second.receipt.receipt.markers, 1)
  assert.equal(second.receipt.receipt.kind, 'warmth')
  const rows = markers(store)
  assert.equal(rows.length, 1)
  assert.deepEqual(JSON.parse(rows[0].evidence_refs_json), ['episode:e2'])
})

test('correction produces a structural user_correction marker; overdue promise and short replies too', (t) => {
  const { dir, store } = setup(t)
  seedEpisode(store, { id: 'e1', content: '今天去公园了' })
  store.correctEpisode('e1', '今天没去公园，在家')
  const corrected = runSentiment({ dir, store })
  assert.equal(corrected.status, 'succeeded')
  const rows = markers(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'uncertain')
  assert.ok(Math.abs(Number(rows[0].intensity) - 0.5) < 1e-9)
  const refs = JSON.parse(rows[0].evidence_refs_json)
  assert.ok(refs.some((ref) => ref.startsWith('correction:')))
  assert.ok(refs.includes('episode:e1'))

  // Overdue promise: its own structural signal and prospective evidence.
  const f2 = setup(t)
  const store2 = f2.store
  const dir2 = f2.dir
  store2.addProspective({
    id: 'p1', subjectId: 'default', content: '说好一起吃饭', dueAt: NOW - HOUR,
    trigger: { type: 'time', args: { at: NOW - HOUR } }, createdAt: NOW - 2 * HOUR, status: 'active',
  })
  const overdueRun = runSentiment({ dir: dir2, store: store2 })
  assert.equal(overdueRun.status, 'succeeded')
  const overdueRows = markers(store2)
  assert.equal(overdueRows.length, 1)
  assert.ok(overdueRows[0].kind === 'worry' || overdueRows[0].kind === 'uncertain')
  assert.deepEqual(JSON.parse(overdueRows[0].evidence_refs_json), ['prospective:p1'])

  // Three consecutive short user replies.
  const f3 = setup(t)
  const store3 = f3.store
  const dir3 = f3.dir
  seedEpisode(store3, { id: 's1', content: '嗯', createdAt: NOW - 3000 })
  seedEpisode(store3, { id: 's2', content: '哦', createdAt: NOW - 2000 })
  seedEpisode(store3, { id: 's3', content: '好', createdAt: NOW - 1000 })
  const shortRun = runSentiment({ dir: dir3, store: store3 })
  assert.equal(shortRun.status, 'succeeded')
  const shortRows = markers(store3)
  assert.equal(shortRows.length, 1)
  assert.ok(JSON.parse(shortRows[0].evidence_refs_json).length >= 3)
})

test('decay/injection: intensity × 0.5^(age/12); 0.4 at 10h is below 0.3 and >24h never injects', (t) => {
  const { store } = setup(t)
  store.addAffectMarker({ id: 'a-low', subjectId: 'default', kind: 'frustration', intensity: 0.4, causeSummary: '旧事', evidenceRefs: ['episode:e1'], createdAt: NOW - 10 * HOUR, expiresAt: NOW + 14 * HOUR })
  assert.equal(affectLeaderLine({ store, subjectId: 'default', now: NOW }), null)
  const live = affectIntensityAt({ intensity: 0.4, created_at: NOW - 10 * HOUR, half_life_hours: 12 }, NOW)
  assert.ok(Math.abs(live.intensity - 0.4 * Math.pow(0.5, 10 / 12)) < 1e-9)
  assert.ok(live.intensity < SENTIMENT_RULES.minIntensityToInject)

  store.addAffectMarker({ id: 'a-high', subjectId: 'default', kind: 'worry', intensity: 0.8, causeSummary: '还在等', evidenceRefs: ['episode:e2'], createdAt: NOW - 10 * HOUR, expiresAt: NOW + 14 * HOUR })
  const line = affectLeaderLine({ store, subjectId: 'default', now: NOW })
  assert.ok(line)
  assert.equal(line.markerId, 'a-high')
  assert.ok(Math.abs(line.intensity - 0.8 * Math.pow(0.5, 10 / 12)) < 1e-9)
  assert.ok(line.intensity >= 0.3)
  assert.ok(line.text.startsWith('此刻我有点'))
  assert.ok(line.text.length <= 40)

  // 25h old, still active in the table, must never inject.
  store.addAffectMarker({ id: 'a-old', subjectId: 'default', kind: 'warmth', intensity: 0.9, causeSummary: '很久了', evidenceRefs: ['episode:e3'], createdAt: NOW - 25 * HOUR, expiresAt: NOW + 3 * HOUR })
  const afterOld = affectLeaderLine({ store, subjectId: 'default', now: NOW })
  assert.equal(afterOld.markerId, 'a-high')
  const onlyOld = setup(t).store
  onlyOld.addAffectMarker({ id: 'a-only-old', subjectId: 'default', kind: 'warmth', intensity: 0.9, causeSummary: '很久了', evidenceRefs: ['episode:e3'], createdAt: NOW - 25 * HOUR, expiresAt: NOW + 3 * HOUR })
  assert.equal(affectLeaderLine({ store: onlyOld, subjectId: 'default', now: NOW }), null)
})

test('expired markers are marked expired by the next run; daily sentiment cap is 24', (t) => {
  const { dir, store } = setup(t)
  store.addAffectMarker({ id: 'a-exp', subjectId: 'default', kind: 'warmth', intensity: 0.5, causeSummary: '旧事', evidenceRefs: ['episode:e0'], createdAt: NOW - 25 * HOUR, expiresAt: NOW - HOUR })
  const first = runSentiment({ dir, store, bucket: 'b1' })
  assert.equal(first.status, 'succeeded')
  assert.equal(first.receipt.receipt.expired, 1)
  assert.equal(store.db.prepare('SELECT state FROM affect_markers WHERE id = ?').get('a-exp').state, 'expired')

  // 24 runs already started today -> skipped_rate_limit with zero new rows.
  const f2 = setup(t)
  const store2 = f2.store
  const dir2 = f2.dir
  for (let i = 0; i < 24; i += 1) {
    store2.db.prepare(`INSERT INTO process_runs (id, run_key, process, subject_id, trigger, epoch, status,
      input_count, input_json, output_count, output_json, gates_json, lease_epoch, attempts, started_at)
      VALUES (?, ?, 'sentiment', 'default', 'timer', 1, 'succeeded', 0, '{}', 0, '{}', '{}', 1, 1, ?)`)
      .run(`process_run:cap-${i}`, `sentiment:default:2026-12-25:cap:${i}`, NOW - 1000)
  }
  seedEpisode(store2, { id: 'e1', content: '烦死了，真生气' })
  store2.enqueueProcessItem({ process: 'sentiment', subjectId: 'default', itemKey: 'ep:e1', payload: { episodeId: 'e1' }, dueAt: NOW - 1000, now: NOW - 2000 })
  const capped = runSentiment({ dir: dir2, store: store2, bucket: 'b24' })
  assert.equal(capped.recorded, false)
  assert.equal(capped.skipped, 'skipped_rate_limit')
  assert.equal(markers(store2).length, 0)
})

test('no switch -> skipped_disabled and zero writes; op evidence requirement holds', (t) => {
  const { dir, store } = setup(t, { enable: false })
  seedEpisode(store, { id: 'e1', content: '烦死了，真生气' })
  const before = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get().n
  const result = runSentiment({ dir, store })
  assert.equal(result.skipped, 'skipped_disabled')
  assert.equal(markers(store).length, 0)
  assert.equal(fastStates(store).length, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get().n, before)

  // The deterministic marker id is per subject/kind/evidence/hour.
  const id1 = affectMarkerId({ subjectId: 'default', kind: 'warmth', evidenceRefs: ['episode:e1'], now: NOW })
  const id2 = affectMarkerId({ subjectId: 'default', kind: 'warmth', evidenceRefs: ['episode:e1'], now: NOW + 1000 })
  const id3 = affectMarkerId({ subjectId: 'default', kind: 'warmth', evidenceRefs: ['episode:e1'], now: NOW + HOUR })
  assert.equal(id1, id2)
  assert.notEqual(id1, id3)
  assert.ok(sentimentHandler.ops.includes('upsert_affect'))
  assert.ok(sentimentHandler.ops.includes('write_self_state'))
  assert.ok(sentimentHandler.ops.includes('expire_affect'))
})
