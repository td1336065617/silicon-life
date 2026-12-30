/**
 * v2.40.0「心情与亲密度」：D1 关系档位 rules + D2 weight 自动算 + D3 心情 core/scene。
 * 覆盖：六档边界/字段；schema v11（people 三列 + mood_states）；四维权重 + 每日 cap + manual；
 * effective = 0.35×core + 0.65×scene；多情绪递减合成 ≤3；半衰/过期/会话隔离；pinned 档位；
 * episode-decay 的 band 倍率。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from './migrations.mjs'
import { RELATION_BANDS, bandForWeight, personBand, decayFactorForWeight, bandToneLine, DEFAULT_WEIGHT } from './people-rules.mjs'
import { computePersonWeight, recomputePersonWeights, PERSON_WEIGHT } from './people-weight.mjs'
import { upsertPerson, getPerson } from './people.mjs'
import { MOOD, recordMoodState, recordMoodFromAffect, effectiveMood, moodToneLine } from './mood.mjs'
import { buildPinnedSectionText } from './pinned-snapshot.mjs'
import { planEpisodeDecay } from './episode-decay.mjs'

const DAY = 86_400_000
const MIN = 60_000

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

test('v2.68.0 D1: 九档边界与字段（-100 极度疏离 … 85+ 刻骨）', () => {
  assert.equal(RELATION_BANDS.length, 9)
  assert.deepEqual(RELATION_BANDS.map((b) => b.id), ['deeply_distant', 'strongly_distant', 'distant', 'passing', 'known', 'familiar', 'close', 'important', 'unforgettable'])
  const bounds = [
    [-100, 'deeply_distant'], [-51, 'deeply_distant'], [-50, 'strongly_distant'], [-21, 'strongly_distant'],
    [-20, 'distant'], [-1, 'distant'], [0, 'passing'], [9, 'passing'], [10, 'known'], [24, 'known'], [25, 'familiar'], [44, 'familiar'],
    [45, 'close'], [64, 'close'], [65, 'important'], [84, 'important'], [85, 'unforgettable'], [100, 'unforgettable'],
  ]
  for (const [w, id] of bounds) assert.equal(bandForWeight(w).id, id, `weight ${w} → ${id}`)
  assert.equal(bandForWeight(null).id, 'close', 'weight 空 → 默认档（50 亲近）')
  assert.equal(bandForWeight(undefined).id, 'close')
  assert.equal(DEFAULT_WEIGHT, 50)
  assert.equal(personBand({ weight: null }).id, 'close')
  assert.equal(personBand({ weight: 90 }).id, 'unforgettable')
  for (const band of RELATION_BANDS) {
    assert.ok(String(band.tone).length <= 60, `${band.id} tone ≤60`)
    assert.ok(Array.isArray(band.address) && band.address.length > 0)
    assert.ok(band.decayFactor >= 0.25 && band.decayFactor <= 2.4, `${band.id} decayFactor 0.25–2.4`)
    assert.equal(typeof band.proactiveCareLimit, 'number')
    for (const key of ['allowPlayfulJokes', 'allowFollowup', 'allowMemoryMention', 'allowDailyCare']) assert.equal(typeof band[key], 'boolean')
  }
  assert.ok(bandToneLine(bandForWeight(50)).length <= 60)
  assert.equal(decayFactorForWeight(90), 2.4)
  assert.equal(decayFactorForWeight(0), 0.55)
})

test('v2.40.0 D2/D3: schema v11 —— people 三列 + mood_states 表', (t) => {
  const store = freshStore(t)
  assert.equal(CURRENT_SCHEMA_VERSION, 19)
  assert.equal(getSchemaVersion(store.db), 19)
  const peopleCols = store.db.prepare('PRAGMA table_info(people)').all().map((c) => c.name)
  for (const col of ['weight_source', 'weight_parts_json', 'weight_updated_at']) assert.ok(peopleCols.includes(col), `people missing ${col}`)
  const moodCols = store.db.prepare('PRAGMA table_info(mood_states)').all().map((c) => c.name)
  for (const col of ['id', 'subject_id', 'layer', 'kind', 'intensity', 'half_life_min', 'session_id', 'evidence_refs_json', 'created_at', 'updated_at', 'expires_at']) {
    assert.ok(moodCols.includes(col), `mood_states missing ${col}`)
  }
})

test('v2.40.0 D1: person view 出 band；weight 手动 → manual、清空 → auto', (t) => {
  const store = freshStore(t)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: 1000 }).person
  assert.equal(p.weight, 10, 'v2.68: 新卡初始好感度 10')
  assert.equal(p.band, 'known', 'v2.68: initial 10 → 认识档')
  const manual = upsertPerson(store.db, { id: p.id, subjectId: 'default', weight: 70, now: 2000 }).person
  assert.equal(manual.band, 'important')
  assert.equal(manual.weightSource, 'manual')
  const auto = upsertPerson(store.db, { id: p.id, subjectId: 'default', weight: null, now: 3000 }).person
  assert.equal(auto.weight, null)
  assert.equal(auto.weightSource, 'auto')
})

test('v2.40.0 D2: 四维权重自动计算（广度/深度/时间/关系）+ 重算写回 + manual 跳过', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: now - 30 * DAY }).person
  for (let i = 0; i < 5; i += 1) {
    store.db.prepare('INSERT INTO episodes (id, subject_id, kind, content, created_at, deleted) VALUES (?, ?, ?, ?, ?, 0)')
      .run(`ep-${i}`, 'default', 'event', `和阿青聊了第 ${i} 件事`, now - i * DAY)
  }
  for (let i = 0; i < 2; i += 1) {
    store.db.prepare("INSERT INTO memory_entries (id, subject_id, kind, content, content_hash, created_at, updated_at) VALUES (?, 'default', 'fact', ?, ?, ?, ?)")
      .run(`m-${i}`, `阿青喜欢第 ${i} 种口味`, `h-${i}`, now, now)
  }
  const calc = computePersonWeight(store.db, { subjectId: 'default', person: p, now })
  assert.equal(calc.parts.breadth, 5, '5/25 个 episode → 5 分')
  assert.equal(calc.parts.depth, 7, '2/10 条记忆 → 7 分')
  assert.ok(calc.parts.time > 0 && calc.parts.time <= PERSON_WEIGHT.timeMax)
  assert.equal(calc.parts.bond, 0)
  assert.equal(calc.weight, Math.round(calc.parts.breadth + calc.parts.depth + calc.parts.time + calc.parts.bond))

  const r1 = recomputePersonWeights(store, { subjectId: 'default', now })
  assert.equal(r1.updated, 1)
  const after = getPerson(store.db, { id: p.id, subjectId: 'default' })
  assert.equal(after.weight, calc.weight)
  assert.equal(after.weightSource, 'auto')
  assert.ok(after.weightParts && after.weightParts.breadth === 5)
  assert.equal(after.weightUpdatedAt, now)

  // 同一天再算：加了一堆 episode 也不许跳超过 ±1.5（整数封顶 → 最多 +1）
  for (let i = 10; i < 30; i += 1) {
    store.db.prepare('INSERT INTO episodes (id, subject_id, kind, content, created_at, deleted) VALUES (?, ?, ?, ?, ?, 0)')
      .run(`ep-${i}`, 'default', 'event', `又是阿青 ${i}`, now)
  }
  const r2 = recomputePersonWeights(store, { subjectId: 'default', now: now + 60_000 })
  assert.ok(r2.results[0].weight <= after.weight + 1.5, '每日净变动 ≤1.5')
  assert.ok(r2.results[0].weight >= after.weight - 1.5)

  // 手动覆写：recompute 跳过 manual
  upsertPerson(store.db, { id: p.id, subjectId: 'default', weight: 66, now: now + 2 * DAY })
  const r3 = recomputePersonWeights(store, { subjectId: 'default', now: now + 2 * DAY })
  assert.equal(r3.updated, 0, 'manual 不参与重算')
  assert.equal(getPerson(store.db, { id: p.id, subjectId: 'default' }).weight, 66)
})

test('v2.69.0 D2: 自然回落三段式（宽限 3 天；4–7 天 -1/天；8–14 天 -2/天；15 天起 -3/天）', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: now - 200 * DAY }).person
  store.db.prepare('INSERT INTO episodes (id, subject_id, kind, content, created_at, deleted) VALUES (?, ?, ?, ?, ?, 0)')
    .run('ep-old', 'default', 'event', '阿青很久以前的事', now - 100 * DAY)
  store.db.prepare("INSERT INTO memory_entries (id, subject_id, kind, content, content_hash, created_at, updated_at) VALUES ('m1','default','fact','阿青的口味', 'h1', ?, ?)")
    .run(now - 100 * DAY, now - 100 * DAY)
  const calc = computePersonWeight(store.db, { subjectId: 'default', person: p, now })
  // v2.69.0：自然回落三段式（替换 v2.40 的 ≤15% 折扣）；落到 0 为止，不穿到负分。
  assert.ok(calc.idleDecayPoints > 0, `idleDecayPoints=${calc.idleDecayPoints}`)
  assert.ok(calc.idleDiscount > 0 && calc.idleDiscount <= 1, `idleDiscount=${calc.idleDiscount}`)
  assert.ok(calc.weight >= 0, '自然回落不穿到负分')
})

test('v2.40.0 D3: 心情分成 core/scene —— effective=0.35×core+0.65×scene；半衰；具名≤3；会话隔离；过期', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'warmth', intensity: 0.8, now })
  let eff = effectiveMood(store.db, { subjectId: 'default', now })
  assert.ok(Math.abs(eff.intensity - 0.8 * 0.35 * MOOD.composeGain) < 0.01, '只有 core → 0.35 权重')
  assert.equal(eff.kind, 'warmth')

  recordMoodState(store.db, { subjectId: 'default', layer: 'scene', kind: 'warmth', intensity: 0.8, sessionId: 's1', now })
  eff = effectiveMood(store.db, { subjectId: 'default', sessionId: 's1', now })
  assert.ok(Math.abs(eff.intensity - 0.8 * 0.9) < 0.01, '0.35×0.8 + 0.65×0.8 = 0.8，×0.9 递减系数')
  assert.ok(moodToneLine({ db: store.db, subjectId: 'default', sessionId: 's1', now })?.text, '有活心情 → 有 tone 行')

  // 别的会话看不到 s1 的 scene（只剩 core：0.8×0.35×0.9 = 0.252 → 低于 minIntensity 0.3 → 无 tone）
  const other = effectiveMood(store.db, { subjectId: 'default', sessionId: 's2', now })
  assert.ok(other.intensity < 0.3)
  assert.equal(moodToneLine({ db: store.db, subjectId: 'default', sessionId: 's2', now }), null)

  // 半衰：scene 30min、core 120min
  const half = effectiveMood(store.db, { subjectId: 'default', sessionId: 's1', now: now + 30 * MIN })
  assert.ok(half.layers.scene < 0.8 && half.layers.scene > 0.3, 'scene 30min 砍半')
  const later = effectiveMood(store.db, { subjectId: 'default', sessionId: 's1', now: now + 120 * MIN })
  assert.ok(later.layers.core < 0.5, 'core 120min 砍半')

  // 过期：8 小时后 scene 行 expires_at 已过
  const expired = effectiveMood(store.db, { subjectId: 'default', sessionId: 's1', now: now + 10 * 3_600_000 })
  assert.equal(expired.intensity, 0)
})

test('v2.40.0 D3: 多情绪递减合成、同时具名 ≤3', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  for (const kind of ['warmth', 'frustration', 'worry', 'relief', 'uncertain']) {
    recordMoodState(store.db, { subjectId: 'default', layer: 'scene', kind, intensity: 0.6, sessionId: 's1', now })
  }
  const eff = effectiveMood(store.db, { subjectId: 'default', sessionId: 's1', now })
  assert.equal(eff.kinds.length, 3, '最多具名 3 条')
  assert.equal(eff.kind, eff.kinds[0].kind)
  // 递减合成：0.6×0.9 + (1-0.54)×0.6×0.9 + (1-0.7884)×0.6×0.9 ≈ 0.832
  assert.ok(eff.intensity > 0.6 && eff.intensity < 0.9, `递减合成 ${eff.intensity}`)
})

test('v2.40.0 D3: recordMoodFromAffect 一次写 core + scene', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const r = recordMoodFromAffect(store, { subjectId: 'default', kind: 'worry', intensity: 0.5, sessionId: 's9', now })
  assert.ok(r.core && r.scene)
  const rows = store.db.prepare('SELECT layer, kind, half_life_min, session_id FROM mood_states ORDER BY layer').all()
  assert.equal(rows.length, 2)
  const byLayer = Object.fromEntries(rows.map((row) => [row.layer, row]))
  assert.equal(byLayer.core.half_life_min, 120)
  assert.equal(byLayer.scene.half_life_min, 30)
  assert.equal(byLayer.scene.session_id, 's9')
  assert.equal(byLayer.core.session_id, null)
})

test('v2.69.1 D1: pinned 置顶块的 owner 行走展示档位「专属联结」（weight 高/空都一样）', () => {
  const text = buildPinnedSectionText({ entries: [], owner: { displayName: '用户', alias: '用户', relation: '主人', weight: 90 } })
  assert.ok(text.includes('此刻关系档位：专属联结'), text)
  assert.ok(text.includes('每天主动关心 ≤6 条'), text)
  assert.ok(!text.includes('刻骨'), 'owner 不再显示旧档位「刻骨」')
  const dflt = buildPinnedSectionText({ entries: [], owner: { displayName: '用户', weight: null } })
  assert.ok(dflt.includes('此刻关系档位：专属联结'), dflt)
})

test('v2.69.1 D2: episode-decay 的 owner 倍率走专属联结 2.4（不再按 weight 落旧档）', (t) => {
  const now = 1_800_000_000_000
  const make = (t2, weight) => {
    const store = new LifeStore(':memory:')
    t2.after(() => store.close())
    store.addSubject('default', 'test')
    store.db.prepare('INSERT INTO episodes (id, subject_id, kind, content, created_at, deleted) VALUES (?, ?, ?, ?, ?, 0)')
      .run('ep-old', 'default', 'event', '很久以前的事', now - 20 * DAY)
    if (weight !== null) upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, weight, now })
    return store
  }
  // 无 owner → 倍率 1 → 20 天 < 30 天 → 不 eligible
  const noOwner = make(t, null)
  assert.equal(planEpisodeDecay(noOwner.db, { subjectId: 'default', now, days: 30 }).counts.eligible, 0)
  // v2.69.1：owner 一律走展示档位「专属联结」→ ×2.4（低 weight 不再掉到 1.2/0.55）。
  const light = make(t, 0)
  const planLight = planEpisodeDecay(light.db, { subjectId: 'default', now, days: 30 })
  assert.equal(planLight.decayFactor, 2.4)
  assert.equal(planLight.counts.eligible, 0)
  // owner 刻骨 90 → ×2.4 → 72 天 → 20 天仍是 recent
  const heavy = make(t, 90)
  const planHeavy = planEpisodeDecay(heavy.db, { subjectId: 'default', now, days: 30 })
  assert.equal(planHeavy.decayFactor, 2.4)
  assert.equal(planHeavy.counts.eligible, 0)
})
