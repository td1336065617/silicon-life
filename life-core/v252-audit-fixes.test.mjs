/**
 * v2.52.0 审计修复（v2.49–v2.51 独立审计 P2×8）：
 *   P2-4 episode 软删清 gist；导出过滤已删 episode 的 gist
 *   P2-6 moodPanelView 的 expires_at 与 live<0.05 两道过滤各自锁住
 *   P2-7 moodPanelView 每层各自 LIMIT（core 很多也不饿死 scene）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { recordEpisodeGist, listEpisodeGists } from './episode-gists.mjs'
import { moodPanelView, recordMoodState } from './mood.mjs'

const NOW = 1_800_000_000_000

test('v2.52.0 P2-4: episode 软删后 gist 一起清掉，导出也不含已删 episode 的 gist', (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '原文一', createdAt: 1 })
  store.appendEpisode({ id: 'e2', subjectId: 's1', content: '原文二', createdAt: 2 })
  recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'lesson', text: '教训一', now: 10 })
  recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e2', kind: 'summary', text: '总结二', now: 11 })
  assert.equal(listEpisodeGists(store.db, { subjectId: 's1', episodeIds: ['e1', 'e2'] }).length, 2)
  assert.equal(store.deleteEpisode('e1'), true)
  assert.equal(listEpisodeGists(store.db, { subjectId: 's1', episodeIds: ['e1'] }).length, 0, '软删后 gist 应清掉')
  const exported = store.exportSubject('s1')
  assert.equal(exported.episodeGists.length, 1)
  assert.equal(exported.episodeGists[0].episode_id, 'e2')
  // 即使 gist 行还在（旧库残留 / 直接 UPDATE episode 软删），导出也不能带已删 episode 的 gist
  store.appendEpisode({ id: 'e3', subjectId: 's1', content: '原文三', createdAt: 3 })
  recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e3', kind: 'summary', text: '总结三', now: 12 })
  store.db.prepare('UPDATE episodes SET deleted = 1 WHERE id = ?').run('e3')
  const exported2 = store.exportSubject('s1')
  assert.equal(exported2.episodeGists.some((g) => g.episode_id === 'e3'), false, '已删 episode 的 gist 不进导出')
})

test('v2.52.0 P2-6: moodPanelView 的 expires_at 与 live<0.05 两道过滤各自锁住', (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('default', 'test')
  assert.ok(moodPanelView(store.db, { subjectId: 'default', now: NOW }))
  // live<0.05：12 小时前、强度 0.06（core 半衰 120min → 0.06 / 64 ≈ 0.0009），expires_at 还没到（TTL 24h）
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'faint', intensity: 0.06, now: NOW - 12 * 3_600_000 })
  // expires_at 到期：强度还在（0.9）但已过期
  const staleId = recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'stale', intensity: 0.9, now: NOW })
  store.db.prepare('UPDATE mood_states SET expires_at = ? WHERE id = ?').run(NOW - 1, staleId)
  const view = moodPanelView(store.db, { subjectId: 'default', now: NOW })
  assert.equal(view.core.some((x) => x.kind === 'faint'), false, 'live<0.05 的行不进')
  assert.equal(view.core.some((x) => x.kind === 'stale'), false, 'expires_at 到期的行不进')
})

test('v2.52.0 P2-7: moodPanelView 每层各自 LIMIT——core 很多也不饿死 scene', (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('default', 'test')
  const insert = store.db.prepare(`INSERT INTO mood_states (id, subject_id, layer, kind, intensity, half_life_min, session_id,
    evidence_refs_json, created_at, updated_at, expires_at)
    VALUES (?, 'default', 'core', 'warmth', 0.5, 120, NULL, '[]', ?, ?, ?)`)
  for (let i = 0; i < 90; i += 1) insert.run(`m:core:${i}`, NOW - 1000 - i, NOW, NOW + 24 * 3_600_000)
  recordMoodState(store.db, { subjectId: 'default', layer: 'scene', kind: 'worry', intensity: 0.6, sessionId: 's1', now: NOW - 200_000 })
  const view = moodPanelView(store.db, { subjectId: 'default', now: NOW })
  assert.equal(view.counts.core, 12)
  assert.equal(view.scene.length, 1)
  assert.equal(view.scene[0].kind, 'worry')
})
