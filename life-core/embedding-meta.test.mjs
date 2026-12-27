/**
 * v0.8 batch 3 — FR-22 / C-13: embedding client (loopback, no redirects,
 * timeout, vector validation), BLOB storage round-trip, model/dim identity,
 * content_hash freshness, coverage/status and the atomic meta switch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { contentHash } from './text-index.mjs'
import {
  EmbeddingClient, EmbeddingError, backfillEmbeddings, embeddingStatus, isVectorFresh,
  isLoopbackUrl, resolveEmbedConfig, DEFAULT_EMBED_MODEL, DEFAULT_EMBED_DIM,
  DEFAULT_EMBED_MAX_ROWS_PER_DAY,
} from './embeddings.mjs'
import { DEFAULT_MODEL_BUDGET_LIMITS, localEmbedRowsRemaining, ModelBudget, resolveModelBudgetLimits } from './budget.mjs'

function fakeResponse({ status = 200, body = {}, url = 'http://127.0.0.1:11434/api/embed' } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function makeStore() {
  return new LifeStore(':memory:', { backup: false })
}

function addEpisode(store, id, content, extra = {}) {
  store.appendEpisode({ id, subjectId: 'default', content, createdAt: extra.createdAt ?? 1000, ...extra })
}

function addEntry(store, id, content, extra = {}) {
  store.insertMemoryEntry({
    id,
    subject_id: 'default',
    kind: 'fact',
    content,
    status: extra.status ?? 'active',
    derivation: 'direct',
    injectable: extra.injectable ?? 1,
    confidence: 0.8,
    importance: extra.importance ?? 0.6,
    strength: 1,
    evidence_refs_json: JSON.stringify([
      { type: 'episode', id: extra.episodeId ?? 'ev-1' },
      { type: 'candidate', id: 'cand-1' },
    ]),
    source_envelope_id: extra.sourceEnvelopeId ?? null,
    created_at: 1000,
    updated_at: 1000,
  })
}

function deterministicClient({ model = 'test-embed', dim = 4, fail = null } = {}) {
  const calls = []
  return {
    model,
    dim,
    timeoutMs: 50,
    calls,
    async embed(texts) {
      calls.push(texts)
      if (fail) throw fail
      return texts.map((text) => {
        const vector = new Float32Array(dim)
        let seed = 0
        for (const ch of String(text)) seed = (seed * 31 + ch.codePointAt(0)) % 997
        for (let i = 0; i < dim; i += 1) vector[i] = ((seed + i * 7) % 13) + 1
        return vector
      })
    },
    async embedOne(text) {
      return (await this.embed([text]))[0]
    },
  }
}

test('client: loopback-only URL (parsed hostname) never fetches on rejection', () => {
  let fetches = 0
  const fetchImpl = async () => { fetches += 1; return fakeResponse() }
  for (const bad of [
    'http://10.0.0.5:11434',
    'http://127.0.0.1.evil.example:11434',
    'http://localhost.evil.example:11434',
    'http://127.0.0.1@evil.example:11434',
    'http://0.0.0.0:11434',
    'ftp://127.0.0.1:11434',
    'not a url',
  ]) {
    assert.throws(() => new EmbeddingClient({ url: bad, fetchImpl }), (error) => {
      assert.equal(error.code, 'EMBED_NON_LOOPBACK', bad)
      return true
    })
  }
  assert.equal(fetches, 0, 'no fetch may be attempted for a non-loopback URL')
  for (const good of ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/', 'http://localhost:11434', 'http://[::1]:11434']) {
    assert.equal(isLoopbackUrl(good), true, good)
  }
  assert.equal(isLoopbackUrl('http://127.0.0.1.evil.example'), false)
  const client = new EmbeddingClient({ url: 'http://127.0.0.1:11434/', fetchImpl })
  assert.equal(client.endpoint, 'http://127.0.0.1:11434/api/embed')
})

test('client: 3xx is rejected without following; response.url host must stay loopback', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return fakeResponse({ status: 302, body: { embeddings: [[1, 0]] } })
  }
  const client = new EmbeddingClient({ url: 'http://127.0.0.1:11434', dim: 2, fetchImpl, timeoutMs: 500 })
  await assert.rejects(() => client.embed(['hello']), (error) => error.code === 'EMBED_REDIRECT_REJECTED')
  assert.equal(seen.init.redirect, 'manual', 'redirects must never be followed')
  assert.equal(seen.init.method, 'POST')
  assert.ok(seen.init.signal, 'fetch must receive an AbortSignal')

  const redirected = new EmbeddingClient({
    url: 'http://127.0.0.1:11434', dim: 2, timeoutMs: 500,
    fetchImpl: async () => fakeResponse({ status: 200, url: 'http://10.0.0.9:11434/api/embed', body: { embeddings: [[1, 0]] } }),
  })
  await assert.rejects(() => redirected.embed(['hello']), (error) => error.code === 'EMBED_NON_LOOPBACK')
})

test('client: timeout, HTTP status, bad JSON and bad vectors map to stable codes', async () => {
  const hung = new EmbeddingClient({
    url: 'http://127.0.0.1:11434', dim: 2, timeoutMs: 30,
    fetchImpl: () => new Promise(() => {}),
  })
  const started = Date.now()
  await assert.rejects(() => hung.embed(['x']), (error) => error.code === 'EMBED_TIMEOUT')
  assert.ok(Date.now() - started < 1000, 'timeout must not hang')

  const http = new EmbeddingClient({
    url: 'http://127.0.0.1:11434', dim: 2, timeoutMs: 500,
    fetchImpl: async () => fakeResponse({ status: 503 }),
  })
  await assert.rejects(() => http.embed(['x']), (error) => error.code === 'EMBED_HTTP_503')

  const badJson = new EmbeddingClient({
    url: 'http://127.0.0.1:11434', dim: 2, timeoutMs: 500,
    fetchImpl: async () => ({ status: 200, ok: true, url: '', json: async () => { throw new Error('nope') } }),
  })
  await assert.rejects(() => badJson.embed(['x']), (error) => error.code === 'EMBED_BAD_RESPONSE')

  const floatOnly = (n) => Array.from({ length: n }, (_, i) => i + 1)
  for (const bad of [
    { embeddings: [[1, 0], [1, 0]] }, // count mismatch (2 vectors for 1 input)
    { embeddings: [[1, 0, 0]] }, // worse length
    { embeddings: [[NaN, 1]] },
    { embeddings: [[0, 0]] },
  ]) {
    const client = new EmbeddingClient({
      url: 'http://127.0.0.1:11434', dim: 2, timeoutMs: 500,
      fetchImpl: async () => fakeResponse({ body: bad }),
    })
    await assert.rejects(() => client.embed(['x']), (error) => error.code === 'EMBED_BAD_VECTOR')
  }
  const dimMismatch = new EmbeddingClient({
    url: 'http://127.0.0.1:11434', dim: 3, timeoutMs: 500,
    fetchImpl: async () => fakeResponse({ body: { embeddings: [[1, 0]] } }),
  })
  await assert.rejects(() => dimMismatch.embed(['x']), (error) => error.code === 'EMBED_BAD_VECTOR')
  assert.ok(floatOnly(2).length === 2)
})

test('client: L2 normalization, 4096-char clipping, empty input sends no request', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return fakeResponse({ body: { embeddings: [[3, 4]] } })
  }
  const client = new EmbeddingClient({ url: 'http://127.0.0.1:11434', dim: 2, fetchImpl, timeoutMs: 500 })
  assert.deepEqual(await client.embed([]), [])
  assert.equal(calls.length, 0, 'empty input must not send a request')

  const long = '字'.repeat(5000)
  const [vector] = await client.embed([long])
  assert.ok(vector instanceof Float32Array)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, 'bge-small-zh-v1.5')
  assert.equal(calls[0].input[0].length, 4096, 'text is clipped to 4096 characters')
  assert.ok(Math.abs(vector[0] - 0.6) < 1e-6 && Math.abs(vector[1] - 0.8) < 1e-6)
  const norm = Math.hypot(vector[0], vector[1])
  assert.ok(Math.abs(norm - 1) < 1e-6)
  const one = await client.embedOne('x')
  assert.equal(one.length, 2)
})

test('isVectorFresh + BLOB round-trip, strict length, idempotent upsert', () => {
  const store = makeStore()
  try {
    const vector = new Float32Array([0.6, 0.8])
    const hash = contentHash('hello world')
    store.upsertEmbedding({
      owner_type: 'episode', owner_id: 'e1', model: 'm1', dim: 2, normalize: 1,
      content_hash: hash, vector, created_at: 123,
    })
    const raw = store.db.prepare("SELECT vector, dim, normalize FROM embeddings WHERE owner_id = 'e1'").get()
    assert.equal(Number(raw.dim), 2)
    assert.equal(raw.vector.byteLength, 2 * 4, 'BLOB length is dim*4 (float32 LE)')
    assert.equal(Number(raw.normalize), 1)

    const loaded = store.loadEmbeddings({ ownerType: 'episode', ownerId: 'e1', model: 'm1', dim: 2 })
    assert.equal(loaded.length, 1)
    assert.ok(loaded[0].vector instanceof Float32Array)
    assert.ok(Math.abs(loaded[0].vector[0] - 0.6) < 1e-6)
    assert.equal(loaded[0].content_hash, hash)
    assert.equal(isVectorFresh(loaded[0], hash), true)
    assert.equal(isVectorFresh(loaded[0], contentHash('changed')), false)
    assert.equal(isVectorFresh(null, hash), false)
    assert.equal(isVectorFresh(loaded[0], ''), false)

    // Idempotent upsert: same PK updates in place.
    store.upsertEmbedding({
      owner_type: 'episode', owner_id: 'e1', model: 'm1', dim: 2, normalize: 1,
      content_hash: contentHash('changed'), vector: [1, 0], created_at: 456,
    })
    assert.equal(store.count('embeddings'), 1)
    const again = store.loadEmbeddings({ ownerType: 'episode', ownerId: 'e1' })
    assert.equal(again[0].content_hash, contentHash('changed'))

    // Strict validation.
    assert.throws(() => store.upsertEmbedding({
      owner_type: 'episode', owner_id: 'e2', model: 'm1', dim: 2, content_hash: hash, vector: [1],
    }), (error) => error.code === 'EMBED_BAD_VECTOR')
    assert.throws(() => store.upsertEmbedding({
      owner_type: 'episode', owner_id: 'e2', model: 'm1', dim: 2, content_hash: hash, vector: [0, 0],
    }), (error) => error.code === 'EMBED_BAD_VECTOR')
    assert.throws(() => store.upsertEmbedding({
      owner_type: 'episode', owner_id: 'e2', model: 'm1', dim: 2, content_hash: hash, vector: [NaN, 1],
    }), (error) => error.code === 'EMBED_BAD_VECTOR')
    assert.throws(() => store.upsertEmbedding({
      owner_type: 'episode', owner_id: 'e2', model: 'm1', dim: 2, content_hash: hash,
      vector: Buffer.alloc(3), // wrong dim*4 byte length
    }), (error) => error.code === 'EMBED_BAD_VECTOR')

    // Corrupt BLOB: strict read throws, read paths skip it.
    store.db.prepare("UPDATE embeddings SET vector = ? WHERE owner_id = 'e1'").run(Buffer.alloc(3))
    assert.throws(() => store.loadEmbeddings({ ownerType: 'episode' }), (error) => error.code === 'EMBED_BAD_VECTOR')
    assert.deepEqual(store.loadEmbeddings({ ownerType: 'episode' }, { skipInvalid: true }), [])
  } finally {
    store.close()
  }
})

test('model/dim identity: different model or dim rows never mix', () => {
  const store = makeStore()
  try {
    const hash = contentHash('content')
    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e1', model: 'm1', dim: 2, content_hash: hash, vector: [0.6, 0.8] })
    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e1', model: 'm2', dim: 3, content_hash: hash, vector: [0.6, 0.8, 0] })
    assert.equal(store.count('embeddings'), 2, 'PK includes model, so two models coexist')
    assert.equal(store.loadEmbeddings({ model: 'm1', dim: 2 }).length, 1)
    assert.equal(store.loadEmbeddings({ model: 'm1', dim: 3 }).length, 0)
    assert.equal(store.loadEmbeddings({ model: 'm2', dim: 3 }).length, 1)
    assert.equal(store.loadEmbeddings({ model: 'm2', dim: 2 }).length, 0)
  } finally {
    store.close()
  }
})

test('embeddingStatus: coverage denominator = live episodes + active injectable entries', () => {
  const store = makeStore()
  try {
    addEpisode(store, 'e1', 'apple one')
    addEpisode(store, 'e2', 'apple two')
    addEpisode(store, 'e3', 'deleted episode')
    store.deleteEpisode('e3')
    addEpisode(store, 'ev-1', 'evidence episode')
    addEntry(store, 'm1', 'entry injectable')
    addEntry(store, 'm2', 'entry not injectable', { injectable: 0 })
    addEntry(store, 'm3', 'entry tombstoned', { status: 'tombstoned', injectable: 1 })

    const empty = makeStore()
    const emptyStatus = embeddingStatus(empty, { model: 'm1', dim: 2 })
    assert.equal(emptyStatus.total, 0)
    assert.equal(emptyStatus.coverage, null, 'total=0 -> coverage null')
    empty.close()

    const status = embeddingStatus(store, { model: 'm1', dim: 2 })
    assert.equal(status.total, 4, 'e1, e2, ev-1 + m1')
    assert.equal(status.embedded, 0)
    assert.equal(status.fresh, 0)
    assert.equal(status.coverage, 0)
    assert.equal(status.status, 'rebuild_required', 'meta names the default model, m1 is a mismatch')
    assert.equal(embeddingStatus(store, { model: DEFAULT_EMBED_MODEL, dim: DEFAULT_EMBED_DIM }).status, 'disabled', 'fresh store meta is seeded disabled')
    assert.equal(status.configuredModel, 'm1')
    assert.equal(status.configuredDim, 2)

    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e1', model: 'm1', dim: 2, content_hash: contentHash('apple one'), vector: [1, 0] })
    store.upsertEmbedding({ owner_type: 'episode', owner_id: 'e2', model: 'm1', dim: 2, content_hash: contentHash('OLD HASH'), vector: [1, 0] })
    const partial = embeddingStatus(store, { model: 'm1', dim: 2 })
    assert.equal(partial.embedded, 2, 'both have a configured-model vector')
    assert.equal(partial.fresh, 1, 'only e1 has the current content_hash')
    assert.equal(partial.coverage, 0.25)

    // Meta identity mismatch -> rebuild_required (never mixed).
    store.setEmbeddingMeta({ model_id: 'm1', dim: 2, status: 'ready' })
    assert.equal(embeddingStatus(store, { model: 'm1', dim: 2 }).status, 'ready')
    assert.equal(embeddingStatus(store, { model: 'm2', dim: 2 }).status, 'rebuild_required')
    assert.equal(embeddingStatus(store, { model: 'm1', dim: 3 }).status, 'rebuild_required')
  } finally {
    store.close()
  }
})

test('backfill: batches, skips fresh, sets rebuilding then atomically switches to ready', async () => {
  const store = makeStore()
  try {
    addEpisode(store, 'e1', 'first memory')
    addEpisode(store, 'e2', 'second memory')
    addEpisode(store, 'ev-1', 'evidence memory')
    addEntry(store, 'm1', 'long term memory')
    const client = deterministicClient({ model: 'fake-model', dim: 4 })

    const first = await backfillEmbeddings(store, { client, limit: 10, batchSize: 2, now: () => 5000 })
    assert.equal(first.attempted, 4)
    assert.equal(first.embedded, 4)
    assert.equal(first.skipped, 0)
    assert.equal(first.failed, 0)
    assert.deepEqual(first.errors, [])
    assert.equal(first.switched, true)
    assert.equal(first.status, 'ready')
    assert.ok(client.calls.length >= 2, 'rows are embedded in batches')
    assert.ok(client.calls.every((batch) => batch.length <= 2))

    const meta = store.getEmbeddingMeta()
    assert.equal(meta.model_id, 'fake-model')
    assert.equal(Number(meta.dim), 4)
    assert.equal(meta.status, 'ready')
    assert.equal(Number(meta.total_rows), 4)
    assert.equal(Number(meta.embedded_rows), 4)
    assert.equal(meta.last_error, null)
    assert.equal(store.loadEmbeddings({ model: 'fake-model', dim: 4 }).length, 4)

    const status = embeddingStatus(store, { model: 'fake-model', dim: 4 })
    assert.equal(status.total, 4)
    assert.equal(status.fresh, 4)
    assert.equal(status.coverage, 1)
    assert.equal(status.status, 'ready')

    // Re-run is idempotent: everything fresh is skipped, no duplicate rows.
    const second = await backfillEmbeddings(store, { client, limit: 10, now: () => 6000 })
    assert.equal(second.attempted, 4)
    assert.equal(second.embedded, 0)
    assert.equal(second.skipped, 4)
    assert.equal(second.failed, 0)
    assert.equal(second.switched, true)
    assert.equal(store.count('embeddings'), 4)
  } finally {
    store.close()
  }
})

test('backfill: limit leaves rebuilding with old meta identity; failures never throw and keep health visible', async () => {
  const store = makeStore()
  try {
    addEpisode(store, 'e1', 'alpha one')
    addEpisode(store, 'e2', 'beta two')
    addEpisode(store, 'ev-1', 'gamma three')
    const client = deterministicClient({ model: 'new-model', dim: 4 })
    const oldMeta = store.getEmbeddingMeta()
    assert.equal(oldMeta.status, 'disabled')

    const partial = await backfillEmbeddings(store, { client, limit: 1, now: () => 7000 })
    assert.equal(partial.attempted, 1)
    assert.equal(partial.embedded, 1)
    assert.equal(partial.switched, false)
    const metaAfterPartial = store.getEmbeddingMeta()
    assert.equal(metaAfterPartial.status, 'rebuilding')
    assert.equal(metaAfterPartial.model_id, oldMeta.model_id, 'meta still names the old model while rebuilding')
    assert.equal(Number(metaAfterPartial.dim), Number(oldMeta.dim))
    assert.equal(embeddingStatus(store, { model: 'new-model', dim: 4 }).status, 'rebuilding')

    const failing = deterministicClient({ model: 'new-model', dim: 4, fail: new EmbeddingError('EMBED_TIMEOUT', 'hung') })
    const failed = await backfillEmbeddings(store, { client: failing, limit: 10, now: () => 8000 })
    assert.equal(failed.embedded, 0)
    assert.equal(failed.failed, 2)
    assert.ok(failed.errors.length >= 2)
    assert.ok(failed.errors.some((error) => error.code === 'EMBED_TIMEOUT'))
    assert.equal(failed.switched, false)
    const failedMeta = store.getEmbeddingMeta()
    assert.equal(failedMeta.status, 'rebuilding')
    assert.match(String(failedMeta.last_error), /EMBED_TIMEOUT/)
    const health = embeddingStatus(store, { model: 'new-model', dim: 4 })
    assert.equal(health.status, 'rebuilding')
    assert.match(String(health.lastError), /EMBED_TIMEOUT/)
    assert.equal(health.fresh, 1)
  } finally {
    store.close()
  }
})

test('rebuild: model/dim change switches in one transaction and clears old-model rows', async () => {
  const store = makeStore()
  try {
    addEpisode(store, 'e1', 'first memory')
    addEpisode(store, 'ev-1', 'evidence memory')
    const clientA = deterministicClient({ model: 'model-a', dim: 2 })
    await backfillEmbeddings(store, { client: clientA, now: () => 1000 })
    assert.equal(store.loadEmbeddings({ model: 'model-a', dim: 2 }).length, 2)

    // App now configures model-b/3: no mixing, rebuild_required.
    const clientB = deterministicClient({ model: 'model-b', dim: 3 })
    const before = embeddingStatus(store, { model: 'model-b', dim: 3 })
    assert.equal(before.status, 'rebuild_required')
    assert.equal(before.fresh, 0, 'old model vectors never count for the configured identity')

    const result = await backfillEmbeddings(store, { client: clientB, now: () => 2000 })
    assert.equal(result.switched, true)
    const meta = store.getEmbeddingMeta()
    assert.equal(meta.model_id, 'model-b')
    assert.equal(Number(meta.dim), 3)
    assert.equal(meta.status, 'ready')
    const rows = store.db.prepare('SELECT model, dim, COUNT(*) AS n FROM embeddings GROUP BY model, dim').all()
    assert.deepEqual(rows.map((row) => ({ model: row.model, dim: Number(row.dim), n: Number(row.n) })), [
      { model: 'model-b', dim: 3, n: 2 },
    ], 'old-model rows are cleared in the same switch transaction')
    const after = embeddingStatus(store, { model: 'model-b', dim: 3 })
    assert.equal(after.coverage, 1)
    assert.equal(after.status, 'ready')

    // Idempotent re-run: no rows change.
    const again = await backfillEmbeddings(store, { client: clientB, now: () => 3000 })
    assert.equal(again.skipped, 2)
    assert.equal(again.embedded, 0)
    assert.equal(store.count('embeddings'), 2)
  } finally {
    store.close()
  }
})

test('resolveEmbedConfig: loopback-only, disabled flag and defaults', () => {
  const ok = resolveEmbedConfig({}, {})
  assert.equal(ok.enabled, true)
  assert.equal(ok.url, 'http://127.0.0.1:11434')
  assert.equal(ok.model, DEFAULT_EMBED_MODEL)
  assert.equal(ok.dim, DEFAULT_EMBED_DIM)
  assert.equal(ok.error, null)

  const bad = resolveEmbedConfig({ LIFE_EMBED_URL: 'http://10.0.0.5:11434' }, {})
  assert.equal(bad.enabled, false)
  assert.equal(bad.error, 'EMBED_NON_LOOPBACK')

  const off = resolveEmbedConfig({ LIFE_EMBED_ENABLED: '0' }, {})
  assert.equal(off.enabled, false)
  assert.equal(off.error, null)

  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxEmbedRowsPerDay, 2000)
  assert.equal(resolveModelBudgetLimits({}, {}).maxEmbedRowsPerDay, 2000)
  assert.equal(DEFAULT_EMBED_MAX_ROWS_PER_DAY, 2000)
})
