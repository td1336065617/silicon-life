/**
 * v2.59.0：人物档案卡简化 —— 去掉「添加人物」表单与按钮，只留「主用户（管理员本人）」
 * 的个人资料表单；其他人物由它第一次遇见时自动建档，只读列出（人物 / 档位 / 最近见到）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MESSAGES } from './i18n.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const src = () => readFileSync(join(HERE, 'ui.mjs'), 'utf8')

test('v2.59.0 去掉手动添加：没有添加人物表单/按钮/函数/旧键', () => {
  const ui = src()
  for (const gone of ['createPersonFromUi', 'personExternalId', 'personDisplayName', 'ui.1088', 'ui.1089', 'ui.1095', 'ui.1097', 'ui.1099', 'ui.1100']) {
    assert.ok(!ui.includes(gone), 'must be gone: ' + gone)
  }
  for (const key of ['ui.1088', 'ui.1089', 'ui.1095', 'ui.1097', 'ui.1099', 'ui.1100']) {
    assert.equal(Object.hasOwn(MESSAGES.zh, key), false, key + ' removed from zh')
    assert.equal(Object.hasOwn(MESSAGES.en, key), false, key + ' removed from en')
  }
  assert.ok(!/添加人物/.test(MESSAGES.zh['ui.1085'] || ''), '说明里不再提添加人物')
})

test('v2.59.0 主用户表单（字段齐）+ 其他人物只读表', () => {
  const ui = src()
  const html = ui.slice(ui.indexOf('id="card-people"'), ui.indexOf('id="card-relationship-events"'))
  assert.ok(html.includes('id="peopleList"'), 'owner form host')
  assert.ok(html.includes('id="peopleOthers"'), 'others host')
  assert.ok(!html.includes('onclick="createPersonFromUi()"'), 'no add button')
  assert.ok(html.includes("tr('ui.1252')"), 'others heading')

  const pIdx = ui.indexOf('function peopleOwnerForm(p)')
  const pEnd = ui.indexOf('function peopleOthersTable(others)')
  assert.ok(pIdx > 0 && pEnd > pIdx)
  const form = ui.slice(pIdx, pEnd)
  for (const key of ['ui.1087', 'ui.1086', 'ui.1090', 'ui.1091', 'ui.1092', 'ui.1094', 'ui.1103', 'ui.1104', 'ui.1096']) {
    assert.ok(form.includes("T('" + key + "')"), 'owner form field ' + key)
  }
  assert.ok(form.includes("call('/api/people', 'POST'"), 'owner save posts /api/people')
  assert.ok(form.includes('displayName: displayName.value') && form.includes('externalId: externalId.value'))
  assert.ok(!form.includes('/api/people/delete') && !form.includes('/api/people/owner'), 'no delete / owner switch in owner form')
  assert.ok(form.includes("data-person-id"), 'keeps data-person-id for focusPersonCard')

  const oIdx = ui.indexOf('function peopleOthersTable(others)')
  const oEnd = ui.indexOf('async function loadPeople()', oIdx)
  const others = ui.slice(oIdx, oEnd)
  for (const key of ['ui.1126', 'ui.1203', 'ui.1219']) {
    assert.ok(others.includes("T('" + key + "')"), 'others table column ' + key)
  }
  assert.ok(others.includes('lastSeenAt'), 'shows last seen')
  assert.ok(others.includes('lifeTable('), 'uses the shared table helper')

  const lIdx = ui.indexOf('async function loadPeople()')
  const lEnd = ui.indexOf('async function loadRelationshipEvents()', lIdx)
  const load = ui.slice(lIdx, lEnd)
  assert.ok(load.includes('peopleOwnerForm(owner)'))
  assert.ok(load.includes('peopleOthersTable(others)'))
  assert.ok(load.includes("T('ui.1254')"), 'no-owner fallback')
  assert.ok(load.includes("T('ui.1253')"), 'no-others empty')
})

test('v2.59.0 i18n zh/en + CLIENT_I18N_KEYS（主用户文案、新键内嵌）', () => {
  assert.ok(MESSAGES.zh['ui.1084'].includes('主用户'))
  assert.ok(MESSAGES.zh['ui.1085'].includes('管理员') && MESSAGES.zh['ui.1085'].includes('自动建档'))
  assert.ok(MESSAGES.en['ui.1084'].toLowerCase().includes('main user'))
  assert.ok(MESSAGES.en['ui.1085'].toLowerCase().includes('administrator'))
  const ui = src()
  const listMatch = /const CLIENT_I18N_KEYS = Object\.freeze\(\[([^\]]*)\]\)/.exec(ui)
  assert.ok(listMatch, 'CLIENT_I18N_KEYS must be declared')
  const embedded = new Set([...listMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]))
  for (const key of ['ui.1086', 'ui.1087', 'ui.1253', 'ui.1254']) assert.ok(embedded.has(key), 'embedded client key ' + key)
  for (const key of ['ui.1089', 'ui.1095', 'ui.1097', 'ui.1099', 'ui.1100']) assert.ok(!embedded.has(key), 'removed client key ' + key)
  // 新键两语言都在
  for (const key of ['ui.1252', 'ui.1253', 'ui.1254']) {
    assert.ok(Object.hasOwn(MESSAGES.zh, key) && Object.hasOwn(MESSAGES.en, key), key + ' in both locales')
  }
  assert.ok(MESSAGES.zh['ui.1253'].includes('自动建档'))
  assert.ok(MESSAGES.zh['ui.1254'].includes('主用户'))
})
