import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const journal = (store) => store.db.prepare('SELECT * FROM write_gate_journal ORDER BY seq').all()
// task-47 auth wiring: token + controlled Origin (assertions unchanged).
const UI_TOKEN = 'ui-write-gate-test-token-2026'

async function boot(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store,
    dbPath: ':memory:',
    backupDir: join(tmpdir(), 'life-ui-write-gate-backups'),
    token: UI_TOKEN,
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())))
  const base = `http://127.0.0.1:${port}`
  const authHeaders = { 'x-life-ui-token': UI_TOKEN, origin: base }

  const call = async (path, payload, headers = {}) => {
    const init = { method: payload === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...authHeaders, ...headers } }
    if (payload !== undefined) init.body = JSON.stringify(payload)
    const response = await fetch(`${base}${path}`, init)
    return { status: response.status, body: await response.json() }
  }

  const raw = async (path, text) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: text,
    })
    return { status: response.status, body: await response.json() }
  }

  return { store, call, raw }
}

function addOtherSubject(store) {
  store.addSubject('other', 'other')
  store.ensureLifecycle('other')
  return store.getLifecycle('other')
}

test('memory update/delete: gated, journaled with versions/diff/audit, state version tracked', async (t) => {
  const { store, call } = await boot(t)
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', content: 'old' })

  const updated = await call('/api/memory/update', { id: 'ep-1', content: 'new', reason: 'fix' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.ok, true)
  assert.equal(updated.body.changed, true)
  assert.equal(updated.body.duplicate, false)
  assert.equal(updated.body.writeGate.operation, 'ui.memory.update')
  // v0.9 audit fix: write responses carry an opaque target token, not the bare id.
  assert.match(updated.body.writeGate.targetId, /^tg_[0-9a-f]{16}$/)
  assert.equal(updated.body.writeGate.targetId.includes('ep-1'), false)
  assert.equal(updated.body.writeGate.origin, 'ui')
  assert.equal(updated.body.writeGate.versionAfter, 1)
  assert.equal(updated.body.writeGate.epoch, 1)
  assert.match(updated.body.writeGate.queueKey, /^wq_[0-9a-f]{16}$/)
  assert.equal(updated.body.writeGate.queueKey.includes('/'), false, 'queueKey must not leak a path')
  assert.equal(store.getEpisode('ep-1').content, 'new')
  assert.equal(store.listEpisodeCorrections('ep-1').length, 1)

  const deleted = await call('/api/memory/delete', { id: 'ep-1' })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.ok, true)
  assert.equal(deleted.body.changed, true)
  assert.equal(deleted.body.writeGate.versionAfter, 2)
  assert.equal(store.getEpisode('ep-1').deleted, 1)

  const rows = journal(store)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].operation, 'ui.memory.update')
  assert.equal(rows[0].origin, 'ui')
  assert.equal(rows[0].status, 'committed')
  assert.equal(rows[0].source_ref, 'life-ui')
  assert.deepEqual(JSON.parse(rows[0].diff_json).updated.content, { before: 'old', after: 'new' })
  assert.equal(rows[1].operation, 'ui.memory.delete')
  assert.equal(rows[1].version, 2)
  assert.deepEqual(JSON.parse(rows[1].diff_json).updated.deleted, { before: 0, after: 1 })
  assert.ok(rows[0].entity_version_after >= 1)
  assert.ok(rows[0].entity_version_after > rows[0].entity_version_before)
  // deleteEpisode soft-deletes without appending a state version; the gate still records before/after.
  assert.equal(rows[1].entity_version_after, rows[1].entity_version_before)

  const audit = store.exportAudit('default')
  assert.equal(audit.filter((row) => row.event === 'write_gate_committed').length, 2)
})

