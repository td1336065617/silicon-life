import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import {
  CANDIDATE_STATUS,
  CONFLICT_STATUS,
  normalizeCandidate,
  candidateSnapshot,
  normalizeContent,
  collectTombstoneTargets,
  candidateTombstoneReasons,
  isBlockingTombstoneReasons,
  filterTombstonedCandidates,
  detectConflictGroups,
  resolveConflictGroup,
  ensureConsolidationSchema,
  conflictIdFor,
  listConflicts,
  getConflict,
  consolidateWithConflicts,
  resolveConflict,
} from './consolidation-conflicts.mjs'

/* ------------------------------ helpers ------------------------------ */

function freshStore() {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  return store
}

function addCandidate(store, id, content, { payload = {}, sourceRef = null, status = 'candidate', kind = 'fact', confidence = 0.8, subjectId = 's1' } = {}) {
  store.addCandidate({ id, subjectId, kind, content, sourceRef, status, confidence, payload, createdAt: Date.now() })
}

function statusOf(store, id) {
  return store.db.prepare('SELECT status FROM encoding_candidates WHERE id = ?').get(id)?.status
}

function contentOf(store, id) {
  return store.db.prepare('SELECT content FROM encoding_candidates WHERE id = ?').get(id)?.content
}

function row(id, content, payload = {}, extra = {}) {
  return normalizeCandidate({
    id,
    subject_id: 's1',
    kind: 'fact',
    content,
    status: 'candidate',
    confidence: 0.5,
    source_ref: extra.sourceRef ?? null,
    payload,
  })
}

function spyModel(response = ({ candidates }) => ({ promote: candidates.map((c) => c.id), reject: [] })) {
  const calls = []
  return {
    calls,
    async consolidate(input) {
      calls.push(input)
      return response(input)
    },
  }
}

function versionReasons(store, candidateId) {
  return store.listStateVersions(candidateId)
    .map((row) => JSON.parse(row.diff_json ?? '{}'))
    .map((diff) => diff.reason)
    .filter(Boolean)
}

/* ---------------------- normalization & tombstones -------------------- */

test('normalizeCandidate reads conflict metadata from payload and tolerates bad JSON', () => {
  const candidate = normalizeCandidate({
    id: 'c1', subject_id: 's1', kind: 'fact', content: 'user lives in Shanghai', status: 'candidate',
    confidence: 0.9, source_ref: 'e1',
    payload: {
      preferred: true, current: false, resolution: 'Current', supersedes: ['c0', 'e0'],
      superseded_by: 'c9', conflict_key: 'user:city', conflict_ref: ['c7'], version: 3,
      source_version: 'ep-1@2', tombstoned: false, source_ref: 'e1',
    },
  })
  assert.equal(candidate.id, 'c1')
  assert.equal(candidate.subjectId, 's1')
  assert.equal(candidate.sourceRef, 'e1')
  assert.equal(candidate.preferred, true)
  assert.equal(candidate.current, false)
  assert.equal(candidate.resolution, 'current')
  assert.deepEqual(candidate.supersedes, ['c0', 'e0'])
  assert.equal(candidate.supersededBy, 'c9')
  assert.equal(candidate.conflictKey, 'user:city')
  assert.deepEqual(candidate.conflictRefs, ['c7'])
  assert.equal(candidate.version, 3)
  assert.equal(candidate.sourceVersion, 'ep-1@2')
  assert.equal(candidate.tombstoned, false)

  const broken = normalizeCandidate({ id: 'c2', subject_id: 's1', content: 'x', payload_json: '{not json' })
  assert.deepEqual(broken.payload, {})
  assert.equal(broken.version, 1)
  assert.equal(normalizeContent('  User   Lives\u3000in   Shanghai '), 'user lives in shanghai')

  const snapshot = candidateSnapshot(candidate)
  assert.equal(snapshot.content, 'user lives in Shanghai')
  assert.equal(snapshot.sourceRef, 'e1')
  assert.equal(snapshot.status, 'candidate')
})

