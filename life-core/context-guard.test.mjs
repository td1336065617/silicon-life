/**
 * v1.0 batch 2 — context-guard (FR-45; C-22): "别提/隐私" is the ONLY hard
 * boundary. Set/revoke audit, active-row lookup, fresh re-read (fail closed),
 * coverage of derived lineage, no override by tags/score, restore merge, and
 * document guards not touching recall. Temp databases only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  GUARD_POLICIES, activeGuards, guardKey, normalizeGuard, readGuardsFresh, filterGuarded,
  isGuarded, itemTargetIds, candidateBlockedByGuard, mergeGuards, GUARD_EVENTS,
} from './recall-guard.mjs'
import { applyContextRanking, buildContextQuery, buildContextVocab } from './context.mjs'
import { promoteCandidateToEntry } from './memory-entries.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-context-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', role: 'user', content: '一段旧经历', createdAt: 1000 })
  store.insertMemoryEntry({
    id: 'entry-1', subject_id: 'default', kind: 'fact', content: '这条记忆有证据', status: 'active',
    derivation: 'direct', injectable: 1, confidence: 0.9, importance: 0.8, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'cand-1' }]),
    source_envelope_id: null, created_at: 1000, updated_at: 1000,
  })
  return { dir, store }
}

function audits(store, event) {
  return store.db.prepare('SELECT * FROM audit_log WHERE subject_id = ? AND event = ? ORDER BY created_at, id').all('default', event)
}

test('setGuard: policy whitelist, explicit confirmation required, one active row per target, audit', (t) => {
  const { store } = setup(t)
  assert.deepEqual([...GUARD_POLICIES], ['never_mention', 'private'])
  assert.throws(() => store.setGuard({ targetId: 'entry-1', policy: 'always_forget', confirmed: true }), (e) => e.code === 'GUARD_INVALID')
  assert.throws(() => store.setGuard({ targetId: 'entry-1', policy: 'never_mention', confirmed: false }), (e) => e.code === 'GUARD_CONFIRM_REQUIRED')
  assert.throws(() => store.setGuard({ targetId: '', confirmed: true }), (e) => e.code === 'GUARD_INVALID')
  const first = store.setGuard({ targetId: 'entry-1', policy: 'never_mention', reason: 'owner-asked', confirmed: true, now: 10 })
  assert.equal(first.ok, true)
  assert.equal(first.created, true)
  const again = store.setGuard({ targetId: 'entry-1', policy: 'private', confirmed: true, now: 20 })
  assert.equal(again.id, first.id, 'the active row per target is reused')
  assert.equal(again.created, false)
  assert.equal(again.row.policy, 'private')
  assert.equal(store.listActiveGuards('default').length, 1)
  const addedAudit = audits(store, 'context_guard_set')
  assert.equal(addedAudit.length, 2)
  const payload = JSON.parse(addedAudit[0].payload_json)
  assert.equal(payload.policy, 'never_mention')
  assert.equal(payload.target_kind, 'memory_entry')
  assert.equal(String(addedAudit[0].payload_json).includes('这条记忆有证据'), false, 'no memory text in the audit row')
})

test('filterGuarded: removed items report only {id, reason:"guard"}; nothing else leaks', (t) => {
  const { store } = setup(t)
  store.setGuard({ targetId: 'entry-1', policy: 'never_mention', confirmed: true })
  const guards = store.listActiveGuards('default')
  const items = [
    { id: 'entry-1', content: '这条记忆有证据', source_kind: 'memory_entry', score: 0.99 },
    { id: 'other', content: '另一条', source_kind: 'memory_entry' },
  ]
  const result = filterGuarded(items, guards)
  assert.deepEqual(result.kept.map((item) => item.id), ['other'])
  assert.deepEqual(result.suppressed, [{ id: 'entry-1', reason: 'guard' }])
  for (const item of result.suppressed) assert.deepEqual(Object.keys(item).sort(), ['id', 'reason'])
  assert.equal(JSON.stringify(result.suppressed).includes('证据'), false)
  // Empty guard list → nothing removed.
  assert.equal(filterGuarded(items, []).kept.length, 2)
})

test('guard coverage: derived lineage (evidence_refs / derived_from) and active guard rows only', (t) => {
  const { store } = setup(t)
  store.setGuard({ targetKind: 'episode', targetId: 'ep-1', policy: 'never_mention', confirmed: true })
  const guards = store.listActiveGuards('default')
  const derived = {
    id: 'entry-1', content: '这条记忆有证据', source_kind: 'memory_entry',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'cand-1' }]),
  }
  assert.equal(isGuarded(derived, guards), true, 'guard on the source episode covers the derived entry at read time')
  assert.equal(isGuarded({ id: 'clean', content: '无关', source_kind: 'memory_entry' }, guards), false)
  assert.equal(isGuarded({ id: 'd2', derived_from: ['ep-1'] }, guards), true)
  assert.equal(isGuarded({ id: 'd3', source_refs: ['episode:ep-1'] }, guards), true)
  assert.ok(itemTargetIds({ id: 'x', evidence_refs: ['episode:ep-1'] }).has('ep-1'))
  // Revoked rows are not active guards.
  const revoked = { ...guards[0], revoked_at: 99 }
  assert.equal(activeGuards([revoked]).length, 0)
  assert.equal(activeGuards([{ ...guards[0], revoked_at: 99 }]).length, 0)
  assert.equal(isGuarded(derived, [revoked]), false)
})

test('tags/scores can never override a guard: ranking keeps it, the guard removes it', (t) => {
  const { store } = setup(t)
  store.upsertContextTag({ ownerId: 'entry-1', dim: 'topic', value: '部署' })
  store.setGuard({ targetId: 'entry-1', policy: 'never_mention', confirmed: true })
  const guards = store.listActiveGuards('default')
  const query = buildContextQuery({
    cue: '部署', now: Date.UTC(2026, 11, 26, 11, 0, 0), tz: 'Asia/Shanghai',
    vocab: buildContextVocab([{ dim: 'topic', value: '部署' }]),
  })
  const candidates = [
    { id: 'entry-1', content: '这条记忆有证据', hybridScore: 0.1, source_kind: 'memory_entry' },
    { id: 'entry-2', content: '另一条', hybridScore: 0.05, source_kind: 'memory_entry' },
  ]
  const ranked = applyContextRanking({
    candidates, query, tagsByOwner: new Map([['entry-1', store.listTagsForOwners('default', [['memory_entry', 'entry-1']]) ]]),
  })
  assert.equal(ranked.candidates[0].id, 'entry-1', 'context ranks it first...')
  const filtered = filterGuarded(ranked.candidates, guards)
  assert.deepEqual(filtered.kept.map((item) => item.id), ['entry-2'], '...but the guard still removes it (score cannot override)')
})

test('readGuardsFresh: returns fresh rows after a revoke; throws when the store cannot answer (fail closed)', (t) => {
  const { store } = setup(t)
  const guard = store.setGuard({ targetId: 'entry-1', policy: 'private', confirmed: true })
  assert.equal(readGuardsFresh(store, 'default').length, 1)
  assert.equal(readGuardsFresh(store, 'default')[0].policy, 'private')
  store.revokeGuard(guard.id, { now: 30, authorizationRef: 'auth-1' })
  assert.equal(readGuardsFresh(store, 'default').length, 0, 're-read sees the revocation (no cache)')
  // A brand-new guard is visible on the next fresh read.
  store.setGuard({ targetId: 'entry-2', policy: 'never_mention', confirmed: true })
  assert.deepEqual(readGuardsFresh(store, 'default').map((row) => row.target_id), ['entry-2'])
  // Missing method → throws (caller refuses this turn's injection).
  assert.throws(() => readGuardsFresh({}, 'default'), (e) => e.code === 'GUARD_READ_FAILED')
  // A store whose read throws propagates the error (never swallowed).
  const broken = { readGuardsFresh() { throw new Error('SQLITE_BUSY') } }
  assert.throws(() => readGuardsFresh(broken, 'default'), /SQLITE_BUSY/)
  // A non-list answer also fails closed.
  assert.throws(() => readGuardsFresh({ readGuardsFresh() { return null } }, 'default'), (e) => e.code === 'GUARD_READ_FAILED')
})

test('revokeGuard: row is kept with revoked_at (not deleted) + context_guard_revoked audit; idempotent', (t) => {
  const { store } = setup(t)
  const guard = store.setGuard({ targetId: 'entry-1', policy: 'never_mention', confirmed: true, now: 10 })
  const revoked = store.revokeGuard(guard.id, { now: 40, authorizationRef: 'auth-xyz', reason: 'owner-lifted' })
  assert.equal(revoked.ok, true)
  assert.equal(revoked.changed, true)
  const row = store.db.prepare('SELECT * FROM recall_guards WHERE id = ?').get(guard.id)
  assert.ok(row, 'guard row still exists (no physical delete)')
  assert.equal(row.revoked_at, 40)
  assert.equal(row.authorization_ref, 'auth-xyz')
  assert.equal(store.listActiveGuards('default').length, 0)
  const revokeAudit = audits(store, 'context_guard_revoked')
  assert.equal(revokeAudit.length, 1)
  assert.equal(JSON.parse(revokeAudit[0].payload_json).guard_id, guard.id)
  const second = store.revokeGuard(guard.id, { now: 50 })
  assert.equal(second.changed, false)
  assert.equal(second.reason, 'already_revoked')
  assert.equal(store.revokeGuard('guard:missing').ok, false)
  // Re-setting after revoke creates a NEW active row (the partial unique index allows it).
  const reset = store.setGuard({ targetId: 'entry-1', policy: 'private', confirmed: true, now: 60 })
  assert.equal(reset.created, true)
  assert.equal(store.listActiveGuards('default').length, 1)
  assert.equal(store.listActiveGuards('default')[0].policy, 'private')
})

test('restore merge: key = (target_kind,target_id); newer updated_at wins, a later revocation is kept', () => {
  const older = normalizeGuard({ target_kind: 'memory_entry', target_id: 'e1', policy: 'never_mention', updated_at: 100 })
  const newer = normalizeGuard({ target_kind: 'memory_entry', target_id: 'e1', policy: 'private', updated_at: 200 })
  assert.equal(guardKey(older), guardKey(newer))
  const merged = mergeGuards([older], [newer])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].policy, 'private')
  // Old backup cannot overwrite a later guard.
  assert.equal(mergeGuards([newer], [older])[0].policy, 'private')
  // A newer revocation (revoked_at) is kept over an older active row.
  const revokedLater = normalizeGuard({ target_kind: 'memory_entry', target_id: 'e1', policy: 'never_mention', revoked_at: 300, updated_at: 300 })
  const mergedRevoked = mergeGuards([newer], [revokedLater])
  assert.equal(mergedRevoked[0].revoked_at, 300)
  assert.equal(activeGuards(mergedRevoked).length, 0)
  // Different targets stay separate; invalid guards are dropped.
  const both = mergeGuards([older], [normalizeGuard({ target_kind: 'memory_entry', target_id: 'e2', policy: 'never_mention', updated_at: 100 })])
  assert.equal(both.length, 2)
  assert.equal(mergeGuards([older], [{ policy: 'bogus' }]).length, 1)
})

test('FR-16 promotion: a guarded candidate never produces a new entry (candidateBlockedByGuard)', (t) => {
  const { store } = setup(t)
  // Guard the source episode and the entry.
  store.setGuard({ targetKind: 'episode', targetId: 'ep-1', policy: 'never_mention', confirmed: true })
  store.setGuard({ targetId: 'entry-1', policy: 'never_mention', confirmed: true })
  const guards = store.listActiveGuards('default')
  assert.equal(candidateBlockedByGuard({ id: 'cand-1', evidence_refs: [{ type: 'episode', id: 'ep-1' }] }, guards), true)
  assert.equal(candidateBlockedByGuard({ id: 'cand-2', source_ref: 'ep-1' }, guards), true)
  assert.equal(candidateBlockedByGuard({ id: 'entry-1' }, guards), true)
  assert.equal(candidateBlockedByGuard({ id: 'cand-3', evidence_refs: [{ type: 'episode', id: 'ep-other' }] }, guards), false)
  assert.equal(candidateBlockedByGuard(null, guards), false)
})

test('document guards do not affect recall (kind-aware); C-09 wake items and entity guards are covered by id', (t) => {
  const { store } = setup(t)
  store.setGuard({ targetKind: 'document', targetId: 'doc-1', policy: 'private', confirmed: true })
  store.setGuard({ targetKind: 'entity', targetId: 'ent-1', policy: 'never_mention', confirmed: true })
  const guards = store.listActiveGuards('default')
  // A memory whose id happens to equal a document id is not blocked by a document guard.
  assert.equal(isGuarded({ id: 'doc-1', source_kind: 'memory_entry' }, guards), false)
  assert.equal(isGuarded({ id: 'ent-1', source_kind: 'memory_entry' }, guards), true, 'id match is always covered (guard is the hard filter)')
  // Wake / prospective / derived items are covered by target id (same hard filter).
  assert.equal(isGuarded({ id: 'ent-1', kind: 'prospective', content: '牵挂' }, guards), true)
  assert.equal(isGuarded({ id: 'ep-1', source_kind: 'episode' }, guards), false)
  // Guard read failure is audited by the caller through GUARD_EVENTS.readFailed.
  assert.equal(GUARD_EVENTS.readFailed, 'context_guard_read_failed')
})

test('FR-45 promotion: promoteCandidateToEntry (core + UI shared path) refuses a guarded source; fail closed on read error', (t) => {
  const { store } = setup(t)
  const baselineEntries = store.count('memory_entries')
  store.addSource({ id: 'src-g', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  store.appendEpisode({ id: 'ep-ok', subjectId: 'default', role: 'user', content: '普通来源', sourceId: 'src-g', createdAt: 1000 })
  store.setGuard({ targetKind: 'episode', targetId: 'ep-1', policy: 'never_mention', confirmed: true })
  // Candidate whose source episode is guarded.
  store.addCandidate({ id: 'cand-guarded', subjectId: 'default', kind: 'fact', content: '被拦来源的派生', sourceRef: 'ep-1', confidence: 0.8, createdAt: 1000 })
  const blocked = promoteCandidateToEntry(store, store.getCandidate('cand-guarded'), { now: 2000, subjectId: 'default' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'guard')
  assert.equal(store.count('memory_entries'), baselineEntries, 'no derived entry is written')
  // A non-guarded candidate still promotes (the guard is targeted, not global).
  store.addCandidate({ id: 'cand-open', subjectId: 'default', kind: 'fact', content: '普通来源的派生', sourceRef: 'ep-ok', confidence: 0.8, createdAt: 1000 })
  const ok = promoteCandidateToEntry(store, store.getCandidate('cand-open'), { now: 2000, subjectId: 'default' })
  assert.equal(ok.ok, true)
  assert.equal(store.count('memory_entries'), baselineEntries + 1)
  // Guard read failure fails closed instead of trusting a stale list.
  const original = store.readGuardsFresh
  store.readGuardsFresh = () => { throw new Error('SQLITE_BUSY') }
  try {
    store.addCandidate({ id: 'cand-fail', subjectId: 'default', kind: 'fact', content: '读 guard 失败', sourceRef: 'ep-ok', confidence: 0.8, createdAt: 1000 })
    const failed = promoteCandidateToEntry(store, store.getCandidate('cand-fail'), { now: 3000, subjectId: 'default' })
    assert.equal(failed.ok, false)
    assert.equal(failed.reason, 'guard_read_failed')
    assert.equal(store.count('memory_entries'), baselineEntries + 1, 'no extra entry on guard read failure')
  } finally { store.readGuardsFresh = original }
})

test('P2-10: restore/import reuse mergeGuards and the dead maxDocCandidates constant is gone', () => {
  for (const file of ['restore-package.mjs', 'index.mjs']) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
    assert.match(source, /import\s*\{[^}]*\bmergeGuards\b[^}]*\}\s*from\s*'\.\/recall-guard\.mjs'/, `${file} imports mergeGuards`)
  }
  const contextSource = readFileSync(new URL('./context.mjs', import.meta.url), 'utf8')
  assert.equal(contextSource.includes('maxDocCandidates'), false, 'dead constant removed')
})
