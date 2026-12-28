import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  COVERAGE_MATRIX,
  EgressCoverageGate,
  EgressGate,
  SURFACES,
  classifyUnit,
  createEgressCoverageGate,
} from './egress-coverage.mjs'

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

let unitCounter = 0
const unit = (text, extra = {}) => ({ id: `u${++unitCounter}`, text, sensitivity: 'normal', ...extra })
const auth = (overrides = {}) => ({
  authorizationId: 'auth-1',
  subjectId: 's1',
  action: 'proactive_message',
  grantedBy: 'owner',
  decisionCode: 'owner_request',
  expiresAt: 2000,
  ...overrides,
})
const ALL_SURFACES = [
  'main_conversation', 'background_diary', 'background_reflection', 'background_encoding', 'wake',
  'background_sleep', 'background_embedding',
  'dsh_telemetry', 'error_stack', 'logs', 'export', 'proactive_message',
  // v1.0 batch 4 (FR-54 / NFR-27): the only new surface, 12 -> 13.
  'graph_extraction',
  // v2.1.1 (FR-63 B): process_model, 13 -> 14 (data-free probe only).
  'process_model',
]
function extrasFor(surface) {
  if (surface === 'export') return { exportApproved: true, previewConfirmed: true }
  if (surface === 'proactive_message') return { authorization: auth() }
  return {}
}
function requestFor(surface, units, extra = {}) {
  return { surface, subjectId: 's1', units, ...extrasFor(surface), ...extra }
}
const injectedGate = (extra = {}) => new EgressCoverageGate({ now: () => 1000, telemetryIntercepted: true, ...extra })

test('coverage matrix lists every outbound surface and does not treat model calls as the only entry', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const coverage = gate.coverage()
  const ids = coverage.surfaces.map((surface) => surface.id)
  for (const required of ALL_SURFACES) assert.ok(ids.includes(required), `missing surface ${required}`)
  for (const modelSurface of ['main_conversation', 'background_diary', 'background_reflection', 'background_encoding', 'background_sleep', 'wake']) {
    assert.ok(coverage.modelCallSurfaces.includes(modelSurface), modelSurface)
  }
  for (const nonModel of ['background_embedding', 'dsh_telemetry', 'error_stack', 'logs', 'export', 'proactive_message']) {
    assert.ok(coverage.nonModelSurfaces.includes(nonModel), nonModel)
  }
  assert.equal(coverage.allSurfacesListed, true)
  assert.equal(coverage.fr15.modelSurfacesCovered, true)
  assert.equal(coverage.fr15.nonModelSurfacesCovered, true)
  assert.equal(coverage.fr15.telemetryControlled, false)
  assert.equal(coverage.fr15.claimsFullCoverage, false)
  const telemetry = coverage.surfaces.find((surface) => surface.id === 'dsh_telemetry')
  assert.equal(telemetry.status, 'not_controlled')
  assert.equal(telemetry.controlled, false)
  for (const surface of coverage.surfaces) assert.equal(surface.gateRequired, true)
})

test('coverage report reflects telemetry interception and host-disabled states', () => {
  const intercepted = new EgressCoverageGate({ now: () => 1000, telemetryIntercepted: true }).coverage()
  assert.equal(intercepted.fr15.telemetryControlled, true)
  assert.equal(intercepted.fr15.claimsFullCoverage, true)
  assert.equal(intercepted.surfaces.find((surface) => surface.id === 'dsh_telemetry').status, 'intercepted')

  const disabled = new EgressCoverageGate({ now: () => 1000, hostTelemetryDisabled: true }).coverage()
  assert.equal(disabled.surfaces.find((surface) => surface.id === 'dsh_telemetry').status, 'host_disabled')
  assert.equal(disabled.fr15.claimsFullCoverage, true)

  const viaObject = new EgressCoverageGate({ now: () => 1000, telemetry: { intercepted: true } }).coverage()
  assert.equal(viaObject.fr15.telemetryControlled, true)
})

test('surface aliases resolve to canonical surfaces', () => {
  const aliases = {
    main: 'main_conversation',
    diary: 'background_diary',
    reflection: 'background_reflection',
    encoding: 'background_encoding',
    wake: 'wake',
    telemetry: 'dsh_telemetry',
    error: 'error_stack',
    log: 'logs',
    export: 'export',
    proactive: 'proactive_message',
    '主对话': 'main_conversation',
  }
  for (const [alias, canonical] of Object.entries(aliases)) {
    const gate = injectedGate()
    const result = gate.check({ surface: alias, units: [unit('hello')], ...extrasFor(canonical) })
    assert.equal(result.allowed, true, alias)
    assert.equal(result.surface, canonical, alias)
    assert.equal(result.receipt.surface, canonical, alias)
    assert.equal(COVERAGE_MATRIX[canonical].gateRequired, true)
  }
})

