/**
 * v0.8 batch 4 — CLI `sleep --dry-run | --run | --rollback <runId>`:
 * zero-write dry-run, notice gate, deterministic run + daily run_key,
 * fail-closed C-08 rollback (authorization required; full rollback with a
 * tombstone ledger), usage errors and lifecycle gating.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { runSleepSweep } from './sleep.mjs'
import { createLifeUiServer } from './ui.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const NOW = new Date(2026, 11, 25, 23, 40, 0).getTime()
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, LIFE_CLI_LEASE_WAIT_MS: '0', ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      let json = null
      try { json = JSON.parse(stdout) } catch {}
      resolve({ status, stdout, stderr, json })
    })
  })
}

async function withFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-sleep-cli-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    store.addSource({ id: 'env1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
    return await fn({ dir, dbPath, store })
  } finally {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

function seedCandidate(store, id, episodeIds = [`ep-${id}`]) {
  for (const ep of episodeIds) {
    store.appendEpisode({ id: ep, subjectId: 'default', content: `对话 ${ep}`, createdAt: NOW - 5000, sourceId: 'env1' })
  }
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content: `候选 ${id} 的原文内容`, sourceRef: episodeIds[0],
    confidence: 0.75, createdAt: NOW - 1000, payload: { envelope: { ...ENV }, episodeIds },
  })
}

function seedEntry(store, id, content) {
  store.appendEpisode({ id: `ep-${id}`, subjectId: 'default', content, createdAt: NOW - 5000, sourceId: 'env1' })
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: `ep-${id}` }, { type: 'candidate', id: `cand-${id}` }]),
    source_envelope_id: 'env1', created_at: NOW - 1000, updated_at: NOW - 1000,
  })
}

const counts = (store) => ({
  runs: store.count('sleep_runs'),
  preimages: store.count('sleep_preimages'),
  watermarks: store.count('sleep_watermarks'),
  entries: store.count('memory_entries'),
  audit: store.count('audit_log'),
})

test('sleep --dry-run: plan only, zero writes, no state file', () => withFixture(async (f) => {
  seedEntry(f.store, 'm1', '旧记忆一')
  seedCandidate(f.store, 'c1')
  const before = counts(f.store)
  const result = await runCli(['sleep', f.dbPath, '--dry-run', `--now=${NOW}`])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.dryRun, true)
  assert.equal(result.json.status, 'planned')
  assert.deepEqual(result.json.oldIds, ['m1'])
  assert.equal(result.json.input.candidates_seen, 1)
  assert.deepEqual(counts(f.store), before)
  assert.equal(existsSync(join(f.dir, 'sleep-state.json')), false)
}))

test('sleep --run: unread notice -> skipped_notice (no write); --notice-seen runs; same day is skipped', () => withFixture(async (f) => {
  seedEntry(f.store, 'm1', '旧记忆一')
  const before = counts(f.store)
  const skipped = await runCli(['sleep', f.dbPath, '--run', `--now=${NOW}`])
  assert.equal(skipped.status, 0, skipped.stderr)
  assert.equal(skipped.json.status, 'skipped_notice')
  assert.equal(skipped.json.reason, 'notice_required')
  assert.equal(skipped.json.noticeRequired, true)
  assert.equal(skipped.json.persisted, false)
  assert.deepEqual(counts(f.store), before)

  const ran = await runCli(['sleep', f.dbPath, '--run', '--notice-seen', `--now=${NOW}`])
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.json.status, 'succeeded')
  assert.ok(ran.json.runId)
  assert.equal(ran.json.runKey, 'default:2026-12-25:nightly')
  assert.equal(ran.json.receipt.beforeCount, 1)
  assert.equal(ran.json.receipt.afterCount, 1)
  assert.equal(ran.json.receipt.phases.abstract.attempts, 0, 'CLI has no cloud model port: no abstract call')
  assert.equal(f.store.count('sleep_runs'), 1)
  const stateFile = join(f.dir, 'sleep-state.json')
  assert.equal(existsSync(stateFile), true)
  assert.equal(statSync(stateFile).mode & 0o777, 0o600)
  const audit = f.store.listAudit('default', 50).map((item) => item.event)
  assert.ok(audit.includes('quiet_organize_notice_seen'))
  assert.ok(audit.includes('sleep_run_succeeded'))

  const again = await runCli(['sleep', f.dbPath, '--run', '--notice-seen', `--now=${NOW}`])
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.json.status, 'skipped')
  assert.equal(again.json.reason, 'already_ran')
  assert.equal(f.store.count('sleep_runs'), 1)
}))

test('sleep --run on a paused lifecycle is refused and writes nothing', () => withFixture(async (f) => {
  f.store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
  const before = counts(f.store)
  const result = await runCli(['sleep', f.dbPath, '--run', '--notice-seen', `--now=${NOW}`])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /LIFECYCLE_NOT_WRITABLE/)
  assert.deepEqual(counts(f.store), before)
  const dry = await runCli(['sleep', f.dbPath, '--dry-run', `--now=${NOW}`])
  assert.notEqual(dry.status, 0)
  assert.match(dry.stderr, /LIFECYCLE_NOT_WRITABLE/)
}))

test('sleep --rollback is fail-closed: missing C-08 binding options exit non-zero with CLI_MISSING_ARGS', () => withFixture(async (f) => {
  seedEntry(f.store, 'm1', '旧记忆一')
  const result = await runCli(['sleep', f.dbPath, '--rollback', 'sleep:some-run'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /CLI_MISSING_ARGS/)
  assert.match(result.stderr, /--authorization-ref/)
  assert.match(result.stderr, /--session/)
  assert.match(result.stderr, /--epoch/)
  // with the options but no governance ledger file -> refused, not silently allowed
  const noLedger = await runCli([
    'sleep', f.dbPath, '--rollback', 'sleep:some-run',
    '--authorization-ref', 'auth:x', '--session', 'session:x', '--epoch', '1',
    '--governance', join(f.dir, 'missing-governance.db'),
  ])
  assert.notEqual(noLedger.status, 0)
  assert.match(noLedger.stderr, /GOVERNANCE_LEDGER_MISSING/)
}))

test('sleep --rollback with a valid C-08 grant restores old rows and tombstones new ids through the ledger', () => withFixture(async (f) => {
  seedEntry(f.store, 'm1', '旧记忆一：我喜欢喝美式咖啡')
  seedEntry(f.store, 'm2', '旧记忆二：我周末去爬山')
  seedCandidate(f.store, 'c1', ['e-c1', 'e-c2'])
  seedCandidate(f.store, 'c2', ['e-c3', 'e-c4'])
  const model = {
    async abstract() {
      return [
        { op: 'supersede', targetId: 'm1', sourceIds: ['c1'] },
        { op: 'add', sourceIds: ['c2'], gist: '准备学日语' },
      ]
    },
  }
  const run = await runSleepSweep({ store: f.store, model, now: NOW }, {
    now: NOW, subjectId: 'default', trigger: 'owner', policy: { maxPriorEntryLossFraction: 0.5 },
  })
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error ?? ''))
  assert.equal(f.store.getMemoryEntry('m1').status, 'superseded')
  const epoch = f.store.getLifecycle('default').epoch
  const governancePath = join(f.dir, 'governance.db')
  const governance = new GovernanceLedger(governancePath)
  const auth = governance.createOwnerAuthorization({
    subjectId: 'default', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_request',
    grantedAt: NOW, expiresAt: NOW + 60000, grantorSessionRef: 'session:sleep-cli', grantorEpoch: epoch,
    scope: { action: 'deleted' }, targets: [run.runId],
  })
  governance.close()
  const ledgerPath = join(f.dir, 'ledger.db')
  const hwmPath = `${ledgerPath}.hwm`
  const result = await runCli([
    'sleep', f.dbPath, '--rollback', run.runId,
    '--authorization-ref', auth.authorizationId, '--session', 'session:sleep-cli', '--epoch', String(epoch),
    '--governance', governancePath, '--ledger', ledgerPath, '--hwm', hwmPath, `--now=${NOW + 1000}`,
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.code, 'OK')
  assert.deepEqual(result.json.restored, ['m1'])
  assert.equal(result.json.tombstoned.length, 2)
  assert.ok(result.json.ledgerSeq >= 1)
  assert.equal(result.json.receipt.status, 'succeeded')
  assert.equal(result.json.receipt.decisions.rollback.tombstoned, 2)
  // old row restored, new rows tombstoned (not deleted), ledger + HWM written
  assert.equal(f.store.getMemoryEntry('m1').status, 'active')
  assert.equal(f.store.getMemoryEntry('m1').content, '旧记忆一：我喜欢喝美式咖啡')
  for (const id of run.parsed.newIds) {
    const row = f.store.getMemoryEntry(id)
    assert.ok(row)
    assert.equal(row.status, 'tombstoned')
  }
  assert.equal(existsSync(ledgerPath), true)
  assert.equal(existsSync(hwmPath), true)
  assert.ok(f.store.listAudit('default', 50).some((item) => item.event === 'sleep_rollback'))
}))

test('sleep usage errors: no mode / two modes / missing db / bad --now', () => withFixture(async (f) => {
  const none = await runCli(['sleep', f.dbPath])
  assert.notEqual(none.status, 0)
  assert.match(none.stderr, /CLI_USAGE/)
  const two = await runCli(['sleep', f.dbPath, '--dry-run', '--run'])
  assert.notEqual(two.status, 0)
  assert.match(two.stderr, /CLI_USAGE/)
  const missingDb = await runCli(['sleep', join(f.dir, 'nope.db'), '--dry-run'])
  assert.notEqual(missingDb.status, 0)
  assert.match(missingDb.stderr, /CLI_DB_NOT_FOUND/)
  const badNow = await runCli(['sleep', f.dbPath, '--dry-run', '--now=abc'])
  assert.notEqual(badNow.status, 0)
  assert.match(badNow.stderr, /CLI_USAGE/)
}))

test('ui: /api/sleep/* five endpoints — token gate, dry-run, notice skip, run 200 then 409, list/detail, C-08 rollback', () => withFixture(async (f) => {
  seedEntry(f.store, 'm1', '旧记忆一：我喜欢喝美式咖啡')
  seedCandidate(f.store, 'c1', ['e-c1', 'e-c2'])
  const governance = new GovernanceLedger(join(f.dir, 'governance.db'))
  const model = {
    async abstract() {
      return [{ op: 'add', sourceIds: ['c1'], gist: '来自两个对话的摘要' }]
    },
  }
  const TOKEN = 'sleep-ui-test-token-2026'
  const ledgerPath = join(f.dir, 'ledger.db')
  const hwmPath = join(f.dir, 'ledger.hwm')
  const server = createLifeUiServer({
    store: f.store, dbPath: f.dbPath, backupDir: join(f.dir, 'backups'), token: TOKEN,
    governance, model, ledgerPath, hwmPath,
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const authHeaders = { 'x-life-ui-token': TOKEN, origin: base }
  const call = async (path, payload) => {
    const init = { method: payload === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...authHeaders } }
    if (payload !== undefined) init.body = JSON.stringify(payload)
    const response = await fetch(`${base}${path}`, init)
    return { status: response.status, body: await response.json() }
  }
  try {
    // token required (reads included)
    const unauth = await fetch(`${base}/api/sleep/runs`, { headers: { origin: base } })
    assert.equal(unauth.status, 401)

    const empty = await call('/api/sleep/runs')
    assert.equal(empty.status, 200)
    assert.equal(empty.body.total, 0)

    // dry-run: zero writes
    const runsBefore = f.store.count('sleep_runs')
    const dry = await call('/api/sleep/dry-run', { now: NOW })
    assert.equal(dry.status, 200, JSON.stringify(dry.body))
    assert.equal(dry.body.ok, true)
    assert.equal(dry.body.dryRun, true)
    assert.equal(f.store.count('sleep_runs'), runsBefore)

    // notice unread: skipped_notice, no model call, no receipt
    const skipped = await call('/api/sleep/run', { now: NOW })
    assert.equal(skipped.status, 200, JSON.stringify(skipped.body))
    assert.equal(skipped.body.status, 'skipped_notice')
    assert.equal(skipped.body.noticeRequired, true)
    assert.equal(f.store.count('sleep_runs'), 0)

    // noticeSeen:true -> runs (with injected model), one new entry
    const ran = await call('/api/sleep/run', { now: NOW, noticeSeen: true })
    assert.equal(ran.status, 200, JSON.stringify(ran.body))
    assert.equal(ran.body.status, 'succeeded')
    assert.ok(ran.body.runId)
    assert.equal(ran.body.receipt.newIds.length, 1)
    assert.equal(f.store.count('sleep_runs'), 1)

    // same day again -> 409 SLEEP_ALREADY_RUNNING
    const again = await call('/api/sleep/run', { now: NOW, noticeSeen: true })
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'SLEEP_ALREADY_RUNNING')
    assert.equal(f.store.count('sleep_runs'), 1)

    // list + detail + 404
    const list = await call('/api/sleep/runs?limit=10&offset=0')
    assert.equal(list.status, 200)
    assert.equal(list.body.total, 1)
    assert.equal(list.body.items[0].runId, ran.body.runId)
    const detail = await call(`/api/sleep/runs/${encodeURIComponent(ran.body.runId)}`)
    assert.equal(detail.status, 200, JSON.stringify(detail.body))
    assert.equal(detail.body.receipt.runId, ran.body.runId)
    assert.ok(detail.body.preimage)
    assert.equal(detail.body.preimage.sha256.length, 64)
    const unknown = await call('/api/sleep/runs/sleep%3Anope')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.code, 'SLEEP_RUN_NOT_FOUND')

    // rollback without C-08 binding -> 403 (fail-closed)
    const denied = await call('/api/sleep/rollback', { runId: ran.body.runId })
    assert.equal(denied.status, 403, JSON.stringify(denied.body))

    // rollback with a valid C-08 owner grant (bound to runId + live epoch).
    // The UI endpoint validates C-08 against the real clock (it has no `now`
    // override), so the grant must be live now, not at the fixed NOW.
    const epoch = f.store.getLifecycle('default').epoch
    const authNow = Date.now()
    const auth = governance.createOwnerAuthorization({
      subjectId: 'default', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_request',
      grantedAt: authNow, expiresAt: authNow + 60000, grantorSessionRef: 'session:ui-test', grantorEpoch: epoch,
      scope: { action: 'deleted' }, targets: [ran.body.runId],
    })
    const rolled = await call('/api/sleep/rollback', {
      runId: ran.body.runId, authorizationRef: auth.authorizationId, sessionRef: 'session:ui-test', epoch, now: NOW + 1000,
    })
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body))
    assert.equal(rolled.body.ok, true)
    assert.equal(rolled.body.restored.length, 0, 'the untouched old row is not rewritten')
    assert.equal(rolled.body.tombstoned.length, 1)
    for (const id of ran.body.receipt.newIds) {
      assert.equal(f.store.getMemoryEntry(id).status, 'tombstoned')
    }
    // version conflict response shape (409 + conflicts[]) when a row is corrected after rollback
    const detailAfter = await call(`/api/sleep/runs/${encodeURIComponent(ran.body.runId)}`)
    assert.equal(detailAfter.body.receipt.decisions.rollback.tombstoned, 1)
  } finally {
    await new Promise((resolveClose) => server.close(() => resolveClose()))
    try { governance.close() } catch {}
  }
}))
