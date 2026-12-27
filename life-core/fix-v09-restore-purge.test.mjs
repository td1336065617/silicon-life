/**
 * v0.9 audit fix (core-严重): purge -> restore must not revive cleared
 * inferences.
 *
 *   1. `extractTombstones` reads `targets[]` (purge tombstones only put the ids
 *      there; `target_ref` is the scope label `processes:purge`).
 *   2. `restoreLifePackage` accepts `extraTombstones` from the live deletion
 *      ledger (`ledger.db`), which is a separate chain from the governance
 *      entries.
 *   3. `/api/restore-package` merges the deletion ledger tombstones itself, so
 *      a caller-supplied governance export without the purge tombstone still
 *      restores 0 inference rows.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { purgeInferences } from './process-privacy.mjs'
import { readLedgerEntries } from './delete-inventory.mjs'
import { HwmAnchorStore, buildLedgerChain, createLifePackage } from './backup-hwm.mjs'
import { restoreLifePackage } from './restore-package.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const HOUR = 3_600_000
const SUBJECT = 's1'
const UI_TOKEN = 'fix-v09-restore-purge-token-2026'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-fix-v09-restore-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedInferences(store, now) {
  store.db.prepare(`INSERT INTO relationships
    (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES ('rel1', ?, 'alice', '和 alice 相处轻松', '[]', ?, 2, 0, NULL, 3)`).run(SUBJECT, now - 1000)
  store.addRelationshipEvidence({
    id: 'relev1', subjectId: SUBJECT, relationshipId: 'rel1', evidenceKind: 'episode_mention',
    evidenceRef: 'episode:e1#h1', sourceKey: 'episode:e1', polarity: 'support',
    excerptHash: 'h1', observedAt: now - 2000, createdAt: now - 2000,
  })
  store.addRelationshipEvidence({
    id: 'relev2', subjectId: SUBJECT, relationshipId: 'rel1', evidenceKind: 'episode_mention',
    evidenceRef: 'episode:e2#h2', sourceKey: 'episode:e2', polarity: 'support',
    excerptHash: 'h2', observedAt: now - 1000, createdAt: now - 1000,
  })
  store.addAffectMarker({
    id: 'aff1', subjectId: SUBJECT, kind: 'warmth', intensity: 0.6,
    causeSummary: '对方回复变短', evidenceRefs: ['episode:e1#h1'], state: 'active',
    createdAt: now - 500, expiresAt: now + HOUR,
  })
  store.addHabitPattern({
    id: 'habit1', subjectId: SUBJECT, cue: '晚上', action: '先安静一会儿', createdAt: now - 500,
  })
  store.db.prepare(`INSERT INTO process_runs
    (id, run_key, process, subject_id, trigger, epoch, status, input_count, output_count, gates_json, started_at, finished_at)
    VALUES ('process_run:r1', 'r1', 'sentiment', ?, 'timer', 1, 'succeeded', 1, 1, '{}', ?, ?)`).run(SUBJECT, now - 400, now - 300)
  store.enqueueProcessItem({ process: 'sentiment', subjectId: SUBJECT, itemKey: 'ep:e1', payload: { episodeId: 'e1' }, dueAt: now, now })
  store.db.prepare(`INSERT OR IGNORE INTO process_state
    (process, subject_id, cursor_json, last_run_at, last_status, consecutive_failures, paused, updated_at)
    VALUES ('sentiment', ?, '{}', ?, 'succeeded', 0, 0, ?)`).run(SUBJECT, now - 300, now - 300)
  store.writeSelfState({
    subjectId: SUBJECT, layer: 'narrative', text: '我最近在学着把话说慢一点。',
    evidenceRefs: [], createdAt: now - 6000,
  })
  store.writeSelfState({
    subjectId: SUBJECT, layer: 'slow', text: '我和 alice 的相处让我更放松。',
    evidenceRefs: ['episode:e1'], source: 'narrative', createdAt: now - 5000,
  })
  store.writeSelfState({
    subjectId: SUBJECT, layer: 'mid', text: '这周我把一件事做完了。',
    evidenceRefs: ['episode:e1'], source: 'narrative', createdAt: now - 4000,
  })
  store.writeSelfState({
    subjectId: SUBJECT, layer: 'fast', text: '此刻有点松了一口气。',
    evidenceRefs: ['episode:e2'], source: 'sentiment', createdAt: now - 3000, expiresAt: now + HOUR,
  })
}

function buildFixture(t, { variant = 'no-tombstone' } = {}) {
  const dir = tempDir(t)
  const now = Date.now()
  const key = randomBytes(32)
  const signingKey = createHmac('sha256', key).update('life-package-sign').digest()
  const keyPath = join(dir, 'backup.key')
  writeFileSync(keyPath, key)

  const snapshotPath = join(dir, 'snapshot.db')
  const store = new LifeStore(join(dir, 'work.db'))
  store.addSubject(SUBJECT, 'test')
  store.createGenesis({ subjectId: SUBJECT, createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.createIdentityContract({ subjectId: SUBJECT })
  store.ensureLifecycle(SUBJECT)
  store.appendEpisode({
    id: 'ep-keep', subjectId: SUBJECT, kind: 'message', role: 'user',
    content: 'kept memory orchid', sourceId: 'src-keep', createdAt: now - 10_000,
  })
  seedInferences(store, now)
  store.backupTo(snapshotPath)
  store.close()

  // Purge a throw-away copy so the tombstone lands in the live deletion
  // ledger with the exact row ids, while the package snapshots the pre-purge state.
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const purgeCopyPath = join(dir, 'purge-copy.db')
  copyFileSync(snapshotPath, purgeCopyPath)
  const purgeStore = new LifeStore(purgeCopyPath, { backup: false })
  const purge = purgeInferences({
    store: purgeStore, subjectId: SUBJECT, actor: 'owner',
    authorization: { allowUnauthenticated: true }, ledger: { ledgerPath, hwmPath }, now,
  })
  purgeStore.close()
  assert.equal(purge.ok, true)
  const purgeTomb = readLedgerEntries({ ledgerPath, hwmPath }).find((event) => event.scope === 'process_purge')
  assert.ok(purgeTomb && Array.isArray(purgeTomb.targets) && purgeTomb.targets.length > 0)

  const authEvent = (entryId, action = 'restore') => ({
    kind: 'owner_authorization', entry_id: entryId, subject_id: SUBJECT, action,
    granted_by: 'owner', decision_code: 'owner_request', granted_at: now - 60_000,
    expires_at: now + HOUR, grantor_epoch: 1, grantor_session_ref: 'session:A',
    scope: { action }, targets: [],
  })
  const tombEvent = {
    kind: 'tombstone', target_ref: 'processes:purge', scope: 'process_purge',
    subject_id: SUBJECT, targets: purgeTomb.targets, recorded_at: now, at: now,
  }
  const events = variant === 'with-tombstone'
    ? [authEvent('auth-fix-v09-restore'), tombEvent]
    : [authEvent('auth-fix-v09-restore')]
  const entries = buildLedgerChain(events, { signingKey })
  const last = entries.at(-1)
  const entriesPath = join(dir, 'entries.json')
  writeFileSync(entriesPath, JSON.stringify(entries, null, 2))
  const anchorPath = join(dir, 'ledger.hwm.json')
  const anchorStore = new HwmAnchorStore(anchorPath, { signingKey, guarantee: 'file' })
  anchorStore.initialize()
  anchorStore.write({ seq: entries.length, headHash: last.record_hash, headSignature: last.signature })
  const packagePath = join(dir, 'life.db.life')
  createLifePackage({
    sourcePath: snapshotPath, destination: packagePath, encryptionKey: key, signingKey,
    manifest: {
      subject_id: SUBJECT, epoch: 1, lifecycle: { state: 'active', epoch: 1 },
      created_at: now - HOUR, reason: 'fix-v09',
    },
    ledgerSeq: entries.length, ledgerHeadHash: last.record_hash, now,
  })
  return {
    dir, now, key, keyPath, signingKey, packagePath, entriesPath, anchorPath, anchorStore, entries,
    ledgerPath, hwmPath, purgeTomb, authEvent,
  }
}

function inspectRestored(targetPath) {
  const db = new LifeStore(targetPath, { backup: false })
  try {
    const count = (table) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
    const layers = db.db.prepare('SELECT layer FROM self_state_versions ORDER BY layer').all().map((row) => row.layer)
    const rels = db.db.prepare('SELECT id, summary FROM relationships').all()
    return {
      relationships: count('relationships'),
      relationship_evidence: count('relationship_evidence'),
      affect_markers: count('affect_markers'),
      habit_patterns: count('habit_patterns'),
      process_runs: count('process_runs'),
      process_queue: count('process_queue'),
      process_state: count('process_state'),
      layers,
      summaries: rels.map((row) => row.summary),
      episodeKept: Boolean(db.db.prepare("SELECT 1 AS x FROM episodes WHERE id = 'ep-keep'").get()),
    }
  } finally {
    db.close()
  }
}

function restoreOptions(f, targetPath, overrides = {}) {
  return {
    packagePath: f.packagePath, targetPath, encryptionKey: f.key, signingKey: f.signingKey,
    entries: f.entries, anchorStore: f.anchorStore, anchorGuarantee: 'file',
    allowUntrustedAnchor: true, allowUnauthenticated: true,
    authorizationRef: 'auth-fix-v09-restore', sessionRef: 'session:A', epoch: 1,
    expectedSubjectId: SUBJECT, now: f.now, ...overrides,
  }
}

test('v0.9 fix: control (governance entries without the purge tombstone) revives the pre-purge snapshot', async (t) => {
  const f = buildFixture(t, { variant: 'no-tombstone' })
  const target = join(f.dir, 'restored-control.db')
  await restoreLifePackage(restoreOptions(f, target))
  const got = inspectRestored(target)
  assert.equal(got.relationship_evidence, 2)
  assert.equal(got.affect_markers, 1)
  assert.equal(got.habit_patterns, 1)
  assert.equal(got.process_runs, 1)
  assert.equal(got.summaries.includes('和 alice 相处轻松'), true)
})

test('v0.9 fix: a purge tombstone with ids only in targets[] filters every inference row on restore', async (t) => {
  const f = buildFixture(t, { variant: 'with-tombstone' })
  const target = join(f.dir, 'restored-tombstone.db')
  await restoreLifePackage(restoreOptions(f, target))
  const got = inspectRestored(target)
  assert.equal(got.relationship_evidence, 0, 'purged evidence must not revive')
  assert.equal(got.affect_markers, 0, 'purged affect markers must not revive')
  assert.equal(got.habit_patterns, 0)
  assert.equal(got.process_runs, 0)
  assert.equal(got.process_queue, 0)
  assert.equal(got.process_state, 0)
  assert.equal(got.relationships, 0, 'the purged relationship row must not revive')
  assert.deepEqual(got.layers, ['narrative'], 'slow/mid/fast stay gone; narrative survives')
  assert.equal(got.episodeKept, true)
  assert.equal(got.summaries.includes('和 alice 相处轻松'), false)
})

test('v0.9 fix: extraTombstones (live deletion ledger) filters the same rows without touching governance entries', async (t) => {
  const f = buildFixture(t, { variant: 'no-tombstone' })
  const target = join(f.dir, 'restored-extra.db')
  await restoreLifePackage(restoreOptions(f, target, { extraTombstones: [f.purgeTomb] }))
  const got = inspectRestored(target)
  assert.equal(got.relationship_evidence, 0)
  assert.equal(got.affect_markers, 0)
  assert.equal(got.habit_patterns, 0)
  assert.equal(got.relationships, 0)
  assert.deepEqual(got.layers, ['narrative'])
})

test('v0.9 fix: /api/restore-package merges the live deletion ledger tombstones even when entries carry none', async (t) => {
  const f = buildFixture(t, { variant: 'no-tombstone' })
  const livePath = join(f.dir, 'live.db')
  const live = new LifeStore(livePath)
  live.addSubject(SUBJECT, 'test')
  live.ensureLifecycle(SUBJECT)
  const gov = new GovernanceLedger(join(f.dir, 'governance.db'))
  const server = createLifeUiServer({
    store: live, dbPath: livePath, backupDir: join(f.dir, 'backups'), token: UI_TOKEN,
    ledgerPath: f.ledgerPath, hwmPath: f.hwmPath, governance: gov,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { live.close() } catch {}
    try { gov.close() } catch {}
  })
  live.createOwnerAuthorization({
    authorizationId: 'auth-fix-v09-restore', subjectId: SUBJECT, action: 'restore', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: f.now + HOUR, grantorSessionRef: 'session:A',
    grantorEpoch: 1, scope: { action: 'restore' }, targets: [],
  })
  const target = join(f.dir, 'ui-restored.db')
  const res = await fetch(`${base}/api/restore-package`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-life-ui-token': UI_TOKEN },
    body: JSON.stringify({
      package: f.packagePath, target, ledger: f.entriesPath, hwm: f.anchorPath, key: f.keyPath,
      subject: SUBJECT, authorizationRef: 'auth-fix-v09-restore', sessionRef: 'session:A',
      epoch: 1, ackManualAnchorAudit: true,
    }),
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.equal(existsSync(target), true)
  const got = inspectRestored(target)
  assert.equal(got.relationship_evidence, 0, 'UI restore must merge the deletion ledger tombstone')
  assert.equal(got.affect_markers, 0)
  assert.equal(got.habit_patterns, 0)
  assert.equal(got.process_runs, 0)
  assert.equal(got.relationships, 0)
  assert.deepEqual(got.layers, ['narrative'])
})