test('gate rejects wrong write authority, stale epoch and missing lifecycle with explicit codes', async (t) => {
  const { store, call } = await boot(t)
  addOtherSubject(store)
  const lifecycle = store.getLifecycle('default')

  const badAuthority = await call('/api/sandbox/add', { kind: 'note', content: 'x', writeAuthority: 'not-the-token' })
  assert.equal(badAuthority.status, 403)
  assert.equal(badAuthority.body.ok, false)
  assert.equal(badAuthority.body.code, 'WRITE_AUTHORITY_INVALID')
  assert.match(badAuthority.body.error, /write authority/i)
  assert.equal(store.listSandboxItems('default').length, 0)
  let rows = journal(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'rejected')
  assert.equal(rows[0].error_code, 'WRITE_AUTHORITY_INVALID')

  const okAuthority = await call('/api/sandbox/add', { kind: 'note', content: 'x', writeAuthority: lifecycle.write_authority })
  assert.equal(okAuthority.status, 200)
  assert.equal(store.listSandboxItems('default').length, 1)

  const staleEpoch = await call('/api/sandbox/add', { kind: 'note', content: 'y', epoch: 0 })
  assert.equal(staleEpoch.status, 409)
  assert.equal(staleEpoch.body.code, 'OLD_EPOCH')
  const futureEpoch = await call('/api/sandbox/add', { kind: 'note', content: 'y', epoch: 99 })
  assert.equal(futureEpoch.status, 409)
  assert.equal(futureEpoch.body.code, 'EPOCH_MISMATCH')

  const missingLifecycle = await call('/api/sandbox/add', { subjectId: 'ghost', kind: 'note', content: 'z' })
  assert.equal(missingLifecycle.status, 409)
  assert.equal(missingLifecycle.body.code, 'LIFECYCLE_MISSING')

  const other = await call('/api/sandbox/add', { subjectId: 'other', kind: 'note', content: 'isolated' })
  assert.equal(other.status, 200)
  assert.equal(other.body.writeGate.subjectId, 'other')
  assert.equal(store.listSandboxItems('other').length, 1)
  assert.equal(store.listSandboxItems('default').length, 1)

  rows = journal(store)
  assert.equal(rows.filter((row) => row.status === 'committed').length, 2)
  assert.ok(rows.some((row) => row.status === 'rejected' && row.error_code === 'OLD_EPOCH'))
  assert.ok(rows.some((row) => row.status === 'rejected' && row.error_code === 'EPOCH_MISMATCH'))
  assert.ok(rows.some((row) => row.status === 'rejected' && row.error_code === 'LIFECYCLE_MISSING'))
})

test('entity writes enforce subject ownership before mutating', async (t) => {
  const { store, call } = await boot(t)
  addOtherSubject(store)
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', content: 'keep' })
  store.addCandidate({ id: 'cand-1', subjectId: 'default', kind: 'fact', content: 'c' })
  store.addOpenDecision({ id: 'dec-1', subjectId: 'default', question: 'q' })

  const episode = await call('/api/memory/delete', { id: 'ep-1', subjectId: 'other' })
  assert.equal(episode.status, 400)
  assert.equal(episode.body.code, 'SUBJECT_MISMATCH')
  assert.equal(store.getEpisode('ep-1').deleted, 0)

  const candidate = await call('/api/candidate/delete', { id: 'cand-1', subjectId: 'other' })
  assert.equal(candidate.status, 400)
  assert.equal(candidate.body.code, 'SUBJECT_MISMATCH')
  assert.ok(store.db.prepare('SELECT 1 AS found FROM encoding_candidates WHERE id = ?').get('cand-1'))

  const decision = await call('/api/decision/status', { id: 'dec-1', subjectId: 'other', status: 'resolved' })
  assert.equal(decision.status, 400)
  assert.equal(decision.body.code, 'SUBJECT_MISMATCH')
  assert.equal(store.db.prepare('SELECT status FROM open_decisions WHERE id = ?').get('dec-1').status, 'open')

  const rows = journal(store)
  assert.equal(rows.length, 3)
  assert.ok(rows.every((row) => row.status === 'failed' && row.error_code === 'SUBJECT_MISMATCH'))
  assert.ok(rows.every((row) => row.subject_id === 'other'))
  assert.equal(store.exportAudit('other').filter((row) => row.event === 'write_gate_failed').length, 3)
})

