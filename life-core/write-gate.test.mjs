import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  WriteGate,
  WriteGateError,
  WRITE_GATE_CODES,
  createWriteGate,
  buildDedupeKey,
  diffSnapshots,
  queueKeyFor,
  sharedQueueStats,
  resetIdleSharedQueues,
} from './write-gate.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeStore(subjectId = 'default') {
  const store = new LifeStore(':memory:')
  store.addSubject(subjectId, `test-${subjectId}`)
  store.ensureLifecycle(subjectId)
  return store
}

function episode(id, content = 'hello') {
  return { id, subjectId: 'default', content }
}

function recover(store, subjectId = 'default') {
  const auth = store.createOwnerAuthorization({
    subjectId, action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
  })
  return store.recoverLifecycle(subjectId, { authorizationRef: auth.authorizationId, missingSegment: 'test', interruptionNotice: 'recovered' })
}

/* ------------------------------------------------------------------ */
/* pure helpers                                                         */
/* ------------------------------------------------------------------ */

test('buildDedupeKey: explicit key wins, turn/wake compose with operation and target', () => {
  assert.equal(buildDedupeKey({ idempotencyKey: 'k1', turnId: 't1' }), 'idem:k1')
  assert.equal(buildDedupeKey({ turnId: 't1', operation: 'episode.append' }), 'turn:t1|op:episode.append')
  assert.equal(buildDedupeKey({ turnId: 12, operation: 'op', targetId: 'e1' }), 'turn:12|op:op|target:e1')
  assert.equal(buildDedupeKey({ wakeId: 'w9', operation: 'surface' }), 'wake:w9|op:surface')
  assert.equal(buildDedupeKey({ turnId: 't1', wakeId: 'w1', operation: 'op' }), 'turn:t1|wake:w1|op:op')
  assert.equal(buildDedupeKey({ operation: 'op' }), null)
  assert.equal(buildDedupeKey({}), null)
  assert.equal(buildDedupeKey({ turnId: '   ' }), null)
})

test('diffSnapshots: nested added/removed/updated, arrays, identical and truncation', () => {
  const diff = diffSnapshots({ a: 1, b: { c: 2 }, drop: true }, { a: 1, b: { c: 3, d: 4 }, list: [1, 2] })
  assert.equal(diff.hasChanges, true)
  assert.equal(diff.truncated, false)
  assert.deepEqual(diff.added, { 'b.d': 4, list: [1, 2] })
  assert.deepEqual(diff.removed, { drop: true })
  assert.deepEqual(diff.updated, { 'b.c': { before: 2, after: 3 } })

  assert.equal(diffSnapshots({ a: 1 }, { a: 1 }).hasChanges, false)

  const arrayDiff = diffSnapshots({ list: [1, 2] }, { list: [1, 3] })
  assert.deepEqual(arrayDiff.updated.list, { before: [1, 2], after: [1, 3] })

  const truncated = diffSnapshots({ a: 1, b: 2 }, { a: 2, b: 3 }, { maxEntries: 1 })
  assert.equal(truncated.truncated, true)
})

test('queueKeyFor distinguishes subject and epoch, and is stable per store', () => {
  const store = makeStore()
  const k1 = queueKeyFor(store, 'default', 1)
  assert.notEqual(k1, queueKeyFor(store, 'default', 2))
  assert.notEqual(k1, queueKeyFor(store, 'other', 1))
  assert.equal(k1, queueKeyFor(store, 'default', 1))
  assert.match(k1, /::subject=default::epoch=1$/)
})

/* ------------------------------------------------------------------ */
/* serialized queue + version/diff                                      */
/* ------------------------------------------------------------------ */