test('collectTombstoneTargets accepts ledger records, arrays and id maps', () => {
  const targets = collectTombstoneTargets([
    'c-raw',
    { kind: 'tombstone', targets: ['c1', 'ep1'], seq: 3 },
    { id: 'c2', target_ref: 'e2', sourceRef: 'e3' },
    { candidateIds: ['c3', 'c4'], episodeIds: ['e4'] },
  ])
  for (const id of ['c-raw', 'c1', 'ep1', 'c2', 'e2', 'e3', 'c3', 'c4', 'e4']) assert.ok(targets.has(id), id)
})

test('filterTombstonedCandidates separates deleted sources, ledger targets and unseen sources', () => {
  const store = freshStore()
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'soon deleted' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'alive' })
  store.deleteEpisode('e1')

  addCandidate(store, 'from-deleted', 'deleted source claim', { sourceRef: 'e1' })
  addCandidate(store, 'from-alive', 'alive source claim', { sourceRef: 'e2' })
  addCandidate(store, 'ledger-target', 'ledger claim', { sourceRef: 'e2' })
  addCandidate(store, 'payload-tomb', 'payload claim', { payload: { tombstoned: true } })
  addCandidate(store, 'legacy', 'legacy claim', { sourceRef: 'mnemon:legacy:1' })
  addCandidate(store, 'unsourced', 'unsourced claim')

  const rows = store.db.prepare('SELECT * FROM encoding_candidates WHERE subject_id = ?').all('s1')
  const tombstoneRecords = [{ kind: 'tombstone', targets: ['ledger-target'] }]
  const lenient = filterTombstonedCandidates(rows, {
    getEpisode: (id) => store.getEpisode(id), tombstones: tombstoneRecords, strictSource: false,
  })
  assert.deepEqual(lenient.tombstoned.map((entry) => entry.candidate.id).sort(), ['from-deleted', 'ledger-target', 'payload-tomb'])
  assert.deepEqual(lenient.active.map((candidate) => candidate.id).sort(), ['from-alive', 'legacy', 'unsourced'])
  assert.deepEqual(lenient.unverified.map((entry) => entry.candidate.id), ['legacy'])
  const deletedReasons = lenient.tombstoned.find((entry) => entry.candidate.id === 'from-deleted').reasons
  assert.deepEqual(deletedReasons, ['source_episode_deleted'])
  assert.deepEqual(lenient.tombstoned.find((entry) => entry.candidate.id === 'payload-tomb').reasons, ['candidate_tombstoned'])

  const strict = filterTombstonedCandidates(rows, {
    getEpisode: (id) => store.getEpisode(id), tombstones: tombstoneRecords, strictSource: true,
  })
  assert.ok(strict.tombstoned.some((entry) => entry.candidate.id === 'legacy' && entry.reasons.includes('source_missing')))
  assert.deepEqual(strict.unverified, [])

  const reasons = candidateTombstoneReasons({ id: 'x', content: 'x', source_ref: 'e1' }, {
    getEpisode: (id) => store.getEpisode(id), tombstoneSet: new Set(['x']), strictSource: false,
  })
  assert.ok(reasons.includes('tombstone_target'))
  assert.ok(reasons.includes('source_episode_deleted'))
  assert.equal(isBlockingTombstoneReasons(reasons), true)
  assert.equal(isBlockingTombstoneReasons(['source_unverified']), false)
  store.close()
})

/* --------------------------- conflict detection ----------------------- */

