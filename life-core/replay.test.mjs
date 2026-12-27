import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import {
  buildReplay,
  reconstructChains,
  exportRedactedAudit,
  verifyReplayDigest,
  readAuditEvents,
  readRecallTraces,
  normalizeAuditEvent,
  normalizeRecallTrace,
  classifyAuditEvent,
  redact,
  redactValue,
  isSensitiveKey,
  REPLAY_FORMAT,
  REPLAY_FORMAT_VERSION,
  REDACTED,
  UNAVAILABLE,
} from './replay.mjs'

const NOW = 1_800_000_000_000

function fullPlainData() {
  return {
    audit: [
      { id: 'a1', subjectId: 's1', event: 'subject_expression_recorded', createdAt: NOW - 9000, payload: { expressionId: 'ex1', action: 'delete', expression: 'not_requested' } },
      { id: 'a2', subjectId: 's1', event: 'owner_authorization_created', createdAt: NOW - 8000, payload: { authorizationId: 'auth1', action: 'delete', decisionCode: 'owner_exit' } },
      { id: 'a3', subjectId: 's1', event: 'episode_correction', createdAt: NOW - 7000, payload: { episodeId: 'e1', reason: 'password=hunter2', correctedBy: 'owner' } },
      { id: 'a4', subjectId: 's1', event: 'mystery_event', createdAt: NOW - 6000, payload: { foo: 'bar' } },
    ],
    recallTraces: [
      {
        id: 'r1', sessionId: 'sess', turnId: 't1',
        cue: ['password=hunter2', 'Bearer abcdefghijk'],
        candidateIds: ['c1'], selectedIds: ['c1'], injectedIds: ['c1'],
        reason: 'fts_hit', budget: 5, latencyMs: 10, createdAt: NOW - 10000,
      },
    ],
    candidates: [{ id: 'c1', subjectId: 's1', kind: 'fact', sourceRef: 'e1', status: 'promoted', confidence: 0.9, content: 'raw candidate content' }],
    episodes: [{ id: 'e1', deleted: 0 }],
    corrections: [{ id: 'corr1', episodeId: 'e1', oldContent: 'old hunter2', newContent: 'new value', reason: 'fixed', correctedBy: 'owner', createdAt: NOW - 7000 }],
    authorizations: [{
      authorizationId: 'auth1', subjectId: 's1', action: 'delete', grantedBy: 'owner', grantedAt: NOW - 8000,
      expiresAt: NOW + 60000, revokedAt: null, expressionRef: 'ex1', decisionCode: 'owner_exit',
      scope: { target: 's1' }, targets: ['s1'], constraints: {}, idempotencyKey: 'idem-delete-1',
      decisionNote: 'Authorization: Bearer abcdefghijk',
    }],
    subjectExpressions: [{ id: 'ex1', subjectId: 's1', action: 'delete', subjectExpression: 'not_requested', requestedAt: NOW - 9000 }],
    lifecycleTransitions: [
      { id: 'lt1', subjectId: 's1', fromState: 'seed', toState: 'active', epoch: 1, at: NOW - 11000, by: 'system:seed', authorizationRef: null, reason: null },
      { id: 'lt2', subjectId: 's1', fromState: 'active', toState: 'deleted', epoch: 1, at: NOW - 1000, by: 'owner', authorizationRef: 'auth1', reason: 'owner exit' },
    ],
    lifecycleState: { subjectId: 's1', state: 'deleted', epoch: 1, lastTransitionAt: NOW - 1000, lastTransitionBy: 'owner', authorizationRef: 'auth1', write_authority: 'capability-secret' },
    deleteReceipts: [{
      ledgerSeq: 1, kind: 'tombstone', reason: 'user_delete', at: NOW - 500, db: 'life.db',
      counts: ['episodes:1'], removed: ['life.db'], uncontrolled: ['provider-side-copies'],
    }],
  }
}