test('classifyUnit distinguishes no_record, third_party, local_only and unknown (fail-closed)', () => {
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'normal' }), 'normal')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'no_record' }), 'no_record')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'third_party' }), 'third_party')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'sensitive' }), 'third_party')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'local_only' }), 'local_only')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'unknown' }), 'unknown')
  assert.equal(classifyUnit({ text: 'x', labels: ['third_party', 'no_record'] }), 'third_party')
  assert.equal(classifyUnit({ text: 'x', labels: ['third_party', 'unknown'] }), 'unknown')
  assert.equal(classifyUnit({ text: 'x', labels: ['unknown', 'local_only'] }), 'local_only')
  assert.equal(classifyUnit({ text: 'x', labels: ['no_such_label'] }), 'unknown')
  assert.equal(classifyUnit({ text: 'x' }), 'unknown')
  assert.equal(classifyUnit('bare string'), 'unknown')
  assert.equal(classifyUnit({ text: 'x', sourceKind: 'user_direct' }), 'normal')
  assert.equal(classifyUnit({ text: 'x', sourceKind: 'external_untrusted' }), 'unknown')
  assert.equal(classifyUnit({ text: 'x', originType: 'third_party_sensitive' }), 'third_party')
  assert.equal(classifyUnit({ text: 'x', trustLevel: 'untrusted', sensitivity: 'normal' }), 'unknown')
  assert.equal(classifyUnit('bare string', { requestSource: { sourceKind: 'user_direct' } }), 'normal')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'normal' }, { mode: 'no_record' }), 'no_record')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'normal' }, { mode: 'local_only' }), 'local_only')
  assert.equal(classifyUnit({ text: 'x', sensitivity: 'local_only' }, { mode: 'no_record' }), 'local_only')
  assert.equal(classifyUnit({ text: 'x', envelope: { sensitivity: 'third_party' } }), 'third_party')
  assert.equal(classifyUnit({ text: 'x', noRecord: true }), 'no_record')
})

test('main conversation normal content is allowed with an audit-safe receipt', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const text = 'remember the orchid promise'
  const result = gate.check({
    surface: 'main_conversation',
    purpose: 'main',
    subjectId: 's1',
    sessionId: 'sess-1',
    turnId: 7,
    target: 'qianwen/deepseek-v4.1-flash-1214',
    units: [unit(text, { id: 'u-1' })],
  })
  assert.equal(result.allowed, true)
  assert.equal(result.reason, 'ALLOWED')
  assert.deepEqual(result.denied, [])
  assert.deepEqual(result.redacted, [])
  assert.deepEqual(result.outbound, [text])
  assert.equal(result.record, true)
  assert.equal(result.persist, true)
  assert.equal(result.mode, 'record')
  assert.equal(result.surface, 'main_conversation')
  assert.deepEqual(result.units, [{
    index: 0,
    id: 'u-1',
    classification: 'normal',
    action: 'allow',
    reason: null,
    reasons: [],
    text,
  }])

  const receipt = result.receipt
  assert.equal(receipt.schema, 'life.egress.receipt.v1')
  assert.equal(receipt.surface, 'main_conversation')
  assert.equal(receipt.purpose, 'main')
  assert.equal(receipt.subjectId, 's1')
  assert.equal(receipt.sessionId, 'sess-1')
  assert.equal(receipt.turnId, 7)
  assert.equal(receipt.target, 'qianwen/deepseek-v4.1-flash-1214')
  assert.equal(receipt.allowed, true)
  assert.equal(receipt.reason, 'ALLOWED')
  assert.deepEqual(receipt.counts, { total: 1, allowed: 1, redacted: 0, denied: 0 })
  assert.equal(receipt.units.length, 1)
  assert.equal(receipt.units[0].hash, sha256(text))
  assert.equal(receipt.units[0].length, text.length)
  assert.equal(receipt.units[0].action, 'allow')
  assert.equal(receipt.policy.destination, 'cloud_model')
  assert.equal(receipt.policy.gateRequired, true)
  assert.equal(receipt.coverage.status, 'gate_enforced')
  assert.ok(receipt.disclosure.some((line) => line.includes('DeepSeek')))
  assert.ok(receipt.receiptId.startsWith('egress:1:'))
  // The receipt must never carry raw content.
  assert.ok(!JSON.stringify(receipt).includes(text))
})

