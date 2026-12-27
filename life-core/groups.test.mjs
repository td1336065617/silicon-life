/**
 * FR-46 / C-20 — management groups (v1.0 gap closure: HTTP + UI + export scope
 * + C-08 delete). Temp databases only; no real DB, no network beyond loopback.
 *
 * Covers: create/list/get + member counts; add/remove members (kinds are
 * memory_entry/episode/entity, never document); list filter by group (display
 * only); delete = C-08 + per-member tombstone/delete + receipt + audit; a
 * refused authorization or missing ledger leaves everything untouched; no
 * `active` switch; recall path never reads groups (NFR-22); export scope;
 * 3210 endpoints and page wiring.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import { listEntries } from './memory-entries.mjs'
import { createLifeUiServer } from './ui.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const UNAUTH = { allowUnauthenticated: true }
const UI_TOKEN = 'ui-groups-test-token-2026'
const HOUR = 3_600_000
const NOW = new Date(2026, 11, 27, 12, 0, 0).getTime()

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-groups-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  t.after(() => { try { gov.close() } catch {} })
  store.addSource({ id: 'src-g', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  return { dir, dbPath, store, gov, ledger: { ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm') } }
}

function addEpisode(store, id, content = `片段 ${id}`) {
  store.appendEpisode({
    id, subjectId: 'default', sessionId: 'sess-g', role: 'user', kind: 'turn_user', content, sourceId: 'src-g', createdAt: NOW,
  })
  return id
}

function addEntry(store, id, content = `条目 ${id}`) {
  addEpisode(store, `ep-${id}`, `来源 ${id}`)
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: `ep-${id}` }, { type: 'candidate', id: `cand-${id}` }]),
    created_at: NOW, updated_at: NOW,
  })
  return id
}

function addEntity(store, name = '某人') {
  return store.createEntity({ type: 'person', canonicalName: name, aliases: ['别名'], status: 'confirmed', actor: 'owner', now: NOW }).entity
}

function createGroup(store, name = '工作') {
  const g = store.createGroup({ name })
  return g.group.id
}

function grantDelete(store, overrides = {}) {
  const liveEpoch = Number(store.getLifecycle('default').epoch)
  return store.createOwnerAuthorization({
    authorizationId: `auth-group-${Math.random().toString(36).slice(2)}`, subjectId: 'default', action: 'deleted',
    grantedBy: 'owner', decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
    grantorSessionRef: 'sess-1', grantorEpoch: liveEpoch, scope: { action: 'deleted' }, targets: [],
    ...overrides,
  })
}

function deleteAuth(store, dbPath, gov, auth, overrides = {}) {
  return {
    authorization: {
      authorizationRef: auth.authorizationId, sessionRef: 'sess-1', epoch: Number(store.getLifecycle('default').epoch),
      scope: { action: 'deleted' }, targets: [], authorizationValidator: gov, dbPath,
    },
    ...overrides,
  }
}

function auditCount(store, event) {
  return Number(store.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE event = ?').get(event).n)
}

function ledgerEvents(ledger) {
  try { return readLedgerEntries(ledger) } catch { return [] }
}

/* 1 ---------------------------------------------------------------------- */
test('groups: create/list/get, duplicate names reuse the row, empty counts, and kind/limit validation', (t) => {
  const { store } = setup(t)
  const created = store.createGroup({ name: '工作' })
  assert.equal(created.ok, true)
  assert.equal(created.created, true)
  assert.match(created.group.id, /^group:/)
  const dup = store.createGroup({ name: '工作' })
  assert.equal(dup.created, false)
  assert.equal(dup.group.id, created.group.id, 'same (subject, name) reuses the group row')
  const listed = store.listGroups('default')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].member_count, 0)
  assert.equal(store.getGroup(created.group.id, 'default').name, '工作')
  assert.equal(store.getGroup('group:missing', 'default'), null)
  assert.throws(() => store.createGroup({ name: '   ' }), (e) => e.code === 'CONTEXT_INVALID')
  assert.throws(() => store.createGroup({ name: 'x'.repeat(41) }), (e) => e.code === 'CONTEXT_INVALID')
  // C-20: membership kinds are memory_entry/episode/entity — never document.
  assert.throws(
    () => store.addItemToGroup({ groupId: created.group.id, ownerKind: 'document', ownerId: 'd1' }),
    (e) => e.code === 'CONTEXT_INVALID',
  )
  addEntry(store, 'entry-1')
  assert.throws(
    () => store.addItemToGroup({ groupId: 'group:missing', ownerKind: 'memory_entry', ownerId: 'entry-1' }),
    (e) => e.code === 'GROUP_NOT_FOUND',
  )
})

