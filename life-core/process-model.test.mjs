/**
 * v2.1.1 — FR-63 B (minimal deliverable; C-33 partial).
 *
 * The gate chain before any call (switch → background model → disclosure
 * fingerprint → EgressGate process_model → lease → model port → budget), the
 * data-free probe (fixed constant prompt, output discarded), the
 * `background_model_call` audit whitelist, budget 2/day, runKey idempotency,
 * failure without switching provider/model, and the HTTP endpoints. Temp
 * databases + fake model port only; no network, no real model request.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { ModelBudget } from './budget.mjs'
import { EgressCoverageGate, SURFACES, COVERAGE_MATRIX, normalizeSurface } from './egress-coverage.mjs'
import { createLifeUiServer } from './ui.mjs'
import { writeUiSettings } from './observability.mjs'
import {
  normalizeProcessModelSettings, processModelFingerprint, resolveProcessModelGate,
} from './life-switches.mjs'
import {
  runProcessModelProbe, processModelParamsFingerprint, nextProcessModelProbeRunKey,
  PROCESS_MODEL_PROBE_PROMPT, PROCESS_MODEL_PROBE_SYSTEM, PROCESS_MODEL_AUDIT_EVENT,
  PROCESS_MODEL_BUDGET_PHASE, PROCESS_MODEL_SURFACE, PROCESS_MODEL_SKIPPED_CODES,
} from './process-model.mjs'

const NOW = new Date(2026, 11, 28, 12, 0, 0).getTime()
const DAY = 24 * 60 * 60 * 1000
const TOKEN = 'ui-process-model-test-token-2026'
const PROVIDER = 'p1'
const MODEL = 'm1'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-model-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function fakeModel({ output = 'OK', usage = { totalTokens: 5 }, fail = null, provider = PROVIDER, model = MODEL } = {}) {
  const calls = []
  return {
    provider, model, calls, lastUsage: null,
    async complete(prompt, system, surface) {
      calls.push({ prompt, system, surface })
      if (fail) throw new Error(fail)
      this.lastUsage = usage
      return output
    },
  }
}

function fakeLease() {
  return { held: true, epoch: 1, commitKeys: [], commit(key, fn) { this.commitKeys.push(key); return { ok: true, duplicate: false, result: fn(), commitKey: key } } }
}

function enable(dir, { provider = PROVIDER, model = MODEL, fingerprint = processModelFingerprint(provider, model) } = {}) {
  writeUiSettings(dir, {
    backgroundModel: { mode: 'dsh', provider, model },
    processModel: { enabled: true, noticeSeenAt: NOW, noticeFingerprint: fingerprint },
  })
}

function audits(store, event = PROCESS_MODEL_AUDIT_EVENT) {
  return store.db.prepare('SELECT * FROM audit_log WHERE event = ? ORDER BY created_at, rowid').all(event)
}

function tableCounts(store) {
  const tables = ['memory_entries', 'owner_authorizations', 'identity_contracts', 'lifecycle_states', 'process_runs', 'process_queue']
  const out = {}
  for (const table of tables) {
    try { out[table] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { out[table] = null }
  }
  return out
}

function probeArgs({ dir, store, model, budget, lease }) {
  return {
    store, root: dir, env: {}, settings: undefined, subjectId: 'default', model,
    egressCoverage: new EgressCoverageGate({ now: () => NOW }),
    budget: budget ?? new ModelBudget({ root: dir, env: {} }),
    lease: lease ?? fakeLease(), now: NOW,
  }
}

/* 1 ---------------------------------------------------------------------- */
test('v2.1.1 surface registry: process_model is the 14th surface with the designed matrix fields', () => {
  assert.equal(SURFACES.PROCESS_MODEL, 'process_model')
  assert.equal(Object.keys(SURFACES).length, 14)
  assert.equal(Object.keys(COVERAGE_MATRIX).length, 14)
  const policy = COVERAGE_MATRIX.process_model
  assert.equal(policy.id, 'process_model')
  assert.equal(policy.destination, 'cloud_model')
  assert.equal(policy.purpose, 'process_model')
  assert.equal(policy.modelCall, true)
  assert.equal(policy.gateRequired, true)
  assert.equal(policy.memoryPersistence, false)
  assert.equal(policy.storage, 'none')
  assert.equal(policy.thirdParty, 'deny_request')
  assert.equal(policy.noRecord, 'deny')
  assert.equal(policy.redactPii, 'always')
  assert.equal(policy.requiresAuthorization, false)
  assert.equal(policy.requiresExportApproval, false)
  assert.equal(policy.requiresInterception, false)
  assert.equal(normalizeSurface('process_model'), 'process_model')
  assert.equal(normalizeSurface('过程模型'), 'process_model')
  assert.equal(PROCESS_MODEL_SURFACE, 'process_model')
  assert.equal(PROCESS_MODEL_BUDGET_PHASE, 'process_model')
  assert.ok(PROCESS_MODEL_SKIPPED_CODES.includes('skipped_notice'))
  assert.ok(PROCESS_MODEL_SKIPPED_CODES.includes('skipped_budget'))
})

