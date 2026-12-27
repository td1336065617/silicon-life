/**
 * v0.8 audit fix-closure — core items (S1, G1, G2, G5, A5, A6) + the test
 * gaps 21 (episode deleted=1 branch) and 23 (hash known vectors).
 *
 * S1  correctEpisode propagates into active derived memory_entries (content,
 *     FTS, version, embedding invalidation) and reverting propagates back.
 * G1  opening a v4 store repairs episodes_fts_tokens / memory_entries_fts drift
 *     left by an older v3 writer (and does nothing when there is no drift).
 * G2  promote dedupe only honours an active row; a superseded row never
 *     swallows a new promotion; a tombstoned duplicate is never revived.
 * G5  importSubject skips tombstone-ledger targets (episode/candidate/entry).
 * A5  busy_timeout is set on open; A6 insertMemoryEntry(null) is a domain error.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { contentHash } from './text-index.mjs'
import { preimageSha256 } from './contracts-v08.mjs'
import { listEntries, promoteCandidateToEntry, supersedeEntry, filterLiveEntries } from './memory-entries.mjs'
import { applyRestoreMerge } from './restore-package.mjs'

const ENV = Object.freeze({ origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' })

function baseStore(path = ':memory:') {
  const store = new LifeStore(path, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  return store
}

function addEntry(store, { id, content, episodeId, candidateId = `cand-${id}`, createdAt = 1000, ...rest }) {
  return store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
    source_envelope_id: 'src-1',
    evidence_refs_json: JSON.stringify([
      { type: 'episode', id: episodeId }, { type: 'candidate', id: candidateId },
    ]),
    created_at: createdAt, updated_at: createdAt, ...rest,
  })
}

function addCandidate(store, { id, content, episodeId, status = 'candidate' }) {
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content, sourceRef: episodeId, status, confidence: 0.8,
    createdAt: 1000,
    payload: { envelope: { ...ENV }, episodeIds: [episodeId], episode_id: episodeId },
  })
}

function auditEvents(store, event) {
  return store.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE event = ?').get(event).n
}

/* -------------------------------------------------------------------------- */
/* S1 — correction propagates to the derived long-term layer                   */
/* -------------------------------------------------------------------------- */

test('S1: correctEpisode rewrites a matching entry, invalidates its embedding, rebuilds FTS; revert propagates back', async () => {
  const store = baseStore()
  try {
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '我每天早上喝美式咖啡', role: 'user', sourceId: 'src-1' })
    addEntry(store, { id: 'm1', content: '我每天早上喝美式咖啡', episodeId: 'e1' })
    // A second active entry citing the same episode but with its own wording:
    // its body must NOT be rewritten, only its version bumped.
    addEntry(store, { id: 'm2', content: '关于咖啡的独立整理', episodeId: 'e1' })
    store.upsertEmbedding({
      owner_type: 'memory_entry', owner_id: 'm1', model: 'test', dim: 2,
      content_hash: contentHash('我每天早上喝美式咖啡'), vector: [1, 0],
    })
    store.upsertEmbedding({
      owner_type: 'memory_entry', owner_id: 'm2', model: 'test', dim: 2,
      content_hash: contentHash('关于咖啡的独立整理'), vector: [0, 1],
    })
    assert.equal(store.getMemoryEntry('m1').version, 1)

    assert.equal(store.correctEpisode('e1', '我每天早上喝拿铁', { reason: 'owner-fix', correctedBy: 'owner' }), true)

    const m1 = store.getMemoryEntry('m1')
    assert.equal(m1.content, '我每天早上喝拿铁')
    assert.equal(m1.content_hash, contentHash('我每天早上喝拿铁'))
    assert.equal(m1.version, 2)
    const m2 = store.getMemoryEntry('m2')
    assert.equal(m2.content, '关于咖啡的独立整理', 'non-matching entry body is never rewritten')
    assert.equal(m2.version, 2, 'non-matching entry still bumps version')

    // FTS: old value gone, new value searchable.
    assert.equal(store.searchEntriesFts('美式咖啡').some((row) => row.id === 'm1'), false)
    assert.ok(store.searchEntriesFts('拿铁').some((row) => row.id === 'm1'))
    // Embeddings for both citing entries are dropped (bound to stale text).
    assert.equal(store.loadEmbeddings({ ownerType: 'memory_entry', ownerId: 'm1' }).length, 0)
    assert.equal(store.loadEmbeddings({ ownerType: 'memory_entry', ownerId: 'm2' }).length, 0)
    assert.ok(auditEvents(store, 'memory_entry_corrected') >= 1)

    // recall must not surface the old value from the long-term layer.
    const core = new LifeCore(store, DeterministicModel)
    const hits = await core.recall('美式咖啡', { sessionId: 's1', turnId: '1', budget: 5 })
    assert.equal(hits.some((hit) => String(hit.content).includes('美式咖啡')), false)

    // Revert to the original value: propagation works in the same way.
    assert.equal(store.correctEpisode('e1', '我每天早上喝美式咖啡', { reason: 'ui-restore-original' }), true)
    assert.equal(store.getMemoryEntry('m1').content, '我每天早上喝美式咖啡')
    assert.equal(store.getMemoryEntry('m1').version, 3)
    assert.deepEqual(store.searchEntriesFts('拿铁'), [])
    assert.ok(store.searchEntriesFts('美式咖啡').some((row) => row.id === 'm1'))
  } finally { store.close() }
})

