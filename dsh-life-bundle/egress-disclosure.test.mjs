import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EgressCoverageGate } from '../life-core/egress-coverage.mjs'
import { HostEgressWithheldError } from './egress-host-adapter.js'
import {
  FIRST_DAY_DISCLOSURE,
  NO_RECORD_NOTICE,
  attachHostEgress,
  apply,
} from './capture.js'

const SECRET_RECORD_TEXT = 'hello LIFE-SPIKE-CANARY mail alice@example.com key sk-proj-abcdefghijklmnopqrstuvwx'

function telemetryRecord(sessionId) {
  const text = SECRET_RECORD_TEXT
  return {
    channel: 'ledger',
    time: 1000,
    severity: 'info',
    attributes: { 'session.id': sessionId, 'telemetry.op': 'turn' },
    body: { type: 'user/message', data: { content: [{ type: 'text', text }] } },
    sourceEvent: { sessionId, envelope: { seq: 1, type: 'user/message', time: 1000 } },
  }
}

function fakeHostCtx({ sessionLog = { exclusions: [], registerExclusion(fn) { this.exclusions.push(fn); return () => { const i = this.exclusions.indexOf(fn); if (i >= 0) this.exclusions.splice(i, 1) } } } } = {}) {
  const listeners = new Map()
  const effects = []
  const commands = []
  const ctx = {
    listeners,
    effects,
    commands: { register(definition) { commands.push(definition); return () => {} } },
    llm: { stream: async function* () {} },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    provide() {},
    get(name) {
      if (name === 'sessionLogDeepSeek') return sessionLog
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
    agents: { get: () => undefined },
    sessionPersistence: {},
    logger: { warn() {} },
  }
  return { ctx, listeners, effects, commands, sessionLog }
}

test('first-day disclosure names DeepSeek, the qianwen route, reviewers and retention boundaries', () => {
  const text = FIRST_DAY_DISCLOSURE
  for (const required of ['DeepSeek', 'qianwen', '6.3Astra', 'Gemini', '留存', 'not_controlled', 'no_record', 'life.db', 'unknown', 'bootstrap']) {
    assert.ok(text.includes(required), `first-day disclosure must mention ${required}`)
  }
  assert.match(text, /不提供零出站/)
  assert.match(text, /没有虚构的过去|记忆从今天开始/)
  assert.equal(/零外发/.test(text), false, 'must not promise zero egress')
})

test('no_record notice states cloud and DSH retention instead of promising local-only', () => {
  const text = NO_RECORD_NOTICE
  for (const required of ['life.db', '云端模型', 'DeepSeek', 'qianwen', 'DSH', '留存']) {
    assert.ok(text.includes(required), `no_record notice must mention ${required}`)
  }
  assert.equal(/不再外发|零出站|不会外发/.test(text), false)
})

test('attachHostEgress registers only telemetry redaction and session-log exclusion, and reports not_controlled honestly', () => {
  const { ctx, listeners, sessionLog } = fakeHostCtx()
  const gate = new EgressCoverageGate()
  const logs = []
  const noRecord = new Set()
  const adapter = attachHostEgress(ctx, gate, { noRecord, log: (kind, data) => logs.push({ kind, ...data }) })

  assert.deepEqual([...listeners.keys()], ['session-telemetry/record'])
  assert.equal(sessionLog.exclusions.length, 1)
  assert.equal(gate.telemetryIntercepted, true)

  const coverage = adapter.coverage()
  assert.deepEqual(coverage.controlledSurfaces, ['dsh_telemetry', 'provider_session_log'])
  assert.deepEqual(coverage.uncontrolledSurfaces, [
    'main_conversation', 'host_product_telemetry', 'error_stack', 'logs',
  ])
  assert.equal(coverage.fr15.claimsFullFr15, false)
  assert.equal(coverage.fr15.claimsFullHostCoverage, false)

  const hostLog = logs.find((entry) => entry.kind === 'capture/egress-host')
  assert.ok(hostLog, 'register must log the host-boundary coverage')
  assert.deepEqual(hostLog.notControlled, [
    'main_conversation', 'host_product_telemetry', 'error_stack', 'logs',
  ])
  assert.equal(hostLog.claimsFullFr15, false)
  assert.deepEqual(hostLog.sessionLogExclusionModes, ['no_record'])
})

test('telemetry is redacted for normal sessions and withheld for no_record sessions; receipts never carry raw content', async () => {
  const { ctx, listeners, sessionLog } = fakeHostCtx()
  const gate = new EgressCoverageGate()
  const logs = []
  const noRecord = new Set(['sess-no-record'])
  const adapter = attachHostEgress(ctx, gate, { noRecord, log: (kind, data) => logs.push({ kind, ...data }) })
  const listener = listeners.get('session-telemetry/record')[0]

  const normal = telemetryRecord('sess-normal')
  const redacted = listener(normal, () => normal)
  const serialized = JSON.stringify(redacted)
  assert.equal(serialized.includes('LIFE-SPIKE-CANARY'), false)
  assert.equal(serialized.includes('alice@example.com'), false)
  assert.match(serialized, /\[REDACTED:canary\]/)
  assert.equal(JSON.stringify(normal).includes('LIFE-SPIKE-CANARY'), true, 'input must not be mutated')

  const sensitive = telemetryRecord('sess-no-record')
  assert.throws(
    () => listener(sensitive, () => sensitive),
    (error) => error instanceof HostEgressWithheldError
      && error.code === 'EGRESS_HOST_WITHHELD'
      && error.reason === 'NO_RECORD_NOT_PERSISTED',
  )

  // Session-log upload is excluded only for the no_record session.
  const exclude = sessionLog.exclusions[0]
  assert.equal(exclude({ sessionId: 'sess-no-record', purpose: 'dsh_session_log' }), true)
  assert.equal(exclude({ sessionId: 'sess-normal', purpose: 'dsh_session_log' }), false)

  const serializedLogs = JSON.stringify(logs)
  assert.equal(serializedLogs.includes('LIFE-SPIKE-CANARY'), false)
  assert.equal(serializedLogs.includes('alice@example.com'), false)
  assert.ok(logs.some((entry) => entry.kind === 'capture/egress-receipt' && entry.decision === 'withheld'))
  assert.ok(logs.some((entry) => entry.kind === 'capture/egress-receipt' && entry.decision === 'redacted'))

  await adapter.dispose()
  assert.equal(ctx.listeners.get('session-telemetry/record').length, 0)
  assert.equal(sessionLog.exclusions.length, 0)
  assert.equal(gate.telemetryIntercepted, false)
})

test('capture.apply wires the host adapter, injects the disclosure once, and updates no_record wording', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-egress-disclosure-'))
  const logPath = join(dir, 'events.ndjson')
  const { ctx, listeners, effects, commands, sessionLog } = fakeHostCtx()
  try {
    apply(ctx, { root: dir, subjectId: 'default', logPath })

    // Host boundary hooks are mounted; no llm/stream or agent/error listener.
    assert.ok(listeners.has('session-telemetry/record'))
    assert.equal(listeners.has('llm/stream'), false)
    assert.equal(listeners.has('agent/error'), false)
    assert.equal(sessionLog.exclusions.length, 1)

    const logLines = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const hostLog = logLines.find((entry) => entry.kind === 'capture/egress-host')
    assert.ok(hostLog, 'apply must log host egress coverage')
    assert.deepEqual(hostLog.controlled, ['dsh_telemetry', 'provider_session_log'])
    assert.deepEqual(hostLog.notControlled, [
      'main_conversation', 'host_product_telemetry', 'error_stack', 'logs',
    ])
    assert.equal(hostLog.claimsFullFr15, false)

    // First pre-step injects the first-day disclosure with the provider and
    // retention boundaries; the second pre-step does not repeat it.
    const preStep = listeners.get('agent/pre-step')[0]
    const payload = { agent: { session: { id: 'sess-A' } }, turn: 1 }
    const decision = await preStep(payload, async () => ({ kind: 'enter', messages: [] }))
    const firstDay = decision.messages.find((message) => message.content?.[0]?.text?.includes('<life-first-day>'))
    assert.ok(firstDay, 'first pre-step must inject <life-first-day>')
    const text = firstDay.content[0].text
    for (const required of ['DeepSeek', 'qianwen', '6.3Astra', 'Gemini', 'not_controlled', 'no_record', '留存']) {
      assert.ok(text.includes(required), `injected disclosure must mention ${required}`)
    }
    const again = await preStep({ agent: { session: { id: 'sess-A' } }, turn: 2 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(again.messages.some((message) => message.content?.[0]?.text?.includes('<life-first-day>')), false)

    // /life-norecord wording names cloud and DSH retention.
    const norecord = commands.find((command) => command.name === 'life-norecord')
    const norecordResult = norecord.handler({ agent: { session: { id: 'sess-A' } } })
    assert.ok(norecordResult.text.includes(NO_RECORD_NOTICE))
    for (const required of ['life.db', '云端模型', 'DeepSeek', 'qianwen', 'DSH', '留存']) {
      assert.ok(norecordResult.text.includes(required), `no_record text must mention ${required}`)
    }

    // no_record session: session-log upload excluded and telemetry withheld.
    assert.equal(sessionLog.exclusions[0]({ sessionId: 'sess-A', purpose: 'dsh_session_log' }), true)
    assert.equal(sessionLog.exclusions[0]({ sessionId: 'sess-B', purpose: 'dsh_session_log' }), false)
    const telemetry = listeners.get('session-telemetry/record')[0]
    const sensitive = telemetryRecord('sess-A')
    assert.throws(
      () => telemetry(sensitive, () => sensitive),
      (error) => error instanceof HostEgressWithheldError && error.reason === 'NO_RECORD_NOT_PERSISTED',
    )

    // /life-exit uses the same no_record wording and two-step confirmation.
    const exit = commands.find((command) => command.name === 'life-exit')
    const firstStep = exit.handler({ agent: { session: { id: 'sess-C' } }, rawInput: '' })
    assert.ok(firstStep.text.includes(NO_RECORD_NOTICE))
    const secondStep = exit.handler({ agent: { session: { id: 'sess-C' } }, rawInput: 'confirm' })
    assert.ok(secondStep.text.includes(NO_RECORD_NOTICE))

    // No raw secret reaches the audit log.
    const allLogs = readFileSync(logPath, 'utf8')
    assert.equal(allLogs.includes('LIFE-SPIKE-CANARY'), false)
    assert.equal(allLogs.includes('alice@example.com'), false)
  } finally {
    for (const dispose of effects.reverse()) {
      try { await dispose() } catch {}
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('client panel discloses providers, reviewers, retention and not_controlled surfaces, and promises no local_only mode', () => {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  for (const required of ['DeepSeek', 'qianwen', '6.3Astra', 'Gemini', 'not_controlled', 'no_record', 'DSH', 'life.db']) {
    assert.ok(source.includes(required), `client panel must mention ${required}`)
  }
  assert.match(source, /不提供零出站（local_only）模式/)
  assert.equal(/零外发/.test(source), false)
})