test('redactValue: secret-looking keys are redacted, link fields are preserved, input is not mutated', () => {
  const input = {
    password: 'hunter2',
    apiKey: 'sk-live-abcdefghijklmnop',
    nested: {
      token: 'tok-1234567890',
      secret: 'shh-secret',
      authorization: 'Bearer abcdefghijk',
      cookie: 'sid=1',
      accessToken: 'access-abc',
      refresh_token: 'refresh-abc',
      clientSecret: 'client-abc',
      privateKey: 'private-key',
      write_authority: 'capability-token',
      authorization_ref: 'auth:1',
      authorizationId: 'auth:2',
      idempotency_key: 'idem-1',
      session_id: 'sess-1',
      token_count: 42,
      max_tokens: 9,
      tokens: 3,
      source_ref: 'e1',
      subject_id: 's1',
    },
    items: [{ password: 'nested-password' }],
  }
  const result = redactValue(input)
  assert.equal(result.value.password, REDACTED)
  assert.equal(result.value.apiKey, REDACTED)
  for (const key of ['token', 'secret', 'authorization', 'cookie', 'accessToken', 'refresh_token', 'clientSecret', 'privateKey', 'write_authority']) {
    assert.equal(result.value.nested[key], REDACTED, `${key} should be redacted`)
  }
  assert.equal(result.value.nested.authorization_ref, 'auth:1')
  assert.equal(result.value.nested.authorizationId, 'auth:2')
  assert.equal(result.value.nested.idempotency_key, 'idem-1')
  assert.equal(result.value.nested.session_id, 'sess-1')
  assert.equal(result.value.nested.token_count, 42)
  assert.equal(result.value.nested.max_tokens, 9)
  assert.equal(result.value.nested.tokens, 3)
  assert.equal(result.value.nested.source_ref, 'e1')
  assert.equal(result.value.nested.subject_id, 's1')
  assert.equal(result.value.items[0].password, REDACTED)
  assert.deepEqual(result.fields, ['accesstoken', 'apikey', 'authorization', 'clientsecret', 'cookie', 'password', 'privatekey', 'refreshtoken', 'secret', 'token', 'writeauthority'])
  // 原输入未被修改
  assert.equal(input.password, 'hunter2')
  assert.equal(input.nested.token, 'tok-1234567890')
  assert.equal(input.items[0].password, 'nested-password')
  // 输出 JSON 中不出现任何秘密字面量
  const serialized = JSON.stringify(result.value)
  for (const secret of ['hunter2', 'sk-live-abcdefghijklmnop', 'tok-1234567890', 'shh-secret', 'Bearer abcdefghijk', 'sid=1', 'access-abc', 'refresh-abc', 'client-abc', 'private-key', 'capability-token', 'nested-password']) {
    assert.equal(serialized.includes(secret), false, `leaked: ${secret}`)
  }
})

test('redactValue: inline credential patterns are redacted (Bearer/JWT/sk-/key=value/URL/PEM) and circular refs do not hang', () => {
  const text = [
    'Authorization: Bearer abcdefghijk',
    'password=hunter2',
    '{"apiKey":"plain-api-key-value"}',
    'key sk-live-abcdefghijklmnop',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij',
    'url https://user:pass1234@example.com/path',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----',
  ].join(' | ')
  const out = redact(text)
  assert.equal(typeof out, 'string')
  for (const secret of ['abcdefghijk', 'hunter2', 'plain-api-key-value', 'sk-live-abcdefghijklmnop', 'eyJhbGci', 'pass1234', 'MIIEowIBAAKCAQEA1234']) {
    assert.equal(out.includes(secret), false, `leaked: ${secret}`)
  }
  assert.match(out, /Authorization: \[REDACTED\]/)
  assert.match(out, /password=\[REDACTED\]/)
  assert.match(out, /\[REDACTED:jwt\]/)
  assert.match(out, /\[REDACTED:api_key\]/)
  assert.match(out, /https:\/\/\[REDACTED\]:\[REDACTED\]@example\.com/)
  assert.match(out, /\[REDACTED:pem_private_key\]/)
  // 已经是标记的值不会重复计数 / 变形成多余的 ]
  const counted = redactValue('Authorization: Bearer abcdefghijk')
  assert.equal(counted.value, 'Authorization: [REDACTED]')
  assert.equal(counted.redactions, 1)
  assert.deepEqual(counted.kinds, ['bearer'])

  const circular = { name: 'x' }
  circular.self = circular
  const circularOut = redactValue(circular)
  assert.equal(circularOut.value.self, '[circular]')
  assert.equal(circularOut.value.name, 'x')
})

test('isSensitiveKey matrix keeps link/reference ids usable', () => {
  for (const key of ['password', 'passwd', 'passphrase', 'apiKey', 'x-api-key', 'token', 'accessToken', 'refresh_token', 'secret', 'clientSecret', 'authorization', 'cookie', 'credential', 'privateKey', 'accessKey', 'write_authority', 'csrf_token']) {
    assert.equal(isSensitiveKey(key), true, key)
  }
  for (const key of ['authorization_ref', 'authorizationRef', 'authorizationId', 'idempotency_key', 'session_id', 'source_ref', 'subject_id', 'max_tokens', 'token_count', 'tokens', 'decision_code', 'episode_id', 'expression_ref', 'audit_ref']) {
    assert.equal(isSensitiveKey(key), false, key)
  }
})