test('detectConflictGroups links conflict_key, conflict_ref, supersedes and superseded_by', () => {
  const members = [
    row('a', 'lives in Beijing', { conflict_key: 'user:city' }),
    row('b', 'lives in Shanghai', { conflict_key: 'user:city' }),
    row('c', 'likes Node', { supersedes: ['d'] }),
    row('d', 'likes Python'),
    row('e', 'uses vim', { conflict_ref: ['f'] }),
    row('f', 'uses emacs'),
    row('g', 'same text', { conflict_key: 'dup' }),
    row('h', ' same   TEXT ', { conflict_key: 'dup' }),
    row('i', 'depends on missing', { conflict_ref: ['nowhere'] }),
    row('j', 'wins against deleted', { conflict_ref: ['gone'] }),
  ]
  const { conflicts, duplicates } = detectConflictGroups(members, { tombstonedIds: ['gone'] })
  const ids = conflicts.map((group) => group.memberIds.sort())
  assert.deepEqual(ids, [['a', 'b'], ['c', 'd'], ['e', 'f'], ['i'], ['j']])
  assert.deepEqual(duplicates.map((group) => group.members.map((m) => m.id).sort()), [['g', 'h']])

  const external = conflicts.find((group) => group.memberIds.includes('i'))
  assert.deepEqual(external.externalRefs, [{ candidateId: 'i', ref: 'nowhere', kind: 'conflict_ref' }])
  assert.deepEqual(resolveConflictGroup(external), {
    status: CONFLICT_STATUS.UNRESOLVED, reason: 'external_conflict_unresolved',
    winnerId: null, winnerIds: [], loserIds: [],
  })

  const tombstoned = conflicts.find((group) => group.memberIds.includes('j'))
  assert.deepEqual(tombstoned.tombstonedRefs, [{ candidateId: 'j', ref: 'gone', kind: 'conflict_ref' }])
  assert.equal(tombstoned.externalRefs.length, 0)
})

test('resolveConflictGroup applies preferred / current / supersedes and fails closed otherwise', () => {
  const resolve = (members, extra = {}) => resolveConflictGroup({ members, ...extra })
  const ids = (members) => members.map((member) => member.id)

  // preferred
  let result = resolve([row('a', 'A'), row('b', 'B', { preferred: true })])
  assert.equal(result.status, 'resolved')
  assert.equal(result.winnerId, 'b')
  assert.equal(result.reason, 'preferred')
  assert.deepEqual(result.loserIds, ['a'])

  // current
  result = resolve([row('a', 'A', { is_current: true }), row('b', 'B')])
  assert.equal(result.winnerId, 'a')
  assert.equal(result.reason, 'current')

  // explicit resolution field
  result = resolve([row('a', 'A', { resolution: 'current' }), row('b', 'B')])
  assert.equal(result.winnerId, 'a')
  assert.equal(result.reason, 'resolution')

  // supersedes directly
  result = resolve([row('a', 'A', { supersedes: ['b'] }), row('b', 'B')])
  assert.equal(result.winnerId, 'a')
  assert.equal(result.reason, 'supersedes')

  // supersedes transitively: a > b > c
  result = resolve([row('a', 'A', { supersedes: ['b'] }), row('b', 'B', { supersedes: ['c'] }), row('c', 'C')])
  assert.equal(result.status, 'resolved')
  assert.equal(result.winnerId, 'a')
  assert.deepEqual(result.loserIds.sort(), ['b', 'c'])

  // superseded_by reverse pointer
  result = resolve([row('a', 'A', { superseded_by: 'b' }), row('b', 'B')])
  assert.equal(result.winnerId, 'b')
  assert.equal(result.reason, 'supersedes')

  // no signals -> unresolved
  result = resolve([row('a', 'A'), row('b', 'B')])
  assert.equal(result.status, 'unresolved')
  assert.equal(result.reason, 'no_resolution')
  assert.equal(result.winnerId, null)

  // two winners (preferred vs supersedes) -> ambiguous, fail closed
  result = resolve([row('a', 'A', { preferred: true }), row('b', 'B', { supersedes: ['a'] })])
  assert.equal(result.status, 'unresolved')
  assert.equal(result.reason, 'ambiguous_winners')
  assert.deepEqual(result.winnerIds.sort(), ['a', 'b'])

  // supersedes only one of three -> not a total winner
  result = resolve([row('a', 'A', { supersedes: ['b'] }), row('b', 'B'), row('c', 'C')])
  assert.equal(result.status, 'unresolved')
  assert.equal(result.reason, 'no_resolution')

  // cycle a > b > c > a
  result = resolve([
    row('a', 'A', { supersedes: ['b'] }),
    row('b', 'B', { supersedes: ['c'] }),
    row('c', 'C', { supersedes: ['a'] }),
  ])
  assert.equal(result.status, 'unresolved')
  assert.equal(result.reason, 'supersedes_cycle')

  // external refs always block, even with a preferred candidate
  result = resolve([row('a', 'A', { preferred: true })], { externalRefs: [{ candidateId: 'a', ref: 'x', kind: 'conflict_ref' }] })
  assert.equal(result.status, 'unresolved')
  assert.equal(result.reason, 'external_conflict_unresolved')

  // single member with only a tombstoned ref is free to proceed
  result = resolve([row('a', 'A')], { tombstonedRefs: [{ candidateId: 'a', ref: 'gone', kind: 'conflict_ref' }] })
  assert.equal(result.status, 'resolved')
  assert.equal(result.reason, 'tombstoned_conflict')
  assert.equal(result.winnerId, 'a')

  // single member claiming supersedes with no live target is free to proceed
  result = resolve([row('a', 'A', { supersedes: ['older'] })])
  assert.equal(result.status, 'resolved')
  assert.equal(result.reason, 'supersedes')
  assert.deepEqual(ids([row('a', 'A')]), ['a'])
})