test('local_only content blocks the whole request on every surface', () => {
  for (const surface of ALL_SURFACES) {
    const gate = injectedGate()
    const result = gate.check(requestFor(surface, [
      unit('ok'),
      unit('local only secret', { sensitivity: 'local_only' }),
    ]))
    assert.equal(result.allowed, false, surface)
    assert.equal(result.reason, 'LOCAL_ONLY_BLOCKED', surface)
    assert.deepEqual(result.outbound, [], surface)
    assert.deepEqual(result.denied.map((item) => item.index), [0, 1], surface)
    assert.deepEqual(result.receipt.localOnlyIndices, [1], surface)
    assert.equal(result.record, false, surface)
    assert.ok(!JSON.stringify(result.receipt).includes('local only secret'), surface)
  }
})

test('local_only mode blocks everything without inspecting labels', () => {
  const gate = injectedGate()
  for (const surface of ['main_conversation', 'logs', 'export', 'dsh_telemetry']) {
    const result = gate.check({ surface, mode: 'local_only', units: [unit('hello')], ...extrasFor(surface) })
    assert.equal(result.allowed, false, surface)
    assert.equal(result.reason, 'LOCAL_ONLY_BLOCKED', surface)
    assert.deepEqual(result.outbound, [], surface)
    assert.equal(result.receipt.mode, 'local_only', surface)
  }
})

test('untagged and unknown content fails closed', () => {
  const gate = injectedGate()
  const cases = {
    'bare string': ['hello'],
    'untagged object': [{ text: 'hello' }],
    'explicit unknown': [unit('hello', { sensitivity: 'unknown' })],
    'unrecognised label': [unit('hello', { sensitivity: 'top_secret_weird' })],
    'untrusted source': [unit('hello', { sourceKind: 'external_untrusted' })],
    'untrusted trust': [unit('hello', { trustLevel: 'untrusted' })],
  }
  for (const [label, units] of Object.entries(cases)) {
    const result = gate.check({ surface: 'main_conversation', units })
    assert.equal(result.allowed, false, label)
    assert.equal(result.reason, 'UNKNOWN_CLASSIFICATION_BLOCKED', label)
    assert.deepEqual(result.outbound, [], label)
  }
  const mixed = gate.check({ surface: 'main_conversation', units: [unit('ok'), { text: 'mystery' }] })
  assert.equal(mixed.allowed, false)
  assert.equal(mixed.reason, 'UNKNOWN_CLASSIFICATION_BLOCKED')
  assert.deepEqual(mixed.receipt.unknownIndices, [1])
})

test('request-level labels apply to all units', () => {
  const gate = injectedGate()
  assert.equal(gate.check({ surface: 'main_conversation', labels: ['local_only'], units: [unit('hello')] }).reason, 'LOCAL_ONLY_BLOCKED')
  assert.equal(gate.check({ surface: 'background_diary', labels: ['third_party'], units: [unit('hello')] }).reason, 'THIRD_PARTY_NOT_ALLOWED')
  assert.equal(gate.check({ surface: 'logs', labels: ['unknown'], units: [unit('hello')] }).reason, 'UNKNOWN_CLASSIFICATION_BLOCKED')
  const normal = gate.check({ surface: 'main_conversation', labels: ['normal'], units: ['hello'] })
  assert.equal(normal.allowed, true)
})

test('no_record main call is allowed to reply but never persisted, with DSH retention disclosed', () => {
  const gate = injectedGate()
  const result = gate.check({
    surface: 'main_conversation',
    mode: 'no_record',
    sessionId: 'sess-nr',
    units: [unit('hello')],
  })
  assert.equal(result.allowed, true)
  assert.equal(result.reason, 'NO_RECORD_CLOUD_ONLY')
  assert.ok(result.reasons.includes('NO_RECORD_CLOUD_ONLY'))
  assert.equal(result.record, false)
  assert.equal(result.persist, false)
  assert.deepEqual(result.outbound, ['hello'])
  assert.equal(result.receipt.noRecord, true)
  assert.equal(result.receipt.mode, 'no_record')
  assert.ok(result.receipt.disclosure.some((line) => line.includes('DSH 会话')))
  assert.ok(result.receipt.disclosure.some((line) => line.includes('telemetry')))

  const unitLabel = gate.check({ surface: 'main_conversation', units: [unit('hello', { label: 'no_record' })] })
  assert.equal(unitLabel.allowed, true)
  assert.equal(unitLabel.reason, 'NO_RECORD_CLOUD_ONLY')
  assert.equal(unitLabel.record, false)
  assert.equal(unitLabel.receipt.noRecord, true)
})