test('normalizeAuditEvent / normalizeRecallTrace / classifyAuditEvent: shapes, redaction and unavailable fields', () => {
  const fromExport = normalizeAuditEvent({
    id: 'audit:1', subject_id: 's1', event: 'owner_authorization_created', created_at: NOW, payload_json: '{"authorizationId":"auth:1","password":"hunter2"}',
    payload: { authorizationId: 'auth:1', password: 'hunter2' },
  })
  assert.equal(fromExport.subjectId, 's1')
  assert.equal(fromExport.createdAt, NOW)
  assert.equal(fromExport.payload.authorizationId, 'auth:1')
  assert.equal(fromExport.payload.password, REDACTED)
  assert.equal(JSON.stringify(fromExport).includes('hunter2'), false)
  assert.equal(fromExport.payloadStatus, 'ok')
  assert.equal(fromExport.stage, 'authorization')

  const fromRawRow = normalizeAuditEvent({ id: 'audit:2', subject_id: 's1', event: 'custom_thing', created_at: NOW, payload_json: '{"token":"tok-abc1234567"}' })
  assert.equal(fromRawRow.payload.token, REDACTED)
  assert.equal(fromRawRow.stage, UNAVAILABLE)
  assert.equal(classifyAuditEvent('owner_authorization_created'), 'authorization')
  assert.equal(classifyAuditEvent('episode_correction'), 'correction')
  assert.equal(classifyAuditEvent('subject_expression_recorded'), 'expression')
  assert.equal(classifyAuditEvent('backup_created'), 'backup')
  assert.equal(classifyAuditEvent('some_delete_receipt'), 'delete')
  assert.equal(classifyAuditEvent('lifecycle_retired'), 'lifecycle')
  assert.equal(classifyAuditEvent('no_such_event'), UNAVAILABLE)
  assert.equal(classifyAuditEvent(''), UNAVAILABLE)

  const badPayload = normalizeAuditEvent({ id: 'audit:3', subject_id: 's1', event: 'x', created_at: NOW, payload_json: '{not json' })
  assert.equal(badPayload.payload, UNAVAILABLE)
  assert.equal(badPayload.payloadStatus, UNAVAILABLE)
  assert.equal(badPayload.payloadError, 'invalid_payload_json')
  assert.equal(JSON.stringify(badPayload).includes('payloadRaw'), false)

  const trace = normalizeRecallTrace({
    id: 'r1', session_id: 'sess-1', turn_id: 't1', cue_json: '["password=hunter2"]',
    candidate_ids_json: '["c1","c2"]', selected_ids_json: '["c1"]', injected_ids_json: '[]',
    reason: 'fts_hit', budget: 5, latency_ms: 7, created_at: NOW,
  })
  assert.deepEqual(trace.candidateIds, ['c1', 'c2'])
  assert.deepEqual(trace.selectedIds, ['c1'])
  assert.deepEqual(trace.injectedIds, [])
  assert.deepEqual(trace.fieldStatus, { cue: 'ok', candidateIds: 'ok', selectedIds: 'ok', injectedIds: 'ok' })
  assert.equal(trace.sessionId, 'sess-1')
  assert.equal(trace.latencyMs, 7)
  assert.equal(JSON.stringify(trace).includes('hunter2'), false)
  assert.equal(trace.cue[0], 'password=[REDACTED]')
  assert.equal(trace.subjectScoped, false)

  const broken = normalizeRecallTrace({ id: 'r2', created_at: NOW, cue_json: 'not-json', candidate_ids_json: '{bad', selected_ids_json: 'null', injected_ids_json: '["c9"]' })
  assert.equal(broken.cue, UNAVAILABLE)
  assert.equal(broken.candidateIds, UNAVAILABLE)
  assert.equal(broken.selectedIds, UNAVAILABLE)
  assert.deepEqual(broken.injectedIds, ['c9'])
  assert.equal(broken.fieldStatus.candidateIds, UNAVAILABLE)
  assert.equal(broken.fieldStatus.cue, UNAVAILABLE)

  // 事件名 / reason 等自由文本里的凭据也不外泄
  const eventSecret = normalizeAuditEvent({ id: 'audit:s', subject_id: 's1', event: 'note Bearer abcdefghijk', created_at: NOW, payload_json: '{}' })
  assert.equal(JSON.stringify(eventSecret).includes('abcdefghijk'), false)
  assert.equal(eventSecret.stage, UNAVAILABLE)
  const reasonSecret = normalizeRecallTrace({ id: 'r-s', created_at: NOW, cue_json: '["x"]', candidate_ids_json: '[]', selected_ids_json: '[]', injected_ids_json: '[]', reason: 'token=tok-abc1234567' })
  assert.equal(JSON.stringify(reasonSecret).includes('tok-abc1234567'), false)
  assert.equal(reasonSecret.reason, 'token=[REDACTED]')
})