/* -------------------------------------------------------------------------- */
/* G1 — token index drift repair on open                                       */
/* -------------------------------------------------------------------------- */

test('G1: opening a v4 store repairs tokens left missing/orphaned by an old v3 writer; clean DB is untouched', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-g1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  let store = baseStore(dbPath)
  store.appendEpisode({ id: 'e1', subjectId: 'default', content: '我喜欢苹果', sourceId: 'src-1' })
  store.appendEpisode({ id: 'e2', subjectId: 'default', content: '周末去散步', sourceId: 'src-1' })
  store.close()

  // Simulate an old v3 writer: a new episode in episodes + legacy episodes_fts
  // but NO episodes_fts_tokens row; plus an orphan token for a vanished episode.
  const raw = new DatabaseSync(dbPath)
  raw.prepare(`INSERT INTO episodes (id, subject_id, session_id, turn_id, seq, kind, role, content, source_id, created_at, deleted)
    VALUES ('e-old', 'default', 's', NULL, NULL, 'message', 'user', '旧写者写入的香蕉记忆', NULL, 2000, 0)`).run()
  raw.prepare("INSERT INTO episodes_fts(episode_id, content) VALUES ('e-old', '旧写者写入的香蕉记忆')").run()
  raw.prepare("INSERT INTO episodes_fts_tokens(episode_id, content_tokens) VALUES ('orphan-1', '孤儿 token')").run()
  raw.close()

  store = new LifeStore(dbPath, { backup: false })
  try {
    assert.ok(store.ftsDriftRepair, 'drift must be detected and repaired on open')
    assert.equal(store.ftsDriftRepair.liveEpisodes, 1)
    assert.equal(store.ftsDriftRepair.episodeOrphans, 1)
    // The old writer's episode is now discoverable through the v4 token index.
    assert.ok(store.searchEpisodes('香蕉').some((row) => row.id === 'e-old'))
    // The orphan token row is gone.
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM episodes_fts_tokens WHERE episode_id = 'orphan-1'").get().n, 0)
    // Token coverage matches live episodes exactly.
    const live = store.db.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n
    const tokens = store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n
    assert.equal(tokens, live)
  } finally { store.close() }

  // Re-opening a clean store performs no write (idempotent, fast).
  const clean = new LifeStore(dbPath, { backup: false })
  try { assert.equal(clean.ftsDriftRepair, null) } finally { clean.close() }
})

/* -------------------------------------------------------------------------- */
/* G2 — promote dedupe only honours an active row                              */
/* -------------------------------------------------------------------------- */