/* 2 ---------------------------------------------------------------------- */
test('v2.1.1 default off: probe skipped_disabled, 0 model calls, 0 audit, 0 budget charge', async (t) => {
  const { dir, store } = setup(t)
  const model = fakeModel()
  const budget = new ModelBudget({ root: dir, env: {} })
  const before = tableCounts(store)
  const res = await runProcessModelProbe(probeArgs({ dir, store, model, budget }))
  assert.equal(res.ok, true)
  assert.equal(res.ran, false)
  assert.equal(res.skipped, 'skipped_disabled')
  assert.equal(res.tokens, 0)
  assert.equal(res.egressRef, null)
  assert.equal(model.calls.length, 0, 'switch off = 0 calls')
  assert.equal(audits(store).length, 0, 'skipped_* writes no audit')
  assert.equal(budget.usage(NOW).byPhase.process_model ?? 0, 0, 'switch off = 0 budget charge')
  assert.deepEqual(tableCounts(store), before)
})

/* 3 ---------------------------------------------------------------------- */
test('v2.1.1 disclosure gate: fingerprint is bound to (provider, model, process_model); a changed target re-arms it', async (t) => {
  const { dir, store } = setup(t)
  const model = fakeModel()
  // enabled, no notice yet → skipped_notice, 0 calls.
  writeUiSettings(dir, { backgroundModel: { mode: 'dsh', provider: PROVIDER, model: MODEL }, processModel: { enabled: true } })
  let res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.skipped, 'skipped_notice')
  assert.equal(model.calls.length, 0)
  // Notice recorded for another provider/model → still skipped_notice.
  writeUiSettings(dir, {
    backgroundModel: { mode: 'dsh', provider: 'p2', model: 'm2' },
    processModel: { enabled: true, noticeSeenAt: NOW, noticeFingerprint: processModelFingerprint(PROVIDER, MODEL) },
  })
  res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.skipped, 'skipped_notice', 'fingerprint mismatch for a different target')
  assert.equal(model.calls.length, 0)
  // Matching fingerprint → passes the gate and calls.
  enable(dir)
  const ok = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(ok.ran, true)
  assert.equal(ok.status, 'completed')
  assert.equal(model.calls.length, 1)
  // The gate itself reports the mismatch (even though the switch stays on).
  const resolution = { mode: 'dsh', provider: 'p2', model: 'm2', invalid: false }
  const gate = resolveProcessModelGate({ root: dir, env: {}, model: resolution })
  assert.equal(gate.enabled, true)
  assert.equal(gate.noticeSeen, false)
  assert.equal(gate.skipped, 'skipped_notice')
})

