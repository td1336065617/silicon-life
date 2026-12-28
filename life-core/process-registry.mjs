/**
 * process-registry.mjs — v2.1.0 (FR-61; C-32): the single, frozen process
 * registry (pure data + validation, no table, no I/O).
 *
 * `PROCESSES` declares every latent process once: the five scheduled
 * processes (`kind:'process'`) and the three declared-only ones
 * (`kind:'declared'`: encoding / consolidation / worry — registered for
 * observability, never scheduled by the runner and never writing
 * `process_runs`). `PROCESS_NAMES` is derived from it and stays the same
 * five names the v1.0 runner already understands.
 *
 * Load-time validation: a missing required field, an unknown kind, a
 * duplicate id or an unknown output throws `PROCESS_REGISTRY_INVALID`.
 * Every entry is deep-frozen. `modelCall` is `false` for every entry in
 * v2.1 (FR-63 real calls are v2.2); turning one on must be a new decision.
 *
 * `paramsHash` is `sha256(stableJson(declared fields))[:16]`: field order
 * never matters and `version`/`handler` are excluded. Changing any declared
 * parameter changes the hash, which is what the first-run audit compares.
 */
import { createHash } from 'node:crypto'
import { HABIT_LIMITS, HABIT_PARAMS_VERSION } from './habit-strength.mjs'

export const PROCESS_REGISTRY_INVALID = 'PROCESS_REGISTRY_INVALID'

export const SENTIMENT_PROCESS_VERSION = 'sentiment-v1'
export const RELATIONSHIP_PROCESS_VERSION = 'relationship-v1'
export const METACOGNITION_PROCESS_VERSION = 'metacognition-v1'
export const NARRATIVE_PROCESS_VERSION = 'narrative-v1'
export const HABIT_PROCESS_VERSION = HABIT_PARAMS_VERSION
export const ENCODING_PROCESS_VERSION = 'encoding-v1'
export const CONSOLIDATION_PROCESS_VERSION = 'consolidation-v1'
export const WORRY_PROCESS_VERSION = 'worry-v1'

export const ALLOWED_OUTPUTS = Object.freeze(['observation', 'impression', 'candidate', 'conflict'])
/**
 * 设计 v2.2 §4.1/§4.6: the ONLY processes allowed to make a real model call.
 * `modelCall` must equal membership of this whitelist (load-time assertion).
 */
export const MODEL_CALL_PROCESS_NAMES = Object.freeze(['narrative', 'metacognition'])
export const PROCESS_KINDS = Object.freeze(['process', 'declared'])
export const PROCESS_TRIGGERS = Object.freeze(['timer', 'turn', 'owner', 'manual', 'startup'])
export const QUEUE_MODES = Object.freeze(['turn-enqueue', 'cursor-scan', 'none'])
export const CADENCES = Object.freeze(['tick-5m', 'event-driven'])

/** Fixed question vocabulary per workspace-conflict dimension (no original text). */
export const CONFLICT_QUESTIONS = Object.freeze({
  relationship_polarity: '关于一段关系的证据出现了不同说法，请复核。',
  self_narrative_correction: '近来的自我叙事与一条纠正有不同说法，请复核。',
})
export const CONFLICT_DIMENSION_BY_QUESTION = Object.freeze(
  Object.fromEntries(Object.entries(CONFLICT_QUESTIONS).map(([dimension, question]) => [question, dimension])),
)

const RETENTION = Object.freeze({ table: 'process_runs', maxRows: 2000, maxAgeDays: 90 })
const TICK_TRIGGERS = Object.freeze(['timer', 'startup', 'owner', 'manual'])

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