test('write: serial queue applies mutation, records version/diff/audit, and journal row', async () => {
  const store = makeStore()
  const gate = createWriteGate(store, { subjectId: 'default', origin: 'ui' })

  const result = await gate.write({
    turnId: 'turn-1',
    operation: 'episode.append',
    targetId: 'ep-1',
    sourceRef: 'test',
    snapshot: () => ({ episodes: store.count('episodes'), hasEp1: Boolean(store.getEpisode('ep-1')) }),
    mutate: () => store.appendEpisode(episode('ep-1')),
  })

  assert.equal(result.ok, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.subjectId, 'default')
  assert.equal(result.epoch, 1)
  assert.equal(result.versionBefore, 0)
  assert.equal(result.versionAfter, 1)
  assert.equal(result.entityVersionBefore, 0)
  assert.equal(result.entityVersionAfter, 1)
  assert.equal(result.diff.hasChanges, true)
  assert.deepEqual(result.diff.updated.episodes, { before: 0, after: 1 })
  assert.deepEqual(result.diff.updated.hasEp1, { before: false, after: true })
  assert.equal(result.result.inserted, true)
  assert.equal(store.count('episodes'), 1)

  const committed = gate.history({ status: 'committed' })
  assert.equal(committed.length, 1)
  assert.equal(committed[0].id, result.journalId)
  assert.equal(committed[0].version, 1)
  assert.equal(committed[0].dedupe_key, 'turn:turn-1|op:episode.append|target:ep-1')
  assert.deepEqual(committed[0].diff.updated.episodes, { before: 0, after: 1 })

  const audit = store.exportAudit('default')
  assert.ok(audit.some((row) => row.event === 'write_gate_committed' && row.payload.journalId === result.journalId))
})

test('shared queue: UI and capture gates on the same store serialize against each other', async () => {
  const store = makeStore()
  const ui = new WriteGate(store, { subjectId: 'default', origin: 'ui' })
  const capture = new WriteGate(store, { subjectId: 'default', origin: 'capture' })

  let active = 0
  let peak = 0
  const task = (label) => async () => {
    active += 1
    peak = Math.max(peak, active)
    await sleep(15)
    active -= 1
    return store.appendEpisode(episode(label, label))
  }

  const [a, b] = await Promise.all([
    ui.write({ turnId: 'ui-1', operation: 'episode.append', mutate: task('ui-ep') }),
    capture.write({ turnId: 'cap-1', operation: 'episode.append', mutate: task('cap-ep') }),
  ])

  assert.equal(peak, 1, 'writes from two gates must not overlap')
  assert.equal(a.versionAfter + b.versionAfter, 3, 'gate versions are 1 and 2 in some order')
  assert.equal(store.count('episodes'), 2)
  const stats = sharedQueueStats().find((entry) => entry.key === a.queueKey)
  assert.ok(stats)
  assert.equal(stats.pending, 0)
  assert.equal(stats.total, 2)
})

test('queues are separated by subject: a slow write for one subject does not block another', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('a', 'A')
  store.addSubject('b', 'B')
  store.ensureLifecycle('a')
  store.ensureLifecycle('b')
  const gateA = new WriteGate(store, { subjectId: 'a', origin: 'ui' })
  const gateB = new WriteGate(store, { subjectId: 'b', origin: 'ui' })
  const order = []

  const slow = gateA.write({
    turnId: 'a-1', operation: 'noop',
    mutate: async () => { await sleep(40); order.push('a'); return 'a' },
  })
  const fast = gateB.write({
    turnId: 'b-1', operation: 'noop',
    mutate: async () => { order.push('b'); return 'b' },
  })
  await Promise.all([slow, fast])
  assert.deepEqual(order, ['b', 'a'])
})

/* ------------------------------------------------------------------ */
/* idempotency                                                          */
/* ------------------------------------------------------------------ */

test('turn_id replay is a duplicate; different operations in the same turn are distinct', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default' })
  let calls = 0
  const mutate = () => { calls += 1; return store.appendEpisode(episode('ep-turn')) }

  const first = await gate.write({ turnId: 'turn-42', operation: 'episode.append', mutate })
  const replay = await gate.write({ turnId: 'turn-42', operation: 'episode.append', mutate })

  assert.equal(first.duplicate, false)
  assert.equal(replay.duplicate, true)
  assert.equal(calls, 1)
  assert.equal(store.count('episodes'), 1)
  assert.equal(replay.versionAfter, first.versionAfter)
  assert.equal(replay.journalId, first.journalId)
  assert.deepEqual(replay.result, first.result)

  let secondCalls = 0
  const other = await gate.write({
    turnId: 'turn-42', operation: 'candidate.add',
    mutate: () => { secondCalls += 1; return 'ok' },
  })
  assert.equal(other.duplicate, false)
  assert.equal(secondCalls, 1)
  assert.equal(other.versionAfter, first.versionAfter + 1)
})

