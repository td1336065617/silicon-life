/**
 * v0.9 batch 3 — FR-33: narrative process (slow/mid writer; C-18).
 * Every case uses a temp database; no model, no egress.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import {
  NARRATIVE_LIMITS, NARRATIVE_SOURCE, TRAIT_PATTERNS, scanTraitLabel, narrativePlan, narrativeHandler,
  isReflectionEvidence, isPlaceholderReflectionText,
} from './process-narrative.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-process-narrative-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  return { dir, store }
}

function fakeLease() {
  return {
    held: true,
    epoch: 1,
    assertHeld() {},
    commit(key, fn) { return { ok: true, duplicate: false, result: fn(), commitKey: key } },
  }
}

function runNarrative({ dir, store, now = NOW, bucket = 'b1' }) {
  return runProcess({
    store, root: dir, env: {}, clock: () => now, subjectId: 'default',
    process: 'narrative', trigger: 'timer', bucket, handler: narrativeHandler, lease: fakeLease(),
  })
}

function addReflection(store, { id, text = '今天想明白了一件事。', before = '', after = '', createdAt = NOW - 5000 }) {
  store.addReflection({
    id, subjectId: 'default', day: '2026-12-24', text,
    beforeState: before, afterState: after, createdAt,
  })
}

function layerRows(store, layer) {
  return store.db.prepare('SELECT * FROM self_state_versions WHERE layer = ? ORDER BY version').all(layer)
}

test('FR-33 constants + trait scan: only trait sentences are rejected; bare 我是 is never a false positive (R8)', () => {
  assert.deepEqual({ ...NARRATIVE_LIMITS }, {
    maxCharsPerLayer: 200, slowPerDay: 1, midPerDay: 3, minReflectionsForSlow: 2, lookbackDays: 14,
  })
  assert.equal(TRAIT_PATTERNS.length, 5)
  assert.equal(NARRATIVE_SOURCE, 'process:narrative')

  for (const text of [
    '我是一个容易放弃的人。',
    '我天生就适合做这个。',
    '我一向不喜欢解释。',
    '我这种人做事慢。',
    '我性格内向。',
  ]) {
    const scan = scanTraitLabel(text)
    assert.equal(scan.ok, false, `trait sentence must be rejected: ${text}`)
    assert.deepEqual(scan.issues.map((issue) => issue.code), ['trait_label'])
  }
  for (const text of [
    '我是昨天才想明白的。',
    '我是 AI。',
    '我以前觉得慢一点不好，现在更愿意等一下。',
    '我记得他把话说得很清楚。',
  ]) {
    assert.equal(scanTraitLabel(text).ok, true, `must not false-positive: ${text}`)
  }
})

test('2 new reflections + slow v3 → slow v4 with previous_text=v3, evidence refs, diff shape and state_versions trace', (t) => {
  const { dir, store } = setup(t)
  store.addSelfState({
    id: 'self:default:slow:3', subjectId: 'default', version: 3, layer: 'slow',
    text: '我以前觉得把事记牢就够了，现在会先听别人说完。', diff: { previous_text: 'old' }, source: NARRATIVE_SOURCE,
    createdAt: NOW - 86_400_000,
  })
  addReflection(store, { id: 'refl:1', before: '把事记清楚就够了。', after: '', createdAt: NOW - 20_000 })
  addReflection(store, { id: 'refl:2', before: '', after: '先听别人把话说完。', createdAt: NOW - 10_000 })

  const result = runNarrative({ dir, store, bucket: 'n1' })
  assert.equal(result.status, 'succeeded')
  assert.equal(result.outputCount, 1)

  const rows = layerRows(store, 'slow')
  assert.deepEqual(rows.map((row) => row.version), [3, 4])
  const v4 = rows[1]
  assert.equal(v4.source, NARRATIVE_SOURCE)
  assert.equal(v4.layer, 'slow')
  assert.equal(v4.expires_at, null)
  assert.deepEqual(JSON.parse(v4.evidence_refs_json), ['reflection:refl:1', 'reflection:refl:2'])
  const diff = JSON.parse(v4.diff_json)
  assert.equal(diff.previous_text, '我以前觉得把事记牢就够了，现在会先听别人说完。')
  assert.deepEqual(diff.changed_facets, ['autobiography'])
  assert.deepEqual(diff.evidence_refs, ['reflection:refl:1', 'reflection:refl:2'])
  assert.ok(v4.text.includes('我以前觉得') && v4.text.includes('现在') && v4.text.includes('是因为'))
  assert.ok(v4.text.length <= 200)
  assert.equal(v4.text.includes('把事记清楚就够了'), true)
  assert.equal(v4.text.includes('先听别人把话说完'), true)

  const traces = store.db.prepare("SELECT COUNT(*) AS n FROM state_versions WHERE entity_type = 'self_state' AND entity_id = ?").get(v4.id).n
  assert.equal(traces, 1, 'state_versions mirrors the layered write')
  assert.equal(layerRows(store, 'mid').length, 0, 'a slow run never writes mid')
  assert.equal(layerRows(store, 'fast').length, 0, 'narrative never writes fast')
  assert.equal(layerRows(store, 'narrative').length, 0)
})

test('1 new reflection (below the slow bar) → mid only, with process:narrative source', (t) => {
  const { dir, store } = setup(t)
  addReflection(store, { id: 'refl:1', text: '今天跟朋友说开了。', createdAt: NOW - 5000 })
  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'succeeded')
  assert.equal(result.outputCount, 1)
  const mid = layerRows(store, 'mid')
  assert.equal(mid.length, 1)
  assert.equal(mid[0].version, 1)
  assert.equal(mid[0].source, NARRATIVE_SOURCE)
  assert.deepEqual(JSON.parse(mid[0].evidence_refs_json), ['reflection:refl:1'])
  const diff = JSON.parse(mid[0].diff_json)
  assert.equal(diff.previous_text, null)
  assert.deepEqual(diff.changed_facets, ['chapter'])
  assert.ok(mid[0].text.includes('今天跟朋友说开了'))
  assert.equal(layerRows(store, 'slow').length, 0)
})

test('one major event (overdue promise or review-needed relationship) is enough for slow without new reflections', (t) => {
  const { dir, store } = setup(t)
  store.addProspective({
    id: 'p1', subjectId: 'default', content: '说好周末回电话',
    trigger: { type: 'time' }, dueAt: NOW - 3_600_000, createdAt: NOW - 7_200_000,
  })
  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'succeeded')
  const slow = layerRows(store, 'slow')
  assert.equal(slow.length, 1)
  assert.equal(slow[0].layer, 'slow')
  assert.equal(slow[0].source, NARRATIVE_SOURCE)
  assert.deepEqual(JSON.parse(slow[0].evidence_refs_json), ['prospective:p1'])
  assert.ok(slow[0].text.includes('我以前觉得') && slow[0].text.includes('现在'))
  assert.equal(layerRows(store, 'mid').length, 0)

  // A different store: a relationship flagged review_needed is also major.
  const second = setup(t)
  second.store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('rel:1', 'default', 'alice', '旧结论', '[]', NOW - 1000, 2, 1, '存在不同说法，待确认', 2)
  const review = runNarrative({ dir: second.dir, store: second.store, bucket: 'b2' })
  assert.equal(review.status, 'succeeded')
  assert.equal(layerRows(second.store, 'slow').length, 1)
  assert.deepEqual(JSON.parse(layerRows(second.store, 'slow')[0].evidence_refs_json), ['relationship:rel:1'])
})

test('same day slow already written → skipped_rate_limit (slow <= 1/day)', (t) => {
  const { dir, store } = setup(t)
  addReflection(store, { id: 'refl:1', before: '甲', createdAt: NOW - 20_000 })
  addReflection(store, { id: 'refl:2', after: '乙', createdAt: NOW - 10_000 })
  const first = runNarrative({ dir, store, bucket: 'n1' })
  assert.equal(first.status, 'succeeded')
  assert.equal(layerRows(store, 'slow').length, 1)

  addReflection(store, { id: 'refl:3', before: '丙', createdAt: NOW + 60_000 })
  addReflection(store, { id: 'refl:4', after: '丁', createdAt: NOW + 70_000 })
  const second = runNarrative({ dir, store, now: NOW + 120_000, bucket: 'n2' })
  assert.equal(second.skipped, 'skipped_rate_limit')
  assert.equal(layerRows(store, 'slow').length, 1, 'no second slow version today')
})

test('mid ceiling: 3/day shared with FR-32 → the next narrative mid is skipped_rate_limit', (t) => {
  const { dir, store } = setup(t)
  for (let index = 0; index < 3; index += 1) {
    store.writeSelfState({ subjectId: 'default', layer: 'mid', text: `中层已写第${index}次。`, evidenceRefs: [`reflection:old${index}`] })
  }
  addReflection(store, { id: 'refl:1', createdAt: NOW - 5000 })
  const result = runNarrative({ dir, store })
  assert.equal(result.skipped, 'skipped_rate_limit')
  assert.equal(layerRows(store, 'mid').length, 3)
})

test('a trait label rejects the whole batch (trait_label) and keeps the previous version', (t) => {
  const { dir, store } = setup(t)
  addReflection(store, { id: 'refl:1', text: '我是一个容易放弃的人。', createdAt: NOW - 5000 })
  const before = store.count('self_state_versions')
  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'trait_label')
  assert.equal(store.count('self_state_versions'), before, 'no version is written on a trait hit')
  assert.equal(layerRows(store, 'mid').length, 0)

  // The false-positive cases write normally.
  const clean = setup(t)
  addReflection(clean.store, { id: 'refl:2', text: '我是昨天才想明白的。', createdAt: NOW - 5000 })
  const ok = runNarrative({ dir: clean.dir, store: clean.store })
  assert.equal(ok.status, 'succeeded')
  assert.equal(layerRows(clean.store, 'mid').length, 1)
  assert.ok(layerRows(clean.store, 'mid')[0].text.includes('我是昨天才想明白的'))

  const ai = setup(t)
  addReflection(ai.store, { id: 'refl:3', text: '我是 AI。', createdAt: NOW - 5000 })
  const aiResult = runNarrative({ dir: ai.dir, store: ai.store })
  assert.equal(aiResult.status, 'succeeded')
  assert.equal(layerRows(ai.store, 'mid').length, 1)

  // The slow path (2 reflections) scans the same text: a trait phrase in the
  // quoted reflection rejects the whole batch and writes nothing.
  const slow = setup(t)
  addReflection(slow.store, { id: 'refl:4', text: '今天又拖了一次。', createdAt: NOW - 20_000 })
  addReflection(slow.store, { id: 'refl:5', text: '我是一个容易放弃的人。', createdAt: NOW - 10_000 })
  const slowResult = runNarrative({ dir: slow.dir, store: slow.store, bucket: 'b-trait' })
  assert.equal(slowResult.status, 'failed')
  assert.equal(slowResult.error, 'trait_label')
  assert.equal(layerRows(slow.store, 'slow').length, 0)
  assert.equal(layerRows(slow.store, 'mid').length, 0)
})

test('slow equal to the narrative text is refused (R10, no double write)', (t) => {
  const { dir, store } = setup(t)
  addReflection(store, { id: 'refl:1', createdAt: NOW - 20_000 })
  addReflection(store, { id: 'refl:2', createdAt: NOW - 10_000 })
  const probe = narrativePlan({ store, subjectId: 'default', now: NOW, cursor: {} })
  const slowText = probe.ops[0].text
  store.writeSelfState({ subjectId: 'default', layer: 'narrative', text: slowText })

  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'succeeded')
  assert.equal(result.outputCount, 0)
  assert.equal(layerRows(store, 'slow').length, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM self_state_versions WHERE layer = 'narrative'").get().n, 1)
})

test('no new reflections and no major event → no version (skipped_no_work)', (t) => {
  const { dir, store } = setup(t)
  const result = runNarrative({ dir, store })
  assert.equal(result.skipped, 'skipped_no_work')
  assert.equal(store.count('self_state_versions'), 0)
  assert.equal(store.count('process_runs'), 0)
})

test('per-layer text is clipped to <= 200 characters', (t) => {
  const { dir, store } = setup(t)
  const huge = '很长的一段话。'.repeat(80)
  addReflection(store, { id: 'refl:1', before: huge, createdAt: NOW - 20_000 })
  addReflection(store, { id: 'refl:2', after: huge, createdAt: NOW - 10_000 })
  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'succeeded')
  const slow = layerRows(store, 'slow')[0]
  assert.ok(slow.text.length <= 200, `slow text length ${slow.text.length}`)

  const midStore = setup(t)
  addReflection(midStore.store, { id: 'refl:9', text: huge, createdAt: NOW - 5000 })
  const midResult = runNarrative({ dir: midStore.dir, store: midStore.store })
  assert.equal(midResult.status, 'succeeded')
  const mid = layerRows(midStore.store, 'mid')[0]
  assert.ok(mid.text.length <= 200, `mid text length ${mid.text.length}`)
})

test('C15 regression: a placeholder no-change reflection is a day receipt, not evidence — one real reflection writes mid, never slow', (t) => {
  const { dir, store } = setup(t)
  const STATE = '安静、松散，带一点未整理的钝感；不焦虑，但知道墙角那堆盒子还在。'
  // Real 2026-12-24 shape: one real reflection that changed the narrative
  // state, plus the quiet-hour receipt whose text is the writer placeholder
  // and whose before_state == after_state == the old narrative.
  addReflection(store, {
    id: 'reflection:default:2026-12-24',
    text: '今天没有冲突，也没有未完成的事，只是一个偏安静、有点潮湿的普通日子。',
    before: '', after: STATE, createdAt: NOW - 20_000,
  })
  addReflection(store, {
    id: 'reflection:default:2026-12-24:quiet',
    text: '（内部反思未记录文字。）', before: STATE, after: STATE, createdAt: NOW - 10_000,
  })

  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'succeeded')
  assert.equal(layerRows(store, 'slow').length, 0, 'a placeholder receipt must not fake the 2-reflection slow bar')
  const mid = layerRows(store, 'mid')
  assert.equal(mid.length, 1)
  assert.equal(mid[0].text.includes('内部反思未记录文字'), false, 'placeholder text never enters a layer')
  assert.deepEqual(JSON.parse(mid[0].evidence_refs_json), ['reflection:default:2026-12-24'],
    'evidence_refs are not double-prefixed and exclude the placeholder row')
})

test('C15 regression: empty / whitespace / punctuation / sibling-placeholder / no-change rows are all ignored as evidence', (t) => {
  const { dir, store } = setup(t)
  addReflection(store, { id: 'reflection:empty', text: '', before: '甲', after: '乙', createdAt: NOW - 50_000 })
  addReflection(store, { id: 'reflection:blank', text: '   \n ', before: '甲', after: '乙', createdAt: NOW - 40_000 })
  addReflection(store, { id: 'reflection:punct', text: '。！？', before: '甲', after: '乙', createdAt: NOW - 30_000 })
  addReflection(store, { id: 'reflection:update', text: '（内部反思更新了自状态。）', before: '甲', after: '乙', createdAt: NOW - 20_000 })
  addReflection(store, { id: 'reflection:same', text: '今天没什么变化，照旧。', before: '同一个状态', after: '同一个状态', createdAt: NOW - 10_000 })
  const result = runNarrative({ dir, store })
  assert.equal(result.skipped, 'skipped_no_work')
  assert.equal(store.count('self_state_versions'), 0)

  // Two real changing reflections still trigger slow.
  const good = setup(t)
  addReflection(good.store, { id: 'reflection:a', text: '今天把话说开了。', before: '', after: '更愿意先听。', createdAt: NOW - 20_000 })
  addReflection(good.store, { id: 'reflection:b', text: '又想到那件事。', before: '更愿意先听。', after: '更愿意先听，再问一句。', createdAt: NOW - 10_000 })
  const ok = runNarrative({ dir: good.dir, store: good.store })
  assert.equal(ok.status, 'succeeded')
  assert.equal(layerRows(good.store, 'slow').length, 1)
  const slow = layerRows(good.store, 'slow')[0]
  assert.ok(slow.text.includes('更愿意先听') && slow.text.includes('再问一句'))
})

test('C15 regression: when both sides resolve to the same state, slow does not repeat it as 我以前觉得 X，现在 X', (t) => {
  const { dir, store } = setup(t)
  const STATE = '安静、松散，带一点未整理的钝感'
  addReflection(store, { id: 'reflection:a', text: '想明白了一件事。', before: STATE, after: '', createdAt: NOW - 20_000 })
  addReflection(store, { id: 'reflection:b', text: '又确认了一次。', before: '', after: STATE, createdAt: NOW - 10_000 })
  const result = runNarrative({ dir, store })
  assert.equal(result.status, 'succeeded')
  const slow = layerRows(store, 'slow')[0]
  assert.equal(slow.text.split(STATE).length - 1, 1, 'the shared state is written once')
  assert.ok(slow.text.includes('现在还是这样'))
  assert.equal(slow.text.includes(`现在${STATE}`), false)
})

test('reflection evidence predicate rejects placeholder / empty / no-change rows and keeps legacy rows without a recorded state', () => {
  assert.equal(isPlaceholderReflectionText('（内部反思未记录文字。）'), true)
  assert.equal(isPlaceholderReflectionText('（内部反思更新了自状态。）'), true)
  assert.equal(isPlaceholderReflectionText(''), true)
  assert.equal(isPlaceholderReflectionText('今天想通了。'), false)
  assert.equal(isReflectionEvidence({ text: '（内部反思未记录文字。）', before_state: 'x', after_state: 'x' }), false)
  assert.equal(isReflectionEvidence({ text: ' ', before_state: 'x', after_state: 'y' }), false)
  assert.equal(isReflectionEvidence({ text: '。', before_state: 'x', after_state: 'y' }), false)
  assert.equal(isReflectionEvidence({ text: '今天想通了。', before_state: 'x', after_state: 'x' }), false)
  assert.equal(isReflectionEvidence({ text: '今天想通了。', before_state: '', after_state: 'x' }), true)
  assert.equal(isReflectionEvidence({ text: '今天想通了。', before_state: '', after_state: '' }), true)
})

test('handler apply refuses fast/narrative layers and evidence-less writes; only slow|mid are allowed', () => {
  const store = new LifeStore(':memory:')
  try {
    for (const layer of ['fast', 'narrative']) {
      assert.throws(
        () => narrativeHandler.apply({
          store, subjectId: 'default', now: NOW,
          op: { op: 'write_self_state', layer, text: '这一层不许写。', evidence_refs: ['reflection:r1'] },
        }),
        (error) => error.code === 'NARRATIVE_INVALID_LAYER',
      )
    }
    assert.throws(
      () => narrativeHandler.apply({
        store, subjectId: 'default', now: NOW,
        op: { op: 'write_self_state', layer: 'slow', text: '没有证据的慢层。', evidence_refs: [] },
      }),
      (error) => error.code === 'NARRATIVE_EVIDENCE_REQUIRED',
    )
    assert.throws(
      () => narrativeHandler.apply({
        store, subjectId: 'default', now: NOW,
        op: { op: 'write_self_state', layer: 'slow', text: '我是一个很慢的人。', evidence_refs: ['reflection:r1'] },
      }),
      (error) => error.code === 'trait_label',
    )
    assert.equal(store.count('self_state_versions'), 0)
  } finally { store.close() }
})
