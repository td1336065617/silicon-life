/**
 * v0.8 audit fix-closure — observability (B1 backup state path + latest run,
 * B7 budget cap from budget.mjs limits/env instead of a hardcoded 300).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { computeObservability } from './observability.mjs'

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'life-fix-obs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('B1/B14: backup state is read from <root>/backups/ and the latest run is runs[0]', (t) => {
  const root = tempRoot(t)
  mkdirSync(join(root, 'backups'), { recursive: true })
  // Newest-first history (backup-policy unshifts): the FIRST entry is the
  // latest run and carries encrypted=true; the last row is the oldest.
  writeFileSync(join(root, 'backups', 'backup-policy-state.json'), JSON.stringify({
    lastSuccessAt: 3000,
    lastAttemptAt: 3000,
    consecutiveFailures: 0,
    runs: [
      { at: 3000, finishedAt: 3000, ok: true, encrypted: true },
      { at: 1000, finishedAt: 1000, ok: false, encrypted: false },
    ],
  }))
  // A stale root-level copy must NOT win over the production path.
  writeFileSync(join(root, 'backup-policy-state.json'), JSON.stringify({
    lastSuccessAt: 111, consecutiveFailures: 5,
    runs: [{ at: 111, finishedAt: 111, encrypted: false }],
  }))
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const obs = computeObservability(store, { root, now: 10_000 })
    assert.equal(obs.backup.lastAt, 3000, 'production path <root>/backups wins')
    assert.equal(obs.backup.consecutiveFailures, 0)
    assert.equal(obs.backup.encrypted, true, 'encrypted comes from the newest run (runs[0])')
    assert.equal(obs.backup.ok, true)
  } finally { store.close() }
})

test('B1 fallback: a legacy root-level backup state is still readable when the new path is absent', (t) => {
  const root = tempRoot(t)
  writeFileSync(join(root, 'backup-policy-state.json'), JSON.stringify({
    lastSuccessAt: 222, consecutiveFailures: 1,
    runs: [{ at: 222, finishedAt: 222, encrypted: false }],
  }))
  const store = new LifeStore(':memory:', { backup: false })
  try {
    const obs = computeObservability(store, { root, now: 10_000 })
    assert.equal(obs.backup.lastAt, 222)
    assert.equal(obs.backup.encrypted, false)
    assert.equal(obs.backup.ok, false)
  } finally { store.close() }
})

test('B7: the 24h budget cap follows LIFE_MODEL_BUDGET_MAX_CALLS (no hardcoded 300)', (t) => {
  const root = tempRoot(t)
  writeFileSync(join(root, 'model-budget.json'), JSON.stringify({ entries: [] }))
  const store = new LifeStore(':memory:', { backup: false })
  const previous = process.env.LIFE_MODEL_BUDGET_MAX_CALLS
  try {
    process.env.LIFE_MODEL_BUDGET_MAX_CALLS = '50'
    assert.equal(computeObservability(store, { root, now: 10_000 }).budget.cap, 50)
    process.env.LIFE_MODEL_BUDGET_MAX_CALLS = '7'
    assert.equal(computeObservability(store, { root, now: 10_000 }).budget.cap, 7)
    delete process.env.LIFE_MODEL_BUDGET_MAX_CALLS
    assert.equal(computeObservability(store, { root, now: 10_000 }).budget.cap, 300)
  } finally {
    if (previous === undefined) delete process.env.LIFE_MODEL_BUDGET_MAX_CALLS
    else process.env.LIFE_MODEL_BUDGET_MAX_CALLS = previous
    store.close()
  }
})
