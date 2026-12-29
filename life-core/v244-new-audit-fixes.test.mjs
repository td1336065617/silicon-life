/**
 * v2.44.0 新模块审计修复（《硅基生命-独立审计-新模块-2026-12-29.md》）回归测试：
 * P1-1 实体信号读 hybrid 行的 content；P1-2 now=null 不再当 0；P1-3 导出/导入
 * relationship_events + affect_markers.target；P1-4 people 导入 subjectTombstoned；
 * P2-1 usage 半衰 180 可达；P2-3 mood 阈值常量；P2-4 subject 过滤；P2-6 owner 冲突计数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { createEntity } from './graph.mjs'
import { upsertPerson, getOwner } from './people.mjs'
import { recordRelationshipEvent, positiveRelationshipEventCount } from './relationship-events.mjs'
import { computePersonWeight } from './people-weight.mjs'
import { usageHalfLifeDays, USAGE_DECAY } from './usage-decay.mjs'
import { MOOD, recordMoodState, effectiveMood } from './mood.mjs'
import { collectEpisodeUsage } from './episode-decay.mjs'
import { episodeEmotionIntensity } from './emotion-memory.mjs'
import { ensureRecallTraceSchema } from './recall-trace.mjs'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function freshStore(t) {
  const store = new LifeStore(':memory:', { backup: false })
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

function mappingEmbedder(mapText, { model = 'fake', dim = 4 } = {}) {
  const vec = (text) => Float32Array.from(mapText(String(text)))
  return {
    model, dim, timeoutMs: 50,
    async embed(texts) { return texts.map((text) => vec(text)) },
    async embedOne(text) { return vec(text) },
  }
}

function entry(id, content, extra = {}) {
  return {
    id, subjectId: 'default', kind: 'fact', content,
    derivation: 'direct', injectable: 1, status: 'active',
    confidence: 0.9, importance: 0.5, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-proj' }, { type: 'candidate', id: 'c1' }]),
    source_envelope_id: null, version: 1,
    created_at: NOW - 20 * DAY, updated_at: NOW - 20 * DAY,
    ...extra,
  }
}

function hybridSetup(t) {
  const store = freshStore(t)
  store.appendEpisode({ id: 'ep-proj', subjectId: 'default', content: '小林在忙青禾项目', createdAt: NOW - 10 * DAY, role: 'user' })
  createEntity(store, {
    subjectId: 'default', type: 'person', canonicalName: '小林', aliases: ['林工'],
    status: 'confirmed', actor: 'owner', now: NOW - 30 * DAY,
  })
  store.insertMemoryEntry(entry('me-xiaolin', '小林和青禾项目有关，最近在忙'))
  store.insertMemoryEntry(entry('me-decoy', '最近在忙什么项目，忙着学吉他'))
  const embedder = mappingEmbedder(() => [1, 0, 0, 0])
  const core = new LifeCore(store, DeterministicModel, { embedder, recallDeadlineMs: 1000, now: () => NOW })
  return { store, core }
}

test('v2.44.0 P1-1: hybrid 路径实体信号生效（行无顶层 content，读 ftsHit/vecHit.content）', async (t) => {
  const { core } = hybridSetup(t)
  const hits = await core.recall('小林在忙什么项目', { budget: 3, timeWindow: false, now: NOW })
  const hit = hits.find((item) => item.id === 'me-xiaolin')
  assert.ok(hit, 'memory_entry hit present in hybrid path')
  assert.deepEqual(hit.entityHits, ['小林'])
  assert.ok(Number(hit.entityScore) > 0)
})

test('v2.44.0 P1-2: hybrid 不传 now 时按 started 走时间窗（不再 scoringNow=0 全滤掉）', async (t) => {
  const { core } = hybridSetup(t)
  const hits = await core.recall('小林在忙什么项目', { budget: 3 })
  assert.ok(hits.some((item) => item.id === 'me-xiaolin'), 'memory_entry must not be filtered as not_yet_valid')
})

test('v2.44.0 P1-3: export→import 保留 relationship_events、affect_markers.target，bond 不回退', (t) => {
  const a = freshStore(t)
  const person = upsertPerson(a.db, {
    subjectId: 'default', displayName: '用户', externalId: '1000000002', alias: '用户',
    relation: '主人', isOwner: true, now: NOW - DAY,
  }).person
  recordRelationshipEvent(a.db, { subjectId: 'default', personId: person.id, kind: 'thanks', evidenceRef: 'episode:ep-1', source: 'ui', now: NOW - DAY })
  a.addAffectMarker({ id: 'am-1', subjectId: 'default', kind: 'warmth', intensity: 0.5, evidenceRefs: ['episode:ep-1'], target: 'bot', createdAt: NOW - DAY, expiresAt: NOW + DAY })
  const exported = a.exportSubject('default')
  assert.equal(exported.relationshipEvents.length, 1)
  assert.equal(exported.affectMarkers[0].target, 'bot')

  const b = freshStore(t)
  const result = b.importSubject(exported)
  assert.equal(result.relationshipEvents, 1)
  assert.equal(result.affectMarkers, 1)
  const ev = b.db.prepare('SELECT * FROM relationship_events').get()
  assert.equal(ev.kind, 'thanks')
  assert.equal(ev.delta, 2)
  assert.equal(ev.person_id, person.id)
  const am = b.db.prepare("SELECT target FROM affect_markers WHERE id = 'am-1'").get()
  assert.equal(am.target, 'bot')
  const owner = getOwner(b.db, { subjectId: 'default' })
  assert.equal(positiveRelationshipEventCount(b.db, { subjectId: 'default', personId: owner.id }), 1)
  const calc = computePersonWeight(b.db, { subjectId: 'default', person: owner, now: NOW })
  assert.ok(calc.parts.bond > 0, 'bond must not fall back to 0 after import')
})

test('v2.44.0 P1-4: importSubject people 段过 subjectTombstoned（subject 墓碑后不复活 people）', (t) => {
  const a = freshStore(t)
  upsertPerson(a.db, { subjectId: 'default', displayName: '用户', externalId: '1000000003', isOwner: true, now: NOW - DAY })
  const out = a.exportSubject('default')
  const b = freshStore(t)
  const r = b.importSubject(out, { tombstones: ['subject:default'] })
  assert.equal(r.people, 0)
  assert.ok(r.skippedV11.people >= 1)
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM people').get().n, 0)
})

test('v2.44.0 P2-1: usage 半衰 180 天封顶可达（全部 bonus 拉满 = 180）', () => {
  const row = { recall_count: 99, unique_query_count: 99, usage_score: 1, last_recalled_at: NOW - DAY }
  assert.equal(usageHalfLifeDays(row, { now: NOW }), USAGE_DECAY.maxHalfLifeDays)
  assert.equal(USAGE_DECAY.maxHalfLifeDays, 180)
})

test('v2.44.0 P2-3: mood 阈值拆开 —— namedMinIntensity 0.15 / tone minIntensity 0.3', (t) => {
  assert.equal(MOOD.namedMinIntensity, 0.15)
  assert.equal(MOOD.minIntensity, 0.3)
  const store = freshStore(t)
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'warmth', intensity: 0.5, now: NOW })
  recordMoodState(store.db, { subjectId: 'default', layer: 'core', kind: 'worry', intensity: 0.2, now: NOW })
  const eff = effectiveMood(store.db, { subjectId: 'default', now: NOW })
  assert.ok(eff.kinds.some((item) => item.kind === 'warmth'), '0.5×0.35=0.175 ≥ 0.15 → 收录')
  assert.ok(!eff.kinds.some((item) => item.kind === 'worry'), '0.2×0.35=0.07 < 0.15 → 不收录')
})

test('v2.44.0 P2-4: collectEpisodeUsage / episodeEmotionIntensity 按 subject 过滤', (t) => {
  const store = freshStore(t)
  ensureRecallTraceSchema(store)
  store.appendEpisode({ id: 'ep-a', subjectId: 'default', content: 'A', createdAt: NOW - DAY, role: 'user', sessionId: 'sa', seq: 1 })
  store.appendEpisode({ id: 'ep-b', subjectId: 'other', content: 'B', createdAt: NOW - DAY, role: 'user', sessionId: 'sb', seq: 1 })
  const insertTrace = store.db.prepare(`INSERT INTO recall_traces
    (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at, subject_id, trace_json)
    VALUES (?, 's', 't', '[]', '[]', ?, ?, 'ok', 3, 10, ?, ?, NULL)`)
  insertTrace.run('tr-a', JSON.stringify(['ep-a']), JSON.stringify(['ep-a']), NOW - DAY, 'default')
  insertTrace.run('tr-b', JSON.stringify(['ep-b']), JSON.stringify(['ep-b']), NOW - DAY, 'other')
  const usage = collectEpisodeUsage(store.db, 'default')
  assert.ok(usage.has('ep-a'))
  assert.ok(!usage.has('ep-b'), 'other subject usage must not leak')

  store.addAffectMarker({ id: 'am-other', subjectId: 'other', kind: 'warmth', intensity: 0.9, evidenceRefs: ['episode:ep-a'], createdAt: NOW, expiresAt: NOW + DAY })
  assert.equal(episodeEmotionIntensity(store.db, 'ep-a', { subjectId: 'default' }), null)
  assert.equal(episodeEmotionIntensity(store.db, 'ep-a', { subjectId: 'other' }), 0.9)
})

test('v2.44.0 P2-6: people 导入撞已有 owner → 计入 skippedV11.peopleConflict（不静默）', (t) => {
  const a = freshStore(t)
  upsertPerson(a.db, { subjectId: 'default', displayName: '新主人', externalId: '1000000004', isOwner: true, now: NOW - DAY })
  const out = a.exportSubject('default')
  const b = freshStore(t)
  upsertPerson(b.db, { subjectId: 'default', displayName: '旧主人', externalId: '1000000005', isOwner: true, now: NOW - DAY })
  const r = b.importSubject(out)
  assert.equal(r.people, 0)
  assert.equal(r.skippedV11.peopleConflict, 1)
})
