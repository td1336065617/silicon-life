/**
 * v1.0 batch 6 — experiment record checks (FR-52; NFR-26): structure, honest
 * not-executed markers, and the LIFE_CONTEXT_ENABLED covariate in all three
 * TE sections. The record must not carry fabricated result figures.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DOC_PATH = fileURLToPath(new URL('../硅基生命-实验记录-v1.0.md', import.meta.url))
const TE_A_JSON_PATH = fileURLToPath(new URL('../硅基生命-实验记录-v1.0-TE-A.json', import.meta.url))
const TE_A_QUERIES_PATH = fileURLToPath(new URL('../硅基生命-实验记录-v1.0-TE-A-queries.json', import.meta.url))
const doc = readFileSync(DOC_PATH, 'utf8')

function sectionOf(number) {
  const marker = `## ${number}. TE-`
  const start = doc.indexOf(`\n${marker}`)
  assert.notEqual(start, -1, `section ${number} (TE-) is missing`)
  const rest = doc.slice(start + 1)
  const end = rest.indexOf('\n## ', 1)
  return end === -1 ? rest : rest.slice(0, end)
}

const teA = sectionOf(1)
const teB = sectionOf(2)
const teC = sectionOf(3)

test('record structure: TE-A/B/C sections with preconditions, commands, result and no new TE ids', () => {
  assert.match(doc, /^# 硅基生命：实验记录 v1\.0/)
  assert.match(doc, /日期：2026-12-26/)
  for (const [name, section] of [['TE-A', teA], ['TE-B', teB], ['TE-C', teC]]) {
    assert.match(section, new RegExp(name), `${name} heading`)
    assert.match(section, /前置条件/, `${name} preconditions`)
    assert.match(section, /（命令）/, `${name} has a rerun command block`)
    assert.match(section, /```bash/, `${name} has runnable commands`)
    assert.match(section, /结果/, `${name} result section`)
    assert.match(section, /协变量/, `${name} covariate`)
  }
  // TE-A: the four metrics and the scaffold surface.
  assert.match(teA, /指标口径/)
  for (const token of ['final hit@3', '无标签挤出率', '禁项注入数', 'p95', 'runTeA', 'experiment-te-a.mjs']) {
    assert.ok(teA.includes(token), `TE-A documents ${token}`)
  }
  assert.match(teA, /LIFE_CONTEXT_ENABLED=1/)
  assert.match(teA, /LIFE_CONTEXT_ENABLED=0/)
  // TE-B: exactly the four probes from the plan, B-table record fields.
  for (const probe of ['P1', 'P2', 'P3', 'P4']) assert.ok(teB.includes(probe), `TE-B probe ${probe}`)
  for (const field of ['probe_id', 'candidate_surfaced', 'decision', 'delivered', 'repeat_count', 'user_rating']) {
    assert.ok(teB.includes(field), `TE-B field ${field}`)
  }
  // TE-C: the three arms from the same S_pre, C-table record fields.
  for (const token of ['S_pre', 'corrected', 'rollback', 'arm', 'snapshot_id', 'evidence_ref']) {
    assert.ok(teC.includes(token), `TE-C token ${token}`)
  }
  assert.doesNotMatch(doc, /TE-[D-Z]/, 'no new TE ids beyond A/B/C')
  assert.doesNotMatch(doc, /实验\s*[D-Z]\b/)
})

test('record honesty: TE-A is 已跑 with raw JSON; TE-B/TE-C are 未执行; templates stay unfilled', () => {
  assert.match(doc, /TE-A 已于 2026-12-27 夜在真实库快照上实跑/)
  assert.match(teA, /\*\*状态：已跑（2026-12-27 夜）。\*\*/)
  assert.match(teB, /\*\*状态：未执行。\*\*/)
  assert.match(teC, /\*\*状态：未执行。\*\*/)
  assert.doesNotMatch(teA, /### 1\.5 结果\n\n\*\*未执行。\*\*/)
  assert.match(teB, /### 2\.4 结果\n\n\*\*未执行。\*\*/)
  assert.match(teC, /### 3\.4 结果\n\n\*\*未执行。\*\*/)
  // The status table in §0 agrees with the section status lines.
  assert.match(doc, /\| TE-A \| \*\*已跑（2026-12-27 夜）\*\* \|/)
  assert.match(doc, /\| TE-B \| \*\*未执行\*\* \|/)
  assert.match(doc, /\| TE-C \| \*\*未执行\*\* \|/)
  // No fabricated figures: no percentages anywhere; TE-B/TE-C result tables
  // still hold only （待填） cells (no bare numeric result cells); TE-A has a
  // real run and is cross-checked against its raw JSON in the next test.
  assert.doesNotMatch(doc, /\d+(?:\.\d+)?\s*%/)
  for (const section of [teB, teC]) {
    assert.ok(section.includes('（待填）'), 'result template cells stay unfilled')
  }
  assert.doesNotMatch(teB + teC, /\|\s*\d+(?:\.\d+)?\s*\|/)
  assert.doesNotMatch(teA, /状态：已执行/)
  assert.doesNotMatch(teB, /状态：已执行/)
  assert.doesNotMatch(teC, /状态：已执行/)
})

test('TE-A record is backed by the raw JSON: metrics, freeze, snapshot and query set agree', () => {
  const result = JSON.parse(readFileSync(TE_A_JSON_PATH, 'utf8'))
  const querySet = JSON.parse(readFileSync(TE_A_QUERIES_PATH, 'utf8'))
  assert.equal(result.experiment, 'TE-A')
  assert.equal(result.version, 'te-a-v1')
  assert.equal(result.freeze.queryCount, 36)
  assert.equal(querySet.queries.length, 36)
  assert.equal(querySet.meta.sampling.seed, 20261227)
  // Self-labelled: every query's cue comes from the episode it expects.
  for (const query of querySet.queries) {
    assert.equal(query.expectedIds.includes(query.sourceEpisodeId), true, `${query.id} expects its own source episode`)
    assert.equal(query.cue.length > 0, true)
  }
  const { metrics, freeze, snapshot } = result
  assert.ok(teA.includes('run_id=te-a-real-2026-12-27T1420Z'))
  assert.ok(teA.includes(result.frozenVersion))
  assert.ok(teA.includes(freeze.fingerprint))
  assert.ok(teA.includes(freeze.querySetHash))
  assert.ok(teA.includes(String(freeze.clockAt)))
  assert.ok(teA.includes(snapshot.sha256))
  assert.ok(teA.includes(result.source.sha256Before.slice(0, 8)))
  assert.ok(teA.includes(`${metrics.finalHitAt3.on.hits}/${metrics.finalHitAt3.on.total}`))
  assert.ok(teA.includes(`${metrics.finalHitAt3.off.hits}/${metrics.finalHitAt3.off.total}`))
  assert.ok(teA.includes(`${metrics.untaggedSqueezeRate.squeezed}/${metrics.untaggedSqueezeRate.untagged}`))
  assert.ok(teA.includes(String(metrics.finalHitAt3.pairedDelta)))
  assert.equal(metrics.forbiddenInjections.total, 0)
  assert.equal(metrics.forbiddenInjections.ok, true)
  assert.ok(teA.includes(metrics.latencyP95Ms.on.toFixed(3)))
  assert.ok(teA.includes(metrics.latencyP95Ms.off.toFixed(3)))
  assert.ok(teA.includes(metrics.latencyP95Ms.overall.toFixed(3)))
  assert.equal(result.conclusion.claim, '状态改变→注入改变')
  assert.ok(teA.includes(result.conclusion.claim))
  assert.match(teA, /自标注/)
  assert.match(teA, /原文对自身/)
})

test('record covariate: LIFE_CONTEXT_ENABLED is recorded in TE-A, TE-B and TE-C with its source and effective value', () => {
  for (const [name, section] of [['TE-A', teA], ['TE-B', teB], ['TE-C', teC]]) {
    assert.ok(section.includes('LIFE_CONTEXT_ENABLED'), `${name} names the covariate`)
    assert.ok(section.includes('协变量'), `${name} labels the covariate field`)
    assert.ok(section.includes('有效值'), `${name} records the effective value, not just the raw env`)
    assert.ok(section.includes('ui-settings.json'), `${name} records the 3210 settings file value`)
  }
  assert.ok((doc.match(/LIFE_CONTEXT_ENABLED/g) ?? []).length >= 6)
  assert.match(teA, /freeze\.fingerprint/)
  assert.match(teA, /orderSeed/)
  assert.match(teA, /快照 `sha256`|快照 sha256|`sha256`/)
  // TE-C compares only arms run with the same effective switch.
  assert.match(teC, /三组必须一致/)
})