test('wake_id dedupe and explicit idempotency key (precedence over turn_id)', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default', origin: 'wake' })
  let wakeCalls = 0
  const wake = () => gate.write({
    wakeId: 'wake-7', operation: 'prospective.markSurfaced', targetId: 'p-1',
    mutate: () => { wakeCalls += 1; return { surfaced: ['p-1'] } },
  })
  const [w1, w2] = await Promise.all([wake(), wake()])
  assert.equal(wakeCalls, 1)
  assert.equal(Number(w1.duplicate) + Number(w2.duplicate), 1)

  let idemCalls = 0
  const idem = (turnId) => gate.write({
    idempotencyKey: 'action-key-1', turnId, operation: 'action.run',
    mutate: () => { idemCalls += 1; return 'done' },
  })
  const i1 = await idem('turn-a')
  const i2 = await idem('turn-b')
  assert.equal(i1.duplicate, false)
  assert.equal(i2.duplicate, true)
  assert.equal(i2.dedupeKey, 'idem:action-key-1')
  assert.equal(idemCalls, 1)
})

test('dedupe survives reopening the SQLite store (fresh gate, same DB file)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-write-gate-'))
  const path = join(dir, 'life.db')
  try {
    let store = new LifeStore(path)
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    let gate = new WriteGate(store, { subjectId: 'default', origin: 'capture' })
    const first = await gate.write({
      wakeId: 'wake-persist', operation: 'prospective.surface', targetId: 'p1',
      mutate: () => store.appendEpisode(episode('ep-persist')),
    })
    assert.equal(first.duplicate, false)
    store.close()

    store = new LifeStore(path)
    gate = new WriteGate(store, { subjectId: 'default', origin: 'ui' })
    let calls = 0
    const second = await gate.write({
      wakeId: 'wake-persist', operation: 'prospective.surface', targetId: 'p1',
      mutate: () => { calls += 1; return 'must not run' },
    })
    assert.equal(second.duplicate, true)
    assert.equal(calls, 0)
    assert.equal(second.journalId, first.journalId)
    assert.equal(second.versionAfter, 1)
    assert.equal(store.count('episodes'), 1)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* epochs and lifecycle                                                 */
/* ------------------------------------------------------------------ */

test('old epoch gate and old-epoch requests are rejected without running mutate', async () => {
  const store = makeStore()
  const oldGate = new WriteGate(store, { subjectId: 'default', epoch: 1, origin: 'ui' })
  const oldAuthority = store.getLifecycle('default').write_authority

  const recovered = recover(store)
  assert.equal(recovered.epoch, 2)

  let called = 0
  const mutate = () => { called += 1; return store.appendEpisode(episode('stale')) }

  await assert.rejects(oldGate.write({ mutate }), (error) => {
    assert.ok(error instanceof WriteGateError)
    assert.equal(error.code, WRITE_GATE_CODES.OLD_EPOCH)
    assert.equal(error.details.requestedEpoch, 1)
    assert.equal(error.details.currentEpoch, 2)
    return true
  })
  assert.equal(called, 0)
  assert.equal(store.count('episodes'), 0)
  assert.equal(oldGate.stats().rejected, 1)

  // Unpinned gate that explicitly declares the stale epoch is rejected too.
  const unpinned = new WriteGate(store, { subjectId: 'default' })
  await assert.rejects(unpinned.write({ epoch: 1, mutate }), (error) => error.code === WRITE_GATE_CODES.OLD_EPOCH)
  await assert.rejects(unpinned.write({ epoch: 3, mutate }), (error) => error.code === WRITE_GATE_CODES.EPOCH_MISMATCH)

  // Pinned authority: old write token no longer works; the new token does.
  const staleAuthorityGate = new WriteGate(store, { subjectId: 'default', epoch: 2, writeAuthority: oldAuthority })
  await assert.rejects(staleAuthorityGate.write({ mutate }), (error) => error.code === WRITE_GATE_CODES.WRITE_AUTHORITY_INVALID)

  const currentGate = new WriteGate(store, { subjectId: 'default', epoch: 2, writeAuthority: recovered.writeAuthority })
  const ok = await currentGate.write({ turnId: 't-new', operation: 'episode.append', mutate })
  assert.equal(ok.ok, true)
  assert.equal(ok.epoch, 2)
  assert.equal(ok.versionAfter, 1)
  assert.equal(store.count('episodes'), 1)

  // Rejections are journaled for audit.
  const rejected = currentGate.history({ subjectId: 'default', status: 'rejected' })
  assert.ok(rejected.length >= 3)
  assert.ok(rejected.every((row) => row.error_code === 'OLD_EPOCH' || row.error_code === 'EPOCH_MISMATCH' || row.error_code === 'WRITE_AUTHORITY_INVALID'))
})

test('a request queued before an epoch bump is rejected at execution (and rolled back)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-write-gate-epoch-'))
  const path = join(dir, 'life.db')
  let storeA
  let storeB
  try {
    storeA = new LifeStore(path)
    storeA.addSubject('default', 'test')
    storeA.ensureLifecycle('default')
    const gate = new WriteGate(storeA, { subjectId: 'default', origin: 'capture' })

    const slow = gate.write({
      turnId: 'slow-before-bump', operation: 'slow',
      mutate: async () => { await sleep(60); return 'slow' },
    })
    let queuedCalled = 0
    const queued = gate.write({
      turnId: 'queued-before-bump', operation: 'episode.append',
      mutate: () => { queuedCalled += 1; return storeA.appendEpisode(episode('queued')) },
    })

    await sleep(15)
    storeB = new LifeStore(path)
    storeB.db.prepare("UPDATE lifecycle_states SET epoch = epoch + 1, write_authority = ? WHERE subject_id = 'default'")
      .run('authority-epoch-2')

    await assert.rejects(slow, (error) => {
      assert.equal(error.code, WRITE_GATE_CODES.OLD_EPOCH)
      return true
    })
    await assert.rejects(queued, (error) => {
      assert.equal(error.code, WRITE_GATE_CODES.OLD_EPOCH)
      return true
    })
    assert.equal(queuedCalled, 0)
    assert.equal(storeA.count('episodes'), 0)

    // The same gate observes the new epoch and writes afterwards.
    const fresh = await gate.write({
      turnId: 'after-bump', operation: 'episode.append',
      mutate: () => storeA.appendEpisode(episode('fresh')),
    })
    assert.equal(fresh.epoch, 2)
    assert.equal(fresh.duplicate, false)
    assert.equal(storeA.count('episodes'), 1)

    const failed = gate.history({ status: 'failed' })
    assert.equal(failed.length, 1)
    assert.equal(failed[0].error_code, 'OLD_EPOCH')
  } finally {
    try { storeA?.close() } catch {}
    try { storeB?.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a new-epoch write waits behind an in-flight old-epoch write (one writer per subject)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-write-gate-order-'))
  const path = join(dir, 'life.db')
  let storeA
  let storeB
  try {
    storeA = new LifeStore(path)
    storeA.addSubject('default', 'test')
    storeA.ensureLifecycle('default')
    const gate = new WriteGate(storeA, { subjectId: 'default', origin: 'capture' })
    let oldEnded = 0
    let newStarted = 0

    const oldWrite = gate.write({
      turnId: 'old-inflight', operation: 'slow',
      mutate: async () => { await sleep(50); oldEnded = Date.now(); return 'old' },
    })
    await sleep(10)
    storeB = new LifeStore(path)
    storeB.db.prepare("UPDATE lifecycle_states SET epoch = epoch + 1, write_authority = ? WHERE subject_id = 'default'")
      .run('authority-epoch-2')
    await sleep(5)
    const newWrite = gate.write({
      turnId: 'new-epoch', operation: 'episode.append',
      mutate: () => { newStarted = Date.now(); return storeA.appendEpisode(episode('ep-epoch-2')) },
    })

    await assert.rejects(oldWrite, (error) => error.code === WRITE_GATE_CODES.OLD_EPOCH)
    const result = await newWrite
    assert.equal(result.epoch, 2)
    assert.ok(newStarted >= oldEnded, `new-epoch write started at ${newStarted} before old write ended at ${oldEnded}`)
    assert.equal(storeA.count('episodes'), 1)
    assert.equal(storeA.getEpisode('ep-epoch-2').content, 'hello')
  } finally {
    try { storeA?.close() } catch {}
    try { storeB?.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-active lifecycle states are not writable', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default' })
  store.transitionLifecycle('default', 'archived', { by: 'owner', reason: 'test' })
  let called = 0
  await assert.rejects(
    gate.write({ mutate: () => { called += 1 } }),
    (error) => error.code === WRITE_GATE_CODES.LIFECYCLE_NOT_WRITABLE && error.details.state === 'archived',
  )
  assert.equal(called, 0)
  assert.throws(() => gate.assertWritable(), (error) => error.code === WRITE_GATE_CODES.LIFECYCLE_NOT_WRITABLE)
})