/* 4 ---------------------------------------------------------------------- */
test('v2.1.1 model config gate: off / invalid / unresolved follow-main → skipped_model_config; a resolved follow-main passes', async (t) => {
  const { dir, store } = setup(t)
  const model = fakeModel()
  const mk = (backgroundModel) => {
    writeUiSettings(dir, {
      backgroundModel,
      processModel: { enabled: true, noticeSeenAt: NOW, noticeFingerprint: processModelFingerprint(PROVIDER, MODEL) },
    })
  }
  mk({ mode: 'off' })
  let res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.skipped, 'skipped_model_config')
  mk({ mode: 'bogus' })
  res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.skipped, 'skipped_model_config')
  mk({ mode: 'follow-main' })
  res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.skipped, 'skipped_model_config', 'unresolved follow-main is never guessed')
  assert.equal(model.calls.length, 0)
  // Resolved follow-main via the injected plugin config (same pair as ack).
  writeUiSettings(dir, {
    backgroundModel: { mode: 'follow-main' },
    processModel: { enabled: true, noticeSeenAt: NOW, noticeFingerprint: processModelFingerprint(PROVIDER, MODEL) },
  })
  const passed = await runProcessModelProbe({
    ...probeArgs({ dir, store, model }), config: { provider: PROVIDER, model: MODEL },
  })
  assert.equal(passed.ran, true)
  assert.equal(passed.provider, PROVIDER)
  assert.equal(passed.model, MODEL)
  assert.equal(model.calls.length, 1)
})

/* 5 ---------------------------------------------------------------------- */
test('v2.1.1 processModel validator: enabled must be boolean, fingerprint must be 16 hex, unknown keys dropped', () => {
  assert.deepEqual(normalizeProcessModelSettings({ enabled: 'yes', noticeSeenAt: -5, noticeFingerprint: 'zzzz', other: 1 }), {})
  assert.deepEqual(
    normalizeProcessModelSettings({ enabled: true, noticeSeenAt: 123, noticeFingerprint: '0123456789abcdef' }),
    { enabled: true, noticeSeenAt: 123, noticeFingerprint: '0123456789abcdef' },
  )
  assert.equal(normalizeProcessModelSettings({ noticeFingerprint: 'abc' }).noticeFingerprint, undefined)
  assert.equal(normalizeProcessModelSettings({ noticeFingerprint: 'ABCDEF0123456789' }).noticeFingerprint, undefined)
})

/* 6 ---------------------------------------------------------------------- */
test('v2.1.1 EgressGate deny → skipped_egress, 0 calls, 0 audit, 0 budget charge', async (t) => {
  const { dir, store } = setup(t)
  enable(dir)
  const model = fakeModel()
  const budget = new ModelBudget({ root: dir, env: {} })
  const denying = { decide() { return { allowed: false, reason: 'TEST_DENIED' } } }
  const res = await runProcessModelProbe({
    ...probeArgs({ dir, store, model, budget }), egressCoverage: denying,
  })
  assert.equal(res.skipped, 'skipped_egress')
  assert.equal(res.reason, 'TEST_DENIED')
  assert.equal(model.calls.length, 0)
  assert.equal(audits(store).length, 0)
  assert.equal(budget.usage(NOW).byPhase.process_model ?? 0, 0)
})

/* 7 ---------------------------------------------------------------------- */
test('v2.2 budget process_model 3/day: tryConsume succeeds before the call; the 4th call is skipped_budget with no call/audit', async (t) => {
  const { dir, store } = setup(t)
  enable(dir)
  const model = fakeModel()
  const budget = new ModelBudget({ root: dir, env: {} })
  for (let i = 0; i < 3; i += 1) {
    const res = await runProcessModelProbe(probeArgs({ dir, store, model, budget }))
    assert.equal(res.ran, true)
    assert.equal(res.status, 'completed')
  }
  assert.equal(model.calls.length, 3)
  assert.equal(budget.usage(NOW).byPhase.process_model, 3)
  const fourth = await runProcessModelProbe(probeArgs({ dir, store, model, budget }))
  assert.equal(fourth.ok, true)
  assert.equal(fourth.ran, false)
  assert.equal(fourth.skipped, 'skipped_budget')
  assert.equal(fourth.reason, 'daily_phase_limit')
  assert.equal(model.calls.length, 3, 'over budget = no call')
  assert.equal(audits(store).length, 3, 'over budget = no extra audit')
  assert.equal(budget.usage(NOW).byPhase.process_model, 3)
  // Next calendar day: the daily phase cap resets.
  const nextDay = await runProcessModelProbe({
    ...probeArgs({ dir, store, model, budget }), now: NOW + DAY,
  })
  assert.equal(nextDay.ran, true)
  assert.equal(model.calls.length, 4)
})