test('buildReplay: reconstructs candidate→injection→correction→authorization→lifecycle→delete chain from plain data', () => {
  const data = fullPlainData()
  const replay = buildReplay(data, { subjectId: 's1', now: NOW })
  assert.equal(replay.format, REPLAY_FORMAT)
  assert.equal(replay.formatVersion, REPLAY_FORMAT_VERSION)
  assert.equal(replay.subjectId, 's1')
  assert.equal(replay.readOnly, true)
  assert.equal(replay.reexecuted, false)

  const byKind = (kind) => replay.chains.filter((chain) => chain.kind === kind)
  assert.equal(byKind('recall').length, 1)
  assert.equal(byKind('recall')[0].status, 'complete')
  assert.equal(byKind('recall')[0].stages[0].items[0].sourceRef, 'e1')
  assert.equal(byKind('recall')[0].stages[0].items[0].sourceStatus, 'present')
  assert.equal(byKind('recall')[0].stages[0].items[0].content, UNAVAILABLE)
  assert.equal(byKind('recall')[0].stages[3].stage, 'action')
  assert.equal(byKind('recall')[0].stages[3].status, UNAVAILABLE)
  assert.equal(byKind('recall')[0].action, UNAVAILABLE)
  assert.equal(byKind('recall')[0].ignored.length, 0)

  assert.equal(byKind('correction').length, 1)
  assert.equal(byKind('correction')[0].status, 'complete')
  assert.equal(byKind('correction')[0].content.old, UNAVAILABLE)
  assert.equal(byKind('correction')[0].content.hashes, 'not_exported')

  const authorization = byKind('authorization')[0]
  assert.equal(authorization.status, 'complete')
  assert.equal(authorization.validAtReplay, 'valid')
  assert.equal(authorization.idempotencyKey, 'idem-delete-1')
  assert.equal(authorization.expression.subjectExpression, 'not_requested')
  assert.equal(authorization.decisionNote, 'Authorization: [REDACTED]')

  const lifecycle = byKind('lifecycle')[0]
  assert.equal(lifecycle.status, 'complete')
  assert.equal(lifecycle.currentState.state, 'deleted')
  assert.equal(lifecycle.transitions.length, 2)
  assert.equal(lifecycle.currentState.write_authority, undefined)
  assert.deepEqual(lifecycle.unresolvedAuthorizationRefs, [])

  const deletion = byKind('delete')[0]
  assert.equal(deletion.status, 'complete')
  assert.equal(deletion.receipts[0].ledgerSeq, 1)
  assert.equal(deletion.physicalCleanup, 'reported_in_receipt')
  assert.equal(deletion.uncontrolledCopies, 'reported_in_receipt')

  // 链接：表达→授权→生命周期、审计→纠正、召回→候选
  const hasLink = (from, to, relation) => replay.links.some((link) => link.from === from && link.to === to && link.relation === relation)
  assert.equal(hasLink('expression:ex1', 'authorization:auth1', 'referenced_by'), true)
  assert.equal(hasLink('authorization:auth1', 'lifecycle:lt2', 'authorizes'), true)
  assert.equal(hasLink('audit:a2', 'authorization:auth1', 'records'), true)
  assert.equal(hasLink('audit:a3', 'correction:corr1', 'same_episode'), true)
  assert.equal(hasLink('recall:r1', 'candidate:c1', 'candidate_reference'), true)

  // 时间线按时间升序；未知事件保留原名并标 unavailable
  for (let i = 1; i < replay.timeline.length; i += 1) {
    assert.ok((replay.timeline[i - 1].at ?? Infinity) <= (replay.timeline[i].at ?? Infinity))
  }
  assert.equal(replay.summary.unknownEventNames.includes('mystery_event'), true)
  assert.equal(replay.summary.auditByStage[UNAVAILABLE], 1)
  assert.equal(replay.coverage.audit.status, 'available')
  assert.equal(replay.coverage.auditIntegrity.status, UNAVAILABLE)
  assert.equal(replay.coverage.auditIntegrity.auditChainVerified, UNAVAILABLE)
  assert.equal(replay.integrity.auditLogTamperEvidence, UNAVAILABLE)
  assert.equal(replay.integrity.auditChainVerified, UNAVAILABLE)
  assert.equal(replay.metrics.recall.actionAttribution, UNAVAILABLE)
  assert.equal(replay.metrics.tokenUsage, UNAVAILABLE)
  assert.equal(replay.metrics.recall.avgLatencyMs, 10)
  assert.equal(replay.metrics.recall.candidatesObserved, 1)
  assert.equal(replay.metrics.recall.injectedObserved, 1)

  // 敏感内容/原始内容不出现；链接字段保留
  const json = JSON.stringify(replay)
  for (const secret of ['hunter2', 'raw candidate content', 'old hunter2', 'new value', 'capability-secret', 'Bearer abcdefghijk', 'sk-live']) {
    assert.equal(json.includes(secret), false, `leaked: ${secret}`)
  }
  assert.equal(json.includes('idempotencyKey":"idem-delete-1'), true)
  assert.equal(json.includes('sessionId":"sess"'), true)
  assert.ok(replay.redaction.count > 0)
  assert.equal(replay.redaction.status, 'applied')

  // digest 可校验；JSON 往返后仍可校验；改动 evidence 后失败
  assert.equal(verifyReplayDigest(replay).ok, true)
  const roundTrip = JSON.parse(json)
  assert.equal(verifyReplayDigest(roundTrip).ok, true)
  roundTrip.evidence.audit[0].event = 'tampered'
  assert.equal(verifyReplayDigest(roundTrip).ok, false)
  assert.equal(verifyReplayDigest(null).ok, false)

  // 确定性：同一输入、同一 now 两次构建完全一致（digest 不受 now 影响）
  const again = buildReplay(data, { subjectId: 's1', now: NOW })
  assert.deepEqual(again, replay)
  const later = buildReplay(data, { subjectId: 's1', now: NOW + 999_999 })
  assert.equal(later.integrity.digest, replay.integrity.digest)
})

test('buildReplay: includeContentHashes emits only hashes for corrections, never raw content', () => {
  const replay = buildReplay(fullPlainData(), { subjectId: 's1', now: NOW, includeContentHashes: true })
  const correction = replay.evidence.corrections[0]
  assert.equal(correction.oldContent, UNAVAILABLE)
  assert.equal(correction.newContent, UNAVAILABLE)
  assert.match(correction.oldContentHash, /^[0-9a-f]{64}$/)
  assert.match(correction.newContentHash, /^[0-9a-f]{64}$/)
  assert.equal(correction.contentHashes, undefined)
  const json = JSON.stringify(replay)
  assert.equal(json.includes('old hunter2'), false)
  assert.equal(json.includes('new value'), false)
  assert.equal(replay.coverage.corrections.contentHashes, 'sha256')
})