test('no_record background processes, exports and proactive messages are denied', () => {
  const gate = injectedGate()
  for (const surface of ['background_diary', 'background_reflection', 'background_encoding', 'wake', 'export', 'proactive_message']) {
    const result = gate.check({ surface, mode: 'no_record', units: [unit('hello')], ...extrasFor(surface) })
    assert.equal(result.allowed, false, surface)
    assert.equal(result.reason, 'NO_RECORD_NOT_ALLOWED', surface)
    assert.equal(result.record, false, surface)
    assert.equal(result.receipt.noRecord, true, surface)
  }
})

test('no_record content is dropped from logs, error stacks and intercepted telemetry', () => {
  const gate = injectedGate()
  for (const surface of ['logs', 'error_stack', 'dsh_telemetry']) {
    const result = gate.check({ surface, mode: 'no_record', units: [unit('private note')] })
    assert.equal(result.allowed, false, surface)
    assert.equal(result.reason, 'NO_RECORD_NOT_PERSISTED', surface)
    assert.equal(result.denied.length, 1, surface)
    assert.equal(result.denied[0].classification, 'no_record', surface)
    assert.deepEqual(result.outbound, [], surface)
  }
})

test('third_party content on the main path is replaced by a placeholder and never recorded', () => {
  const gate = injectedGate()
  const only = gate.check({ surface: 'main_conversation', units: [unit('alice is pregnant', { sensitivity: 'third_party' })] })
  assert.equal(only.allowed, true)
  assert.equal(only.reason, 'ALLOWED_WITH_REDACTION')
  assert.deepEqual(only.outbound, ['[REDACTED:third_party]'])
  assert.equal(only.redacted.length, 1)
  assert.equal(only.redacted[0].reasons[0], 'THIRD_PARTY_REDACTED')
  assert.equal(only.record, false)
  assert.ok(!JSON.stringify(only.receipt).includes('pregnant'))

  const mixed = gate.check({
    surface: 'main_conversation',
    units: [unit('my day'), unit('alice is pregnant', { sensitivity: 'third_party' })],
  })
  assert.equal(mixed.allowed, true)
  assert.deepEqual(mixed.outbound, ['my day', '[REDACTED:third_party]'])
  assert.equal(mixed.record, false)
  assert.equal(mixed.redacted.length, 1)
})

test('third_party content never enters background diary, reflection, encoding or wake calls', () => {
  const gate = injectedGate()
  for (const surface of ['background_diary', 'background_reflection', 'background_encoding', 'wake']) {
    const result = gate.check({ surface, units: [unit('alice is pregnant', { sensitivity: 'third_party' })] })
    assert.equal(result.allowed, false, surface)
    assert.equal(result.reason, 'THIRD_PARTY_NOT_ALLOWED', surface)
    assert.deepEqual(result.outbound, [], surface)
  }
})

test('third_party units are dropped from telemetry, error stacks, logs, exports and proactive messages', () => {
  const gate = injectedGate()
  for (const surface of ['dsh_telemetry', 'error_stack', 'logs', 'export', 'proactive_message']) {
    const result = gate.check(requestFor(surface, [unit('alice is pregnant', { sensitivity: 'third_party' })]))
    assert.equal(result.allowed, false, surface)
    assert.equal(result.reason, 'THIRD_PARTY_NOT_EGRESSED', surface)
    assert.deepEqual(result.outbound, [], surface)
    assert.equal(result.denied.length, 1, surface)
    assert.equal(result.denied[0].classification, 'third_party', surface)
    assert.ok(!JSON.stringify(result.receipt).includes('pregnant'), surface)
  }
})

