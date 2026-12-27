/**
 * v1.0 batch 2 — context-tags (FR-41/44; C-20): tag model, unique key, owner
 * override, restore-the-same-row, active cap, rule whitelist, Q2 autotag
 * switch + one-time notice. Temp databases only; ~/.dsh/life is never touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  CONTEXT_VERSION, SCORING_CONTEXT_V1, CONTEXT_LIMITS, TIME_BANDS, CONTEXT_REASONS, RULE_TAG_DIMS,
  STATE_VALUES, CONTEXT_FLAG_DEFAULTS, CONTEXT_RELEASE_DEFAULTS, CONTEXT_NOTICE_EVENT,
  resolveContextAutotagEnabled, resolveContextEnabled, autoTagPlan, buildContextVocab,
  readAutotagNoticeSeen, markAutotagNoticeSeen, readAutotagState,
} from './context.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-context-tags-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function auditEvents(store, event) {
  return store.db.prepare('SELECT * FROM audit_log WHERE subject_id = ? AND event = ? ORDER BY created_at, id').all('default', event)
}

function seedVocab(store) {
  store.setContextVocab({ subjectId: 'default', dim: 'topic', value: '部署', aliases: ['上线'] })
  store.setContextVocab({ subjectId: 'default', dim: 'topic', value: '旅行', aliases: [] })
}

test('constants are frozen and the weights/formula stay context-v1', () => {
  assert.equal(CONTEXT_VERSION, 'context-v1')
  assert.equal(SCORING_CONTEXT_V1.beta, 0.20)
  assert.equal(SCORING_CONTEXT_V1.aliasMatch, 0.5)
  assert.equal(SCORING_CONTEXT_V1.minTagConfidence, 0.5)
  const dims = SCORING_CONTEXT_V1.dims
  assert.deepEqual({ ...dims }, { topic: 0.30, entity: 0.25, scene: 0.20, state: 0.15, time_band: 0.10 })
  const sum = Object.values(dims).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(sum - 1) < 1e-12, 'fixed denominator Σw = 1')
  assert.equal(SCORING_CONTEXT_V1.maxTagsPerItem, 12)
  assert.equal(SCORING_CONTEXT_V1.maxQueryValuesPerDim, 8)
  assert.equal(SCORING_CONTEXT_V1.maxCandidates, 20)
  assert.equal(CONTEXT_LIMITS.maxActiveTags, 12)
  assert.equal(CONTEXT_LIMITS.valueMaxChars, 40)
  assert.deepEqual([...TIME_BANDS], ['morning', 'forenoon', 'afternoon', 'evening', 'late'])
  assert.deepEqual([...CONTEXT_REASONS], ['disabled', 'no_query', 'no_tags', 'store_unavailable', 'deadline'])
  assert.deepEqual([...RULE_TAG_DIMS], ['topic', 'entity', 'scene', 'time_band'])
  assert.deepEqual([...STATE_VALUES], ['warmth', 'frustration', 'worry', 'relief', 'uncertain'])
  assert.equal(Object.isFrozen(SCORING_CONTEXT_V1.dims), true)
})

test('owner upsert: one row per (owner,dim,value), owner source, audit + active count', (t) => {
  const { store } = setup(t)
  const first = store.upsertContextTag({ subjectId: 'default', ownerKind: 'memory_entry', ownerId: 'e1', dim: 'topic', value: '部署' })
  assert.equal(first.ok, true)
  assert.equal(first.created, true)
  assert.equal(first.row.source, 'owner')
  assert.equal(first.row.state, 'active')
  assert.equal(first.row.confidence, 1)
  const again = store.upsertContextTag({ subjectId: 'default', ownerKind: 'memory_entry', ownerId: 'e1', dim: 'topic', value: '部署' })
  assert.equal(again.id, first.id, 'same (owner,dim,value) reuses the row')
  assert.equal(again.created, false)
  const count = store.db.prepare("SELECT COUNT(*) AS n FROM context_tags WHERE owner_id = 'e1'").get().n
  assert.equal(count, 1)
  const rows = store.listTagsForOwners('default', [['memory_entry', 'e1']])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].dim, 'topic')
  assert.equal(rows[0].value, '部署')
  assert.equal(auditEvents(store, 'context_tag_added').length >= 1, true)
  // Audit never carries the raw value (hash only).
  const audit = auditEvents(store, 'context_tag_added')[0]
  assert.equal(String(audit.payload_json).includes('部署'), false)
  assert.ok(JSON.parse(audit.payload_json).value_hash)
})

test('owner remove = state retired (row kept, not deleted) + context_tag_retired audit', (t) => {
  const { store } = setup(t)
  const added = store.upsertContextTag({ ownerId: 'e1', dim: 'topic', value: '部署' })
  const retired = store.retireContextTag({ ownerId: 'e1', dim: 'topic', value: '部署', reason: 'not-now' })
  assert.equal(retired.ok, true)
  assert.equal(retired.changed, true)
  const row = store.db.prepare('SELECT * FROM context_tags WHERE id = ?').get(added.id)
  assert.ok(row, 'row is kept (no physical delete)')
  assert.equal(row.state, 'retired')
  assert.equal(store.listTagsForOwners('default', [['memory_entry', 'e1']]).length, 0, 'active list excludes retired')
  assert.equal(store.listTagsForOwners('default', [['memory_entry', 'e1']], { includeRetired: true }).length, 1)
  assert.equal(auditEvents(store, 'context_tag_retired').length, 1)
  // Retiring an already-retired or missing tag changes nothing.
  assert.equal(store.retireContextTag({ ownerId: 'e1', dim: 'topic', value: '部署' }).changed, false)
  assert.equal(store.retireContextTag({ ownerId: 'e1', dim: 'topic', value: '不存在' }).ok, false)
})

test('restore switches the SAME row back to active (no new row) + audit; re-add also reuses it', (t) => {
  const { store } = setup(t)
  const added = store.upsertContextTag({ ownerId: 'e1', dim: 'entity', value: '小满' })
  store.retireContextTag({ ownerId: 'e1', dim: 'entity', value: '小满' })
  const restored = store.restoreContextTag({ ownerId: 'e1', dim: 'entity', value: '小满' })
  assert.equal(restored.ok, true)
  assert.equal(restored.changed, true)
  assert.equal(restored.id, added.id, 'original row id is preserved')
  const total = store.db.prepare("SELECT COUNT(*) AS n FROM context_tags WHERE owner_id = 'e1'").get().n
  assert.equal(total, 1, 'no second row for the same unique key')
  assert.equal(store.db.prepare('SELECT state FROM context_tags WHERE id = ?').get(added.id).state, 'active')
  assert.equal(auditEvents(store, 'context_tag_restored').length, 1)
  // Owner re-adding a retired value reactivates the same row (no unique clash).
  store.retireContextTag({ ownerId: 'e1', dim: 'entity', value: '小满' })
  const readded = store.upsertContextTag({ ownerId: 'e1', dim: 'entity', value: '小满' })
  assert.equal(readded.id, added.id)
  assert.equal(readded.restored, true)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM context_tags WHERE owner_id = 'e1'").get().n, 1)
  assert.equal(store.restoreContextTag({ ownerId: 'e1', dim: 'entity', value: '不存在' }).ok, false)
})

test('active cap 12 (retired does not count), value length 40, dims/sources validated', (t) => {
  const { store } = setup(t)
  for (let i = 0; i < 12; i += 1) {
    assert.equal(store.upsertContextTag({ ownerId: 'e1', dim: 'topic', value: `话题${i}` }).ok, true)
  }
  assert.throws(
    () => store.upsertContextTag({ ownerId: 'e1', dim: 'topic', value: '第13个' }),
    (error) => error.code === 'CONTEXT_MAX_TAGS',
  )
  // Retired tags do not occupy the cap: retiring one frees a slot.
  store.retireContextTag({ ownerId: 'e1', dim: 'topic', value: '话题0' })
  assert.equal(store.upsertContextTag({ ownerId: 'e1', dim: 'topic', value: '第13个' }).ok, true)
  // Active count is 12 again; restoring would exceed it.
  assert.throws(
    () => store.restoreContextTag({ ownerId: 'e1', dim: 'topic', value: '话题0' }),
    (error) => error.code === 'CONTEXT_MAX_TAGS',
  )
  // Value cap 40 chars.
  assert.throws(
    () => store.upsertContextTag({ ownerId: 'e2', dim: 'topic', value: 'x'.repeat(41) }),
    (error) => error.code === 'CONTEXT_INVALID',
  )
  // Only the five dims / three owner kinds / four sources are accepted.
  assert.throws(() => store.upsertContextTag({ ownerId: 'e2', dim: 'color', value: 'red' }), (e) => e.code === 'CONTEXT_INVALID')
  assert.throws(() => store.upsertContextTag({ ownerId: 'e2', ownerKind: 'document', dim: 'topic', value: 'x' }), (e) => e.code === 'CONTEXT_INVALID')
  assert.throws(() => store.upsertContextTag({ ownerId: 'e2', dim: 'topic', value: 'y', source: 'magic' }), (e) => e.code === 'CONTEXT_INVALID')
})

test('rule whitelist: topic/entity/scene/time_band only; state is process-only; notice off = no rule tags', (t) => {
  const { store } = setup(t)
  seedVocab(store)
  const vocab = buildContextVocab(store.listContextVocab('default'))
  const entry = { content: '先在测试环境上线小满这个项目，再安排部署', created_at: Date.UTC(2026, 11, 26, 2, 0, 0), state: 'worry' }
  const entities = [
    { id: 'ent-1', canonical_name: '小满', status: 'confirmed', aliases: [] },
    { id: 'ent-2', canonical_name: '测试项目', status: 'proposed', aliases: [] },
  ]
  const on = autoTagPlan({
    entry, now: entry.created_at, tz: 'Asia/Shanghai', vocab, confirmedEntities: entities,
    sessionScene: '工作', inferenceOn: true, noticeSeen: true,
  })
  assert.equal(on.skipped, null)
  const dims = on.tags.map((tag) => tag.dim)
  assert.equal(dims.every((dim) => RULE_TAG_DIMS.includes(dim) || dim === 'state'), true)
  assert.ok(on.tags.some((tag) => tag.dim === 'topic' && tag.value === '部署' && tag.source === 'rule'))
  assert.equal(on.tags.some((tag) => tag.value === '旅行'), false)
  assert.ok(on.tags.some((tag) => tag.dim === 'entity' && tag.value === '小满' && tag.source === 'rule'))
  assert.equal(on.tags.some((tag) => tag.value === '测试项目'), false, 'non-confirmed entities are never tagged')
  assert.ok(on.tags.some((tag) => tag.dim === 'scene' && tag.value === '工作'))
  assert.ok(on.tags.some((tag) => tag.dim === 'time_band' && tag.value === 'forenoon'))
  assert.ok(on.tags.some((tag) => tag.dim === 'state' && tag.value === 'worry' && tag.source === 'process'))
  assert.equal(on.tags.filter((tag) => tag.dim === 'topic').length <= CONTEXT_LIMITS.maxRuleTags, true)
  assert.equal(dims.filter((dim) => dim === 'state').every(() => true), true)
  // Q2: before the notice is confirmed, NO rule tag is planned (equivalent to off).
  const notSeen = autoTagPlan({ entry, now: entry.created_at, vocab, confirmedEntities: entities, sessionScene: '工作', inferenceOn: true, noticeSeen: false })
  assert.equal(notSeen.tags.some((tag) => tag.source === 'rule'), false)
  assert.equal(notSeen.skipped, 'notice_not_seen')
  const off = autoTagPlan({ entry, now: entry.created_at, vocab, confirmedEntities: entities, sessionScene: '工作', inferenceOn: true, noticeSeen: true, autotagEnabled: false })
  assert.equal(off.tags.some((tag) => tag.source === 'rule'), false)
  assert.equal(off.skipped, 'autotag_disabled')
  // state is not produced without inference, and never by a rule.
  const noInference = autoTagPlan({ entry, now: entry.created_at, vocab, confirmedEntities: entities, inferenceOn: false, noticeSeen: true })
  assert.equal(noInference.tags.some((tag) => tag.dim === 'state'), false)
  assert.equal(on.tags.filter((tag) => tag.dim === 'state').every((tag) => tag.source === 'process'), true)
})

test('auto writer never re-adds an owner-retired value and never overwrites an owner row', (t) => {
  const { store } = setup(t)
  const owner = store.upsertContextTag({ ownerId: 'e1', dim: 'topic', value: '部署' })
  store.retireContextTag({ ownerId: 'e1', dim: 'topic', value: '部署' })
  const result = store.addAutoContextTags({
    ownerId: 'e1', source: 'rule',
    tags: [
      { dim: 'topic', value: '部署', confidence: 1 },
      { dim: 'time_band', value: 'evening', confidence: 1 },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.added.length, 1)
  assert.deepEqual(result.skipped.find((item) => item.dim === 'topic'), { dim: 'topic', reason: 'retired' })
  const rows = store.listContextTagsForOwner('default', 'memory_entry', 'e1')
  assert.equal(rows.filter((row) => row.dim === 'topic' && row.value === '部署').length, 1)
  assert.equal(rows.find((row) => row.value === '部署').state, 'retired', 'retired stays retired')
  assert.equal(rows.find((row) => row.dim === 'time_band').source, 'rule')
  assert.equal(store.db.prepare('SELECT id FROM context_tags WHERE id = ?').get(owner.id).id, owner.id)
})

test('auto tags are audited with their source and capped by the active cap', (t) => {
  const { store } = setup(t)
  const inserted = store.addAutoContextTags({
    ownerId: 'e1', source: 'rule',
    tags: [{ dim: 'topic', value: '部署' }, { dim: 'time_band', value: 'evening' }],
  })
  assert.equal(inserted.added.length, 2)
  const addedAudit = auditEvents(store, 'context_tag_added')
  assert.equal(addedAudit.length, 2)
  for (const row of addedAudit) {
    const payload = JSON.parse(row.payload_json)
    assert.equal(payload.source, 'rule')
    assert.equal(payload.owner_id, 'e1')
    assert.equal(String(row.payload_json).includes('部署'), false, 'raw value is not audited')
  }
  // Fill the item to the cap, then an auto write is skipped (max_tags), not thrown.
  for (let i = 0; i < 10; i += 1) store.upsertContextTag({ ownerId: 'e2', dim: 'topic', value: `话题${i}` })
  store.upsertContextTag({ ownerId: 'e2', dim: 'topic', value: '话题10' })
  store.upsertContextTag({ ownerId: 'e2', dim: 'topic', value: '话题11' })
  const capped = store.addAutoContextTags({ ownerId: 'e2', source: 'rule', tags: [{ dim: 'time_band', value: 'late' }] })
  assert.equal(capped.added.length, 0)
  assert.equal(capped.skipped[0].reason, 'max_tags')
  // source must be rule/process — never owner through the auto writer.
  assert.throws(() => store.addAutoContextTags({ ownerId: 'e1', source: 'owner', tags: [] }), (e) => e.code === 'CONTEXT_INVALID')
})

test('purgeProcessTags clears only process tags (audit context_tag_cleared); one-click clear removes rule+process, keeps owner', (t) => {
  const { store } = setup(t)
  store.upsertContextTag({ ownerId: 'e1', dim: 'topic', value: '部署', source: 'owner' })
  store.addAutoContextTags({ ownerId: 'e1', source: 'rule', tags: [{ dim: 'time_band', value: 'evening' }] })
  store.addAutoContextTags({ ownerId: 'e1', source: 'process', tags: [{ dim: 'state', value: 'warmth', confidence: 0.7 }] })
  const purged = store.purgeProcessTags('default', { now: 50 })
  assert.equal(purged.count, 1)
  let rows = store.listContextTagsForOwner('default', 'memory_entry', 'e1')
  assert.equal(rows.some((row) => row.source === 'process'), false)
  assert.equal(rows.some((row) => row.source === 'rule'), true, 'process purge leaves rule tags')
  assert.equal(rows.some((row) => row.source === 'owner'), true)
  const cleared = store.purgeAutoContextTags('default', { now: 60 })
  assert.equal(cleared.count, 1)
  rows = store.listContextTagsForOwner('default', 'memory_entry', 'e1')
  assert.deepEqual(rows.map((row) => row.source), ['owner'])
  assert.equal(auditEvents(store, 'context_tag_cleared').length, 2)
  assert.equal(store.listContextTagsForOwner('default', 'memory_entry', 'e1')[0].value, '部署', 'owner tags survive the one-click clear')
})

test('Q2 switches: release defaults 1 (explicit 0 can turn off); file > env > release default; notice state file + audit', (t) => {
  const { dir, store } = setup(t)
  assert.deepEqual({ ...CONTEXT_FLAG_DEFAULTS }, { context: false, autotag: false, trace: true })
  assert.deepEqual({ ...CONTEXT_RELEASE_DEFAULTS }, { context: true, autotag: true, trace: true })
  // v1.0 release default = 1: an unconfigured install runs with the context
  // layer and auto-tagging ON; an explicit 0 (file or env) still disables them.
  assert.equal(resolveContextEnabled({ env: {} }), true)
  assert.equal(resolveContextAutotagEnabled({ env: {} }), true)
  assert.equal(resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: '0' } }), false)
  assert.equal(resolveContextAutotagEnabled({ env: { LIFE_CONTEXT_AUTOTAG_ENABLED: '0' } }), false)
  assert.equal(resolveContextEnabled({ settings: { context: { enabled: false } }, env: {} }), false)
  assert.equal(resolveContextAutotagEnabled({ settings: { context: { autotag: false } }, env: {} }), false)
  assert.equal(resolveContextEnabled({ env: { LIFE_CONTEXT_ENABLED: '1' } }), true)
  assert.equal(resolveContextAutotagEnabled({ env: { LIFE_CONTEXT_AUTOTAG_ENABLED: '1' } }), true)
  assert.equal(resolveContextAutotagEnabled({ settings: { context: { autotag: false } }, env: { LIFE_CONTEXT_AUTOTAG_ENABLED: '1' } }), false)
  assert.equal(resolveContextEnabled({ settings: { context: { enabled: true } }, env: { LIFE_CONTEXT_ENABLED: '0' } }), true)

  // Notice: before acknowledgement, seen=false and no file is required.
  assert.equal(readAutotagNoticeSeen(store, 'default', { root: dir }).seen, false)
  assert.equal(readAutotagState(dir).noticeSeenAt, null)
  // Recorded once: audit (authoritative) + state file.
  const marked = markAutotagNoticeSeen(store, 'default', { root: dir, now: 123456 })
  assert.equal(marked.seen, true)
  assert.equal(marked.recorded, true)
  assert.equal(marked.seenAt, 123456)
  const state = readAutotagState(dir)
  assert.equal(state.seen, true)
  assert.equal(state.noticeSeenAt, 123456)
  assert.equal(readAutotagNoticeSeen(store, 'default', { root: null }).source, 'audit')
  const audits = auditEvents(store, CONTEXT_NOTICE_EVENT)
  assert.equal(audits.length, 1)
  assert.equal(JSON.parse(audits[0].payload_json).notice_version, 'context-autotag-v1')
  // Second acknowledgement is idempotent (no duplicate audit).
  const again = markAutotagNoticeSeen(store, 'default', { root: dir, now: 999 })
  assert.equal(again.recorded, false)
  assert.equal(auditEvents(store, CONTEXT_NOTICE_EVENT).length, 1)
  // Without the file, the audit row alone still counts as seen.
  const fromAuditOnly = readAutotagNoticeSeen(store, 'default', { root: null })
  assert.equal(fromAuditOnly.seen, true)
  assert.equal(fromAuditOnly.source, 'audit')
})

test('NFR-25 bounds: context_vocab caps at 500 and groups at 100 (one more rejected, existing can still update)', (t) => {
  const { store } = setup(t)
  for (let i = 0; i < 500; i += 1) store.setContextVocab({ subjectId: 'default', dim: 'topic', value: `话题${i}` })
  assert.equal(store.listContextVocab('default').length, 500)
  assert.throws(
    () => store.setContextVocab({ subjectId: 'default', dim: 'topic', value: '第501个' }),
    (error) => error.code === 'CONTEXT_VOCAB_FULL',
  )
  // Updating an existing value at the cap does not grow the table.
  assert.equal(store.setContextVocab({ subjectId: 'default', dim: 'topic', value: '话题0', aliases: ['别名'] }).ok, true)
  assert.equal(store.listContextVocab('default').length, 500)
  for (let i = 0; i < 100; i += 1) store.createGroup({ subjectId: 'default', name: `组${i}` })
  assert.equal(store.listGroups('default').length, 100)
  assert.throws(
    () => store.createGroup({ subjectId: 'default', name: '第101组' }),
    (error) => error.code === 'GROUP_LIMIT',
  )
})
