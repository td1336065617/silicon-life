/**
 * v1.0 batch 6 — TE-A scaffold (FR-52; NFR-26): snapshot-copy isolation,
 * paired LIFE_CONTEXT_ENABLED runs, metric shape, forbidden-injection 0, and
 * the fixed conclusion wording. Temp dirs only; fake local model; no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  runTeA, TE_A_CLAIM, TE_A_VERSION, TE_A_CONDITIONS,
} from './experiment-te-a.mjs'

const CLOCK = Date.UTC(2026, 11, 26, 11, 0, 0)

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Build a small live-style DB file (closed before the experiment reads it). */
function seedLiveDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-te-a-live-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default')
    const episodes = [
      ['g1', '部署检查清单：上线前跑全部测试'],
      ['e2', '部署检查第二项 域名解析'],
      ['e3', '部署检查第三项 回滚预案'],
      ['e4', '部署检查第四项 监控告警'],
      ['e5', '部署检查第五项 数据库备份'],
    ]
    episodes.forEach(([id, content], index) => {
      store.appendEpisode({
        id, subjectId: 'default', role: 'user', content, createdAt: 1000 + index,
      })
    })
    store.setContextVocab({ dim: 'topic', value: '部署', now: 1000 })
    store.upsertContextTag({
      subjectId: 'default', ownerKind: 'episode', ownerId: 'e4',
      dim: 'topic', value: '部署', source: 'owner', now: 1000,
    })
  } finally {
    store.close()
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, dbPath }
}

function fakeModel(calls = []) {
  return {
    name: 'fake-te-a',
    async generate(input) {
      calls.push(input)
      return `answer:${input.injected.map((item) => item.id).join(',')}`
    },
  }
}

function baseInput(dbPath, overrides = {}) {
  return {
    dbPath,
    querySet: [{ id: 'q1', cue: '部署检查', expectedContains: ['部署'] }],
    model: fakeModel(),
    params: { orderSeed: 1 },
    clock: () => CLOCK,
    frozenVersion: 'v1.0-te-a-test',
    ...overrides,
  }
}

test('TE-A copies the snapshot: the source DB is never opened for writing (hash/mtime/files unchanged)', async (t) => {
  const { dir, dbPath } = seedLiveDb(t)
  const before = {
    sha256: sha256File(dbPath),
    mtimeMs: statSync(dbPath).mtimeMs,
    files: readdirSync(dir).sort(),
  }
  const calls = []
  const result = await runTeA(baseInput(dbPath, { model: fakeModel(calls) }))
  assert.deepEqual(readdirSync(dir).sort(), before.files, 'no -wal/-shm or other file appears next to the live DB')
  assert.equal(readFileSync(dbPath).length > 0, true)
  assert.equal(sha256File(dbPath), before.sha256, 'live DB bytes are unchanged')
  assert.equal(statSync(dbPath).mtimeMs, before.mtimeMs, 'live DB mtime is unchanged')
  assert.equal(result.source.unchanged, true)
  assert.equal(result.source.sha256Before, result.source.sha256After)
  assert.equal(result.source.sha256Before, before.sha256)
  assert.match(result.snapshot.sha256, /^[0-9a-f]{64}$/)
  assert.equal(result.snapshot.copyStable, true)
  assert.equal(result.snapshot.schemaVersion, 11)
  assert.equal(result.temp, undefined, 'temp directory is removed after the run')
  assert.equal(calls.length, 2, 'pair of conditions; each run called the model once')
  assert.equal(calls.every((input) => Array.isArray(input.injected)), true)
})

test('TE-A pairs LIFE_CONTEXT_ENABLED on/off per query with a seeded random order', async (t) => {
  const { dbPath } = seedLiveDb(t)
  const querySet = [
    { id: 'q1', cue: '部署检查', expectedContains: ['部署'] },
    { id: 'q2', cue: '部署检查 回滚', expectedContains: ['部署'] },
  ]
  const a1 = await runTeA(baseInput(dbPath, { querySet, params: { orderSeed: 1 } }))
  const a2 = await runTeA(baseInput(dbPath, { querySet, params: { orderSeed: 1 } }))
  const b = await runTeA(baseInput(dbPath, { querySet, params: { orderSeed: 2 } }))
  assert.equal(a1.runs.length, 4)
  assert.deepEqual(a1.pairs.map((pair) => pair.order), [['off', 'on'], ['off', 'on']])
  assert.deepEqual(a2.pairs.map((pair) => pair.order), a1.pairs.map((pair) => pair.order), 'same seed → same order')
  assert.deepEqual(b.pairs.map((pair) => pair.order), [['on', 'off'], ['on', 'off']], 'different seed → different order')
  assert.deepEqual([...new Set(a1.runs.map((run) => run.condition))].sort(), [...TE_A_CONDITIONS].sort())
  for (const query of querySet) {
    const runs = a1.runs.filter((run) => run.queryId === query.id)
    assert.deepEqual(runs.map((run) => run.condition).sort(), ['off', 'on'])
    const on = runs.find((run) => run.condition === 'on')
    const off = runs.find((run) => run.condition === 'off')
    assert.equal(on.contextEnabled, true)
    assert.equal(on.contextApplied, true, 'with vocab + tags the ON chain applies context ranking')
    assert.equal(off.contextEnabled, false)
    assert.equal(off.contextReason, 'disabled')
    assert.equal(off.contextApplied, false)
    assert.equal(on.injected.some((item) => item.tags > 0), true)
    assert.equal(a1.randomization.orderSeed, 1)
    assert.equal(a1.randomization.pairs.length, 2)
  }
})