test('secrets and the canary are redacted on every surface and never appear in receipts', () => {
  const secretText = 'key sk-proj-ABCDEFGHIJKLMNOPQRSTUV and canary LIFE-SPIKE-CANARY; '
    + 'Authorization: Bearer abcdefghijklmnop123456; password=hunter2; '
    + '-----BEGIN PRIVATE KEY-----MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAg==-----END PRIVATE KEY----- end'
  const rawSecrets = [
    'sk-proj-ABCDEFGHIJKLMNOPQRSTUV', 'LIFE-SPIKE-CANARY', 'abcdefghijklmnop123456',
    'hunter2', 'MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAg==',
  ]
  const gate = injectedGate()
  for (const surface of ALL_SURFACES) {
    const result = gate.check(requestFor(surface, [unit(secretText)]))
    assert.equal(result.allowed, true, surface)
    assert.equal(result.redacted.length, 1, surface)
    assert.ok(result.reason === 'ALLOWED_WITH_REDACTION', surface)
    const outbound = result.outbound.join('\n')
    for (const raw of rawSecrets) assert.ok(!outbound.includes(raw), `${surface} outbound leaked ${raw}`)
    assert.ok(outbound.includes('[REDACTED:'), surface)
    assert.ok(result.reasons.includes('SECRET_REDACTED'), surface)
    assert.equal(result.record, false, surface)
    const receiptJson = JSON.stringify(result.receipt)
    for (const raw of rawSecrets) assert.ok(!receiptJson.includes(raw), `${surface} receipt leaked ${raw}`)
    assert.equal(result.units[0].action, 'redact', surface)
  }
})

test('PII rules redact secondary surfaces but leave normal main-conversation text intact', () => {
  const piiText = 'mail alice@example.com phone 13800138000 id 11010519491231002X card 4111111111111111'
  const rawPii = ['alice@example.com', '13800138000', '11010519491231002X', '4111111111111111']
  const secondary = [
    'background_diary', 'background_reflection', 'background_encoding', 'wake',
    'dsh_telemetry', 'error_stack', 'logs', 'export', 'proactive_message',
  ]
  const gate = injectedGate()
  for (const surface of secondary) {
    const result = gate.check(requestFor(surface, [unit(piiText)]))
    assert.equal(result.allowed, true, surface)
    const outbound = result.outbound.join('\n')
    for (const raw of rawPii) assert.ok(!outbound.includes(raw), `${surface} leaked ${raw}`)
    assert.ok(outbound.includes('[REDACTED:email]'), surface)
    assert.ok(outbound.includes('[REDACTED:phone]'), surface)
    assert.ok(outbound.includes('[REDACTED:id_number]'), surface)
    assert.ok(outbound.includes('[REDACTED:card_number]'), surface)
    assert.ok(result.reasons.includes('PERSONAL_DATA_REDACTED'), surface)
    assert.equal(result.redacted.length, 1, surface)
  }
  const main = gate.check({ surface: 'main_conversation', units: [unit(piiText)] })
  assert.equal(main.allowed, true)
  assert.equal(main.reason, 'ALLOWED')
  assert.equal(main.outbound[0], piiText)
  assert.equal(main.record, true)
})

test('DSH telemetry is denied unless the host boundary is controlled', () => {
  const normal = [unit('session metadata ok')]
  const defaultGate = new EgressCoverageGate({ now: () => 1000 })
  const denied = defaultGate.check({ surface: 'dsh_telemetry', units: normal })
  assert.equal(denied.allowed, false)
  assert.equal(denied.reason, 'TELEMETRY_NOT_INTERCEPTED')
  assert.equal(denied.receipt.coverage.status, 'not_controlled')
  assert.equal(denied.receipt.coverage.intercepted, false)
  assert.ok(denied.receipt.disclosure.some((line) => line.includes('fail-closed')))

  const intercepted = new EgressCoverageGate({ now: () => 1000, telemetryIntercepted: true })
  const allowed = intercepted.check({ surface: 'dsh_telemetry', units: normal })
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.reason, 'ALLOWED')
  assert.equal(allowed.receipt.coverage.status, 'intercepted')

  const disabled = new EgressCoverageGate({ now: () => 1000, hostTelemetryDisabled: true })
  const blocked = disabled.check({ surface: 'dsh_telemetry', units: normal })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.reason, 'TELEMETRY_DISABLED_AT_HOST')
  assert.equal(blocked.receipt.coverage.status, 'host_disabled')

  const toggled = new EgressCoverageGate({ now: () => 1000 })
  assert.equal(toggled.check({ surface: 'dsh_telemetry', units: normal }).reason, 'TELEMETRY_NOT_INTERCEPTED')
  toggled.setTelemetryIntercepted(true)
  assert.equal(toggled.check({ surface: 'dsh_telemetry', units: normal }).allowed, true)
  toggled.setTelemetryIntercepted(false).setHostTelemetryDisabled(true)
  assert.equal(toggled.check({ surface: 'dsh_telemetry', units: normal }).reason, 'TELEMETRY_DISABLED_AT_HOST')
})