/* 8 ---------------------------------------------------------------------- */
test('v2.1.1 probe: fixed constant prompt (no user data), one call, output discarded, audit whitelist, nothing written', async (t) => {
  const { dir, store } = setup(t)
  store.appendEpisode({
    id: 'ep-secret', subjectId: 'default', sessionId: 's1', role: 'user', kind: 'turn_user',
    content: 'TOP_SECRET_EPISODE_TEXT 用户隐私原文', createdAt: NOW - 1000,
  })
  enable(dir)
  const model = fakeModel({ output: 'OK', usage: { totalTokens: 5 } })
  const egress = new EgressCoverageGate({ now: () => NOW })
  const before = tableCounts(store)
  const res = await runProcessModelProbe({
    ...probeArgs({ dir, store, model }), egressCoverage: egress,
  })
  assert.equal(res.ok, true)
  assert.equal(res.ran, true)
  assert.equal(res.status, 'completed')
  assert.equal(res.outcome, 'ok')
  assert.equal(res.provider, PROVIDER)
  assert.equal(res.model, MODEL)
  assert.equal(res.tokens, 5)
  assert.equal(typeof res.egressRef, 'string')
  assert.match(res.runKey, /^probe:default:\d{4}-\d{2}-\d{2}:1$/)
  assert.equal(Object.hasOwn(res, 'output'), false)
  assert.equal(Object.hasOwn(res, 'text'), false)
  // Exactly one call with the fixed constant prompt/system/surface.
  assert.equal(model.calls.length, 1)
  assert.equal(model.calls[0].prompt, PROCESS_MODEL_PROBE_PROMPT)
  assert.equal(model.calls[0].system, PROCESS_MODEL_PROBE_SYSTEM)
  assert.equal(model.calls[0].surface, 'process_model')
  assert.equal(model.calls[0].prompt.includes('TOP_SECRET_EPISODE_TEXT'), false)
  // EgressGate receipted under the new surface (metadata only).
  assert.equal(egress.receipts.length, 1)
  assert.equal(egress.receipts[0].surface, 'process_model')
  // Audit: exactly the whitelist, no prompt/text/secret, outcome ok, no output.
  const rows = audits(store)
  assert.equal(rows.length, 1)
  const payload = JSON.parse(rows[0].payload_json)
  assert.deepEqual(Object.keys(payload).sort(), [
    'at', 'budgetScope', 'egressRef', 'egressSurface', 'model', 'outcome',
    'paramsFingerprint', 'provider', 'runKey', 'tokens',
  ])
  assert.equal(payload.runKey, res.runKey)
  assert.equal(payload.provider, PROVIDER)
  assert.equal(payload.model, MODEL)
  assert.equal(payload.paramsFingerprint, processModelParamsFingerprint(PROVIDER, MODEL))
  assert.equal(payload.tokens, 5)
  assert.equal(payload.egressRef, res.egressRef)
  assert.equal(payload.at, NOW)
  assert.equal(payload.egressSurface, 'process_model')
  assert.equal(payload.budgetScope, 'process_model')
  assert.equal(payload.outcome, 'ok')
  const auditText = JSON.stringify(payload)
  assert.equal(auditText.includes('TOP_SECRET_EPISODE_TEXT'), false)
  assert.equal(auditText.includes(PROCESS_MODEL_PROBE_PROMPT), false, 'prompt never stored')
  assert.equal(/\bprompt\b|\bcontent\b|\bsecret\b|\bapiKey\b/i.test(auditText), false)
  // No table written (probe is not a process run, no memory writes).
  assert.deepEqual(tableCounts(store), before)
  assert.equal(budgetPhaseUsed(store, dir), 1, 'budget charged once')
})