/* 2 ---------------------------------------------------------------------- */
test('groups: add/remove members of all three kinds, member counts, live flags and display-only entry groups', (t) => {
  const { store } = setup(t)
  const groupId = createGroup(store, '工作')
  addEntry(store, 'entry-1')
  addEntry(store, 'entry-2')
  const epId = addEpisode(store, 'ep-extra')
  const entity = addEntity(store, '某人')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.addItemToGroup({ groupId, ownerKind: 'episode', ownerId: epId })
  store.addItemToGroup({ groupId, ownerKind: 'entity', ownerId: entity.id })
  assert.equal(store.getGroup(groupId, 'default').member_count, 3)
  const members = store.listGroupMembers(groupId, 'default')
  assert.deepEqual(members.map((m) => [m.owner_kind, m.live]).sort(), [
    ['entity', true], ['episode', true], ['memory_entry', true],
  ])
  // Adding the same member twice is idempotent (one row).
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  assert.equal(store.getGroup(groupId, 'default').member_count, 3)
  // Display helper for the memory list.
  assert.deepEqual(store.listEntryGroups('default', ['entry-1', 'entry-2']).get('entry-1').map((g) => g.name), ['工作'])
  assert.equal(store.listEntryGroups('default', ['entry-2']).has('entry-2'), false)
  // Remove one; the group stays.
  assert.equal(store.removeItemFromGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' }), true)
  assert.equal(store.removeItemFromGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' }), false)
  assert.equal(store.getGroup(groupId, 'default').member_count, 2)
  assert.equal(store.listGroups('default').length, 1)
  assert.throws(
    () => store.removeItemFromGroup({ groupId, ownerKind: 'document', ownerId: 'd1' }),
    (e) => e.code === 'CONTEXT_INVALID',
  )
  // A member that was tombstoned elsewhere is reported as not live.
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-2' })
  store.softDeleteMemoryEntry('entry-2')
  const stale = store.listGroupMembers(groupId, 'default').find((m) => m.owner_id === 'entry-2')
  assert.equal(stale.live, false)
})

/* 3 ---------------------------------------------------------------------- */
test('groups: list filter is display-only — only member entries appear, and unfiltered lists are unchanged', (t) => {
  const { store } = setup(t)
  const groupId = createGroup(store, '工作')
  addEntry(store, 'entry-1')
  addEntry(store, 'entry-2')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  assert.deepEqual(listEntries(store, 'default', { group: groupId }).items.map((e) => e.id), ['entry-1'])
  assert.equal(listEntries(store, 'default', { group: groupId }).total, 1)
  assert.deepEqual(listEntries(store, 'default').items.map((e) => e.id).sort(), ['entry-1', 'entry-2'])
  // Unknown group = empty list, never an error.
  assert.equal(listEntries(store, 'default', { group: 'group:missing' }).total, 0)
  // A group holding entry-1 does not hide it from the unfiltered read path.
  assert.equal(listEntries(store, 'default', { status: 'active' }).items.length, 2)
})

/* 4 ---------------------------------------------------------------------- */
test('groups: no active/deleted switch column, and the recall path never reads groups (NFR-22)', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const columns = store.db.prepare('PRAGMA table_info(groups)').all().map((row) => row.name)
    assert.deepEqual(columns.sort(), ['created_at', 'id', 'name', 'sort_order', 'subject_id'])
    assert.equal(columns.includes('active'), false, 'groups have no active/deactivated field')
    assert.equal(columns.some((name) => /active|enabled|disabled|paused/.test(name)), false)
  } finally { store.close() }
  // Same forbidden-read surface as context-no-hard-isolation.test.mjs.
  const recallFiles = [
    join(HERE, 'core.mjs'), join(HERE, 'context.mjs'), join(HERE, 'recall-guard.mjs'),
    join(HERE, 'trust-gate.mjs'), join(HERE, '..', 'dsh-life-bundle', 'capture.js'),
  ]
  for (const file of recallFiles) {
    const source = readFileSync(file, 'utf8')
    assert.equal(/item_groups|FROM\s+groups\b|JOIN\s+groups\b|group_id/.test(source), false, `${file} must not read group tables`)
  }
})

