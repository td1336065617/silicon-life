/**
 * v2.69.1：owner 的「展示档位」到处都接上（专属联结），不再漏回旧 weight 档。
 * 用户报的 bug：<life-pinned> 里主用户还是「此刻关系档位：刻骨；…每天主动关心 ≤4 条」。
 * 覆盖：pinned-snapshot（含 settings 覆盖 + 旧调用兼容 + 非 owner 用 initialWeight）、
 * initiative proactiveCareLimit、episode-decay decayFactorForSubject、self-relations、
 * displayBandForPerson/ownerExclusiveBand 的数值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LifeStore } from './index.mjs'
import { MESSAGES } from './i18n.mjs'
import { upsertPerson, getOwner } from './people.mjs'
import {
  displayBandForPerson, ownerExclusiveBand, decayFactorForSubject, bandForWeight,
} from './people-rules.mjs'
import { buildPinnedSectionText, loadPinnedSnapshot } from './pinned-snapshot.mjs'
import { generateInitiatives } from './initiative.mjs'
import { buildSelfRelations } from './self-relations.mjs'

const NOW = 1_800_000_000_000

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

function ownerWithWeight(store, weight, now = NOW) {
  upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, weight, now })
  return getOwner(store.db, { subjectId: 'default' })
}

test('v2.69.1 专属联结：label/tone/addressStyle/proactiveCareLimit 6/decayFactor 2.4', () => {
  const b = ownerExclusiveBand()
  assert.equal(b.id, 'owner_exclusive')
  assert.equal(b.name, '专属联结')
  assert.equal(b.tone, '温暖、亲近、稳定')
  assert.deepEqual(b.address, ['优先使用已确认的专属称呼'])
  assert.equal(b.proactiveCareLimit, 6)
  assert.equal(b.decayFactor, 2.4)
  const owner = { weight: 100, bandKey: 'unforgettable', isOwner: true }
  const d = displayBandForPerson(owner, { settings: {} })
  assert.equal(d.id, 'owner_exclusive')
  assert.equal(d.name, '专属联结')
  assert.equal(d.proactiveCareLimit, 6)
  // settings 可覆盖 label / tone / limit
  const d2 = displayBandForPerson(owner, { settings: { ownerExclusiveLabel: '那个人', ownerExclusiveTone: '很软', ownerExclusiveProactiveLimit: 9 } })
  assert.equal(d2.name, '那个人')
  assert.equal(d2.tone, '很软')
  assert.equal(d2.proactiveCareLimit, 9)
})

test('v2.69.1 pinned：owner weight=100 manual(刻骨) → 专属联结；旧调用不传 settings 也兼容', (t) => {
  const store = freshStore(t)
  const owner = ownerWithWeight(store, 100)
  assert.equal(owner.bandKey, 'unforgettable', '账本档位仍是刻骨（不改 owner 行）')
  assert.equal(bandForWeight(100).name, '刻骨')
  // 旧调用（无 settings）
  const legacy = buildPinnedSectionText({ entries: [], owner })
  assert.ok(legacy.includes('此刻关系档位：专属联结'), legacy)
  assert.ok(legacy.includes('每天主动关心 ≤6 条'), legacy)
  assert.ok(legacy.includes('称呼可用 优先使用已确认的专属称呼'), legacy)
  assert.ok(legacy.includes('语气：温暖、亲近、稳定'), legacy)
  assert.ok(!legacy.includes('刻骨'), '不该再出现旧档位「刻骨」')
  assert.ok(!legacy.includes('≤4 条'), '不该再出现旧上限 4')
  // 传 settings（capture 的调用形状）
  const s = displayBandForPerson(owner, { settings: {} })
  const withSettings = buildPinnedSectionText({ entries: [], owner, settings: { ownerExclusiveLabel: '专属', ownerExclusiveTone: '黏人一点的软', ownerExclusiveProactiveLimit: 3 } })
  assert.ok(withSettings.includes('此刻关系档位：专属'), withSettings)
  assert.ok(withSettings.includes('每天主动关心 ≤3 条'), withSettings)
  assert.ok(withSettings.includes('语气：黏人一点的软'), withSettings)
  assert.equal(s.name, '专属联结')
  // loadPinnedSnapshot 拿到的 owner 走同一条路
  const snap = loadPinnedSnapshot(store, 'default')
  assert.equal(snap.owner.isOwner, true)
  assert.ok(buildPinnedSectionText(snap).includes('此刻关系档位：专属联结'))
})

test('v2.69.1 展示档：非 owner 没 weight → 用 initialWeight 档（不是默认 50=亲近）；普通用户封顶保持', (t) => {
  const store = freshStore(t)
  const unnamed = displayBandForPerson({ displayName: '路人', weight: null, isOwner: false }, { settings: {} })
  assert.equal(unnamed.id, 'known', 'weight 空按 initialWeight=10 落「认识」，不再按默认 50 亲近')
  assert.equal(unnamed.name, '认识')
  // 普通用户 weight 90 → 展示封顶 close（亲近）
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', weight: 90, now: NOW }).person
  const d = displayBandForPerson(p, { settings: {} })
  assert.equal(d.id, 'close', '普通用户正向上限保持')
})

test('v2.69.1 initiative：owner 展示档 proactiveCareLimit=6（全局每日 2 仍生效）；settings 可覆盖', (t) => {
  const store = freshStore(t)
  ownerWithWeight(store, 100)
  store.addProspective({ id: 'p1', subjectId: 'default', content: '回头问问项目进度', dueAt: NOW - 1000, status: 'due', createdAt: NOW - 2 * 86400000 })
  store.addProspective({ id: 'p2', subjectId: 'default', content: '问问身体好点没', dueAt: NOW - 2000, status: 'due', createdAt: NOW - 2 * 86400000 })
  store.addProspective({ id: 'p3', subjectId: 'default', content: '问问那本书读完没', dueAt: NOW - 3000, status: 'due', createdAt: NOW - 2 * 86400000 })
  const out = generateInitiatives(store.db, { subjectId: 'default', now: NOW })
  assert.equal(out.created.length, 2, 'min(全局每日 2, 专属联结 6) = 2')
  // settings 覆盖 ownerExclusiveProactiveLimit=1 → 预算降到 1
  const store2 = freshStore(t)
  ownerWithWeight(store2, 100)
  store2.addProspective({ id: 'q1', subjectId: 'default', content: '问问项目', dueAt: NOW - 1000, status: 'due', createdAt: NOW - 2 * 86400000 })
  store2.addProspective({ id: 'q2', subjectId: 'default', content: '问问身体', dueAt: NOW - 2000, status: 'due', createdAt: NOW - 2 * 86400000 })
  const out2 = generateInitiatives(store2.db, { subjectId: 'default', now: NOW, settings: { ownerExclusiveProactiveLimit: 1 } })
  assert.equal(out2.created.length, 1, 'settings 覆盖生效')
})

test('v2.69.1 decayFactorForSubject：owner 用专属联结 decayFactor 2.4（不再看 weight）；无 owner → 1', (t) => {
  const store = freshStore(t)
  assert.equal(decayFactorForSubject(store.db, 'default'), 1)
  ownerWithWeight(store, 100)
  assert.equal(decayFactorForSubject(store.db, 'default'), 2.4)
  // owner weight 低（旧口径会掉到路过 0.55→保底 1.2）也仍是 2.4
  ownerWithWeight(store, 5)
  assert.equal(decayFactorForSubject(store.db, 'default'), 2.4)
  // owner weight 空
  ownerWithWeight(store, null)
  assert.equal(decayFactorForSubject(store.db, 'default'), 2.4)
})

test('v2.69.1 self-relations：owner 显示专属联结；普通用户用封顶后的展示档', (t) => {
  const store = freshStore(t)
  ownerWithWeight(store, 100)
  const other = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', weight: 90, now: NOW }).person
  const view = buildSelfRelations(store, { subjectId: 'default', now: NOW })
  const o = view.people.find((p) => p.isOwner)
  assert.ok(o, '应有 owner 行')
  assert.equal(o.band, 'owner_exclusive')
  assert.equal(o.bandName, '专属联结')
  const a = view.people.find((p) => p.id === other.id)
  assert.equal(a.band, 'close', '普通用户正向上限 cap 保持')
  // settings 覆盖 label
  const view2 = buildSelfRelations(store, { subjectId: 'default', now: NOW, settings: { ownerExclusiveLabel: '我家那位' } })
  assert.equal(view2.people.find((p) => p.isOwner).bandName, '我家那位')
})

test('v2.69.1 3210：selfBandLabel 映射 owner_exclusive → 专属联结（i18n ui.1275）；关系网有环位', () => {
  assert.equal(MESSAGES.zh['ui.1275'], '专属联结')
  assert.equal(MESSAGES.en['ui.1275'], 'Exclusive bond')
  const src = readFileSync(new URL('./ui.mjs', import.meta.url), 'utf8')
  assert.match(src, /band === 'owner_exclusive' \? T\('ui\.1275'\)/, 'selfBandLabel 要认 owner_exclusive')
  assert.match(src, /const CLIENT_I18N_KEYS = Object\.freeze\(\[[^\]]*"ui\.1275"/, 'ui.1275 要进客户端内嵌字典')
  assert.match(src, /owner_exclusive: 78/, '关系网要有专属联结环位')
})
