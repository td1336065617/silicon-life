/**
 * v2.22.0「记忆分层余项」— 语义层优先召回 + 近期情景入口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { applyMemoryTierPriority } from './memory-tiers.mjs'

const HOUR = 3_600_000
const DAY = 86_400_000

function fakeEmbedder() {
  return {
    model: 'fake', dim: 2, timeoutMs: 50,
    async embed(texts) { return texts.map(() => Float32Array.from([1, 0])) },
    async embedOne() { return Float32Array.from([1, 0]) },
  }
}

test('memory-tiers unit: entry +0.06 / recent episode +0.02 / old episode untouched', () => {
  const now = 1_800_000_000_000
  const rows = [
    { key: 'entry:1', source_kind: 'memory_entry', hybridScore: 0.5 },
    { key: 'episode:new', source_kind: 'episode', hybridScore: 0.5, createdAt: now - HOUR },
    { key: 'episode:old', source_kind: 'episode', hybridScore: 0.5, createdAt: now - 10 * DAY },
  ]
  assert.equal(applyMemoryTierPriority(rows, { now }), 2)
  assert.equal(rows[0].semanticLayer, true)
  assert.ok(Math.abs(rows[0].hybridScore - 0.56) < 1e-9, 'entry gets +0.06')
  assert.equal(rows[1].recentEpisode, true)
  assert.ok(Math.abs(rows[1].hybridScore - 0.52) < 1e-9, 'recent episode gets +0.02')
  assert.equal(rows[2].recentEpisode, undefined, 'old episode is not marked recent')
  assert.equal(rows[2].hybridScore, 0.5, 'old episode score unchanged')

  // 等分时：entry 靠加权排到最前
  const sorted = [...rows].sort((a, b) => b.hybridScore - a.hybridScore)
  assert.equal(sorted[0].key, 'entry:1')
})

test('hybrid recall: entry marked semanticLayer, recent episode keeps recentEpisode flag, entry ranks ahead', async () => {
  const NOW = 1_800_000_000_000
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.appendEpisode({
      id: 'e-recent', subjectId: 'default', content: '我最近在学做手冲咖啡',
      createdAt: NOW - HOUR, role: 'user',
    })
    store.appendEpisode({
      id: 'e-old', subjectId: 'default', content: '很久以前喝过咖啡',
      createdAt: NOW - 20 * DAY, role: 'user',
    })
    store.insertMemoryEntry({
      id: 'entry:coffee', subjectId: 'default', kind: 'fact', content: '我对手冲咖啡很感兴趣',
      derivation: 'direct', injectable: 1, status: 'active', confidence: 0.9, importance: 0.5,
      created_at: NOW - 5 * DAY, updated_at: NOW - 5 * DAY,
      evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e-old' }, { type: 'candidate', id: 'cand:coffee' }]),
    })
    const core = new LifeCore(store, DeterministicModel, { embedder: fakeEmbedder(), recallDeadlineMs: 1000 })
    const hits = await core.recall('咖啡', { budget: 5, now: NOW, deadlineMs: 1000 })
    const entry = hits.find((hit) => hit.id === 'entry:coffee')
    const recent = hits.find((hit) => hit.id === 'e-recent')
    const old = hits.find((hit) => hit.id === 'e-old')
    assert.ok(entry, 'memory entry is recalled')
    assert.ok(recent, 'recent episode is recalled (kept in the pool)')
    assert.equal(entry.source_kind, 'memory_entry')
    assert.equal(entry.semanticLayer, true, 'entry is marked semanticLayer')
    assert.equal(recent.recentEpisode, true, 'recent episode is marked recentEpisode')
    if (old) assert.notEqual(old.recentEpisode, true)
    assert.ok(hits.indexOf(entry) < hits.indexOf(recent), 'entry ranks ahead of the recent episode')
  } finally { store.close() }
})