/* ---------------------------- orchestration --------------------------- */

test('preferred candidate wins: loser superseded, source/version trail kept, model skipped', async () => {
  const store = freshStore()
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'I live in Beijing' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'Actually, I moved to Shanghai' })
  addCandidate(store, 'c-beijing', 'user lives in Beijing', { sourceRef: 'e1', payload: { conflict_key: 'user:city' } })
  addCandidate(store, 'c-shanghai', 'user lives in Shanghai', { sourceRef: 'e2', payload: { conflict_key: 'user:city', preferred: true, version: 2 } })
  const model = spyModel()

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model })

  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].status, 'resolved')
  assert.equal(result.conflicts[0].winnerId, 'c-shanghai')
  assert.equal(result.conflicts[0].reason, 'preferred')
  assert.equal(statusOf(store, 'c-shanghai'), 'promoted')
  assert.equal(statusOf(store, 'c-beijing'), 'superseded')
  assert.equal(contentOf(store, 'c-beijing'), 'user lives in Beijing') // old assertion retained
  assert.equal(model.calls.length, 1)
  assert.deepEqual(model.calls[0].candidates, []) // conflict members never reach the model

  const conflict = getConflict(store, result.conflicts[0].id)
  assert.equal(conflict.status, 'resolved')
  assert.equal(conflict.reason, 'preferred')
  assert.equal(conflict.resolvedBy, 'rule')
  assert.deepEqual(conflict.memberIds, ['c-beijing', 'c-shanghai'])
  assert.deepEqual(conflict.loserIds, ['c-beijing'])
  assert.deepEqual(conflict.sourceRefs.sort(), ['e1', 'e2'])
  assert.equal(conflict.evidence.members.find((m) => m.id === 'c-shanghai').version, 2)
  assert.equal(conflict.evidence.members.find((m) => m.id === 'c-shanghai').sourceRef, 'e2')

  const versions = store.listStateVersions('c-beijing')
  const transition = versions.map((r) => ({ ...r, diff: JSON.parse(r.diff_json) })).find((r) => r.diff.reason === 'conflict:preferred')
  assert.ok(transition, 'state version records the conflict decision')
  assert.equal(transition.diff.before.status, 'candidate')
  assert.equal(transition.diff.after.status, 'superseded')
  assert.equal(transition.diff.before.content, 'user lives in Beijing')
  assert.equal(transition.diff.after.content, 'user lives in Beijing')
  assert.equal(transition.diff.conflictId, result.conflicts[0].id)
  assert.equal(transition.source_ref, 'e1')

  const shanghaiVersions = versionReasons(store, 'c-shanghai')
  assert.ok(shanghaiVersions.includes('conflict:preferred'))
  const auditEvents = store.listAudit('s1').map((entry) => entry.event)
  assert.ok(auditEvents.includes('consolidation_conflict_resolved'))
  store.close()
})

