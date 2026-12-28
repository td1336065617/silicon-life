/**
 * PR-1 (§2) — discrimination filter: cue token must be < maxCueShare(0.25) of
 * the user window; action token must be < maxActionShare(0.25) of the
 * assistant background rows (same subject+session+turn as any window user row).
 * All fixtures are synthetic; no real database is used.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { extractHabitCandidates, habitHandler } from './habit-strength.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-habit-disc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return store
}

function seed(store, id, content, role, at, turnId, sessionId = 's1') {
  store.appendEpisode({ id, subjectId: 'default', sessionId, turnId, kind: 'message', role, content, createdAt: at, sourceId: null })
}

/** `count` user+assistant pairs; per-turn content comes from `build(index)`. */
function window(store, count, build, { start = NOW + 1000, prefix = 'w' } = {}) {
  for (let index = 0; index < count; index += 1) {
    const at = start + index * 1000
    const turnId = `t-${prefix}-${index}`
    const [user, assistant] = build(index)
    seed(store, `${prefix}-u${index}`, user, 'user', at, turnId)
    seed(store, `${prefix}-a${index}`, assistant, 'assistant', at + 400, turnId)
  }
}

test('cue share >= 25% is filtered (10/40 life -> 0 candidates, noiseSkipped > 0)', (t) => {
  const store = setup(t)
  window(store, 40, (i) => [
    i < 10 ? `life topic${i}` : `zztopic${i}`,
    `reply${i}`,
  ])
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 0)
  assert.ok(extracted.noiseSkipped > 0, 'filtered cue tokens are counted')
})

test('3/40 coffee + two walk replies (background 5%) -> 咖啡→散步, 3 observations', (t) => {
  const store = setup(t)
  window(store, 40, (i) => [
    i < 3 ? `每天咖啡 zzq${i}` : `zztopic${i}`,
    i < 2 ? `散步 ww${i}` : `reply${i}`,
  ])
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 3)
  for (const candidate of extracted.candidates) {
    assert.equal(candidate.cue, '咖啡')
    assert.equal(candidate.action, '散步')
  }
})

test('strict <: N=12 with 3 cue episodes -> 0; N=13 with 3 -> candidates', (t) => {
  const twelve = setup(t)
  window(twelve, 12, (i, ) => [i < 3 ? `咖啡 zzq${i}` : `zztopic${i}`, i < 2 ? `散步 ww${i}` : `reply${i}`])
  assert.equal(extractHabitCandidates({ store: twelve, subjectId: 'default', cursor: {}, limit: 40 }).candidates.length, 0)

  const thirteen = setup(t)
  window(thirteen, 13, (i) => [i < 3 ? `咖啡 zzq${i}` : `zztopic${i}`, i < 2 ? `散步 ww${i}` : `reply${i}`])
  const extracted = extractHabitCandidates({ store: thirteen, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 3)
  assert.equal(extracted.candidates[0].action, '散步')
})

test('action background 70% is filtered (测试), 10% message may still be selected', (t) => {
  const high = setup(t)
  window(high, 40, (i) => [
    i < 3 ? `咖啡 zzq${i}` : `zztopic${i}`,
    i < 3 ? `散步 测试 ww${i}` : (i < 30 ? `测试 test${i}` : `reply${i}`),
  ])
  const filtered = extractHabitCandidates({ store: high, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(filtered.candidates.length, 3)
  assert.equal(filtered.candidates[0].action, '散步')
  assert.ok(filtered.noiseSkipped > 0)
  assert.equal(filtered.candidates.some((c) => c.action === '测试'), false)

  const low = setup(t)
  window(low, 40, (i) => [
    i < 3 ? `咖啡 zzq${i}` : `zztopic${i}`,
    i < 2 ? `message ww${i}` : (i < 4 ? `message note${i}` : `reply${i}`),
  ])
  const boundary = extractHabitCandidates({ store: low, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(boundary.candidates.length, 3)
  assert.equal(boundary.candidates[0].action, 'message', 'a low-background generic word can still be an action')
})

test('generic words as cue are always filtered; stopword and still yields 0', (t) => {
  for (const token of ['life', 'core', 'message', 'work', 'dsh', '测试']) {
    const store = setup(t)
    window(store, 40, (i) => [
      i < 12 ? `${token} zzq${i}` : `zztopic${i}`,
      i < 2 ? `回应 ww${i}` : `reply${i}`,
    ])
    const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
    assert.equal(extracted.candidates.some((c) => c.cue === token), false, `${token} must not be a cue`)
  }
  const and = setup(t)
  window(and, 15, (i) => [i < 3 ? `we and you ${i}` : `zztopic${i}`, i < 3 ? `core dsh and core ${i}` : `reply${i}`])
  const extracted = extractHabitCandidates({ store: and, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 0)
  assert.equal(extracted.candidates.some((c) => c.cue === 'and' || c.action === 'and'), false)
})

test('low-frequency dev noise (3/40 capture) still passes: the filter is not a content classifier', (t) => {
  const store = setup(t)
  window(store, 40, (i) => [
    i < 3 ? `capture zzq${i}` : `zztopic${i}`,
    i < 2 ? `build ww${i}` : `reply${i}`,
  ])
  const extracted = extractHabitCandidates({ store, subjectId: 'default', cursor: {}, limit: 40 })
  assert.equal(extracted.candidates.length, 3)
  assert.equal(extracted.candidates[0].cue, 'capture')
  assert.equal(extracted.candidates[0].action, 'build')
})

test('receipt carries noiseSkipped (count only, no tokens)', (t) => {
  const store = setup(t)
  window(store, 15, (i) => [i < 4 ? `咖啡 zzq${i}` : `zztopic${i}`, i < 2 ? `散步 ww${i}` : `reply${i}`])
  const plan = habitHandler.plan({
    store, subjectId: 'default', items: [], cursor: { created_at: 1, id: '' }, now: NOW,
  })
  assert.ok(plan.receipt.noiseSkipped > 0)
  assert.equal(JSON.stringify(plan.receipt).includes('咖啡'), false)
})
