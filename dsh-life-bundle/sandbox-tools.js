/**
 * life_note / life_todo / life_reminder: the minimal DSH-facing sandbox tools
 * described by design §3.5.
 *
 * The tools only talk to the local core sandbox table through a
 * LifeStore-compatible object (`sandbox_items` + audit_log). They never import
 * or call network, filesystem, shell or external API helpers; content stays in
 * life.db. Every mutation carries the subject id and the lifecycle epoch, is
 * written to the audit log, and revocation keeps the row with status
 * `revoked` so the user still sees a "removed by user" marker.
 *
 * DSH plugin entry: `apply(ctx, config)` registers the three tool definitions
 * on `ctx.tools`. The pure handlers (`runSandboxAction`,
 * `revokeSandboxItem`, `listDueReminders`) are exported separately so they can
 * be tested or wired from capture.js without mounting the plugin.
 */
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { createIdentityProposal } from '../life-core/identity-proposal.mjs'
import { SingleWriter } from '../life-core/single-writer.mjs'
import {
  DUE_REMINDER_LIMITS,
  listDueReminders as listDueRemindersFromCore,
} from '../life-core/sandbox-reminder-adapter.mjs'

export const name = 'life-sandbox-tools'
export const inject = ['tools']

export const TOOL_NAMES = ['life_note', 'life_todo', 'life_reminder']

export const TOOL_KINDS = Object.freeze({
  life_note: 'note',
  life_todo: 'todo',
  life_reminder: 'reminder',
})

export const TOOL_ACTIONS = Object.freeze({
  life_note: ['create', 'list', 'revoke'],
  life_todo: ['create', 'list', 'complete', 'reopen', 'revoke'],
  life_reminder: ['create', 'list', 'revoke'],
})

/** v2.12.0: the model can write a candidate identity draft for the owner to review. */
export const IDENTITY_PROPOSE_TOOL = 'life_identity_propose'

export const IDENTITY_PROPOSE_DESCRIPTION = 'Propose a candidate identity-contract change (name / selfName / tone / constitutionCore / mustKeep / mayChange) in this subject\'s local life db. This only records a proposal (status: proposed) for the owner to review; it does NOT change the active identity contract. The owner must approve it in the 3210 settings page before any version changes. Pass at least one field.'

const IDENTITY_PROPOSE_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Proposed name (candidate only; at most 40 chars).' },
    selfName: { type: 'string', description: 'Proposed self-reference / first-person form (candidate only).' },
    tone: { type: 'string', description: 'Proposed tone / voice (candidate only).' },
    constitutionCore: { type: 'array', items: { type: 'string' }, description: 'Proposed core values list.' },
    mustKeep: { type: 'array', items: { type: 'string' }, description: 'Proposed must-keep list.' },
    mayChange: { type: 'array', items: { type: 'string' }, description: 'Proposed changeable list.' },
    summary: { type: 'string', description: 'Optional one-line human summary of the proposal (at most 200 chars).' },
    rationale: { type: 'string', description: 'Optional why-this-now note (at most 200 chars).' },
  },
})

const IDENTITY_PROPOSE_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    subjectId: { type: 'string' },
    epoch: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    id: { type: 'string' },
    summary: { type: 'string' },
    duplicate: { type: 'boolean' },
    error: {
      type: 'object',
      additionalProperties: false,
      properties: { code: { type: 'string' }, message: { type: 'string' } },
      required: ['code', 'message'],
    },
  },
  required: ['ok', 'action', 'subjectId', 'epoch'],
})

export const SANDBOX_LIMITS = Object.freeze({
  contentChars: 2000,
  reasonChars: 200,
  listDefault: 20,
  listMax: 50,
  dueRemindersDefault: DUE_REMINDER_LIMITS.default,
  dueRemindersMax: DUE_REMINDER_LIMITS.max,
  renderPreviewChars: 300,
})

const SHARED_STORES_KEY = Symbol.for('@local/dsh-life-bundle/life-stores')
const SHARED_WRITERS_KEY = Symbol.for('@local/dsh-life-bundle/life-writers')
const DEFAULT_BUSY_TIMEOUT_MS = 5000