test('supersedes replaces a promoted archive candidate; non-conflicting candidates go to the model', async () => {
  const store = freshStore()
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'uses Node 18' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'upgraded to Node 22' })
  store.appendEpisode({ id: 'e3', subjectId: 's1', content: 'likes tofu' })
  addCandidate(store, 'old-node', 'runtime uses Node 18', { sourceRef: 'e1', status: 'promoted', payload: { conflict_key: 'runtime:node' } })
  addCandidate(store, 'new-node', 'runtime uses Node 22', { sourceRef: 'e2', payload: { conflict_key: 'runtime:node', supersedes: ['old-node'] } })
  addCandidate(store, 'tofu', 'user likes tofu', { sourceRef: 'e3' })
  const model = spyModel()

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model })

  assert.equal(statusOf(store, 'new-node'), 'promoted')
  assert.equal(statusOf(store, 'old-node'), 'superseded')
  assert.equal(result.conflicts[0].reason, 'supersedes')
  assert.deepEqual(result.promoted.sort(), ['new-node', 'tofu'])
  assert.deepEqual(model.calls.map((call) => call.candidates.map((c) => c.id)), [['tofu']])
  assert.equal(statusOf(store, 'tofu'), 'promoted')
  // old promoted content is still reachable in version history
  const oldTransition = store.listStateVersions('old-node')
    .map((r) => JSON.parse(r.diff_json))
    .find((diff) => diff.reason === 'conflict:supersedes')
  assert.equal(oldTransition.before.content, 'runtime uses Node 18')
  assert.equal(oldTransition.before.status, 'promoted')
  store.close()
})

test('unresolved conflict never overwrites: both stay intact, model skipped, manual resolve finishes it', async () => {
  const store = freshStore()
  addCandidate(store, 'c1', 'user lives in Beijing', { sourceRef: null, payload: { conflict_key: 'user:city' } })
  addCandidate(store, 'c2', 'user lives in Shanghai', { sourceRef: null, payload: { conflict_key: 'user:city' } })
  const model = spyModel()

  const first = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.equal(first.unresolved.length, 1)
  assert.equal(first.unresolved[0].reason, 'no_resolution')
  assert.deepEqual(first.promoted, [])
  assert.equal(statusOf(store, 'c1'), 'conflict')
  assert.equal(statusOf(store, 'c2'), 'conflict')
  assert.equal(contentOf(store, 'c1'), 'user lives in Beijing')
  assert.equal(contentOf(store, 'c2'), 'user lives in Shanghai')
  assert.deepEqual(model.calls[0].candidates, [])

  const conflictId = first.unresolved[0].id
  const open = listConflicts(store, 's1', { status: 'unresolved' })
  assert.equal(open.length, 1)
  assert.equal(open[0].id, conflictId)

  // Re-running must be idempotent and stay unresolved (no auto-pick).
  const second = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.equal(second.conflicts.length, 0)
  assert.equal(listConflicts(store, 's1').length, 1)
  assert.deepEqual(model.calls[1].candidates, [])
  assert.equal(statusOf(store, 'c1'), 'conflict')

  const resolved = resolveConflict({ store, conflictId, winnerId: 'c2', by: 'owner', note: 'user corrected me' })
  assert.equal(resolved.status, 'resolved')
  assert.equal(resolved.winnerId, 'c2')
  assert.deepEqual(resolved.loserIds, ['c1'])
  assert.equal(statusOf(store, 'c2'), 'promoted')
  assert.equal(statusOf(store, 'c1'), 'superseded')
  const stored = getConflict(store, conflictId)
  assert.equal(stored.status, 'resolved')
  assert.equal(stored.reason, 'manual')
  assert.equal(stored.resolvedBy, 'owner')
  assert.equal(stored.resolutionNote, 'user corrected me')

  const c1Transition = store.listStateVersions('c1')
    .map((r) => ({ ...r, diff: JSON.parse(r.diff_json) }))
    .find((r) => r.diff.reason === 'manual_conflict_resolution')
  assert.equal(c1Transition.diff.after.status, 'superseded')
  assert.equal(c1Transition.diff.before.content, 'user lives in Beijing')
  assert.equal(c1Transition.diff.conflictId, conflictId)

  const again = resolveConflict({ store, conflictId, winnerId: 'c2', by: 'owner' })
  assert.equal(again.alreadyResolved, true)
  assert.equal(statusOf(store, 'c2'), 'promoted')
  store.close()
})

