/**
 * v2.1.0 §4.4 settings endpoints (FR-61/62/64): GET /api/settings new views,
 * POST /api/settings/workspace, /api/settings/hints (409 disclosure gate),
 * POST /api/settings/processes perProcess (only tightens, audited on change),
 * GET /api/processes/status per-process effective state + declared read-only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { computeObservability, writeUiSettings } from './observability.mjs'
import { processModelFingerprint } from './life-switches.mjs'

const UI_TOKEN = 'ui-process-settings-test-token-2026'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-settings-'))
  const store = new LifeStore(join(dir, 'life.db'))
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'),
    token: UI_TOKEN, model: { provider: 'main-p', model: 'main-m' },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  try {
    store.ensureLifecycle('default')
    return await fn({ store, call, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

const audits = (store, event) => store.db.prepare('SELECT * FROM audit_log WHERE event = ? ORDER BY created_at, rowid').all(event)

test('GET /api/settings exposes workspace/hints/processModel defaults (all off) and observability mirror', async () => {
  await withServer(async ({ store, call, dir }) => {
    const res = await call('/api/settings')
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.workspace, { enabled: false, source: 'default', corrupt: false })
    assert.equal(res.json.hints.enabled, false)
    assert.equal(res.json.hints.stored, false)
    assert.equal(res.json.hints.noticeSeen, false)
    assert.equal(res.json.processModel.enabled, false)
    assert.equal(res.json.processModel.noticeSeen, false)
    const obs = computeObservability(store, { root: dir, now: Date.now(), subjectId: 'default', env: {} })
    assert.deepEqual(obs.workspace, { enabled: false, total: null, byKind: null, conflictsOpen: null })
    assert.deepEqual(obs.model.processModel, {
      enabled: false, noticeSeen: false,
      perProcess: { narrative: false, metacognition: false }, callsToday: 0, lastOutcome: null,
    })
  })
})

test('POST /api/settings/workspace: 400 non-boolean, 200 persists, audit only on change, kill switch visible in observability', async () => {
  await withServer(async ({ store, call, dir }) => {
    const bad = await call('/api/settings/workspace', { method: 'POST', body: { enabled: 'yes' } })
    assert.equal(bad.status, 400)
    assert.equal((await call('/api/settings')).json.workspace.enabled, false)

    const on = await call('/api/settings/workspace', { method: 'POST', body: { enabled: true } })
    assert.equal(on.status, 200)
    assert.equal(on.json.ok, true)
    assert.deepEqual(on.json.workspace, { enabled: true, source: 'ui-settings' })
    let rows = audits(store, 'workspace_switch_changed')
    assert.equal(rows.length, 1)
    assert.deepEqual(JSON.parse(rows[0].payload_json), { from: false, to: true })
    assert.equal(computeObservability(store, { root: dir, now: Date.now(), subjectId: 'default', env: {} }).workspace.enabled, true)

    // No-op write does not audit; turning it off audits once.
    await call('/api/settings/workspace', { method: 'POST', body: { enabled: true } })
    assert.equal(audits(store, 'workspace_switch_changed').length, 1)
    const off = await call('/api/settings/workspace', { method: 'POST', body: { enabled: false } })
    assert.equal(off.json.workspace.enabled, false)
    rows = audits(store, 'workspace_switch_changed')
    assert.equal(rows.length, 2)
    assert.deepEqual(JSON.parse(rows[1].payload_json), { from: true, to: false })
  })
})

test('POST /api/settings/hints: 400 non-boolean, 409 without ack, ack writes noticeSeenAt once; effective = hints ∧ workspace', async () => {
  await withServer(async ({ store, call }) => {
    const bad = await call('/api/settings/hints', { method: 'POST', body: { enabled: 1 } })
    assert.equal(bad.status, 400)

    // Enabling without an acknowledgement (and without workspace) is refused:
    // no switch write, no notice row.
    const refused = await call('/api/settings/hints', { method: 'POST', body: { enabled: true } })
    assert.equal(refused.status, 409)
    assert.equal(refused.json.code, 'HINTS_NOTICE_REQUIRED')
    assert.equal(refused.json.noticeRequired, true)
    assert.equal(audits(store, 'hints_notice_issued').length, 0)
    assert.equal(audits(store, 'hints_switch_changed').length, 0)
    assert.equal((await call('/api/settings')).json.hints.stored, false)

    // Acknowledge: noticeSeenAt + first-time notice audit + switch audit; with
    // workspace still off the effective `enabled` stays false.
    const acked = await call('/api/settings/hints', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(acked.status, 200)
    assert.equal(acked.json.hints.stored, true)
    assert.equal(acked.json.hints.enabled, false, 'hints effective needs workspace.enabled')
    assert.equal(acked.json.hints.noticeSeen, true)
    assert.ok(Number(acked.json.hints.noticeSeenAt) > 0)
    assert.equal(audits(store, 'hints_notice_issued').length, 1)
    assert.equal(audits(store, 'hints_switch_changed').length, 1)

    // Enable the workspace → effective hints now true.
    await call('/api/settings/workspace', { method: 'POST', body: { enabled: true } })
    let view = (await call('/api/settings')).json
    assert.equal(view.hints.enabled, true)

    // Repeating the same request audits nothing new.
    const again = await call('/api/settings/hints', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(again.status, 200)
    assert.equal(audits(store, 'hints_notice_issued').length, 1, 'notice issued only once')
    assert.equal(audits(store, 'hints_switch_changed').length, 1, 'no-op switch write audits nothing')

    // Turning hints off next round: effective false, noticeSeen stays.
    const off = await call('/api/settings/hints', { method: 'POST', body: { enabled: false } })
    assert.equal(off.status, 200)
    assert.equal(off.json.hints.enabled, false)
    assert.equal(off.json.hints.stored, false)
    assert.equal(off.json.hints.noticeSeen, true)
    assert.equal(audits(store, 'hints_switch_changed').length, 2)
    // Already acknowledged → enabling again needs no ack.
    const onAgain = await call('/api/settings/hints', { method: 'POST', body: { enabled: true } })
    assert.equal(onAgain.status, 200)
    assert.equal(onAgain.json.hints.enabled, true)
  })
})

test('POST /api/settings/processes: perProcess merge/unknown-drop/audit-on-change; processes=false + perProcess=true reads enabled:false', async () => {
  await withServer(async ({ store, call }) => {
    const acked = await call('/api/settings/processes', {
      method: 'POST', body: { processes: true, heartbeat: true, acknowledgeNotice: true },
    })
    assert.equal(acked.status, 200)
    assert.equal(acked.json.processes, true)
    assert.equal(acked.json.enabled.sentiment, true)
    assert.equal(acked.json.enabled.habit, true)

    // perProcess only: no global field in the request, nothing else changes.
    const tightened = await call('/api/settings/processes', { method: 'POST', body: { perProcess: { sentiment: false, unknown: false, habit: 'nope' } } })
    assert.equal(tightened.status, 200)
    assert.equal(tightened.json.processes, true, 'perProcess did not flip the master switch')
    assert.deepEqual(tightened.json.perProcess, { sentiment: false })
    assert.equal(tightened.json.enabled.sentiment, false)
    assert.equal(tightened.json.enabled.relationship, true)
    let rows = audits(store, 'process_switch_changed')
    const perRow = rows.find((row) => JSON.parse(row.payload_json).field === 'perProcess')
    assert.ok(perRow)
    assert.deepEqual(JSON.parse(perRow.payload_json), { field: 'perProcess', process: 'sentiment', from: null, to: false })
    const countAfter = rows.length
    // Same perProcess again → no audit; nothing else touched.
    await call('/api/settings/processes', { method: 'POST', body: { perProcess: { sentiment: false } } })
    assert.equal(audits(store, 'process_switch_changed').length, countAfter)

    // processes=false plus perProcess.sentiment=true: the formula keeps it off.
    await call('/api/settings/processes', { method: 'POST', body: { processes: false } })
    const impossible = await call('/api/settings/processes', { method: 'POST', body: { perProcess: { sentiment: true } } })
    assert.equal(impossible.status, 200)
    assert.equal(impossible.json.processes, false)
    assert.equal(impossible.json.perProcess.sentiment, true)
    assert.equal(impossible.json.enabled.sentiment, false, 'perProcess cannot re-open the master switch')
    const status = await call('/api/processes/status')
    assert.equal(status.status, 200)
    assert.equal(status.json.switches.perProcess.sentiment, true)
    const sentiment = status.json.processes.find((item) => item.process === 'sentiment')
    assert.equal(sentiment.enabled, false)
    assert.equal(sentiment.processVersion, 'sentiment-v1')
    assert.equal(status.json.processes.length, 5)
    assert.deepEqual(status.json.declared.map((item) => item.process), ['encoding', 'consolidation', 'worry'])
    for (const item of status.json.declared) {
      assert.equal(item.kind, 'declared')
      assert.equal(item.gate, 'existing')
      assert.equal(item.enabled, null, 'declared entries are not controlled by processes')
    }

    // Nothing to change / bad shape → 400.
    const empty = await call('/api/settings/processes', { method: 'POST', body: {} })
    assert.equal(empty.status, 400)
    const badPer = await call('/api/settings/processes', { method: 'POST', body: { perProcess: true } })
    assert.equal(badPer.status, 400)
  })
})

test('POST /api/settings/process-model: 400 non-boolean, 409 without ack (fingerprint-bound), ack once per target, audits only on change; model target change re-arms the gate', async () => {
  await withServer(async ({ store, call }) => {
    const bad = await call('/api/settings/process-model', { method: 'POST', body: { enabled: 'yes' } })
    assert.equal(bad.status, 400)

    // Default: enabled with no disclosure acknowledgement → 409, nothing
    // written, no audit. follow-main resolves to the injected main chain.
    const refused = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true } })
    assert.equal(refused.status, 409)
    assert.equal(refused.json.code, 'PROCESS_MODEL_NOTICE_REQUIRED')
    assert.equal(refused.json.noticeRequired, true)
    assert.equal(refused.json.provider, 'main-p')
    assert.equal(refused.json.model, 'main-m')
    assert.equal(audits(store, 'process_model_notice_issued').length, 0)
    assert.equal(audits(store, 'process_model_switch_changed').length, 0)
    assert.equal((await call('/api/settings')).json.processModel.enabled, false)

    // Acknowledge → 200, fingerprint bound to (main-p, main-m, process_model).
    const acked = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(acked.status, 200)
    assert.equal(acked.json.ok, true)
    assert.equal(acked.json.processModel.enabled, true)
    assert.equal(acked.json.processModel.noticeSeen, true)
    assert.deepEqual(acked.json.processModel.resolved, { provider: 'main-p', model: 'main-m' })
    assert.deepEqual(acked.json.processModel.fingerprint, processModelFingerprint('main-p', 'main-m'))
    assert.equal(acked.json.processModel.skipped, null)
    assert.equal(audits(store, 'process_model_notice_issued').length, 1)
    assert.equal(audits(store, 'process_model_switch_changed').length, 1)
    let view = (await call('/api/settings')).json.processModel
    assert.equal(view.enabled, true)
    assert.equal(view.noticeSeen, true)
    assert.equal(view.provider, 'main-p')
    assert.equal(view.model, 'main-m')
    assert.equal(view.skipped, null)

    // Repeating the same request audits nothing new.
    const again = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(again.status, 200)
    assert.equal(audits(store, 'process_model_notice_issued').length, 1, 'notice issued once per target')
    assert.equal(audits(store, 'process_model_switch_changed').length, 1, 'no-op switch write audits nothing')

    // Off keeps the recorded disclosure; on again needs no re-ack for the same target.
    const off = await call('/api/settings/process-model', { method: 'POST', body: { enabled: false } })
    assert.equal(off.status, 200)
    assert.equal(off.json.processModel.enabled, false)
    assert.equal(audits(store, 'process_model_switch_changed').length, 2)
    const onAgain = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true } })
    assert.equal(onAgain.status, 200)
    assert.equal(onAgain.json.processModel.enabled, true)
    assert.equal(audits(store, 'process_model_notice_issued').length, 1)

    // Change provider/model: the recorded fingerprint no longer matches, so the
    // still-enabled switch reads skipped_notice and enabling needs a new ack.
    const changed = await call('/api/settings/background-model', {
      method: 'POST', body: { mode: 'dsh', provider: 'other-p', model: 'other-m' },
    })
    assert.equal(changed.status, 200)
    view = (await call('/api/settings')).json.processModel
    assert.equal(view.enabled, true)
    assert.equal(view.noticeSeen, false, 'old disclosure does not cover the new target')
    assert.equal(view.skipped, 'skipped_notice')
    const needsAck = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true } })
    assert.equal(needsAck.status, 409)
    assert.equal(needsAck.json.code, 'PROCESS_MODEL_NOTICE_REQUIRED')
    const reAcked = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(reAcked.status, 200)
    assert.equal(reAcked.json.processModel.noticeSeen, true)
    assert.equal(reAcked.json.processModel.fingerprint, processModelFingerprint('other-p', 'other-m'))
    assert.equal(audits(store, 'process_model_notice_issued').length, 2, 'new target = new disclosure row')

    // Background model off → cannot enable the process model (fail closed).
    await call('/api/settings/background-model', { method: 'POST', body: { mode: 'off' } })
    const noTarget = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(noTarget.status, 409)
    assert.equal(noTarget.json.code, 'PROCESS_MODEL_MODEL_REQUIRED')
  })
})

test('v2.2 §4.6: POST /api/settings/process-model accepts perProcess (whitelist-only, non-bool dropped, unknown ignored) and GET echoes it; defaults are both false', async () => {
  await withServer(async ({ store, call }) => {
    const before = (await call('/api/settings')).json.processModel
    assert.deepEqual(before.perProcess, { narrative: false, metacognition: false })
    const bad = await call('/api/settings/process-model', {
      method: 'POST', body: { perProcess: { narrative: true }, enabled: 'yes' },
    })
    assert.equal(bad.status, 400)
    const badShape = await call('/api/settings/process-model', { method: 'POST', body: { perProcess: true } })
    assert.equal(badShape.status, 400)
    // Master stays off; perProcess can be stored (no ack required while off).
    const on = await call('/api/settings/process-model', {
      method: 'POST', body: { perProcess: { narrative: true, metacognition: 'yes', unknown: true } },
    })
    assert.equal(on.status, 200)
    assert.equal(on.json.ok, true)
    assert.equal(on.json.processModel.enabled, false)
    assert.deepEqual(on.json.processModel.perProcess, { narrative: true, metacognition: false })
    let view = (await call('/api/settings')).json.processModel
    assert.equal(view.enabled, false)
    assert.deepEqual(view.perProcess, { narrative: true, metacognition: false })
    // Master on (with ack) keeps the per-process opt-in intact.
    const acked = await call('/api/settings/process-model', {
      method: 'POST', body: { enabled: true, acknowledgeNotice: true, perProcess: { metacognition: true } },
    })
    assert.equal(acked.status, 200)
    view = (await call('/api/settings')).json.processModel
    assert.equal(view.enabled, true)
    assert.deepEqual(view.perProcess, { narrative: true, metacognition: true })
    // Observability mirror carries the same view + call counters.
    const obs = (await call('/api/observability')).json
    assert.deepEqual(obs.model.processModel.perProcess, { narrative: true, metacognition: true })
    assert.equal(obs.model.processModel.callsToday, 0)
    assert.equal(obs.model.processModel.lastOutcome, null)
    assert.equal(obs.model.processModel.enabled, true)
    assert.equal(obs.model.processModel.noticeSeen, true)
    void store
  })
})

test('v2.2 audit-v220 P1: an un-acknowledged target/version change cannot be silently re-bound; explicit ack re-arms, legacy v1 ack stays invalid', async () => {
  await withServer(async ({ store, call, dir }) => {
    const acked = await call('/api/settings/process-model', {
      method: 'POST', body: { enabled: true, acknowledgeNotice: true },
    })
    assert.equal(acked.status, 200)
    const oldFp = processModelFingerprint('main-p', 'main-m')
    assert.equal(acked.json.processModel.fingerprint, oldFp)
    // Change the background target: the recorded disclosure no longer covers it.
    const changed = await call('/api/settings/background-model', {
      method: 'POST', body: { mode: 'dsh', provider: 'other-p', model: 'other-m' },
    })
    assert.equal(changed.status, 200)
    // (a) perProcess-only POST must 409 and write nothing (no fingerprint
    // re-bind to the old seenAt, no perProcess change).
    const bypass = await call('/api/settings/process-model', {
      method: 'POST', body: { perProcess: { narrative: true } },
    })
    assert.equal(bypass.status, 409)
    assert.equal(bypass.json.code, 'PROCESS_MODEL_NOTICE_REQUIRED')
    assert.equal(bypass.json.noticeRequired, true)
    let view = (await call('/api/settings')).json.processModel
    assert.equal(view.noticeSeen, false)
    assert.equal(view.skipped, 'skipped_notice')
    assert.equal(view.fingerprint, oldFp, 'fingerprint must not be re-bound without ack')
    assert.equal(view.perProcess.narrative, false, 'refused request wrote nothing')
    assert.equal(audits(store, 'process_model_notice_issued').length, 1)
    // (b) off → on without ack must 409 as well (off cannot pre-bind the new target).
    const off = await call('/api/settings/process-model', { method: 'POST', body: { enabled: false } })
    assert.equal(off.status, 200)
    view = (await call('/api/settings')).json.processModel
    assert.equal(view.fingerprint, oldFp, 'disabling must not write the new fingerprint')
    const onAgain = await call('/api/settings/process-model', { method: 'POST', body: { enabled: true } })
    assert.equal(onAgain.status, 409)
    assert.equal(onAgain.json.code, 'PROCESS_MODEL_NOTICE_REQUIRED')
    view = (await call('/api/settings')).json.processModel
    assert.equal(view.enabled, false)
    assert.equal(view.noticeSeen, false)
    assert.equal(view.fingerprint, oldFp)
    // (c) explicit ack for the new target succeeds, writes seenAt + new
    // fingerprint, and audits a fresh notice row.
    const reAcked = await call('/api/settings/process-model', {
      method: 'POST', body: { enabled: true, acknowledgeNotice: true, perProcess: { narrative: true } },
    })
    assert.equal(reAcked.status, 200)
    assert.equal(reAcked.json.processModel.noticeSeen, true)
    assert.equal(reAcked.json.processModel.fingerprint, processModelFingerprint('other-p', 'other-m'))
    assert.deepEqual(reAcked.json.processModel.perProcess, { narrative: true, metacognition: false })
    assert.equal(audits(store, 'process_model_notice_issued').length, 2)
    // (d) a legacy v1 acknowledgement is neither accepted nor silently
    // upgraded to the v2 fingerprint by a perProcess update.
    const v1Fp = processModelFingerprint('other-p', 'other-m', 'process_model')
    writeUiSettings(dir, {
      processModel: {
        enabled: true, noticeSeenAt: 1234, noticeFingerprint: v1Fp,
        perProcess: { narrative: false, metacognition: false },
      },
    })
    const v1Bypass = await call('/api/settings/process-model', {
      method: 'POST', body: { perProcess: { narrative: true } },
    })
    assert.equal(v1Bypass.status, 409)
    assert.equal(v1Bypass.json.code, 'PROCESS_MODEL_NOTICE_REQUIRED')
    view = (await call('/api/settings')).json.processModel
    assert.equal(view.noticeSeen, false)
    assert.equal(view.skipped, 'skipped_notice')
    assert.equal(view.fingerprint, v1Fp, 'legacy fingerprint must not be upgraded silently')
    assert.equal(audits(store, 'process_model_notice_issued').length, 2)
    const v2ReAck = await call('/api/settings/process-model', {
      method: 'POST', body: { enabled: true, acknowledgeNotice: true },
    })
    assert.equal(v2ReAck.status, 200)
    assert.equal(v2ReAck.json.processModel.fingerprint, processModelFingerprint('other-p', 'other-m'))
    assert.equal(audits(store, 'process_model_notice_issued').length, 3, 'v1 ack does not cover v2')
  })
})