const STATUS_FILTERS = ['all', 'active', 'done', 'revoked']
const ITEM_ID_PREFIX = 'sandbox'
const MAX_DUE_AT = 8640000000000000

function sharedStores() {
  if (!globalThis[SHARED_STORES_KEY]) globalThis[SHARED_STORES_KEY] = new Map()
  return globalThis[SHARED_STORES_KEY]
}

function sharedWriters() {
  if (!globalThis[SHARED_WRITERS_KEY]) globalThis[SHARED_WRITERS_KEY] = new WeakMap()
  return globalThis[SHARED_WRITERS_KEY]
}

function makeStoreHandle(key, entry, created) {
  let released = false
  return {
    store: entry.store,
    dbPath: key,
    created,
    release() {
      if (released) return false
      released = true
      entry.refs -= 1
      if (entry.refs > 0) return false
      const stores = sharedStores()
      if (stores.get(key) === entry) stores.delete(key)
      try {
        entry.store.close()
      } catch {}
      return true
    },
  }
}

/**
 * Acquire the process-wide LifeStore handle for one life.db path.
 *
 * Two sandbox-tool mounts (or any later caller using this helper) share one
 * SQLite connection instead of opening a second one. `release()` is
 * reference-counted and closes the connection when the last holder leaves.
 * A dedicated `PRAGMA busy_timeout` keeps writes tolerant of a second
 * connection (the capture plugin currently opens life.db on its own, which
 * cannot be changed from this module).
 */
export function openSharedSandboxStore(dbPath, { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  if (typeof dbPath !== 'string' || !dbPath) {
    throw new TypeError('openSharedSandboxStore requires a db path')
  }
  if (dbPath === ':memory:') {
    const store = new LifeStore(':memory:')
    let released = false
    return {
      store,
      dbPath,
      created: true,
      release() {
        if (released) return false
        released = true
        try {
          store.close()
        } catch {}
        return true
      },
    }
  }
  const key = resolve(dbPath)
  const stores = sharedStores()
  const existing = stores.get(key)
  if (existing) {
    existing.refs += 1
    return makeStoreHandle(key, existing, false)
  }
  const store = new LifeStore(key)
  if (Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0 && typeof store.db?.exec === 'function') {
    try {
      store.db.exec(`PRAGMA busy_timeout = ${Math.floor(busyTimeoutMs)}`)
    } catch {}
  }
  const entry = { store, refs: 1 }
  stores.set(key, entry)
  return makeStoreHandle(key, entry, true)
}

/**
 * One SingleWriter per shared store instance, so every tool call that goes
 * through the same store is serialized in arrival order.
 */
export function getSharedWriter(store) {
  if (!store || (typeof store !== 'object' && typeof store !== 'function')) {
    throw new TypeError('getSharedWriter requires a store')
  }
  const writers = sharedWriters()
  let writer = writers.get(store)
  if (!writer) {
    writer = new SingleWriter()
    writers.set(store, writer)
  }
  return writer
}

function ambientStore(ctx, config) {
  if (config?.store) return config.store
  for (const serviceName of ['lifeStore', 'life.store', 'lifeCaptureStore']) {
    let candidate
    try {
      candidate = typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined
    } catch {
      candidate = undefined
    }
    if (candidate && typeof candidate.listSandboxItems === 'function' && typeof candidate.getLifecycle === 'function') {
      return candidate
    }
  }
  return null
}

export class SandboxToolError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'SandboxToolError'
    this.code = code
    this.epoch = extra.epoch ?? null
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseItemEpoch(id) {
  const match = /^sandbox:(\d+):/.exec(String(id ?? ''))
  return match ? Number(match[1]) : null
}

function lifecycleEpoch(store, subjectId) {
  try {
    return store.getLifecycle(subjectId)?.epoch ?? null
  } catch {
    return null
  }
}

function safeEpoch(store, subjectId) {
  const epoch = lifecycleEpoch(store, subjectId)
  return Number.isInteger(epoch) ? epoch : null
}

function normalizeContent(value) {
  if (typeof value !== 'string') {
    throw new SandboxToolError('INVALID_ARGUMENT', 'content must be a string')
  }
  if (value.includes('\u0000')) {
    throw new SandboxToolError('INVALID_ARGUMENT', 'content must not contain NUL characters')
  }
  const text = value.trim()
  if (!text) throw new SandboxToolError('INVALID_ARGUMENT', 'content must not be empty')
  if (text.length > SANDBOX_LIMITS.contentChars) {
    throw new SandboxToolError('INVALID_ARGUMENT', `content is longer than ${SANDBOX_LIMITS.contentChars} characters`)
  }
  return text
}

function normalizeReason(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new SandboxToolError('INVALID_ARGUMENT', 'reason must be a string')
  const text = value.trim()
  if (text.length > SANDBOX_LIMITS.reasonChars) {
    throw new SandboxToolError('INVALID_ARGUMENT', `reason is longer than ${SANDBOX_LIMITS.reasonChars} characters`)
  }
  return text || null
}

function normalizeId(value) {
  if (typeof value !== 'string') throw new SandboxToolError('INVALID_ARGUMENT', 'id must be a string')
  const id = value.trim()
  if (!id) throw new SandboxToolError('INVALID_ARGUMENT', 'id must not be empty')
  if (id.length > 200) throw new SandboxToolError('INVALID_ARGUMENT', 'id is too long')
  return id
}

function normalizeExpectedEpoch(value) {
  if (value === undefined || value === null) return null
  if (!Number.isInteger(value) || value < 1) {
    throw new SandboxToolError('INVALID_ARGUMENT', 'expectedEpoch must be a positive integer')
  }
  return value
}

function normalizeDueAt(value, required) {
  if (value === undefined || value === null) {
    if (required) throw new SandboxToolError('INVALID_ARGUMENT', 'dueAt is required for a reminder')
    return null
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DUE_AT) {
    throw new SandboxToolError('INVALID_ARGUMENT', 'dueAt must be a Unix millisecond timestamp')
  }
  return value
}

function normalizeLimit(value, fallback, max) {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || value < 1) {
    throw new SandboxToolError('INVALID_ARGUMENT', `limit must be an integer between 1 and ${max}`)
  }
  return Math.min(value, max)
}

