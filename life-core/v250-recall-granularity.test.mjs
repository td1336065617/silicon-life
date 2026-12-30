/**
 * v2.50.0 回忆分层：原文 + 总结/经验（gist），按问句粒度决定带哪层。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore } from './core.mjs'
import { CURRENT_SCHEMA_VERSION } from './migrations.mjs'
import {
  recordEpisodeGist, listEpisodeGists, bestGistsForEpisodes,
  EPISODE_GIST_KINDS, EPISODE_GIST_LIMITS,
} from './episode-gists.mjs'
import { detectGranularity, pickRecallGranularity, granularityLabel } from './recall-granularity.mjs'
import { normalizeTraceGranularity } from './recall-trace.mjs'

test('v2.50 detectGranularity：detail / gist / default 三类问句', () => {
  const d = detectGranularity('当时你说的原话是什么？')
  assert.equal(d.intent, 'detail')
  assert.equal(d.matched, '原话')
  assert.equal(detectGranularity('这件事的教训是什么').intent, 'gist')
  assert.equal(detectGranularity('后来怎么样了').intent, 'gist')
  assert.equal(detectGranularity('今天天气不错').intent, 'default')
  assert.equal(detectGranularity('').intent, 'default')
  // detail 优先：同一句里既有「当时」又有「教训」，具体内容更精确。
  assert.equal(detectGranularity('当时具体怎么说的，有什么教训').intent, 'detail')
  assert.deepEqual(detectGranularity(null), { intent: 'default', matched: null })
})

test('v2.50 pickRecallGranularity：gist 模式带经验/总结，detail 带原文，无 gist 回退原文', () => {
  const gist = { kind: 'lesson', text: '吵架后先冷静十分钟再说话' }
  const raw = '用户说：你一点都不懂我。'
  const g = pickRecallGranularity({ gist, raw, intent: 'gist' })
  assert.equal(g.usedGist, true)
  assert.equal(g.content, '（经验）吵架后先冷静十分钟再说话')
  assert.equal(g.hint, false)
  const def = pickRecallGranularity({ gist, raw, intent: 'default' })
  assert.equal(def.usedGist, true)
  assert.equal(def.hint, true)
  assert.equal(def.content, '（经验）吵架后先冷静十分钟再说话')
  const sum = pickRecallGranularity({ gist: { kind: 'summary', text: '那次为纪念日吵了一架' }, raw, intent: 'default' })
  assert.equal(sum.content, '（总结）那次为纪念日吵了一架')
  assert.equal(granularityLabel('lesson'), '（经验）')
  assert.equal(granularityLabel('summary'), '（总结）')
  const detail = pickRecallGranularity({ gist, raw, intent: 'detail' })
  assert.equal(detail.usedGist, false)
  assert.equal(detail.content, `（原文）${raw}`)
  const none = pickRecallGranularity({ gist: null, raw, intent: 'gist' })
  assert.equal(none.usedGist, false)
  assert.equal(none.content, raw, '没有 gist 就原样回退原文')
  const empty = pickRecallGranularity({ gist: { kind: 'lesson', text: '  ' }, raw, intent: 'default' })
  assert.equal(empty.content, raw)
})

test('v2.50 schema v15 + episode_gists：每 episode 最多 2 种 kind，同名更新不新增', (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  assert.equal(CURRENT_SCHEMA_VERSION, 18)
  assert.equal(store.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'episode_gists'").get().found, 1)
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '原文内容', createdAt: 1 })
  const first = recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'summary', text: ' 一句话总结 ', now: 10 })
  assert.equal(first.ok, true)
  assert.equal(first.created, true)
  const second = recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'lesson', text: '一条教训', now: 11 })
  assert.equal(second.ok, true)
  const third = recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'other', text: '第三条', now: 12 })
  assert.equal(third.ok, false)
  assert.equal(third.reason, 'max_gists_per_episode')
  const updated = recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'summary', text: '改过的总结', now: 13 })
  assert.equal(updated.ok, true)
  assert.equal(updated.updated, true)
  assert.equal(listEpisodeGists(store.db, { subjectId: 's1', episodeIds: ['e1'] }).length, 2)
  // 没有这件事的 gist 不硬造；不知道的 episode 直接拒绝。
  assert.equal(recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'nope', kind: 'summary', text: 'xx' }).reason, 'episode_not_found')
  assert.equal(recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'summary', text: ' ' }).ok, false)
  // 空文本拒绝（ok:false）
  const long = recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'other', text: '' })
  assert.equal(long.ok, false)
  assert.deepEqual(EPISODE_GIST_KINDS, ['summary', 'lesson', 'other'])
  assert.equal(EPISODE_GIST_LIMITS.maxPerEpisode, 2)
})

test('v2.50 bestGistsForEpisodes 优先级：lesson > summary > other', (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'x', createdAt: 1 })
  recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'summary', text: '总结', now: 10 })
  recordEpisodeGist(store.db, { subjectId: 's1', episodeId: 'e1', kind: 'lesson', text: '教训', now: 11 })
  const map = bestGistsForEpisodes(store.db, { subjectId: 's1', episodeIds: ['e1'] })
  assert.equal(map.get('e1').kind, 'lesson')
  assert.equal(map.get('e1').text, '教训')
  assert.equal(bestGistsForEpisodes(store.db, { subjectId: 's1', episodeIds: ['missing'] }).size, 0)
})

test('v2.50 encodeEpisode：episode_summary 候选写入 episode_gists（有模型才产出），普通候选不变', async (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '用户说：你一点都不懂我。', createdAt: 1 })
  const core = new LifeCore(store, {
    async extractCandidates() {
      return [
        { kind: 'fact', content: '用户喜欢苹果。', confidence: 0.8 },
        { kind: 'episode_summary', payload: { gistKind: 'lesson' }, content: '吵架后先冷静十分钟再说话。', confidence: 0.7 },
      ]
    },
  })
  const result = await core.encodeEpisode('e1')
  assert.equal(result.candidateIds.length, 1)
  assert.equal(result.gistIds.length, 1)
  assert.equal(store.listCandidates('s1').length, 1, '总结不进事实候选表')
  const gists = listEpisodeGists(store.db, { subjectId: 's1', episodeIds: ['e1'] })
  assert.equal(gists.length, 1)
  assert.equal(gists[0].kind, 'lesson')
  assert.equal(gists[0].text, '吵架后先冷静十分钟再说话。')
})

test('v2.50 导出/导入往返保留 episode_gists（跟着 episode 墓碑过滤）', (t) => {
  const source = new LifeStore(':memory:')
  t.after(() => source.close())
  source.addSubject('s1', 'test')
  source.appendEpisode({ id: 'e1', subjectId: 's1', content: '原文', createdAt: 1 })
  recordEpisodeGist(source.db, { subjectId: 's1', episodeId: 'e1', kind: 'lesson', text: '教训', now: 10 })
  const exported = source.exportSubject('s1')
  assert.equal(exported.episodeGists.length, 1)
  const target = new LifeStore(':memory:')
  t.after(() => target.close())
  const result = target.importSubject(exported, {})
  assert.equal(result.episodeGists, 1)
  const back = listEpisodeGists(target.db, { subjectId: 's1', episodeIds: ['e1'] })
  assert.equal(back.length, 1)
  assert.equal(back[0].text, '教训')
  // 墓碑：该 episode 被删 → 导入跳过它的 gist
  const tomb = new LifeStore(':memory:')
  t.after(() => tomb.close())
  const skipped = tomb.importSubject(exported, { tombstones: ['e1'] })
  assert.equal(skipped.episodeGists, 0)
  assert.equal(skipped.skippedV11.episodeGists, 1)
  assert.equal(listEpisodeGists(tomb.db, { subjectId: 's1', episodeIds: ['e1'] }).length, 0)
})

test('v2.50 recall-trace granularity 归一化（只有计数，不含正文）', () => {
  assert.deepEqual(normalizeTraceGranularity({ intent: 'gist', matched: '教训', gistUsed: 2, rawUsed: 0 }), { intent: 'gist', matched: '教训', gistUsed: 2, rawUsed: 0 })
  assert.deepEqual(normalizeTraceGranularity({ intent: 'x', matched: 5, gistUsed: -3, rawUsed: 'a' }), { intent: 'default', matched: null, gistUsed: 0, rawUsed: 0 })
  assert.equal(normalizeTraceGranularity(null), null)
})