test('idempotency: replayed key returns the committed result without a second mutation', async (t) => {
  const { store, call } = await boot(t)

  const first = await call('/api/sandbox/add', { kind: 'note', content: 'once', idempotencyKey: 'k1' })
  assert.equal(first.status, 200)
  assert.equal(first.body.duplicate, false)
  assert.ok(first.body.id)
  assert.match(first.body.writeGate.dedupeKey, /^dd_[0-9a-f]{16}$/)
  assert.equal(first.body.writeGate.dedupeKey.includes('k1'), false)

  const replay = await call('/api/sandbox/add', { kind: 'note', content: 'once', idempotencyKey: 'k1' })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.duplicate, true)
  assert.equal(replay.body.id, first.body.id)
  assert.equal(replay.body.writeGate.journalId, first.body.writeGate.journalId)
  assert.equal(store.listSandboxItems('default').length, 1)

  const headerReplay = await call('/api/sandbox/add', { kind: 'note', content: 'header' }, { 'idempotency-key': 'h1' })
  assert.equal(headerReplay.status, 200)
  const headerAgain = await call('/api/sandbox/add', { kind: 'note', content: 'header' }, { 'idempotency-key': 'h1' })
  assert.equal(headerAgain.body.duplicate, true)
  assert.equal(headerAgain.body.id, headerReplay.body.id)
  assert.equal(store.listSandboxItems('default').length, 2)

  // Same key on another endpoint must not collide (endpoint-namespaced key).
  const otherOperation = await call('/api/memory/update', { id: 'nope', content: 'x', idempotencyKey: 'k1' })
  assert.equal(otherOperation.status, 400)
  assert.equal(otherOperation.body.code, 'INVALID_REQUEST')

  const committed = journal(store).filter((row) => row.status === 'committed')
  assert.equal(committed.length, 2)
  assert.deepEqual(committed.map((row) => row.dedupe_key).sort(), ['idem:ui.sandbox.add:h1', 'idem:ui.sandbox.add:k1'])
})

test('lifecycle transition is gated; paused blocks writes, governance still allowed; invalid transitions fail clearly', async (t) => {
  const { store, call } = await boot(t)

  const paused = await call('/api/lifecycle/transition', { to: 'paused', reason: 'test pause' })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.ok, true)
  assert.equal(paused.body.from, 'active')
  assert.equal(paused.body.to, 'paused')
  assert.equal(paused.body.epoch, 1)
  assert.equal(paused.body.writeGate.operation, 'ui.lifecycle.transition')
  assert.equal(paused.body.writeGate.origin, 'ui')
  assert.equal(store.getLifecycle('default').state, 'paused')
  const transitionJournal = journal(store)
  assert.equal(transitionJournal.length, 1)
  assert.equal(transitionJournal[0].status, 'committed')
  assert.equal(transitionJournal[0].operation, 'ui.lifecycle.transition')
  assert.deepEqual(JSON.parse(transitionJournal[0].diff_json).updated.state, { before: 'active', after: 'paused' })

  const blocked = await call('/api/sandbox/add', { kind: 'note', content: 'blocked' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'LIFECYCLE_NOT_WRITABLE')
  assert.equal(store.listSandboxItems('default').length, 0)

  const blockedImport = await call('/api/import', { episodes: [{ id: 'imp-paused', content: 'x' }] })
  assert.equal(blockedImport.status, 409)
  assert.equal(blockedImport.body.code, 'LIFECYCLE_NOT_WRITABLE')

  // Authorization is a governance record and must still be creatable while paused.
  const authorization = await call('/api/authorization', {
    action: 'active', decisionCode: 'owner_request',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'owner-session:test', grantorEpoch: 1,
    scope: { action: 'active' }, targets: [],
  })
  assert.equal(authorization.status, 200)
  assert.equal(authorization.body.ok, true)
  assert.ok(authorization.body.authorizationId)
  assert.equal(authorization.body.writeGate.operation, 'ui.authorization')

  const resumed = await call('/api/lifecycle/transition', {
    to: 'active', authorizationRef: authorization.body.authorizationId,
    sessionRef: 'owner-session:test', epoch: 1, reason: 'resume',
  })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.body.to, 'active')
  assert.equal(store.getLifecycle('default').state, 'active')

  // High-risk transition without authorization is rejected and rolled back clearly.
  const before = journal(store).length
  const denied = await call('/api/lifecycle/transition', { to: 'retired' })
  assert.equal(denied.status, 400)
  assert.equal(denied.body.ok, false)
  assert.equal(denied.body.code, 'MUTATION_FAILED')
  assert.match(denied.body.error, /authorization_ref required/)
  assert.equal(store.getLifecycle('default').state, 'active')
  const after = journal(store)
  assert.equal(after.length, before + 1)
  assert.equal(after[after.length - 1].status, 'failed')
})