test('requireLifecycle=false allows explicit epoch on an adapter without lifecycle rows', async () => {
  const store = new LifeStore(':memory:')
  const gate = new WriteGate(store, { subjectId: 'default', requireLifecycle: false, epoch: 3 })
  const result = await gate.write({ epoch: 3, mutate: () => 'ok' })
  assert.equal(result.ok, true)
  assert.equal(result.epoch, 3)

  const strict = new WriteGate(store, { subjectId: 'default' })
  await assert.rejects(strict.write({ mutate: () => 'no' }), (error) => error.code === WRITE_GATE_CODES.LIFECYCLE_MISSING)
})

/* ------------------------------------------------------------------ */
/* failure rollback/recording + LifeStore compatibility                 */
/* ------------------------------------------------------------------ */

test('failed mutation rolls back partial writes and is recorded; retry with same key is allowed', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default' })
  const beforeTransactions = Object.prototype.hasOwnProperty.call(store, 'transaction')

  await assert.rejects(
    gate.write({
      turnId: 'turn-fail', operation: 'episode.append', targetId: 'ep-fail',
      mutate: () => {
        store.appendEpisode(episode('ep-fail', 'partial'))
        throw new Error('boom-in-mutation')
      },
    }),
    (error) => {
      assert.equal(error.message, 'boom-in-mutation')
      assert.equal(error.writeGate.code, WRITE_GATE_CODES.MUTATION_FAILED)
      assert.equal(error.writeGate.rolledBack, true)
      assert.equal(error.writeGate.recordStatus, 'failed')
      assert.ok(error.writeGate.journalId)
      return true
    },
  )

  assert.equal(store.getEpisode('ep-fail'), undefined, 'episode insert was rolled back')
  assert.equal(store.count('episodes'), 0)
  assert.equal(store.listStateVersions('ep-fail').length, 0, 'state_versions insert was rolled back')
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM episodes_fts WHERE episode_id = 'ep-fail'").get().n, 0)
  assert.equal(Object.prototype.hasOwnProperty.call(store, 'transaction'), beforeTransactions, 'store.transaction was restored')

  const failed = gate.history({ status: 'failed' })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].error_code, 'MUTATION_FAILED')
  assert.match(failed[0].error_message, /boom-in-mutation/)
  assert.equal(failed[0].version, null)
  assert.equal(failed[0].version_before, 0)
  assert.ok(store.exportAudit('default').some((row) => row.event === 'write_gate_failed'))

  // Failed attempts do not consume the idempotency key: retry commits once.
  const retry = await gate.write({
    turnId: 'turn-fail', operation: 'episode.append', targetId: 'ep-fail',
    mutate: () => store.appendEpisode(episode('ep-fail', 'complete')),
  })
  assert.equal(retry.duplicate, false)
  assert.equal(retry.versionAfter, 1)
  assert.equal(store.count('episodes'), 1)

  const replay = await gate.write({
    turnId: 'turn-fail', operation: 'episode.append', targetId: 'ep-fail',
    mutate: () => { throw new Error('must not run after commit') },
  })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.versionAfter, 1)
})

