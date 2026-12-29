/**
 * v2.48.0：实体类型细分（thing/place/event）+ 卡片化展示 + 人物卡连 people + 偏好连物品卡.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { ENTITY_TYPES } from './graph.mjs'
import {
  validateGraphExtractionOutput, collectGraphWork, runGraphExtraction,
  writeGraphExtractionState, markGraphExtractionDisclosureSeen,
} from './graph-extraction.mjs'
import { EgressCoverageGate } from './egress-coverage.mjs'
import { ModelBudget } from './budget.mjs'
import { buildSelfRelations } from './self-relations.mjs'
import { MESSAGES } from './i18n.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const NOW = new Date(2026, 11, 29, 19, 0, 0).getTime()

function freshStore(t) {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'src-x', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  return store
}

test('v2.48.0 ENTITY_TYPES 七类：person/thing/place/event/project/topic/org', () => {
  assert.deepEqual([...ENTITY_TYPES], ['person', 'thing', 'place', 'event', 'project', 'topic', 'org'])
})

test('v2.48.0 校验：thing/place/event 合法，未知类型仍回落 topic', (t) => {
  const store = freshStore(t)
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 'sess-x', role: 'user', kind: 'turn_user',
    content: '我喜欢白米饭和海鲜，常去上海，生日快到了', sourceId: 'src-x', createdAt: NOW,
  })
  const items = collectGraphWork(store, 'default')
  const ref = items[0].ref
  const out = validateGraphExtractionOutput(JSON.stringify({
    entities: [
      { name: '白米饭', type: 'thing', evidence_refs: [ref] },
      { name: '上海', type: 'place', evidence_refs: [ref] },
      { name: '生日', type: 'event', evidence_refs: [ref] },
      { name: '乱写的类型', type: 'weird_unknown', evidence_refs: [ref] },
    ],
    relations: [
      { from: '白米饭', to: '上海', kind: '喜欢', confidence: 0.7, evidence_refs: [ref] },
    ],
  }), { items, store, subjectId: 'default', selfNames: ['蓝色大肥鱼', '我'] })
  const byName = {}
  for (const c of out.candidates.filter((c) => c.kind === 'entity')) byName[c.payload.name] = c.payload.type
  assert.equal(byName['白米饭'], 'thing')
  assert.equal(byName['上海'], 'place')
  assert.equal(byName['生日'], 'event')
  assert.equal(byName['乱写的类型'], 'topic')
  const rel = out.candidates.find((c) => c.kind === 'relation')
  assert.equal(rel.payload.kind, '喜欢', '关系 kind 是自由字符串，不被锁死')
})

test('v2.48.0 抽取提示词带 7 类枚举与例子，自指过滤仍在', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v248-prompt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = freshStore(t)
  store.appendEpisode({
    id: 'e1', subjectId: 'default', sessionId: 'sess-x', role: 'user', kind: 'turn_user',
    content: '我喜欢白米饭和海鲜，常去上海，生日在冬天', sourceId: 'src-x', createdAt: NOW,
  })
  writeGraphExtractionState(dir, { enabled: true })
  markGraphExtractionDisclosureSeen(store, 'default', { root: dir, provider: 'stub', model: 'm1', now: NOW })
  const calls = []
  const model = {
    provider: 'stub', model: 'm1', lastUsage: { totalTokens: 42 },
    async complete(prompt, system, surface) {
      calls.push({ prompt, system, surface })
      return JSON.stringify({ entities: [], relations: [], merges: [] })
    },
  }
  const res = await runGraphExtraction({
    store, root: dir, env: {}, subjectId: 'default', model,
    egressCoverage: new EgressCoverageGate({ now: () => NOW }),
    budget: new ModelBudget({ root: dir, env: {} }),
    lease: { held: true, commit(key, fn) { return { ok: true, result: fn(), key } } },
    provider: 'stub', modelId: 'm1', now: NOW, runKey: 'run:v248',
  })
  assert.equal(res.status, 'completed')
  const prompt = calls[0].prompt
  assert.ok(prompt.includes('"type":"person|thing|place|event|project|topic|org"'), 'prompt 枚举含新类型')
  assert.ok(prompt.includes('白米饭'), 'prompt 有 thing 例子')
  assert.ok(prompt.includes('place'), 'prompt 提到 place')
  assert.ok(prompt.includes('event'), 'prompt 提到 event')
  assert.ok(prompt.includes('拿不准→topic'), 'prompt 说明回落 topic')
  assert.ok(prompt.includes('喜欢'), 'prompt 给关系 kind 举例')
  assert.ok(prompt.includes('自指不算实体'), 'v2.47 自指过滤保留')
})

test('v2.48.0 我的关系：偏好命中 thing 实体 → 物品卡链接；对不上不硬连', (t) => {
  const store = freshStore(t)
  store.createEntity({ subjectId: 'default', type: 'thing', canonicalName: '海鲜', status: 'confirmed', actor: 'owner', now: NOW })
  store.createEntity({ subjectId: 'default', type: 'thing', canonicalName: '台灯', status: 'confirmed', actor: 'owner', now: NOW })
  store.db.prepare(`INSERT INTO memory_entries
    (id, subject_id, kind, content, content_hash, created_at, updated_at)
    VALUES ('me-1', 'default', 'preference', '喜欢吃海鲜', 'h1', ?, ?)`).run(NOW, NOW)
  store.db.prepare(`INSERT INTO memory_entries
    (id, subject_id, kind, content, content_hash, created_at, updated_at)
    VALUES ('me-2', 'default', 'preference', '喜欢安静的夜晚', 'h2', ?, ?)`).run(NOW, NOW)
  const view = buildSelfRelations(store, { subjectId: 'default', now: NOW })
  assert.equal(view.things.length, 2)
  const hit = view.preferences.find((p) => p.content === '喜欢吃海鲜')
  assert.equal(hit.thing.name, '海鲜')
  const miss = view.preferences.find((p) => p.content === '喜欢安静的夜晚')
  assert.equal(miss.thing, undefined, '对不上就不硬连')
  assert.equal(view.counts.things, 2)
})

test('v2.48.0 3210：按类型分组卡片 + 人物卡连 people + 六类卡标题/空态说明', () => {
  const src = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  assert.ok(src.includes("const GRAPH_TYPE_ORDER = ['person', 'thing', 'place', 'event', 'project', 'topic', 'org']"))
  assert.ok(src.includes('data-entity-group'))
  assert.ok(src.includes('if (group.length === 0) continue;'), '空类型不显示')
  assert.ok(src.includes('renderGraphEntityCard'))
  for (const key of ['ui.1150', 'ui.1151', 'ui.1152', 'ui.1153', 'ui.1154', 'ui.1155', 'ui.1156']) {
    assert.ok(src.includes(key), '卡标题键 ' + key)
  }
  assert.ok(src.includes('const p = graphPersonForEntity(e, people)'), '人物卡连 people')
  assert.ok(src.includes('focusPersonCard(p.id)'), '人物卡链接跳人物档案')
  assert.ok(src.includes("card.setAttribute('data-person-id'"), '人物档案卡可定位')
  assert.ok(src.includes('focusPersonCard'), '点人物卡跳人物档案')
  assert.ok(src.includes('focusEntityCard'), '偏好链接跳到物品卡')
  assert.ok(src.includes("translate(locale, 'ui.1164')"), '分组说明进页面')
  assert.ok(src.includes('people: (() =>'), '/api/graph 带 people')
})

test('v2.48.0 i18n：类型/卡标题/空态 中英齐全', () => {
  assert.equal(MESSAGES.zh['ui.1147'], '物品')
  assert.equal(MESSAGES.zh['ui.1151'], '物品卡')
  assert.equal(MESSAGES.zh['ui.1152'], '地点卡')
  assert.equal(MESSAGES.zh['ui.1153'], '事件卡')
  assert.equal(MESSAGES.zh['ui.1157'], '待确认')
  assert.equal(MESSAGES.en['ui.1147'], 'Thing')
  assert.equal(MESSAGES.en['ui.1151'], 'Thing card')
  assert.ok(MESSAGES.zh['ui.1164'].includes('话题'))
  assert.ok(MESSAGES.en['ui.1164'].includes('topic'))
})
