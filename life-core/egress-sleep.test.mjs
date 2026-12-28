/**
 * v0.8 batch 4 — FR-21 egress: quiet-organize (background_sleep) is a gated
 * model surface with the SAME policy as background diary (third-party
 * denied, no_record denied, PII always redacted); dry-run calls neither the
 * gate nor the model; a denied gate makes zero model calls; the DSH adapter
 * passes surface=background_sleep to the coverage gate.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { EgressCoverageGate, SURFACES, COVERAGE_MATRIX } from './egress-coverage.mjs'
import { DshModelAdapter } from './model.mjs'
import { runSleepSweep } from './sleep.mjs'
import { ModelBudget } from './budget.mjs'

const NOW = new Date(2026, 11, 25, 23, 40, 0).getTime()
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'life-egress-sleep-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'env1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  return { dir, store }
}

function addCandidate(store, id, content, episodeIds = [`ep-${id}`]) {
  for (const ep of episodeIds) {
    store.appendEpisode({ id: ep, subjectId: 'default', content, createdAt: NOW - 5000, sourceId: 'env1' })
  }
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content, sourceRef: episodeIds[0], confidence: 0.75,
    createdAt: NOW - 1000, payload: { envelope: { ...ENV }, episodeIds },
  })
}

function addEntry(store, id, content) {
  store.appendEpisode({ id: `ep-${id}`, subjectId: 'default', content, createdAt: NOW - 5000, sourceId: 'env1' })
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: `ep-${id}` }, { type: 'candidate', id: `cand-${id}` }]),
    source_envelope_id: 'env1', created_at: NOW - 1000, updated_at: NOW - 1000,
  })
}

function cleanup(dir, store) {
  try { store.close() } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}

const NORMAL_UNIT = {
  id: 'u1', text: '候选摘要内容', originType: 'agent_derived', trustLevel: 'derived', sensitivity: 'normal',
}

test('background_sleep is a first-class model surface with the same policy as background diary', () => {
  assert.equal(SURFACES.SLEEP, 'background_sleep')
  const sleep = COVERAGE_MATRIX[SURFACES.SLEEP]
  const diary = COVERAGE_MATRIX[SURFACES.DIARY]
  assert.ok(sleep)
  assert.equal(sleep.destination, 'cloud_model')
  assert.equal(sleep.purpose, 'sleep')
  assert.equal(sleep.modelCall, true)
  assert.equal(sleep.gateRequired, true)
  assert.equal(sleep.storage, 'sleep_runs')
  for (const key of ['destination', 'gateRequired', 'thirdParty', 'noRecord', 'redactPii']) {
    assert.equal(sleep[key], diary[key], `${key} must match background diary`)
  }
  assert.equal(sleep.thirdParty, 'deny_request')
  assert.equal(sleep.noRecord, 'deny')
  assert.equal(sleep.redactPii, 'always')
  // coverage report lists it among model-call surfaces
  const report = new EgressCoverageGate({ now: () => NOW }).coverage()
  assert.ok(report.modelCallSurfaces.includes('background_sleep'))
})

test('coverage gate: normal record allowed, third-party denied, no_record denied; receipts carry the sleep surface', () => {
  const gate = new EgressCoverageGate({ now: () => NOW })
  const allowed = gate.decide({ surface: 'background_sleep', mode: 'record', units: [NORMAL_UNIT] })
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.surface, 'background_sleep')
  const thirdParty = gate.decide({
    surface: 'background_sleep', mode: 'record',
    units: [{ id: 'u2', text: '第三方敏感文本', originType: 'third_party_sensitive', trustLevel: 'untrusted', sensitivity: 'local_only' }],
  })
  assert.equal(thirdParty.allowed, false)
  const noRecord = gate.decide({ surface: 'background_sleep', mode: 'no_record', units: [NORMAL_UNIT] })
  assert.equal(noRecord.allowed, false)
  assert.ok(gate.receipts.some((receipt) => receipt.surface === 'background_sleep' || receipt.surfaceId === 'background_sleep'))
})

test('dry-run calls neither the egress gate nor the model', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一', ['e1', 'e2'])
    addEntry(store, 'm1', '旧记忆一')
    let decisions = 0
    let calls = 0
    const gate = { decide(request) { decisions += 1; return { allowed: true, outbound: null, surface: request.surface } } }
    const model = { async abstract() { calls += 1; return [] } }
    const result = await runSleepSweep({ store, model, egressCoverage: gate, now: NOW }, {
      dryRun: true, now: NOW, subjectId: 'default', trigger: 'owner', stateRoot: dir,
    })
    assert.equal(result.dryRun, true)
    assert.equal(decisions, 0)
    assert.equal(calls, 0)
  } finally { cleanup(dir, store) }
})

test('denied background_sleep gate: zero model calls, attempt recorded, run still finishes without ops', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一', ['e1', 'e2'])
    addEntry(store, 'm1', '旧记忆一')
    const decisions = []
    const gate = {
      decide(request) {
        decisions.push(request)
        return { allowed: false, reason: 'THIRD_PARTY_DENIED', surface: request.surface, outbound: null }
      },
    }
    const model = { calls: 0, async abstract() { this.calls += 1; return [{ op: 'add', sourceIds: ['c1'] }] } }
    const budget = new ModelBudget({ root: dir })
    const result = await runSleepSweep({ store, model, budget, egressCoverage: gate, now: NOW }, {
      now: NOW, subjectId: 'default', trigger: 'owner', stateRoot: dir,
    })
    assert.equal(result.ok, true)
    assert.equal(model.calls, 0)
    assert.equal(decisions.length, 1)
    assert.equal(decisions[0].surface, 'background_sleep')
    assert.equal(decisions[0].mode, 'record')
    assert.equal(result.parsed.modelAttempts.length, 1)
    assert.equal(result.parsed.modelAttempts[0].allowed, false)
    assert.equal(result.parsed.modelAttempts[0].calls, 0)
    assert.equal(result.parsed.modelAttempts[0].reason, 'THIRD_PARTY_DENIED')
    assert.equal(result.parsed.newIds.length, 0)
    // no budget was consumed for the denied call
    assert.equal(budget.usage(NOW).byPhase.sleep ?? 0, 0)
    assert.equal(result.parsed.phases.abstract.attempts, 1)
  } finally { cleanup(dir, store) }
})

test('real coverage gate passes a normal sweep input and records the background_sleep receipt; manual trigger uses the same surface', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一', ['e1', 'e2'])
    addCandidate(store, 'c2', '候选二', ['e3', 'e4'])
    addEntry(store, 'm1', '旧记忆一')
    const gate = new EgressCoverageGate({ now: () => NOW })
    const model = {
      calls: 0,
      async abstract(input) { this.calls += 1; return [{ op: 'add', sourceIds: ['c1'], gist: '来自两个对话的摘要' }] },
    }
    const budget = new ModelBudget({ root: dir })
    const result = await runSleepSweep({ store, model, budget, egressCoverage: gate, now: NOW }, {
      now: NOW, subjectId: 'default', trigger: 'owner', stateRoot: dir,
    })
    assert.equal(result.status, 'succeeded')
    assert.equal(model.calls, 1)
    assert.equal(result.parsed.newIds.length, 1)
    const receipts = gate.receipts.filter((receipt) => receipt.surface === 'background_sleep' || receipt.surfaceId === 'background_sleep')
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].mode, 'record')
    assert.equal(result.parsed.modelAttempts[0].calls, 1)
  } finally { cleanup(dir, store) }
})

test('DshModelAdapter.abstract calls complete with surface background_sleep and gates through coverage', async () => {
  const seen = []
  const gate = {
    decide(request) {
      seen.push(request)
      return { allowed: true, reason: 'ALLOWED', outbound: [request.units?.[0]?.text ?? ''], surface: request.surface }
    },
  }
  const adapter = new DshModelAdapter({
    provider: 'deepseek', model: 'deepseek-chat', egressCoverage: gate, maxRetries: 0,
    stream: () => (async function* () {
      yield { type: 'text-delta', text: '[{"op":"merge","targetId":"m1","sourceIds":["c1"]}]' }
    })(),
  })
  const ops = await adapter.abstract({
    candidates: [{ id: 'c1', kind: 'fact', content: '候选一', episodeIds: ['e1', 'e2'] }],
    entries: [{ id: 'm1', kind: 'fact', content: '旧记忆', episodeIds: ['e3'], tier: 'standard' }],
  })
  assert.deepEqual(ops, [{ op: 'merge', targetId: 'm1', sourceIds: ['c1'] }])
  assert.equal(seen.length, 1)
  assert.equal(seen[0].surface, 'background_sleep')
  assert.equal(seen[0].mode, 'record')
  const promptText = seen[0].units[0].text
  assert.match(promptText, /离线巩固|整理/)
  assert.match(promptText, /只输出一个 JSON 数组/)
  assert.match(promptText, /"op":"add"\|"merge"\|"supersede"/)

  // a denying gate prevents any stream call
  const denied = new DshModelAdapter({
    provider: 'deepseek', model: 'deepseek-chat', maxRetries: 0,
    egressCoverage: { decide: () => ({ allowed: false, reason: 'THIRD_PARTY_DENIED' }) },
    stream: () => { throw new Error('stream must not be called') },
  })
  await assert.rejects(() => denied.abstract({ candidates: [], entries: [] }), /egress denied: THIRD_PARTY_DENIED/)

  // malformed model output becomes null (never throws into the sweep)
  const bad = new DshModelAdapter({
    provider: 'deepseek', model: 'deepseek-chat', maxRetries: 0,
    stream: () => (async function* () { yield { type: 'text-delta', text: 'not json' } })(),
  })
  assert.equal(await bad.abstract({ candidates: [], entries: [] }), null)
})