test('intercepted telemetry still blocks local_only and unknown content', () => {
  const gate = injectedGate()
  const localOnly = gate.check({
    surface: 'dsh_telemetry',
    units: [unit('ok'), unit('local secret', { sensitivity: 'local_only' })],
  })
  assert.equal(localOnly.allowed, false)
  assert.equal(localOnly.reason, 'LOCAL_ONLY_BLOCKED')
  const unknown = gate.check({ surface: 'dsh_telemetry', units: [unit('ok'), { text: 'mystery' }] })
  assert.equal(unknown.allowed, false)
  assert.equal(unknown.reason, 'UNKNOWN_CLASSIFICATION_BLOCKED')
})

test('error stacks redact secrets/PII and drop third-party frames while keeping safe frames', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const email = 'alice@example.com'
  const result = gate.check({
    surface: 'error_stack',
    units: [
      unit(`Error: connection failed at /tmp/secret.txt password=hunter2 for ${email}`),
      unit('third party frame', { sensitivity: 'third_party' }),
    ],
  })
  assert.equal(result.allowed, true)
  assert.equal(result.reason, 'ALLOWED_WITH_REDACTION')
  assert.ok(result.reasons.includes('ALLOWED_WITH_PARTIAL_DENIAL'))
  assert.equal(result.redacted.length, 1)
  assert.equal(result.denied.length, 1)
  assert.equal(result.denied[0].reasons[0], 'THIRD_PARTY_NOT_EGRESSED')
  const outbound = result.outbound.join('\n')
  assert.ok(!outbound.includes('hunter2'))
  assert.ok(!outbound.includes(email))
  assert.ok(!outbound.includes('third party frame'))
  assert.ok(outbound.includes('[REDACTED:secret]'))
  assert.ok(outbound.includes('[REDACTED:email]'))
})

test('logs keep normal lines but drop third_party and no_record lines', () => {
  const gate = injectedGate()
  const result = gate.check({
    surface: 'logs',
    units: [
      unit('normal log line'),
      unit('third party', { sensitivity: 'third_party' }),
      unit('no record line', { label: 'no_record' }),
    ],
  })
  assert.equal(result.allowed, true)
  assert.deepEqual(result.outbound, ['normal log line'])
  assert.equal(result.denied.length, 2)
  assert.deepEqual(result.denied.map((item) => item.reason).sort(), ['NO_RECORD_NOT_PERSISTED', 'THIRD_PARTY_NOT_EGRESSED'])
  assert.equal(result.reason, 'ALLOWED_WITH_PARTIAL_DENIAL')
})

test('exports require explicit approval and preview confirmation', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const base = { surface: 'export', units: [unit('sample text')] }
  const noApproval = gate.check(base)
  assert.equal(noApproval.allowed, false)
  assert.equal(noApproval.reason, 'EXPORT_NOT_APPROVED')
  assert.deepEqual(noApproval.receipt.export, { approved: false, previewConfirmed: false, aborted_privacy: false })

  const noPreview = gate.check({ ...base, exportApproved: true })
  assert.equal(noPreview.allowed, false)
  assert.equal(noPreview.reason, 'EXPORT_PREVIEW_NOT_CONFIRMED')

  const declined = gate.check({ ...base, userDeclined: true })
  assert.equal(declined.allowed, false)
  assert.equal(declined.reason, 'ABORTED_PRIVACY')
  assert.equal(declined.receipt.export.aborted_privacy, true)
  assert.equal(declined.receipt.export.approved, false)

  const approved = gate.check({ ...base, exportApproved: true, preview: { confirmed: true } })
  assert.equal(approved.allowed, true)
  assert.equal(approved.reason, 'ALLOWED')
  assert.equal(approved.receipt.export.aborted_privacy, false)
  assert.equal(approved.record, false)
})

