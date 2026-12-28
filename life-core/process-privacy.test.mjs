/**
 * v0.9 batch 6 — FR-39 sensitive inference privacy (NFR-16/17).
 * Temp databases + temp ledgers only; no model, no egress surface change.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { Ledger } from './ledger.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import {
  writeProcessSwitches, readProcessSwitches, markProcessesNoticeSeen, processGate,
} from './process-runner.mjs'
import {
  affectHandle, inferenceTermsFound, inferenceStatus, latestPurgeAt,
  deleteAffect, deleteEvidence, deleteRelationship, purgeInferences,
  INFERENCE_TABLES, INFERENCE_SENSITIVE_TERMS,
} from './process-privacy.mjs'
import { listRelationshipCards } from './relationship-service.mjs'
import { SURFACES, COVERAGE_MATRIX } from './egress-coverage.mjs'
import { createLifeUiServer } from './ui.mjs'
import { assembleProcessModelSummary, buildProcessModelPrompt } from './process-model-call.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const DAY = 24 * 3600 * 1000
const UNAUTH = { allowUnauthenticated: true }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-privacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  return { dir, store, ledgerPath, hwmPath }
}

function seedAll(store) {
  store.db.prepare(`INSERT INTO relationships
    (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES ('rel:default:alice', 'default', 'alice', '和 alice 相处轻松', ?, ?, 2, 0, NULL, 3)`).run(
    JSON.stringify(['episode:e1#h1', 'episode:e2#h2']), NOW - 1000)
  store.addRelationshipEvidence({
    id: 'relev:1', subjectId: 'default', relationshipId: 'rel:default:alice',
    evidenceKind: 'episode_mention', evidenceRef: 'episode:e1#h1', sourceKey: 'episode:e1',
    polarity: 'support', excerptHash: 'hash1', observedAt: NOW - 2000, createdAt: NOW - 2000,
  })
  store.addRelationshipEvidence({
    id: 'relev:2', subjectId: 'default', relationshipId: 'rel:default:alice',
    evidenceKind: 'episode_mention', evidenceRef: 'episode:e2#h2', sourceKey: 'episode:e2',
    polarity: 'support', excerptHash: 'hash2', observedAt: NOW - 1000, createdAt: NOW - 1000,
  })
  store.addAffectMarker({
    id: 'affect:1', subjectId: 'default', kind: 'warmth', intensity: 0.6,
    causeSummary: '对方回复变短', evidenceRefs: ['episode:e1#h1'], state: 'active',
    createdAt: NOW - 500, expiresAt: NOW + DAY,
  })
  store.addHabitPattern({
    id: 'habit:1', subjectId: 'default', cue: '晚上', action: '先安静一会儿',
    createdAt: NOW - 500,
  })
  store.db.prepare(`INSERT INTO process_runs
    (id, run_key, process, subject_id, trigger, epoch, status, input_count, output_count, gates_json, started_at, finished_at)
    VALUES ('process_run:r1', 'r1', 'sentiment', 'default', 'timer', 1, 'succeeded', 1, 1, '{}', ?, ?)`).run(NOW - 400, NOW - 300)
  store.enqueueProcessItem({ process: 'sentiment', subjectId: 'default', itemKey: 'ep:e1', payload: { episodeId: 'e1' }, dueAt: NOW, now: NOW })
  store.db.prepare(`INSERT OR IGNORE INTO process_state
    (process, subject_id, cursor_json, last_run_at, last_status, consecutive_failures, paused, updated_at)
    VALUES ('sentiment', 'default', '{}', ?, 'succeeded', 0, 0, ?)`).run(NOW - 300, NOW - 300)
  store.writeSelfState({
    subjectId: 'default', layer: 'narrative', text: '我最近在学着把话说慢一点。',
    evidenceRefs: [], createdAt: NOW - 5000,
  })
  store.writeSelfState({
    subjectId: 'default', layer: 'slow', text: '我和 alice 的相处让我更放松。',
    evidenceRefs: ['episode:e1'], source: 'narrative', createdAt: NOW - 4000,
  })
  store.writeSelfState({
    subjectId: 'default', layer: 'mid', text: '这周我把一件事做完了。',
    evidenceRefs: ['episode:e1'], source: 'narrative', createdAt: NOW - 3000,
  })
  store.writeSelfState({
    subjectId: 'default', layer: 'fast', text: '此刻有点松了一口气。',
    evidenceRefs: ['episode:e2'], source: 'sentiment', createdAt: NOW - 2000, expiresAt: NOW + DAY,
  })
}

function counts(store) {
  const out = {}
  for (const table of ['affect_markers', 'relationship_evidence', 'process_runs', 'process_queue', 'process_state', 'habit_patterns']) {
    out[table] = store.count(table)
  }
  out.relationships = store.count('relationships')
  out.self_state_versions = store.count('self_state_versions')
  return out
}

test('FR-39 defaults: all switches 0; unread notice -> skipped_notice with 0 rows; stop-write leaves existing rows untouched', (t) => {
  const { dir, store } = setup(t)
  // Defaults (no file, no env): every switch is off.
  const defaults = readProcessSwitches({ root: dir, env: {} })
  assert.equal(defaults.processes, false)
  assert.equal(defaults.heartbeat, false)
  assert.equal(defaults.usedWriteback, false)
  assert.equal(processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW }).skipped, 'skipped_disabled')

  // Env says enabled but the owner never saw the notice -> skipped_notice.
  const envOn = { LIFE_PROCESSES_ENABLED: '1', LIFE_HEARTBEAT_ENABLED: '1' }
  assert.equal(readProcessSwitches({ root: dir, env: envOn }).processes, true)
  assert.equal(processGate({ store, root: dir, env: envOn, process: 'relationship', now: NOW }).skipped, 'skipped_notice')
  assert.deepEqual(counts(store), {
    affect_markers: 0, relationship_evidence: 0, process_runs: 0, process_queue: 0, process_state: 0,
    habit_patterns: 0, relationships: 0, self_state_versions: 0,
  }, 'unread notice writes 0 rows')

  // Notice seen but processes still off -> skipped_disabled.
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  assert.equal(processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW }).skipped, 'skipped_disabled')

  // Owner enables via the file: the gate allows on the next call (hot read,
  // no restart), then disabling immediately stops new work while existing
  // rows stay exactly as they were.
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  seedAll(store)
  assert.equal(processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW }).allowed, true)
  const before = counts(store)
  writeProcessSwitches(dir, { processes: false }, { now: NOW })
  assert.equal(readProcessSwitches({ root: dir, env: {} }).processes, false)
  assert.equal(readProcessSwitches({ root: dir, env: {} }).heartbeat, false, 'heartbeat is derived from processes')
  assert.equal(processGate({ store, root: dir, env: {}, process: 'sentiment', now: NOW }).skipped, 'skipped_disabled')
  assert.deepEqual(counts(store), before, 'stopping writes never retracts already written rows')
})

test('FR-39 purge requires C-08, tombstones first, clears all inference rows, blanks relationships with version+1 diff, keeps narrative, audits', (t) => {
  const { dir, store, ledgerPath, hwmPath } = setup(t)
  seedAll(store)
  const beforeRel = store.db.prepare("SELECT * FROM relationships WHERE id = 'rel:default:alice'").get()
  const narrativeBefore = store.db.prepare("SELECT * FROM self_state_versions WHERE layer = 'narrative'").get()
  assert.ok(narrativeBefore)
  const layerIds = store.db.prepare("SELECT id FROM self_state_versions WHERE layer IN ('slow','mid','fast')").all().map((row) => row.id)

  // C-08: without a governance validator nothing is deleted.
  assert.throws(
    () => purgeInferences({ store, subjectId: 'default', ledger: { ledgerPath, hwmPath }, now: NOW }),
    (error) => error?.code === 'DELETE_AUTHORIZATION_REQUIRED',
  )
  const untouched = counts(store)
  assert.ok(untouched.affect_markers > 0 && untouched.relationship_evidence > 0, 'refused purge deletes nothing')

  const result = purgeInferences({
    store, subjectId: 'default', actor: 'owner', authorization: UNAUTH,
    ledger: { ledgerPath, hwmPath }, now: NOW,
  })
  assert.equal(result.ok, true)
  assert.equal(result.purgeAt, NOW)
  const after = counts(store)
  for (const table of ['affect_markers', 'relationship_evidence', 'process_runs', 'process_queue', 'process_state', 'habit_patterns']) {
    assert.equal(after[table], 0, `${table} must be empty after purge`)
  }
  assert.equal(after.relationships, 1, 'relationship rows stay (summary blanked)')
  assert.equal(after.self_state_versions, 1, 'only narrative survives')

  const rel = store.db.prepare("SELECT * FROM relationships WHERE id = 'rel:default:alice'").get()
  assert.equal(rel.summary, '')
  assert.equal(rel.evidence_count, 0)
  assert.equal(rel.review_needed, 0)
  assert.equal(rel.review_note, '已清除')
  assert.equal(rel.version, Number(beforeRel.version) + 1)
  assert.equal(rel.evidence_refs_json, '[]')
  const relDiffs = store.listStateVersions('rel:default:alice')
  const purgeDiff = relDiffs.find((row) => JSON.parse(row.diff_json).reason === 'processes_purge')
  assert.ok(purgeDiff, 'the relationship version row is kept as a state_versions diff')
  // v0.9 audit fix: old summary text must never remain in diff_json; the row
  // and its audit trail stay, the text is replaced by a clear marker.
  assert.equal(JSON.parse(purgeDiff.diff_json).before.summary, '[已清除]')
  assert.equal(purgeDiff.diff_json.includes(beforeRel.summary), false, 'old summary text must not remain')
  assert.equal(JSON.parse(purgeDiff.diff_json).after.summary, '')
  for (const id of layerIds) {
    const rows = store.listStateVersions(id)
    assert.ok(rows.some((row) => JSON.parse(row.diff_json).reason === 'processes_purge' && JSON.parse(row.diff_json).after === null),
      'slow/mid/fast rows are tombstoned with a diff')
  }
  const narrative = store.db.prepare("SELECT * FROM self_state_versions WHERE layer = 'narrative'").get()
  assert.equal(narrative.id, narrativeBefore.id)
  assert.equal(narrative.text, narrativeBefore.text)

  // Audit + tombstone/HWM receipt.
  const audit = store.db.prepare("SELECT * FROM audit_log WHERE event = 'inferences_purged'").get()
  assert.ok(audit)
  assert.equal(JSON.parse(audit.payload_json).purge_at, NOW)
  assert.equal(JSON.parse(audit.payload_json).by, 'owner')
  const events = readLedgerEntries({ ledgerPath, hwmPath })
  const tomb = events.find((event) => event.scope === 'process_purge')
  assert.ok(tomb, 'tombstone written before the purge')
  assert.equal(tomb.kind, 'tombstone')
  assert.equal(tomb.target_ref, 'processes:purge')
  assert.equal(tomb.subject_id, 'default')
  assert.ok(Array.isArray(tomb.targets) && tomb.targets.includes('rel:default:alice'))
  assert.ok(Number(readFileSync(hwmPath, 'utf8').trim()) >= 1, 'HWM advanced')
  assert.equal(latestPurgeAt(store), NOW)
})

test('FR-39 purge is not undone by importing an old package (purgeBefore) and inferenceStatus stays text-free', (t) => {
  const { dir, store, ledgerPath, hwmPath } = setup(t)
  seedAll(store)
  const exported = store.exportSubject('default')
  const purge = purgeInferences({
    store, subjectId: 'default', actor: 'owner', authorization: UNAUTH,
    ledger: { ledgerPath, hwmPath }, now: NOW,
  })

  // Same store: re-importing the old export with the purge watermark adds 0
  // inference rows back.
  const reimport = store.importSubject(exported, { purgeBefore: purge.purgeAt })
  assert.equal(reimport.relationshipEvidence, 0)
  assert.equal(reimport.affectMarkers, 0)
  assert.equal(reimport.habitPatterns, 0)
  assert.equal(reimport.processRuns, 0)
  assert.equal(reimport.processQueue, 0)
  assert.equal(reimport.processStates, 0)
  assert.equal(reimport.relationships, 0)
  assert.equal(reimport.skippedPurged.selfStates, 3, 'slow/mid/fast are skipped; narrative is not counted')
  assert.equal(reimport.skippedPurged.relationshipEvidence, 2)
  assert.equal(reimport.skippedPurged.affectMarkers, 1)
  assert.equal(reimport.skippedPurged.habitPatterns, 1)
  assert.equal(reimport.skippedPurged.processRuns, 1)
  assert.equal(reimport.skippedPurged.processQueue, 1)
  assert.equal(reimport.skippedPurged.processStates, 1)
  assert.equal(reimport.skippedPurged.relationships, 1)
  const after = counts(store)
  for (const table of ['affect_markers', 'relationship_evidence', 'process_runs', 'process_queue', 'process_state', 'habit_patterns']) {
    assert.equal(after[table], 0, `${table} stays 0 after old-package import`)
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM self_state_versions WHERE layer IN ('slow','mid','fast')").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM self_state_versions WHERE layer = 'narrative'").get().n >= 1, true)

  // Control: a fresh database importing the same package without a watermark
  // gets the inferences back — the watermark is what blocks revival.
  const dir2 = mkdtempSync(join(tmpdir(), 'life-process-privacy-restore-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  const fresh = new LifeStore(join(dir2, 'life.db'), { backup: false })
  t.after(() => { try { fresh.close() } catch {} })
  const plain = fresh.importSubject(exported)
  assert.equal(plain.relationshipEvidence, 2)
  assert.equal(plain.affectMarkers, 1)

  // Settings-card status: switches / notice / counts / per-process state, no
  // text, no bare ids.
  writeProcessSwitches(dir, { processes: true, heartbeat: true, usedWriteback: false }, { now: NOW })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  const status = inferenceStatus({ store, root: dir, subjectId: 'default', env: {} })
  assert.equal(status.switches.processes, true)
  assert.equal(status.switches.heartbeat, true)
  assert.equal(status.switches.usedWriteback, false)
  assert.equal(status.notice.seen, true)
  assert.equal(status.purgeAt, NOW)
  assert.equal(status.counts.affect_markers, 0)
  assert.ok(Array.isArray(status.processes) && status.processes.length === 5)
  const statusText = JSON.stringify(status)
  assert.equal(/\b(?:affect:|relev:|episode:|process_run:|rel:default:)/.test(statusText), false, 'no bare row/evidence ids')
})

test('FR-39 single deletes (evidence / relationship / affect) need C-08, tombstone first and recompute the relationship', (t) => {
  const { store, ledgerPath, hwmPath } = setup(t)
  seedAll(store)
  const ledger = { ledgerPath, hwmPath }
  const cards = listRelationshipCards(store, 'default')
  assert.equal(cards.length, 1)
  const card = cards[0]
  assert.equal(card.evidence.length, 2)
  assert.equal(Object.hasOwn(card.evidence[0], 'evidenceRef'), false)
  assert.equal(Object.hasOwn(card.evidence[0], 'sourceKey'), false)
  assert.equal(Object.hasOwn(card, 'id'), false)

  const evidenceHandle = card.evidence[0].handle
  assert.throws(
    () => deleteEvidence({ store, subjectId: 'default', handle: evidenceHandle, ledger, now: NOW }),
    (error) => error?.code === 'DELETE_AUTHORIZATION_REQUIRED',
  )
  const deletedEvidence = deleteEvidence({
    store, subjectId: 'default', handle: evidenceHandle, authorization: UNAUTH, ledger, now: NOW,
  })
  assert.equal(deletedEvidence.ok, true)
  assert.equal(deletedEvidence.deleted.evidence, 1)
  assert.equal(deletedEvidence.relationship.evidenceCount, 1)
  assert.equal(deletedEvidence.relationship.reviewNeeded, 1, '< 2 independent sources marks review')
  assert.equal(deletedEvidence.relationship.reviewNote, '依据不足')
  assert.equal(store.count('relationship_evidence'), 1)
  const evidenceEvents = readLedgerEntries({ ledgerPath, hwmPath })
  assert.ok(evidenceEvents.some((event) => event.scope === 'relationship_evidence_delete' && event.targets.includes('episode:e1#h1')))

  const deletedAffect = deleteAffect({
    store, subjectId: 'default', handle: affectHandle('affect:1'), authorization: UNAUTH, ledger, now: NOW,
  })
  assert.equal(deletedAffect.ok, true)
  assert.equal(store.count('affect_markers'), 0)
  assert.ok(readLedgerEntries({ ledgerPath, hwmPath }).some((event) => event.scope === 'affect_delete'))

  const deletedRelationship = deleteRelationship({
    store, subjectId: 'default', id: card.relationship, authorization: UNAUTH, ledger, now: NOW,
  })
  assert.equal(deletedRelationship.ok, true)
  assert.equal(store.count('relationships'), 0)
  assert.equal(store.count('relationship_evidence'), 0)
  const diff = store.listStateVersions('rel:default:alice').find((row) => JSON.parse(row.diff_json).reason === 'relationship_deleted')
  assert.ok(diff && JSON.parse(diff.diff_json).before.summary === '和 alice 相处轻松')
  assert.ok(readLedgerEntries({ ledgerPath, hwmPath }).some((event) => event.scope === 'relationship_delete'))
})

test('FR-39 sensitive vocabulary scans clean and the egress surface count is unchanged', () => {
  assert.ok(INFERENCE_SENSITIVE_TERMS.length >= 20)
  assert.deepEqual(inferenceTermsFound('这是一份诊断结论'), ['诊断'])
  assert.deepEqual(inferenceTermsFound('对方回复变短，我有点不安'), [])
  assert.deepEqual(inferenceTermsFound('近来更像是在往近处走'), [])

  // The fixed rebuild templates (the only generated summary texts) never hit
  // the sensitive vocabulary; INFERENCE_TABLES is the full inference list.
  for (const target of ['alice', '妈妈', '同事 小李']) {
    for (const text of ['alice：近来更像是在往近处走（依据 2 条）', 'alice：近来有些说不拢（依据 2 条）', 'alice：说法不一，暂时说不准（依据 2 条）']) {
      assert.deepEqual(inferenceTermsFound(text.replace('alice', target)), [])
    }
  }
  assert.deepEqual([...INFERENCE_TABLES], ['process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence', 'habit_patterns'])

  // Zero model calls: process-privacy is pure local SQL/fs and never touches
  // the network or the egress module.
  const source = readFileSync(fileURLToPath(new URL('./process-privacy.mjs', import.meta.url)), 'utf8')
  assert.equal(/\bfetch\s*\(|https?:\/\/|from '\.\/egress/.test(source), false)
  // NFR-16: no new egress surface or coverage entry from this module. The
  // registry grew 12 -> 13 in v1.0 (graph_extraction) and 13 -> 14 in v2.1.1
  // (process_model, FR-63 data-free probe); process-privacy itself adds none.
  assert.equal(Object.keys(SURFACES).length, 14, 'v2.1.1: +process_model')
  assert.equal(Object.keys(COVERAGE_MATRIX).length, 14, 'v2.1.1: +process_model')
})

test('FR-39 inferenceStatus reads switch file changes immediately (owner file > env > 0)', (t) => {
  const { dir, store } = setup(t)
  const envOn = { LIFE_PROCESSES_ENABLED: '1', LIFE_USED_WRITEBACK_ENABLED: '1' }
  const statusEnv = inferenceStatus({ store, root: dir, subjectId: 'default', env: envOn })
  assert.equal(statusEnv.switches.processes, true)
  assert.equal(statusEnv.switches.usedWriteback, true)
  assert.equal(statusEnv.notice.seen, false)
  // The owner file wins over env; an explicit false in the file always wins.
  writeProcessSwitches(dir, { processes: false, usedWriteback: false }, { now: NOW })
  const statusFile = inferenceStatus({ store, root: dir, subjectId: 'default', env: envOn })
  assert.equal(statusFile.switches.processes, false)
  assert.equal(statusFile.switches.usedWriteback, false)
  assert.equal(statusFile.switches.heartbeat, false)
  // Flipping it back takes effect on the very next read (no restart).
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  const statusBack = inferenceStatus({ store, root: dir, subjectId: 'default', env: envOn })
  assert.equal(statusBack.switches.processes, true)
  assert.equal(statusBack.switches.heartbeat, true)
  // A brand-new in-memory store with no rows still reports counts 0 (not null).
  const mem = new LifeStore(':memory:', { backup: false })
  try {
    mem.addSubject('default', 'test')
    const memStatus = inferenceStatus({ store: mem, root: null, subjectId: 'default', env: {} })
    assert.equal(memStatus.counts.affect_markers, 0)
  } finally { mem.close() }
})

test('FR-39/FR-40 UI endpoints: relationship/self-state cards are sanitized, the processes card gates on the notice, export is audited, rebuild works', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-privacy-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  seedAll(store)
  const UI_TOKEN = 'process-privacy-ui-test-token-2026'
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN,
    ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm'),
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  try {
    // Read-only, sanitized cards.
    const rels = await call('/api/relationships')
    assert.equal(rels.status, 200, rels.text)
    assert.equal(rels.json.items.length, 1)
    const rel = rels.json.items[0]
    assert.equal(rel.target, 'alice')
    assert.ok(String(rel.relationship).startsWith('relh_'))
    assert.equal(rel.evidence.length, 2)
    assert.equal(Object.hasOwn(rel.evidence[0], 'evidenceRef'), false)
    assert.equal(rels.text.includes('rel:default:alice'), false, 'no bare relationship id on the wire')
    assert.equal(rels.text.includes('episode:e1#h1'), false, 'no evidence_ref on the wire')

    const selfState = await call('/api/self-state')
    assert.equal(selfState.status, 200, selfState.text)
    assert.deepEqual(selfState.json.layers.map((layer) => layer.layer), ['slow', 'mid', 'fast'])
    const slow = selfState.json.layers.find((layer) => layer.layer === 'slow')
    assert.equal(slow.version, 1)
    assert.equal(slow.sourceCount, 1)
    assert.equal(selfState.json.layers.every((layer) => Object.hasOwn(layer, 'id') === false), true)
    assert.equal(selfState.json.affects.length, 1)
    assert.ok(String(selfState.json.affects[0].handle).startsWith('afh_'))
    const fastOnly = await call('/api/self-state?layer=fast')
    assert.deepEqual(fastOnly.json.layers.map((layer) => layer.layer), ['fast'])

    const status = await call('/api/processes/status')
    assert.equal(status.status, 200, status.text)
    assert.equal(status.json.switches.processes, false)
    assert.equal(status.json.notice.seen, false)
    assert.equal(status.json.counts.affect_markers, 1)

    // Enabling without acknowledging the notice is refused; acknowledging in
    // the same request flips processes + heartbeat (and leaves writeback off).
    const refused = await call('/api/settings/processes', { method: 'POST', body: { processes: true } })
    assert.equal(refused.status, 409)
    assert.equal(refused.json.code, 'PROCESSES_NOTICE_REQUIRED')
    assert.equal(readProcessSwitches({ root: dir, env: {} }).processes, false)

    const enabled = await call('/api/settings/processes', {
      method: 'POST', body: { processes: true, acknowledgeNotice: true },
    })
    assert.equal(enabled.status, 200, enabled.text)
    assert.equal(enabled.json.processes, true)
    assert.equal(enabled.json.heartbeat, true)
    assert.equal(enabled.json.usedWriteback, false)
    assert.equal(enabled.json.noticeSeen, true)
    assert.ok(store.db.prepare("SELECT * FROM audit_log WHERE event = 'processes_notice_seen'").get())
    const afterEnable = readProcessSwitches({ root: dir, env: {} })
    assert.equal(afterEnable.processes, true)
    assert.equal(afterEnable.usedWriteback, false)
    // The writeback switch is independent.
    const wb = await call('/api/settings/processes', { method: 'POST', body: { usedWriteback: true } })
    assert.equal(wb.status, 200, wb.text)
    assert.equal(wb.json.usedWriteback, true)
    assert.equal(readProcessSwitches({ root: dir, env: {} }).processes, true)
    // One-click off always works.
    const off = await call('/api/settings/processes', { method: 'POST', body: { processes: false } })
    assert.equal(off.status, 200, off.text)
    assert.equal(off.json.processes, false)
    assert.equal(off.json.heartbeat, false)

    // Export includes the inferences and leaves an audit row.
    const exported = await call('/api/export')
    assert.equal(exported.status, 200)
    assert.equal(exported.json.relationships.length, 1)
    assert.equal(exported.json.relationshipEvidence.length, 2)
    assert.equal(exported.json.affectMarkers.length, 1)
    assert.equal(exported.json.processRuns.length, 1)
    assert.equal(exported.json.selfStates.some((row) => row.layer === 'slow'), true)
    assert.ok(store.db.prepare("SELECT * FROM audit_log WHERE event = 'inferences_exported'").get())

    // FR-40 rebuild + clear-review over opaque handles; destructive deletes
    // require C-08 (rejected without the three-part binding).
    const rebuilt = await call(`/api/relationships/${encodeURIComponent(rel.relationship)}/rebuild-summary`, {
      method: 'POST', body: {},
    })
    assert.equal(rebuilt.status, 200, rebuilt.text)
    assert.equal(rebuilt.json.summary, 'alice：近来更像是在往近处走（依据 2 条）')
    assert.equal(rebuilt.json.version, 4)
    const cleared = await call(`/api/relationships/${encodeURIComponent(rel.relationship)}/clear-review`, {
      method: 'POST', body: {},
    })
    assert.equal(cleared.status, 200, cleared.text)
    const purgeNoAuth = await call('/api/processes/purge', { method: 'POST', body: {} })
    assert.equal(purgeNoAuth.status, 400)
    assert.equal(purgeNoAuth.json.code, 'DELETE_AUTHORIZATION_REQUIRED')
    const evidenceNoAuth = await call('/api/relationship-evidence/delete', {
      method: 'POST', body: { handle: rel.evidence[0].handle },
    })
    assert.equal(evidenceNoAuth.status, 400)
    const deleteRelNoAuth = await call(`/api/relationships/${encodeURIComponent(rel.relationship)}`, {
      method: 'DELETE', body: {},
    })
    assert.equal(deleteRelNoAuth.status, 400)
    assert.equal(store.count('relationships'), 1, 'rejected requests change nothing')
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
  }
})

test('v0.9 fix: purge replaces old summary/layer text in state_versions diffs (rows and audit kept, no old text remains)', (t) => {
  const { store, ledgerPath, hwmPath } = setup(t)
  seedAll(store)
  const oldSummary = '和 alice 相处轻松'
  const oldSlow = '我和 alice 的相处让我更放松。'
  const oldFast = '此刻有点松了一口气。'
  // Pre-existing diffs that carried inference text before the purge.
  store.appendStateVersion({
    subjectId: 'default', entityType: 'relationship', entityId: 'rel:default:alice',
    diff: { before: oldSummary, after: '和 alice 是朋友', source: 'test' }, sourceRef: 'test',
  })
  store.appendStateVersion({
    subjectId: 'default', entityType: 'self_state', entityId: 'self:default:slow:1',
    diff: { reason: 'earlier', before: { layer: 'slow', text: oldSlow }, after: null }, sourceRef: 'test',
  })
  const rowsBefore = store.db.prepare('SELECT COUNT(*) AS n FROM state_versions WHERE subject_id = ?').get('default').n
  const result = purgeInferences({
    store, subjectId: 'default', actor: 'owner', authorization: UNAUTH,
    ledger: { ledgerPath, hwmPath }, now: NOW,
  })
  assert.equal(result.ok, true)
  assert.ok(Number(result.counts.state_versions_redacted) >= 2, 'pre-existing diffs were redacted')
  const rowsAfter = store.db.prepare('SELECT COUNT(*) AS n FROM state_versions WHERE subject_id = ?').get('default').n
  assert.ok(rowsAfter >= rowsBefore, 'version rows are kept, never deleted')
  const allDiffs = store.db.prepare('SELECT entity_type, entity_id, diff_json FROM state_versions WHERE subject_id = ?').all('default')
    .map((row) => row.diff_json).join('\n')
  for (const text of [oldSummary, oldSlow, oldFast, '这周我把一件事做完了。']) {
    assert.equal(allDiffs.includes(text), false, `old inference text must not remain: ${text}`)
  }
  assert.ok(allDiffs.includes('[已清除]'), 'a clear marker replaced the text')
  // The purge diff rows themselves are kept.
  assert.ok(store.listStateVersions('rel:default:alice').some((row) => JSON.parse(row.diff_json).reason === 'processes_purge'))
  assert.ok(store.db.prepare("SELECT * FROM audit_log WHERE event = 'inferences_purged'").get())
})

/* v2.2 §4.1/§4.2 — the process-model prompt never carries raw text/names/ids */
test('v2.2 FR-63 63.4: process-model prompt scan — structured summary only, no raw text / names / titles / bare ids / sensitive terms', (t) => {
  const { store } = setup(t)
  const reflectionText = '今天和 张三 聊到 诊断 的事，这是原文 SECRET_RAW_TEXT。'
  const stateText = 'SECRET_STATE_原文 我变得更放松，提到 李四。'
  store.addReflection({
    id: 'secret-1', subjectId: 'default', day: '2026-12-28', text: reflectionText,
    beforeState: '旧', afterState: '新', createdAt: NOW - 1000,
  })
  store.writeSelfState({
    subjectId: 'default', layer: 'slow', text: stateText, source: 'process:narrative',
    evidenceRefs: ['reflection:secret-1'], createdAt: NOW - 500,
    diff: { changed_facets: ['autobiography'], evidence_refs: ['reflection:secret-1'] },
  })
  const runKey = 'narrative:default:2026-12-28:timer:1'
  store.db.prepare(`INSERT INTO process_runs
    (id, run_key, process, subject_id, trigger, epoch, status, input_count, input_json, output_count, output_json, gates_json, lease_epoch, attempts, started_at, finished_at)
    VALUES (?, ?, 'narrative', 'default', 'timer', 1, 'succeeded', 1, '{}', 1, ?, '{}', 1, 1, ?, ?)`)
    .run(`process_run:${runKey}`, runKey, JSON.stringify({
      layer: 'slow', written: true, chars: stateText.length, reflections: 1, ignored_reflections: 0,
      major_events: 1, processVersion: 'narrative-v1',
    }), NOW, NOW)
  const assembled = assembleProcessModelSummary({
    store, subjectId: 'default', process: 'narrative', processRunKey: runKey, now: NOW,
  })
  assert.equal(assembled.ok, true)
  const built = buildProcessModelPrompt({
    process: 'narrative', processVersion: 'narrative-v1', summary: assembled.summary,
  })
  const text = `${built.system}\n${built.prompt}`
  const forbiddenItems = [
    reflectionText, stateText, '张三', '李四', 'secret-1', 'reflection:', 'SECRET_RAW_TEXT',
    ...inferenceTermsFound(`${reflectionText} ${stateText}`),
  ].filter((item) => typeof item === 'string' && item.length > 0)
  for (const forbidden of forbiddenItems) {
    assert.equal(text.includes(forbidden), false, `prompt leaked: ${forbidden}`)
  }
  const parsed = JSON.parse(built.prompt)
  assert.deepEqual(Object.keys(parsed).sort(), ['process', 'processVersion', 'schema', 'summary'])
  assert.deepEqual(parsed.summary.handles.length, 1)
  assert.match(parsed.summary.handles[0], /^n:[0-9a-f]{8}$/)
})