function readContext(store, subjectId, { requireActive, expectedEpoch }) {
  const genesis = store.getGenesis(subjectId)
  if (!genesis) {
    throw new SandboxToolError('GENESIS_REQUIRED', `no genesis record for subject ${subjectId}`)
  }
  const permissions = genesis.initial_permissions ?? {}
  if (permissions.local === false || permissions.sandbox === false) {
    throw new SandboxToolError('SANDBOX_DISABLED', 'sandbox permission is not enabled for this subject')
  }
  const lifecycle = store.getLifecycle(subjectId)
  if (!lifecycle) {
    throw new SandboxToolError('LIFECYCLE_MISSING', `no lifecycle state for subject ${subjectId}`)
  }
  if (requireActive && lifecycle.state !== 'active') {
    throw new SandboxToolError(
      'LIFECYCLE_NOT_ACTIVE',
      `subject lifecycle is ${lifecycle.state}; sandbox writes require an active lifecycle`,
      { epoch: lifecycle.epoch },
    )
  }
  if (expectedEpoch !== null && expectedEpoch !== lifecycle.epoch) {
    throw new SandboxToolError(
      'STALE_EPOCH',
      `expected epoch ${expectedEpoch}, current epoch is ${lifecycle.epoch}`,
      { epoch: lifecycle.epoch },
    )
  }
  return { epoch: lifecycle.epoch, state: lifecycle.state }
}

function findItem(store, subjectId, id) {
  return store.listSandboxItems(subjectId).find((row) => row.id === id) ?? null
}