test('new candidate conflicting with established memory leaves the archive untouched until adjudicated', async () => {
  const store = freshStore()
  addCandidate(store, 'archive', 'user likes coffee', { status: 'promoted', payload: { conflict_key: 'pref:drink' } })
  addCandidate(store, 'fresh', 'user likes tea', { payload: { conflict_key: 'pref:drink' } })
  const model = spyModel()

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.equal(result.unresolved.length, 1)
  assert.equal(statusOf(store, 'archive'), 'promoted')
  assert.equal(statusOf(store, 'fresh'), 'conflict')
  assert.equal(contentOf(store, 'archive'), 'user likes coffee')

  const resolved = resolveConflict({ store, conflictId: result.unresolved[0].id, winnerId: 'archive', by: 'owner' })
  assert.equal(statusOf(store, 'archive'), 'promoted')
  assert.equal(statusOf(store, 'fresh'), 'superseded')
  assert.deepEqual(resolved.loserIds, ['fresh'])
  assert.ok(resolved.changes.some((change) => change.id === 'fresh' && change.from === 'conflict' && change.to === 'superseded'))
  store.close()
})

test('manual resolution refuses a tombstoned winner', async () => {
  const store = freshStore()
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'deleted evidence' })
  addCandidate(store, 'c1', 'claim one', { sourceRef: 'e1', payload: { conflict_key: 'k' } })
  addCandidate(store, 'c2', 'claim two', { payload: { conflict_key: 'k' } })
  const result = await consolidateWithConflicts({ store, subjectId: 's1' })
  const conflictId = result.unresolved[0].id
  store.deleteEpisode('e1')
  assert.throws(() => resolveConflict({ store, conflictId, winnerId: 'c1' }), /tombstoned|source_episode_deleted/)
  assert.equal(statusOf(store, 'c1'), 'conflict')
  assert.equal(getConflict(store, conflictId).status, 'unresolved')
  store.close()
})

test('tombstoned sources/candidates are filtered before the model and never revived', async () => {
  const store = freshStore()
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'secret that was deleted' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'keep this' })
  store.appendEpisode({ id: 'e3', subjectId: 's1', content: 'archive source deleted later' })
  store.deleteEpisode('e1')
  store.deleteEpisode('e3')
  addCandidate(store, 'deleted-source', 'secret claim', { sourceRef: 'e1' })
  addCandidate(store, 'ledger-target', 'ledger claim')
  addCandidate(store, 'flag-tomb', 'payload claim', { payload: { tombstoned: true } })
  addCandidate(store, 'old-archive', 'archived claim', { sourceRef: 'e3', status: 'promoted' })
  addCandidate(store, 'good', 'good claim', { sourceRef: 'e2' })
  const model = spyModel(({ candidates }) => ({ promote: [...candidates.map((c) => c.id), 'deleted-source', 'old-archive'], reject: [] }))

  const result = await consolidateWithConflicts({
    store, subjectId: 's1', model,
    tombstones: [{ kind: 'tombstone', targets: ['ledger-target'], seq: 7 }],
  })

  const tombstoned = Object.fromEntries(result.tombstoned.map((entry) => [entry.id, entry.reasons]))
  assert.deepEqual(Object.keys(tombstoned).sort(), ['deleted-source', 'flag-tomb', 'ledger-target', 'old-archive'])
  assert.deepEqual(tombstoned['deleted-source'], ['source_episode_deleted'])
  assert.deepEqual(tombstoned['old-archive'], ['source_episode_deleted'])
  assert.deepEqual(tombstoned['flag-tomb'], ['candidate_tombstoned'])
  assert.ok(tombstoned['ledger-target'].includes('tombstone_target'))

  assert.equal(statusOf(store, 'deleted-source'), 'tombstoned')
  assert.equal(statusOf(store, 'old-archive'), 'tombstoned')
  assert.equal(statusOf(store, 'ledger-target'), 'tombstoned')
  assert.equal(statusOf(store, 'flag-tomb'), 'tombstoned')

  assert.deepEqual(model.calls.map((call) => call.candidates.map((c) => c.id)), [['good']])
  assert.equal(statusOf(store, 'good'), 'promoted')
  assert.deepEqual(result.model.ignored.map((entry) => entry.id), ['deleted-source', 'old-archive'])
  const tombstoneVersions = store.listStateVersions('deleted-source')
    .map((r) => JSON.parse(r.diff_json))
    .filter((diff) => diff.reason?.startsWith('tombstone:'))
  assert.equal(tombstoneVersions.length, 1)
  assert.equal(tombstoneVersions[0].after.status, 'tombstoned')
  assert.deepEqual(tombstoneVersions[0].reasons, ['source_episode_deleted'])
  const audit = store.listAudit('s1').map((entry) => entry.event)
  assert.ok(audit.includes('consolidation_tombstoned'))
  store.close()
})