test('buildReplay: missing / malformed sources become unavailable instead of throwing', () => {
  for (const input of [undefined, null, {}]) {
    const replay = buildReplay(input, { subjectId: 's1', now: NOW })
    assert.equal(replay.coverage.audit.status, UNAVAILABLE)
    assert.equal(replay.coverage.recallTraces.status, UNAVAILABLE)
    assert.equal(replay.coverage.lifecycleTransitions.status, UNAVAILABLE)
    assert.equal(replay.coverage.lifecycleState.status, UNAVAILABLE)
    assert.equal(replay.coverage.deleteReceipts.status, UNAVAILABLE)
    assert.equal(replay.coverage.corrections.status, UNAVAILABLE)
    assert.equal(replay.coverage.authorizations.status, UNAVAILABLE)
    assert.equal(replay.chains.some((chain) => chain.kind === 'recall'), false) // 没有 recall 证据时不伪造 recall 链
    assert.equal(replay.chains.find((chain) => chain.kind === 'delete').status, UNAVAILABLE)
    assert.equal(replay.chains.find((chain) => chain.kind === 'lifecycle').status, UNAVAILABLE)
    assert.ok(replay.summary.unavailableSources.includes('audit'))
    assert.ok(replay.summary.unavailableSources.includes('recallTraces'))
    assert.ok(replay.summary.unavailableSources.includes('deleteReceipts'))
    assert.ok(JSON.stringify(replay).includes('"unavailable"'))
    assert.equal(verifyReplayDigest(replay).ok, true)
  }

  // exportAudit 返回行数组也可直接构建；其余来源保持 unavailable
  const replay = buildReplay([{ id: 'a1', subject_id: 's1', event: 'first_day_disclosure', created_at: NOW, payload_json: '{"at":123}' }], { subjectId: 's1', now: NOW })
  assert.equal(replay.coverage.audit.status, 'available')
  assert.equal(replay.evidence.audit[0].payload.at, 123)
  assert.equal(replay.coverage.recallTraces.status, UNAVAILABLE)
  assert.equal(replay.summary.auditByStage.disclosure, 1)

  // 损坏的 recall 行：不抛错，字段级 unavailable
  const malformed = buildReplay({
    recallTraces: [{ id: 'r-bad', created_at: NOW, cue_json: 'not-json', candidate_ids_json: '{bad', selected_ids_json: '["c1"]', injected_ids_json: '[]' }],
  }, { subjectId: 's1', now: NOW })
  const recallChain = malformed.chains.find((chain) => chain.kind === 'recall')
  assert.equal(recallChain.status, 'partial')
  assert.equal(recallChain.stages[0].status, UNAVAILABLE)
  assert.ok(recallChain.gaps.includes('candidate_ids:unavailable'))
  assert.ok(recallChain.gaps.includes('cue:unavailable'))
  assert.deepEqual(recallChain.stages[1].ids, ['c1'])

  // 假 store：只有 exportAudit，所有表查询都抛错 → 读取失败被捕获为 unavailable
  const fakeStore = {
    exportAudit: () => [],
    db: { prepare: () => { throw new Error('no such table') } },
  }
  const fakeReplay = buildReplay(fakeStore, { subjectId: 's1', now: NOW })
  assert.equal(fakeReplay.coverage.audit.status, 'available')
  assert.equal(fakeReplay.coverage.audit.count, 0)
  assert.equal(fakeReplay.coverage.recallTraces.status, UNAVAILABLE)
  assert.equal(fakeReplay.coverage.lifecycleState.status, UNAVAILABLE)
  assert.equal(fakeReplay.coverage.deleteReceipts.status, UNAVAILABLE)
  assert.equal(fakeReplay.chains.find((chain) => chain.kind === 'lifecycle').status, UNAVAILABLE)
})

test('buildReplay: inconsistent recall traces and missing candidate resolution are flagged, not hidden', () => {
  const replay = buildReplay({
    recallTraces: [
      { id: 'r1', created_at: NOW, cue: ['c1'], candidateIds: ['c1'], selectedIds: ['c2'], injectedIds: ['c9'], reason: 'fts_hit', budget: 5, latencyMs: 4 },
      { id: 'r2', created_at: NOW + 1, cue: [], candidateIds: [], selectedIds: [], injectedIds: [], reason: 'no_hit', budget: 5, latencyMs: 2 },
    ],
    candidates: [{ id: 'c1', subjectId: 's1', kind: 'fact', sourceRef: 'e-missing', status: 'candidate', confidence: 0.4 }],
    episodes: [],
  }, { subjectId: 's1', now: NOW })
  const [r1, r2] = replay.chains.filter((chain) => chain.kind === 'recall')
  assert.equal(r1.status, 'partial')
  assert.ok(r1.gaps.includes('selected_not_in_candidates:c2'))
  assert.ok(r1.gaps.includes('injected_not_in_candidates:c9'))
  assert.ok(r1.gaps.includes('injected_not_selected:c9'))
  assert.equal(r1.stages[0].items[0].sourceStatus, 'missing')
  assert.equal(r2.status, 'complete')
  assert.equal(replay.metrics.recall.noHitTraces, 1)
  assert.equal(replay.metrics.recall.traces, 2)
})

