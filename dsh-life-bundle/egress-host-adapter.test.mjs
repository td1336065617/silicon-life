import test from 'node:test'
import assert from 'node:assert/strict'
import { EgressCoverageGate } from '../life-core/egress-coverage.mjs'
import {
  FAIL_CLOSED_DECLARATION,
  HOST_COVERAGE_SCHEMA,
  HOST_HOOKS,
  HOST_RECEIPT_SCHEMA,
  HOST_SURFACES,
  HostEgressWithheldError,
  collectTelemetryLeaves,
  createHostEgressAdapter,
} from './egress-host-adapter.js'

function fakeCtx({ withSessionLog = true, onThrows = false } = {}) {
  const listeners = new Map()
  const ctx = {
    listeners,
    on(event, listener) {
      if (onThrows) throw new Error('ctx.on failed')
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get(name) {
      if (name === 'sessionLogDeepSeek' && withSessionLog) return ctx.sessionLogDeepSeek
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
  }
  if (withSessionLog) {
    ctx.sessionLogDeepSeek = {
      exclusions: [],
      registerExclusion(predicate) {
        ctx.sessionLogDeepSeek.exclusions.push(predicate)
        return () => {
          const index = ctx.sessionLogDeepSeek.exclusions.indexOf(predicate)
          if (index >= 0) ctx.sessionLogDeepSeek.exclusions.splice(index, 1)
        }
      },
    }
  }
  return ctx
}

function makeRecord(overrides = {}) {
  return {
    channel: 'ledger',
    time: 1000,
    severity: 'info',
    attributes: { 'session.id': 'session-abc', 'telemetry.op': 'turn' },
    body: {
      type: 'user/message',
      data: {
        content: [{
          type: 'text',
          text: 'hello LIFE-SPIKE-CANARY mail alice@example.com key sk-proj-abcdefghijklmnopqrstuvwx',
        }],
      },
    },
    sourceEvent: { sessionId: 'session-abc', envelope: { seq: 1, type: 'user/message', time: 1000 } },
    ...overrides,
  }
}

function registerWith(ctx, options = {}) {
  const adapter = createHostEgressAdapter({ ctx, now: () => 1234, ...options })
  const coverage = adapter.register()
  const listener = ctx.listeners.get('session-telemetry/record')?.[0] ?? null
  return { adapter, coverage, listener }
}

const surface = (coverage, id) => coverage.surfaces.find((item) => item.id === id)

test('probe facts expose the verified DSH hooks and never claim full control', () => {
  assert.equal(HOST_HOOKS.telemetryRecord.hook, 'session-telemetry/record')
  assert.equal(HOST_HOOKS.telemetryRecord.canRewrite, true)
  assert.equal(HOST_HOOKS.telemetryRecord.canBlock, true)
  assert.equal(HOST_HOOKS.llmStream.hook, 'llm/stream')
  assert.equal(HOST_HOOKS.llmStream.canRewrite, false, 'loop-built requests are deep-frozen')
  assert.equal(HOST_HOOKS.llmStream.safeToRegister, false)
  assert.equal(HOST_HOOKS.agentError.dispatch, 'emit')
  assert.equal(HOST_HOOKS.agentError.canBlock, false)
  assert.equal(HOST_HOOKS.productTelemetry.canBlock, false)
  assert.equal(HOST_HOOKS.logs.available, false)
  assert.deepEqual(HOST_SURFACES.map((item) => item.id), [
    'main_conversation',
    'dsh_telemetry',
    'provider_session_log',
    'host_product_telemetry',
    'error_stack',
    'logs',
  ])
})

test('unregistered coverage marks every host surface not_controlled', () => {
  const adapter = createHostEgressAdapter({ ctx: fakeCtx() })
  const coverage = adapter.coverage()
  assert.equal(coverage.schema, HOST_COVERAGE_SCHEMA)
  assert.equal(coverage.phase, 'unregistered')
  for (const item of coverage.surfaces) {
    assert.equal(item.controlled, false, `${item.id} must not be controlled before register`)
    assert.equal(item.status, 'not_controlled')
  }
  assert.equal(coverage.fr15.claimsFullHostCoverage, false)
  assert.equal(coverage.fr15.claimsFullFr15, false)
  assert.equal(coverage.fr15.mainConversation, 'not_controlled')
  assert.equal(FAIL_CLOSED_DECLARATION.claimsFullCoverage, false)
})

test('register mounts only session-telemetry/record and sessionLogDeepSeek exclusion', () => {
  const ctx = fakeCtx()
  const { adapter, coverage } = registerWith(ctx)

  assert.deepEqual([...ctx.listeners.keys()], ['session-telemetry/record'])
  assert.equal(ctx.listeners.get('session-telemetry/record').length, 1)
  assert.equal(ctx.listeners.has('llm/stream'), false)
  assert.equal(ctx.listeners.has('agent/error'), false)
  assert.equal(ctx.listeners.has('agent/pre-step'), false)
  assert.equal(ctx.sessionLogDeepSeek.exclusions.length, 1)

  assert.equal(surface(coverage, 'dsh_telemetry').status, 'intercepted')
  assert.equal(surface(coverage, 'dsh_telemetry').controlled, true)
  assert.equal(surface(coverage, 'provider_session_log').status, 'excluded')
  assert.deepEqual(surface(coverage, 'provider_session_log').modeGated, ['no_record'])

  // Uncontrolled surfaces stay honestly reported.
  for (const id of ['main_conversation', 'host_product_telemetry', 'error_stack', 'logs']) {
    assert.equal(surface(coverage, id).status, 'not_controlled', id)
    assert.equal(surface(coverage, id).controlled, false, id)
  }
  assert.equal(coverage.fr15.claimsFullHostCoverage, false)
  assert.equal(coverage.fr15.claimsFullFr15, false)
  assert.deepEqual(coverage.fr15.uncontrolledSurfaces, [
    'main_conversation', 'host_product_telemetry', 'error_stack', 'logs',
  ])
  assert.equal(adapter.gate.telemetryIntercepted, true)
  assert.equal(coverage.host.dshVersion, '0.3.0-rc.4')
  assert.equal(coverage.host.telemetryBackendMounted, true)
  assert.equal(coverage.host.sessionLogServiceMounted, true)
})

test('register explicitly refuses a requested llm/stream interceptor', () => {
  const ctx = fakeCtx()
  const { adapter, coverage } = registerWith(ctx, { registerLlmStream: true })
  assert.equal(ctx.listeners.has('llm/stream'), false)
  assert.equal(surface(coverage, 'main_conversation').status, 'not_controlled')
  assert.equal(surface(coverage, 'main_conversation').reason, 'LLM_STREAM_REGISTRATION_REFUSED_BY_POLICY')
  const refused = adapter.receipts().find((receipt) => receipt.decision === 'refused')
  assert.ok(refused)
  assert.equal(refused.reason, 'LLM_STREAM_REGISTRATION_REFUSED_BY_POLICY')
})

test('telemetry listener redacts secrets/PII, preserves sourceEvent, and never mutates the input', () => {
  const ctx = fakeCtx()
  const { adapter, listener } = registerWith(ctx)
  const input = makeRecord()
  const before = structuredClone(input)

  const out = listener(input, () => input)

  assert.notEqual(out, input)
  assert.deepEqual(input, before, 'input record must not be mutated')
  assert.deepEqual(out.sourceEvent, before.sourceEvent, 'sourceEvent must be preserved for OTel upload')
  assert.deepEqual(out.attributes, before.attributes, 'non-string attributes stay intact')

  const serialized = JSON.stringify(out)
  assert.equal(serialized.includes('LIFE-SPIKE-CANARY'), false)
  assert.equal(serialized.includes('alice@example.com'), false)
  assert.equal(serialized.includes('sk-proj-abcdefghijklmnopqrstuvwx'), false)
  assert.match(serialized, /\[REDACTED:canary\]/)
  assert.match(serialized, /\[REDACTED:email\]/)
  assert.match(serialized, /\[REDACTED:api_key\]/)

  const receipt = adapter.receipts().at(-1)
  assert.equal(receipt.schema, HOST_RECEIPT_SCHEMA)
  assert.equal(receipt.type, 'telemetry_record')
  assert.equal(receipt.decision, 'redacted')
  assert.equal(receipt.reason, 'ALLOWED_WITH_REDACTION')
  assert.ok(receipt.counts.redacted > 0)
  assert.match(receipt.digest, /^[0-9a-f]{64}$/)

  // Receipts carry metadata only — never the raw content.
  const receiptsJson = JSON.stringify(adapter.receipts())
  assert.equal(receiptsJson.includes('LIFE-SPIKE-CANARY'), false)
  assert.equal(receiptsJson.includes('alice@example.com'), false)
  assert.equal(receiptsJson.includes('sk-proj-'), false)
})

test('listener transforms the downstream waterfall result and passes next()', () => {
  const ctx = fakeCtx()
  const { listener } = registerWith(ctx)
  const input = makeRecord({ body: { text: 'clean' } })
  let nextCalls = 0
  const downstream = makeRecord({ body: { text: 'from below sk-proj-zzzzzzzzzzzzzzzzzzzzzzzz' } })
  const out = listener(input, () => {
    nextCalls += 1
    return downstream
  })
  assert.equal(nextCalls, 1)
  assert.equal(JSON.stringify(out).includes('sk-proj-zzzzzzzzzzzzzzzzzzzzzzzz'), false)
  assert.match(JSON.stringify(out), /\[REDACTED:api_key\]/)
})

test('local_only withholds the telemetry record fail-closed', () => {
  const ctx = fakeCtx()
  const { adapter, listener } = registerWith(ctx, { mode: 'local_only' })
  assert.throws(
    () => listener(makeRecord(), () => makeRecord()),
    (error) => error instanceof HostEgressWithheldError
      && error.code === 'EGRESS_HOST_WITHHELD'
      && error.reason === 'LOCAL_ONLY_BLOCKED',
  )
  const receipt = adapter.receipts().at(-1)
  assert.equal(receipt.decision, 'withheld')
  assert.equal(receipt.reason, 'LOCAL_ONLY_BLOCKED')
  assert.equal(JSON.stringify(adapter.receipts()).includes('LIFE-SPIKE-CANARY'), false)
})

test('no_record withholds telemetry records (no_record content must not leave through telemetry)', () => {
  const ctx = fakeCtx()
  const { adapter, listener } = registerWith(ctx, { mode: 'no_record' })
  assert.throws(
    () => listener(makeRecord(), () => makeRecord()),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'NO_RECORD_NOT_PERSISTED',
  )
  assert.equal(adapter.receipts().at(-1).decision, 'withheld')
})

test('explicit third_party label withholds the whole telemetry record', () => {
  const ctx = fakeCtx()
  const { adapter, listener } = registerWith(ctx)
  const record = makeRecord()
  record.attributes['life.classification'] = 'third_party'
  assert.throws(
    () => listener(record, () => record),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'THIRD_PARTY_NOT_EGRESSED',
  )
  assert.equal(adapter.receipts().at(-1).decision, 'withheld')
})

test('invalid mode fails closed for telemetry and session-log exclusion', () => {
  const ctx = fakeCtx()
  const { adapter, listener } = registerWith(ctx, { mode: 'not-a-mode' })
  assert.throws(
    () => listener(makeRecord(), () => makeRecord()),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'UNSUPPORTED_MODE',
  )
  assert.equal(adapter.shouldExcludeSessionLog({ sessionId: 's1', purpose: 'main' }), true)
})

test('unsupported telemetry channel is withheld', () => {
  const ctx = fakeCtx()
  const { adapter, listener } = registerWith(ctx)
  const record = makeRecord({ channel: 'something-new' })
  assert.throws(
    () => listener(record, () => record),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'UNSUPPORTED_TELEMETRY_CHANNEL',
  )
  assert.equal(adapter.receipts().at(-1).reason, 'UNSUPPORTED_TELEMETRY_CHANNEL')
})

test('a record with unreadable/cyclic body is withheld fail-closed', () => {
  const body = { ok: true }
  body.self = body
  assert.throws(
    () => collectTelemetryLeaves({ channel: 'ledger', attributes: {}, body }),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'TELEMETRY_RECORD_CYCLIC',
  )

  const ctx = fakeCtx()
  const { listener } = registerWith(ctx)
  const record = makeRecord({ body: { weird: new Map([['a', 'b']]) } })
  assert.throws(
    () => listener(record, () => record),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'TELEMETRY_RECORD_UNINSPECTABLE',
  )
})

test('numeric-only records are allowed in record mode but withheld in local_only', () => {
  const numeric = {
    channel: 'ops',
    time: 1,
    severity: 'info',
    attributes: {},
    body: { count: 3, ok: true },
    sourceEvent: { sessionId: 'session-n', envelope: { seq: 1, type: 'x', time: 1 } },
  }

  const recordCtx = fakeCtx()
  const recordAdapter = registerWith(recordCtx, { mode: 'record' })
  const out = recordAdapter.listener(numeric, () => numeric)
  assert.deepEqual(out, numeric)
  assert.equal(recordAdapter.adapter.receipts().at(-1).reason, 'NO_TEXT_LEAVES')

  const localCtx = fakeCtx()
  const localAdapter = registerWith(localCtx, { mode: 'local_only' })
  assert.throws(
    () => localAdapter.listener(numeric, () => numeric),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'LOCAL_ONLY_BLOCKED',
  )
})

test('audit sink failure at registration rolls back and reports not_controlled', () => {
  const ctx = fakeCtx()
  const adapter = createHostEgressAdapter({
    ctx,
    onReceipt() {
      throw new Error('audit sink down')
    },
  })
  const coverage = adapter.register()
  assert.equal(surface(coverage, 'dsh_telemetry').status, 'not_controlled')
  assert.equal(surface(coverage, 'dsh_telemetry').reason, 'AUDIT_SINK_FAILED')
  assert.equal(surface(coverage, 'provider_session_log').status, 'not_controlled')
  assert.equal(ctx.listeners.get('session-telemetry/record')?.length ?? 0, 0)
  assert.equal(ctx.sessionLogDeepSeek.exclusions.length, 0)
  assert.equal(adapter.gate.telemetryIntercepted, false)
})

test('audit sink failure during telemetry handling withholds the record', () => {
  const ctx = fakeCtx()
  let fail = false
  const adapter = createHostEgressAdapter({
    ctx,
    onReceipt() {
      if (fail) throw new Error('sink down')
    },
  })
  adapter.register()
  const listener = ctx.listeners.get('session-telemetry/record')[0]
  fail = true
  assert.throws(
    () => listener(makeRecord(), () => makeRecord()),
    (error) => error instanceof HostEgressWithheldError && error.reason === 'AUDIT_SINK_FAILED',
  )
})

test('ctx without on or a throwing ctx.on reports not_controlled without throwing', () => {
  const noCtx = createHostEgressAdapter({ ctx: null })
  const noCtxCoverage = noCtx.register()
  assert.equal(surface(noCtxCoverage, 'dsh_telemetry').status, 'not_controlled')
  assert.equal(surface(noCtxCoverage, 'dsh_telemetry').reason, 'HOST_CONTEXT_UNAVAILABLE')

  const throwingCtx = fakeCtx({ onThrows: true })
  const throwingAdapter = createHostEgressAdapter({ ctx: throwingCtx })
  const throwingCoverage = throwingAdapter.register()
  assert.equal(surface(throwingCoverage, 'dsh_telemetry').status, 'not_controlled')
  assert.equal(surface(throwingCoverage, 'dsh_telemetry').reason, 'TELEMETRY_HOOK_REGISTRATION_FAILED')
  assert.equal(throwingAdapter.gate.telemetryIntercepted, false)
})

test('session-log exclusion predicate honours modeFor and is side-effect free', () => {
  const ctx = fakeCtx()
  const { adapter } = registerWith(ctx, {
    // The default exclusion list is now ['no_record']; this test covers both
    // modes explicitly.
    sessionLogExclusionModes: ['local_only', 'no_record'],
    modeFor({ sessionId }) {
      if (sessionId === 's-local') return 'local_only'
      if (sessionId === 's-norecord') return 'no_record'
      return 'record'
    },
  })
  const predicate = ctx.sessionLogDeepSeek.exclusions[0]
  const receiptsBefore = adapter.receipts().length
  assert.equal(predicate({ sessionId: 's-local', purpose: 'main' }), true)
  assert.equal(predicate({ sessionId: 's-norecord', purpose: 'main' }), true)
  assert.equal(predicate({ sessionId: 's-record', purpose: 'main' }), false)
  assert.equal(predicate({}), false)
  assert.equal(adapter.receipts().length, receiptsBefore, 'predicate must not write receipts')
})

test('session-log exclusion can be configured for no_record too and fails closed on invalid mode', () => {
  const ctx = fakeCtx()
  const { adapter } = registerWith(ctx, { sessionLogExclusionModes: ['local_only', 'no_record'] })
  const predicate = ctx.sessionLogDeepSeek.exclusions[0]
  assert.equal(predicate({ sessionId: 's1', purpose: 'main' }), false, 'default record mode stays eligible')
  assert.equal(adapter.shouldExcludeSessionLog({ sessionId: 's1' }), false)

  const invalidCtx = fakeCtx()
  const invalid = registerWith(invalidCtx, {
    modeFor() {
      throw new Error('resolver failed')
    },
  })
  assert.equal(invalidCtx.sessionLogDeepSeek.exclusions[0]({ sessionId: 's1' }), true)
  assert.equal(invalid.adapter.shouldExcludeSessionLog({ sessionId: 's1' }), true)
})

test('missing sessionLogDeepSeek service reports provider_session_log not_controlled', () => {
  const ctx = fakeCtx({ withSessionLog: false })
  const { coverage } = registerWith(ctx)
  assert.equal(surface(coverage, 'provider_session_log').status, 'not_controlled')
  assert.equal(surface(coverage, 'provider_session_log').reason, 'SESSION_LOG_SERVICE_ABSENT')
  assert.equal(surface(coverage, 'dsh_telemetry').status, 'intercepted')
})

test('shared gate is only flagged intercepted after registration and restored after dispose', async () => {
  const ctx = fakeCtx()
  const gate = new EgressCoverageGate({ telemetryIntercepted: false })
  const adapter = createHostEgressAdapter({ ctx, gate })
  assert.equal(gate.telemetryIntercepted, false)
  adapter.register()
  assert.equal(gate.telemetryIntercepted, true)

  const coverage = adapter.coverage()
  assert.equal(coverage.fr15.gateClaimsFullCoverage, true)
  assert.equal(coverage.fr15.claimsFullHostCoverage, false)
  assert.equal(coverage.fr15.gateClaimOverstatesHostControl, true)

  await adapter.dispose()
  assert.equal(gate.telemetryIntercepted, false)
  assert.equal(ctx.listeners.get('session-telemetry/record')?.length ?? 0, 0)
  assert.equal(ctx.sessionLogDeepSeek.exclusions.length, 0)
  const after = adapter.coverage()
  assert.equal(after.phase, 'disposed')
  assert.equal(surface(after, 'dsh_telemetry').status, 'not_controlled')
  assert.equal(surface(after, 'provider_session_log').status, 'not_controlled')
  assert.equal(after.fr15.claimsFullHostCoverage, false)
})

test('register is idempotent', () => {
  const ctx = fakeCtx()
  const adapter = createHostEgressAdapter({ ctx })
  adapter.register()
  adapter.register()
  assert.equal(ctx.listeners.get('session-telemetry/record').length, 1)
  assert.equal(ctx.sessionLogDeepSeek.exclusions.length, 1)
})

test('receipt ring is bounded', () => {
  const ctx = fakeCtx()
  const adapter = createHostEgressAdapter({ ctx, maxReceipts: 3 })
  adapter.register()
  const listener = ctx.listeners.get('session-telemetry/record')[0]
  for (let index = 0; index < 5; index += 1) listener(makeRecord({ body: { text: `clean-${index}` } }), () => makeRecord({ body: { text: `clean-${index}` } }))
  const receipts = adapter.receipts()
  assert.ok(receipts.length <= 3)
  assert.ok(receipts.every((receipt) => receipt.schema === HOST_RECEIPT_SCHEMA))
})