test('conflict_ref pointing at a tombstoned candidate resolves by deletion and lets the survivor promote', async () => {
  const store = freshStore()
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'old policy' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'new policy' })
  store.deleteEpisode('e1')
  addCandidate(store, 'old-policy', 'uses 6-digit PIN', { sourceRef: 'e1' })
  addCandidate(store, 'new-policy', 'uses passphrase', { sourceRef: 'e2', payload: { conflict_ref: ['old-policy'] } })

  const result = await consolidateWithConflicts({ store, subjectId: 's1' })
  assert.equal(statusOf(store, 'old-policy'), 'tombstoned')
  assert.equal(statusOf(store, 'new-policy'), 'promoted')
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].status, 'resolved')
  assert.equal(result.conflicts[0].reason, 'tombstoned_conflict')
  const stored = getConflict(store, result.conflicts[0].id)
  assert.equal(stored.status, 'resolved')
  assert.equal(stored.winnerId, 'new-policy')
  assert.deepEqual(stored.evidence.tombstonedRefs, [{ candidateId: 'new-policy', ref: 'old-policy', kind: 'conflict_ref' }])
  store.close()
})

test('external conflict_ref without a live or tombstoned target stays unresolved', async () => {
  const store = freshStore()
  addCandidate(store, 'c1', 'claim with dangling conflict', { payload: { conflict_ref: ['never-seen'], preferred: true } })
  const model = spyModel()

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.equal(result.unresolved.length, 1)
  assert.equal(result.unresolved[0].reason, 'external_conflict_unresolved')
  assert.equal(statusOf(store, 'c1'), 'conflict')
  assert.deepEqual(model.calls[0].candidates, [])
  const stored = getConflict(store, result.unresolved[0].id)
  assert.deepEqual(stored.evidence.externalRefs, [{ candidateId: 'c1', ref: 'never-seen', kind: 'conflict_ref' }])
  store.close()
})

test('model promote/reject only applies to eligible ids; stray ids are reported and ignored', async () => {
  const store = freshStore()
  addCandidate(store, 'c1', 'plain fact one')
  addCandidate(store, 'c2', 'plain fact two')
  addCandidate(store, 'c3', 'plain fact three')
  addCandidate(store, 'u1', 'unresolved a', { payload: { conflict_key: 'u' } })
  addCandidate(store, 'u2', 'unresolved b', { payload: { conflict_key: 'u' } })
  const model = spyModel(() => ({ promote: ['c1', 'bogus', 'u1'], reject: ['c2', 'c1', 'bogus2'] }))

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.deepEqual(model.calls[0].candidates.map((c) => c.id).sort(), ['c1', 'c2', 'c3'])
  assert.equal(statusOf(store, 'c1'), 'promoted')
  assert.equal(statusOf(store, 'c2'), 'rejected')
  assert.equal(statusOf(store, 'c3'), 'candidate')
  assert.equal(statusOf(store, 'u1'), 'conflict')
  assert.equal(statusOf(store, 'u2'), 'conflict')
  assert.deepEqual(result.model.promoted, ['c1'])
  assert.deepEqual(result.model.rejected, ['c2'])
  assert.deepEqual(result.model.ignored.map((entry) => entry.id).sort(), ['bogus', 'bogus2', 'c1', 'u1'])
  assert.ok(versionReasons(store, 'c1').includes('model_promote'))
  assert.ok(versionReasons(store, 'c2').includes('model_reject'))
  store.close()
})