test('archived -> active bumps the epoch; stale epoch writes rejected, transition journal binds old epoch', async (t) => {
  const { store, call } = await boot(t)

  const archived = await call('/api/lifecycle/transition', { to: 'archived' })
  assert.equal(archived.status, 200)
  assert.equal(archived.body.to, 'archived')
  assert.equal(archived.body.epoch, 1)

  // Governance record is still creatable while archived, enabling the return to active.
  const authorization = await call('/api/authorization', {
    action: 'active',
    expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'owner-session:test', grantorEpoch: 1,
    scope: { action: 'active' }, targets: [],
  })
  assert.equal(authorization.status, 200)
  assert.ok(authorization.body.authorizationId)

  const restored = await call('/api/lifecycle/transition', {
    to: 'active', authorizationRef: authorization.body.authorizationId, sessionRef: 'owner-session:test', epoch: 1,
  })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.to, 'active')
  assert.equal(restored.body.epoch, 2)
  assert.equal(restored.body.writeGate.epoch, 1)
  assert.equal(store.getLifecycle('default').epoch, 2)
  const transitionRows = journal(store).filter((row) => row.operation === 'ui.lifecycle.transition' && row.status === 'committed')
  assert.equal(transitionRows.length, 2)
  assert.equal(transitionRows[transitionRows.length - 1].epoch, 1)

  const stale = await call('/api/sandbox/add', { kind: 'note', content: 'stale', epoch: 1 })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'OLD_EPOCH')
  assert.equal(store.listSandboxItems('default').length, 0)

  const current = await call('/api/sandbox/add', { kind: 'note', content: 'fresh', epoch: 2 })
  assert.equal(current.status, 200)
  assert.equal(current.body.writeGate.epoch, 2)

  // A queued transition submitted with a stale epoch is rejected by the gate.
  const staleTransition = await call('/api/lifecycle/transition', { to: 'paused', epoch: 1 })
  assert.equal(staleTransition.status, 409)
  assert.equal(staleTransition.body.code, 'OLD_EPOCH')
  assert.equal(store.getLifecycle('default').state, 'active')
})

test('concurrent UI writes serialize on one subject/epoch queue with monotonic journal versions', async (t) => {
  const { store, call } = await boot(t)
  const total = 12

  const responses = await Promise.all(Array.from({ length: total }, (_, index) => call('/api/sandbox/add', {
    kind: 'note', content: `concurrent-${index}`,
  })))
  assert.ok(responses.every((response) => response.status === 200 && response.body.ok === true))
  const ids = new Set(responses.map((response) => response.body.id))
  assert.equal(ids.size, total)
  assert.equal(store.listSandboxItems('default').length, total)

  const queueKeys = new Set(responses.map((response) => response.body.writeGate.queueKey))
  assert.equal(queueKeys.size, 1)
  assert.match([...queueKeys][0], /^wq_[0-9a-f]{16}$/)

  const rows = journal(store).filter((row) => row.status === 'committed')
  assert.equal(rows.length, total)
  assert.deepEqual(rows.map((row) => row.version), Array.from({ length: total }, (_, index) => index + 1))
  assert.deepEqual(rows.map((row) => row.seq), [...rows.map((row) => row.seq)].sort((a, b) => a - b))
})

