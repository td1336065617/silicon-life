/**
 * v2.54.0：关系区与表格重做
 *  - 「我的关系」四块（人物 / 喜好 / 印象 / 事件）改成带 <thead> 的表；
 *  - 此刻的她关系块、关系轨迹（人设设定）也用表；
 *  - 关系网（世界图 + 径向）连线上写关系名、节点可点开人物卡/物品卡；
 *  - 人物详情卡（称呼 / 关系 / 档位 / 备注 / 稳定·近期 / 最近见到）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MESSAGES } from './i18n.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const src = () => readFileSync(join(HERE, 'ui.mjs'), 'utf8')

test('v2.54.0 表格 helper：lifeTable 产 thead / th scope=col / tbody', () => {
  const ui = src()
  assert.ok(ui.includes('function lifeTable(columns, rows, emptyText)'))
  assert.ok(ui.includes("el('table', 'life-table')"))
  assert.ok(ui.includes("el('thead')"))
  assert.ok(ui.includes('th.scope = \'col\''))
  assert.ok(ui.includes("el('tbody')"))
  // 样式：统一表格样式 + 溢出滚动 + table-wrap
  assert.ok(ui.includes('.table-wrap{overflow-x:auto'))
  assert.ok(ui.includes('.life-table th{'))
  assert.ok(ui.includes('.life-table td{'))
})

test('v2.54.0 我的关系：四块表都走 lifeTable，表头列齐（人物/称呼/关系/档位/备注/事件数/操作 等）', () => {
  const ui = src()
  // 4 张表：人物、喜好、关系印象、关系事件
  for (const call of ['lifeTable(peopleCols', 'lifeTable(prefCols', 'lifeTable(sumCols', 'lifeTable(evCols']) {
    assert.ok(ui.includes(call), 'missing table call: ' + call)
  }
  // 人物表表头：人物 | 称呼 | 关系 | 档位 | 备注（稳定 · 近期）| 事件数 | 操作
  for (const key of ['ui.1126', 'ui.1202', 'ui.1091', 'ui.1203', 'ui.1204', 'ui.1205', 'ui.1206',
    'ui.1207', 'ui.1208', 'ui.1209', 'ui.1210', 'ui.1211', 'ui.1212', 'ui.1213', 'ui.1214',
    'ui.1215', 'ui.1216', 'ui.1217', 'ui.1218']) {
    assert.ok(ui.includes("T('" + key + "')"), 'ui.mjs should use header/label key ' + key)
  }
  // 表头文案两语言都在
  const expect = {
    'ui.1202': ['称呼', 'Name used'], 'ui.1203': ['档位', 'Band'], 'ui.1204': ['备注', 'Notes'],
    'ui.1205': ['事件数', 'Events'], 'ui.1206': ['操作', 'Actions'], 'ui.1207': ['对象', 'Target'],
    'ui.1208': ['摘要', 'Summary'], 'ui.1209': ['依据数', 'Evidence'], 'ui.1210': ['需复核', 'Needs review'],
    'ui.1211': ['日期', 'Date'], 'ui.1212': ['类型', 'Kind'], 'ui.1213': ['加减分', 'Delta'],
    'ui.1214': ['来源', 'Source'], 'ui.1215': ['置信度', 'Confidence'], 'ui.1216': ['相关物品卡', 'Related thing card'],
    'ui.1217': ['稳定', 'Stable'], 'ui.1218': ['近期', 'Recent'], 'ui.1219': ['最近见到', 'Last seen'],
    'ui.1220': ['最近事件', 'Latest event'], 'ui.1221': ['点节点', 'Click a node'],
  }
  for (const [key, [zh, en]] of Object.entries(expect)) {
    assert.ok(Object.hasOwn(MESSAGES.zh, key) && Object.hasOwn(MESSAGES.en, key), 'dictionary key ' + key)
    assert.ok(MESSAGES.zh[key].includes(zh), `zh ${key} should include ${zh}`)
    assert.ok(MESSAGES.en[key].includes(en), `en ${key} should include ${en}`)
  }
})

test('v2.54.0 此刻的她 / 关系轨迹也用带表头的表', () => {
  const ui = src()
  // 此刻的她 owner 块：4 列（人物 / 档位 / 关系 / 最近事件）
  assert.ok(ui.includes("relBox.appendChild(lifeTable("))
  assert.ok(ui.includes("T('ui.1220')"))
  // 关系轨迹（人设设定 tab）的 loadRelationshipEvents 用 lifeTable
  const idx = ui.indexOf('async function loadRelationshipEvents()')
  const end = ui.indexOf('async function createRelationshipEventFromUi()', idx)
  const fn = ui.slice(idx, end)
  assert.ok(fn.includes('lifeTable('), 'loadRelationshipEvents must render a lifeTable')
  for (const key of ['ui.1211', 'ui.1126', 'ui.1212', 'ui.1213', 'ui.1214']) {
    assert.ok(fn.includes("T('" + key + "')"), 'relationship events table header key ' + key)
  }
  assert.ok(fn.includes('evRows'), 'relationship events rows array')
})

test('v2.54.0 关系网：连线带关系标签、节点带标签/大点击区、点节点展开人物卡', () => {
  const ui = src()
  // 世界图（只在这个函数里找，别让径向图的标签把断言糊过去）
  const wIdx = ui.indexOf('function renderGraphSvg()')
  const wEnd = ui.indexOf('function renderGraphTypeChips()', wIdx)
  const wfn = ui.slice(wIdx, wEnd)
  assert.ok(wfn.includes('gedge-label'), 'world graph edge label class')
  assert.ok(wfn.includes('gnode-label'), 'world graph node label class')
  assert.ok(wfn.includes("class: 'hit'"), 'world graph hit area circle')
  assert.ok(wfn.includes('graphHighlight(i, nbr, edgeEls, nodeEls, edgeList, edgeLabels)'))
  // 径向
  const idx = ui.indexOf('function renderSelfRadial(data)')
  const end = ui.indexOf('/* ---- v2.49.0: 此刻的她', idx)
  const fn = ui.slice(idx, end)
  assert.ok(fn.includes("gedge-label"), 'radial edge label')
  assert.ok(fn.includes('selfRelationShowPerson(p)'), 'radial person node click handler')
  assert.ok(fn.includes('selfRelationShowThing(t)'), 'radial thing node click handler')
  assert.ok(fn.includes("addEventListener('click'"), 'radial click listener')
  // 详情容器
  assert.ok(ui.includes('id="selfRelationsDetail"'))
  assert.ok(ui.includes("personDetailCard(p)"))
})

test('v2.54.0 人物卡展开：称呼/关系/档位/备注/稳定/近期/最近见到 + 查看人物档案按钮', () => {
  const ui = src()
  const idx = ui.indexOf('function personDetailCard(p, opts)')
  assert.ok(idx >= 0)
  const end = ui.indexOf('function renderSelfRelations(data)', idx)
  const fn = ui.slice(idx, end)
  for (const key of ['ui.1202', 'ui.1091', 'ui.1203', 'ui.1094', 'ui.1103', 'ui.1104', 'ui.1219', 'ui.1162']) {
    assert.ok(fn.includes("T('" + key + "')"), 'person detail field ' + key)
  }
  // 世界图的人物实体分支直接展开人物卡
  const gIdx = ui.indexOf('function renderGraphEntityCard(')
  const gEnd = ui.indexOf('function graphRelationKindLabel(', gIdx)
  assert.ok(ui.slice(gIdx, gEnd).includes('card.appendChild(personDetailCard(p))'))
})
