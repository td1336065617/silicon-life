/**
 * v0.8 audit fix-closure — UI HTTP behaviour:
 *   B2  /api/candidate/status {promoted} goes through promoteCandidateToEntry:
 *       success creates a recallable memory_entry; gate rejection → 409
 *       PROMOTE_GATE_REJECTED and the candidate stays unchanged.
 *   G5  /api/import reads the live tombstone ledger (deletion ledger) and
 *       skips tombstoned ids.
 *   G4  /api/embeddings/rebuild honours the daily embed-row budget
 *       (LIFE_EMBED_MAX_ROWS_PER_DAY), records local.embed, and pauses at cap.
 *   B11 /api/timeline rejects impossible calendar dates (400 INVALID_DATE).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { Ledger } from './ledger.mjs'
import { embeddingStatus } from './embeddings.mjs'

const UI_TOKEN = 'fix-v08-ui-http-test-token-2026'
const ENV = { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', scope: 'local' }

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-fix-ui-http-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN,
    ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm'),
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  try {
    return await fn({ store, call, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

function seedCandidate(store, { id, content, episodeId = 'e1', withEnvelope = true, status = 'candidate' }) {
  store.appendEpisode({
    id: episodeId, subjectId: 'default', content: `来源：${content}`, role: 'user',
    sourceId: withEnvelope ? 'src-1' : null, createdAt: 1000,
  })
  store.addCandidate({
    id, subjectId: 'default', kind: 'fact', content, sourceRef: episodeId, status, confidence: 0.8,
    createdAt: 1000,
    ...(withEnvelope
      ? { payload: { envelope: { ...ENV }, episodeIds: [episodeId], episode_id: episodeId } }
      : {}),
  })
}

test('B2: candidate "promoted" promotes through the FR-20 gate; success writes a recallable entry, gate refusal is 409 and leaves the candidate', async () => {
  await withServer(async ({ store, call }) => {
    store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
    seedCandidate(store, { id: 'c1', content: '我对花生过敏' })
    seedCandidate(store, { id: 'c2', content: '没有信封的候选', episodeId: 'e2', withEnvelope: false })

    const ok = await call('/api/candidate/status', { method: 'POST', body: { id: 'c1', status: 'promoted' } })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.changed, true)
    assert.ok(ok.json.entryId, 'the promoted entry id is returned')
    assert.equal(store.getCandidate('c1').status, 'promoted')
    const entry = store.getMemoryEntry(ok.json.entryId)
    assert.equal(entry.status, 'active')
    assert.equal(entry.content, '我对花生过敏')
    // recallable through the long-term layer (list + FTS)
    const listed = await call('/api/memory-entries?limit=10')
    assert.equal(listed.status, 200)
    assert.ok(listed.json.items.some((item) => item.id === ok.json.entryId))
    assert.ok(store.searchEntriesFts('花生').some((row) => row.id === ok.json.entryId))

    // Gate refusal: no envelope → 409, candidate unchanged, no entry written.
    const before = store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n
    const refused = await call('/api/candidate/status', { method: 'POST', body: { id: 'c2', status: 'promoted' } })
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.json.code, 'PROMOTE_GATE_REJECTED')
    assert.ok(Array.isArray(refused.json.details.reasons) && refused.json.details.reasons.length > 0)
    assert.equal(store.getCandidate('c2').status, 'candidate')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n, before)

    // Other statuses keep the legacy behaviour.
    const rejected = await call('/api/candidate/status', { method: 'POST', body: { id: 'c2', status: 'rejected' } })
    assert.equal(rejected.status, 200)
    assert.equal(store.getCandidate('c2').status, 'rejected')
    const decayed = await call('/api/candidate/status', { method: 'POST', body: { id: 'c2', status: 'decayed' } })
    assert.equal(decayed.status, 200)
    assert.equal(store.getCandidate('c2').status, 'decayed')
  })
})

test('G5: /api/import skips ids tombstoned in the live deletion ledger', async () => {
  await withServer(async ({ store, call, dir }) => {
    store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
    // Write a tombstone event into the live deletion ledger (same ledger the
    // UI route reads).
    const ledger = new Ledger(join(dir, 'ledger.db'), join(dir, 'ledger.hwm'))
    ledger.append(JSON.stringify({
      kind: 'tombstone', target_ref: 'subject:default', targets: ['e-dead', 'c-dead', 'm-dead'], at: 5000,
    }))
    ledger.close()

    const exported = {
      subjectId: 'default',
      episodes: [
        { id: 'e-dead', content: '被删掉的记忆', created_at: 1, deleted: 0 },
        { id: 'e-live', content: '保留的记忆', created_at: 2, deleted: 0 },
      ],
      candidates: [
        { id: 'c-dead', kind: 'fact', content: '被删掉的候选', source_ref: 'e-dead', payload_json: '{}', confidence: 0.8, created_at: 3 },
        { id: 'c-live', kind: 'fact', content: '保留的候选', source_ref: 'e-live', payload_json: '{}', confidence: 0.8, created_at: 4 },
      ],
      memoryEntries: [
        {
          id: 'm-dead', subject_id: 'default', kind: 'fact', content: '被删掉的记忆', status: 'active',
          derivation: 'direct', injectable: 1, content_hash: null,
          evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e-dead' }, { type: 'candidate', id: 'c-dead' }]),
          created_at: 1, updated_at: 1,
        },
      ],
    }
    const imported = await call('/api/import', { method: 'POST', body: exported })
    assert.equal(imported.status, 200, imported.text)
    assert.equal(imported.json.episodes, 1, 'e-dead is skipped')
    assert.equal(imported.json.candidates, 1, 'c-dead is skipped')
    assert.equal(imported.json.memoryEntries, 0)
    assert.equal(imported.json.skippedTombstoned.episodes, 1)
    assert.equal(imported.json.skippedTombstoned.candidates, 1)
    assert.equal(store.getEpisode('e-dead'), undefined)
    assert.equal(store.getEpisode('e-live').content, '保留的记忆')
  })
})

function startShim() {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let parsed = {}
      try { parsed = JSON.parse(body || '{}') } catch {}
      requests.push(parsed)
      const embeddings = (parsed.input ?? []).map((text) => (String(text).includes('甲') ? [1, 0.1] : [0.1, 1]))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model: parsed.model, embeddings }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, requests, url: `http://127.0.0.1:${port}/api/embed` })
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('G4: /api/embeddings/rebuild respects the daily embed-row cap, records local.embed, and pauses (stays rebuilding)', async () => {
  const shim = await startShim()
  const saved = {
    url: process.env.LIFE_EMBED_URL, model: process.env.LIFE_EMBED_MODEL,
    dim: process.env.LIFE_EMBED_DIM, cap: process.env.LIFE_EMBED_MAX_ROWS_PER_DAY,
  }
  process.env.LIFE_EMBED_URL = shim.url
  process.env.LIFE_EMBED_MODEL = 'test-embed-2d'
  process.env.LIFE_EMBED_DIM = '2'
  process.env.LIFE_EMBED_MAX_ROWS_PER_DAY = '2'
  try {
    await withServer(async ({ store, call, dir }) => {
      store.addSource({ id: 'src-1', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal', scope: 'local' })
      store.appendEpisode({ id: 'e1', subjectId: 'default', content: '甲 第一条', createdAt: 1000 })
      store.appendEpisode({ id: 'e2', subjectId: 'default', content: '乙 第二条', createdAt: 1001 })
      store.appendEpisode({ id: 'e3', subjectId: 'default', content: '甲 第三条', createdAt: 1002 })
      store.insertMemoryEntry({
        id: 'm1', subject_id: 'default', kind: 'fact', content: '甲 长期记忆', status: 'active',
        derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 1,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'e1' }, { type: 'candidate', id: 'c1' }]),
        created_at: 1003, updated_at: 1003,
      })

      const first = await call('/api/embeddings/rebuild', { method: 'POST', body: {} })
      assert.equal(first.status, 200, first.text)
      assert.match(first.json.jobId, /^embed-rebuild:/)

      // Wait for the background job to hit the cap and pause.
      const budgetFile = join(dir, 'model-budget.json')
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        if (existsSync(budgetFile)) {
          const state = JSON.parse(readFileSync(budgetFile, 'utf8'))
          if ((state.local?.embed?.rows ?? 0) >= 1) break
        }
        await sleep(50)
      }
      await sleep(200)
      const budget = JSON.parse(readFileSync(budgetFile, 'utf8'))
      assert.equal(budget.local.embed.cap, 2, 'cap comes from LIFE_EMBED_MAX_ROWS_PER_DAY')
      assert.equal(budget.local.embed.rows, 1, 'cap 2 minus 1 reserved row = exactly 1 embedded row')
      const afterFirst = store.db.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n
      assert.equal(afterFirst, 1, 'embedded rows never exceed the remaining budget')
      assert.equal(embeddingStatus(store, { model: 'test-embed-2d', dim: 2 }).status, 'rebuilding', 'paused job keeps the index in rebuilding')
      const requestsAfterFirst = shim.requests.length

      // A second rebuild in the same day sees no remaining budget and pauses
      // immediately: no new embedding requests, no extra rows.
      const second = await call('/api/embeddings/rebuild', { method: 'POST', body: {} })
      assert.equal(second.status, 200)
      await sleep(300)
      assert.equal(shim.requests.length, requestsAfterFirst, 'paused rebuild makes no embedding request')
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n, 1)
      assert.equal(JSON.parse(readFileSync(budgetFile, 'utf8')).local.embed.rows, 1)
    })
  } finally {
    for (const [key, value] of Object.entries({
      LIFE_EMBED_URL: saved.url, LIFE_EMBED_MODEL: saved.model,
      LIFE_EMBED_DIM: saved.dim, LIFE_EMBED_MAX_ROWS_PER_DAY: saved.cap,
    })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await new Promise((resolve) => shim.server.close(() => resolve()))
  }
})

test('B11: /api/timeline rejects impossible calendar dates with 400 INVALID_DATE; valid dates and timestamps still work', async () => {
  await withServer(async ({ call }) => {
    const bad = await call('/api/timeline?from=2026-02-31')
    assert.equal(bad.status, 400, bad.text)
    assert.equal(bad.json.code, 'INVALID_DATE')
    const badMonth = await call('/api/timeline?to=2026-13-01')
    assert.equal(badMonth.status, 400)
    assert.equal(badMonth.json.code, 'INVALID_DATE')
    const garbage = await call('/api/timeline?from=not-a-date')
    assert.equal(garbage.status, 400)
    const ok = await call('/api/timeline?from=2026-12-25&to=2026-12-25')
    assert.equal(ok.status, 200, ok.text)
    assert.equal(typeof ok.json.total, 'number')
    const numeric = await call('/api/timeline?from=1766000000000')
    assert.equal(numeric.status, 200)
  })
})