test('candidate, sandbox, decision and habit endpoints write through the gate', async (t) => {
  const { store, call } = await boot(t)
  store.addCandidate({ id: 'cand-1', subjectId: 'default', kind: 'fact', content: 'c' })
  store.addOpenDecision({ id: 'dec-1', subjectId: 'default', question: 'q' })
  store.addHabitPattern({ id: 'habit-1', subjectId: 'default', cue: 'cue', action: 'act' })
  store.addSandboxItem({ id: 'sand-1', subjectId: 'default', kind: 'note', content: 'c0' })

  // B2 (v0.8 audit): "promoted" now goes through the FR-20 write gate in the
  // same transaction. A candidate without a source episode/envelope is
  // refused with 409 and keeps its status.
  const promoted = await call('/api/candidate/status', { id: 'cand-1', status: 'promoted' })
  assert.equal(promoted.status, 409)
  assert.equal(promoted.body.code, 'PROMOTE_GATE_REJECTED')
  assert.equal(store.db.prepare('SELECT status FROM encoding_candidates WHERE id = ?').get('cand-1').status, 'candidate')
  // Other statuses keep the legacy write-gate path.
  const candidate = await call('/api/candidate/status', { id: 'cand-1', status: 'rejected' })
  assert.equal(candidate.status, 200)
  assert.equal(candidate.body.changed, true)
  assert.equal(candidate.body.writeGate.operation, 'ui.candidate.status')
  assert.equal(store.db.prepare('SELECT status FROM encoding_candidates WHERE id = ?').get('cand-1').status, 'rejected')

  const invalidCandidate = await call('/api/candidate/status', { id: 'cand-1', status: 'bogus' })
  assert.equal(invalidCandidate.status, 400)
  assert.equal(invalidCandidate.body.code, 'INVALID_REQUEST')

  const removedCandidate = await call('/api/candidate/delete', { id: 'cand-1' })
  assert.equal(removedCandidate.status, 200)
  assert.equal(removedCandidate.body.changed, true)
  assert.equal(store.db.prepare('SELECT 1 AS found FROM encoding_candidates WHERE id = ?').get('cand-1'), undefined)

  const added = await call('/api/sandbox/add', { kind: 'task', content: 'new sandbox item' })
  assert.equal(added.status, 200)
  assert.ok(added.body.id)
  const sandboxId = added.body.id

  const sandboxUpdate = await call('/api/sandbox/update', { id: 'sand-1', status: 'done', content: 'c1' })
  assert.equal(sandboxUpdate.status, 200)
  assert.equal(sandboxUpdate.body.writeGate.operation, 'ui.sandbox.update')
  const sandboxRow = store.db.prepare('SELECT * FROM sandbox_items WHERE id = ?').get('sand-1')
  assert.equal(sandboxRow.status, 'done')
  assert.equal(sandboxRow.content, 'c1')

  const sandboxDelete = await call('/api/sandbox/delete', { id: sandboxId })
  assert.equal(sandboxDelete.status, 200)
  assert.equal(sandboxDelete.body.changed, true)

  const decision = await call('/api/decision/status', { id: 'dec-1', status: 'resolved', context: 'ctx' })
  assert.equal(decision.status, 200)
  assert.equal(decision.body.changed, true)
  assert.equal(decision.body.writeGate.operation, 'ui.decision.status')
  const decisionRow = store.db.prepare('SELECT * FROM open_decisions WHERE id = ?').get('dec-1')
  assert.equal(decisionRow.status, 'resolved')
  assert.equal(decisionRow.context, 'ctx')

  const habit = await call('/api/habit/delete', { id: 'habit-1' })
  assert.equal(habit.status, 200)
  assert.equal(habit.body.changed, true)
  assert.equal(habit.body.writeGate.operation, 'ui.habit.delete')
  assert.equal(store.db.prepare('SELECT 1 AS found FROM habit_patterns WHERE id = ?').get('habit-1'), undefined)

  const missing = await call('/api/habit/delete', { id: 'nope' })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.code, 'INVALID_REQUEST')
  assert.match(missing.body.error, /not found/)

  const committedOperations = journal(store)
    .filter((row) => row.status === 'committed')
    .map((row) => row.operation)
  for (const operation of [
    'ui.candidate.status', 'ui.candidate.delete', 'ui.sandbox.add', 'ui.sandbox.update',
    'ui.sandbox.delete', 'ui.decision.status', 'ui.habit.delete',
  ]) {
    assert.ok(committedOperations.includes(operation), `missing journal operation ${operation}`)
  }
})