test('buildReplay: lifecycle mismatch and unresolved authorization refs are reported', () => {
  const replay = buildReplay({
    lifecycleTransitions: [
      { id: 'lt1', subjectId: 's1', fromState: 'seed', toState: 'active', epoch: 1, at: NOW - 100, by: 'system:seed', authorizationRef: null, reason: null },
      { id: 'lt2', subjectId: 's1', fromState: 'active', toState: 'retired', epoch: 1, at: NOW, by: 'owner', authorizationRef: 'auth-missing', reason: 'owner ask' },
    ],
    lifecycleState: { subjectId: 's1', state: 'active', epoch: 1, lastTransitionAt: NOW, lastTransitionBy: 'owner', authorizationRef: 'auth-missing' },
  }, { subjectId: 's1', now: NOW })
  const lifecycle = replay.chains.find((chain) => chain.kind === 'lifecycle')
  assert.equal(lifecycle.status, 'partial')
  assert.ok(lifecycle.gaps.includes('current_state_mismatch_with_last_transition'))
  assert.deepEqual(lifecycle.unresolvedAuthorizationRefs, ['auth-missing'])
})

test('buildReplay: delete chain distinguishes unavailable / partial / complete receipts and ledger records', () => {
  const base = {
    lifecycleState: { subjectId: 's1', state: 'deleted', epoch: 1, lastTransitionAt: NOW, lastTransitionBy: 'owner' },
  }
  const partial = buildReplay(base, { subjectId: 's1', now: NOW })
  const deletePartial = partial.chains.find((chain) => chain.kind === 'delete')
  assert.equal(deletePartial.status, 'partial')
  assert.ok(deletePartial.gaps.includes('delete_receipt:unavailable'))
  assert.ok(deletePartial.gaps.includes('physical_cleanup:unavailable'))
  assert.ok(deletePartial.gaps.includes('uncontrolled_copies:unavailable'))

  const noEvidence = buildReplay({}, { subjectId: 's1', now: NOW }).chains.find((chain) => chain.kind === 'delete')
  assert.equal(noEvidence.status, UNAVAILABLE)
  assert.ok(noEvidence.gaps.includes('delete_receipt:unavailable'))

  // 只有 ledger tombstone：有 ledgerSeq，但缺少 removed/uncontrolled → partial
  const ledgerReplay = buildReplay({
    ledgerRecords: [
      { seq: 7, body: JSON.stringify({ kind: 'tombstone', reason: 'user_delete', at: NOW, db: '/tmp/life.db', counts: ['episodes:2'], password: 'hunter2' }) },
      { seq: 8, body: JSON.stringify({ kind: 'subject_expression', action: 'delete', subject_expression: 'expressed_no', token: 'tok-abcdefghijk' }) },
    ],
  }, { subjectId: 's1', now: NOW })
  const ledgerDelete = ledgerReplay.chains.find((chain) => chain.kind === 'delete')
  assert.equal(ledgerDelete.status, 'partial')
  assert.equal(ledgerDelete.receipts.length, 1)
  assert.equal(ledgerDelete.receipts[0].ledgerSeq, 7)
  assert.equal(ledgerDelete.receipts[0].kind, 'tombstone')
  assert.equal(ledgerDelete.receipts[0].reason, 'user_delete')
  assert.equal(ledgerReplay.coverage.deleteReceipts.ledgerOtherRecords, 1)
  const ledgerJson = JSON.stringify(ledgerReplay)
  assert.equal(ledgerJson.includes('hunter2'), false)
  assert.equal(ledgerJson.includes('tok-abcdefghijk'), false)

  // 完整回执（含 removed / uncontrolled）→ complete
  const complete = buildReplay(fullPlainData(), { subjectId: 's1', now: NOW }).chains.find((chain) => chain.kind === 'delete')
  assert.equal(complete.status, 'complete')
})

test('buildReplay: authorization validAtReplay only uses stored expires_at/revoked_at (no re-validation claim)', () => {
  const mk = (id, extra) => ({
    authorizationId: id, subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request', grantedAt: 1, ...extra,
  })
  const replay = buildReplay({
    authorizations: [
      mk('a-exp', { expiresAt: 500, revokedAt: null }),
      mk('a-rev', { expiresAt: 5000, revokedAt: 900 }),
      mk('a-ok', { expiresAt: 5000, revokedAt: null }),
      mk('a-missing', {}),
    ],
    audit: [],
  }, { subjectId: 's1', now: 1000 })
  const byId = Object.fromEntries(replay.chains.filter((chain) => chain.kind === 'authorization').map((chain) => [chain.authorizationId, chain]))
  assert.equal(byId['a-exp'].validAtReplay, 'expired')
  assert.equal(byId['a-rev'].validAtReplay, 'revoked')
  assert.equal(byId['a-ok'].validAtReplay, 'valid')
  assert.equal(byId['a-missing'].validAtReplay, UNAVAILABLE)
  // 表里有授权但 audit 没有对应事件 → partial（审计缺口不隐藏）
  assert.equal(byId['a-ok'].status, 'partial')
  assert.ok(byId['a-ok'].gaps.includes('audit_event:unavailable'))
})