/* 5 ---------------------------------------------------------------------- */
test('deleteGroup: C-08 is required (missing/invalid/bound mismatches) and every refusal writes nothing', (t) => {
  const { store, dbPath, gov, ledger } = setup(t)
  const groupId = createGroup(store, '工作')
  addEntry(store, 'entry-1')
  addEpisode(store, 'ep-extra')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.addItemToGroup({ groupId, ownerKind: 'episode', ownerId: 'ep-extra' })
  const before = { audit: auditCount(store, 'context_group_deleted'), ledger: ledgerEvents(ledger).length }
  // No authorization at all (governance attached → fail closed).
  assert.throws(() => store.deleteGroup(groupId, { ledger }), (e) => e.code === 'DELETE_AUTHORIZATION_REQUIRED')
  // Unknown authorization ref.
  assert.throws(() => store.deleteGroup(groupId, {
    ledger, authorization: { authorizationRef: 'auth-missing', sessionRef: 'sess-1', epoch: 1, scope: { action: 'deleted' }, targets: [], authorizationValidator: gov, dbPath },
  }), (e) => e.code === 'DELETE_AUTHORIZATION_NOT_FOUND')
  // Valid grant but a different execution session.
  const auth = grantDelete(store)
  assert.throws(() => store.deleteGroup(groupId, {
    ledger,
    authorization: { ...deleteAuth(store, dbPath, gov, auth).authorization, sessionRef: 'sess-other' },
  }), (e) => e.code === 'DELETE_AUTHORIZATION_SESSION_MISMATCH')
  // Target-bound grant used without naming targets.
  const bound = grantDelete(store, { targets: [groupId] })
  assert.throws(() => store.deleteGroup(groupId, { ledger, ...deleteAuth(store, dbPath, gov, bound) }),
    (e) => e.code === 'DELETE_AUTHORIZATION_TARGETS_REQUIRED')
  // Nothing was deleted or logged on any refusal.
  assert.ok(store.getGroup(groupId, 'default'))
  assert.equal(store.getMemoryEntry('entry-1').status, 'active')
  assert.equal(store.getEpisode('ep-extra').deleted, 0)
  assert.equal(auditCount(store, 'context_group_deleted'), before.audit)
  assert.equal(ledgerEvents(ledger).length, before.ledger, 'no tombstone appended on refusal')
  // Authorized but no ledger: refused before any row change.
  assert.throws(() => store.deleteGroup(groupId, { authorization: UNAUTH }),
    (e) => e.code === 'GROUP_DELETE_LEDGER_REQUIRED')
  assert.ok(store.getGroup(groupId, 'default'))
  assert.equal(store.getMemoryEntry('entry-1').status, 'active')
  // Unknown group with a valid (test) authorization is a no-op.
  const missing = store.deleteGroup('group:missing', { authorization: UNAUTH, ledger })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'unknown_group')
  assert.ok(store.getGroup(groupId, 'default'))
})

