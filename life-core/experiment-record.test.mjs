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

test('record honesty: TE-A is 已实现、待跑; TE-B/TE-C are 未执行; no filled result numbers', () => {
  assert.match(doc, /本文件不含任何实测结果数字/)
  assert.match(teA, /\*\*状态：已实现、待跑。\*\*/)
  assert.match(teB, /\*\*状态：未执行。\*\*/)
  assert.match(teC, /\*\*状态：未执行。\*\*/)
  assert.match(teA, /### 1\.5 结果\n\n\*\*未执行。\*\*/)
  assert.match(teB, /### 2\.4 结果\n\n\*\*未执行。\*\*/)
  assert.match(teC, /### 3\.4 结果\n\n\*\*未执行。\*\*/)
  // The status table in §0 agrees with the section status lines.
  assert.match(doc, /\| TE-A \| \*\*已实现、待跑\*\* \|/)
  assert.match(doc, /\| TE-B \| \*\*未执行\*\* \|/)
  assert.match(doc, /\| TE-C \| \*\*未执行\*\* \|/)
  // No fabricated figures: no percentages anywhere, and result tables hold
  // only （待填） cells (no bare numeric result cells).
  assert.doesNotMatch(doc, /\d+(?:\.\d+)?\s*%/)
  for (const section of [teA, teB, teC]) {
    assert.ok(section.includes('（待填）'), 'result template cells stay unfilled')
  }
  assert.doesNotMatch(teA + teB + teC, /\|\s*\d+(?:\.\d+)?\s*\|/)
  assert.doesNotMatch(teA, /状态：已执行/)
  assert.doesNotMatch(teB, /状态：已执行/)
  assert.doesNotMatch(teC, /状态：已执行/)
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