test('G2: active→superseded→promote same content creates a NEW active entry; active dedupes; tombstoned never revives', () => {
  const store = baseStore()
  try {
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '我对花生过敏', role: 'user', sourceId: 'src-1' })
    addCandidate(store, { id: 'c1', content: '我对花生过敏', episodeId: 'e1' })
    addCandidate(store, { id: 'c2', content: '我对花生过敏', episodeId: 'e1' })

    const first = promoteCandidateToEntry(store, store.getCandidate('c1'), { now: 2000 })
    assert.equal(first.ok, true)
    assert.equal(first.action, 'inserted')
    // Candidate still active → repeat promote dedupes onto the active row.
    addCandidate(store, { id: 'c1b', content: '我对花生过敏', episodeId: 'e1' })
    const dedupe = promoteCandidateToEntry(store, store.getCandidate('c1b'), { now: 2001 })
    assert.equal(dedupe.ok, true)
    assert.equal(dedupe.action, 'deduped')
    assert.equal(dedupe.entryId, first.entryId)

    // Supersede the active row with a new entry (owner decision), leaving the
    // old row inactive while its content hash still exists.
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '我对花生和坚果都过敏', role: 'user', sourceId: 'src-1' })
    addCandidate(store, { id: 'c3', content: '我对花生和坚果都过敏', episodeId: 'e2' })
    const second = promoteCandidateToEntry(store, store.getCandidate('c3'), { now: 2002 })
    const superseded = supersedeEntry(store, first.entryId, second.entryId, { by: 'owner', now: 2003 })
    assert.equal(superseded.ok, true)
    assert.equal(store.getMemoryEntry(first.entryId).status, 'superseded')

    // Promoting the old content again must NOT dedupe onto the superseded row:
    // a fresh active entry is created and is recallable.
    const third = promoteCandidateToEntry(store, store.getCandidate('c2'), { now: 2004 })
    assert.equal(third.ok, true)
    assert.equal(third.action, 'inserted', 'inactive same-hash row must not swallow the promotion')
    assert.notEqual(third.entryId, first.entryId)
    const row = store.getMemoryEntry(third.entryId)
    assert.equal(row.status, 'active')
    assert.ok(store.listActiveMemoryEntries('default').some((item) => item.id === third.entryId))
    assert.ok(store.searchEntriesFts('花生').some((item) => item.id === third.entryId))

    // Tombstoned duplicate is still never revived.
    store.softDeleteMemoryEntry(third.entryId)
    addCandidate(store, { id: 'c4', content: '我对花生过敏', episodeId: 'e1' })
    const revived = promoteCandidateToEntry(store, store.getCandidate('c4'), { now: 2005 })
    assert.equal(revived.ok, false)
    assert.equal(revived.reason, 'tombstoned_duplicate')
    assert.equal(store.listActiveMemoryEntries('default').filter((item) => item.content === '我对花生过敏').length, 0)
  } finally { store.close() }
})

/* -------------------------------------------------------------------------- */
/* G5 — importSubject honours the live tombstone ledger                        */
/* -------------------------------------------------------------------------- */

test('G5: importing an old export skips tombstoned episodes/candidates/entries and counts them', () => {
  const source = baseStore()
  source.appendEpisode({ id: 'e1', subjectId: 'default', content: '将被删除的记忆', sourceId: 'src-1' })
  source.appendEpisode({ id: 'e2', subjectId: 'default', content: '保留的记忆', sourceId: 'src-1' })
  addCandidate(source, { id: 'c1', content: '将被删除的记忆', episodeId: 'e1' })
  addCandidate(source, { id: 'c2', content: '保留的记忆', episodeId: 'e2' })
  addEntry(source, { id: 'm1', content: '将被删除的记忆', episodeId: 'e1', candidateId: 'c1' })
  addEntry(source, { id: 'm2', content: '保留的记忆', episodeId: 'e2', candidateId: 'c2' })
  const exported = source.exportSubject('default')
  source.close()

  const target = baseStore()
  try {
    // The target ledger says e1 / c1 / m1 were deleted; c2 is tombstoned by its
    // own id, which must also block the entry that cites it (m2 is not).
    const tombstones = [
      { kind: 'tombstone', targets: ['e1', 'c1', 'm1'] },
      { kind: 'tombstone', targets: ['c2'] },
    ]
    const result = target.importSubject(exported, { tombstones })
    assert.equal(result.episodes, 1, 'only e2 is imported')
    assert.equal(result.candidates, 0, 'c1 and c2 are both tombstoned')
    assert.equal(result.memoryEntries, 0, 'm1 cites a tombstoned episode; m2 cites a tombstoned candidate')
    assert.deepEqual(result.skippedTombstoned, { episodes: 1, candidates: 2, memoryEntries: 2 })
    assert.equal(target.getEpisode('e1'), undefined)
    assert.equal(target.getEpisode('e2').content, '保留的记忆')
    assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n, 0)

    // Without tombstones the same export imports everything (control).
    const clean = baseStore()
    const all = clean.importSubject(exported, { tombstones: [] })
    assert.equal(all.episodes, 2)
    assert.equal(all.candidates, 2)
    assert.equal(all.memoryEntries, 2)
    clean.close()
  } finally { target.close() }
})

/* -------------------------------------------------------------------------- */
/* A5 / A6 — pragma and argument validation                                    */
/* -------------------------------------------------------------------------- */

test('A5: busy_timeout is set on open; A6: insertMemoryEntry(null) throws a domain error', () => {
  const store = baseStore()
  try {
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000)
    for (const bad of [null, undefined, 42, 'text', []]) {
      assert.throws(() => store.insertMemoryEntry(bad), (error) => {
        assert.equal(error.code, 'INVALID_MEMORY_ENTRY', `insertMemoryEntry(${String(bad)}) must be a domain error`)
        return true
      }, `insertMemoryEntry(${String(bad)}) must be a domain error`)
    }
    // null / non-objects are rejected before touching any field.
    for (const bad of [null, 42, 'text', []]) {
      assert.throws(() => store.insertMemoryEntry(bad), (error) => {
        assert.match(error.message, /plain object/)
        return true
      })
    }
  } finally { store.close() }
})