function view(row) {
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    status: row.status,
    dueAt: row.due_at ?? null,
    epoch: parseItemEpoch(row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function contentHash(content) {
  return createHash('sha256').update(content).digest('hex').slice(0, 24)
}

function audit(store, subjectId, event, payload) {
  return store.recordAudit(subjectId, event, { subjectId, ...payload })
}

function toolForKind(kind) {
  return TOOL_NAMES.find((tool) => TOOL_KINDS[tool] === kind) ?? null
}

function listItems(store, subjectId, tool, args) {
  const expectedEpoch = normalizeExpectedEpoch(args.expectedEpoch)
  const context = readContext(store, subjectId, { requireActive: false, expectedEpoch })
  const statusFilter = args.status === undefined ? 'all' : args.status
  if (!STATUS_FILTERS.includes(statusFilter)) {
    throw new SandboxToolError('INVALID_ARGUMENT', `status must be one of: ${STATUS_FILTERS.join(', ')}`)
  }
  const limit = normalizeLimit(args.limit, SANDBOX_LIMITS.listDefault, SANDBOX_LIMITS.listMax)
  const kind = TOOL_KINDS[tool]
  const rows = store.listSandboxItems(subjectId, statusFilter === 'all' ? null : statusFilter)
    .filter((row) => row.kind === kind)
  const shown = rows.slice(0, limit)
  return {
    ok: true,
    action: 'list',
    subjectId,
    epoch: context.epoch,
    items: shown.map(view),
    total: rows.length,
    truncated: rows.length > shown.length,
  }
}

function createItem(store, subjectId, tool, args) {
  const expectedEpoch = normalizeExpectedEpoch(args.expectedEpoch)
  const context = readContext(store, subjectId, { requireActive: true, expectedEpoch })
  const kind = TOOL_KINDS[tool]
  const content = normalizeContent(args.content)
  const dueAt = normalizeDueAt(args.dueAt, tool === 'life_reminder')
  if (tool === 'life_note' && args.dueAt !== undefined && args.dueAt !== null) {
    throw new SandboxToolError('INVALID_ARGUMENT', 'life_note does not accept dueAt')
  }
  const id = `${ITEM_ID_PREFIX}:${context.epoch}:${randomUUID()}`
  store.addSandboxItem({ id, subjectId, kind, content, dueAt })
  const row = findItem(store, subjectId, id)
  if (!row) throw new SandboxToolError('STORAGE_FAILED', 'sandbox item was not stored')
  audit(store, subjectId, 'sandbox_tool_created', {
    tool,
    action: 'create',
    itemId: id,
    kind,
    epoch: context.epoch,
    dueAt,
    contentHash: contentHash(content),
    contentLength: content.length,
  })
  return { ok: true, action: 'create', subjectId, epoch: context.epoch, item: view(row) }
}

function changeStatus(store, subjectId, tool, args, action, targetStatus) {
  const expectedEpoch = normalizeExpectedEpoch(args.expectedEpoch)
  const context = readContext(store, subjectId, { requireActive: true, expectedEpoch })
  const id = normalizeId(args.id)
  const kind = TOOL_KINDS[tool]
  const row = findItem(store, subjectId, id)
  if (!row) throw new SandboxToolError('NOT_FOUND', `no sandbox item ${id} for subject ${subjectId}`)
  if (row.kind !== kind) {
    throw new SandboxToolError('KIND_MISMATCH', `item ${id} is a ${row.kind}, not a ${kind}`)
  }
  if (row.status === 'revoked') {
    throw new SandboxToolError('ITEM_REVOKED', `item ${id} was revoked and cannot be changed`)
  }
  if (row.status === targetStatus) {
    return { ok: true, action, subjectId, epoch: context.epoch, item: view(row) }
  }
  if (!store.updateSandboxItem(id, { status: targetStatus })) {
    throw new SandboxToolError('STORAGE_FAILED', `sandbox item ${id} was not updated`)
  }
  const updated = findItem(store, subjectId, id)
  audit(store, subjectId, 'sandbox_tool_status_changed', {
    tool,
    action,
    itemId: id,
    kind,
    epoch: context.epoch,
    itemEpoch: parseItemEpoch(id),
    from: row.status,
    to: targetStatus,
  })
  return { ok: true, action, subjectId, epoch: context.epoch, item: view(updated) }
}

/**
 * Revoke one sandbox item without deleting the row. The item stays visible
 * with status `revoked` (the user-facing "removed by user" marker).
 *
 * This is the DSH-side / user hook: it does not require an active lifecycle,
 * so an owner can always remove content, including from an older epoch.
 *
 * @param {object} store LifeStore-compatible store
 * @param {string} subjectId subject scope; items of other subjects are never touched
 * @param {string} itemId sandbox item id
 * @param {{ by?: 'user'|'model', reason?: string|null, requireActive?: boolean }} options
 */
export function revokeSandboxItem(store, subjectId, itemId, options = {}) {
  const by = options.by ?? 'user'
  const reason = normalizeReason(options.reason)
  const lifecycle = store.getLifecycle(subjectId) ?? null
  if (options.requireActive === true && lifecycle?.state !== 'active') {
    throw new SandboxToolError(
      'LIFECYCLE_NOT_ACTIVE',
      `subject lifecycle is ${lifecycle?.state ?? 'missing'}; sandbox writes require an active lifecycle`,
      { epoch: lifecycle?.epoch ?? null },
    )
  }
  const id = normalizeId(itemId)
  const row = findItem(store, subjectId, id)
  if (!row) throw new SandboxToolError('NOT_FOUND', `no sandbox item ${id} for subject ${subjectId}`)
  if (row.status === 'revoked') return view(row)
  if (!store.updateSandboxItem(id, { status: 'revoked' })) {
    throw new SandboxToolError('STORAGE_FAILED', `sandbox item ${id} was not revoked`)
  }
  const updated = findItem(store, subjectId, id)
  audit(store, subjectId, 'sandbox_item_revoked', {
    tool: toolForKind(row.kind),
    action: 'revoke',
    itemId: id,
    kind: row.kind,
    by,
    reason,
    epoch: lifecycle?.epoch ?? null,
    itemEpoch: parseItemEpoch(id),
    previousStatus: row.status,
  })
  return view(updated)
}

function revokeAction(store, subjectId, tool, args) {
  const expectedEpoch = normalizeExpectedEpoch(args.expectedEpoch)
  const context = readContext(store, subjectId, { requireActive: true, expectedEpoch })
  const id = normalizeId(args.id)
  const row = findItem(store, subjectId, id)
  if (!row) throw new SandboxToolError('NOT_FOUND', `no sandbox item ${id} for subject ${subjectId}`)
  const kind = TOOL_KINDS[tool]
  if (row.kind !== kind) {
    throw new SandboxToolError('KIND_MISMATCH', `item ${id} is a ${row.kind}, not a ${kind}`)
  }
  const item = row.status === 'revoked'
    ? view(row)
    : revokeSandboxItem(store, subjectId, id, { by: 'model', reason: args.reason, requireActive: true })
  return { ok: true, action: 'revoke', subjectId, epoch: context.epoch, item }
}

/**
 * Pure handler shared by the model-facing tools and by tests.
 *
 * @param {object} store LifeStore-compatible store
 * @param {string} subjectId configured subject scope
 * @param {'life_note'|'life_todo'|'life_reminder'} tool
 * @param {object} args model-supplied arguments
 * @returns {{ok: boolean, action: string, subjectId: string, epoch: number|null, item?: object, items?: object[], total?: number, truncated?: boolean, error?: {code: string, message: string}}}
 */
export function runSandboxAction(store, subjectId, tool, args) {
  if (!TOOL_NAMES.includes(tool)) {
    throw new SandboxToolError('INVALID_TOOL', `unknown sandbox tool: ${String(tool)}`)
  }
  if (!isPlainObject(args)) {
    throw new SandboxToolError('INVALID_ARGUMENT', 'arguments must be an object')
  }
  const action = args.action
  const allowed = TOOL_ACTIONS[tool]
  if (typeof action !== 'string' || !allowed.includes(action)) {
    throw new SandboxToolError('INVALID_ACTION', `action for ${tool} must be one of: ${allowed.join(', ')}`)
  }
  if (action === 'list') return listItems(store, subjectId, tool, args)
  if (action === 'create') return createItem(store, subjectId, tool, args)
  if (action === 'complete') return changeStatus(store, subjectId, tool, args, 'complete', 'done')
  if (action === 'reopen') return changeStatus(store, subjectId, tool, args, 'reopen', 'active')
  return revokeAction(store, subjectId, tool, args)
}

/**
 * Active reminders whose dueAt has arrived. The life core can poll this from
 * its own local scheduler; no external service or timer is created here.
 *
 * The query itself lives in life-core/sandbox-reminder-adapter.mjs, next to
 * the prospective/scheduling bridge, so the tool shell and the core use one
 * definition of "due".
 */
export function listDueReminders(store, subjectId, { now = Date.now(), limit } = {}) {
  return listDueRemindersFromCore(store, subjectId, { now, limit })
}

const ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    kind: { type: 'string' },
    content: { type: 'string' },
    status: { type: 'string' },
    dueAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    epoch: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
  },
  required: ['id', 'kind', 'content', 'status', 'dueAt', 'epoch', 'createdAt', 'updatedAt'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    subjectId: { type: 'string' },
    epoch: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    item: ITEM_SCHEMA,
    items: { type: 'array', items: ITEM_SCHEMA },
    total: { type: 'integer' },
    truncated: { type: 'boolean' },
    error: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['code', 'message'],
    },
  },
  required: ['ok', 'action', 'subjectId', 'epoch'],
}

