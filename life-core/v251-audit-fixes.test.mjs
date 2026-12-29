/**
 * v2.51.0 — 修 v2.43–v2.48 独立审计（task-108）：
 *   P1-1 权重重算不再刷 updated_at（4b3 → 4b5 同跑时遗忘能触发）
 *   P2-1「有记忆 → 保留」按名字/别名匹配活跃 memory_entries 内容（不再只靠恒 0 的 evidence_refs）
 *   P2-2 手动编辑刷新锚点（last_seen_at）→ 刚改完的卡不会被忘
 *   P2-3 v13 → v14 重建 entities 表的迁移回归锁（数据/别名/关系保留、thing 可写、幂等、导出导入往返）
 *   P2-4/8 /api/self-relations 与 /api/graph 真端点 + token 门；待确认徽章不在 confirmed 分支渲染
 *   P2-6 物品卡匹配最少 2 字（1 字不误连）
 *   P2-7 capture 建档失败留痕 + sessionSpeakers 清理（源码断言）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'
import { recomputePersonWeights } from './people-weight.mjs'
import { prunePeople, upsertPerson } from './people.mjs'
import { buildSelfRelations } from './self-relations.mjs'

const DAY = 24 * 3600 * 1000
const UI_TOKEN = 'ui-v251-audit-test-token'
const HERE = fileURLToPath(new URL('.', import.meta.url))
let seq = 0

function freshStore(t) {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  t.after(() => store.close())
  return store
}

function addPerson(store, {
  name = '路人', weight = null, weightSource = 'auto', isOwner = 0, alias = null,
  createdAt = null, updatedAt = null, lastSeenAt = null,
} = {}) {
  const id = `person:v251-${++seq}`
  const now = Date.now()
  store.db.prepare(`INSERT INTO people
    (id, subject_id, external_id, display_name, alias, relation, weight, note, static_note, dynamic_note,
     is_owner, weight_source, weight_updated_at, created_at, updated_at, last_seen_at)
    VALUES (?, 'default', NULL, ?, ?, NULL, ?, NULL, NULL, NULL, ?, ?, NULL, ?, ?, ?)`)
    .run(id, name, alias, weight, isOwner, weightSource,
      createdAt ?? now, updatedAt ?? createdAt ?? now, lastSeenAt)
  return id
}

function addActiveMemory(store, { id, content, now }) {
  store.db.prepare(`INSERT INTO memory_entries
    (id, subject_id, kind, content, content_hash, status, evidence_refs_json, created_at, updated_at)
    VALUES (?, 'default', 'fact', ?, ?, 'active', '[]', ?, ?)`)
    .run(id, content, `h-${id}`, now, now)
}

function addThing(store, { id, name, now }) {
  store.db.prepare(`INSERT INTO entities (id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
    VALUES (?, 'default', 'thing', ?, 'confirmed', NULL, ?, ?)`).run(id, name, now, now)
}

test('v2.51.0 P1-1: 4b3 权重重算不刷 updated_at，紧接着的 4b5 能忘掉久未见（last_seen NULL）的 auto 卡', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const old = now - 200 * DAY
  const autoId = addPerson(store, { name: '老路人', weight: null, weightSource: 'auto', createdAt: old, updatedAt: old, lastSeenAt: null })
  const manualId = addPerson(store, { name: '手动老卡', weight: 5, weightSource: 'manual', createdAt: old, updatedAt: old, lastSeenAt: null })

  // 4b3
  const recomputed = recomputePersonWeights(store, { subjectId: 'default', now })
  assert.ok(recomputed.updated >= 1)
  const autoRow = store.db.prepare('SELECT weight, updated_at, weight_updated_at FROM people WHERE id = ?').get(autoId)
  assert.ok(autoRow.weight < 25, `auto 卡 200 天应算到低档（<25），实得 ${autoRow.weight}`)
  assert.equal(autoRow.updated_at, old, 'recomputePersonWeights 不能刷 updated_at（否则 4b5 永远看到「刚见过」）')
  assert.equal(autoRow.weight_updated_at, now, '重算只写 weight_updated_at')

  // 4b5（同一次 sleep、同一个 now）
  const res = prunePeople(store.db, { subjectId: 'default', now })
  const ids = res.forgotten.map((p) => p.id).sort()
  assert.deepEqual(ids, [autoId, manualId].sort(), 'auto 老卡和 manual 低分老卡都要被忘掉')
  assert.equal(res.pruned, 2)
})

test('v2.51.0 P2-2: 手动编辑（upsertPerson）刷新 updated_at → 刚改过的老卡不会被忘', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const old = now - 200 * DAY
  const id = addPerson(store, { name: '旧联系人', weight: 5, weightSource: 'manual', createdAt: old, updatedAt: old, lastSeenAt: old })

  const edited = upsertPerson(store.db, { id, subjectId: 'default', displayName: '旧联系人改', now })
  assert.equal(edited.ok, true)

  const res = prunePeople(store.db, { subjectId: 'default', now })
  assert.equal(res.pruned, 0, '刚手动改过的卡（无备注也算有更新）不应被忘')
  // 编辑后再过 100 天 → 锚点还是这次编辑 → 该忘了
  const later = prunePeople(store.db, { subjectId: 'default', now: now + 100 * DAY })
  assert.equal(later.pruned, 1)
})

test('v2.51.0 P2-1: 名字/别名出现在活跃 memory_entries 内容里 → 低分久未见也保留（不靠 evidence_refs）', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  const old = now - 200 * DAY
  const mentioned = addPerson(store, { name: '小林', weight: 5, createdAt: old, updatedAt: old, lastSeenAt: old })
  const aliased = addPerson(store, { name: '周某', alias: '小周', weight: 5, createdAt: old, updatedAt: old, lastSeenAt: old })
  const forgotten = addPerson(store, { name: '无人提起', weight: 5, createdAt: old, updatedAt: old, lastSeenAt: old })
  addActiveMemory(store, { id: 'me:v251:1', content: '小林喜欢钓鱼', now })
  addActiveMemory(store, { id: 'me:v251:2', content: '小周昨天来了', now })
  // 已失效（expired）的记忆不算 → 用词不命中，确认链接过滤真的在查 active
  store.db.prepare(`INSERT INTO memory_entries
    (id, subject_id, kind, content, content_hash, status, evidence_refs_json, created_at, updated_at)
    VALUES ('me:v251:3', 'default', 'fact', '无人提起的旧事', 'h3', 'expired', '[]', ?, ?)`).run(now, now)

  const res = prunePeople(store.db, { subjectId: 'default', now })
  assert.deepEqual(res.forgotten.map((p) => p.id), [forgotten])
  const left = new Set(store.db.prepare('SELECT id FROM people').all().map((r) => r.id))
  assert.ok(left.has(mentioned) && left.has(aliased))
  assert.equal(left.has(forgotten), false)
})

test('v2.51.0 P2-3: v13（带实体/别名/关系/people）→ v14 重建 entities 表：数据保留、thing 可写、幂等、导出导入往返', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v251-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const now = 1_800_000_000_000
  let store = new LifeStore(dbPath, { targetVersion: 13, backup: false })
  store.addSubject('default', 'test')
  store.db.prepare(`INSERT INTO entities (id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
    VALUES ('ent:1', 'default', 'person', '小林', 'confirmed', NULL, ?, ?)`).run(now, now)
  store.db.prepare(`INSERT INTO entities (id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
    VALUES ('ent:2', 'default', 'project', '项目A', 'confirmed', NULL, ?, ?)`).run(now, now)
  store.db.prepare('INSERT INTO entity_aliases (subject_id, alias, entity_id, created_at) VALUES (?, ?, ?, ?)')
    .run('default', '小林仔', 'ent:1', now)
  store.db.prepare(`INSERT INTO relations (id, subject_id, from_entity_id, to_entity_id, kind, status, evidence_refs_json, confidence, origin_type, created_at, updated_at)
    VALUES ('rel:1', 'default', 'ent:1', 'ent:2', '参与', 'confirmed', '[]', 0.9, 'extracted', ?, ?)`).run(now, now)
  const person = upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, now })
  assert.equal(person.ok, true)
  store.close()

  // v13 → v14：重建 entities 表
  store = new LifeStore(dbPath, { targetVersion: 14, backup: false })
  const names = store.db.prepare('SELECT id, canonical_name, type FROM entities ORDER BY id').all()
  assert.deepEqual(names.map((r) => r.canonical_name), ['小林', '项目A'])
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM relations').get().n, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entity_aliases').get().n, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM people').get().n, 1, 'people 行保留（含 last_seen_at 列）')
  const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'entities'").all().map((r) => r.name)
  assert.ok(indexes.includes('idx_entities_subject_status'), '重建后要重建索引')
  // v14 的新类型可写
  assert.doesNotThrow(() => addThing(store, { id: 'ent:3', name: '白米饭', now }))
  store.close()

  // 幂等：再开一次 v14 不重建、不丢数据
  store = new LifeStore(dbPath, { targetVersion: 14, backup: false })
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, 3)
  // 导出 → 导入往返一致（实体 + 关系 + 别名）
  const exported = store.exportSubject('default')
  store.close()
  const target = new LifeStore(':memory:')
  target.addSubject('default', 'test')
  target.ensureLifecycle('default')
  const res = target.importSubject(exported, { tombstones: [] })
  assert.equal(res.entities, 3)
  assert.equal(res.relations, 1)
  assert.equal(res.entityAliases, 1)
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, 3)
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM relations').get().n, 1)
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM entity_aliases').get().n, 1)
  assert.equal(target.db.prepare("SELECT type FROM entities WHERE id = 'ent:3'").get().type, 'thing')
  target.close()
})

test('v2.51.0 P2-4: /api/self-relations 与 /api/graph 真端点返回形状 + token 门（无 token 401）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v251-ui-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.createGenesis({
    subjectId: 'default', createdBy: 'owner', host: 'local',
    modelProvider: 'qianwen', modelId: 'test-model', seedHash: 'seed-hash',
  })
  store.createIdentityContract({ subjectId: 'default', voiceAndName: { name: '蓝色大肥鱼', selfName: '我', tone: '软软的' } })
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const now = 1_800_000_000_000
  upsertPerson(store.db, { subjectId: 'default', displayName: '用户', isOwner: true, now })
  addThing(store, { id: 'ent:ph', name: '白米饭', now })
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })

  const without = await fetch(base + '/api/self-relations')
  assert.equal(without.status, 401, '无 token 必须 401')

  const headers = { 'x-life-ui-token': UI_TOKEN }
  const self = await fetch(base + '/api/self-relations', { headers })
  assert.equal(self.status, 200)
  const selfJson = await self.json()
  assert.equal(selfJson.ok, true)
  assert.equal(selfJson.self.name, '蓝色大肥鱼')
  assert.ok(Array.isArray(selfJson.people) && selfJson.people.length >= 1)
  assert.ok(Object.hasOwn(selfJson.counts, 'things'), 'counts 必须有 things')

  const graph = await fetch(base + '/api/graph', { headers })
  assert.equal(graph.status, 200)
  const graphJson = await graph.json()
  assert.equal(graphJson.ok, true)
  assert.equal(graphJson.entities.some((e) => e.id === 'ent:ph' && e.type === 'thing'), true)
  assert.ok(Array.isArray(graphJson.people) && graphJson.people.length >= 1, '/api/graph 带 people')
})

test('v2.51.0 P2-8: 实体卡不再渲染永不可达的「已确认」徽章；只在非 confirmed 时显示「待确认」', () => {
  const src = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  assert.ok(src.includes("if (e.status !== 'confirmed') head.appendChild(badge(T('ui.1157'), 'muted'));"))
  assert.equal(src.includes("T('ui.1158')"), false, '已确认徽章分支要删掉')
})

test('v2.51.0 P2-6: 物品卡匹配至少 2 字（1 字不误连，2 字才连）', (t) => {
  const store = freshStore(t)
  const now = 1_800_000_000_000
  addActiveMemory(store, { id: 'me:v251:pref', content: '喜欢吃鱼', now })
  store.db.prepare("UPDATE memory_entries SET kind = 'preference' WHERE id = 'me:v251:pref'").run()
  addThing(store, { id: 'ent:fish', name: '鱼', now })
  addThing(store, { id: 'ent:seafood', name: '海鲜', now })
  addActiveMemory(store, { id: 'me:v251:pref2', content: '喜欢吃海鲜', now })
  store.db.prepare("UPDATE memory_entries SET kind = 'preference' WHERE id = 'me:v251:pref2'").run()

  const view = buildSelfRelations(store, { subjectId: 'default', now })
  const fish = view.preferences.find((p) => p.content === '喜欢吃鱼')
  const seafood = view.preferences.find((p) => p.content === '喜欢吃海鲜')
  assert.equal(fish?.thing, undefined, '1 字物品名不应误连')
  assert.equal(seafood?.thing?.name, '海鲜')
})

test('v2.51.0 P2-7: capture 建档失败留痕并清 sessionSpeakers（源码断言）', () => {
  const src = readFileSync(join(HERE, '..', 'dsh-life-bundle', 'capture.js'), 'utf8')
  assert.ok(src.includes("capture/person-auto-create-skipped"))
  assert.ok(src.includes("sessionSpeakers.delete(session.id)"), 'session/end 要清 sessionSpeakers')
})