/* -------------------------------------------------------------------------- */
/* Test gap 21 / 23                                                            */
/* -------------------------------------------------------------------------- */

test('gap 21: an active entry whose evidence episode is directly deleted=1 is unreadable (list/search/recall)', () => {
  const store = baseStore()
  try {
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '证据片段：蓝色雨伞', role: 'user', sourceId: 'src-1' })
    addEntry(store, { id: 'm1', content: '证据片段：蓝色雨伞', episodeId: 'e1' })
    assert.equal(listEntries(store, 'default').total, 1)
    // Bypass deleteEpisode() on purpose: the entry itself stays active and
    // only the source episode row flips deleted=1 (the branch under test).
    store.db.prepare("UPDATE episodes SET deleted = 1 WHERE id = 'e1'").run()
    assert.equal(store.getMemoryEntry('m1').status, 'active')
    assert.equal(listEntries(store, 'default').total, 0)
    assert.deepEqual(store.searchEntriesFts('蓝色雨伞'), [])
    assert.deepEqual(filterLiveEntries(store, [store.getMemoryEntry('m1')]), [])
    assert.equal(store._entryEvidenceLive(store.getMemoryEntry('m1')), false)
  } finally { store.close() }
})

test('gap 23: contentHash / preimageSha256 known vectors', () => {
  assert.equal(contentHash('我每天早上喝咖啡'), '9059295680d1d3ce7bb5aad8a9303bcd99182bca55edf9b2ccebc1ccaf130e37')
  assert.equal(contentHash(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(preimageSha256('[{"id":"m1"}]'), '8be3aec6a31718a3a4b6f77c632e46810529a13ae2083fbf66299b423a230367')
  assert.equal(preimageSha256([{ id: 'm1' }]), '8be3aec6a31718a3a4b6f77c632e46810529a13ae2083fbf66299b423a230367')
})

/* -------------------------------------------------------------------------- */
/* A2 — restore-merge trims deleted rows out of sleep_preimages                */
/* -------------------------------------------------------------------------- */

test('A2: restore-merge removes filtered rows from sleep_preimages.snapshot_json and recomputes count/sha', () => {
  const store = baseStore()
  try {
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '将被墓碑的来源', sourceId: 'src-1' })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '保留的来源', sourceId: 'src-1' })
    addEntry(store, { id: 'm1', content: '将被过滤的记忆', episodeId: 'e1', candidateId: 'c1' })
    addEntry(store, { id: 'm2', content: '保留的记忆', episodeId: 'e2', candidateId: 'c2' })
    const snapshot = [store.getMemoryEntry('m1'), store.getMemoryEntry('m2')]
    store.insertSleepPreimage({
      id: 'pre:1', subject_id: 'default', run_id: 'sleep:1',
      oldIds: ['m1', 'm2'], versions: { m1: 1, m2: 1 }, snapshot,
    })
    const before = store.db.prepare('SELECT * FROM sleep_preimages WHERE id = ?').get('pre:1')
    assert.equal(before.entry_count, 2)
    assert.equal(before.sha256, preimageSha256(JSON.stringify(snapshot)))
    assert.ok(JSON.parse(before.snapshot_json).some((row) => row.content.includes('将被过滤')))

    const result = applyRestoreMerge(store, {
      isFiltered: (record) => record.id === 'e1' || record.id === 'm1',
      governance: { activeRevocations: [] },
    })
    assert.equal(result.preimagesTrimmed, 1)
    assert.equal(result.preimageRowsRemoved, 1)
    const row = store.db.prepare('SELECT * FROM sleep_preimages WHERE id = ?').get('pre:1')
    const rows = JSON.parse(row.snapshot_json)
    assert.deepEqual(rows.map((entry) => entry.id), ['m2'], 'the deleted row is gone from the mirror')
    assert.equal(JSON.stringify(row.snapshot_json).includes('将被过滤'), false)
    assert.equal(row.entry_count, 1)
    assert.equal(row.sha256, preimageSha256(row.snapshot_json), 'sha256 matches the trimmed snapshot')
    assert.deepEqual(JSON.parse(row.old_ids_json), ['m2'])
    assert.deepEqual(JSON.parse(row.versions_json), { m2: 1 })
    // The kept row is intact and still recallable.
    assert.equal(store.getMemoryEntry('m1'), undefined)
    assert.equal(store.getMemoryEntry('m2').content, '保留的记忆')
  } finally { store.close() }
})