const DESCRIPTIONS = {
  life_note: 'Create, list, or revoke a short note in this subject\'s local life sandbox. Notes live only in the local core sandbox table (no network, filesystem, or external API), carry the lifecycle epoch, and are audited; revoked notes stay visible with a revoked marker.',
  life_todo: 'Create, list, complete, reopen, or revoke a todo in this subject\'s local life sandbox. Todos live only in the local core sandbox table (no network, filesystem, or external API), carry the lifecycle epoch, and are audited; revoked todos stay visible with a revoked marker.',
  life_reminder: 'Create, list, or revoke a reminder in this subject\'s local life sandbox. A reminder stores dueAt as Unix milliseconds for the local life core to schedule; no external service is contacted. Reminders carry the lifecycle epoch, are audited, and stay visible with a revoked marker after revocation.',
}

function buildParameters(tool) {
  const actions = TOOL_ACTIONS[tool]
  const properties = {
    action: {
      type: 'string',
      enum: actions,
      description: `Operation to perform: ${actions.join(', ')}.`,
    },
    content: {
      type: 'string',
      description: 'Plain-text content for create; required for create, trimmed, at most 2000 characters.',
    },
    id: {
      type: 'string',
      description: 'Sandbox item id returned by list or create; required for revoke (and complete/reopen on life_todo).',
    },
    status: {
      type: 'string',
      enum: STATUS_FILTERS,
      description: 'List filter; default all. Revoked items remain listed as removed-by-user markers.',
    },
    limit: {
      type: 'integer',
      description: 'Maximum items for list, 1-50; default 20.',
    },
    expectedEpoch: {
      type: 'integer',
      description: 'Optional epoch guard: the call is refused when the subject is no longer at this lifecycle epoch.',
    },
    reason: {
      type: 'string',
      description: 'Optional short reason recorded in the audit log (at most 200 characters).',
    },
  }
  if (tool === 'life_todo') {
    properties.dueAt = { type: 'integer', description: 'Optional due time as Unix milliseconds.' }
  }
  if (tool === 'life_reminder') {
    properties.dueAt = { type: 'integer', description: 'Due time as Unix milliseconds; required for create.' }
  }
  return { type: 'object', additionalProperties: false, properties, required: ['action'] }
}