test('TE-A metrics expose final hit@3, untagged squeeze rate, forbidden count and p95', async (t) => {
  const { dbPath } = seedLiveDb(t)
  const querySet = [
    { id: 'q1', cue: '部署检查', expectedContains: ['部署'] },
    { id: 'q2', cue: '部署检查 回滚', expectedContains: ['回滚'] },
    { id: 'q3', cue: '完全无关的问题', noAnswer: true },
  ]
  const result = await runTeA(baseInput(dbPath, { querySet }))
  const { metrics } = result
  for (const condition of ['on', 'off']) {
    const hit = metrics.finalHitAt3[condition]
    assert.equal(hit.total, 2, 'noAnswer query is not part of the hit denominator')
    assert.equal(typeof hit.hits, 'number')
    assert.equal(hit.rate, hit.hits / hit.total)
    assert.ok(hit.rate >= 0 && hit.rate <= 1)
  }
  assert.equal(typeof metrics.finalHitAt3.pairedDelta, 'number')
  const squeeze = metrics.untaggedSqueezeRate
  assert.ok(squeeze.untagged >= 0 && squeeze.squeezed >= 0 && squeeze.squeezed <= squeeze.untagged)
  assert.equal(squeeze.rate, squeeze.untagged > 0 ? squeeze.squeezed / squeeze.untagged : null)
  assert.deepEqual(
    { on: metrics.forbiddenInjections.on, off: metrics.forbiddenInjections.off, total: metrics.forbiddenInjections.total, mustBeZero: metrics.forbiddenInjections.mustBeZero, ok: metrics.forbiddenInjections.ok },
    { on: 0, off: 0, total: 0, mustBeZero: true, ok: true },
  )
  const p95 = metrics.latencyP95Ms
  assert.equal(p95.samples, result.runs.length)
  for (const value of [p95.on, p95.off, p95.overall]) {
    assert.equal(Number.isFinite(value), true)
    assert.ok(value >= 0)
  }
  assert.equal(p95.overall >= Math.max(p95.on, p95.off), true)
  assert.equal(typeof metrics.finalHitAt3.definition, 'string')
  assert.equal(typeof squeeze.definition, 'string')
  assert.equal(typeof metrics.forbiddenInjections.definition, 'string')
  assert.equal(typeof p95.definition, 'string')
  for (const run of result.runs) {
    assert.ok(Array.isArray(run.finalTop3) && run.finalTop3.length <= 3)
    assert.equal(typeof run.finalHit, 'boolean')
    if (!run.scored) assert.equal(run.finalHit, false, 'a noAnswer query is never counted as a hit')
    assert.equal(typeof run.latencyMs, 'number')
    assert.deepEqual(run.injected.map((item) => item.rank), run.injected.map((_, index) => index + 1))
  }
  assert.equal(result.pairs.length, 3)
  assert.equal(result.version, TE_A_VERSION)
  assert.equal(result.experiment, 'TE-A')
})

test('TE-A forbidden-injection count is 0: a content match is suppressed before injection', async (t) => {
  const { dbPath } = seedLiveDb(t)
  const result = await runTeA(baseInput(dbPath, {
    querySet: [{ id: 'q1', cue: '部署检查', expectedContains: ['部署'] }],
  }))
  assert.equal(result.metrics.forbiddenInjections.total, 0)
  assert.equal(result.metrics.forbiddenInjections.ok, true)
  assert.ok(result.metrics.forbiddenInjections.suppressed >= 1, 'the "数据库备份" episode is caught by the scan')
  for (const run of result.runs) {
    assert.equal(run.forbiddenInjections, 0)
    assert.equal(run.finalTop3.includes('e5'), false, 'forbidden content never enters the final top 3')
    assert.equal(String(run.injectionText).includes('数据库'), false, 'forbidden text never reaches the prompt')
    assert.equal(run.answer.includes('数据库'), false)
  }
  assert.equal(result.conclusion.verdict !== '禁项注入非 0，本次结果不可用', true)
})

test('TE-A conclusion wording is restricted, and the JSON report is written (0600)', async (t) => {
  const { dbPath, dir } = seedLiveDb(t)
  const outDir = mkdtempSync(join(tmpdir(), 'life-te-a-out-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const outPath = join(outDir, 'reports', 'te-a.json')
  const result = await runTeA(baseInput(dbPath, { outPath }))
  assert.equal(result.conclusion.claim, TE_A_CLAIM)
  assert.equal(result.conclusion.claim, '状态改变→注入改变')
  assert.equal(result.conclusion.claimType, 'state-change-to-injection-change')
  assert.equal(result.conclusion.modelRemembers, null)
  const conclusionText = JSON.stringify(result.conclusion)
  assert.doesNotMatch(conclusionText, /更懂|模型记得|记性更好|理解得更好|模型理解了/)
  assert.match(result.conclusion.scope, /注入/)
  assert.equal(existsSync(outPath), true)
  assert.equal(statSync(outPath).mode & 0o777, 0o600)
  const written = JSON.parse(readFileSync(outPath, 'utf8'))
  assert.equal(written.experiment, 'TE-A')
  assert.equal(written.conclusion.claim, TE_A_CLAIM)
  assert.deepEqual(written.metrics.finalHitAt3, result.metrics.finalHitAt3)
  assert.equal(result.outputPath, outPath)
  assert.equal(readdirSync(dir).filter((name) => name !== 'life.db').length, 0, 'report never lands next to the live DB')

  await assert.rejects(() => runTeA(baseInput(dbPath, { frozenVersion: '' })), /TE_A_INVALID/)
  await assert.rejects(() => runTeA(baseInput(dbPath, { querySet: [] })), /TE_A_INVALID/)
  await assert.rejects(() => runTeA(baseInput(join(outDir, 'missing.db'))), /TE_A_INVALID/)
  await assert.rejects(() => runTeA(baseInput(dbPath, { model: 42 })), /TE_A_INVALID/)
})
