/**
 * v1.0 batch 5 (FR-49; C-25) — two-step import: read-only preview bound to
 * subject/session/epoch/scope/plan digest/fileSha256, single-use previewId,
 * commit re-check under the WriterLease with C-08 and a 409 PREVIEW_STALE when
 * anything changed. Real HTTP, temp files, no real life database.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'
import { IMPORT_PREVIEW_DIR, buildImportPlan, hashImportData, readImportPreview } from './import-preview.mjs'

const UI_TOKEN = 'ui-import-preview-test-token-2026'
const HOUR = 3_600_000

function seed(store) {
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', role: 'user', content: '来源片段：周五跑步' })
  store.addCandidate({ id: 'cand-1', subjectId: 'default', kind: 'fact', content: '周五跑步', sourceRef: 'ep-1' })
  store.insertMemoryEntry({
    id: 'mem-1', subject_id: 'default', kind: 'fact', content: '用户每周五跑步', status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'cand-1' }]),
    created_at: 1000, updated_at: 2000,
  })
  store.createDocument({ id: 'doc-1', subjectId: 'default', title: '跑步计划', contentMd: '每周五跑步五公里', author: 'owner' })
  store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'mem-1', policy: 'never_mention', confirmed: true, now: 3000 })
}

function tableCounts(store) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
  const out = {}
  for (const { name } of tables) out[name] = Number(store.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n)
  return out
}

/** Business tables only: the write-gate journal, audit and lease are the
 *  infrastructure of a rejected attempt, not imported data. */
const INFRA_TABLES = new Set(['writer_lease', 'writer_commits', 'write_gate_journal', 'audit_log', 'state_versions'])
function businessCounts(store) {
  const out = tableCounts(store)
  for (const name of INFRA_TABLES) delete out[name]
  return out
}