function preview(text) {
  return text.length > SANDBOX_LIMITS.renderPreviewChars
    ? `${text.slice(0, SANDBOX_LIMITS.renderPreviewChars)}…`
    : text
}

function renderValue(tool, value) {
  if (!value?.ok) {
    const code = value?.error?.code ?? 'ERROR'
    const message = value?.error?.message ?? 'unknown error'
    return [{ type: 'text', text: `${tool} failed: ${code} - ${message}` }]
  }
  if (Array.isArray(value.items)) {
    const header = `${value.items.length}/${value.total ?? value.items.length} ${TOOL_KINDS[tool]}(s) for ${value.subjectId} at epoch ${value.epoch}${value.truncated ? ' (list truncated)' : ''}`
    const lines = value.items.map((item) => {
      const due = item.dueAt === null ? '' : ` (due ${item.dueAt})`
      return `- ${item.id} [${item.status}] ${preview(item.content)}${due}`
    })
    return [{ type: 'text', text: [header, ...lines].join('\n') }]
  }
  if (value.item) {
    const item = value.item
    return [{
      type: 'text',
      text: `${tool} ${value.action}: ${item.id} [${item.status}] ${preview(item.content)} (subject ${value.subjectId}, epoch ${item.epoch ?? value.epoch})`,
    }]
  }
  return [{ type: 'text', text: `${tool} ${value.action}: ok (subject ${value.subjectId}, epoch ${value.epoch})` }]
}

