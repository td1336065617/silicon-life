/**
 * v0.8 batch 4 — FR-21 quiet-organize sweep (runSleepSweep): dry-run, taint
 * gate, deterministic merge + cosine nomination, model validation (gist /
 * independent evidence / system-text / instruction gates), preimage, loss over
 * the OLD id set with append-only fallback, budget, retry, cursor paging,
 * lease-free model wait, lifecycle/epoch/version re-checks, core gates.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { ModelBudget } from './budget.mjs'
import { WriterLease } from './writer-lease.mjs'
import {
  runSleepSweep, validateAbstractOps, readSleepState, coreScore,
  CORE_SCORE_WEIGHTS,
} from './sleep.mjs'
import { preimageSha256 } from './contracts-v08.mjs'

const NOW = new Date(2026, 11, 25, 23, 40, 0).getTime()
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

function setup({ dbPath = null } = {}) {
  const dir = dbPath ? join(dbPath, '..') : mkdtempSync(join(tmpdir(), 'life-sleep-run-'))
  const actualDb = dbPath ?? join(dir, 'life.db')
  const store = new LifeStore(actualDb, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'env1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  return { dir, dbPath: actualDb, store }
}

function addEp(store, id, content = `episode ${id}`) {
  store.appendEpisode({ id, subjectId: 'default', content, createdAt: NOW - 5000, sourceId: 'env1' })
}

function addCandidate(store, id, content, episodeIds = [`ep-${id}`], extra = {}) {
  for (const ep of episodeIds) addEp(store, ep, content)
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content, sourceRef: episodeIds[0],
    confidence: 0.75, createdAt: NOW - 1000,
    payload: { envelope: { ...ENV, ...(extra.envelope ?? {}) }, episodeIds, episode_id: episodeIds[0] },
    ...extra,
  })
}

function addEntry(store, id, content, {
  episodeIds = [`ep-${id}`], candidateId = `cand-${id}`, createdAt = NOW - 1000, ...overrides
} = {}) {
  for (const ep of episodeIds) addEp(store, ep, content)
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
    recall_count: 0, unique_query_count: 0, source_envelope_id: 'env1',
    evidence_refs_json: JSON.stringify([
      ...episodeIds.map((episode) => ({ type: 'episode', id: episode })),
      { type: 'candidate', id: candidateId },
    ]),
    created_at: createdAt, updated_at: createdAt, ...overrides,
  })
}

function fakeModel(handler) {
  const calls = []
  return {
    calls,
    async abstract(input) {
      calls.push(input)
      return handler(input, calls.length)
    },
  }
}

const entryIds = (store) => store.listActiveMemoryEntries('default').map((row) => row.id).sort()
const noopLease = {
  held: false, epoch: 0,
  release() { this.held = false }, async acquire() { this.held = true }, assertHeld() {},
}

async function run(store, dir, { model = null, budget = null, options = {}, core = {} } = {}) {
  return runSleepSweep({ store, model, budget, now: NOW, ...core }, {
    now: NOW, subjectId: 'default', trigger: 'owner', stateRoot: dir, ...options,
  })
}

function cleanup(dir, store) {
  try { store?.close() } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}

test('dry-run: zero writes (every sleep table unchanged), zero model calls, plan only', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '我周末也喝咖啡')
    addEntry(store, 'm1', '我喜欢喝咖啡')
    const tables = ['sleep_runs', 'sleep_preimages', 'sleep_watermarks', 'memory_entries', 'encoding_candidates', 'audit_log']
    const before = Object.fromEntries(tables.map((name) => [name, store.count(name)]))
    const model = fakeModel(() => { throw new Error('model must not be called in dry-run') })
    const plan = await run(store, dir, { model, options: { dryRun: true } })
    assert.equal(plan.ok, true)
    assert.equal(plan.dryRun, true)
    assert.equal(plan.status, 'planned')
    assert.equal(plan.before_count, 1)
    assert.deepEqual(plan.oldIds, ['m1'])
    assert.equal(plan.gates.gated_out, 0)
    assert.equal(plan.input.candidates_seen, 1)
    assert.equal(model.calls.length, 0)
    const after = Object.fromEntries(tables.map((name) => [name, store.count(name)]))
    assert.deepEqual(after, before)
  } finally { cleanup(dir, store) }
})

test('succeeded run: receipt counts, phases, cursor, watermark, state cache, audit', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '我周末也喝咖啡', ['e1', 'e2'])
    addEntry(store, 'm1', '我喜欢喝咖啡')
    const model = fakeModel(() => [
      { op: 'add', sourceIds: ['c1'], gist: '周末也喝咖啡' },
    ])
    const budget = new ModelBudget({ root: dir })
    const result = await run(store, dir, { model, budget })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.beforeCount, 1)
    assert.equal(result.parsed.afterCount, 2)
    assert.equal(result.parsed.lossFraction, 0)
    assert.equal(result.parsed.fallbackUsed, false)
    assert.equal(result.parsed.newIds.length, 1)
    assert.equal(result.parsed.phases.replay.candidates_seen, 1)
    assert.equal(result.parsed.phases.abstract.attempts, 1)
    assert.equal(result.parsed.phases.reindex.fts, 'store_maintained')
    assert.equal(result.parsed.input.trigger, 'owner')
    assert.equal(result.parsed.runKey, `default:2026-12-25:nightly`)
    // cursor = last processed row per source (never window end)
    assert.deepEqual(result.parsed.cursor.candidates, { created_at: NOW - 1000, id: 'c1' })
    assert.equal(result.parsed.cursor.entries.id, 'm1')
    const row = store.getSleepRun(result.runId)
    assert.equal(row.status, 'succeeded')
    assert.equal(row.fallback_used, 0)
    assert.equal(JSON.stringify(row.decisions_json).includes('我周末也喝咖啡'), false, 'receipts never store entry text')
    const wm = store.getSleepWatermarks('default')
    assert.equal(wm.last_run_id, result.runId)
    assert.equal(wm.last_success_at, NOW)
    assert.equal(JSON.parse(wm.cursor_json).candidates.id, 'c1')
    const state = readSleepState(dir)
    assert.equal(state.state.lastSuccessDay, '2026-12-25')
    assert.equal(state.state.lastRunId, result.runId)
    const audits = store.listAudit('default', 50).map((item) => item.event)
    assert.ok(audits.includes('sleep_run_succeeded'))
    // entry created from gist: derived_summary + injectable=0 + 2 distinct episodes
    const created = store.getMemoryEntry(result.parsed.newIds[0])
    assert.equal(created.derivation, 'derived_summary')
    assert.equal(Number(created.injectable), 0)
    assert.equal(created.content, '周末也喝咖啡')
    assert.equal(JSON.parse(created.evidence_refs_json).filter((ref) => ref.type === 'episode').length, 2)
    assert.equal(created.source_envelope_id, 'env1')
  } finally { cleanup(dir, store) }
})

test('taint gate: missing envelope / untrusted / system-origin never reach the model', async () => {
  const { dir, store } = setup()
  try {
    // episode with NO source envelope: the candidate inherits nothing -> envelope_missing
    store.appendEpisode({ id: 'e-t', subjectId: 'default', content: '无来源对话', createdAt: NOW - 5000 })
    store.addCandidate({ id: 'c-missing', subjectId: 'default', kind: 'fact', content: '无信封候选', sourceRef: 'e-t', confidence: 0.9, createdAt: NOW - 1000 })
    addCandidate(store, 'c-untrusted', '不可信来源候选', ['e-u'], { envelope: { origin_type: 'external_untrusted', trust_level: 'untrusted' } })
    addCandidate(store, 'c-system', '系统来源候选', ['e-s'], { envelope: { origin_type: 'system' } })
    addCandidate(store, 'c-ok', '正常候选', ['e-ok'])
    // entry whose envelope is untrusted
    store.addSource({ id: 'env-bad', sourceKind: 'external_untrusted', trust: 'untrusted', sensitivity: 'normal', scope: 'local' })
    store.insertMemoryEntry({
      id: 'm-bad', subject_id: 'default', kind: 'fact', content: '不可信条目', status: 'active', tier: 'standard',
      derivation: 'direct', injectable: 1, confidence: 0.9, importance: 0.9, strength: 1,
      evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e-t' }, { type: 'candidate', id: 'c-ok' }]),
      source_envelope_id: 'env-bad', created_at: NOW - 1000, updated_at: NOW - 1000,
    })
    const model = fakeModel((input) => {
      assert.deepEqual(input.candidates.map((row) => row.id), ['c-ok'])
      assert.deepEqual(input.entries.map((row) => row.id), [])
      return []
    })
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.gates.gated_out, 4)
    assert.equal(result.parsed.gates.gated_by_reason.envelope_missing, 1)
    assert.equal(result.parsed.gates.gated_by_reason.untrusted_source, 2)
    assert.equal(result.parsed.gates.gated_by_reason.system_origin, 1)
    assert.equal(model.calls.length, 1)
    // gated entries are scoped out, not scored down / deleted
    assert.ok(entryIds(store).includes('m-bad'))
  } finally { cleanup(dir, store) }
})

test('deterministic merge: identical content_hash merges at 1/5 loss (0.2) without fallback', async () => {
  const { dir, store } = setup()
  try {
    addEntry(store, 'm1', '同一句话的内容')
    addEntry(store, 'm2', '另一段完全不同的内容')
    addEntry(store, 'm3', '第三段完全不同的内容')
    addEntry(store, 'm4', '第四段完全不同的内容')
    addEntry(store, 'm5', '同一句话的内容')
    const result = await run(store, dir, { model: null })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.fallbackUsed, false)
    assert.equal(result.parsed.lossFraction, 0.2)
    assert.equal(result.parsed.decisions.applied.merge, 1)
    const kept = store.getMemoryEntry('m1')
    const merged = store.getMemoryEntry('m5')
    assert.equal(merged.status, 'merged')
    assert.equal(merged.merged_into, 'm1')
    assert.equal(kept.status, 'active')
    assert.equal(entryIds(store).length, 4)
  } finally { cleanup(dir, store) }
})

test('cosine >= 0.92 only nominates (proposed_merges); entries stay active', async () => {
  const { dir, store } = setup()
  try {
    addEntry(store, 'm1', '我每天早上喝一杯热咖啡')
    addEntry(store, 'm2', '我每天早上喝一杯热咖啡。')
    const result = await run(store, dir, { model: null })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.decisions.applied.merge, 0, 'cosine nomination is never auto-applied')
    assert.equal(result.parsed.proposedMerges.length, 1)
    assert.equal(result.parsed.proposedMerges[0].reason, 'cosine_similarity')
    assert.ok(result.parsed.proposedMerges[0].cosine >= 0.92)
    assert.equal(store.getMemoryEntry('m1').status, 'active')
    assert.equal(store.getMemoryEntry('m2').status, 'active')
  } finally { cleanup(dir, store) }
})

test('negation / time conflict pairs are needs_review and never auto merged', async () => {
  const { dir, store } = setup()
  try {
    addEntry(store, 'm1', '我喝咖啡')
    addEntry(store, 'm2', '我不再喝咖啡')
    const result = await run(store, dir, { model: null })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.proposedMerges.length, 1)
    assert.equal(result.parsed.proposedMerges[0].needs_review, true)
    assert.equal(result.parsed.proposedMerges[0].reason, 'negation_or_polarity')
    assert.equal(store.getMemoryEntry('m1').status, 'active')
    assert.equal(store.getMemoryEntry('m2').status, 'active')
  } finally { cleanup(dir, store) }
})

test('model gist from the same episode (two candidates, one episode) is rejected: independent evidence', async () => {
  const { dir, store } = setup()
  try {
    // two candidates pointing at the SAME episode
    addEp(store, 'shared-ep', '同一段对话')
    addCandidate(store, 'c1', '候选一', ['shared-ep'])
    addCandidate(store, 'c2', '候选二', ['shared-ep'])
    // a candidate whose payload repeats the shared episode id as an "extra episode"
    const model = fakeModel(() => [
      { op: 'add', sourceIds: ['c1', 'c2'], gist: '两个候选拼出的摘要' },
    ])
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.newIds.length, 0)
    assert.equal(result.parsed.rejected.by_reason.insufficient_independent_evidence, 1)
    assert.equal(entryIds(store).length, 0)
  } finally { cleanup(dir, store) }
})

test('gist with >=2 distinct episodes becomes derived_summary / injectable=0; oversized gist falls back to original text', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '我周末也喝咖啡', ['e1', 'e2'])
    addCandidate(store, 'c2', '普通候选二的原文内容', ['e3', 'e4'])
    const longGist = '这是一段超过一百二十个字符的模型摘要'.repeat(8)
    const model = fakeModel(() => [
      { op: 'add', sourceIds: ['c1'], gist: '周末也喝咖啡' },
      { op: 'add', sourceIds: ['c2'], gist: longGist },
    ])
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.newIds.length, 2)
    const entries = result.parsed.newIds.map((id) => store.getMemoryEntry(id))
    const good = entries.find((row) => row.content === '周末也喝咖啡')
    const bad = entries.find((row) => row.content === '普通候选二的原文内容')
    assert.equal(good.derivation, 'derived_summary')
    assert.equal(Number(good.injectable), 0)
    assert.equal(JSON.parse(good.evidence_refs_json).filter((ref) => ref.type === 'episode').length, 2)
    // bad gist was refused as a gist; the add falls back to the ORIGINAL source text as direct/injectable=1
    assert.equal(bad.derivation, 'direct')
    assert.equal(Number(bad.injectable), 1)
    assert.ok((result.parsed.rejected.by_reason.gist_too_long ?? 0) >= 1)
  } finally { cleanup(dir, store) }
})

test('validateAbstractOps: unknown sourceId / non-array output / invalid target are counted, never executed', () => {
  const candidates = [{ id: 'c1', payload_json: JSON.stringify({ episode_id: 'e1' }), episode_id: 'e1' }]
  const entries = [{ id: 'm1', content: '旧内容', evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e2' }, { type: 'candidate', id: 'c9' }]) }]
  const rejected = { by_reason: {} }
  const missing = validateAbstractOps([
    { op: 'add', sourceIds: ['nope'], gist: 'x' },
    { op: 'merge', targetId: 'nope', sourceIds: ['c1'] },
    { op: 'delete', sourceIds: ['c1'] },
    { op: 'add', sourceIds: [] },
    'garbage',
  ], { candidates, entries, rejected })
  assert.equal(missing.ops.length, 0)
  assert.equal(rejected.by_reason.missing_source, 2)
  assert.equal(rejected.by_reason.invalid_target, 1)
  assert.ok(rejected.by_reason.invalid_op >= 1)
  const notArray = validateAbstractOps({ ops: [] }, { candidates, entries, rejected })
  assert.equal(notArray.ops.length, 0)
  assert.ok(rejected.by_reason.invalid_output >= 1)
})

test('model ops with invalid sourceId never add an entry; run still succeeds', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '正常候选')
    const model = fakeModel(() => [
      { op: 'add', sourceIds: ['does-not-exist'], gist: '不该存在' },
    ])
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.newIds.length, 0)
    assert.equal(result.parsed.rejected.by_reason.missing_source, 1)
    assert.equal(entryIds(store).length, 0)
  } finally { cleanup(dir, store) }
})

test('loss is computed over the OLD id set: 5 old, 2 superseded + 2 added => 0.4 -> append-only fallback', async () => {
  const { dir, store } = setup()
  try {
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) addEntry(store, id, `旧记忆内容 ${id}`)
    addCandidate(store, 'c1', '新的候选一', ['e-c1'])
    addCandidate(store, 'c2', '新的候选二', ['e-c2'])
    const model = fakeModel(() => [
      { op: 'supersede', targetId: 'm1', sourceIds: ['c1'] },
      { op: 'supersede', targetId: 'm2', sourceIds: ['c2'] },
      { op: 'add', sourceIds: ['c1'] },
      { op: 'add', sourceIds: ['c2'] },
    ])
    const result = await run(store, dir, { model, options: { policy: { maxPriorEntryLossFraction: 0.2 } } })
    assert.equal(result.status, 'fallback')
    assert.equal(result.parsed.fallbackUsed, true)
    assert.equal(result.parsed.lossFraction, 0)
    assert.equal(result.parsed.decisions.fallback.loss_fraction, 0.4)
    assert.deepEqual(result.parsed.decisions.fallback.lost_ids.sort(), ['m1', 'm2'])
    // 2 lost / 5 old = 0.4: additions did not cancel the loss (NOT (2-2)/5=0)
    assert.ok(Math.abs(result.parsed.decisions.fallback.loss_fraction - 0.4) < 1e-9)
    // append-only: all 5 old entries still active; supersede-created entries removed; added entries kept
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) assert.equal(store.getMemoryEntry(id).status, 'active')
    assert.equal(store.getMemoryEntry('m1').superseded_by, null)
    assert.deepEqual(entryIds(store).filter((id) => !id.startsWith('m')).length, 2)
    assert.equal(result.parsed.newIds.length, 2)
    const audits = store.listAudit('default', 50).map((item) => item.event)
    assert.ok(audits.includes('sleep_run_fallback'))
    // preimage still exists for the fallback run so it can be rolled back
    assert.ok(store.getSleepPreimage(store.getSleepRun(result.runId).preimage_id))
  } finally { cleanup(dir, store) }
})

test('append-only failure after loss fallback -> transaction rollback + failed receipt + audit', async () => {
  const { dir, store } = setup()
  try {
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) addEntry(store, id, `旧记忆内容 ${id}`)
    addCandidate(store, 'c1', '新的候选一', ['e-c1'])
    const model = fakeModel(() => [
      { op: 'supersede', targetId: 'm1', sourceIds: ['c1'] },
      { op: 'supersede', targetId: 'm2', sourceIds: ['c1'] },
    ])
    const original = store.updateMemoryEntryUnsafe.bind(store)
    let restoreFailures = 0
    store.updateMemoryEntryUnsafe = (id, patch) => {
      // fail only the fallback restore write (status back to active without tier)
      if (patch.status === 'active' && patch.injectable !== undefined) {
        restoreFailures += 1
        throw new Error('append_only_failed')
      }
      return original(id, patch)
    }
    const result = await run(store, dir, { model, options: { policy: { maxPriorEntryLossFraction: 0.2 } } })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.persisted, true)
    assert.ok(restoreFailures >= 1)
    assert.equal(result.receipt.status, 'failed')
    assert.equal(result.receipt.error, 'append_only_failed')
    assert.match(result.receipt.error, /append_only_failed/)
    // whole transaction rolled back: no supersede, no new entries, no preimage, no watermark advance
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) assert.equal(store.getMemoryEntry(id).status, 'active')
    assert.equal(entryIds(store).length, 5)
    assert.equal(store.count('sleep_preimages'), 0)
    assert.equal(store.getSleepWatermarks('default'), null)
    assert.ok(store.listAudit('default', 50).some((item) => item.event === 'sleep_failed'))
    assert.equal(readSleepState(dir).state.consecutiveFailures, 1)
    // failed run can be retried once on the same receipt; a second failed attempt is a duplicate
    store.updateMemoryEntryUnsafe = original
    const retry = await run(store, dir, { model: fakeModel(() => []) })
    assert.equal(retry.ok, true)
    assert.equal(retry.runId, result.runId, 'failed run is retried on the same row')
    // third attempt in the same day hits the completed run key
    const again = await run(store, dir, { model: fakeModel(() => []) })
    assert.equal(again.code, 'SLEEP_ALREADY_RUNNING')
  } finally { cleanup(dir, store) }
})

test('preimage: old/new ids, post-run versions, watermark, cursor, sha256 + TTL', async () => {
  const { dir, store } = setup()
  try {
    addEntry(store, 'm1', '旧记忆一')
    addCandidate(store, 'c1', '新候选一', ['e-c1', 'e-c2'])
    const model = fakeModel(() => [{ op: 'add', sourceIds: ['c1'], gist: '新摘要' }])
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    const receipt = store.getSleepRun(result.runId)
    const preimage = store.getSleepPreimage(receipt.preimage_id)
    assert.ok(preimage)
    assert.equal(preimage.subject_id, 'default')
    assert.equal(preimage.run_id, result.runId)
    assert.deepEqual(JSON.parse(preimage.old_ids_json), ['m1'])
    assert.deepEqual(JSON.parse(preimage.new_ids_json), result.parsed.newIds)
    assert.equal(preimage.entry_count, 1)
    assert.equal(preimage.sha256, preimageSha256(preimage.snapshot_json))
    const snapshot = JSON.parse(preimage.snapshot_json)
    assert.equal(snapshot[0].id, 'm1')
    assert.equal(snapshot[0].content, '旧记忆一')
    // versions_json records POST-run versions of old ids (rollback compares against it)
    const versions = JSON.parse(preimage.versions_json)
    assert.equal(versions.m1, Number(store.getMemoryEntry('m1').version))
    assert.deepEqual(JSON.parse(preimage.watermark_json), {
      before: result.parsed.watermarkBefore, after: result.parsed.watermarkAfter,
    })
    assert.deepEqual(JSON.parse(preimage.cursor_json), result.parsed.cursor)
    assert.equal(preimage.expires_at, NOW + 30 * 24 * 3600 * 1000)
  } finally { cleanup(dir, store) }
})

test('model wait holds no write lease and no write transaction: another writer acquires + writes, then we reacquire', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-sleep-lease-'))
  const dbPath = join(dir, 'life.db')
  let store
  let lease
  try {
    const boot = setup({ dbPath })
    store = boot.store
    addEntry(store, 'm1', '旧记忆内容')
    addCandidate(store, 'c1', '新候选内容', ['e-c1', 'e-c2'])
    lease = new WriterLease(dbPath)
    await lease.acquire({ waitMs: 2000 })
    const beforeEpoch = lease.epoch
    let concurrent = null
    const model = fakeModel(async () => {
      // during the model wait the sweep must have released the lease
      const other = new WriterLease(dbPath)
      await other.acquire({ waitMs: 0 })
      const otherStore = new LifeStore(dbPath, { backup: false })
      try {
        otherStore.appendEpisode({ id: 'e-concurrent', subjectId: 'default', content: '等待期间用户写入', createdAt: NOW, sourceId: 'env1' })
        concurrent = { epoch: other.epoch, inserted: otherStore.getEpisode('e-concurrent') !== null }
      } finally {
        otherStore.close()
        other.release()
      }
      return [{ op: 'add', sourceIds: ['c1'] }]
    })
    const result = await run(store, dir, { model, options: { lease, leaseWaitMs: 1000 } })
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error ?? ''))
    assert.equal(concurrent.inserted, true, 'concurrent write during model wait must not be blocked')
    assert.equal(concurrent.epoch >= beforeEpoch, true)
    assert.equal(lease.held, true, 'the sweep re-acquires the lease before applying')
    assert.ok(lease.epoch > beforeEpoch, 're-acquire takes a new lease epoch')
    assert.equal(store.getSleepRun(result.runId).lease_epoch, lease.epoch)
    assert.equal(entryIds(store).includes('m1'), true)
    assert.ok(store.getEpisode('e-concurrent'))
  } finally {
    try { lease?.release() } catch {}
    try { lease?.close?.() } catch {}
    cleanup(dir, store)
  }
})

test('lifecycle/epoch change during the model wait -> aborted_lifecycle, zero entry changes', async () => {
  const { dir, store } = setup()
  try {
    addEntry(store, 'm1', '旧记忆')
    addCandidate(store, 'c1', '新候选', ['e-c1', 'e-c2'])
    const model = fakeModel(() => {
      // owner archives the lifecycle while the model is "thinking"
      store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
      return [{ op: 'add', sourceIds: ['c1'], gist: '摘要摘要' }]
    })
    const result = await run(store, dir, { model })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'aborted_lifecycle')
    assert.equal(result.error, 'lifecycle_not_active')
    assert.equal(result.receipt.status, 'aborted_lifecycle')
    assert.equal(entryIds(store).length, 1, 'no entry was added')
    assert.equal(store.count('sleep_preimages'), 0)
    assert.equal(store.getSleepWatermarks('default'), null)
    assert.equal(JSON.parse(store.getSleepRun(result.runId).model_attempts_json).some((a) => a.reason === 'aborted_lifecycle'), true)
    assert.ok(store.listAudit('default', 50).some((item) => item.event === 'sleep_aborted'))
  } finally { cleanup(dir, store) }
})

test('entry version change during the model wait -> aborted_lifecycle with error version_changed', async () => {
  const { dir, store } = setup()
  try {
    addEntry(store, 'm1', '旧记忆')
    addCandidate(store, 'c1', '新候选', ['e-c1', 'e-c2'])
    const model = fakeModel(() => {
      store.updateMemoryEntry('m1', { content: '用户刚纠正过的内容' })
      return [{ op: 'merge', targetId: 'm1', sourceIds: ['c1'] }]
    })
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'aborted_lifecycle')
    assert.equal(result.error, 'version_changed')
    assert.equal(store.getMemoryEntry('m1').content, '用户刚纠正过的内容')
    assert.equal(entryIds(store).length, 1)
    assert.equal(store.count('sleep_preimages'), 0)
  } finally { cleanup(dir, store) }
})

test('budget exhausted before the sweep -> skipped_budget, no receipt, no model call, no writes', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一')
    const budget = new ModelBudget({ root: dir, limits: { maxSleepCallsPerDay: 0 } })
    const model = fakeModel(() => { throw new Error('must not be called') })
    const before = store.count('sleep_runs')
    const result = await run(store, dir, { model, budget })
    assert.equal(result.ok, false)
    assert.equal(result.persisted, false)
    assert.equal(result.status, 'skipped_budget')
    assert.equal(result.reason, 'budget_skip')
    assert.equal(result.budget.reason, 'daily_phase_limit')
    assert.equal(store.count('sleep_runs'), before)
    assert.equal(model.calls.length, 0)
    assert.equal(store.count('audit_log'), 0)
  } finally { cleanup(dir, store) }
})

test('model failure is retried and charged: 2 attempts => budget sleep calls = 2', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一', ['e1', 'e2'])
    const budget = new ModelBudget({ root: dir })
    const model = {
      calls: 0,
      async abstract() {
        this.calls += 1
        if (this.calls === 1) throw new Error('model_timeout')
        return [{ op: 'add', sourceIds: ['c1'], gist: '重试成功的摘要' }]
      },
    }
    const result = await run(store, dir, { model, budget })
    assert.equal(result.status, 'succeeded')
    assert.equal(model.calls, 2)
    assert.equal(result.parsed.modelAttempts.length, 2)
    assert.equal(result.parsed.modelAttempts[0].reason, 'model_error')
    assert.equal(result.parsed.modelAttempts[1].reason, 'ok')
    assert.equal(result.parsed.modelAttempts.reduce((sum, a) => sum + a.calls, 0), 2)
    assert.equal(budget.usage(NOW).byPhase.sleep, 2)
    assert.equal(entryIds(store).length, 1)
  } finally { cleanup(dir, store) }
})

test('same run_key in flight -> SLEEP_ALREADY_RUNNING without second receipt or model call', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一')
    store.insertSleepRunIfAbsent({
      run_id: 'sleep:existing', run_key: 'default:2026-12-25:nightly', subject_id: 'default', epoch: 1,
      status: 'running', window_start: 0, window_end: NOW, started_at: NOW,
    })
    const model = fakeModel(() => { throw new Error('must not be called') })
    const result = await run(store, dir, { model })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'SLEEP_ALREADY_RUNNING')
    assert.equal(result.runId, 'sleep:existing')
    assert.equal(model.calls.length, 0)
    assert.equal(store.count('sleep_runs'), 1)
  } finally { cleanup(dir, store) }
})

test('cursor paging: 150 candidates are processed 120 then 30, no row lost and none repeated', async () => {
  const { dir, store } = setup()
  try {
    for (let i = 1; i <= 150; i += 1) {
      const id = `c${String(i).padStart(3, '0')}`
      addCandidate(store, id, `候选内容 ${i}`, [`ep-${id}`])
    }
    const seen = []
    const model = fakeModel((input) => {
      for (const row of input.candidates) seen.push(row.id)
      return []
    })
    const first = await run(store, dir, { model })
    assert.equal(first.status, 'succeeded')
    assert.equal(first.parsed.input.candidates_seen, 120)
    assert.equal(first.parsed.input.candidates_eligible, 120)
    assert.equal(seen.length, 120)
    assert.equal(seen[0], 'c001')
    assert.equal(seen[119], 'c120')
    assert.deepEqual(first.parsed.cursor.candidates, { created_at: NOW - 1000, id: 'c120' })
    const second = await run(store, dir, { model, options: { now: NOW + 24 * 3600 * 1000 } })
    assert.equal(second.status, 'succeeded')
    assert.equal(second.parsed.input.candidates_seen, 30)
    assert.equal(seen.length, 150)
    assert.equal(new Set(seen).size, 150)
    assert.equal(seen[120], 'c121')
    assert.equal(seen[149], 'c150')
    assert.deepEqual(second.parsed.cursor.candidates, { created_at: NOW - 1000, id: 'c150' })
  } finally { cleanup(dir, store) }
})

test('core upgrade: three hard gates in the same run; owner-pinned core is never downgraded', async () => {
  const { dir, store } = setup()
  try {
    // qualifies: recall 2, unique 2, high confidence, 3 episodes, recent
    addEntry(store, 'm-pass', '这是一条值得晋升为核心的事实性长期记忆内容，信息密度较高而且多次被召回验证', {
      recall_count: 2, unique_query_count: 2, confidence: 0.95,
      episodeIds: ['ep-p1', 'ep-p2', 'ep-p3'],
    })
    // recall 1 -> fails hard gate even with high score
    addEntry(store, 'm-low', '另一条内容也很充分但是召回次数不够的长期记忆被验证过一次', {
      recall_count: 1, unique_query_count: 2, confidence: 0.95,
      episodeIds: ['ep-l1', 'ep-l2', 'ep-l3'],
    })
    // already core, gate fails -> owner pin keeps it core
    addEntry(store, 'm-core', '所有者钉选的核心记忆：即便召回次数不足也保持核心层级不被安静整理降级', {
      tier: 'core', recall_count: 0, unique_query_count: 0, confidence: 0.5,
    })
    const result = await run(store, dir, { model: null, options: { policy: { minScore: 0.35 } } })
    assert.equal(result.status, 'succeeded')
    assert.equal(store.getMemoryEntry('m-pass').tier, 'core')
    assert.equal(store.getMemoryEntry('m-low').tier, 'standard')
    assert.equal(store.getMemoryEntry('m-core').tier, 'core')
    assert.deepEqual(result.parsed.decisions.core.promoted.map((item) => item.id), ['m-pass'])
    assert.deepEqual(result.parsed.decisions.core.owner_pinned, ['m-core'])
    assert.ok(store.listAudit('default', 50).some((item) => item.event === 'sleep_core_promoted'))
    assert.ok(store.listAudit('default', 50).some((item) => item.event === 'sleep_core_owner_pinned'))
    assert.ok(coreScore(store.getMemoryEntry('m-pass'), { now: NOW }).score >= 0.35)
    assert.equal(store.getMemoryEntry('m-core').tier, 'core')
  } finally { cleanup(dir, store) }
})

test('maxEntriesPerRun=40 bounds entry processing; model merge body ignores model-supplied text', async () => {
  const { dir, store } = setup()
  try {
    for (let i = 1; i <= 45; i += 1) addEntry(store, `m${String(i).padStart(2, '0')}`, `条目内容 ${i}`)
    addCandidate(store, 'c1', '候选一', ['e-c1'])
    const model = fakeModel((input) => {
      assert.equal(input.entries.length, 40)
      return [{ op: 'merge', targetId: 'm01', sourceIds: ['c1'], gist: '模型乱写的正文', content: '模型乱写的正文' }]
    })
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.parsed.input.entries_seen, 40)
    const merged = store.getMemoryEntry('m01')
    assert.equal(merged.content, '条目内容 1', 'merge body is never taken from the model')
    assert.equal(JSON.stringify(merged.evidence_refs_json).includes('e-c1'), true)
    assert.equal(new Set(JSON.parse(merged.evidence_refs_json).map((ref) => ref.key ?? `${ref.type}:${ref.id}`)).size >= 2, true)
  } finally { cleanup(dir, store) }
})