test('LifeStore integration: read-only replay, links across tables, secrets redacted, digest verifiable', () => {
  const s = new LifeStore(':memory:')
  const secret = 'hunter2-very-secret'
  const apiKey = 'sk-live-abcdefghijklmnop'
  const bearer = 'Bearer abcdefghijk'

  s.addSubject('s1', 'test')
  s.initLifecycle('s1')
  s.transitionLifecycle('s1', 'active', { by: 'system:seed' })
  s.appendEpisode({ id: 'e1', subjectId: 's1', content: `my password is ${secret} and key ${apiKey}`, role: 'user', kind: 'user/message' })
  s.addCandidate({ id: 'c1', subjectId: 's1', kind: 'fact', content: 'raw candidate content', sourceRef: 'e1', confidence: 0.8 })
  s.addRecallTrace({
    id: 'tr1', sessionId: 'sess-1', turnId: 't1', cue: [`password=${secret}`, bearer],
    candidateIds: ['c1', 'c-missing'], selectedIds: ['c1'], injectedIds: ['c1'], reason: 'fts_hit', budget: 5, latencyMs: 12, createdAt: NOW - 5000,
  })
  const expression = s.createSubjectExpression({
    subjectId: 's1', action: 'retired', subjectExpression: 'not_requested', requestedBy: 'owner', reason: `password=${secret}`,
  })
  const auth = s.createOwnerAuthorization({
    subjectId: 's1', action: 'retired', grantedBy: 'owner', decisionCode: 'owner_request', expressionRef: expression.id,
    expiresAt: NOW + 600000, grantedAt: NOW - 4000, decisionNote: `Authorization: ${bearer}`, idempotencyKey: 'idem-retire-1',
  })
  s.transitionLifecycle('s1', 'retired', { by: 'owner', authorizationRef: auth.authorizationId, reason: 'owner asked' })
  s.appendEpisode({ id: 'e2', subjectId: 's1', content: `old text password=${secret}`, role: 'user', kind: 'user/message' })
  s.correctEpisode('e2', 'new text', { reason: 'fixed', correctedBy: 'owner' })
  s.recordAudit('s1', 'custom_note', { password: secret, nested: { apiKey }, note: `Authorization: ${bearer}` })

  const before = {
    audit: s.count('audit_log'),
    traces: s.count('recall_traces'),
    transitions: s.count('lifecycle_transitions'),
    corrections: s.count('episode_corrections'),
    auths: s.count('owner_authorizations'),
    expressions: s.count('subject_expressions'),
    lifecycle: s.getLifecycle('s1'),
  }

  // 证明没有任何写操作：所有 mutate 方法被替换成抛错
  const mutateNames = ['addSubject', 'recordAudit', 'appendEpisode', 'addCandidate', 'addRecallTrace', 'transitionLifecycle', 'correctEpisode', 'createOwnerAuthorization', 'createSubjectExpression', 'transaction', 'backupTo']
  const originals = {}
  for (const name of mutateNames) {
    originals[name] = s[name]
    s[name] = () => { throw new Error(`mutating method called during replay: ${name}`) }
  }
  let replay
  try {
    replay = buildReplay(s, { subjectId: 's1', now: NOW })
    const exported = exportRedactedAudit(s, { subjectId: 's1', limit: 100 })
    const chains = reconstructChains(s, { subjectId: 's1', now: NOW })
    assert.deepEqual(chains.chains, replay.chains)
    assert.equal(exported.status, 'available')
    assert.equal(exported.readOnly, true)
    assert.equal(exported.events.length, before.audit)
    assert.equal(JSON.stringify(exported).includes(secret), false)
    assert.equal(JSON.stringify(exported).includes(bearer), false)
  } finally {
    for (const name of mutateNames) s[name] = originals[name]
  }

  // 存储未被改变
  assert.equal(s.count('audit_log'), before.audit)
  assert.equal(s.count('recall_traces'), before.traces)
  assert.equal(s.count('lifecycle_transitions'), before.transitions)
  assert.equal(s.count('episode_corrections'), before.corrections)
  assert.equal(s.count('owner_authorizations'), before.auths)
  assert.equal(s.count('subject_expressions'), before.expressions)
  assert.deepEqual(s.getLifecycle('s1'), before.lifecycle)

  // 链状态
  const byKind = (kind) => replay.chains.filter((chain) => chain.kind === kind)
  const recall = byKind('recall')[0]
  assert.equal(recall.status, 'partial') // c-missing 无法解析来源
  assert.ok(recall.gaps.includes('candidate_unresolved:c-missing'))
  assert.equal(recall.stages[0].items.find((item) => item.id === 'c1').sourceStatus, 'present')
  assert.equal(recall.stages[0].items.find((item) => item.id === 'c-missing').status, UNAVAILABLE)
  assert.equal(byKind('correction')[0].status, 'complete')
  const authorization = byKind('authorization')[0]
  assert.equal(authorization.status, 'complete')
  assert.equal(authorization.validAtReplay, 'valid')
  assert.equal(authorization.source, 'owner_authorizations')
  assert.equal(authorization.expression.subjectExpression, 'not_requested')
  const lifecycle = byKind('lifecycle')[0]
  assert.equal(lifecycle.status, 'complete')
  assert.equal(lifecycle.currentState.state, 'retired')
  assert.deepEqual(lifecycle.transitions.map((t) => `${t.fromState}->${t.toState}`), ['seed->active', 'active->retired'])
  const deletion = byKind('delete')[0]
  assert.equal(deletion.status, UNAVAILABLE)
  assert.equal(deletion.lifecycleState, 'retired')

  // audit 事件（按 subject 过滤）；授权/表达/纠正链均能在 audit 与表之间连起来
  const auditEvents = replay.evidence.audit.map((event) => event.event)
  assert.ok(auditEvents.includes('owner_authorization_created'))
  assert.ok(auditEvents.includes('subject_expression_recorded'))
  assert.ok(auditEvents.includes('episode_correction'))
  assert.ok(auditEvents.includes('custom_note'))
  assert.equal(replay.coverage.audit.skipped, 0)

  const hasLink = (from, to, relation) => replay.links.some((link) => link.from === from && link.to === to && link.relation === relation)
  const authNode = replay.chains.find((chain) => chain.kind === 'authorization').chainId
  assert.equal(hasLink(expression.id, authNode, 'referenced_by'), true)
  const lifecycleNodes = lifecycle.transitions.map((transition) => transition.nodeId)
  assert.equal(lifecycleNodes.some((node) => hasLink(authNode, node, 'authorizes')), true)
  assert.equal(hasLink('recall:tr1', 'candidate:c1', 'candidate_reference'), true)

  // 秘密与原始内容不出现在任何输出里
  const json = JSON.stringify(replay)
  for (const leaked of [secret, apiKey, bearer, 'raw candidate content', 'old text', 'new text']) {
    assert.equal(json.includes(leaked), false, `leaked: ${leaked}`)
  }
  assert.equal(json.includes('idem-retire-1'), true)
  assert.equal(json.includes('sess-1'), true)
  assert.equal(replay.redaction.count > 0, true)
  assert.ok(replay.redaction.kinds.includes('bearer'))
  assert.ok(replay.redaction.kinds.includes('sensitive_key'))
  assert.equal(replay.coverage.recallTraces.subjectScoped, false)
  assert.equal(replay.coverage.candidates.note.includes('content is never exported'), true)
  assert.equal(verifyReplayDigest(replay).ok, true)
  assert.equal(verifyReplayDigest(JSON.parse(json)).ok, true)

  s.close()
})