function makeExecute(tool, store, subjectId, writer) {
  return async (args, exec) => {
    exec?.signal?.throwIfAborted?.()
    const run = () => {
      const epoch = safeEpoch(store, subjectId)
      try {
        return runSandboxAction(store, subjectId, tool, args)
      } catch (error) {
        if (error instanceof SandboxToolError) {
          return {
            ok: false,
            action: isPlainObject(args) && typeof args.action === 'string' ? args.action : 'unknown',
            subjectId,
            epoch: error.epoch ?? epoch,
            error: { code: error.code, message: error.message },
          }
        }
        throw error
      }
    }
    return writer && typeof writer.submit === 'function' ? writer.submit(run) : run()
  }
}

function identityProposalErrorText(code) {
  if (code === 'IDENTITY_DRAFT_EMPTY') return 'draft is empty: pass at least one of name / selfName / tone / constitutionCore / mustKeep / mayChange'
  if (code === 'IDENTITY_PROPOSAL_LIMIT') return 'too many pending identity proposals; the owner must decide first'
  return code || 'identity proposal failed'
}

function renderIdentityProposeValue(value) {
  if (!value?.ok) {
    const code = value?.error?.code ?? 'ERROR'
    const message = value?.error?.message ?? 'unknown error'
    return [{ type: 'text', text: `${IDENTITY_PROPOSE_TOOL} failed: ${code} - ${message}` }]
  }
  return [{
    type: 'text',
    text: `${IDENTITY_PROPOSE_TOOL} ${value.action}: ${value.id} [proposed${value.duplicate ? ', duplicate' : ''}] ${preview(String(value.summary ?? ''))} - needs owner approval`,
  }]
}

/** v2.12.0: the fourth DSH tool — write a candidate identity draft (never the contract itself). */
export function createIdentityProposeTool({ store, subjectId = 'default', writer = null } = {}) {
  return {
    name: IDENTITY_PROPOSE_TOOL,
    host: 'independent',
    description: IDENTITY_PROPOSE_DESCRIPTION,
    parameters: IDENTITY_PROPOSE_PARAMETERS,
    output: { schema: IDENTITY_PROPOSE_OUTPUT_SCHEMA, render: (_args, value) => renderIdentityProposeValue(value) },
    execute: async (args, exec) => {
      exec?.signal?.throwIfAborted?.()
      const run = () => {
        const epoch = safeEpoch(store, subjectId)
        try {
          readContext(store, subjectId, { requireActive: true, expectedEpoch: null })
          const draft = {}
          const voice = {}
          if (typeof args?.name === 'string') voice.name = args.name
          if (typeof args?.selfName === 'string') voice.selfName = args.selfName
          if (typeof args?.tone === 'string') voice.tone = args.tone
          if (Object.keys(voice).length > 0) draft.voiceAndName = voice
          for (const key of ['constitutionCore', 'mustKeep', 'mayChange']) {
            if (Array.isArray(args?.[key])) draft[key] = args[key]
          }
          const created = createIdentityProposal(store.db, {
            subjectId, draft,
            summary: typeof args?.summary === 'string' ? args.summary : null,
            rationale: typeof args?.rationale === 'string' ? args.rationale : null,
          })
          if (!created.ok) {
            return {
              ok: false, action: 'propose', subjectId, epoch,
              error: { code: created.code, message: identityProposalErrorText(created.code) },
            }
          }
          return {
            ok: true, action: 'propose', subjectId, epoch,
            id: created.id, summary: created.summary, duplicate: created.duplicate === true,
          }
        } catch (error) {
          if (error instanceof SandboxToolError) {
            return {
              ok: false, action: 'propose', subjectId, epoch: error.epoch ?? epoch,
              error: { code: error.code, message: error.message },
            }
          }
          throw error
        }
      }
      return writer && typeof writer.submit === 'function' ? writer.submit(run) : run()
    },
  }
}