test('async mutation failure is rolled back across await', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default' })
  await assert.rejects(
    gate.write({
      turnId: 'async-fail', operation: 'episode.append',
      mutate: async () => {
        store.appendEpisode(episode('async-ep'))
        await sleep(5)
        store.addCandidate({
          id: 'async-cand', subjectId: 'default', kind: 'fact', content: 'x', sourceRef: 'async-ep', confidence: 0.5, payload: {}, createdAt: Date.now(),
        })
        throw new Error('async-boom')
      },
    }),
    /async-boom/,
  )
  assert.equal(store.getEpisode('async-ep'), undefined)
  assert.equal(store.listCandidates('default').length, 0)
  assert.equal(store.count('episodes'), 0)
})

test('LifeStore methods that open their own transaction work inside the gate savepoint', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default' })
  await gate.write({
    turnId: 'seed', operation: 'episode.append',
    mutate: () => store.appendEpisode(episode('ep-nest', 'original')),
  })

  const result = await gate.write({
    turnId: 'correct', operation: 'episode.correct', targetId: 'ep-nest',
    snapshot: () => ({ content: store.getEpisode('ep-nest')?.content, corrections: store.listEpisodeCorrections('ep-nest').length }),
    mutate: () => {
      store.correctEpisode('ep-nest', 'corrected', { reason: 'gate-test', correctedBy: 'owner' })
      // A second nested transaction in the same gate write.
      return store.appendEpisode(episode('ep-nest-2', 'second'))
    },
  })

  assert.equal(result.duplicate, false)
  assert.equal(store.getEpisode('ep-nest').content, 'corrected')
  assert.equal(store.listEpisodeCorrections('ep-nest').length, 1)
  assert.equal(store.getEpisode('ep-nest-2').content, 'second')
  assert.deepEqual(result.diff.updated.content, { before: 'original', after: 'corrected' })
  assert.deepEqual(result.diff.updated.corrections, { before: 0, after: 1 })

  // The real store.transaction is restored: its own rollback still works.
  assert.equal(Object.prototype.hasOwnProperty.call(store, 'transaction'), false)
  assert.throws(() => store.transaction(() => {
    store.db.prepare('INSERT INTO episodes (id, subject_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('ep-discard', 'default', 'message', 'discard', Date.now())
    throw new Error('inner-rollback')
  }), /inner-rollback/)
  assert.equal(store.getEpisode('ep-discard'), undefined)
})

