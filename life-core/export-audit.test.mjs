/**
 * v1.0 batch 5 (FR-49; C-25) — auditable export: encrypted `.life` + signed
 * manifest with schemaVersion/tableCounts/guardsCount/fileSha256/generatedAt,
 * `private` content excluded without C-08 (body, evidence pointing at it,
 * derived copies), `never_mention` guards travelling with the package,
 * `audit_log(export_created)` (no content), and the schema-too-new refusal.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'
import { decryptBackup } from './encryption.mjs'
import { hashImportData } from './import-preview.mjs'

const UI_TOKEN = 'ui-export-audit-test-token-2026'
const HOUR = 3_600_000

function seed(store) {
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', role: 'user', content: '来源片段：普通内容' })
  store.addCandidate({ id: 'cand-1', subjectId: 'default', kind: 'fact', content: '普通候选', sourceRef: 'ep-1' })
  store.insertMemoryEntry({
    id: 'mem-secret', subject_id: 'default', kind: 'fact', content: '机密正文XYZ：只该在有授权时导出', status: 'active',
    tier: 'standard', derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'cand-1' }]), created_at: 1000, updated_at: 2000,
  })
  store.insertMemoryEntry({
    id: 'mem-plain', subject_id: 'default', kind: 'fact', content: '普通记忆', status: 'active',
    tier: 'standard', derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep-1' }, { type: 'candidate', id: 'cand-1' }]), created_at: 1001, updated_at: 2001,
  })
  // An evidence row pointing at the private memory and a derived diary copy.
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at)
    VALUES ('rel-1', 'default', 'alice', '按私密条目来的推断', ?, 3000)`).run(JSON.stringify([{ type: 'memory_entry', id: 'mem-secret' }]))
  store.addDiary({ id: 'diary-1', subjectId: 'default', day: '2026-12-26', text: '包含私密条目来源的日记', sourceRefs: ['mem-secret'] })
  store.createDocument({ id: 'doc-1', subjectId: 'default', title: '公开资料', contentMd: '公开正文', author: 'owner' })
}

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-export-audit-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  seed(store)
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const keyPath = join(dir, 'keys', 'backup.key')
  mkdirSync(join(dir, 'keys'), { recursive: true, mode: 0o700 })
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600 })
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov, keyPath,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text, body: json }
  }
  const authorize = (action = 'exported', sessionRef = 'sess-1', epoch = Number(store.getLifecycle('default').epoch)) => {
    const authorizationId = `auth-${randomUUID()}`
    store.createOwnerAuthorization({
      authorizationId, subjectId: 'default', action, grantedBy: 'owner', decisionCode: 'owner_request',
      expiresAt: Date.now() + HOUR, grantorSessionRef: sessionRef, grantorEpoch: epoch, scope: { action }, targets: [],
    })
    return { authorizationId, sessionRef, epoch }
  }
  const cleanup = async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, dbPath, store, gov, keyPath, call, authorize, cleanup }
}

test('export package: encrypted .life + signed manifest with schema/counts/guards/hash/time', async (t) => {
  const c = await boot(t)
  try {
    const res = await c.call('/api/export/package', { method: 'POST', body: {} })
    assert.equal(res.status, 200, res.text)
    assert.ok(existsSync(res.json.destination), '.life package exists')
    assert.ok(existsSync(res.json.manifestPath), 'manifest exists')
    const manifest = JSON.parse(readFileSync(res.json.manifestPath, 'utf8'))
    for (const key of ['schemaVersion', 'tableCounts', 'guardsCount', 'fileSha256', 'generatedAt']) {
      assert.ok(Object.hasOwn(manifest, key), `manifest missing ${key}`)
    }
    assert.equal(manifest.schemaVersion, 18)
    assert.equal(manifest.schema_version, 18)
    assert.match(manifest.fileSha256, /^[0-9a-f]{64}$/)
    assert.ok(manifest.tableCounts.episodes >= 1)
    assert.ok(typeof manifest.guardsCount === 'number')
    // The package decrypts with the local key to the same export payload.
    const plain = join(c.dir, 'decrypted.json')
    decryptBackup(res.json.destination, plain, readFileSync(c.keyPath))
    const parsed = JSON.parse(readFileSync(plain, 'utf8'))
    assert.equal(hashImportData(parsed), manifest.fileSha256)
    assert.ok(parsed.episodes.some((row) => row.id === 'ep-1'))
  } finally { await c.cleanup() }
})

test('export package: audit_log(export_created) carries counts, hash and schema but never content', async (t) => {
  const c = await boot(t)
  try {
    const res = await c.call('/api/export/package', { method: 'POST', body: {} })
    assert.equal(res.status, 200, res.text)
    const row = c.store.db.prepare("SELECT * FROM audit_log WHERE event = 'export_created' ORDER BY created_at DESC LIMIT 1").get()
    assert.ok(row, 'export_created audit row must exist')
    const payload = JSON.parse(row.payload_json)
    assert.equal(payload.schema_version, 18)
    assert.equal(payload.file_sha256, res.json.fileSha256)
    assert.ok(payload.counts && typeof payload.counts === 'object')
    assert.ok(payload.counts.episodes >= 1)
    assert.equal(JSON.stringify(payload).includes('普通记忆'), false, 'audit must not carry content')
    assert.equal(JSON.stringify(payload).includes('机密正文XYZ'), false)
  } finally { await c.cleanup() }
})

test('export: the JSON export keeps its shape and the legacy inferences_exported audit', async (t) => {
  const c = await boot(t)
  try {
    const res = await c.call('/api/export')
    assert.equal(res.status, 200)
    assert.ok(Array.isArray(res.json.relationships))
    assert.equal(res.json.schemaVersion, 18)
    assert.ok(c.store.db.prepare("SELECT 1 AS found FROM audit_log WHERE event = 'inferences_exported'").get())
  } finally { await c.cleanup() }
})

test('export: private content without C-08 is excluded (body, evidence pointing at it, derived copies) and counted', async (t) => {
  const c = await boot(t)
  try {
    c.store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'mem-secret', policy: 'private', confirmed: true, now: 5000 })
    const exported = c.store.exportSubject('default')
    assert.equal(exported.memoryEntries.some((row) => row.id === 'mem-secret'), false, 'private body is excluded')
    assert.equal(exported.memoryEntries.some((row) => row.id === 'mem-plain'), true, 'non-private rows stay')
    assert.equal(exported.relationships.some((row) => row.id === 'rel-1'), false, 'evidence pointing at the private target is excluded')
    assert.equal(exported.diary.some((row) => row.id === 'diary-1'), false, 'derived copy is excluded')
    assert.ok(exported.skipped_private >= 3, `skipped_private should count body+evidence+derived (got ${exported.skipped_private})`)
    assert.equal(exported.private_authorized, false)
    // never_mention guards are NOT private: they travel with the package.
    c.store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'mem-plain', policy: 'never_mention', confirmed: true, now: 5001 })
    const again = c.store.exportSubject('default')
    assert.equal(again.recallGuards.some((row) => row.policy === 'never_mention' && row.target_id === 'mem-plain'), true)
    assert.equal(again.neverMentionCount >= 1, true)
    // The package endpoint records skipped_private in the manifest.
    const res = await c.call('/api/export/package', { method: 'POST', body: {} })
    assert.equal(res.status, 200, res.text)
    assert.ok(res.json.skipped_private >= 3)
    assert.ok(res.json.manifest.skipped_private >= 3)
    assert.equal(res.json.manifest.private_authorized, false)
  } finally { await c.cleanup() }
})

test('export: C-08 authorization (action=exported) includes private content; an invalid authorization is refused', async (t) => {
  const c = await boot(t)
  try {
    c.store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'mem-secret', policy: 'private', confirmed: true, now: 5000 })
    const bad = await c.call('/api/export/package', {
      method: 'POST',
      body: { authorizationRef: 'auth-does-not-exist', sessionRef: 'sess-1', epoch: 1 },
    })
    assert.equal(bad.status, 403)
    assert.equal(bad.json.code, 'EXPORT_AUTHORIZATION_INVALID')

    const auth = c.authorize('exported')
    const ok = await c.call('/api/export/package', {
      method: 'POST',
      body: { authorizationRef: auth.authorizationId, sessionRef: auth.sessionRef, epoch: auth.epoch },
    })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ok.json.authorizationUsed, true)
    assert.equal(ok.json.skipped_private, 0)
    assert.equal(ok.json.manifest.private_authorized, true)
    const plain = join(c.dir, 'decrypted-private.json')
    decryptBackup(ok.json.destination, plain, readFileSync(c.keyPath))
    const parsed = JSON.parse(readFileSync(plain, 'utf8'))
    assert.equal(parsed.memoryEntries.some((row) => row.id === 'mem-secret'), true, 'private body included with C-08')
    assert.equal(parsed.relationships.some((row) => row.id === 'rel-1'), true)
  } finally { await c.cleanup() }
})

test('export: an authorization for a different action does not unlock private content', async (t) => {
  const c = await boot(t)
  try {
    c.store.setGuard({ subjectId: 'default', targetKind: 'memory_entry', targetId: 'mem-secret', policy: 'private', confirmed: true, now: 5000 })
    const wrongAction = c.authorize('imported')
    const res = await c.call('/api/export/package', {
      method: 'POST',
      body: { authorizationRef: wrongAction.authorizationId, sessionRef: wrongAction.sessionRef, epoch: wrongAction.epoch },
    })
    assert.equal(res.status, 403)
    assert.equal(res.json.code, 'EXPORT_AUTHORIZATION_INVALID')
  } finally { await c.cleanup() }
})