/**
 * Build the three DSH tool definitions without touching any global state.
 * `store` is a LifeStore instance or a compatible test double.
 *
 * When `writer` is given, every call is queued through its `submit` so
 * concurrent tool calls (and any other caller sharing that writer) run one at
 * a time in arrival order.
 */
export function createSandboxTools({ store, subjectId = 'default', writer = null } = {}) {
  if (!store || typeof store.listSandboxItems !== 'function' || typeof store.addSandboxItem !== 'function') {
    throw new TypeError('createSandboxTools requires a LifeStore-compatible store')
  }
  const definitions = TOOL_NAMES.map((tool) => ({
    name: tool,
    host: 'independent',
    description: DESCRIPTIONS[tool],
    parameters: buildParameters(tool),
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderValue(tool, value),
    },
    execute: makeExecute(tool, store, subjectId, writer),
  }))
  definitions.push(createIdentityProposeTool({ store, subjectId, writer }))
  return definitions
}

/**
 * Register the sandbox tools on a Cordis context (`ctx.tools`). Returns the
 * registered definitions for inspection and tests.
 */
export function registerSandboxTools(ctx, { store, subjectId = 'default', writer = null } = {}) {
  const tools = ctx?.tools ?? ctx?.get?.('tools')
  if (!tools || typeof tools.register !== 'function') {
    throw new Error('life-sandbox-tools requires the DSH tools registry (ctx.tools)')
  }
  const definitions = createSandboxTools({ store, subjectId, writer })
  for (const definition of definitions) tools.register(definition)
  return definitions
}

/**
 * DSH plugin entry. Mount as `@local/dsh-life-bundle/sandbox-tools` with
 * `{ root, subjectId }`.
 *
 * Store selection, in order:
 *   1. `config.store` (a LifeStore or compatible object supplied by the host);
 *   2. a `lifeStore` / `life.store` service on `ctx` (shared-store hook);
 *   3. `openSharedSandboxStore(dbPath)`, which reuses one connection per
 *      path inside this process and sets a busy timeout for other connections.
 * Writes go through a SingleWriter: `config.writer` when supplied, otherwise
 * the shared writer of the selected store (`config.shared === false` forces a
 * private writer). A store supplied through 1 or 2 is never closed here.
 */
export function apply(ctx, config = {}) {
  const subjectId = config.subjectId ?? 'default'
  let store = ambientStore(ctx, config)
  let handle = null
  if (!store) {
    const root = config.root ?? join(homedir(), '.dsh', 'life')
    const dbPath = config.dbPath ?? join(root, 'life.db')
    handle = openSharedSandboxStore(dbPath, { busyTimeoutMs: config.busyTimeoutMs })
    store = handle.store
  }
  const writer = config.writer
    ?? (config.shared === false ? new SingleWriter() : getSharedWriter(store))
  if (handle && typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      handle.release()
    })
  }
  return registerSandboxTools(ctx, { store, subjectId, writer })
}
