/**
 * v2.20 — sleep compression v1: tolerant JSON extraction + invalid_output
 * retry (the model's chatty reply used to burn the nightly run with 0 ops),
 * gist -> derived_summary entry, and the owner pin that makes a gist recallable.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { DshModelAdapter, extractJsonValue, unwrapOpsValue } from './model.mjs'
import { runSleepSweep } from './sleep.mjs'
import { pinMemoryEntry } from './memory-entries.mjs'
import { createLifeUiServer } from './ui.mjs'

const NOW = new Date(2026, 11, 25, 23, 40, 0).getTime()
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'life-sleep-v220-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.addSource({ id: 'env1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
  return { dir, store }
}

function addEp(store, id, content = `episode ${id}`) {
  store.appendEpisode({ id, subjectId: 'default', content, createdAt: NOW - 5000, sourceId: 'env1' })
}

function addCandidate(store, id, content, episodeIds = [`ep-${id}`]) {
  for (const ep of episodeIds) addEp(store, ep, content)
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content, sourceRef: episodeIds[0],
    confidence: 0.75, createdAt: NOW - 1000,
    payload: { envelope: { ...ENV }, episodeIds, episode_id: episodeIds[0] },
  })
}

function addDerivedEntry(store, id, content, episodes = ['e1', 'e2']) {
  for (const ep of episodes) addEp(store, ep, `正文 ${ep}`)
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier: 'standard',
    derivation: 'derived_summary', injectable: 0, confidence: 0.8, importance: 0.7, strength: 1,
    evidence_refs_json: JSON.stringify([...episodes.map((ep) => ({ type: 'episode', id: ep })), { type: 'candidate', id: `cand-${id}` }]),
    created_at: NOW - 1000, updated_at: NOW - 1000,
  })
}

function cleanup(dir, store) {
  try { store?.close() } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}

const run = (store, dir, { model = null } = {}) => runSleepSweep({ store, model }, {
  now: NOW, subjectId: 'default', trigger: 'owner', stateRoot: dir,
})

test('extractJsonValue: plain / fenced / prose-wrapped / wrapper object / garbage', () => {
  assert.deepEqual(extractJsonValue('[{"op":"add"}]'), [{ op: 'add' }])
  assert.deepEqual(extractJsonValue('```json\n[1,2]\n```'), [1, 2])
  assert.deepEqual(extractJsonValue('好的，这是结果：[ {"a": 1} ] 完毕'), [{ a: 1 }])
  assert.deepEqual(extractJsonValue('{ "ops": [ {"op":"add"} ] }'), { ops: [{ op: 'add' }] })
  assert.equal(extractJsonValue('not json at all'), null)
  assert.equal(extractJsonValue(''), null)
  assert.deepEqual(unwrapOpsValue({ ops: [1] }), [1])
  assert.deepEqual(unwrapOpsValue({ operations: [2] }), [2])
  assert.deepEqual(unwrapOpsValue([3]), [3])
})

test('DshModelAdapter.abstract accepts a prose-wrapped fenced JSON array', async () => {
  const adapter = new DshModelAdapter({
    provider: 'deepseek', model: 'deepseek-chat', maxRetries: 0,
    stream: () => (async function* () {
      yield { type: 'text-delta', text: '好的：\n```json\n[{"op":"add","sourceIds":["c1"],"gist":"摘要"}]\n```' }
    })(),
  })
  const ops = await adapter.abstract({ candidates: [], entries: [] })
  assert.deepEqual(ops, [{ op: 'add', sourceIds: ['c1'], gist: '摘要' }])
})

test('invalid_output is retried within maxModelCallsPerRun and does not waste the run', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一', ['e1', 'e2'])
    let calls = 0
    const model = {
      async abstract() {
        calls += 1
        if (calls === 1) return 'not json'
        return [{ op: 'add', sourceIds: ['c1'], gist: '来自两段对话的摘要' }]
      },
    }
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'succeeded')
    assert.equal(calls, 2)
    assert.equal(result.parsed.modelAttempts.length, 2)
    assert.equal(result.parsed.modelAttempts[0].reason, 'invalid_output')
    assert.equal(result.parsed.modelAttempts[1].reason, 'ok')
    assert.equal(result.parsed.newIds.length, 1)
    const entries = store.listActiveMemoryEntries('default')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].derivation, 'derived_summary')
    assert.equal(Number(entries[0].injectable), 0)
    assert.ok((result.parsed.rejected?.by_reason?.invalid_output ?? 0) >= 1)
  } finally { cleanup(dir, store) }
})

test('all-invalid model output fails the run instead of a silent zero-op success', async () => {
  const { dir, store } = setup()
  try {
    addCandidate(store, 'c1', '候选一', ['e1', 'e2'])
    let calls = 0
    const model = { async abstract() { calls += 1; return 'still not json' } }
    const result = await run(store, dir, { model })
    assert.equal(result.status, 'failed')
    assert.match(String(result.error), /model_all_attempts_failed/)
    assert.equal(calls, 2)
    assert.equal(store.listActiveMemoryEntries('default').length, 0)
  } finally { cleanup(dir, store) }
})

test('pinMemoryEntry: derived_summary gist -> direct/injectable/core + audit, idempotent, subject-scoped', () => {
  const { dir, store } = setup()
  try {
    addDerivedEntry(store, 'g1', '一个 gist')
    const first = pinMemoryEntry(store, 'g1', { subjectId: 'default', now: NOW })
    assert.equal(first.ok, true)
    assert.equal(first.changed, true)
    const row = store.getMemoryEntry('g1')
    assert.equal(row.derivation, 'direct')
    assert.equal(Number(row.injectable), 1)
    assert.equal(row.tier, 'core')
    const again = pinMemoryEntry(store, 'g1', { subjectId: 'default', now: NOW })
    assert.equal(again.ok, true)
    assert.equal(again.changed, false)
    assert.equal(pinMemoryEntry(store, 'g1', { subjectId: 'someone-else' }).ok, false)
    const audits = store.db.prepare("select event from audit_log where event='memory_entry_pinned'").all()
    assert.equal(audits.length, 1)
  } finally { cleanup(dir, store) }
})

test('POST /api/memory-entries/:id/pin — 200 with token, 401 without, 404 for unknown', async () => {
  const TOKEN = 'sleep-v220-pin-token-0123456789'
  const { dir, store } = setup()
  addDerivedEntry(store, 'g2', '另一个 gist')
  const server = createLifeUiServer({ store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, body, token = true) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = TOKEN
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) })
    let json = null
    try { json = await res.json() } catch {}
    return { status: res.status, json }
  }
  try {
    assert.equal((await call('/api/memory-entries/g2/pin', {}, false)).status, 401)
    const ok = await call('/api/memory-entries/g2/pin', {})
    assert.equal(ok.status, 200)
    assert.equal(ok.json.changed, true)
    const row = store.getMemoryEntry('g2')
    assert.equal(row.derivation, 'direct')
    assert.equal(Number(row.injectable), 1)
    assert.equal(row.tier, 'core')
    assert.equal((await call('/api/memory-entries/nope/pin', {})).status, 404)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    cleanup(dir, store)
  }
})