async function boot(t, { seedTarget = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-import-preview-'))
  const dbPath = join(dir, 'life.db')
  const source = new LifeStore(join(dir, 'source.db'), { backup: false })
  source.addSubject('default', 'test')
  source.ensureLifecycle('default')
  seed(source)
  const store = new LifeStore(dbPath, { backup: false })
  if (seedTarget) {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
  }
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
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
  const data = source.exportSubject('default')
  const fileSha256 = hashImportData(data)
  const lifecycle = store.getLifecycle('default')
  const authorize = (sessionRef = 'sess-1', epoch = Number(lifecycle.epoch)) => {
    const authorizationId = `auth-${randomUUID()}`
    store.createOwnerAuthorization({
      authorizationId, subjectId: 'default', action: 'imported', grantedBy: 'owner',
      decisionCode: 'owner_request', expiresAt: Date.now() + HOUR,
      grantorSessionRef: sessionRef, grantorEpoch: epoch, scope: { action: 'imported' },
      targets: [],
    })
    return authorizationId
  }
  const cleanup = async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { source.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, dbPath, store, source, gov, call, data, fileSha256, lifecycle, authorize, cleanup }
}

async function preview(c, { sessionRef = 'sess-1', epoch = Number(c.lifecycle.epoch), data = c.data, fileSha256 = c.fileSha256, schemaVersion } = {}) {
  const payload = { data, sessionRef, epoch }
  if (fileSha256 !== undefined) payload.fileSha256 = fileSha256
  if (schemaVersion !== undefined) payload.schemaVersion = schemaVersion
  return c.call('/api/import/preview', { method: 'POST', body: payload })
}

async function commit(c, view, { sessionRef = 'sess-1', epoch = Number(c.lifecycle.epoch), authorizationRef = null, data = c.data } = {}) {
  return c.call('/api/import/commit', {
    method: 'POST',
    body: {
      previewId: view.previewId, fileSha256: view.fileSha256, data,
      sessionRef, epoch, ...(authorizationRef ? { authorizationRef } : {}),
    },
  })
}

test('preview: read-only, no table writes, returns the bound fields and a 0600 one-hour preview file', async (t) => {
  const c = await boot(t)
  try {
    const before = tableCounts(c.store)
    const res = await preview(c)
    assert.equal(res.status, 200, res.text)
    assert.ok(res.json.previewId && res.json.previewId.startsWith('pv:'))
    for (const key of ['add', 'update', 'skip_tombstoned', 'skip_purged', 'conflicts', 'guards', 'schemaFrom', 'schemaTo', 'fileSha256', 'summary']) {
      assert.ok(Object.hasOwn(res.json, key), `missing ${key}`)
    }
    assert.equal(res.json.schemaFrom, 19)
    assert.equal(res.json.schemaTo, 19)
    assert.equal(res.json.fileSha256, c.fileSha256)
    assert.ok(res.json.add > 0, 'a fresh target has rows to add')
    assert.deepEqual(tableCounts(c.store), before, 'preview must not write any table')
    assert.equal(Number(c.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'import_committed'").get().n), 0)
    const dir = join(c.dir, IMPORT_PREVIEW_DIR)
    const files = readdirSync(dir)
    assert.equal(files.length, 1)
    const mode = statSync(join(dir, files[0])).mode & 0o777
    assert.equal(mode, 0o600, 'preview file must be 0600')
    const { record, error } = readImportPreview(c.dir, res.json.previewId)
    assert.equal(error, null)
    assert.ok(record.expiresAt - record.createdAt <= HOUR && record.expiresAt > record.createdAt)
    assert.equal(record.subjectId, 'default')
    assert.equal(record.sessionRef, 'sess-1')
    assert.equal(record.epoch, Number(c.lifecycle.epoch))
    assert.ok(Array.isArray(record.scope.tables) && record.scope.tables.includes('episodes'))
    assert.match(record.planDigest, /^[0-9a-f]{64}$/)
  } finally { await c.cleanup() }
})

test('preview: fresh rows count as add; re-preview after commit counts update (idempotent)', async (t) => {
  const c = await boot(t)
  try {
    const first = await preview(c)
    assert.equal(first.json.add > 0, true)
    assert.equal(first.json.update, 0)
    const auth = c.authorize()
    const committed = await commit(c, first.json, { authorizationRef: auth })
    assert.equal(committed.status, 200, committed.text)
    const again = await preview(c)
    assert.equal(again.status, 200, again.text)
    assert.equal(again.json.add, 0, 'everything already exists')
    assert.ok(again.json.update > 0, 'existing rows are counted as updates/merges')
  } finally { await c.cleanup() }
})

test('preview: tombstoned targets are skipped and counted (no resurrection)', async (t) => {
  const c = await boot(t)
  try {
    // A same-store tombstone: the episode id is dead in the target database.
    c.store.appendEpisode({ id: 'ep-1', subjectId: 'default', role: 'user', content: '旧的同 id 片段' })
    c.store.db.prepare("UPDATE episodes SET deleted = 1 WHERE id = 'ep-1'").run()
    const res = await preview(c)
    assert.equal(res.status, 200, res.text)
    assert.ok(res.json.skip_tombstoned >= 1, `expected tombstoned skips, got ${res.json.skip_tombstoned}`)
    const auth = c.authorize()
    const committed = await commit(c, res.json, { authorizationRef: auth })
    assert.equal(committed.status, 200, committed.text)
    const imported = c.store.db.prepare("SELECT COUNT(*) AS n FROM episodes WHERE id = 'ep-1' AND deleted = 0").get()
    assert.equal(Number(imported.n), 0, 'the tombstoned episode is not revived')
    const mem = c.store.db.prepare("SELECT COUNT(*) AS n FROM memory_entries WHERE id = 'mem-1'").get()
    assert.equal(Number(mem.n), 0, 'derived entry pointing at the tombstoned episode is skipped too')
  } finally { await c.cleanup() }
})

test('preview: purged inferences are skipped and counted via the purge watermark', async (t) => {
  const c = await boot(t)
  try {
    // Purge watermark: the latest inferences_purged audit row.
    c.store.recordAudit('default', 'inferences_purged', { at: Date.now(), purge_at: Date.now() + 1000 })
    const withInference = {
      ...c.data,
      relationships: [{
        id: 'rel-1', subject_id: 'default', target: 'alice', summary: '关系摘要', evidence_refs_json: '[]',
        updated_at: Date.now() - 10, evidence_count: 0, review_needed: 0, review_note: null, version: 1,
      }],
    }
    const res = await preview(c, { data: withInference, fileSha256: hashImportData(withInference) })
    assert.equal(res.status, 200, res.text)
    assert.ok(res.json.skip_purged >= 1, `expected purge skips, got ${res.json.skip_purged}`)
  } finally { await c.cleanup() }
})

test('preview: a package from a newer schema is refused with IMPORT_SCHEMA_TOO_NEW', async (t) => {
  const c = await boot(t)
  try {
    const before = tableCounts(c.store)
    const res = await preview(c, { schemaVersion: 20 })
    assert.equal(res.status, 409)
    assert.equal(res.json.code, 'IMPORT_SCHEMA_TOO_NEW')
    assert.deepEqual(tableCounts(c.store), before)
  } finally { await c.cleanup() }
})

test('commit: C-08 authorization is required; a rejected commit writes nothing and keeps the preview usable', async (t) => {
  const c = await boot(t)
  try {
    const pv = await preview(c)
    const before = tableCounts(c.store)
    const denied = await commit(c, pv.json)
    assert.equal(denied.status, 403)
    assert.equal(denied.json.code, 'IMPORT_AUTHORIZATION_REQUIRED')
    assert.deepEqual(tableCounts(c.store), before)
    // The preview is still usable with a valid authorization.
    const ok = await commit(c, pv.json, { authorizationRef: c.authorize() })
    assert.equal(ok.status, 200, ok.text)
  } finally { await c.cleanup() }
})

test('commit: a changed file hash is refused (PREVIEW_HASH_MISMATCH) and a consumed preview cannot be replayed', async (t) => {
  const c = await boot(t)
  try {
    const pv = await preview(c)
    const tampered = { ...c.data, episodes: [{ ...c.data.episodes[0], content: '被改过的文件' }] }
    const mismatch = await c.call('/api/import/commit', {
      method: 'POST',
      body: {
        previewId: pv.json.previewId, fileSha256: pv.json.fileSha256, data: tampered,
        sessionRef: 'sess-1', epoch: Number(c.lifecycle.epoch), authorizationRef: c.authorize(),
      },
    })
    assert.equal(mismatch.status, 409)
    assert.equal(mismatch.json.code, 'PREVIEW_HASH_MISMATCH')
    assert.equal(Number(c.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'import_committed'").get().n), 0)

    const ok = await commit(c, pv.json, { authorizationRef: c.authorize() })
    assert.equal(ok.status, 200, ok.text)
    const replay = await commit(c, pv.json, { authorizationRef: c.authorize() })
    assert.equal(replay.status, 409, replay.text)
    assert.ok(['PREVIEW_CONSUMED', 'PREVIEW_NOT_FOUND'].includes(replay.json.code), replay.json.code)
    assert.equal(Number(c.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'import_committed'").get().n), 1,
      'exactly one commit landed')
  } finally { await c.cleanup() }
})

test('commit: a tombstone added after the preview -> 409 PREVIEW_STALE, 0 writes, re-preview works', async (t) => {
  const c = await boot(t)
  try {
    const pv = await preview(c)
    c.store.appendEpisode({ id: 'ep-1', subjectId: 'default', role: 'user', content: '刚写入的同 id 片段' })
    c.store.db.prepare("UPDATE episodes SET deleted = 1 WHERE id = 'ep-1'").run()
    const before = businessCounts(c.store)
    const stale = await commit(c, pv.json, { authorizationRef: c.authorize() })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.code, 'PREVIEW_STALE')
    assert.ok(Array.isArray(stale.json.details?.reasons) && stale.json.details.reasons.length > 0)
    assert.deepEqual(businessCounts(c.store), before, 'a stale commit writes no business row')
    assert.equal(Number(c.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'import_committed'").get().n), 0)
    // Re-preview reflects the new tombstone and commits cleanly.
    const fresh = await preview(c)
    assert.ok(fresh.json.skip_tombstoned >= 1)
    const ok = await commit(c, fresh.json, { authorizationRef: c.authorize() })
    assert.equal(ok.status, 200, ok.text)
  } finally { await c.cleanup() }
})

test('commit: a guard changed after the preview -> 409 PREVIEW_STALE, 0 writes', async (t) => {
  const c = await boot(t)
  try {
    const pv = await preview(c)
    c.store.setGuard({ subjectId: 'default', targetKind: 'document', targetId: 'doc-1', policy: 'private', confirmed: true, now: Date.now() + 5 })
    const before = businessCounts(c.store)
    const stale = await commit(c, pv.json, { authorizationRef: c.authorize() })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.code, 'PREVIEW_STALE')
    assert.ok(stale.json.details.reasons.includes('GUARDS_CHANGED'), JSON.stringify(stale.json.details))
    assert.deepEqual(businessCounts(c.store), before, 'a stale commit writes no business row')
  } finally { await c.cleanup() }
})

test('commit: an epoch change after the preview -> 409 PREVIEW_STALE (bound epoch no longer matches)', async (t) => {
  const c = await boot(t)
  try {
    const pv = await preview(c)
    const nextEpoch = Number(c.lifecycle.epoch) + 1
    c.store.db.prepare("UPDATE lifecycle_states SET epoch = ? WHERE subject_id = 'default'").run(nextEpoch)
    const auth = c.authorize('sess-1', nextEpoch)
    const stale = await commit(c, pv.json, { authorizationRef: auth, epoch: nextEpoch })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.code, 'PREVIEW_STALE')
    const reasons = stale.json.details.reasons
    assert.ok(reasons.includes('EPOCH_CHANGED') || reasons.includes('LIFECYCLE_EPOCH_CHANGED'), JSON.stringify(reasons))
  } finally { await c.cleanup() }
})

test('preview summary: readable counts (deleted / guards) and never a private title or body', async (t) => {
  const c = await boot(t)
  try {
    // Package built WITH private content, so the preview sees a private guard + doc.
    c.source.setGuard({ subjectId: 'default', targetKind: 'document', targetId: 'doc-1', policy: 'private', confirmed: true, now: 4000 })
    const withPrivate = c.source.exportSubject('default', { includePrivate: true })
    assert.ok(withPrivate.documents.some((doc) => doc.id === 'doc-1'))
    const sha = hashImportData(withPrivate)
    // Target already has a newer version of the same document -> a conflict.
    c.store.createDocument({ id: 'doc-1', subjectId: 'default', title: '私密标题XYZ', contentMd: '机密正文XYZ', author: 'owner' })
    c.store.db.prepare("UPDATE documents SET current_version = 9 WHERE id = 'doc-1'").run()
    const res = await preview(c, { data: withPrivate, fileSha256: sha })
    assert.equal(res.status, 200, res.text)
    assert.ok(res.json.guards >= 2, 'both guards travel with the package')
    assert.ok(Array.isArray(res.json.summary.conflicts) && res.json.summary.conflicts.length >= 1)
    assert.ok(res.json.summary.skippedTombstoned >= 0)
    assert.match(res.json.summary.lines.join('\n'), /已删 \d+ 条不会恢复/)
    assert.match(res.json.summary.lines.join('\n'), /guard \d+ 条/)
    // No private text or title anywhere in the response.
    assert.equal(res.text.includes('机密正文XYZ'), false, 'private body must not leak')
    assert.equal(res.text.includes('私密标题XYZ'), false, 'private title must not leak')
    // The summary has readable conflict rows with title/timestamp (or privacy marker).
    for (const conflict of res.json.summary.conflicts) {
      assert.ok(Object.hasOwn(conflict, 'title') && Object.hasOwn(conflict, 'at'))
    }
  } finally { await c.cleanup() }
})

test('preview file store: single use, expiry refused on commit', async (t) => {
  const c = await boot(t)
  try {
    const pv = await preview(c)
    // Expire the preview file manually (TTL enforcement is by record.expiresAt).
    const { record } = readImportPreview(c.dir, pv.json.previewId)
    const path = join(c.dir, IMPORT_PREVIEW_DIR, `${pv.json.previewId}.json`)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }), { mode: 0o600 })
    const expired = await commit(c, pv.json, { authorizationRef: c.authorize() })
    assert.equal(expired.status, 409, expired.text)
    assert.equal(expired.json.code, 'PREVIEW_EXPIRED')
    assert.equal(Number(c.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'import_committed'").get().n), 0)
    assert.equal(existsSync(path), true, 'an expired preview is not consumed by a refused commit')
  } finally { await c.cleanup() }
})

test('v2.65.0 审计 P2-2: preview 的 people 墓碑检查也看 external_ids_json（与导入端一致）', async (t) => {
  const store = new LifeStore(':memory:')
  t.after(() => store.close())
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const data = {
    people: [{
      id: 'person:1', subject_id: 'default', external_id: '1000000001',
      external_ids_json: JSON.stringify(['openid-extra-1']), display_name: '用户',
      created_at: 1, updated_at: 1,
    }],
  }
  const tombstoned = buildImportPlan({ store, data, tombstones: ['openid-extra-1'], schemaFrom: 1, schemaTo: 17 })
  assert.equal(tombstoned.counts.people.skip_tombstoned, 1, 'extra external id tombstone skips the person')
  assert.equal(tombstoned.counts.people.add, 0)

  const fresh = buildImportPlan({ store, data, tombstones: [], schemaFrom: 1, schemaTo: 17 })
  assert.equal(fresh.counts.people.add, 1, 'without tombstone the person is a plain add')
  assert.equal(fresh.counts.people.skip_tombstoned, 0)

  const bad = buildImportPlan({
    store,
    data: { people: [{ ...data.people[0], external_ids_json: '{not-json' }] },
    tombstones: ['openid-extra-1'], schemaFrom: 1, schemaTo: 17,
  })
  assert.equal(bad.counts.people.add, 1, 'bad external_ids_json is treated as []')
})