test('LifeStore fallback: invalid audit payload JSON does not abort the replay export', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  s.recordAudit('s1', 'good_event', { ok: true })
  s.db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('audit:bad', 's1', 'bad_event', '{not json', NOW)
  s.recordAudit('s1', 'good_event_2', { ok: 2 })

  const replay = buildReplay(s, { subjectId: 's1', now: NOW })
  assert.equal(replay.coverage.audit.status, 'available')
  assert.equal(replay.coverage.audit.source, 'store.db:audit_log')
  assert.equal(replay.coverage.audit.notes.length, 1)
  assert.equal(replay.coverage.audit.error, null)
  const bad = replay.evidence.audit.find((event) => event.id === 'audit:bad')
  assert.equal(bad.payload, UNAVAILABLE)
  assert.equal(bad.payloadStatus, UNAVAILABLE)
  assert.equal(bad.payloadError, 'invalid_payload_json')
  assert.equal(replay.evidence.audit.filter((event) => event.event === 'good_event' || event.event === 'good_event_2').length, 2)
  assert.equal(verifyReplayDigest(replay).ok, true)
  s.close()
})

test('readers: limit/truncation ordering and explicit empty vs missing', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  const insert = s.db.prepare('INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
  insert.run('audit:a1', 's1', 'event_1', '{"n":1}', NOW - 300)
  insert.run('audit:a2', 's1', 'event_2', '{"n":2}', NOW - 200)
  insert.run('audit:a3', 's1', 'event_3', '{"n":3}', NOW - 100)
  const limited = readAuditEvents(s, { subjectId: 's1', limit: 2 })
  assert.equal(limited.status, 'available')
  assert.equal(limited.truncated, true)
  assert.equal(limited.count, 2)
  assert.deepEqual(limited.items.map((event) => event.event), ['event_2', 'event_3'])
  const all = readAuditEvents(s, { subjectId: 's1', limit: 10 })
  assert.equal(all.truncated, false)
  assert.deepEqual(all.items.map((event) => event.event), ['event_1', 'event_2', 'event_3'])
  assert.equal(readAuditEvents(undefined).status, UNAVAILABLE)
  assert.equal(readRecallTraces([]).status, 'available')
  assert.equal(readRecallTraces([]).count, 0)
  assert.equal(readRecallTraces(undefined).status, UNAVAILABLE)
  s.close()
})
