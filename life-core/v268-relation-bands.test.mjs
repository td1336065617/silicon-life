/**
 * v2.68.0 关系档位升级：负分档 + 迟滞 + 普通用户上限 + 专属联结 + 初始好感度。
 * 覆盖：-100..100 落档、迟滞升降级/边界抖动、normalStageCap 封顶、owner 专属联结展示、
 * initialWeight 初始好感（新卡 10=认识档，weight NULL 展示回退 initialWeight）、
 * schema v17→v18 迁移回填、band_key upsert/auto 重算、ui-settings relationDisplay/env。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, ensureV18Ddl } from './migrations.mjs'
import {
  RELATION_BANDS, WEIGHT_MIN, WEIGHT_MAX, DEFAULT_WEIGHT, clampWeight, bandForWeight, bandById,
  bandForWeightWithHysteresis, normalizeHysteresisMargin, RELATION_DISPLAY_DEFAULTS,
  normalizeNormalStageCap, normalizeRelationDisplaySettings, resolveRelationDisplaySettings,
  ownerExclusiveBand, capBandForDisplay, displayBandForPerson, bandToneLine,
} from './people-rules.mjs'
import { upsertPerson, ensurePersonForSpeaker, getPerson } from './people.mjs'
import { recomputePersonWeights } from './people-weight.mjs'
import { readUiSettings, writeUiSettings } from './observability.mjs'
import { MESSAGES } from './i18n.mjs'

const DAY = 86_400_000

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

test('v2.68.0 负分档位：范围 -100..100、三档边界与字段、i18n 名', () => {
  assert.equal(WEIGHT_MIN, -100)
  assert.equal(WEIGHT_MAX, 100)
  assert.equal(clampWeight(-999), -100)
  assert.equal(clampWeight(999), 100)
  assert.equal(clampWeight(null), 50)
  const bounds = [
    [-100, 'deeply_distant'], [-51, 'deeply_distant'], [-50, 'strongly_distant'], [-21, 'strongly_distant'],
    [-20, 'distant'], [-1, 'distant'], [0, 'passing'], [9, 'passing'], [10, 'known'], [24, 'known'],
    [25, 'familiar'], [44, 'familiar'], [45, 'close'], [64, 'close'], [65, 'important'], [84, 'important'],
    [85, 'unforgettable'], [100, 'unforgettable'],
  ]
  for (const [w, id] of bounds) assert.equal(bandForWeight(w).id, id, `weight ${w} → ${id}`)
  for (const id of ['deeply_distant', 'strongly_distant', 'distant']) {
    const b = bandById(id)
    assert.equal(b.proactiveCareLimit, 0)
    assert.equal(b.allowDailyCare, false)
    assert.equal(b.allowPlayfulJokes, false)
    assert.equal(b.allowFollowup, false)
    assert.equal(b.allowMemoryMention, false)
    assert.ok(String(b.tone).length <= 60)
  }
  assert.equal(RELATION_BANDS.length, 9)
  for (const band of RELATION_BANDS) {
    assert.equal(typeof band.allowDailyCare, 'boolean', `${band.id} allowDailyCare`)
    assert.ok(String(band.tone).length <= 60, `${band.id} tone ≤60`)
  }
  assert.equal(bandById('familiar').allowDailyCare, true)
  assert.equal(bandById('known').allowDailyCare, false)
  for (const k of ['ui.1264', 'ui.1265', 'ui.1266']) {
    assert.ok(MESSAGES.zh[k], `zh ${k}`)
    assert.ok(MESSAGES.en[k], `en ${k}`)
  }
  assert.equal(MESSAGES.zh['ui.1264'], '疏离')
  assert.equal(MESSAGES.zh['ui.1266'], '极度疏离')
  assert.equal(DEFAULT_WEIGHT, 50)
})

test('v2.68.0 迟滞：升级要 +margin、降级要 -margin、边界抖动稳定、margin 0 关', () => {
  // 亲近(45-64) → 很重要(65-84)：进档要 ≥65+5=70
  assert.equal(bandForWeightWithHysteresis(66, 'close', 5).id, 'close')
  assert.equal(bandForWeightWithHysteresis(69, 'close', 5).id, 'close')
  assert.equal(bandForWeightWithHysteresis(70, 'close', 5).id, 'important')
  // 降级：当前 close(min 45)，跌破 45-5=40 才落回 familiar
  assert.equal(bandForWeightWithHysteresis(41, 'close', 5).id, 'close')
  assert.equal(bandForWeightWithHysteresis(40, 'close', 5).id, 'familiar')
  // margin 0 = 关（等价直接落档）
  assert.equal(bandForWeightWithHysteresis(66, 'close', 0).id, 'important')
  assert.equal(bandForWeightWithHysteresis(40, 'close', 0).id, 'familiar')
  // 边界抖动：反复 64/66 不会在 close/important 之间抖
  let prev = 'close'
  for (const w of [66, 65, 66, 64, 66, 69]) prev = bandForWeightWithHysteresis(w, prev, 5).id
  assert.equal(prev, 'close')
  // 没有旧档 → 直接落档
  assert.equal(bandForWeightWithHysteresis(66, '', 5).id, 'important')
  assert.equal(bandForWeightWithHysteresis(66, 'no-such-band', 5).id, 'important')
  // 负分方向：当前 passing(min 0)，跌到 -3（raw distant）还在 0-5=-5 之上 → 留在 passing；-22 才降
  assert.equal(bandForWeightWithHysteresis(-3, 'passing', 5).id, 'passing')
  assert.equal(bandForWeightWithHysteresis(-22, 'passing', 5).id, 'strongly_distant')
  // margin 归一化 0..20
  assert.equal(normalizeHysteresisMargin(999), 20)
  assert.equal(normalizeHysteresisMargin(-1), 0)
  assert.equal(normalizeHysteresisMargin('abc'), 5)
})

test('v2.68.0 普通用户正向上限：非 owner 展示封顶、owner 不限、展示不改账本（无群聊投影）', (t) => {
  const settings = normalizeRelationDisplaySettings({})
  assert.equal(settings.normalStageCap, 'close')
  assert.equal(normalizeNormalStageCap('intimate'), 'important')
  assert.equal(normalizeNormalStageCap('deeply_bonded'), 'unforgettable')
  assert.equal(normalizeNormalStageCap('bogus'), 'close')
  assert.equal(normalizeNormalStageCap('familiar'), 'familiar')

  const high = { isOwner: false, weight: 95, bandKey: 'unforgettable' }
  assert.equal(displayBandForPerson(high, { settings }).id, 'close')
  assert.equal(capBandForDisplay(bandById('unforgettable'), 'close').id, 'close')
  assert.equal(capBandForDisplay(bandById('familiar'), 'close').id, 'familiar')
  assert.equal(displayBandForPerson(high, { settings: { ...settings, normalStageCap: 'important' } }).id, 'important')

  const store = freshStore(t)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', weight: 95, now: 1000 }).person
  assert.equal(p.band, 'unforgettable')
  assert.equal(p.bandKey, 'unforgettable')
  const shown = displayBandForPerson(p, { settings })
  assert.equal(shown.id, 'close')
  const ledger = getPerson(store.db, { id: p.id })
  assert.equal(ledger.weight, 95, '展示档位不写回 weight')
  assert.equal(ledger.bandKey, 'unforgettable', '展示档位不写回 band_key')
})

test('v2.68.0 owner 专属联结展示：label/tone/addressStyle/proactive 6；可配置；只影响表达', () => {
  const s = RELATION_DISPLAY_DEFAULTS
  assert.equal(s.ownerExclusiveLabel, '专属联结')
  assert.equal(s.ownerExclusiveTone, '温暖、亲近、稳定')
  assert.equal(s.ownerExclusiveProactiveLimit, 6)
  const ob = ownerExclusiveBand(s)
  assert.equal(ob.name, '专属联结')
  assert.equal(ob.tone, '温暖、亲近、稳定')
  assert.equal(ob.addressStyle, '优先使用已确认的专属称呼')
  assert.equal(ob.proactiveCareLimit, 6)
  assert.equal(ob.allowDailyCare, true)
  const custom = ownerExclusiveBand({ ownerExclusiveLabel: '专属', ownerExclusiveTone: '只对你软', ownerExclusiveProactiveLimit: 9 })
  assert.equal(custom.name, '专属')
  assert.equal(custom.tone, '只对你软')
  assert.equal(custom.proactiveCareLimit, 9)
  const owner = { isOwner: true, weight: 95, bandKey: 'unforgettable' }
  assert.equal(displayBandForPerson(owner, { settings: s }).id, 'owner_exclusive')
  assert.ok(bandToneLine(ownerExclusiveBand({ ownerExclusiveTone: 'x'.repeat(80) })).length <= 60)
})

test('v2.68.0 初始好感度 initialWeight：新卡 10→认识档/initial；weight NULL 展示回退 initialWeight；owner 不变', (t) => {
  const store = freshStore(t)
  const owner = upsertPerson(store.db, { subjectId: 'default', displayName: '我', isOwner: true }).person
  assert.equal(owner.weight, null, 'owner 仍按原逻辑（weight NULL），不写初始好感')
  assert.equal(owner.isOwner, true)
  assert.equal(displayBandForPerson(owner, { settings: {} }).id, 'owner_exclusive')

  const created = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'qq-268-1', displayName: '新人', now: 2000 })
  assert.equal(created.created, true)
  assert.equal(created.person.weight, 10, '新卡初始好感度默认 10')
  assert.equal(created.person.weightSource, 'initial')
  assert.equal(created.person.band, 'known')
  assert.equal(created.person.bandKey, 'known')
  assert.equal(displayBandForPerson(created.person, { settings: {} }).id, 'known')
  // 调用方（capture）可传 settings/env 解析后的 initialWeight；缺省回退 env 默认
  const created2 = ensurePersonForSpeaker(store.db, { subjectId: 'default', externalId: 'qq-268-2', displayName: '熟人', now: 2500, initialWeight: 30 })
  assert.equal(created2.person.weight, 30)
  assert.equal(created2.person.band, 'familiar')
  assert.equal(created2.person.bandKey, 'familiar')

  // weight NULL（auto 未算出来）→ 展示用 initialWeight（10 认识），不是 50 亲近
  const nullPerson = { isOwner: false, weight: null, bandKey: '' }
  assert.equal(displayBandForPerson(nullPerson, { settings: {} }).id, 'known')
  assert.equal(bandForWeight(null).id, 'close', 'bandForWeight(null) 仍是 DEFAULT_WEIGHT=50（不破坏旧语义）')

  // 清空手动权重回 auto：view weight=null；展示仍按 initialWeight
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', weight: 95, now: 3000 }).person
  const cleared = upsertPerson(store.db, { id: p.id, subjectId: 'default', weight: null, now: 4000 }).person
  assert.equal(cleared.weight, null)
  assert.equal(cleared.weightSource, 'auto')
  assert.equal(displayBandForPerson(cleared, { settings: {} }).id, 'known')

  // settings/env 可调
  assert.equal(resolveRelationDisplaySettings({ initialWeight: 30 }, {}).initialWeight, 30)
  assert.equal(resolveRelationDisplaySettings(null, { LIFE_RELATION_INITIAL_WEIGHT: '25' }).initialWeight, 25)
  assert.equal(resolveRelationDisplaySettings(null, {}).initialWeight, 10)
  assert.equal(displayBandForPerson(nullPerson, { settings: { initialWeight: 30 } }).id, 'familiar')
})

test('v2.68.0 settings relationDisplay + env 覆盖：归一化/写读/非法回默认', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v268-'))
  try {
    assert.equal(readUiSettings(dir).relationDisplay.normalStageCap, 'close')
    assert.equal(readUiSettings(dir).relationDisplay.initialWeight, 10)
    writeUiSettings(dir, {
      relationDisplay: { normalStageCap: 'intimate', initialWeight: 30, hysteresisMargin: 8, ownerExclusiveLabel: '专属' },
    })
    const s = readUiSettings(dir).relationDisplay
    assert.equal(s.normalStageCap, 'important')
    assert.equal(s.initialWeight, 30)
    assert.equal(s.hysteresisMargin, 8)
    assert.equal(s.ownerExclusiveLabel, '专属')
    assert.equal(s.ownerExclusiveTone, '温暖、亲近、稳定')
    assert.equal(s.ownerExclusiveProactiveLimit, 6)
    const eff = resolveRelationDisplaySettings(s, {
      LIFE_RELATION_NORMAL_STAGE_CAP: 'familiar',
      LIFE_RELATION_HYSTERESIS_MARGIN: '0',
      LIFE_RELATION_INITIAL_WEIGHT: '-5',
      LIFE_RELATION_OWNER_EXCLUSIVE_PROACTIVE_LIMIT: '3',
      LIFE_RELATION_OWNER_EXCLUSIVE_LABEL: '心尖',
    })
    assert.equal(eff.normalStageCap, 'familiar')
    assert.equal(eff.hysteresisMargin, 0)
    assert.equal(eff.initialWeight, -5)
    assert.equal(eff.ownerExclusiveProactiveLimit, 3)
    assert.equal(eff.ownerExclusiveLabel, '心尖')
    const bad = resolveRelationDisplaySettings({ normalStageCap: 'nope', hysteresisMargin: 999, initialWeight: 999 }, {})
    assert.equal(bad.normalStageCap, 'close')
    assert.equal(bad.hysteresisMargin, 20)
    assert.equal(bad.initialWeight, 100)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.68.0 schema v18：ensureV18Ddl 补 band_key 列并回填旧行（按 weight 落档，NULL→亲近），幂等', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE people (id TEXT PRIMARY KEY, subject_id TEXT, display_name TEXT, weight INTEGER, is_owner INTEGER)`)
  const ins = db.prepare('INSERT INTO people (id, subject_id, display_name, weight, is_owner) VALUES (?, ?, ?, ?, ?)')
  ins.run('p1', 'default', 'a', 70, 0)
  ins.run('p2', 'default', 'b', null, 1)
  ins.run('p3', 'default', 'c', -30, 0)
  ensureV18Ddl(db)
  const cols = db.prepare('PRAGMA table_info(people)').all().map((c) => c.name)
  assert.ok(cols.includes('band_key'))
  const got = db.prepare('SELECT id, band_key FROM people ORDER BY id').all().map((r) => r.band_key)
  assert.deepEqual(got, ['important', 'close', 'strongly_distant'])
  ensureV18Ddl(db) // 幂等：不覆盖已有值
  db.prepare("UPDATE people SET band_key = 'distant' WHERE id = 'p1'").run()
  ensureV18Ddl(db)
  assert.equal(db.prepare("SELECT band_key FROM people WHERE id = 'p1'").get().band_key, 'distant')
  db.close()
})

test('v2.68.0 band_key：upsert 按 weight 落账；auto 重算走迟滞（默认 5）后写回', (t) => {
  const store = freshStore(t)
  assert.equal(CURRENT_SCHEMA_VERSION, 19)
  assert.equal(getSchemaVersion(store.db), 19)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: 1000 }).person
  assert.equal(p.bandKey, 'known')
  const up = upsertPerson(store.db, { id: p.id, subjectId: 'default', weight: 66, now: 2000 }).person
  assert.equal(up.weightSource, 'manual')
  assert.equal(up.band, 'important')
  assert.equal(up.bandKey, 'important')

  // auto 重算：新的人（initial 10），3 天前建档，30 条提到他的 episode → raw 权重 ~26（familiar），
  // 但迟滞 margin 5 要 ≥30 才进 familiar → band_key 留在 known；margin 0 时升 familiar。
  const q = upsertPerson(store.db, { subjectId: 'default', displayName: '小满', now: Date.now() - 3 * DAY }).person
  assert.equal(q.weight, 10)
  for (let i = 0; i < 30; i += 1) store.appendEpisode({ id: `e268-${i}`, subjectId: 'default', content: `小满今天也在，第 ${i} 次` })
  const r1 = recomputePersonWeights(store, { subjectId: 'default', now: Date.now() })
  const q1 = getPerson(store.db, { id: q.id })
  assert.ok(q1.weight >= 25 && q1.weight < 30, `raw weight ${q1.weight}`)
  assert.equal(r1.ok, true)
  assert.equal(q1.bandKey, 'known', '迟滞 margin 5：不到 30 不升 familiar')
  recomputePersonWeights(store, { subjectId: 'default', now: Date.now(), hysteresisMargin: 0 })
  const q2 = getPerson(store.db, { id: q.id })
  assert.equal(q2.bandKey, 'familiar', 'margin 0 → 直接落档')
})
