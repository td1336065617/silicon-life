/**
 * v1.0 batch 4 — graph extraction egress + budget governance (FR-54; NFR-27).
 *
 * Proves: SURFACES/COVERAGE_MATRIX grow 12 -> 13 by exactly one entry
 * (graph_extraction, gateRequired), the gate runs that surface with the same
 * fail-closed classification as every other cloud-model surface, and the
 * `graph_extract` budget phase is capped at <= 2 calls per calendar day.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SURFACES, COVERAGE_MATRIX, EgressCoverageGate, normalizeSurface,
} from './egress-coverage.mjs'
import {
  DEFAULT_MODEL_BUDGET_LIMITS, resolveModelBudgetLimits, ModelBudget, localDayKey,
} from './budget.mjs'

const NOW = 1_000_000
const BASELINE_SURFACES = [
  'main_conversation', 'background_diary', 'background_reflection', 'background_encoding',
  'background_sleep', 'background_embedding', 'wake', 'dsh_telemetry', 'error_stack',
  'logs', 'export', 'proactive_message',
]
const unit = (text, extra = {}) => ({ id: 'u1', text, sensitivity: 'normal', ...extra })

/* 1 ---------------------------------------------------------------------- */
test('graph egress: SURFACES/COVERAGE_MATRIX are 14 — v2.1.1 adds PROCESS_MODEL (data-free probe), both gateRequired', () => {
  assert.equal(SURFACES.GRAPH_EXTRACTION, 'graph_extraction')
  assert.equal(Object.keys(SURFACES).length, 14)
  assert.equal(Object.keys(COVERAGE_MATRIX).length, 14)
  const added = Object.keys(COVERAGE_MATRIX).filter((id) => !BASELINE_SURFACES.includes(id))
  assert.deepEqual(added, ['graph_extraction', 'process_model'], '12 -> 14 adds graph_extraction and process_model')
  const processModel = COVERAGE_MATRIX.process_model
  assert.equal(processModel.id, 'process_model')
  assert.equal(processModel.gateRequired, true)
  assert.equal(processModel.modelCall, true)
  assert.equal(processModel.destination, 'cloud_model')
  assert.equal(processModel.purpose, 'process_model')
  assert.equal(processModel.memoryPersistence, false)
  assert.equal(processModel.storage, 'none')
  assert.equal(processModel.thirdParty, 'deny_request')
  assert.equal(processModel.noRecord, 'deny')
  assert.equal(processModel.redactPii, 'always')
  assert.equal(processModel.requiresAuthorization, false)
  assert.equal(processModel.requiresExportApproval, false)
  assert.equal(processModel.requiresInterception, false)
  const policy = COVERAGE_MATRIX.graph_extraction
  assert.equal(policy.id, 'graph_extraction')
  assert.equal(policy.gateRequired, true)
  assert.equal(policy.modelCall, true)
  assert.equal(policy.destination, 'cloud_model')
  assert.equal(policy.purpose, 'graph_extraction')
  assert.equal(policy.memoryPersistence, true)
  assert.equal(policy.storage, 'graph_extraction_candidates')
  for (const entry of Object.values(COVERAGE_MATRIX)) assert.equal(entry.gateRequired, true)
  // The extraction module goes through this exact surface (source-level guard).
  const source = readFileSync(new URL('./graph-extraction.mjs', import.meta.url), 'utf8')
  assert.ok(source.includes("surface: 'graph_extraction'"))
  assert.ok(source.includes('egressCoverage.decide('))
})

