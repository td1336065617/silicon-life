/**
 * Batch 5 FR-24: health summary aggregates and the ui-settings file bridge.
 * Every missing/unreadable source is null (rendered as "未知"), never invented.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { backfillEmbeddings } from './embeddings.mjs'
import {
  UI_SETTINGS_FILE,
  readUiSettings,
  writeUiSettings,
  resolveQuietOrganizeEnabled,
  resolveSemanticSearchEnabled,
  resolveTurnTailMode,
  computeObservability,
  publicSettings,
} from './observability.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()

test('ui-settings: missing file -> defaults; write merges sections atomically with 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-obs-'))
  try {
    assert.deepEqual(readUiSettings(dir), { version: 1, quietOrganize: {}, turnTail: {}, embed: {}, context: {}, habits: {}, backgroundModel: {} })
    const written = writeUiSettings(dir, { quietOrganize: { enabled: true, noticeSeenAt: 123 }, turnTail: { mode: 'transparent' } }, { now: 555 })
    assert.equal(written.quietOrganize.enabled, true)
    assert.equal(written.turnTail.mode, 'transparent')
    assert.equal(written.updatedAt, 555)
    const mode = statSync(join(dir, UI_SETTINGS_FILE)).mode & 0o777
    assert.equal(mode, 0o600)
    // second write only touches its own section; earlier sections survive
    writeUiSettings(dir, { embed: { enabled: false } })
    const again = readUiSettings(dir)
    assert.equal(again.quietOrganize.enabled, true)
    assert.equal(again.turnTail.mode, 'transparent')
    assert.equal(again.embed.enabled, false)
    // invalid mode is dropped, not written through
    assert.equal(writeUiSettings(dir, { turnTail: { mode: 'bogus' } }).turnTail.mode, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('settings precedence: file > config > env, with safe defaults', () => {
  assert.equal(resolveQuietOrganizeEnabled({ env: {} }), null)
  assert.equal(resolveQuietOrganizeEnabled({ env: { LIFE_SLEEP_ENABLED: '1' } }), true)
  assert.equal(resolveQuietOrganizeEnabled({ env: { LIFE_SLEEP_ENABLED: '0' } }), false)
  assert.equal(resolveQuietOrganizeEnabled({ settings: { quietOrganize: { enabled: false } }, env: { LIFE_SLEEP_ENABLED: '1' } }), false)
  assert.equal(resolveQuietOrganizeEnabled({ settings: { quietOrganize: { enabled: true } }, config: { sleep: { enabled: false } } }), true)
  assert.equal(resolveSemanticSearchEnabled({ env: {} }), true)
  assert.equal(resolveSemanticSearchEnabled({ env: { LIFE_EMBED_ENABLED: '0' } }), false)
  assert.equal(resolveSemanticSearchEnabled({ settings: { embed: { enabled: false } }, env: { LIFE_EMBED_ENABLED: '1' } }), false)
  assert.equal(resolveTurnTailMode({ env: {} }), 'silent')
  assert.equal(resolveTurnTailMode({ settings: { turnTail: { mode: 'transparent' } }, env: {} }), 'transparent')
  assert.equal(resolveTurnTailMode({ settings: { turnTail: { mode: 'off' } }, env: {} }), 'off')
  assert.equal(resolveTurnTailMode({ env: { LIFE_TURN_TAIL_MODE: 'transparent', LIFE_TURN_TAIL_ENABLED: '0' } }), 'off')
})

test('computeObservability: shape, null for missing sources, goals <= 2 with truncation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-obs-'))
  const store = new LifeStore(':memory:')
  try {
    store.ensureLifecycle('default')
    const addGoal = (id, content, validTo) => {
      store.appendEpisode({ id: 'ep-' + id, subjectId: 'default', content: '目标来源 ' + id, createdAt: 1 })
      store.insertMemoryEntry({ id, subject_id: 'default', kind: 'goal', content, status: 'active', derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1, valid_to: validTo ?? null, evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-' + id }, { type: 'candidate', id: 'c-' + id }]), created_at: 1, updated_at: 1 })
    }
    addGoal('g1', '学会做面包')
    addGoal('g2', '这是一个很长很长的目标'.repeat(8), NOW + 86400000)
    addGoal('g3', '已经过期的目标', NOW - 1000)
    const obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
    assert.equal(obs.ok, true)
    for (const key of ['backup', 'budget', 'selfState', 'traces', 'lease', 'sleep', 'embed', 'quietOrganize', 'goals', 'turnTail', 'settings', 'model']) {
      assert.ok(key in obs, `missing ${key}`)
    }
    // FR-56: background-model observability shape (default follow-main).
    assert.deepEqual(Object.keys(obs.model).sort(), ['current', 'invalid', 'lastError', 'lastSwitch', 'resolved', 'source'])
    assert.equal(obs.model.current, 'follow-main')
    assert.equal(obs.model.invalid, false)
    assert.equal(obs.model.lastSwitch, null)
    assert.equal(obs.model.lastError, null)
    // No injected/env/plugin-main.json truth: follow-main stays unresolved,
    // never a hard-coded qianwen default.
    assert.equal(obs.model.resolved, null)
    assert.equal(JSON.stringify(obs.model).includes('qianwen'), false)
    const modelView = publicSettings(dir, { env: {} })
    assert.equal(modelView.backgroundModel.mode, 'follow-main')
    assert.equal(modelView.backgroundModel.invalid, false)
    assert.equal(modelView.backgroundModel.noticeSeenAt, null)
    assert.equal(modelView.backgroundModel.resolved, null)
    assert.equal(obs.backup.lastAt, null)
    assert.equal(obs.selfState.tokens, null)
    assert.equal(obs.sleep.lastRunAt, null)
    assert.equal(obs.sleep.noticeSeen, false)
    assert.equal(obs.quietOrganize.enabled, null)
    assert.equal(obs.turnTail.mode, 'silent')
    assert.equal(obs.goals.items.length, 2)
    assert.equal(obs.goals.items.some((item) => item.truncated === true), true)
    assert.equal(obs.goals.items.some((item) => item.content.includes('已经过期')), false)
    assert.equal(typeof obs.embed.enabled, 'boolean')
    assert.ok(obs.embed.coverage === null || typeof obs.embed.coverage === 'number')
  } finally {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ui-settings bridge: quiet disabled + notice acknowledged + turn-tail mode surface in observability/settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-obs-'))
  const store = new LifeStore(':memory:')
  try {
    writeUiSettings(dir, { quietOrganize: { enabled: false, noticeSeenAt: NOW - 10 }, turnTail: { mode: 'transparent' }, embed: { enabled: false } })
    const obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
    assert.equal(obs.quietOrganize.enabled, false)
    assert.equal(obs.sleep.noticeSeen, true)
    assert.equal(obs.turnTail.mode, 'transparent')
    assert.equal(obs.embed.enabled, false)
    const view = publicSettings(dir, { env: {} })
    assert.equal(view.quietOrganize.enabled, false)
    assert.equal(view.turnTail.mode, 'transparent')
    assert.equal(view.embed.enabled, false)
    assert.equal(view.quietOrganize.noticeSeenAt, NOW - 10)
  } finally {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed.coverage becomes a fraction (语义索引：N%) once vectors are fresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-obs-'))
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '第一条', createdAt: 1 })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '第二条', createdAt: 2 })
    const client = { model: 'fake-model', dim: 4, async embed(texts) { return texts.map(() => [0.1, 0.2, 0.3, 0.4]) } }
    const result = await backfillEmbeddings(store, { client, ownerTypes: ['episode'] })
    assert.ok(result.embedded >= 2, JSON.stringify(result))
    const obs = computeObservability(store, {
      root: dir, now: NOW, subjectId: 'default', env: {},
      config: { embed: { model: 'fake-model', dim: 4 } },
    })
    assert.equal(obs.embed.model, 'fake-model')
    assert.equal(obs.embed.dim, 4)
    assert.equal(obs.embed.coverage, 1)
    // the page renders `Math.round(coverage*100) + '%'` -> "语义索引：100%"
    assert.equal('语义索引：' + Math.round(Number(obs.embed.coverage) * 100) + '%', '语义索引：100%')
  } finally {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('NFR-26: context observability {enabled,tagsCount,guardsCount,lastApplied,lastDegrade}; no raw text or ids; missing -> null', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-obs-context-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(':memory:')
  t.after(() => { try { store.close() } catch {} })
  store.ensureLifecycle('default')
  let obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.deepEqual(Object.keys(obs.context).sort(), ['enabled', 'guardsCount', 'lastApplied', 'lastDegrade', 'tagsCount'])
  assert.equal(obs.context.enabled, true, 'release default 1')
  assert.equal(obs.context.tagsCount, 0)
  assert.equal(obs.context.guardsCount, 0)
  assert.equal(obs.context.lastApplied, null)
  assert.equal(obs.context.lastDegrade, null)
  store.upsertContextTag({ ownerId: 'e-secret-1', dim: 'topic', value: '秘密主题' })
  store.setGuard({ targetId: 'e-secret-2', policy: 'never_mention', confirmed: true })
  store.db.exec('ALTER TABLE recall_traces ADD COLUMN trace_json TEXT')
  store.db.prepare('INSERT INTO recall_traces (id, created_at, trace_json) VALUES (?, ?, ?)')
    .run('t-applied', 100, JSON.stringify({ context: { applied: true, reason: null } }))
  store.db.prepare('INSERT INTO recall_traces (id, created_at, trace_json) VALUES (?, ?, ?)')
    .run('t-degraded', 200, JSON.stringify({ context: { applied: false, reason: 'no_tags' } }))
  obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.equal(obs.context.tagsCount, 1)
  assert.equal(obs.context.guardsCount, 1)
  assert.equal(obs.context.lastApplied, 100)
  assert.deepEqual(obs.context.lastDegrade, { at: 200, reason: 'no_tags' })
  const flattened = JSON.stringify(obs.context)
  for (const secret of ['秘密主题', 'e-secret-1', 'e-secret-2', 't-applied', 't-degraded']) {
    assert.equal(flattened.includes(secret), false, `raw value/id leaked: ${secret}`)
  }
  // Explicit 0 can turn the activation switch off; public settings sync.
  writeUiSettings(dir, { context: { enabled: false, autotag: false } })
  obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.equal(obs.context.enabled, false)
  const view = publicSettings(dir, { env: {} })
  assert.equal(view.context.enabled, false)
  assert.equal(view.context.autotag, false)
  // Missing table -> null ("未知"), never invented.
  store.db.exec('DROP TABLE context_tags')
  obs = computeObservability(store, { root: dir, now: NOW, subjectId: 'default', env: {} })
  assert.equal(obs.context.tagsCount, null)
})