test('approved exports still redact PII, drop third-party units and block local_only/unknown/no_record', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const extras = { surface: 'export', exportApproved: true, previewConfirmed: true }
  const mixed = gate.check({
    ...extras,
    units: [unit('alice@example.com'), unit('pregnancy', { sensitivity: 'third_party' })],
  })
  assert.equal(mixed.allowed, true)
  assert.equal(mixed.redacted.length, 1)
  assert.equal(mixed.denied.length, 1)
  const outbound = mixed.outbound.join('\n')
  assert.ok(!outbound.includes('alice@example.com'))
  assert.ok(outbound.includes('[REDACTED:email]'))
  assert.ok(!outbound.includes('pregnancy'))

  assert.equal(gate.check({ ...extras, units: [unit('x', { sensitivity: 'local_only' })] }).reason, 'LOCAL_ONLY_BLOCKED')
  assert.equal(gate.check({ ...extras, units: [{ text: 'x' }] }).reason, 'UNKNOWN_CLASSIFICATION_BLOCKED')
  assert.equal(gate.check({ ...extras, mode: 'no_record', units: [unit('x')] }).reason, 'NO_RECORD_NOT_ALLOWED')
})

test('proactive messages require a valid, bound C-08 authorization record', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const base = {
    surface: 'proactive_message',
    subjectId: 's1',
    sessionId: 'sess-1',
    epoch: 2,
    units: [unit('remember to drink water')],
  }
  const checks = [
    [undefined, 'UNAUTHORIZED_OUTBOUND'],
    [{ subjectId: 's1', action: 'proactive_message', grantedBy: 'owner' }, 'UNAUTHORIZED_OUTBOUND'],
    [auth({ revokedAt: 500 }), 'AUTHORIZATION_REVOKED'],
    [auth({ status: 'revoked' }), 'AUTHORIZATION_REVOKED'],
    [auth({ expiresAt: 1000 }), 'AUTHORIZATION_EXPIRED'],
    [auth({ subjectId: 's2' }), 'AUTHORIZATION_SUBJECT_MISMATCH'],
    [auth({ grantedBy: 'model' }), 'AUTHORIZATION_GRANTOR_INVALID'],
    [auth({ action: 'delete_all' }), 'AUTHORIZATION_SCOPE_MISMATCH'],
    [auth({ grantorSessionRef: 'other-session' }), 'AUTHORIZATION_SESSION_MISMATCH'],
    [auth({ grantorEpoch: 1 }), 'AUTHORIZATION_EPOCH_MISMATCH'],
  ]
  for (const [authorization, reason] of checks) {
    const result = gate.check({ ...base, ...(authorization ? { authorization } : {}) })
    assert.equal(result.allowed, false, reason)
    assert.equal(result.reason, reason)
    assert.deepEqual(result.outbound, [])
    assert.equal(result.receipt.authorization.valid, false)
  }
  const ok = gate.check({ ...base, authorization: auth({ grantorSessionRef: 'sess-1', grantorEpoch: 2 }) })
  assert.equal(ok.allowed, true)
  assert.equal(ok.reason, 'ALLOWED')
  assert.deepEqual(ok.receipt.authorization, { ref: 'auth-1', valid: true })
  assert.deepEqual(ok.outbound, ['remember to drink water'])
})

test('proactive messages drop third-party content and block local_only/no_record', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const base = {
    surface: 'proactive_message',
    subjectId: 's1',
    units: [unit('alice is pregnant', { sensitivity: 'third_party' })],
    authorization: auth(),
  }
  const dropped = gate.check(base)
  assert.equal(dropped.allowed, false)
  assert.equal(dropped.reason, 'THIRD_PARTY_NOT_EGRESSED')
  assert.equal(gate.check({ ...base, units: [unit('secret', { sensitivity: 'local_only' })] }).reason, 'LOCAL_ONLY_BLOCKED')
  assert.equal(gate.check({ ...base, units: [unit('hello')], mode: 'no_record' }).reason, 'NO_RECORD_NOT_ALLOWED')
})

test('malformed requests fail closed with explicit reasons', () => {
  const gate = injectedGate()
  assert.equal(gate.check().reason, 'NO_CONTENT')
  assert.equal(gate.check({}).reason, 'NO_CONTENT')
  assert.equal(gate.check(null).reason, 'NO_CONTENT')
  assert.equal(gate.check({ surface: 'nope', units: [unit('x')] }).reason, 'UNSUPPORTED_SURFACE')
  assert.equal(gate.check({ surface: 'main_conversation', mode: 'weird', units: [unit('x')] }).reason, 'UNSUPPORTED_MODE')
  assert.equal(gate.check({ surface: 'logs', units: 'not-an-array' }).reason, 'INVALID_CONTENT_UNIT')
  assert.equal(gate.check({ surface: 'logs', units: [123] }).reason, 'INVALID_CONTENT_UNIT')
  assert.equal(gate.check({ surface: 'logs', units: [] }).reason, 'NO_CONTENT')
  assert.equal(gate.check({ surface: 'logs', units: [{ text: 42 }] }).reason, 'INVALID_CONTENT_UNIT')
  for (const result of [
    gate.check({ surface: 'nope', units: [unit('x')] }),
    gate.check({ surface: 'main_conversation', mode: 'weird', units: [unit('x')] }),
  ]) {
    assert.equal(result.allowed, false)
    assert.equal(result.record, false)
    assert.deepEqual(result.outbound, [])
    assert.equal(result.receipt.allowed, false)
  }
})