test('import is gated and namespaced to the selected subject', async (t) => {
  const { store, call } = await boot(t)
  addOtherSubject(store)

  const imported = await call('/api/import', {
    episodes: [{ id: 'imp-1', content: 'imported', created_at: 123 }],
    candidates: [{ id: 'imp-c1', kind: 'fact', content: 'c', created_at: 123 }],
  })
  assert.equal(imported.status, 200)
  assert.equal(imported.body.ok, true)
  assert.equal(imported.body.episodes, 1)
  assert.equal(imported.body.candidates, 1)
  assert.equal(imported.body.writeGate.operation, 'ui.import')
  assert.equal(store.getEpisode('imp-1').subject_id, 'default')

  const otherImport = await call('/api/import', {
    subjectId: 'other',
    episodes: [{ id: 'imp-2', content: 'other import' }],
  })
  assert.equal(otherImport.status, 200)
  assert.equal(otherImport.body.writeGate.subjectId, 'other')
  assert.equal(store.getEpisode('imp-2').subject_id, 'other')
  assert.equal(store.db.prepare('SELECT subject_id FROM encoding_candidates WHERE id = ?').get('imp-c1').subject_id, 'default')

  const rows = journal(store)
  assert.equal(rows.length, 2)
  assert.ok(rows.every((row) => row.operation === 'ui.import' && row.status === 'committed'))
  assert.deepEqual(rows.map((row) => row.subject_id).sort(), ['default', 'other'])
})

test('malformed requests fail with explicit 400 codes', async (t) => {
  const { store, call, raw } = await boot(t)

  const invalidJson = await raw('/api/memory/update', '{not-json')
  assert.equal(invalidJson.status, 400)
  assert.equal(invalidJson.body.code, 'INVALID_REQUEST')
  assert.match(invalidJson.body.error, /valid JSON/)

  const missingStatus = await call('/api/candidate/status', { id: 'c1' })
  assert.equal(missingStatus.status, 400)
  assert.equal(missingStatus.body.code, 'INVALID_REQUEST')

  const missingId = await call('/api/memory/update', { id: '', content: 'x' })
  assert.equal(missingId.status, 400)
  assert.equal(missingId.body.code, 'INVALID_REQUEST')
  assert.match(missingId.body.error, /episode id is required/)

  const missingTo = await call('/api/lifecycle/transition', {})
  assert.equal(missingTo.status, 400)
  assert.equal(missingTo.body.code, 'INVALID_REQUEST')
  assert.match(missingTo.body.error, /to is required/)

  const badEpoch = await call('/api/sandbox/add', { epoch: 'abc', content: 'x' })
  assert.equal(badEpoch.status, 400)
  assert.equal(badEpoch.body.code, 'INVALID_REQUEST')
  assert.match(badEpoch.body.error, /epoch/)

  const arrayBody = await call('/api/import', [])
  assert.equal(arrayBody.status, 400)
  assert.equal(arrayBody.body.code, 'INVALID_REQUEST')

  const missingAction = await call('/api/authorization', {})
  assert.equal(missingAction.status, 400)
  assert.equal(missingAction.body.code, 'INVALID_REQUEST')
  assert.deepEqual(missingAction.body.must, ['action'])

  // None of these reached the mutation path.
  assert.equal(store.listSandboxItems('default').length, 0)
  const rows = journal(store)
  assert.equal(rows.filter((row) => row.status === 'committed').length, 0)
  // Only the in-mutate id check (memory/update with an empty id) entered the gate and failed there.
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'failed')
  assert.equal(rows[0].operation, 'ui.memory.update')
  assert.equal(rows[0].error_code, 'INVALID_REQUEST')
})