/* 2 ---------------------------------------------------------------------- */
test('graph egress: a normal graph_extraction request is allowed, receipted under the new surface, and aliases resolve', () => {
  const gate = new EgressCoverageGate({ now: () => NOW })
  assert.equal(normalizeSurface('graph_extraction'), 'graph_extraction')
  assert.equal(normalizeSurface('graph'), 'graph_extraction')
  assert.equal(normalizeSurface('图谱抽取'), 'graph_extraction')
  const result = gate.decide({ surface: 'graph_extraction', units: [unit('正常材料：甲和乙是同事')] })
  assert.equal(result.allowed, true)
  assert.equal(result.surface, 'graph_extraction')
  assert.equal(result.receipt.surface, 'graph_extraction')
  assert.ok(typeof result.receipt.receiptId === 'string' && result.receipt.receiptId.length > 0)
  assert.equal(gate.receipts.length, 1)
  const coverage = gate.coverage()
  assert.equal(coverage.allSurfacesListed, true)
  assert.equal(coverage.surfaces.length, 14)
  assert.ok(coverage.modelCallSurfaces.includes('graph_extraction'))
  assert.equal(coverage.nonModelSurfaces.includes('graph_extraction'), false)
  assert.equal(coverage.surfaces.find((s) => s.id === 'graph_extraction').gateRequired, true)
})

/* 3 ---------------------------------------------------------------------- */
test('graph egress: the new surface keeps fail-closed rules (local_only / third_party / untagged / no_record all denied) and still records a receipt', () => {
  const gate = new EgressCoverageGate({ now: () => NOW })
  const cases = [
    [{ sensitivity: 'local_only' }, 'local_only'],
    [{ sensitivity: 'third_party' }, 'third_party'],
    [{ sensitivity: 'unknown' }, 'unknown'],
    [{ sensitivity: null }, 'untagged'],
  ]
  for (const [extra, label] of cases) {
    const result = gate.decide({ surface: 'graph_extraction', units: [unit('x', extra)] })
    assert.equal(result.allowed, false, label)
    assert.equal(result.surface, 'graph_extraction', label)
    assert.equal(result.receipt.surface, 'graph_extraction', label)
  }
  const noRecord = gate.decide({ surface: 'graph_extraction', mode: 'no_record', units: [unit('hello')] })
  assert.equal(noRecord.allowed, false, 'noRecord policy is deny')
  assert.equal(noRecord.record, false)
  assert.equal(gate.receipts.length, cases.length + 1)
})

/* 4 ---------------------------------------------------------------------- */
test('graph budget: phase graph_extract is capped at 2/day (default, env override), peek agrees, and other phases are unaffected', () => {
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxGraphExtractCallsPerDay, 2)
  assert.equal(resolveModelBudgetLimits({}, {}).maxGraphExtractCallsPerDay, 2)
  assert.equal(resolveModelBudgetLimits({}, { LIFE_MODEL_BUDGET_MAX_GRAPH_EXTRACTION_PER_DAY: '0' }).maxGraphExtractCallsPerDay, 0)
  assert.equal(resolveModelBudgetLimits({ maxGraphExtractCallsPerDay: 7 }, {}).maxGraphExtractCallsPerDay, 7)
  const budget = new ModelBudget({ env: {}, limits: { maxGraphExtractCallsPerDay: 2 } })
  const day = new Date(2026, 11, 26, 12, 0, 0).getTime()
  assert.equal(localDayKey(day), '2026-12-26')
  assert.equal(budget.tryConsume({ phase: 'graph_extract', tokens: 10, now: day }).allowed, true)
  assert.equal(budget.tryConsume({ phase: 'graph_extract', tokens: 10, now: day + 1000 }).allowed, true)
  const third = budget.tryConsume({ phase: 'graph_extract', tokens: 10, now: day + 2000 })
  assert.equal(third.allowed, false)
  assert.equal(third.reason, 'daily_phase_limit')
  assert.equal(third.phase, 'graph_extract')
  const peeked = budget.peek({ phase: 'graph_extract', tokens: 10, now: day + 3000 })
  assert.equal(peeked.allowed, false)
  assert.equal(peeked.reason, 'daily_phase_limit')
  assert.equal(budget.usage(day + 3000).byPhase.graph_extract, 2)
  // The next calendar day resets the phase count.
  assert.equal(budget.tryConsume({ phase: 'graph_extract', tokens: 10, now: day + 24 * 60 * 60 * 1000 }).allowed, true)
  // Other phases are not bound by the graph cap.
  for (let i = 0; i < 3; i += 1) {
    assert.equal(budget.tryConsume({ phase: 'diary', tokens: 1, now: day + 4000 + i }).allowed, true)
  }
})