/* 6 ---------------------------------------------------------------------- */
test('deleteGroup: C-08 success deletes each member one by one (tombstone + reuse of delete paths), counts them, audits, and an old export cannot revive them', (t) => {
  const { store, dbPath, gov, ledger } = setup(t)
  const groupId = createGroup(store, '工作')
  addEntry(store, 'entry-1')
  const epId = addEpisode(store, 'ep-group')
  const entity = addEntity(store, '某人')
  const otherGroup = createGroup(store, '别的组')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.addItemToGroup({ groupId, ownerKind: 'episode', ownerId: epId })
  store.addItemToGroup({ groupId, ownerKind: 'entity', ownerId: entity.id })
  store.addItemToGroup({ groupId: otherGroup, ownerKind: 'memory_entry', ownerId: 'loose' })
  const exported = store.exportSubject('default')
  const auth = grantDelete(store)
  const out = store.deleteGroup(groupId, { ...deleteAuth(store, dbPath, gov, auth), ledger })
  assert.equal(out.ok, true)
  assert.deepEqual(out.counts, { memory_entries: 1, episodes: 1, entities: 1, not_found: 0 })
  assert.equal(out.removed.length, 3, 'the receipt names every member')
  assert.equal(out.items.length, 3)
  assert.ok(out.items.every((item) => item.deleted === true && item.tombstone_seq !== null))
  // Group row + its membership are gone; the other group is untouched.
  assert.equal(store.getGroup(groupId, 'default'), null)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM item_groups WHERE group_id = ?').get(groupId).n, 0)
  assert.ok(store.getGroup(otherGroup, 'default'))
  // Members went through the existing delete/tombstone paths.
  assert.equal(store.getMemoryEntry('entry-1').status, 'tombstoned')
  assert.equal(store.getEpisode(epId).deleted, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entities WHERE id = ?').get(entity.id).n, 0)
  // Tombstone events: one per member (entities via graph.deleteEntity's own event).
  const events = readLedgerEntries(ledger).filter((e) => e.kind === 'tombstone')
  assert.equal(events.filter((e) => e.scope === 'group_delete' && e.targets.includes(groupId)).length, 1, 'the group row has its own tombstone')
  assert.equal(events.filter((e) => e.scope === 'group_member_delete').length, 2)
  assert.equal(events.filter((e) => e.scope === 'entity_delete').length, 1)
  const targets = events.flatMap((e) => Array.isArray(e.targets) ? e.targets : [])
  assert.ok(targets.includes('entry-1') && targets.includes(epId) && targets.includes('episode:ep-1') === false)
  assert.ok(targets.includes(`episode:${epId}`))
  // Audit: one context_group_deleted with per-member receipt + counts.
  const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_group_deleted'").get()
  const payload = JSON.parse(audit.payload_json)
  assert.equal(payload.group_id, groupId)
  assert.equal(payload.members, 3)
  assert.deepEqual(payload.deleted, { memory_entries: 1, episodes: 1, entities: 1, not_found: 0 })
  assert.equal(payload.receipt.length, 3)
  assert.equal(payload.group_rows, 1)
  assert.equal(payload.authorization_ref, auth.authorizationId)
  // An old export (before the delete) cannot bring members back.
  const imported = store.importSubject(exported, { tombstones: targets })
  assert.equal(store.getMemoryEntry('entry-1').status, 'tombstoned', 'tombstoned entry stays dead')
  assert.equal(store.getEpisode(epId).deleted, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entities WHERE id = ?').get(entity.id).n, 0)
  assert.ok(imported)
  assert.equal(store.getGroup(groupId, 'default'), null, 'deleted group does not come back either')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM item_groups WHERE group_id = ?').get(groupId).n, 0)
})

/* 7 ---------------------------------------------------------------------- */
test('deleteGroup: a group whose members are already gone still tombstones the group and reports not_found', (t) => {
  const { store, ledger } = setup(t)
  const groupId = createGroup(store, '空组')
  addEntry(store, 'entry-1')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.softDeleteMemoryEntry('entry-1')
  const out = store.deleteGroup(groupId, { authorization: UNAUTH, ledger })
  assert.equal(out.ok, true)
  assert.deepEqual(out.counts, { memory_entries: 0, episodes: 0, entities: 0, not_found: 1 })
  assert.equal(out.items[0].reason, 'not_found')
  assert.equal(store.getGroup(groupId, 'default'), null)
  assert.equal(ledgerEvents(ledger).filter((e) => e.kind === 'tombstone' && e.scope === 'group_delete').length, 1)
  const payload = JSON.parse(store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'context_group_deleted'").get().payload_json)
  assert.equal(payload.deleted.not_found, 1)
})

/* 8 ---------------------------------------------------------------------- */
test('export scope: exportSubject({group}) carries only the group members and its grouping; unknown group is refused', (t) => {
  const { store } = setup(t)
  const groupId = createGroup(store, '工作')
  addEntry(store, 'entry-1')
  addEntry(store, 'entry-2')
  const epId = addEpisode(store, 'ep-in')
  addEpisode(store, 'ep-out')
  const entity = addEntity(store, '某人')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.addItemToGroup({ groupId, ownerKind: 'episode', ownerId: epId })
  store.addItemToGroup({ groupId, ownerKind: 'entity', ownerId: entity.id })
  store.upsertContextTag({ subjectId: 'default', ownerKind: 'memory_entry', ownerId: 'entry-1', dim: 'topic', value: '工作', source: 'owner' })
  store.upsertContextTag({ subjectId: 'default', ownerKind: 'memory_entry', ownerId: 'entry-2', dim: 'topic', value: '别的', source: 'owner' })
  const scoped = store.exportSubject('default', { group: groupId })
  assert.equal(scoped.group.id, groupId)
  assert.equal(scoped.group.name, '工作')
  assert.deepEqual(scoped.groups.map((g) => g.id), [groupId])
  assert.deepEqual(scoped.memoryEntries.map((row) => row.id), ['entry-1'])
  assert.deepEqual(scoped.episodes.map((row) => row.id), [epId])
  assert.deepEqual(scoped.entities.map((row) => row.id), [entity.id])
  assert.deepEqual(scoped.itemGroups.map((row) => [row.group_id, row.owner_kind, row.owner_id]).sort(), [
    [groupId, 'entity', entity.id], [groupId, 'episode', epId], [groupId, 'memory_entry', 'entry-1'],
  ])
  assert.deepEqual(scoped.contextTags.map((row) => row.owner_id), ['entry-1'], 'only member tags travel')
  // Non-member, subject-wide rows stay out of a scoped export.
  assert.deepEqual(scoped.diary, [])
  assert.deepEqual(scoped.documents, [])
  assert.deepEqual(scoped.candidates, [])
  assert.deepEqual(scoped.relationships, [])
  assert.throws(() => store.exportSubject('default', { group: 'group:missing' }), (e) => e.code === 'GROUP_NOT_FOUND')
})

/* 9 ---------------------------------------------------------------------- */
test('3210 page wiring: group filter selects, group management card, export scope select', async (t) => {
  const { call } = await withServer(t)
  const html = (await call('/')).text
  const source = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  assert.match(html, /id="entryGroupFilter"/)
  assert.match(html, /id="memoryGroupFilter"/)
  assert.match(html, /id="exportGroup"/)
  assert.match(html, /id="card-groups"/)
  assert.match(html, /id="groupAuth"/)
  assert.match(html, /id="groupCards"/)
  assert.match(html, /function loadGroups\(\)/)
  assert.match(html, /function groupDeleteArmed\(/)
  assert.match(html, /function exportGroupPackage\(/)
  assert.match(source, /url\.pathname === '\/api\/groups'/) // server handler, not part of the served page
  // Display-only disclaimer: groups are not a recall gate and have no switch.
  assert.match(html, /不是<\/b>召回门/)
})

async function withServer(t) {
  const { dir, dbPath, store, gov } = setup(t)
  const keyPath = join(dir, 'keys', 'backup.key')
  mkdirSync(join(dir, 'keys'), { recursive: true, mode: 0o700 })
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600 })
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov,
    ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm'), keyPath,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  return { dir, dbPath, store, gov, call, server }
}

/* 10 --------------------------------------------------------------------- */
test('GET/POST /api/groups + item add/remove: member counts, kind validation, 404 and 401', async (t) => {
  const { store, call } = await withServer(t)
  const created = await call('/api/groups', { method: 'POST', body: { name: '工作' } })
  assert.equal(created.status, 200, created.text)
  assert.equal(created.json.created, true)
  const groupId = created.json.group.id
  const dup = await call('/api/groups', { method: 'POST', body: { name: '工作' } })
  assert.equal(dup.status, 200)
  assert.equal(dup.json.created, false)
  assert.equal((await call('/api/groups', { method: 'POST', body: { name: '' } })).status, 400)
  addEntry(store, 'entry-1')
  addEpisode(store, 'ep-extra')
  const added = await call(`/api/groups/${encodeURIComponent(groupId)}/items`, { method: 'POST', body: { ownerKind: 'memory_entry', ownerId: 'entry-1' } })
  assert.equal(added.status, 200, added.text)
  assert.equal(added.json.changed, true)
  const again = await call(`/api/groups/${encodeURIComponent(groupId)}/items`, { method: 'POST', body: { ownerKind: 'memory_entry', ownerId: 'entry-1' } })
  assert.equal(again.json.changed, false, 'adding the same member twice is idempotent')
  const epAdded = await call(`/api/groups/${encodeURIComponent(groupId)}/items`, { method: 'POST', body: { ownerKind: 'episode', ownerId: 'ep-extra' } })
  assert.equal(epAdded.status, 200, epAdded.text)
  assert.equal((await call(`/api/groups/${encodeURIComponent(groupId)}/items`, { method: 'POST', body: { ownerKind: 'document', ownerId: 'd1' } })).status, 400)
  assert.equal((await call('/api/groups/group%3Amissing/items', { method: 'POST', body: { ownerKind: 'memory_entry', ownerId: 'entry-1' } })).status, 404)
  const list = await call('/api/groups')
  assert.equal(list.status, 200)
  assert.equal(list.json.items.length, 1)
  assert.equal(list.json.items[0].member_count, 2)
  assert.equal(list.json.items[0].members.length, 2)
  assert.equal(list.json.items[0].members.find((m) => m.owner_id === 'entry-1').preview, '条目 entry-1')
  // 401 without the capability token.
  assert.equal((await call('/api/groups', { token: null })).status, 401)
  const removed = await call(`/api/groups/${encodeURIComponent(groupId)}/items`, { method: 'DELETE', body: { ownerKind: 'memory_entry', ownerId: 'entry-1' } })
  assert.equal(removed.status, 200, removed.text)
  assert.equal(removed.json.changed, true)
  assert.equal((await call('/api/groups')).json.items[0].member_count, 1)
})

/* 11 --------------------------------------------------------------------- */
test('GET /api/memory-entries?group= and /api/memories?group= list only members and expose group names; /api/export?group= is scoped', async (t) => {
  const { store, call } = await withServer(t)
  addEntry(store, 'entry-1')
  addEntry(store, 'entry-2')
  addEpisode(store, 'ep-in')
  addEpisode(store, 'ep-out')
  const groupId = createGroup(store, '工作')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.addItemToGroup({ groupId, ownerKind: 'episode', ownerId: 'ep-in' })
  const entries = await call('/api/memory-entries?limit=20&group=' + encodeURIComponent(groupId))
  assert.equal(entries.status, 200, entries.text)
  assert.deepEqual(entries.json.items.map((item) => item.id), ['entry-1'])
  assert.equal(entries.json.group, groupId)
  assert.deepEqual(entries.json.items[0].groups.map((g) => g.name), ['工作'])
  const allEntries = await call('/api/memory-entries?limit=20')
  assert.equal(allEntries.json.total, 2, 'no group param = unfiltered list')
  const episodes = await call('/api/memories?limit=20&group=' + encodeURIComponent(groupId))
  assert.equal(episodes.status, 200, episodes.text)
  assert.deepEqual(episodes.json.items.map((item) => item.id), ['ep-in'])
  assert.deepEqual(episodes.json.items[0].groups.map((g) => g.name), ['工作'])
  assert.equal(episodes.json.group, groupId)
  const scoped = await call('/api/export?group=' + encodeURIComponent(groupId))
  assert.equal(scoped.status, 200, scoped.text)
  assert.deepEqual(scoped.json.memoryEntries.map((row) => row.id), ['entry-1'])
  assert.deepEqual(scoped.json.episodes.map((row) => row.id), ['ep-in'])
  assert.equal(scoped.json.group.id, groupId)
  assert.equal((await call('/api/export?group=' + encodeURIComponent('group:missing'))).status, 404)
  // Audit row for the scoped export names the group.
  const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'inferences_exported' ORDER BY created_at DESC LIMIT 1").get()
  assert.equal(JSON.parse(audit.payload_json).group.id, groupId)
})

/* 12 --------------------------------------------------------------------- */
test('DELETE /api/groups/:id: 400 without C-08, 403 on a bound mismatch (zero writes), then 200 with a per-member receipt', async (t) => {
  const { store, call, gov } = await withServer(t)
  addEntry(store, 'entry-1')
  addEpisode(store, 'ep-extra')
  const groupId = createGroup(store, '工作')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  store.addItemToGroup({ groupId, ownerKind: 'episode', ownerId: 'ep-extra' })
  const noAuth = await call(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE', body: {} })
  assert.equal(noAuth.status, 400, noAuth.text)
  assert.equal(noAuth.json.code, 'DELETE_AUTHORIZATION_REQUIRED')
  assert.ok(store.getGroup(groupId, 'default'), 'nothing deleted without authorization')
  assert.equal(store.getMemoryEntry('entry-1').status, 'active')
  // A valid grant bound to a different session: 403 and zero writes.
  const auth = grantDelete(store)
  const wrong = await call(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE', body: { authorizationRef: auth.authorizationId, sessionRef: 'sess-other', epoch: Number(store.getLifecycle('default').epoch) },
  })
  assert.equal(wrong.status, 403, wrong.text)
  assert.ok(['DELETE_AUTHORIZATION_SESSION_MISMATCH', 'DELETE_AUTHORIZATION_INVALID'].includes(wrong.json.code))
  assert.ok(store.getGroup(groupId, 'default'))
  assert.equal(store.getMemoryEntry('entry-1').status, 'active')
  assert.equal(store.getEpisode('ep-extra').deleted, 0)
  assert.equal(auditCount(store, 'context_group_deleted'), 0)
  // Target-bound grant: the request must name the group target.
  const bound = grantDelete(store, { targets: [`group:${groupId}`] })
  const ok = await call(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
    body: {
      authorizationRef: bound.authorizationId, sessionRef: 'sess-1',
      epoch: Number(store.getLifecycle('default').epoch), targets: [`group:${groupId}`],
    },
  })
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.json.ok, true)
  assert.deepEqual(ok.json.counts, { memory_entries: 1, episodes: 1, entities: 0, not_found: 0 })
  assert.equal(ok.json.items.length, 2)
  assert.ok(ok.json.items.every((item) => item.deleted === true))
  assert.equal(store.getGroup(groupId, 'default'), null)
  assert.equal(store.getMemoryEntry('entry-1').status, 'tombstoned')
  assert.equal(store.getEpisode('ep-extra').deleted, 1)
  assert.equal(auditCount(store, 'context_group_deleted'), 1)
  // Gone from the API and the group filter.
  assert.equal((await call('/api/groups')).json.items.length, 0)
  assert.equal((await call('/api/memory-entries?group=' + encodeURIComponent(groupId))).json.total, 0)
  assert.equal((await call(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE', body: {} })).status, 400)
  assert.ok(gov)
})

/* 13 --------------------------------------------------------------------- */
test('POST /api/export/package (group scope): the manifest and audit record the group and only member rows are counted', async (t) => {
  const { store, call } = await withServer(t)
  addEntry(store, 'entry-1')
  addEntry(store, 'entry-2')
  addEpisode(store, 'ep-extra')
  const groupId = createGroup(store, '工作')
  store.addItemToGroup({ groupId, ownerKind: 'memory_entry', ownerId: 'entry-1' })
  const res = await call('/api/export/package', { method: 'POST', body: { group: groupId } })
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.group.id, groupId)
  assert.equal(res.json.group.name, '工作')
  assert.equal(res.json.tableCounts.memoryEntries, 1, 'only the group member entry is packaged')
  assert.equal(res.json.tableCounts.groups, 1)
  const manifest = JSON.parse(readFileSync(res.json.manifestPath, 'utf8'))
  assert.equal(manifest.group.id, groupId)
  assert.equal(manifest.group.name, '工作')
  assert.equal(manifest.tableCounts.memoryEntries, 1)
  const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'export_created' ORDER BY created_at DESC LIMIT 1").get()
  assert.equal(JSON.parse(audit.payload_json).counts.memoryEntries, 1)
  // Unknown group: 404 and no file written.
  const bad = await call('/api/export/package', { method: 'POST', body: { group: 'group:missing' } })
  assert.equal(bad.status, 404, bad.text)
  assert.equal(bad.json.code, 'GROUP_NOT_FOUND')
})