test('without a model only tombstone and conflict bookkeeping run', async () => {
  const store = freshStore()
  addCandidate(store, 'c1', 'plain fact')
  addCandidate(store, 'a', 'x', { payload: { conflict_key: 'k' } })
  addCandidate(store, 'b', 'y', { payload: { conflict_key: 'k' } })
  const result = await consolidateWithConflicts({ store, subjectId: 's1' })
  assert.equal(result.model.called, false)
  assert.equal(statusOf(store, 'c1'), 'candidate')
  assert.equal(statusOf(store, 'a'), 'conflict')
  assert.equal(statusOf(store, 'b'), 'conflict')
  assert.deepEqual(result.promoted, [])
  store.close()
})

/* --------------------------- compatibility ---------------------------- */

test('adapts to candidates produced by LifeCore.encodeEpisode and DeterministicModel', async () => {
  const store = freshStore()
  const core = new LifeCore(store, DeterministicModel)
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid promise' })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: 'orchid promise kept' })
  await core.encodeEpisode('e1')
  await core.encodeEpisode('e2')
  store.deleteEpisode('e1')

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model: DeterministicModel })
  assert.equal(statusOf(store, 'e1:candidate:0'), 'tombstoned')
  assert.equal(statusOf(store, 'e2:candidate:0'), 'promoted')
  assert.equal(result.tombstoned.length, 1)
  assert.equal(result.conflicts.length, 0)

  // ensureConsolidationSchema is idempotent and conflict ids are stable
  ensureConsolidationSchema(store)
  ensureConsolidationSchema(store)
  assert.equal(conflictIdFor('s1', ['b', 'a']), conflictIdFor('s1', ['a', 'b']))
  assert.notEqual(conflictIdFor('s1', ['a', 'b']), conflictIdFor('s1', ['a', 'c']))
  store.close()
})

test('a duplicate candidate with identical content is reported, not treated as a conflict', async () => {
  const store = freshStore()
  addCandidate(store, 'd1', 'user likes tofu', { payload: { conflict_key: 'pref:tofu' } })
  addCandidate(store, 'd2', ' User   likes tofu ', { payload: { conflict_key: 'pref:tofu' } })
  const model = spyModel()

  const result = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.equal(result.conflicts.length, 0)
  assert.equal(result.duplicates.length, 1)
  assert.deepEqual(result.duplicates[0].memberIds, ['d1', 'd2'])
  assert.equal(result.duplicates[0].contentHash.length, 16)
  assert.equal(statusOf(store, 'd1'), 'promoted')
  assert.equal(statusOf(store, 'd2'), 'promoted') // model decides; module does not silently drop duplicates
  store.close()
})

test('unverified legacy sources are reported but not tombstoned by default', async () => {
  const store = freshStore()
  addCandidate(store, 'legacy', 'imported claim', { sourceRef: 'mnemon:legacy:9' })
  const model = spyModel()

  const lenient = await consolidateWithConflicts({ store, subjectId: 's1', model })
  assert.deepEqual(lenient.unverifiedSources, [{ id: 'legacy', reasons: ['source_unverified'] }])
  assert.equal(statusOf(store, 'legacy'), 'promoted')

  const store2 = freshStore()
  addCandidate(store2, 'legacy', 'imported claim', { sourceRef: 'mnemon:legacy:9' })
  await consolidateWithConflicts({ store: store2, subjectId: 's1', strictSource: true })
  assert.equal(statusOf(store2, 'legacy'), 'tombstoned')
  store.close()
  store2.close()
})
