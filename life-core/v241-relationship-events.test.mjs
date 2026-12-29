/**
 * v2.41.0「D4 关系事件账本 + 归因 / D5 情绪→记忆权重（默认关）」。
 * 覆盖：schema v12；六类事件识别（真骂/玩笑）；去重 + 每日 cap；列表/计数；
 * sentiment 扫描记事件 + affect target 归因；weight bond 用事件；D5 开关/因子/衰减；
 * 3210 关系轨迹卡 + /api/relationship-events。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from './migrations.mjs'
import {
  RELATIONSHIP_EVENT_RULES, detectRelationshipEvent, inferAffectTarget,
  recordRelationshipEvent, listRelationshipEvents, relationshipEventsDaySum, positiveRelationshipEventCount, localDayKey,
} from './relationship-events.mjs'
import { computePersonWeight } from './people-weight.mjs'
import { upsertPerson } from './people.mjs'
import { sentimentHandler } from './process-sentiment.mjs'
import {
  EMOTION_MEMORY, normalizeEmotionMemoryBoost, resolveEmotionMemoryBoost, episodeEmotionIntensity, emotionMemoryFactor,
} from './emotion-memory.mjs'
import { planEpisodeDecay } from './episode-decay.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

test('v2.41.0 schema v12: relationship_events 表 + affect_markers.target', (t) => {
  const store = freshStore(t)
  assert.equal(CURRENT_SCHEMA_VERSION, 12)
  assert.equal(getSchemaVersion(store.db), 12)
  const cols = store.db.prepare('PRAGMA table_info(relationship_events)').all().map((c) => c.name)
  for (const col of ['id', 'subject_id', 'person_id', 'kind', 'delta', 'evidence_ref', 'day', 'source', 'created_at', 'updated_at']) {
    assert.ok(cols.includes(col), `relationship_events missing ${col}`)
  }
  const amCols = store.db.prepare('PRAGMA table_info(affect_markers)').all().map((c) => c.name)
  assert.ok(amCols.includes('target'), 'affect_markers missing target')
})

test('v2.41.0 D4: 六类事件规则 + 真骂/玩笑 + 归因', () => {
  assert.equal(detectRelationshipEvent('谢谢你，辛苦了').kind, 'thanks')
  assert.equal(detectRelationshipEvent('对不起，我错了').kind, 'apology')
  assert.equal(detectRelationshipEvent('我跟你说个事').kind, 'share_self')
  assert.equal(detectRelationshipEvent('我回来了').kind, 'return_next_day')
  assert.equal(detectRelationshipEvent('你个傻逼').kind, 'insult_real')
  assert.equal(detectRelationshipEvent('你个傻逼哈哈哈开玩笑的').kind, 'insult_joke')
  assert.equal(detectRelationshipEvent('今天天气不错'), null)
  assert.equal(RELATIONSHIP_EVENT_RULES.dailyCap, 6)
  assert.equal(inferAffectTarget('你怎么又这样'), 'bot')
  assert.equal(inferAffectTarget('他说他不想去'), 'other')
  assert.equal(inferAffectTarget('我有点烦'), 'self')
  assert.equal(inferAffectTarget('今天下雨'), null)
})

test('v2.41.0 D4: 去重 + 每天 cap（+6）+ 跨天重置 + 列表', (t) => {
  const store = freshStore(t)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: NOW }).person
  const day = localDayKey(NOW)
  const base = { subjectId: 'default', personId: p.id, kind: 'thanks', source: 'process:sentiment', now: NOW }

  const r1 = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:e1' })
  assert.equal(r1.ok, true)
  assert.equal(r1.inserted, true)
  assert.equal(r1.event.delta, 2)
  const r2 = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:e1' })
  assert.equal(r2.inserted, false, '同一件事只记一次')

  const r3 = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:e2' })
  assert.equal(r3.event.delta, 2)
  const r4 = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:e3' })
  assert.equal(r4.event.delta, 2)
  const r5 = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:e4' })
  assert.equal(r5.capped, true, '当天到上限 → 封顶')
  assert.equal(r5.event.delta, 0)

  assert.equal(relationshipEventsDaySum(store.db, { subjectId: 'default', personId: p.id, day }).sum, 6)
  assert.ok(listRelationshipEvents(store.db, { subjectId: 'default', personId: p.id }).length >= 4)

  const r6 = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:e5', now: NOW + DAY })
  assert.equal(r6.inserted, true)
  assert.equal(r6.event.delta, 2, '换一天重新算')
  assert.equal(positiveRelationshipEventCount(store.db, { subjectId: 'default', personId: p.id }), 4)
})

test('v2.41.0 D4: 负向（真骂）也受 cap；玩笑 delta 0', (t) => {
  const store = freshStore(t)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: NOW }).person
  const base = { subjectId: 'default', personId: p.id, kind: 'insult_real', source: 'process:sentiment', now: NOW }
  const a = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:i1' })
  assert.equal(a.event.delta, -4)
  const b = recordRelationshipEvent(store, { ...base, evidenceRef: 'episode:i2' })
  assert.equal(b.capped, true)
  assert.equal(b.event.delta, -2, '封顶到 −6')
  const joke = recordRelationshipEvent(store, { subjectId: 'default', personId: p.id, kind: 'insult_joke', evidenceRef: 'episode:j1', now: NOW })
  assert.equal(joke.event.delta, 0)
})

test('v2.41.0 D4: sentiment 扫描记事件 + affect target 归因', (t) => {
  const store = freshStore(t)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, now: NOW - 1000 }).person
  store.appendEpisode({
    id: 'ep-1', subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user',
    content: '谢谢你，辛苦了，真的帮了大忙', createdAt: NOW - 1000, sourceId: null,
  })
  const plan = sentimentHandler.plan({ store, subjectId: 'default', items: [], cursor: { created_at: NOW - 2000, id: '', correction_at: 0 }, now: NOW })
  const op = Array.isArray(plan.ops) ? plan.ops.find((o) => o.op === 'record_relationship_event') : null
  assert.ok(op, 'plan 里有关系事件 op')
  assert.equal(op.kind, 'thanks')
  assert.ok(plan.receipt.relationEvents >= 1)
  for (const o of plan.ops) sentimentHandler.apply({ store, subjectId: 'default', op: o, now: NOW })
  const rows = store.db.prepare('SELECT * FROM relationship_events').all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].person_id, p.id)
  assert.equal(rows[0].kind, 'thanks')
  assert.equal(rows[0].evidence_ref, 'episode:ep-1')
  const marker = store.db.prepare('SELECT target FROM affect_markers LIMIT 1').get()
  assert.ok(marker, '应有 affect marker')
  assert.equal(marker.target, 'bot', '「你」→ 针对它')
})

test('v2.41.0 D4: weight 的 bond 20 用关系事件正向计数', (t) => {
  const store = freshStore(t)
  const p = upsertPerson(store.db, { subjectId: 'default', displayName: '阿青', now: NOW }).person
  for (let i = 0; i < 5; i += 1) {
    // 每天只记 1 条（每天 cap +6，同天多条会被封顶）→ 跨 5 天各 1 条正向事件。
    recordRelationshipEvent(store, { subjectId: 'default', personId: p.id, kind: 'thanks', evidenceRef: `episode:b${i}`, now: NOW - i * DAY })
  }
  const calc = computePersonWeight(store.db, { subjectId: 'default', person: p, now: NOW })
  assert.equal(calc.parts.bond, 10, '5/10 正向事件 → 10 分')
})

test('v2.41.0 D5（v2.44 更正方向）: 开关默认关；env 优先于 settings；因子 1 + 0.45×强度（放大保留期）', () => {
  assert.equal(resolveEmotionMemoryBoost(null, {}), false)
  assert.equal(resolveEmotionMemoryBoost({ emotionMemoryBoost: true }, {}), true)
  assert.equal(resolveEmotionMemoryBoost(null, { [EMOTION_MEMORY.envKey]: '1' }), true)
  assert.equal(resolveEmotionMemoryBoost({ emotionMemoryBoost: true }, { [EMOTION_MEMORY.envKey]: '0' }), false)
  assert.equal(normalizeEmotionMemoryBoost('on'), true)
  assert.equal(normalizeEmotionMemoryBoost('off'), false)
  assert.equal(emotionMemoryFactor(null), 1)
  assert.equal(emotionMemoryFactor(0), 1)
  assert.equal(emotionMemoryFactor(1), 1.45)
  assert.equal(emotionMemoryFactor(0.5), 1.225)
})

test('v2.41.0 D5（v2.44 更正方向）: episode-decay 关时不变、开时放大有情绪 episode 的保留期', (t) => {
  const store = freshStore(t)
  const older = NOW - 31 * DAY
  for (const id of ['e-emo', 'e-emo-full', 'e-plain']) {
    store.appendEpisode({ id, subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user', content: `话题 ${id}`, createdAt: older, sourceId: null })
  }
  store.addAffectMarker({ id: 'am-emo', subjectId: 'default', kind: 'warmth', intensity: 0.35, causeSummary: 'x', evidenceRefs: ['episode:e-emo'], createdAt: older, expiresAt: older + DAY })
  store.addAffectMarker({ id: 'am-full', subjectId: 'default', kind: 'warmth', intensity: 1, causeSummary: 'x', evidenceRefs: ['episode:e-emo-full'], createdAt: older, expiresAt: older + DAY })

  assert.equal(episodeEmotionIntensity(store.db, 'e-emo'), 0.35)
  assert.equal(episodeEmotionIntensity(store.db, 'e-plain'), null)

  const off = planEpisodeDecay(store.db, { subjectId: 'default', now: NOW })
  assert.equal(off.emotionBoost, false)
  assert.equal(off.counts.eligible, 3, '关着：31 天 > 30 天，全部都 eligible')
  assert.equal(off.counts.emotionBoosted, 0)

  const on = planEpisodeDecay(store.db, { subjectId: 'default', now: NOW, emotionBoost: true })
  assert.equal(on.emotionBoost, true)
  assert.equal(on.counts.emotionBoosted, 2)
  assert.deepEqual(on.ids, ['e-plain'], '没情绪的 episode 不变；有情绪的保留期放大后不 eligible')
  assert.ok(!on.ids.includes('e-emo'), '0.35 强度 → 保留期 ×1.1575 → 34.7 天 > 31 天 → 仍在')
  assert.ok(!on.ids.includes('e-emo-full'), '强度 1 → 因子 1.45 → 43.5 天 → 仍在')
})

test('v2.41.0 UI: 关系轨迹卡 + /api/relationship-events', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-relev-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.ensureIdentityContract('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const UI_TOKEN = 'ui-relev-test-token-2026'
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  t.after(() => { server.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })

  const page = await call('/')
  assert.equal(page.status, 200)
  assert.match(page.text, /card-relationship-events/)
  assert.match(page.text, /relationshipEventsList/)

  const created = await call('/api/people', { method: 'POST', body: { externalId: '10001', displayName: '阿青' } })
  assert.equal(created.json.ok, true)
  const personId = created.json.person.id
  const posted = await call('/api/relationship-events', { method: 'POST', body: { personId, kind: 'thanks' } })
  assert.equal(posted.status, 200)
  assert.equal(posted.json.ok, true)
  assert.equal(posted.json.event.kind, 'thanks')
  assert.equal(posted.json.event.delta, 2)

  // v2.44.0 审计 P2-5: 客户端传的 delta / evidenceRef 不被采用（服务端按 kind 算）。
  const forged = await call('/api/relationship-events', { method: 'POST', body: { personId, kind: 'thanks', delta: 5, evidenceRef: 'forged-ref' } })
  assert.equal(forged.status, 200)
  assert.equal(forged.json.event.delta, 2, 'delta computed from kind')
  assert.ok(String(forged.json.event.evidenceRef).startsWith('manual:'), 'evidenceRef generated server-side')

  const listed = await call('/api/relationship-events')
  assert.equal(listed.json.ok, true)
  assert.equal(listed.json.events.length, 2)
  assert.equal(listed.json.events[0].personId, personId)
  assert.ok(Array.isArray(listed.json.people) && listed.json.people.length === 1)

  const bad = await call('/api/relationship-events', { method: 'POST', body: { personId, kind: 'nope' } })
  assert.equal(bad.status, 400)
  const noPerson = await call('/api/relationship-events', { method: 'POST', body: { personId: '', kind: 'thanks' } })
  assert.equal(noPerson.status, 400)
})