function budgetPhaseUsed(_store, dir) {
  return new ModelBudget({ root: dir, env: {}, now: () => NOW }).usage(NOW).byPhase.process_model ?? 0
}

/* 9 ---------------------------------------------------------------------- */
test('v2.1.1 probe empty output → outcome empty (audited, nothing stored)', async (t) => {
  const { dir, store } = setup(t)
  enable(dir)
  const model = fakeModel({ output: '   ' })
  const res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.ok, true)
  assert.equal(res.outcome, 'empty')
  assert.equal(res.status, 'empty')
  assert.equal(model.calls.length, 1)
  const rows = audits(store)
  assert.equal(rows.length, 1)
  assert.equal(JSON.parse(rows[0].payload_json).outcome, 'empty')
  assert.deepEqual(tableCounts(store), {
    memory_entries: 0, owner_authorizations: 0, identity_contracts: 0, lifecycle_states: 1,
    process_runs: 0, process_queue: 0,
  })
})

/* 10 --------------------------------------------------------------------- */
test('v2.1.1 probe error → outcome error, no route switch/fallback, no memory write, main path unaffected', async (t) => {
  const { dir, store } = setup(t)
  enable(dir)
  const before = tableCounts(store)
  const model = fakeModel({ fail: 'provider unavailable' })
  const res = await runProcessModelProbe(probeArgs({ dir, store, model }))
  assert.equal(res.ok, false)
  assert.equal(res.ran, true)
  assert.equal(res.outcome, 'error')
  assert.equal(res.status, 'error')
  assert.equal(res.provider, PROVIDER, 'provider unchanged (no fallback)')
  assert.equal(res.model, MODEL, 'model unchanged (no route switch)')
  assert.equal(res.tokens, 0)
  assert.equal(model.calls.length, 1, 'single attempt, maxRetries=0')
  const rows = audits(store)
  assert.equal(rows.length, 1)
  const payload = JSON.parse(rows[0].payload_json)
  assert.equal(payload.outcome, 'error')
  assert.equal(payload.provider, PROVIDER)
  assert.equal(payload.model, MODEL)
  assert.equal(payload.tokens, 0)
  assert.deepEqual(tableCounts(store), before)
})

/* 11 --------------------------------------------------------------------- */
test('v2.1.1 runKey idempotency: explicit duplicate makes no second call/charge; auto seq increments', async (t) => {
  const { dir, store } = setup(t)
  enable(dir)
  const model = fakeModel()
  const budget = new ModelBudget({ root: dir, env: {}, limits: { maxProcessModelCallsPerDay: 10 } })
  const first = await runProcessModelProbe({
    ...probeArgs({ dir, store, model, budget }), runKey: 'probe:default:fixed:1',
  })
  assert.equal(first.ran, true)
  const dup = await runProcessModelProbe({
    ...probeArgs({ dir, store, model, budget }), runKey: 'probe:default:fixed:1',
  })
  assert.equal(dup.skipped, 'duplicate')
  assert.equal(dup.ran, false)
  assert.equal(dup.runKey, 'probe:default:fixed:1')
  assert.equal(model.calls.length, 1, 'duplicate makes no second call')
  assert.equal(audits(store).length, 1)
  assert.equal(budget.usage(NOW).byPhase.process_model, 1, 'duplicate makes no second charge')
  // Auto key continues at seq 2 for the day.
  const auto = await runProcessModelProbe(probeArgs({ dir, store, model, budget }))
  assert.equal(auto.ran, true)
  assert.match(auto.runKey, /:1$/)
  const auto2 = await runProcessModelProbe(probeArgs({ dir, store, model, budget }))
  assert.match(auto2.runKey, /:2$/)
  assert.equal(nextProcessModelProbeRunKey({ store, subjectId: 'default', now: NOW }).endsWith(':3'), true)
})

