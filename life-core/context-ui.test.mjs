/**
 * v1.0 batch 2 — 3210 endpoints for context activation (FR-41..46):
 * /api/context/tags(+retire/restore/clear), /api/settings/context,
 * /api/guards (+revoke with C-08), /api/memory-entries/:id/correct, and the
 * entry detail tags/guard + list guard_policy fields. Real HTTP, temp files.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-context-test-token-2026'
const HOUR = 3_600_000

function entry(store, id = 'entry-1', content = '旧内容：每周五跑步') {
  try { store.appendEpisode({ id: 'ep-src', subjectId: 'default', role: 'user', content: '来源片段' }) } catch {}
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-src' }, { type: 'candidate', id: `cand-${id}` }]),
    created_at: 1000, updated_at: 2000,
  })
}

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-context-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text, body: json }
  }
  try {
    return await fn({ store, call, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('context tags: POST add / GET list / retire / restore / clear(rule+process) and validation', async () => {
  await withServer(async ({ store, call }) => {
    entry(store)
    const added = await call('/api/context/tags', { method: 'POST', body: { ownerKind: 'memory_entry', ownerId: 'entry-1', dim: 'topic', value: '跑步' } })
    assert.equal(added.status, 200, JSON.stringify(added.json))
    assert.equal(added.json.created, true)
    assert.ok(added.json.id)
    const list = await call('/api/context/tags?ownerKind=memory_entry&ownerId=entry-1')
    assert.equal(list.status, 200)
    assert.deepEqual(list.json.tags.map((tag) => [tag.dim, tag.value, tag.source, tag.state]), [['topic', '跑步', 'owner', 'active']])
    const again = await call('/api/context/tags', { method: 'POST', body: { ownerId: 'entry-1', dim: 'topic', value: '跑步' } })
    assert.equal(again.json.created, false, 'same key reuses the existing row')
    const retired = await call('/api/context/tags/retire', { method: 'POST', body: { ownerId: 'entry-1', dim: 'topic', value: '跑步', reason: 'owner-said-no' } })
    assert.equal(retired.status, 200)
    assert.equal(retired.json.changed, true)
    assert.deepEqual((await call('/api/context/tags?ownerId=entry-1')).json.tags.map((tag) => tag.state), ['retired'])
    const restored = await call('/api/context/tags/restore', { method: 'POST', body: { ownerId: 'entry-1', dim: 'topic', value: '跑步' } })
    assert.equal(restored.json.changed, true)
    assert.deepEqual((await call('/api/context/tags?ownerId=entry-1')).json.tags.map((tag) => tag.state), ['active'])
    // Validation: missing pieces / unsupported ownerKind / missing ownerId on GET.
    assert.equal((await call('/api/context/tags', { method: 'POST', body: { ownerId: 'entry-1', dim: 'topic' } })).status, 400)
    assert.equal((await call('/api/context/tags', { method: 'POST', body: { ownerId: 'entry-1', dim: 'topic', value: 'x', ownerKind: 'document' } })).status, 400)
    assert.equal((await call('/api/context/tags')).status, 400)
    // Clear auto tags only: owner tags stay, rule/process tags go.
    store.upsertContextTag({ subjectId: 'default', ownerKind: 'episode', ownerId: 'ep-9', dim: 'topic', value: '自动', source: 'rule' })
    store.upsertContextTag({ subjectId: 'default', ownerKind: 'episode', ownerId: 'ep-9', dim: 'time_band', value: 'morning', source: 'process' })
    const cleared = await call('/api/context/tags/clear', { method: 'POST', body: { sources: ['rule', 'process'] } })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.cleared, 2)
    assert.equal(store.listContextTagsForOwner('default', 'episode', 'ep-9').length, 0)
    assert.equal(store.listContextTagsForOwner('default', 'memory_entry', 'entry-1').length, 1, 'owner tags are untouched')
    // Unauthenticated request is rejected.
    assert.equal((await call('/api/context/tags?ownerId=entry-1', { token: null })).status, 401)
  })
})

test('settings/context: switches persist, notice ack is recorded once, /api/settings exposes read-only weights', async () => {
  await withServer(async ({ call }) => {
    const before = await call('/api/settings')
    assert.equal(before.json.context.enabled, true, 'v1.0 release default: on')
    assert.equal(before.json.context.autotag, true, 'v1.0 release default: on')
    assert.equal(before.json.context.noticeSeen, false)
    assert.equal(before.json.context.beta, 0.20)
    assert.deepEqual(before.json.context.weights, { topic: 0.30, entity: 0.25, scene: 0.20, state: 0.15, time_band: 0.10 })
    assert.equal(before.json.context.version, 'context-v1')
    const on = await call('/api/settings/context', { method: 'POST', body: { enabled: true, autotag: true, trace: false } })
    assert.equal(on.status, 200)
    assert.equal(on.json.context.enabled, true)
    assert.equal(on.json.context.autotag, true)
    assert.equal(on.json.context.trace, false)
    assert.equal(on.json.noticeRequired, true, 'first autotag enable needs the one-time notice acknowledgement')
    assert.equal(on.json.context.noticeSeen, false)
    const ack = await call('/api/settings/context', { method: 'POST', body: { acknowledgeNotice: true } })
    assert.equal(ack.json.context.noticeSeen, true)
    assert.equal(ack.json.noticeRequired, false)
    const later = await call('/api/settings/context', { method: 'POST', body: { enabled: false, autotag: true } })
    assert.equal(later.json.context.enabled, false)
    assert.equal(later.json.noticeRequired, false, 'already acknowledged → no second notice')
    const after = await call('/api/settings')
    assert.equal(after.json.context.enabled, false)
    assert.equal(after.json.context.autotag, true)
    assert.equal(after.json.context.trace, false)
    assert.equal(after.json.context.noticeSeen, true)
    // Bad types are ignored, not written through.
    const junk = await call('/api/settings/context', { method: 'POST', body: { enabled: 'yes', autotag: 1 } })
    assert.equal(junk.status, 200)
    assert.equal((await call('/api/settings')).json.context.enabled, false)
    // clearAutoTags clears auto tags and reports the count.
    const cleared = await call('/api/settings/context', { method: 'POST', body: { clearAutoTags: true } })
    assert.equal(cleared.status, 200)
    assert.equal(typeof cleared.json.cleared, 'number')
  })
})

test('entry detail exposes tags + guard; list items carry guard_policy', async () => {
  await withServer(async ({ store, call }) => {
    entry(store)
    store.upsertContextTag({ subjectId: 'default', ownerKind: 'memory_entry', ownerId: 'entry-1', dim: 'topic', value: '跑步' })
    store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'entry-1', policy: 'never_mention', confirmed: true })
    const detail = await call('/api/memory-entries/entry-1')
    assert.equal(detail.status, 200)
    assert.equal(detail.json.tags.some((tag) => tag.dim === 'topic' && tag.value === '跑步'), true)
    assert.equal(detail.json.guard.policy, 'never_mention')
    assert.equal(detail.json.guard.target_id, 'entry-1')
    const list = await call('/api/memory-entries?limit=10&offset=0')
    const item = list.json.items.find((row) => row.id === 'entry-1')
    assert.equal(item.guard_policy, 'never_mention')
    // A tag that is retired is still shown (state retired) so the owner can restore it.
    store.retireContextTag({ subjectId: 'default', ownerKind: 'memory_entry', ownerId: 'entry-1', dim: 'topic', value: '跑步' })
    const detail2 = await call('/api/memory-entries/entry-1')
    assert.equal(detail2.json.tags.some((tag) => tag.state === 'retired'), true)
    assert.equal(detail2.json.guard.policy, 'never_mention')
  })
})

test('guard set: explicit confirmed:true required, bad policy rejected, GET lists it, audit has no content', async () => {
  await withServer(async ({ store, call }) => {
    entry(store, 'entry-1', '敏感原文-不要外泄')
    const unconfirmed = await call('/api/guards', { method: 'POST', body: { targetKind: 'memory_entry', targetId: 'entry-1', policy: 'never_mention' } })
    assert.equal(unconfirmed.status, 400)
    assert.equal(unconfirmed.json.code, 'GUARD_CONFIRM_REQUIRED')
    assert.equal(store.listActiveGuards('default').length, 0, 'no guard is written without confirmation')
    const badPolicy = await call('/api/guards', { method: 'POST', body: { targetId: 'entry-1', policy: 'always_forget', confirmed: true } })
    assert.equal(badPolicy.status, 400)
    const missing = await call('/api/guards', { method: 'POST', body: { policy: 'private', confirmed: true } })
    assert.equal(missing.status, 400)
    const set = await call('/api/guards', { method: 'POST', body: { targetKind: 'memory_entry', targetId: 'entry-1', policy: 'private', confirmed: true, reason: 'owner-asked' } })
    assert.equal(set.status, 200, JSON.stringify(set.json))
    assert.equal(set.json.created, true)
    const list = await call('/api/guards')
    assert.equal(list.status, 200)
    assert.equal(list.json.items.length, 1)
    assert.deepEqual(
      [list.json.items[0].target_kind, list.json.items[0].target_id, list.json.items[0].policy],
      ['memory_entry', 'entry-1', 'private'],
    )
    const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_guard_set'").get()
    assert.equal(audit.payload_json.includes('敏感原文'), false, 'audit never carries memory text')
    assert.equal(audit.payload_json.includes('entry-1'), true)
  })
})

test('guard revoke: 403 without C-08 authorization, then succeeds with a bound owner authorization', async () => {
  await withServer(async ({ store, call }) => {
    entry(store)
    const guardId = store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'entry-1', policy: 'never_mention', confirmed: true }).id
    const denied = await call(`/api/guards/${encodeURIComponent(guardId)}/revoke`, { method: 'POST', body: {} })
    assert.equal(denied.status, 403)
    assert.equal(denied.json.code, 'GUARD_REVOKE_AUTHORIZATION_REQUIRED')
    assert.equal(store.listActiveGuards('default').length, 1, 'denied revoke changes nothing')
    const liveEpoch = Number(store.getLifecycle('default').epoch)
    const auth = store.createOwnerAuthorization({
      authorizationId: `auth-${randomUUID()}`, subjectId: 'default', action: 'deleted', grantedBy: 'owner',
      decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
      grantorSessionRef: 'sess-1', grantorEpoch: liveEpoch, scope: { action: 'deleted' }, targets: [guardId],
    })
    const wrong = await call(`/api/guards/${encodeURIComponent(guardId)}/revoke`, {
      method: 'POST', body: { authorizationRef: auth.authorizationId, sessionRef: 'sess-other', epoch: liveEpoch },
    })
    assert.equal(wrong.status, 403, 'a different sessionRef does not lift a guard')
    const ok = await call(`/api/guards/${encodeURIComponent(guardId)}/revoke`, {
      method: 'POST', body: { authorizationRef: auth.authorizationId, sessionRef: 'sess-1', epoch: liveEpoch, reason: 'owner-lifted' },
    })
    assert.equal(ok.status, 200, JSON.stringify(ok.json))
    assert.equal(ok.json.changed, true)
    assert.equal((await call('/api/guards')).json.items.length, 0)
    const row = store.db.prepare('SELECT * FROM recall_guards WHERE id = ?').get(guardId)
    assert.ok(row && row.revoked_at !== null, 'revoked row is kept (not deleted)')
    const audit = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'context_guard_revoked'").get()
    assert.equal(Number(audit.n), 1)
  })
})

test('entry correction: POST stores old/new + audit, updates content, validation and 404', async () => {
  await withServer(async ({ store, call }) => {
    entry(store, 'entry-1', '旧内容：每周五跑步')
    const corrected = await call('/api/memory-entries/entry-1/correct', { method: 'POST', body: { content: '新内容：每周六游泳', reason: '本轮纠偏' } })
    assert.equal(corrected.status, 200, JSON.stringify(corrected.json))
    assert.equal(corrected.json.changed, true)
    assert.ok(corrected.json.correctionId)
    const row = store.db.prepare('SELECT content FROM memory_entries WHERE id = ?').get('entry-1')
    assert.equal(row.content, '新内容：每周六游泳')
    const correction = store.db.prepare('SELECT * FROM episode_corrections WHERE id = ?').get(corrected.json.correctionId)
    assert.equal(correction.old_content, '旧内容：每周五跑步')
    assert.equal(correction.new_content, '新内容：每周六游泳')
    assert.equal(correction.reason, '本轮纠偏')
    const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_correction'").get()
    assert.equal(JSON.parse(audit.payload_json).entry_id, 'entry-1')
    assert.equal(audit.payload_json.includes('旧内容'), false, 'audit stores hashes, not the body text')
    assert.equal((await call('/api/memory-entries/entry-1/correct', { method: 'POST', body: {} })).status, 400)
    assert.equal((await call('/api/memory-entries/missing-entry/correct', { method: 'POST', body: { content: 'x' } })).status, 404)
  })
})