function registryError(message, details = {}) {
  const error = new Error(`${PROCESS_REGISTRY_INVALID}: ${message}`)
  error.name = 'ProcessRegistryError'
  error.code = PROCESS_REGISTRY_INVALID
  error.details = details
  return error
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function processEntry({ id, version, inputs, outputs, queue, budget, triggers, switchConfig, handler, localSwitch = null, modelCall = false }) {
  return deepFreeze({
    id,
    kind: 'process',
    version,
    inputs: Object.freeze([...inputs]),
    outputs: Object.freeze([...outputs]),
    queue: { ...queue },
    budget: { perDay: budget.perDay, phase: budget.phase ?? null },
    cadence: 'tick-5m',
    triggers: Object.freeze([...triggers]),
    receipt: { ...RETENTION },
    retention: { ...RETENTION },
    switch: { global: switchConfig.global, local: localSwitch, default: false },
    handler,
    modelCall: modelCall === true,
  })
}

function declaredEntry({ id, version, inputs, outputs, triggers }) {
  return deepFreeze({
    id,
    kind: 'declared',
    version,
    inputs: Object.freeze([...inputs]),
    outputs: Object.freeze([...outputs]),
    queue: { mode: 'none', maxInput: 0, maxQueue: 0 },
    budget: { perDay: null, phase: null },
    cadence: 'event-driven',
    triggers: Object.freeze([...triggers]),
    receipt: { ...RETENTION },
    retention: { ...RETENTION },
    switch: { global: null, local: null, default: false },
    handler: null,
    modelCall: false,
  })
}

const RAW_PROCESSES = [
  processEntry({
    id: 'sentiment',
    version: SENTIMENT_PROCESS_VERSION,
    inputs: ['episodes', 'process_queue'],
    outputs: ['observation'],
    queue: { mode: 'turn-enqueue', maxInput: 40, maxQueue: 200 },
    // FR-61.4: the daily cap now lives in the registry (24/day for sentiment,
    // 6/day for the others via `perDay:null` → PROCESS_LIMITS.perDay).
    budget: { perDay: 24, phase: null },
    triggers: [...TICK_TRIGGERS, 'turn'],
    switchConfig: { global: 'processes' },
    handler: 'sentiment',
  }),
  processEntry({
    id: 'relationship',
    version: RELATIONSHIP_PROCESS_VERSION,
    inputs: ['episodes', 'relationship_evidence'],
    outputs: ['impression', 'conflict'],
    queue: { mode: 'cursor-scan', maxInput: 40, maxQueue: 200 },
    budget: { perDay: null, phase: null },
    triggers: TICK_TRIGGERS,
    switchConfig: { global: 'processes' },
    handler: 'relationship',
  }),
  processEntry({
    id: 'metacognition',
    version: METACOGNITION_PROCESS_VERSION,
    inputs: ['episodes', 'reflections', 'relationship_evidence', 'recall_traces', 'episode_corrections'],
    outputs: ['observation', 'candidate', 'conflict'],
    queue: { mode: 'cursor-scan', maxInput: 40, maxQueue: 200 },
    budget: { perDay: null, phase: null },
    triggers: TICK_TRIGGERS,
    switchConfig: { global: 'processes' },
    handler: 'metacognition',
    modelCall: true,
  }),
  processEntry({
    id: 'narrative',
    version: NARRATIVE_PROCESS_VERSION,
    inputs: ['episodes', 'reflections', 'self_state_versions'],
    outputs: ['candidate'],
    queue: { mode: 'cursor-scan', maxInput: 40, maxQueue: 200 },
    budget: { perDay: null, phase: null },
    triggers: TICK_TRIGGERS,
    switchConfig: { global: 'processes' },
    handler: 'narrative',
    modelCall: true,
  }),
  processEntry({
    id: 'habit',
    version: HABIT_PROCESS_VERSION,
    inputs: ['episodes', 'habit_patterns'],
    outputs: ['candidate'],
    queue: { mode: 'cursor-scan', maxInput: 40, maxQueue: 200 },
    // Single source of truth for the 2/day cap: the registry imports the
    // constant from habit-strength (never a literal `2`), so the runner gate
    // and the handler's defence-in-depth read the same value.
    budget: { perDay: HABIT_LIMITS.perDay, phase: null },
    triggers: TICK_TRIGGERS,
    switchConfig: { global: 'processes' },
    handler: 'habit',
    localSwitch: 'habits.enabled',
  }),
  declaredEntry({
    id: 'encoding',
    version: ENCODING_PROCESS_VERSION,
    inputs: ['episodes', 'encoding_candidates'],
    outputs: ['candidate'],
    triggers: ['turn', 'owner', 'manual'],
  }),
  declaredEntry({
    id: 'consolidation',
    version: CONSOLIDATION_PROCESS_VERSION,
    inputs: ['episodes', 'encoding_candidates', 'memory_entries'],
    outputs: ['candidate'],
    triggers: ['turn', 'owner', 'manual'],
  }),
  declaredEntry({
    id: 'worry',
    version: WORRY_PROCESS_VERSION,
    inputs: ['prospective_items', 'wake_events'],
    outputs: ['observation'],
    triggers: ['turn', 'manual'],
  }),
]

const REQUIRED_FIELDS = Object.freeze([
  'id', 'kind', 'version', 'inputs', 'outputs', 'queue', 'budget', 'cadence',
  'triggers', 'receipt', 'retention', 'switch', 'modelCall',
])

/** Validate one registry array; throws PROCESS_REGISTRY_INVALID on the first problem. */
export function validateProcessRegistry(entries = RAW_PROCESSES) {
  if (!Array.isArray(entries) || entries.length === 0) throw registryError('registry must be a non-empty array')
  const ids = new Set()
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw registryError('entry must be an object')
    const label = typeof entry.id === 'string' && entry.id ? entry.id : '<unknown>'
    for (const field of REQUIRED_FIELDS) {
      if (entry[field] === undefined || entry[field] === null) throw registryError(`missing field ${field}`, { id: label })
    }
    if (typeof entry.id !== 'string' || entry.id.length === 0) throw registryError('id is required')
    if (ids.has(entry.id)) throw registryError(`duplicate id ${entry.id}`, { id: label })
    ids.add(entry.id)
    if (!PROCESS_KINDS.includes(entry.kind)) throw registryError(`unknown kind ${entry.kind}`, { id: label })
    if (typeof entry.version !== 'string' || entry.version.length === 0) throw registryError('version is required', { id: label })
    if (!Array.isArray(entry.inputs) || entry.inputs.length === 0 || entry.inputs.some((item) => typeof item !== 'string' || !item)) {
      throw registryError('inputs must be a non-empty string array', { id: label })
    }
    if (!Array.isArray(entry.outputs) || entry.outputs.length === 0) throw registryError('outputs must be a non-empty array', { id: label })
    for (const output of entry.outputs) {
      if (!ALLOWED_OUTPUTS.includes(output)) throw registryError(`unknown output ${output}`, { id: label })
    }
    if (!isPlainObject(entry.queue) || !QUEUE_MODES.includes(entry.queue.mode)) {
      throw registryError('queue.mode is invalid', { id: label })
    }
    if (!Number.isFinite(Number(entry.queue.maxInput)) || !Number.isFinite(Number(entry.queue.maxQueue))) {
      throw registryError('queue limits must be numbers', { id: label })
    }
    if (!isPlainObject(entry.budget)) throw registryError('budget is required', { id: label })
    if (entry.budget.perDay !== null && !(Number.isFinite(Number(entry.budget.perDay)) && Number(entry.budget.perDay) > 0)) {
      throw registryError('budget.perDay must be null or a positive number', { id: label })
    }
    if (entry.budget.phase !== null && (typeof entry.budget.phase !== 'string' || entry.budget.phase.length === 0)) {
      throw registryError('budget.phase must be null or a string', { id: label })
    }
    if (!CADENCES.includes(entry.cadence)) throw registryError(`unknown cadence ${entry.cadence}`, { id: label })
    if (!Array.isArray(entry.triggers) || entry.triggers.length === 0) throw registryError('triggers must be a non-empty array', { id: label })
    for (const trigger of entry.triggers) {
      if (!PROCESS_TRIGGERS.includes(trigger)) throw registryError(`unknown trigger ${trigger}`, { id: label })
    }
    if (!isPlainObject(entry.receipt) || entry.receipt.table !== 'process_runs') {
      throw registryError('receipt must reference process_runs', { id: label })
    }
    if (!isPlainObject(entry.retention) || entry.retention.table !== 'process_runs') {
      throw registryError('retention must reference process_runs', { id: label })
    }
    if (!isPlainObject(entry.switch)) throw registryError('switch is required', { id: label })
    if (typeof entry.switch.default !== 'boolean') throw registryError('switch.default must be boolean', { id: label })
    // v2.2 §4.1: modelCall is true for the whitelist only; equality is asserted
    // so an accidental toggle (either direction) fails at module load.
    if (entry.modelCall !== MODEL_CALL_PROCESS_NAMES.includes(entry.id)) {
      throw registryError('modelCall must equal the v2.2 whitelist (narrative/metacognition)', { id: label })
    }
    if (entry.kind === 'process') {
      if (typeof entry.handler !== 'string' || entry.handler.length === 0) throw registryError('process handler is required', { id: label })
      if (entry.switch.global !== 'processes') throw registryError('process switch.global must be processes', { id: label })
      if (entry.switch.local !== null && entry.switch.local !== 'habits.enabled') {
        throw registryError(`unknown process local switch ${entry.switch.local}`, { id: label })
      }
      if (entry.cadence !== 'tick-5m') throw registryError('process cadence must be tick-5m', { id: label })
      if (entry.queue.mode === 'none') throw registryError('process queue.mode cannot be none', { id: label })
    } else {
      if (entry.handler !== null) throw registryError('declared entries must not declare a handler', { id: label })
      if (entry.switch.global !== null || entry.switch.local !== null) {
        throw registryError('declared switch must be null', { id: label })
      }
      if (entry.queue.mode !== 'none') throw registryError('declared queue.mode must be none', { id: label })
    }
  }
  return true
}

