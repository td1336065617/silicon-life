/**
 * v0.8 batch 3 — egress `background_embedding` surface (loopback only, no
 * external egress) + `background_sleep` surface + local embed budget.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COVERAGE_MATRIX, EgressCoverageGate, SURFACES, normalizeSurface,
} from './egress-coverage.mjs'
import { EmbeddingClient } from './embeddings.mjs'
import {
  ModelBudget, localEmbedRowsRemaining, localDayKey,
} from './budget.mjs'

const unit = (text, extra = {}) => ({ id: `u-${text}`, text, classification: 'normal', ...extra })

test('surfaces: SLEEP/EMBEDDING exist, aliases resolve, matrix policies match design §8', () => {
  assert.equal(SURFACES.SLEEP, 'background_sleep')
  assert.equal(SURFACES.EMBEDDING, 'background_embedding')
  for (const alias of ['sleep', 'background_sleep', 'quiet_organize', '安静整理']) {
    assert.equal(normalizeSurface(alias), 'background_sleep', alias)
  }
  for (const alias of ['embedding', 'embed', 'background_embedding', '语义索引']) {
    assert.equal(normalizeSurface(alias), 'background_embedding', alias)
  }
  const sleep = COVERAGE_MATRIX[SURFACES.SLEEP]
  assert.equal(sleep.destination, 'cloud_model')
  assert.equal(sleep.purpose, 'sleep')
  assert.equal(sleep.modelCall, true)
  assert.equal(sleep.gateRequired, true)
  assert.equal(sleep.memoryPersistence, true)
  assert.equal(sleep.storage, 'sleep_runs')
  assert.equal(sleep.thirdParty, 'deny_request')
  assert.equal(sleep.noRecord, 'deny')
  const embed = COVERAGE_MATRIX[SURFACES.EMBEDDING]
  assert.equal(embed.destination, 'local_model')
  assert.equal(embed.purpose, 'embedding')
  assert.equal(embed.modelCall, false)
  assert.equal(embed.gateRequired, true)
  assert.equal(embed.memoryPersistence, true)
  assert.equal(embed.thirdParty, 'deny_request')
  assert.equal(embed.noRecord, 'deny')
  assert.equal(embed.loopbackOnly, true)
})

test('gate: embedding allows loopback only; non-loopback, third_party and no_record are refused', () => {
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const ok = gate.check({
    surface: 'background_embedding',
    endpoint: 'http://127.0.0.1:11434',
    units: [unit('本地正文')],
  })
  assert.equal(ok.allowed, true)
  assert.equal(ok.reason, 'ALLOWED')
  assert.deepEqual(ok.outbound, ['本地正文'], 'local embedding text stays exact (no redaction)')
  assert.equal(ok.surface, 'background_embedding')

  for (const endpoint of ['http://10.0.0.5:11434', 'http://localhost.evil.example:11434', 'https://example.com']) {
    const denied = gate.check({ surface: 'background_embedding', endpoint, units: [unit('x')] })
    assert.equal(denied.allowed, false, endpoint)
    assert.equal(denied.reason, 'NON_LOOPBACK_ENDPOINT', endpoint)
    assert.deepEqual(denied.outbound, [])
    assert.equal(denied.record, false)
  }
  const third = gate.check({
    surface: 'background_embedding', endpoint: 'http://127.0.0.1:11434',
    units: [unit('第三方内容', { classification: 'third_party' })],
  })
  assert.equal(third.allowed, false)
  assert.equal(third.reason, 'THIRD_PARTY_NOT_ALLOWED')
  const noRecord = gate.check({
    surface: 'background_embedding', endpoint: 'http://127.0.0.1:11434',
    mode: 'no_record', units: [unit('x')],
  })
  assert.equal(noRecord.allowed, false)
  assert.equal(noRecord.reason, 'NO_RECORD_NOT_ALLOWED')
  // loopback IPv6 + localhost are accepted too
  for (const endpoint of ['http://[::1]:11434', 'http://localhost:11434']) {
    assert.equal(gate.check({ surface: 'background_embedding', endpoint, units: [unit('x')] }).allowed, true, endpoint)
  }
  const coverage = gate.coverage()
  assert.ok(coverage.nonModelSurfaces.includes('background_embedding'))
  assert.ok(coverage.modelCallSurfaces.includes('background_sleep'))
})

test('EmbeddingClient routes calls through the egress gate and refuses denied requests without fetching', async () => {
  let fetches = 0
  const fetchImpl = async () => {
    fetches += 1
    return { status: 200, ok: true, url: 'http://127.0.0.1:11434/api/embed', json: async () => ({ embeddings: [[1, 0]] }) }
  }
  const gate = new EgressCoverageGate({ now: () => 1000 })
  const client = new EmbeddingClient({ url: 'http://127.0.0.1:11434', dim: 2, fetchImpl, timeoutMs: 500, egress: gate })
  const [vector] = await client.embed(['本地正文'])
  assert.equal(fetches, 1)
  assert.equal(vector.length, 2)
  assert.equal(gate.receipts.length, 1)
  assert.equal(gate.receipts[0].surface, 'background_embedding')

  const denying = { check: () => ({ allowed: false, reason: 'DENIED_BY_TEST' }) }
  const blocked = new EmbeddingClient({ url: 'http://127.0.0.1:11434', dim: 2, fetchImpl, timeoutMs: 500, egress: denying })
  await assert.rejects(() => blocked.embed(['x']), (error) => error.code === 'EMBED_EGRESS_DENIED')
  assert.equal(fetches, 1, 'a denied embedding request must never fetch')
})

test('budget: recordLocal persists local.embed {date,rows,cap,ms}, survives reload, reserves 1 row, resets by day', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-embed-budget-'))
  try {
    const t0 = new Date(2026, 11, 25, 10, 0, 0).getTime()
    const budget = new ModelBudget({ root: dir, limits: { maxEmbedRowsPerDay: 10 }, now: () => t0, env: {} })
    assert.deepEqual(budget.localUsage('embed', t0), { date: localDayKey(t0), rows: 0, cap: 10, ms: 0 })
    const first = budget.recordLocal('embed', { rows: 3, ms: 50, now: t0 })
    assert.equal(first.rows, 3)
    assert.equal(first.cap, 10)
    assert.equal(first.ms, 50)
    assert.equal(first.date, localDayKey(t0))
    const file = JSON.parse(readFileSync(join(dir, 'model-budget.json'), 'utf8'))
    assert.deepEqual(file.local.embed, { date: localDayKey(t0), rows: 3, cap: 10, ms: 50 })
    assert.equal(Array.isArray(file.entries), true)

    const second = budget.recordLocal('embed', { rows: 2, ms: 20, now: t0 })
    assert.equal(second.rows, 5)
    assert.equal(second.ms, 70)
    assert.equal(localEmbedRowsRemaining(budget, { now: t0, reserve: 1 }), 4, '10 - 5 used - 1 reserved')
    assert.equal(localEmbedRowsRemaining(budget, { now: t0, reserve: 0 }), 5)
    // Local rows never consume model calls.
    assert.equal(budget.usage(t0).calls, 0)
    assert.equal(budget.usage(t0).tokens, 0)

    // Reload from disk: the local scope is restored, LLM entries untouched.
    const reloaded = new ModelBudget({ root: dir, limits: { maxEmbedRowsPerDay: 10 }, now: () => t0, env: {} })
    assert.equal(reloaded.localUsage('embed', t0).rows, 5)
    // Next local day starts at 0 with the cap.
    const nextDay = t0 + 24 * 3600 * 1000
    assert.deepEqual(reloaded.localUsage('embed', nextDay), { date: localDayKey(nextDay), rows: 0, cap: 10, ms: 0 })
    assert.equal(localEmbedRowsRemaining(reloaded, { now: nextDay, reserve: 1 }), 9)

    // env override of the daily cap
    const fromEnv = new ModelBudget({ root: null, env: { LIFE_EMBED_MAX_ROWS_PER_DAY: '7' } })
    assert.equal(fromEnv.limits.maxEmbedRowsPerDay, 7)
    assert.equal(fromEnv.localUsage('embed').cap, 7)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
