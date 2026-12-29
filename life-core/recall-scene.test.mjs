/**
 * v2.53.0 回忆场景 + 时间抬头：纯函数测试。
 * 何时（相对+绝对日期+时段）· 在哪（场景）· 在做什么；开关；trace meta（不记正文）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RECALL_SCENE_HEADER_MAX, resolveRecallSceneEnabled, sceneNameFromCwd,
  recallSceneSnippet, formatRecallTimeRef, buildRecallSceneHeader, recallSceneTraceMeta,
} from './recall-scene.mjs'

const TZ = 'Asia/Shanghai'
const NOW = new Date('2026-12-29T20:00:00+08:00').getTime()
const TWO_DAYS_AGO = new Date('2026-12-27T19:00:00+08:00').getTime()

test('v2.53.0 recall-scene: 开关注入 env 优先、settings 可关，默认开', () => {
  assert.equal(resolveRecallSceneEnabled({ settings: null, env: {} }), true)
  assert.equal(resolveRecallSceneEnabled({ settings: { recallScene: false }, env: {} }), false)
  assert.equal(resolveRecallSceneEnabled({ settings: { recallScene: { enabled: false } }, env: {} }), false)
  assert.equal(resolveRecallSceneEnabled({ settings: { recallScene: { enabled: true } }, env: {} }), true)
  assert.equal(resolveRecallSceneEnabled({ settings: { recallScene: false }, env: { LIFE_RECALL_SCENE: '1' } }), true)
  assert.equal(resolveRecallSceneEnabled({ settings: { recallScene: true }, env: { LIFE_RECALL_SCENE: 'off' } }), false)
})

test('v2.53.0 recall-scene: 时间标签 = 相对 + MM-DD + 时段', () => {
  const ref = formatRecallTimeRef(TWO_DAYS_AGO, { now: NOW, tz: TZ })
  assert.equal(ref.relative, '前天')
  assert.equal(ref.date, '12-27')
  assert.equal(ref.band, '晚上')
  assert.equal(ref.label, '前天 · 12-27 晚上')
  assert.equal(formatRecallTimeRef(new Date('2026-12-29T08:00:00+08:00').getTime(), { now: NOW, tz: TZ }).relative, '今天')
  assert.equal(formatRecallTimeRef(new Date('2026-12-28T08:00:00+08:00').getTime(), { now: NOW, tz: TZ }).relative, '昨天')
  assert.equal(formatRecallTimeRef(new Date('2026-12-20T08:00:00+08:00').getTime(), { now: NOW, tz: TZ }).relative, '约 9 天前')
  // 跨年日期带年份
  assert.equal(formatRecallTimeRef(new Date('2025-12-20T08:00:00+08:00').getTime(), { now: NOW, tz: TZ }).date, '2025-12-20')
  assert.equal(formatRecallTimeRef(null, { now: NOW, tz: TZ }), null)
  assert.equal(formatRecallTimeRef('not-a-time', { now: NOW, tz: TZ }), null)
})

test('v2.53.0 recall-scene: 抬头 = 〔何时 · 在哪 · 在做什么〕，≤ 64 字', () => {
  const header = buildRecallSceneHeader({
    createdAt: TWO_DAYS_AGO, scene: '工作目录 硅基生命记忆插件', doing: '发布 v2.51', now: NOW, tz: TZ,
  })
  assert.ok(header.startsWith('〔') && header.endsWith('〕'), header)
  assert.ok(header.includes('前天 · 12-27 晚上'), header)
  assert.ok(header.includes('工作目录 硅基生命记忆插件'), header)
  assert.ok(header.includes('在做：发布 v2.51'), header)
  assert.ok(header.length <= RECALL_SCENE_HEADER_MAX, `len=${header.length}`)
  // 场景不以「工作目录」开头 → 加「场景 」前缀
  const withScene = buildRecallSceneHeader({ createdAt: TWO_DAYS_AGO, scene: '发布现场', now: NOW, tz: TZ })
  assert.ok(withScene.includes('场景 发布现场'), withScene)
  // 无场景/无「在做」 → 只回退时间
  const timeOnly = buildRecallSceneHeader({ createdAt: TWO_DAYS_AGO, now: NOW, tz: TZ })
  assert.equal(timeOnly, '〔前天 · 12-27 晚上〕')
  // 什么都没有 → 空（调用方不加抬头）
  assert.equal(buildRecallSceneHeader({ now: NOW, tz: TZ }), '')
  // 超长也会被截在 64 字内
  const long = buildRecallSceneHeader({
    createdAt: TWO_DAYS_AGO, scene: '一个非常非常非常非常非常非常非常非常长的场景名字',
    doing: '做一个非常非常非常非常非常非常非常非常长的任务描述', now: NOW, tz: TZ,
  })
  assert.ok(long.length <= RECALL_SCENE_HEADER_MAX, `len=${long.length}`)
})

test('v2.53.0 recall-scene: 工具函数 + trace meta 只记标签不记正文', () => {
  assert.equal(sceneNameFromCwd('/home/fsptd/桌面/硅基生命记忆插件/'), '硅基生命记忆插件')
  assert.equal(sceneNameFromCwd('C:\\work\\项目A'), '项目A')
  assert.equal(sceneNameFromCwd(''), '')
  const long = recallSceneSnippet('帮我看看这个问题'.repeat(10))
  assert.ok(long.length <= 24 && long.endsWith('…'), long)
  assert.equal(recallSceneSnippet('第一行\n第二行'), '第一行 第二行')

  const meta = recallSceneTraceMeta({ createdAt: TWO_DAYS_AGO, scene: '工作目录 硅基生命记忆插件', now: NOW, tz: TZ })
  assert.deepEqual(meta.time_ref, { relative: '前天', date: '12-27', band: '晚上' })
  assert.equal(meta.scene, '工作目录 硅基生命记忆插件')
  assert.equal('content' in meta, false)
  assert.equal(JSON.stringify(meta).includes('发布 v2.51'), false)
  const empty = recallSceneTraceMeta({})
  assert.equal(empty.scene, null)
  assert.equal(empty.time_ref, null)
})
