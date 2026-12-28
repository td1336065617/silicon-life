/**
 * v0.8 batch 3 — CLI: `embed --status | --backfill` and
 * `reindex --category=fts|embeddings|all`. Uses a local loopback HTTP shim
 * (deterministic 2-dim vectors) so it exercises the real EmbeddingClient,
 * egress gate, WriterLease and lifecycle checks without an external service.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { WriterLease } from './writer-lease.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))

function startShim() {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let parsed = {}
      try { parsed = JSON.parse(body || '{}') } catch {}
      requests.push({ url: req.url, body: parsed })
      const embeddings = (parsed.input ?? []).map((text) => (String(text).includes('甲') ? [1, 0.1] : [0.1, 1]))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model: parsed.model, embeddings }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, requests, url: `http://127.0.0.1:${port}` })
    })
  })
}

function seedDb(dbPath, { paused = false } = {}) {
  const store = new LifeStore(dbPath, { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    if (paused) store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '甲 第一条记忆', createdAt: 1000 })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '乙 第二条记忆', createdAt: 1001 })
    store.appendEpisode({ id: 'e3', subjectId: 'default', content: '丙 已删除的记忆', createdAt: 1002 })
    store.insertMemoryEntry({
      id: 'm1', subject_id: 'default', kind: 'fact', content: '甲 长期记忆', status: 'active',
      derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
      evidence_refs_json: JSON.stringify([
        { type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' },
      ]),
      created_at: 1003, updated_at: 1003,
    })
    store.deleteEpisode('e3')
  } finally {
    store.close()
  }
}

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

test('embed --status (read-only) reports configured identity, coverage and budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-cli-embed-status-'))
  const dbPath = join(dir, 'life.db')
  try {
    seedDb(dbPath)
    const status = await runCli(['embed', dbPath, '--status'])
    assert.equal(status.status, 0, status.stderr)
    assert.equal(status.json.ok, true)
    assert.equal(status.json.total, 3, 'e1, e2 + m1 (deleted e3 and non-injectable rows excluded)')
    assert.equal(status.json.fresh, 0)
    assert.equal(status.json.coverage, 0)
    assert.equal(status.json.status, 'disabled', 'fresh v4 meta is seeded disabled')
    assert.equal(status.json.configured.model, 'bge-small-zh-v1.5')
    assert.equal(status.json.configured.dim, 512)
    assert.equal(status.json.budget.local.rows, 0)
    // No vectors were written by a read-only status command.
    const store = new LifeStore(dbPath, { backup: false })
    try {
      assert.equal(store.count('embeddings'), 0)
      assert.equal(store.getEmbeddingMeta().status, 'disabled')
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed --backfill embeds under the lease, switches meta atomically, records local budget, is idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-cli-embed-backfill-'))
  const dbPath = join(dir, 'life.db')
  const shim = await startShim()
  try {
    seedDb(dbPath)
    const env = { LIFE_EMBED_MAX_ROWS_PER_DAY: '10' }
    const args = ['embed', dbPath, '--backfill', '--limit=10', '--model', 'test-m', '--dim', '2', '--url', shim.url]
    const first = await runCli(args, env)
    assert.equal(first.status, 0, first.stderr)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.attempted, 3)
    assert.equal(first.json.embedded, 3)
    assert.equal(first.json.switched, true)
    assert.equal(first.json.status, 'ready')
    assert.equal(shim.requests.length, 1)
    assert.equal(shim.requests[0].url, '/api/embed')
    assert.equal(shim.requests[0].body.model, 'test-m')
    assert.equal(shim.requests[0].body.input.length, 3)
    assert.ok(shim.requests[0].body.input.every((text) => text.length <= 4096))

    const store = new LifeStore(dbPath, { backup: false })
    try {
      const meta = store.getEmbeddingMeta()
      assert.equal(meta.model_id, 'test-m')
      assert.equal(Number(meta.dim), 2)
      assert.equal(meta.status, 'ready')
      assert.equal(Number(meta.total_rows), 3)
      assert.equal(Number(meta.embedded_rows), 3)
      assert.equal(store.count('embeddings'), 3)
    } finally {
      store.close()
    }
    const budgetFile = JSON.parse(readFileSync(join(dir, 'model-budget.json'), 'utf8'))
    assert.equal(budgetFile.local.embed.cap, 10)
    assert.equal(budgetFile.local.embed.rows, 3)
    assert.ok(budgetFile.local.embed.ms >= 0)
    assert.equal(typeof budgetFile.local.embed.date, 'string')

    const status = await runCli(['embed', dbPath, '--status', '--model', 'test-m', '--dim', '2', '--url', shim.url], env)
    assert.equal(status.json.status, 'ready')
    assert.equal(status.json.coverage, 1)
    assert.equal(status.json.fresh, 3)

    // Second run is idempotent: fresh rows are skipped, nothing is sent.
    const second = await runCli(args, env)
    assert.equal(second.status, 0, second.stderr)
    assert.equal(second.json.embedded, 0)
    assert.equal(second.json.skipped, 3)
    assert.equal(shim.requests.length, 1)
  } finally {
    shim.server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed --backfill: daily row cap pauses (1 row reserved for query vectorization); loopback rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-cli-embed-budget-'))
  const dbPath = join(dir, 'life.db')
  const shim = await startShim()
  try {
    seedDb(dbPath)
    // cap 1 -> remaining for backfill = 1 - 0 - 1 reserved = 0
    const capped = await runCli(['embed', dbPath, '--backfill', '--model', 'test-m', '--dim', '2', '--url', shim.url], {
      LIFE_EMBED_MAX_ROWS_PER_DAY: '1',
    })
    assert.equal(capped.status, 0, capped.stderr)
    assert.equal(capped.json.budgetExceeded, true)
    assert.equal(capped.json.code, 'EMBED_BUDGET_EXCEEDED')
    assert.equal(capped.json.embedded, 0)
    assert.equal(shim.requests.length, 0, 'over-budget backfill must not call the embedding shim')

    // Non-loopback URL is refused before any fetch.
    const nonLoopback = await runCli(['embed', dbPath, '--backfill', '--url', 'http://10.0.0.5:11434'])
    assert.notEqual(nonLoopback.status, 0)
    assert.match(nonLoopback.stderr, /EMBED_NON_LOOPBACK/)
    assert.equal(shim.requests.length, 0)

    // dry-run plans without writes or embedding calls.
    const dry = await runCli(['embed', dbPath, '--backfill', '--dry-run', '--limit=5', '--model', 'test-m', '--dim', '2', '--url', shim.url], {
      LIFE_EMBED_MAX_ROWS_PER_DAY: '10',
    })
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(dry.json.dryRun, true)
    assert.equal(dry.json.pending, 3)
    assert.equal(shim.requests.length, 0)
    const store = new LifeStore(dbPath, { backup: false })
    try {
      assert.equal(store.count('embeddings'), 0)
      assert.equal(store.getEmbeddingMeta().status, 'disabled')
    } finally {
      store.close()
    }
  } finally {
    shim.server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed/reindex require an active lifecycle and the WriterLease', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-cli-embed-guards-'))
  const pausedDb = join(dir, 'paused.db')
  const activeDb = join(dir, 'active.db')
  const shim = await startShim()
  try {
    seedDb(pausedDb, { paused: true })
    const paused = await runCli(['embed', pausedDb, '--backfill', '--model', 'test-m', '--dim', '2', '--url', shim.url])
    assert.notEqual(paused.status, 0)
    assert.match(paused.stderr, /LIFECYCLE_NOT_WRITABLE/)
    const pausedReindex = await runCli(['reindex', pausedDb, '--category=fts'])
    assert.notEqual(pausedReindex.status, 0)
    assert.match(pausedReindex.stderr, /LIFECYCLE_NOT_WRITABLE/)
    assert.equal(shim.requests.length, 0)

    seedDb(activeDb)
    // Hold the writer lease in this process; the CLI must fail fast (waitMs=0).
    const lease = new WriterLease(activeDb, { holder: 'test-holder', ttlMs: 15000, busyTimeoutMs: 1000 })
    await lease.acquire({ waitMs: 0, ttlMs: 15000, autoRenew: false })
    try {
      const busy = await runCli(['reindex', activeDb, '--category=fts'])
      assert.notEqual(busy.status, 0)
      assert.match(busy.stderr, /WRITER_LEASE_BUSY|writer lease unavailable/)
    } finally {
      lease.close()
    }
    const afterRelease = await runCli(['reindex', activeDb, '--category=fts'])
    assert.equal(afterRelease.status, 0, afterRelease.stderr)
  } finally {
    shim.server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reindex --category=fts rebuilds both token indexes (deleted rows excluded); embeddings category resets and re-embeds atomically', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-cli-reindex-'))
  const dbPath = join(dir, 'life.db')
  const shim = await startShim()
  try {
    seedDb(dbPath)
    let store = new LifeStore(dbPath, { backup: false })
    try {
      // Corrupt the derived FTS indexes.
      store.db.exec('DELETE FROM episodes_fts_tokens')
      store.db.exec("DELETE FROM episodes_fts WHERE episode_id = 'e1'")
      store.db.exec('DELETE FROM memory_entries_fts')
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 0)
    } finally {
      store.close()
    }
    const fts = await runCli(['reindex', dbPath, '--category=fts'])
    assert.equal(fts.status, 0, fts.stderr)
    assert.equal(fts.json.fts.episodes, 2, 'deleted episode is not resurrected into the index')
    assert.equal(fts.json.fts.entries, 1)
    store = new LifeStore(dbPath, { backup: false })
    try {
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n, 2)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts').get().n, 2)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries_fts').get().n, 1)
      assert.equal(store.searchEpisodes('甲 第一条', 5)[0].id, 'e1')
      assert.equal(store.searchEntriesFts('长期记忆', 5)[0].id, 'm1')
    } finally {
      store.close()
    }

    // First backfill with model test-m.
    const args = ['embed', dbPath, '--backfill', '--model', 'test-m', '--dim', '2', '--url', shim.url]
    const backfill = await runCli(args, { LIFE_EMBED_MAX_ROWS_PER_DAY: '20' })
    assert.equal(backfill.status, 0, backfill.stderr)
    assert.equal(backfill.json.switched, true)

    // Leave an old-model row and wipe the current vectors, then reindex embeddings.
    store = new LifeStore(dbPath, { backup: false })
    try {
      store.db.prepare("DELETE FROM embeddings WHERE model = 'test-m'").run()
      store.upsertEmbedding({
        owner_type: 'episode', owner_id: 'e1', model: 'old-model', dim: 2,
        content_hash: 'deadbeef', vector: [1, 0], created_at: 1,
      })
    } finally {
      store.close()
    }
    const reindexed = await runCli(['reindex', dbPath, '--category=embeddings', '--model', 'test-m', '--dim', '2', '--url', shim.url], {
      LIFE_EMBED_MAX_ROWS_PER_DAY: '20',
    })
    assert.equal(reindexed.status, 0, reindexed.stderr)
    assert.equal(reindexed.json.embeddings.reset, true)
    assert.equal(reindexed.json.embeddings.switched, true)
    store = new LifeStore(dbPath, { backup: false })
    try {
      const rows = store.db.prepare('SELECT model, dim, COUNT(*) AS n FROM embeddings GROUP BY model, dim').all()
      assert.deepEqual(rows.map((row) => ({ model: row.model, dim: Number(row.dim), n: Number(row.n) })), [
        { model: 'test-m', dim: 2, n: 3 },
      ], 'old-model rows are cleared by the rebuild switch')
      const meta = store.getEmbeddingMeta()
      assert.equal(meta.model_id, 'test-m')
      assert.equal(meta.status, 'ready')
      assert.equal(Number(meta.embedded_rows), 3)
    } finally {
      store.close()
    }

    // dry-run changes nothing.
    const before = readFileSync(dbPath).length
    const dry = await runCli(['reindex', dbPath, '--category=all', '--dry-run', '--model', 'test-m', '--dim', '2', '--url', shim.url], {
      LIFE_EMBED_MAX_ROWS_PER_DAY: '20',
    })
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(dry.json.dryRun, true)
    assert.equal(dry.json.embeddings.wouldReset, true)
    store = new LifeStore(dbPath, { backup: false })
    try {
      assert.equal(store.count('embeddings'), 3)
      assert.equal(store.getEmbeddingMeta().status, 'ready')
    } finally {
      store.close()
    }
    assert.ok(existsSync(dbPath))
    assert.ok(before > 0)
  } finally {
    shim.server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('embed --backfill pages past already-fresh rows (repeat runs make progress)', async () => {
  // 2026-12-28 defect: `slice(0, maxRows)` then skip-fresh meant every
  // repeat --backfill re-read the same first page and embedded 0 new rows.
  const dir = mkdtempSync(join(tmpdir(), 'life-cli-embed-paging-'))
  const dbPath = join(dir, 'life.db')
  const shim = await startShim()
  try {
    const store = new LifeStore(dbPath, { backup: false })
    try {
      store.addSubject('default', 'test')
      store.ensureLifecycle('default')
      for (let i = 1; i <= 5; i++) {
        store.appendEpisode({ id: 'p' + i, subjectId: 'default', content: '分页记忆 ' + i, createdAt: 1000 + i })
      }
    } finally { store.close() }
    const env = { LIFE_EMBED_MAX_ROWS_PER_DAY: '20' }
    const args = ['embed', dbPath, '--backfill', '--limit=2', '--model', 'test-m', '--dim', '2', '--url', shim.url]
    const r1 = await runCli(args, env)
    assert.equal(r1.status, 0, r1.stderr)
    assert.equal(r1.json.embedded, 2)
    assert.equal(r1.json.switched, false)
    const r2 = await runCli(args, env)
    assert.equal(r2.status, 0, r2.stderr)
    assert.equal(r2.json.embedded, 2, 'second run must advance to the next page, not skip the first')
    assert.equal(r2.json.switched, false)
    const r3 = await runCli(args, env)
    assert.equal(r3.status, 0, r3.stderr)
    assert.equal(r3.json.embedded, 1)
    assert.equal(r3.json.switched, true)
    assert.equal(r3.json.status, 'ready')
    const r4 = await runCli(args, env)
    assert.equal(r4.json.embedded, 0, 'fully fresh DB is a no-op')
  } finally {
    shim.server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
