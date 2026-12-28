/**
 * v2.1.0 FR-61 (C-32): frozen process registry — fields, load-time validation,
 * declared-only entries, single-source habit budget and stable params hash.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PROCESSES, PROCESS_NAMES, DECLARED_PROCESS_NAMES, SCHEDULABLE_PROCESS_NAMES,
  PROCESS_REGISTRY_INVALID, validateProcessRegistry, registryEntry, registryParamsHash, paramsHashFor,
  SENTIMENT_PROCESS_VERSION, RELATIONSHIP_PROCESS_VERSION, METACOGNITION_PROCESS_VERSION,
  NARRATIVE_PROCESS_VERSION, HABIT_PROCESS_VERSION,
} from './process-registry.mjs'
import { HABIT_LIMITS } from './habit-strength.mjs'

function cloneProcesses() {
  return JSON.parse(JSON.stringify(PROCESSES))
}

test('registry: five scheduled names derived from the table, three declared-only entries, everything frozen', () => {
  assert.deepEqual([...PROCESS_NAMES], ['sentiment', 'relationship', 'metacognition', 'narrative', 'habit'])
  assert.deepEqual([...DECLARED_PROCESS_NAMES], ['encoding', 'consolidation', 'worry'])
  assert.deepEqual([...SCHEDULABLE_PROCESS_NAMES], [...PROCESS_NAMES])
  assert.equal(PROCESSES.length, 8)
  assert.deepEqual(PROCESSES.filter((entry) => entry.kind === 'process').map((entry) => entry.id), [...PROCESS_NAMES])
  assert.equal(Object.isFrozen(PROCESSES), true)
  for (const entry of PROCESSES) {
    assert.equal(Object.isFrozen(entry), true, entry.id)
    assert.equal(Object.isFrozen(entry.inputs), true, entry.id)
    assert.equal(Object.isFrozen(entry.outputs), true, entry.id)
    assert.equal(Object.isFrozen(entry.queue), true, entry.id)
    assert.equal(Object.isFrozen(entry.budget), true, entry.id)
    assert.equal(Object.isFrozen(entry.switch), true, entry.id)
    assert.equal(Object.isFrozen(entry.retention), true, entry.id)
    // v2.2: +real call — modelCall equals whitelist membership.
    assert.equal(entry.modelCall, entry.id === 'narrative' || entry.id === 'metacognition', `${entry.id} modelCall must equal the v2.2 whitelist`)
    assert.equal(entry.switch.default, false)
    assert.deepEqual(entry.retention, { table: 'process_runs', maxRows: 2000, maxAgeDays: 90 })
    assert.ok(Array.isArray(entry.inputs) && entry.inputs.length > 0)
    assert.ok(Array.isArray(entry.outputs) && entry.outputs.length > 0)
  }
  // Versions: three new constants this release + the two existing ones.
  assert.equal(registryEntry('sentiment').version, SENTIMENT_PROCESS_VERSION)
  assert.equal(registryEntry('relationship').version, RELATIONSHIP_PROCESS_VERSION)
  assert.equal(registryEntry('metacognition').version, METACOGNITION_PROCESS_VERSION)
  assert.equal(registryEntry('narrative').version, NARRATIVE_PROCESS_VERSION)
  assert.equal(registryEntry('habit').version, HABIT_PROCESS_VERSION)
  assert.equal(PROCESS_NAMES.includes('encoding'), false)
  assert.equal(registryEntry('encoding').kind, 'declared')
})

test('declared entries: no handler, no tick, switch must be null, queue none', () => {
  for (const name of DECLARED_PROCESS_NAMES) {
    const entry = registryEntry(name)
    assert.equal(entry.kind, 'declared')
    assert.equal(entry.handler, null)
    assert.equal(entry.switch.global, null)
    assert.equal(entry.switch.local, null)
    assert.equal(entry.queue.mode, 'none')
    assert.equal(entry.cadence, 'event-driven')
    assert.equal(entry.cadence === 'tick-5m', false)
  }
  // A declared entry cannot sneak into the scheduler: PROCESS_NAMES has no declared id.
  for (const name of DECLARED_PROCESS_NAMES) assert.equal(PROCESS_NAMES.includes(name), false)
})

test('validation: missing field / unknown kind / duplicate id / unknown output all throw PROCESS_REGISTRY_INVALID', () => {
  const missing = cloneProcesses()
  delete missing[0].budget
  assert.throws(() => validateProcessRegistry(missing), (error) => error.code === PROCESS_REGISTRY_INVALID)

  const badKind = cloneProcesses()
  badKind[1].kind = 'daemon'
  assert.throws(() => validateProcessRegistry(badKind), (error) => error.code === PROCESS_REGISTRY_INVALID)

  const duplicate = cloneProcesses()
  duplicate[1].id = 'sentiment'
  assert.throws(() => validateProcessRegistry(duplicate), (error) => error.code === PROCESS_REGISTRY_INVALID)

  const badOutput = cloneProcesses()
  badOutput[0].outputs = ['observation', 'canonical_memory']
  assert.throws(() => validateProcessRegistry(badOutput), (error) => error.code === PROCESS_REGISTRY_INVALID)

  const modelCall = cloneProcesses()
  modelCall[0].modelCall = true
  assert.throws(() => validateProcessRegistry(modelCall), (error) => error.code === PROCESS_REGISTRY_INVALID)

  const declaredSwitch = cloneProcesses()
  declaredSwitch.find((entry) => entry.id === 'encoding').switch.global = 'processes'
  assert.throws(() => validateProcessRegistry(declaredSwitch), (error) => error.code === PROCESS_REGISTRY_INVALID)

  const missingHandler = cloneProcesses()
  missingHandler[0].handler = null
  assert.throws(() => validateProcessRegistry(missingHandler), (error) => error.code === PROCESS_REGISTRY_INVALID)

  // The shipped registry itself is valid.
  assert.equal(validateProcessRegistry(), true)
})

test('habit budget is the single source of truth (HABIT_LIMITS.perDay === 2), others 24/null', () => {
  assert.equal(HABIT_LIMITS.perDay, 2)
  assert.equal(registryEntry('habit').budget.perDay, HABIT_LIMITS.perDay)
  assert.equal(registryEntry('habit').budget.perDay, 2)
  assert.equal(registryEntry('habit').budget.phase, null)
  assert.equal(registryEntry('sentiment').budget.perDay, 24)
  for (const name of ['relationship', 'metacognition', 'narrative']) {
    assert.equal(registryEntry(name).budget.perDay, null, `${name} defers to PROCESS_LIMITS.perDay`)
  }
  assert.equal(registryEntry('sentiment').queue.mode, 'turn-enqueue')
  for (const name of ['relationship', 'metacognition', 'narrative', 'habit']) {
    assert.equal(registryEntry(name).queue.mode, 'cursor-scan')
  }
  assert.ok(registryEntry('sentiment').triggers.includes('turn'))
  for (const name of ['relationship', 'metacognition', 'narrative', 'habit']) {
    assert.equal(registryEntry(name).triggers.includes('turn'), false)
  }
  assert.equal(registryEntry('habit').switch.local, 'habits.enabled')
  for (const name of ['sentiment', 'relationship', 'metacognition', 'narrative']) {
    assert.equal(registryEntry(name).switch.local, null)
    assert.equal(registryEntry(name).switch.global, 'processes')
  }
})

test('paramsHash: field order independent, changes with a declared field, ignores version/handler', () => {
  const base = registryEntry('habit')
  const baseHash = registryParamsHash(base)
  assert.equal(baseHash.length, 16)
  assert.equal(paramsHashFor('habit'), baseHash)

  const reordered = Object.fromEntries(Object.entries(base).reverse())
  assert.equal(registryParamsHash(reordered), baseHash)

  const changedBudget = { ...base, budget: { perDay: 5, phase: null } }
  assert.notEqual(registryParamsHash(changedBudget), baseHash)

  const changedVersion = { ...base, version: 'habit-v9' }
  assert.equal(registryParamsHash(changedVersion), baseHash)
  const changedHandler = { ...base, handler: 'other' }
  assert.equal(registryParamsHash(changedHandler), baseHash)

  // Different process → different hash.
  assert.notEqual(paramsHashFor('sentiment'), baseHash)
})