/* 12 --------------------------------------------------------------------- */
test('v2.1.1 fail-closed before the call: no lease / no model port / mismatched port cost 0 budget and 0 calls', async (t) => {
  const { dir, store } = setup(t)
  enable(dir)
  const budget = new ModelBudget({ root: dir, env: {} })
  const good = fakeModel()
  const noLease = await runProcessModelProbe({
    ...probeArgs({ dir, store, model: good, budget }), lease: { held: false, commit() { throw new Error('unused') } },
  })
  assert.equal(noLease.skipped, 'skipped_lease')
  const noModel = await runProcessModelProbe({ ...probeArgs({ dir, store, model: null, budget }) })
  assert.equal(noModel.skipped, 'skipped_no_model')
  const other = fakeModel({ provider: 'other', model: 'm2' })
  const mismatch = await runProcessModelProbe({ ...probeArgs({ dir, store, model: other, budget }) })
  assert.equal(mismatch.skipped, 'skipped_model_config')
  assert.equal(mismatch.reason, 'model_port_target_mismatch')
  assert.equal(other.calls.length, 0)
  assert.equal(good.calls.length, 0)
  assert.equal(audits(store).length, 0)
  assert.equal(budget.usage(NOW).byPhase.process_model ?? 0, 0)
})

/* 13 --------------------------------------------------------------------- */
test('v2.1.1 HTTP (v2.2: 3/day): default off probe skips; enabled + acknowledged probe runs under lease; 4th probe skipped_budget; no output text returned', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-model-http-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const model = fakeModel({ output: 'OK', usage: { totalTokens: 7 } })
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: TOKEN,
    model,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, body) => {
    const headers = { 'x-life-ui-token': TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  // Default off: GET shows off; probe is skipped with 0 calls.
  const view = (await call('/api/settings')).json
  assert.equal(view.processModel.enabled, false)
  const offProbe = await call('/api/processes/model-probe', {})
  assert.equal(offProbe.status, 200)
  assert.equal(offProbe.json.ran, false)
  assert.equal(offProbe.json.skipped, 'skipped_disabled')
  assert.equal(model.calls.length, 0)
  // Enable without acknowledgement → 409; no switch write.
  const refused = await call('/api/settings/process-model', { enabled: true })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.code, 'PROCESS_MODEL_NOTICE_REQUIRED')
  assert.equal((await call('/api/settings')).json.processModel.enabled, false)
  // Acknowledge → 200; probe runs (1st), then 2nd; 3rd is skipped_budget.
  const ack = await call('/api/settings/process-model', { enabled: true, acknowledgeNotice: true })
  assert.equal(ack.status, 200)
  assert.equal(ack.json.processModel.enabled, true)
  assert.equal(ack.json.processModel.noticeSeen, true)
  const one = await call('/api/processes/model-probe', {})
  assert.equal(one.json.ran, true)
  assert.equal(one.json.ok, true)
  assert.equal(one.json.tokens, 7)
  assert.equal(typeof one.json.egressRef, 'string')
  assert.match(one.json.runKey, /^probe:default:\d{4}-\d{2}-\d{2}:1$/)
  assert.equal(one.text.includes('"output"'), false, 'no output text in the response')
  const two = await call('/api/processes/model-probe', {})
  assert.equal(two.json.ran, true)
  const three = await call('/api/processes/model-probe', {})
  assert.equal(three.json.ran, true)
  const four = await call('/api/processes/model-probe', {})
  assert.equal(four.status, 200)
  assert.equal(four.json.ok, true)
  assert.equal(four.json.ran, false)
  assert.equal(four.json.skipped, 'skipped_budget')
  assert.equal(model.calls.length, 3)
  assert.equal(audits(store).length, 3)
})