test('unexpected internal errors fail closed', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const evil = new Proxy({}, {
    get() { throw new Error('boom') },
  })
  const result = gate.check({ surface: 'logs', units: [evil] })
  assert.equal(result.allowed, false)
  assert.equal(result.reason, 'GATE_INTERNAL_ERROR')
  assert.equal(result.receipt.reason, 'GATE_INTERNAL_ERROR')
  assert.ok(result.receipt.error.includes('boom'))
  assert.deepEqual(result.outbound, [])
  assert.equal(gate.receipts.length, 1)
})

test('audit sinks receive receipts; a throwing sink fails the request closed', () => {
  const seen = []
  const gate = new EgressCoverageGate({ now: () => 1000, onReceipt: (receipt) => seen.push(receipt) })
  const ok = gate.check({ surface: 'main_conversation', units: [unit('hello')] })
  assert.equal(ok.allowed, true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].receiptId, ok.receipt.receiptId)
  assert.equal(seen[0].allowed, true)

  const failing = new EgressCoverageGate({
    now: () => 1000,
    onReceipt: () => { throw new Error('sink down') },
  })
  const denied = failing.check({ surface: 'main_conversation', units: [unit('hello')] })
  assert.equal(denied.allowed, false)
  assert.equal(denied.reason, 'AUDIT_SINK_FAILED')
  assert.deepEqual(denied.outbound, [])
  assert.equal(denied.receipt.reason, 'AUDIT_SINK_FAILED')
  assert.ok(denied.receipt.error.includes('sink down'))
  assert.equal(failing.receipts.length, 1)
  assert.equal(failing.receipts[0].reason, 'AUDIT_SINK_FAILED')
})

test('in-memory receipt log is bounded and sequence increases', () => {
  const gate = new EgressCoverageGate({ now: () => 1000, maxReceipts: 2 })
  for (let index = 0; index < 3; index += 1) {
    gate.check({ surface: 'main_conversation', units: [unit(`hello ${index}`)] })
  }
  assert.equal(gate.receipts.length, 2)
  assert.deepEqual(gate.receipts.map((receipt) => receipt.sequence), [2, 3])
  assert.ok(gate.receipts[0].receiptId.startsWith('egress:2:'))
  assert.ok(gate.receipts[1].receiptId.startsWith('egress:3:'))
})

test('record flag is true only for clean, persistable, non-no_record content', () => {
  const gate = injectedGate()
  assert.equal(gate.check({ surface: 'main_conversation', units: [unit('hello')] }).record, true)
  assert.equal(gate.check({ surface: 'background_diary', units: [unit('hello')] }).record, true)
  assert.equal(gate.check({ surface: 'logs', units: [unit('hello')] }).record, false)
  const secret = gate.check({ surface: 'main_conversation', units: [unit('key sk-proj-ABCDEFGHIJKLMNOP')] })
  assert.equal(secret.allowed, true)
  assert.equal(secret.record, false)
  assert.equal(gate.check({ surface: 'main_conversation', units: [unit('x', { sensitivity: 'third_party' })] }).record, false)
  assert.equal(gate.check({ surface: 'main_conversation', mode: 'no_record', units: [unit('hello')] }).record, false)
})

test('factory, compatibility alias and decide() are wired', () => {
  const gate = createEgressCoverageGate({ now: () => 1000 })
  assert.ok(gate instanceof EgressCoverageGate)
  assert.equal(EgressGate, EgressCoverageGate)
  const viaDecide = gate.decide({ surface: 'main_conversation', units: [unit('hello')] })
  assert.equal(viaDecide.allowed, true)
  assert.equal(gate.receipts.length, 1)
  assert.equal(Object.keys(SURFACES).length, 14, 'v2.1.1: +process_model')
  assert.deepEqual(
    [...new Set(Object.values(SURFACES))].sort(),
    [...ALL_SURFACES].sort(),
  )
})