// Load-time validation: the shipped registry is checked before anything can
// import it; a field missing here fails the module load, never a live tick.
validateProcessRegistry(RAW_PROCESSES)

export const PROCESSES = deepFreeze(RAW_PROCESSES.map((entry) => ({ ...entry })))
export const PROCESS_NAMES = Object.freeze(PROCESSES.filter((entry) => entry.kind === 'process').map((entry) => entry.id))
export const DECLARED_PROCESS_NAMES = Object.freeze(PROCESSES.filter((entry) => entry.kind === 'declared').map((entry) => entry.id))
/** Scheduled processes in registry order (same as PROCESS_NAMES). */
export const SCHEDULABLE_PROCESS_NAMES = PROCESS_NAMES

const BY_ID = new Map(PROCESSES.map((entry) => [entry.id, entry]))

/** One frozen registry entry by id (null when unknown). */
export function registryEntry(id) {
  return BY_ID.get(id) ?? null
}

/** Stable JSON: object keys sorted recursively; arrays keep their order. */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const PARAMS_FIELDS = Object.freeze(['inputs', 'outputs', 'queue', 'budget', 'cadence', 'triggers', 'switch', 'retention', 'modelCall'])

/** sha256(stableJson(declared fields))[:16]; version/handler are excluded. */
export function registryParamsHash(entry) {
  const source = isPlainObject(entry) ? entry : registryEntry(String(entry))
  if (!source) throw registryError(`unknown process: ${String(entry)}`)
  const payload = {}
  for (const field of PARAMS_FIELDS) payload[field] = source[field]
  return createHash('sha256').update(stableJson(payload)).digest('hex').slice(0, 16)
}

/** Convenience: params hash by process id. */
export function paramsHashFor(id) {
  return registryParamsHash(registryEntry(id))
}

export default {
  PROCESS_REGISTRY_INVALID,
  PROCESSES,
  PROCESS_NAMES,
  DECLARED_PROCESS_NAMES,
  SCHEDULABLE_PROCESS_NAMES,
  PROCESS_TRIGGERS,
  ALLOWED_OUTPUTS,
  MODEL_CALL_PROCESS_NAMES,
  validateProcessRegistry,
  registryEntry,
  registryParamsHash,
  paramsHashFor,
  stableJson,
}
