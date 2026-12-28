/**
 * v1.0 batch 2 — context-no-hard-isolation (FR-42/46; D6): tags and groups
 * are never a recall gate. Only an explicit guard (别提/隐私) may remove an
 * item; unrelated context still recalls; the recall path never reads groups.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { LifeStore } from './index.mjs'
import { SCORING_CONTEXT_V1, CONTEXT_LIMITS, CONTEXT_REASONS, applyContextRanking, buildContextQuery, buildContextVocab } from './context.mjs'
import { filterGuarded, isGuarded } from './recall-guard.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RECALL_PATH_FILES = [
  join(HERE, 'core.mjs'), join(HERE, 'context.mjs'), join(HERE, 'recall-guard.mjs'),
  join(HERE, 'trust-gate.mjs'), join(HERE, '..', 'dsh-life-bundle', 'capture.js'),
]

test('tag scoring never removes or demotes-to-gone: unrelated context still recalls', () => {
  const candidates = [
    { id: 'unrelated-1', hybridScore: 0.7 },
    { id: 'unrelated-2', hybridScore: 0.6 },
    { id: 'tagged', hybridScore: 0.4 },
  ]
  const query = buildContextQuery({
    cue: '部署', now: Date.UTC(2026, 11, 26, 11, 0, 0), tz: 'Asia/Shanghai',
    vocab: buildContextVocab([{ dim: 'topic', value: '部署' }]),
  })
  const tagsByOwner = new Map([
    ['tagged', [{ dim: 'topic', value: '部署', state: 'active', confidence: 1 }]],
    ['unrelated-1', [{ dim: 'topic', value: '别的完全无关的话题', state: 'active', confidence: 1 }]],
  ])
  const ranked = applyContextRanking({ candidates, query, tagsByOwner })
  assert.equal(ranked.applied, true)
  assert.equal(ranked.candidates.length, 3, 'all candidates are still there')
  const ids = ranked.candidates.map((item) => item.id).sort()
  assert.deepEqual(ids, ['tagged', 'unrelated-1', 'unrelated-2'])
  // A candidate with a non-matching tag keeps contextScore 0 and is not hidden.
  const unrelated = ranked.candidates.find((item) => item.id === 'unrelated-1')
  assert.equal(unrelated.contextScore, 0)
  // Even with no matching tags at all, the function returns the same set.
  const none = applyContextRanking({ candidates, query, tagsByOwner: new Map() })
  assert.equal(none.candidates.length, 3)
  // No "isolate"/"space" reason exists: context degradation is never a filter.
  assert.equal(CONTEXT_REASONS.some((reason) => /isolat|space|hidden|block/i.test(reason)), false)
  const scoringKeys = Object.keys(SCORING_CONTEXT_V1).join(' ').toLowerCase()
  const limitKeys = Object.keys(CONTEXT_LIMITS).join(' ').toLowerCase()
  assert.equal(/filter|isolat|space|gate|hidden/.test(scoringKeys + ' ' + limitKeys), false)
})

test('groups are list/export/delete only: the recall path never reads groups or item_groups', () => {
  for (const file of RECALL_PATH_FILES) {
    const source = readFileSync(file, 'utf8')
    assert.equal(/item_groups|FROM\s+groups\b|JOIN\s+groups\b|group_id/.test(source), false, `${file} must not read group tables`)
  }
  // The groups table has NO active/deactivated column (design C-20).
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const columns = store.db.prepare('PRAGMA table_info(groups)').all().map((row) => row.name)
    assert.deepEqual(columns.sort(), ['created_at', 'id', 'name', 'sort_order', 'subject_id'])
    assert.equal(columns.includes('active'), false)
    const itemColumns = store.db.prepare('PRAGMA table_info(item_groups)').all().map((row) => row.name)
    assert.deepEqual(itemColumns.sort(), ['created_at', 'group_id', 'owner_id', 'owner_kind'])
    // A group that holds an entry does not appear in any recall/context read.
    // v1.0.1 P2-4: membership now requires a live owner of this subject.
    store.addSource({ id: 'src-no-iso', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    store.appendEpisode({
      id: 'ep-no-iso', subjectId: 'default', sessionId: 'sess-no-iso', role: 'user', kind: 'turn_user',
      content: '工作的事', sourceId: 'src-no-iso', createdAt: Date.now(),
    })
    store.insertMemoryEntry({
      id: 'entry-1', subject_id: 'default', kind: 'fact', content: '工作的事', status: 'active', tier: 'standard',
      derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
      evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-no-iso' }, { type: 'candidate', id: 'cand-no-iso' }]),
      created_at: Date.now(), updated_at: Date.now(),
    })
    const group = store.createGroup({ name: '工作' })
    store.addItemToGroup({ groupId: group.group.id, ownerKind: 'memory_entry', ownerId: 'entry-1' })
    assert.equal(store.listGroups('default').length, 1)
    assert.equal(store.listTagsForOwners('default', [['memory_entry', 'entry-1']]).length, 0)
    // context_tags itself has no group/spaces column.
    const tagColumns = store.db.prepare('PRAGMA table_info(context_tags)').all().map((row) => row.name)
    assert.equal(tagColumns.some((name) => /group|space|active_switch/.test(name)), false)
    assert.equal(tagColumns.includes('state'), true, 'state is active/retired, not a space switch')
  } finally { store.close() }
})

test('only an explicit guard removes an item — context score 0 or a non-matching scene never does', () => {
  const candidates = [
    { id: 'm1', hybridScore: 0.8, source_kind: 'memory_entry', content: '工作的事' },
    { id: 'm2', hybridScore: 0.7, source_kind: 'memory_entry', content: '家里的事' },
  ]
  // Scene held by the host is 工作; m2 has no scene tag and is still returned.
  const ranked = applyContextRanking({
    candidates,
    query: { topic: [], entity: [], scene: '工作', state: null, time_band: null },
    tagsByOwner: new Map([['m1', [{ dim: 'scene', value: '工作', state: 'active', confidence: 1 }]]]),
  })
  assert.equal(ranked.candidates.length, 2)
  assert.equal(ranked.candidates.some((item) => item.id === 'm2'), true, 'a different/missing scene is not a filter')
  // Only a guard removes — and only the guarded item.
  const guards = [{ id: 'g1', target_kind: 'memory_entry', target_id: 'm1', policy: 'never_mention', revoked_at: null }]
  const filtered = filterGuarded(ranked.candidates, guards)
  assert.deepEqual(filtered.kept.map((item) => item.id), ['m2'])
  assert.deepEqual(filtered.suppressed, [{ id: 'm1', reason: 'guard' }])
  assert.equal(isGuarded({ id: 'm2', source_kind: 'memory_entry' }, guards), false)
  // A retired/revoked guard does not remove anything.
  assert.equal(filterGuarded(ranked.candidates, [{ ...guards[0], revoked_at: 5 }]).kept.length, 2)
})

test('no hard isolation by tags: a tag covering every candidate still leaves every candidate in the pool', () => {
  const candidates = Array.from({ length: 20 }, (_, i) => ({ id: `k${i + 1}`, hybridScore: 1 - i * 0.01 }))
  const query = { topic: ['部署'], entity: [], scene: null, state: null, time_band: 'evening' }
  const tagsByOwner = new Map(candidates.map((item) => [item.id, [
    { dim: 'topic', value: '部署', state: 'active', confidence: 1 },
    { dim: 'time_band', value: 'evening', state: 'active', confidence: 1 },
  ]]))
  const ranked = applyContextRanking({ candidates, query, tagsByOwner })
  assert.equal(ranked.candidates.length, 20, 'a full tag match never shrinks the candidate pool')
  assert.equal(new Set(ranked.candidates.map((item) => item.id)).size, 20)
  // "没想起" is only: not found / below floor / guard / ranked later — never "tag mismatch".
  assert.deepEqual([...CONTEXT_REASONS], ['disabled', 'no_query', 'no_tags', 'store_unavailable', 'deadline'])
})
