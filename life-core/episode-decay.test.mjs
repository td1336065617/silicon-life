/**
 * v2.22.0「记忆分层余项」— episode 衰减/归档 TTL。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { planEpisodeDecay, applyEpisodeDecay, collectUsedEpisodeIds } from './episode-decay.mjs'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function seed(store) {
  const add = (id, daysAgo) => store.appendEpisode({
    id, subjectId: 'default', content: `内容 ${id}`, createdAt: NOW - daysAgo * DAY, role: 'user',
  })
  add('e-unused', 40)
  add('e-recent', 5)
  add('e-injected', 40)
  add('e-diary', 40)
  add('e-entry', 40)
  add('e-corrected', 40)
  add('e-candidate', 40)
  store.addRecallTrace({ id: 'recall:t1', cue: ['x'], injectedIds: ['e-injected'], selectedIds: ['e-injected'], createdAt: NOW - DAY })
  store.addDiary({ id: 'diary:d1', subjectId: 'default', day: '2026-01-01', text: 't', sourceRefs: ['e-diary'], createdAt: NOW - DAY })
  store.insertMemoryEntry({
    id: 'entry:e1', subjectId: 'default', kind: 'fact', content: '派生内容',
    derivation: 'direct', injectable: 1, status: 'active',
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e-entry' }, { type: 'candidate', id: 'cand:e1' }]),
    created_at: NOW - DAY,
  })
  store.correctEpisode('e-corrected', '改过的内容')
  store.addCandidate({
    id: 'cand:1', subjectId: 'default', kind: 'fact', content: '候选', sourceRef: 'e-candidate',
    status: 'candidate', confidence: 0.8, createdAt: NOW - DAY,
  })
}

test('plan: only old-and-never-used episodes are eligible; used / recent / corrected / referenced stay', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    seed(store)
    const used = collectUsedEpisodeIds(store.db, 'default')
    for (const id of ['e-injected', 'e-diary', 'e-entry', 'e-corrected', 'e-candidate']) {
      assert.ok(used.has(id), `${id} counts as used`)
    }
    assert.equal(used.has('e-unused'), false)
    const plan = planEpisodeDecay(store.db, { subjectId: 'default', now: NOW, days: 30 })
    assert.deepEqual(plan.ids, ['e-unused'])
    assert.equal(plan.counts.eligible, 1)
    assert.equal(plan.counts.keptRecent, 1, 'e-recent is young')
    assert.equal(plan.counts.keptUsed, 5, 'injected/diary/entry/corrected/candidate kept')
  } finally { store.close() }
})

test('apply: soft-deletes only eligible, writes audit, is idempotent, and FTS loses the row', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    seed(store)
    const first = applyEpisodeDecay(store, { subjectId: 'default', now: NOW, days: 30 })
    assert.equal(first.episodes, 1)
    assert.equal(first.auditLogged, true)
    assert.equal(store.getEpisode('e-unused').deleted, 1)
    for (const id of ['e-recent', 'e-injected', 'e-diary', 'e-entry', 'e-corrected', 'e-candidate']) {
      assert.equal(store.getEpisode(id).deleted, 0, `${id} is not archived`)
    }
    const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'episodes_decayed'").get()
    assert.ok(audit, 'episodes_decayed audit row exists')
    assert.equal(JSON.parse(audit.payload_json).episodes, 1)
    assert.equal(store.searchEpisodes('内容 e-unused', 10).some((hit) => hit.id === 'e-unused'), false)

    const second = applyEpisodeDecay(store, { subjectId: 'default', now: NOW, days: 30 })
    assert.equal(second.episodes, 0, 'second run is a no-op')
  } finally { store.close() }
})

test('v2.39.0 decay 按使用加强：用过的保留期 ×(1+次数)；stale（很久没再用）→ eligible', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const add = (id, daysAgo) => store.appendEpisode({
      id, subjectId: 'default', content: `内容 ${id}`, createdAt: NOW - daysAgo * DAY, role: 'user',
    })
    add('e-old-used', 200)
    add('e-recent-used', 200)
    add('e-twice-used', 200)
    store.addRecallTrace({ id: 'recall:t-old', cue: ['x'], injectedIds: ['e-old-used'], selectedIds: ['e-old-used'], createdAt: NOW - 150 * DAY })
    store.addRecallTrace({ id: 'recall:t-new', cue: ['x'], injectedIds: ['e-recent-used'], selectedIds: ['e-recent-used'], createdAt: NOW - 5 * DAY })
    store.addRecallTrace({ id: 'recall:t-twice1', cue: ['x'], injectedIds: ['e-twice-used'], selectedIds: ['e-twice-used'], createdAt: NOW - 70 * DAY })
    store.addRecallTrace({ id: 'recall:t-twice2', cue: ['x'], injectedIds: ['e-twice-used'], selectedIds: ['e-twice-used'], createdAt: NOW - 70 * DAY + 1000 })

    const plan = planEpisodeDecay(store.db, { subjectId: 'default', now: NOW, days: 30 })
    // e-old-used: 最后一次使用 150 天前 + 30×2 = 90 天保留 → 已过期 → eligible
    assert.ok(plan.ids.includes('e-old-used'), 'stale used episode eventually becomes eligible')
    // e-recent-used: 5 天前用过 → 保留
    assert.ok(!plan.ids.includes('e-recent-used'))
    // e-twice-used: 用过两次 → 保留期 ×3 = 90 天（70 天前用过 → 还没到 90 天）→ 保留
    assert.ok(!plan.ids.includes('e-twice-used'))
    assert.equal(plan.counts.keptUsed, 2)
  } finally { store.close() }
})