test('explicit diff / before-after and validation errors', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default' })

  const explicit = await gate.write({
    turnId: 'diff-manual', operation: 'custom', diff: { note: 'manual diff' },
    mutate: () => 'ok',
  })
  assert.deepEqual(explicit.diff, { note: 'manual diff' })

  const computed = await gate.write({
    turnId: 'diff-fn', operation: 'custom',
    before: { count: 1 },
    after: (result) => ({ count: result.count }),
    diff: ({ before, after }) => ({ delta: after.count - before.count }),
    mutate: () => ({ count: 3 }),
  })
  assert.deepEqual(computed.diff, { delta: 2 })

  const fallback = await gate.write({ turnId: 'diff-default', operation: 'custom', changes: { x: 1 }, mutate: () => 'ok' })
  assert.deepEqual(fallback.diff, { operation: 'custom', changes: { x: 1 } })

  await assert.rejects(gate.write({}), (error) => error.code === WRITE_GATE_CODES.INVALID_REQUEST)
  await assert.rejects(gate.write({ mutate: () => 1, subjectId: 'other' }), (error) => error.code === WRITE_GATE_CODES.SUBJECT_MISMATCH)
  await assert.rejects(gate.write({ mutate: () => 1, epoch: 99 }), (error) => error.code === WRITE_GATE_CODES.EPOCH_MISMATCH)
  await assert.rejects(gate.write({ mutate: () => 1, snapshot: 'not-a-function' }), (error) => error.code === WRITE_GATE_CODES.INVALID_REQUEST)
})

test('history, stats and queue counters stay consistent', async () => {
  const store = makeStore()
  const gate = new WriteGate(store, { subjectId: 'default', origin: 'ui' })
  const first = await gate.write({ turnId: 's1', operation: 'op', mutate: () => 'a' })
  await gate.write({ turnId: 's1', operation: 'op', mutate: () => 'a' }) // duplicate
  await assert.rejects(gate.write({ turnId: 's2', operation: 'op', mutate: () => { throw new Error('nope') } }), /nope/)
  await assert.rejects(gate.write({ epoch: 0, mutate: () => 'no' }), (error) => error.code === WRITE_GATE_CODES.OLD_EPOCH)

  const stats = gate.stats()
  assert.equal(stats.attempts, 4)
  assert.equal(stats.committed, 1)
  assert.equal(stats.duplicates, 1)
  assert.equal(stats.failed, 1)
  assert.equal(stats.rejected, 1)
  assert.equal(stats.pending, 0)
  assert.equal(stats.attempts, stats.committed + stats.duplicates + stats.failed + stats.rejected)

  const all = gate.history({ subjectId: 'default', limit: 10 })
  assert.equal(all.length, 3, 'duplicates replay the committed row instead of adding one')
  assert.deepEqual(all.map((row) => row.status), ['rejected', 'failed', 'committed'])

  resetIdleSharedQueues()
  assert.equal(sharedQueueStats().filter((entry) => entry.key === first.queueKey).length, 0)
})